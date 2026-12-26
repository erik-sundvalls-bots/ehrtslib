/**
 * Z3-guided RM instance materializer and counterexample synthesizer with a
 * mandatory replay validation gate.
 *
 * Every `sat` witness returned by Z3 is materialized into canonical RM JSON
 * following `RMInstanceGenerator` conventions and replayed through
 * {@link TemplateValidator}, {@link RMSpecificationValidator}, and
 * {@link validateArchetypeRules}. Never reports `valid: true` unless all three
 * validators report zero errors.
 */

import type * as openehr_am from "../../am/openehr_am.ts";
import { hasRmAttribute, isSubtypeOf } from "../../meta/mod.ts";
import { resolveDvCodedTextValue } from "../../generation/coded_text_value.ts";
import { resolveTemplateLanguage } from "../../generation/term_codes.ts";
import { parseTermBinding } from "../../generation/term_binding.ts";
import type { TermBag } from "../../am/util/ontology_merge.ts";
import {
  archetypeTermBagsForLanguage,
  lookupTermInBag,
  type OperationalTemplateWithTermScopes,
  resolveLocatableLabel,
  selectTermBag,
} from "../../generation/term_scope.ts";
import {
  openehrCodeMeaning,
  rmRequiredTerminology,
  RMSpecificationValidator,
} from "../../validation/rm_specification_validator.ts";
import { validateArchetypeRules } from "../../validation/archetype_rules.ts";
import {
  TemplateValidator,
  type ValidationMessage,
} from "../../validation/template_validator.ts";
import {
  type BatchedSmtQuery,
  runBatchedSmtQueries,
  type BatchStats,
} from "./batch_protocol.ts";
import {
  type CompiledTemplateSmt,
  type CompileSmtOptions,
  compileTemplateToSmt,
} from "./emitter.ts";
import type { IrAssumption, IrObjectNode } from "./ir.ts";
import {
  smtIntLiteral,
  smtRealLiteral,
  smtStringLiteral,
} from "./regex_smt.ts";
import type { SmtValueMap } from "./sexpr.ts";
import type { SmtSolver, SmtVerdict, SolverLimits } from "./solver.ts";

export type Z3GenerationMode = "minimal" | "example" | "maximal";

export interface GenerateWithZ3Options extends CompileSmtOptions {
  mode?: Z3GenerationMode;
  limits?: SolverLimits;
  /** Caller-supplied extra SMT-LIB2 assertions (e.g. counterexample conditions). */
  extraAssertions?: string[];
  /** Number of blocking-clause retry attempts if post-replay finds an unencoded defect (default 3). */
  maxRefinementAttempts?: number;
  /** Pre-compiled theory to reuse. */
  compiled?: CompiledTemplateSmt;
}

export interface ReplayValidationReport {
  valid: boolean;
  templateErrors: ValidationMessage[];
  rmSpecErrors: ValidationMessage[];
  ruleErrors: ValidationMessage[];
  warnings: ValidationMessage[];
}

export interface Z3SynthesisResult {
  status: SmtVerdict;
  /** Canonical RM JSON instance (undefined when `unsat` / `error`). */
  instance?: Record<string, unknown>;
  /** Replay verdict from TemplateValidator + RMSpecificationValidator + validateArchetypeRules. */
  replay?: ReplayValidationReport;
  /** Number of solver attempts used (1 + blocking-clause retries). */
  attempts: number;
  /** Raw SMT witness values from the accepted/last `sat` model. */
  witnessValues?: SmtValueMap;
  error?: string;
  assumptions: IrAssumption[];
  stats: BatchStats;
  compiled: CompiledTemplateSmt;
}

type TermBindings = Record<string, Record<string, string>>;

interface MaterializeContext {
  compiled: CompiledTemplateSmt;
  values: SmtValueMap;
  language: string;
  rootTerms: TermBag;
  archetypeTerms: Record<string, TermBag>;
  rootBindings: TermBindings;
  scopedBindings: Record<string, TermBindings>;
}

function getBool(values: SmtValueMap, sym: string): boolean | undefined {
  const v = values.get(sym);
  return typeof v === "boolean" ? v : undefined;
}

function getNum(values: SmtValueMap, sym: string): number | undefined {
  const v = values.get(sym);
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function getStr(values: SmtValueMap, sym: string): string | undefined {
  const v = values.get(sym);
  return typeof v === "string" ? v : undefined;
}

function termText(
  ctx: MaterializeContext,
  code: string | undefined,
  scope: string | undefined,
): string | undefined {
  if (!code) return undefined;
  const resolved = resolveLocatableLabel(
    code,
    undefined,
    ctx.rootTerms,
    ctx.archetypeTerms,
    scope,
  );
  if (resolved?.trim()) return resolved.trim();
  const rootText = lookupTermInBag(ctx.rootTerms, code);
  if (rootText?.trim()) return rootText.trim();
  return undefined;
}

function dvText(value: string): Record<string, unknown> {
  return { _type: "DV_TEXT", value: value || "Example" };
}

function codePhrase(
  terminology: string,
  code: string,
): Record<string, unknown> {
  return {
    _type: "CODE_PHRASE",
    terminology_id: { _type: "TERMINOLOGY_ID", value: terminology },
    code_string: code,
  };
}

function dvCodedText(
  value: string,
  terminology: string,
  code: string,
): Record<string, unknown> {
  return {
    _type: "DV_CODED_TEXT",
    value: value || code,
    defining_code: codePhrase(terminology, code),
  };
}

function formatNumberToTemporal(
  num: number | undefined,
  temporalKind: "date" | "time" | "date_time" | "duration",
  pattern?: string,
): string {
  if (temporalKind === "duration") {
    if (pattern && pattern.toUpperCase().startsWith("P")) {
      const p = pattern.toUpperCase();
      if (p.includes("H")) return "PT1H";
      if (p.includes("M") && !p.includes("T")) return "P1M";
      if (p.includes("D")) return "P1D";
      if (p.includes("Y")) return "P1Y";
      if (p.includes("W")) return "P1W";
    }
    return "PT1H";
  }
  if (temporalKind === "date") {
    if (num !== undefined && num > 10000000) {
      const iv = Math.round(num);
      const y = Math.min(9999, Math.max(1900, Math.floor(iv / 10000)));
      const m = Math.min(12, Math.max(1, Math.floor((iv % 10000) / 100)));
      const d = Math.min(28, Math.max(1, iv % 100));
      return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
    return "2026-01-01";
  }
  if (temporalKind === "time") {
    if (num !== undefined && num >= 0 && num < 86400) {
      const s = Math.round(num);
      const h = Math.floor(s / 3600) % 24;
      const m = Math.floor((s % 3600) / 60);
      const sec = s % 60;
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    }
    return "12:00:00";
  }
  // date_time
  if (num !== undefined && num > 1e11) {
    const dayPart = Math.floor(num / 86400);
    const secPart = Math.max(0, Math.round(num - dayPart * 86400)) % 86400;
    const y = Math.min(9999, Math.max(1900, Math.floor(dayPart / 10000)));
    const m = Math.min(12, Math.max(1, Math.floor((dayPart % 10000) / 100)));
    const d = Math.min(28, Math.max(1, dayPart % 100));
    const h = Math.floor(secPart / 3600);
    const mi = Math.floor((secPart % 3600) / 60);
    const sec = secPart % 60;
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }
  return "2026-01-01T12:00:00";
}

function defaultMandatoryValue(
  ctx: MaterializeContext,
  attrName: string,
  node: IrObjectNode,
): unknown {
  switch (attrName) {
    case "archetype_node_id":
      return node.useArchetypeRefAsNodeId && node.archetypeRef
        ? node.archetypeRef
        : (node.nodeId ?? "at0000");
    case "name":
      return dvText(
        resolveLocatableLabel(
          node.nodeId,
          undefined,
          ctx.rootTerms,
          ctx.archetypeTerms,
          node.termScope,
        ) ?? node.label ?? node.rmTypeName,
      );
    case "language":
      return codePhrase("ISO_639-1", ctx.language || "en");
    case "territory":
      return codePhrase("ISO_3166-1", "SE");
    case "encoding":
      return codePhrase("IANA_character-sets", "UTF-8");
    case "category":
      return dvCodedText("event", "openehr", "433");
    case "composer":
      return { _type: "PARTY_IDENTIFIED", name: "Z3 synthesized example" };
    case "subject":
      return { _type: "PARTY_SELF" };
    case "setting":
      return dvCodedText("other care", "openehr", "238");
    case "math_function":
      return dvCodedText("actual", "openehr", "640");
    case "time":
    case "origin":
    case "start_time":
      return { _type: "DV_DATE_TIME", value: "2026-01-01T12:00:00" };
    case "narrative":
      return dvText("Generated instruction narrative");
    case "action_archetype_id":
      return "openEHR-EHR-ACTION.generated.v1";
    case "ism_transition":
      return {
        _type: "ISM_TRANSITION",
        current_state: dvCodedText("active", "openehr", "245"),
        transition: dvCodedText("initiate", "openehr", "535"),
        careflow_step: dvText("start"),
      };
    case "events":
    case "items":
    case "content":
      return [];
    case "data":
    case "description":
      return {
        _type: "ITEM_TREE",
        archetype_node_id: "at0001",
        name: dvText("Tree"),
        items: [],
      };
    default:
      if (attrName.endsWith("time")) {
        return { _type: "DV_DATE_TIME", value: "2026-01-01T12:00:00" };
      }
      return undefined;
  }
}

const MANDATORY_RM_ATTRS: Record<string, string[]> = {
  LOCATABLE: ["archetype_node_id", "name"],
  COMPOSITION: ["language", "territory", "category", "composer"],
  EVENT_CONTEXT: ["start_time", "setting"],
  ENTRY: ["language", "encoding", "subject"],
  OBSERVATION: ["data"],
  EVALUATION: ["data"],
  ADMIN_ENTRY: ["data"],
  INSTRUCTION: ["narrative"],
  ACTION: ["time", "ism_transition", "description"],
  ACTIVITY: ["description", "action_archetype_id"],
  HISTORY: ["origin", "events"],
  EVENT: ["time", "data"],
  POINT_EVENT: ["time", "data"],
  INTERVAL_EVENT: ["time", "data", "math_function"],
  CLUSTER: ["items"],
};

function mandatoryAttrsFor(rmType: string): string[] {
  const set = new Set<string>();
  if (isSubtypeOf(rmType, "LOCATABLE")) {
    for (const a of MANDATORY_RM_ATTRS.LOCATABLE) set.add(a);
  }
  if (isSubtypeOf(rmType, "ENTRY")) {
    for (const a of MANDATORY_RM_ATTRS.ENTRY) set.add(a);
  }
  for (const a of MANDATORY_RM_ATTRS[rmType] ?? []) set.add(a);
  return [...set];
}

function applyBoundCodeIfRequired(
  ctx: MaterializeContext,
  ownerRmType: string,
  attrName: string,
  value: unknown,
  scope: string | undefined,
): void {
  const required = rmRequiredTerminology(ownerRmType, attrName);
  if (!required || !value || typeof value !== "object") return;
  const rec = value as Record<string, unknown>;
  const dc = (rec.defining_code ?? rec) as Record<string, unknown>;
  const tid = typeof dc.terminology_id === "string"
    ? dc.terminology_id
    : (dc.terminology_id as { value?: string } | undefined)?.value;
  const code = typeof dc.code_string === "string" ? dc.code_string : undefined;
  if (!code || tid === required) return;

  const tables = [
    ...(scope ? [ctx.scopedBindings[scope]] : []),
    ctx.rootBindings,
  ].filter(Boolean) as TermBindings[];

  for (const t of tables) {
    const raw: string | undefined = t[required]?.[code];
    if (!raw) continue;
    const parsed: { terminology?: string; code?: string } | undefined =
      parseTermBinding(required, raw).binding;
    if (parsed?.terminology === required && parsed.code) {
      dc.terminology_id = { _type: "TERMINOLOGY_ID", value: required };
      dc.code_string = parsed.code;
      if (rec._type === "DV_CODED_TEXT") {
        rec.value = openehrCodeMeaning(parsed.code) ?? parsed.code;
      }
      return;
    }
  }
}

function roundToPrecision(val: number, precision: number | undefined): number {
  if (precision === undefined || precision < 0 || !Number.isInteger(precision)) {
    return val;
  }
  const factor = Math.pow(10, Math.min(precision, 6));
  return Math.round(val * factor) / factor;
}

function materializeNode(
  ctx: MaterializeContext,
  node: IrObjectNode,
  slot: number,
  parentRmType?: string,
): unknown {
  const { symbols } = ctx.compiled;
  const v = ctx.values;

  if (node.kind === "quantity") {
    const mag = getNum(v, symbols.qtyMagSym(node.key, slot)) ??
      node.quantityAssumed?.magnitude ?? 0;
    const units = getStr(v, symbols.qtyUnitsSym(node.key, slot)) ??
      node.quantityAssumed?.units ??
      node.quantityList?.[0]?.units ??
      "1";
    const prec = getNum(v, symbols.qtyPrecSym(node.key, slot));
    const roundedMag = roundToPrecision(mag, prec);
    const out: Record<string, unknown> = {
      _type: "DV_QUANTITY",
      magnitude: roundedMag,
      units: units || "1",
    };
    if (prec !== undefined && prec >= 0) out.precision = Math.trunc(prec);
    return out;
  }

  if (node.kind === "ordinal" || node.kind === "scale") {
    const val = getNum(v, symbols.ordValSym(node.key, slot)) ??
      node.ordinalList?.[0]?.value ?? 0;
    const code = getStr(v, symbols.ordSymCodeSym(node.key, slot)) ??
      node.ordinalList?.[0]?.symbolCode ?? "at0000";
    const tid = getStr(v, symbols.ordSymTermSym(node.key, slot)) ??
      node.ordinalList?.[0]?.symbolTerminologyId ?? "local";
    const label = termText(ctx, code, node.termScope) ?? code;
    return {
      _type: node.kind === "scale" ? "DV_SCALE" : "DV_ORDINAL",
      value: node.kind === "scale" ? val : Math.trunc(val),
      symbol: dvCodedText(label, tid || "local", code || "at0000"),
    };
  }

  if (node.kind === "terminology_code" || node.kind === "coded_text") {
    const code = getStr(v, symbols.codeStringSym(node.key, slot)) ??
      node.terminology?.defaultCode ??
      node.terminology?.assumedCode ??
      node.terminology?.allowedCodes[0] ??
      "at0000";
    const tid = getStr(v, symbols.termIdSym(node.key, slot)) ??
      node.terminology?.terminologyId ??
      (code.startsWith("at") || code.startsWith("id") ? "local" : "openehr");
    if (node.kind === "coded_text" || node.rmTypeName === "DV_CODED_TEXT") {
      const label = termText(ctx, code, node.termScope) ??
        (tid === "openehr" ? openehrCodeMeaning(code) : undefined) ??
        code;
      return dvCodedText(label, tid || "local", code || "at0000");
    }
    return codePhrase(tid || "local", code || "at0000");
  }

  if (node.kind === "primitive" && node.primitive) {
    const p = node.primitive;
    const sym = symbols.valueSym(node.key, slot);
    if (p.kind === "integer") {
      return Math.trunc(getNum(v, sym) ?? p.assumedValue ?? p.list?.[0] ?? 1);
    }
    if (p.kind === "real") {
      return getNum(v, sym) ?? p.assumedValue ?? p.list?.[0] ?? 1.0;
    }
    if (p.kind === "boolean") {
      return getBool(v, sym) ?? p.assumedValue ?? (p.trueValid ? true : false);
    }
    if (p.kind === "string") {
      const raw = getStr(v, sym);
      if (raw !== undefined) return raw;
      return p.assumedValue ?? p.list?.[0] ?? "Example value";
    }
    if (p.kind === "temporal") {
      return formatNumberToTemporal(
        getNum(v, sym),
        p.temporalKind,
        p.pattern,
      );
    }
  }

  const rmType = node.rmTypeName || "ITEM_TREE";
  const instance: Record<string, unknown> = { _type: rmType };

  if (
    !rmType.startsWith("DV_") &&
    isSubtypeOf(rmType, "LOCATABLE") &&
    ((node.useArchetypeRefAsNodeId && node.archetypeRef) || node.nodeId)
  ) {
    instance.archetype_node_id = node.useArchetypeRefAsNodeId && node.archetypeRef
      ? node.archetypeRef
      : node.nodeId;
    const label = node.label ??
      resolveLocatableLabel(
        node.nodeId,
        undefined,
        ctx.rootTerms,
        ctx.archetypeTerms,
        node.termScope,
      );
    if (label) instance.name = dvText(label);
  }

  // Fill RM attributes from template tree
  for (const attr of node.attributes) {
    if (attr.excluded) continue;
    const attrName = attr.rmAttributeName;
    if (!hasRmAttribute(rmType, attrName)) continue;

    // Skip derived attributes (e.g. EVENT.offset)
    if (
      attrName === "offset" &&
      (rmType === "EVENT" || rmType === "POINT_EVENT" ||
        rmType === "INTERVAL_EVENT")
    ) {
      continue;
    }

    if (!attr.isMultiple) {
      let chosen: { child: IrObjectNode; slot: number } | undefined;
      for (const child of attr.children) {
        if (child.excluded) continue;
        if (getBool(v, symbols.presenceSym(child.key, 0)) === true) {
          chosen = { child, slot: 0 };
          break;
        }
      }
      if (!chosen) continue;
      const val = materializeNode(ctx, chosen.child, 0, rmType);
      if (val !== undefined) {
        applyBoundCodeIfRequired(ctx, rmType, attrName, val, node.termScope);
        instance[attrName] = val;
      }
    } else {
      const items: unknown[] = [];
      for (const child of attr.children) {
        if (child.excluded) continue;
        for (let k = 0; k < child.slotCount; k++) {
          if (getBool(v, symbols.presenceSym(child.key, k)) === true) {
            const val = materializeNode(ctx, child, k, rmType);
            if (val !== undefined) {
              applyBoundCodeIfRequired(ctx, rmType, attrName, val, node.termScope);
              items.push(val);
            }
          }
        }
      }
      if (items.length > 0) {
        instance[attrName] = items;
      } else if (attr.existence.min > 0 || (attr.cardinality && attr.cardinality.min > 0)) {
        instance[attrName] = [];
      }
    }
  }

  // Special data-value synthesis for modeled fields
  if (rmType === "DV_PROPORTION") {
    const num = getNum(v, symbols.propNumSym(node.key, slot)) ?? 1;
    const den = getNum(v, symbols.propDenSym(node.key, slot)) ?? 1;
    const typ = getNum(v, symbols.propTypeSym(node.key, slot)) ?? 1;
    instance.numerator ??= num;
    instance.denominator ??= den === 0 ? 1 : den;
    instance.type ??= Math.trunc(typ);
  }
  if (rmType.startsWith("DV_INTERVAL")) {
    const loUnb = getBool(v, symbols.ivLowerUnbSym(node.key, slot)) ?? false;
    const upUnb = getBool(v, symbols.ivUpperUnbSym(node.key, slot)) ?? false;
    const loInc = getBool(v, symbols.ivLowerIncSym(node.key, slot)) ?? !loUnb;
    const upInc = getBool(v, symbols.ivUpperIncSym(node.key, slot)) ?? !upUnb;
    instance.lower_unbounded = loUnb;
    instance.upper_unbounded = upUnb;
    if (!loUnb) {
      instance.lower_included = loInc;
      instance.lower ??= getNum(v, symbols.ivLowerSym(node.key, slot)) ?? 0;
    }
    if (!upUnb) {
      instance.upper_included = upInc;
      instance.upper ??= getNum(v, symbols.ivUpperSym(node.key, slot)) ?? 10;
    }
  }
  if (rmType === "DV_TEXT" && (instance.value === undefined || instance.value === "")) {
    instance.value = node.label ?? "Example text";
  }
  if (rmType === "DV_CODED_TEXT") {
    instance.defining_code ??= codePhrase("local", node.nodeId ?? "at0000");
    if (instance.value === undefined || instance.value === "") {
      const dc = instance.defining_code as {
        terminology_id?: { value?: string };
        code_string?: string;
      };
      const codeStr = dc.code_string ?? "at0000";
      instance.value = resolveDvCodedTextValue(dc, {
        archetypeTerm: termText(ctx, codeStr, node.termScope),
        templateLabel: node.label,
      });
    }
  }
  if (rmType === "DV_BOOLEAN" && instance.value === undefined) {
    instance.value = true;
  }
  if (rmType === "DV_COUNT" && instance.magnitude === undefined) {
    instance.magnitude = 1;
  }
  if (rmType === "DV_DATE_TIME" && instance.value === undefined) {
    instance.value = "2026-01-01T12:00:00";
  }
  if (rmType === "DV_DATE" && instance.value === undefined) {
    instance.value = "2026-01-01";
  }
  if (rmType === "DV_TIME" && instance.value === undefined) {
    instance.value = "12:00:00";
  }
  if (rmType === "DV_DURATION" && instance.value === undefined) {
    instance.value = "PT1H";
  }
  if (rmType === "DV_URI" && instance.value === undefined) {
    instance.value = "https://example.org";
  }
  if (rmType === "DV_EHR_URI" && instance.value === undefined) {
    instance.value = "ehr://example";
  }
  if (rmType === "DV_IDENTIFIER") {
    instance.issuer ??= "example";
    instance.assigner ??= "example";
    instance.id ??= "example-id";
    instance.type ??= "example";
  }
  if (rmType === "DV_MULTIMEDIA") {
    instance.media_type ??= codePhrase("IANA_media-types", "text/plain");
    instance.size ??= 0;
    instance.uri ??= { _type: "DV_URI", value: "https://example.org/media" };
  }
  if (rmType === "DV_PARSABLE") {
    instance.value ??= "Example";
    instance.formalism ??= "text/plain";
  }
  if (rmType === "DV_QUANTITY") {
    instance.magnitude ??= 1;
    instance.units ??= "1";
  }
  if (rmType === "ELEMENT" && instance.value === undefined && instance.null_flavour === undefined) {
    instance.null_flavour = dvCodedText("no information", "openehr", "271");
  }

  // Ensure mandatory RM attributes exist
  for (const attrName of mandatoryAttrsFor(rmType)) {
    if (instance[attrName] !== undefined) continue;
    const def = defaultMandatoryValue(ctx, attrName, node);
    if (def !== undefined) instance[attrName] = def;
  }

  void parentRmType;
  return instance;
}

/** Materialize a solved SMT witness into a canonical RM JSON object. */
export function materializeSmtWitness(
  template: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  compiled: CompiledTemplateSmt,
  values: SmtValueMap,
  language?: string,
): Record<string, unknown> {
  const scoped = template as OperationalTemplateWithTermScopes & {
    archetype_term_bindings?: Record<string, TermBindings>;
    ontology?: {
      term_definitions?: Record<string, TermBag>;
      term_bindings?: TermBindings;
    };
  };
  const lang = language?.trim() || compiled.ir.language ||
    resolveTemplateLanguage(
      template as Parameters<typeof resolveTemplateLanguage>[0],
    );
  const ctx: MaterializeContext = {
    compiled,
    values,
    language: lang,
    rootTerms: selectTermBag(scoped.ontology?.term_definitions, lang),
    archetypeTerms: archetypeTermBagsForLanguage(scoped, lang),
    rootBindings: scoped.ontology?.term_bindings ?? {},
    scopedBindings: scoped.archetype_term_bindings ?? {},
  };
  return materializeNode(ctx, compiled.ir.root, 0) as Record<string, unknown>;
}

/**
 * Mandatory replay gate: runs `TemplateValidator`, `RMSpecificationValidator`,
 * and `validateArchetypeRules` on a synthesized RM instance.
 */
export function replayValidateInstance(
  instance: Record<string, unknown>,
  template: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
): ReplayValidationReport {
  const tplValidator = new TemplateValidator({
    validateInvariants: true,
    validateRMSpecification: true,
    validateTerminology: true,
    validateIntervals: true,
    validateUnits: true,
  });
  const tplRes = tplValidator.validate(instance, template);

  const rmValidator = new RMSpecificationValidator(true);
  const rmMsgs = rmValidator.validateInstance(
    instance,
    template.definition?.rm_type_name,
    "/",
  );
  const rmSpecErrors = rmMsgs.filter((m) => m.severity === "error");

  const ruleMsgs = validateArchetypeRules(instance, template);
  const ruleErrors = ruleMsgs.filter((m) => m.severity === "error");

  const warnings = [
    ...tplRes.warnings,
    ...rmMsgs.filter((m) => m.severity === "warning"),
    ...ruleMsgs.filter((m) => m.severity === "warning"),
  ];

  return {
    valid: tplRes.errors.length === 0 && rmSpecErrors.length === 0 &&
      ruleErrors.length === 0,
    templateErrors: tplRes.errors,
    rmSpecErrors,
    ruleErrors,
    warnings,
  };
}

function buildBlockingClause(
  compiled: CompiledTemplateSmt,
  values: SmtValueMap,
): string | undefined {
  const terms: string[] = [];
  for (const sym of compiled.symbols.allModelSymbols) {
    const meta = compiled.symbols.vars.get(sym);
    if (!meta || meta.field === "present" || meta.field.startsWith("attr:")) {
      continue;
    }
    const val = values.get(sym);
    if (val === undefined || val === null) continue;
    if (meta.sort === "Bool" && typeof val === "boolean") {
      terms.push(val ? `(not ${sym})` : sym);
    } else if (meta.sort === "Int" && typeof val === "number") {
      terms.push(`(not (= ${sym} ${smtIntLiteral(val)}))`);
    } else if (meta.sort === "Real" && typeof val === "number") {
      terms.push(`(not (= ${sym} ${smtRealLiteral(val)}))`);
    } else if (meta.sort === "String" && typeof val === "string") {
      terms.push(`(not (= ${sym} ${smtStringLiteral(val)}))`);
    }
  }
  if (!terms.length) return undefined;
  return terms.length === 1 ? terms[0] : `(or ${terms.join(" ")})`;
}

/**
 * Synthesize a constraint-satisfying canonical RM instance using Z3 and verify
 * it through the mandatory replay gate (`TemplateValidator` +
 * `RMSpecificationValidator` + `validateArchetypeRules`).
 */
export async function generateWithZ3(
  template: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  solver: SmtSolver,
  options?: GenerateWithZ3Options,
): Promise<Z3SynthesisResult> {
  const compiled = options?.compiled ?? compileTemplateToSmt(template, options);
  const mode = options?.mode ?? "example";
  const maxAttempts = Math.max(1, options?.maxRefinementAttempts ?? 3);
  const extraBase = (options?.extraAssertions ?? []).map((expr, i) => ({
    name: `q_extra_${i}`,
    expr,
    description: `Caller assertion ${i}`,
  }));

  const blockingClauses: string[] = [];
  let lastStats: BatchStats = {
    solverVersion: solver.version(),
    queryCount: 0,
    pass1Ms: 0,
    pass2ModelMs: 0,
    pass2CoreMs: 0,
    totalMs: 0,
  };
  let lastInstance: Record<string, unknown> | undefined;
  let lastReplay: ReplayValidationReport | undefined;
  let lastValues: SmtValueMap | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const queries: BatchedSmtQuery[] = [];
    const blockAsserts = blockingClauses.map((expr, i) => ({
      name: `q_block_${i}`,
      expr,
      description: `Blocking clause ${i}`,
    }));

    if (mode === "example" || mode === "maximal") {
      // Optimistically request all non-excluded nodes to be present first.
      const preferred = [...compiled.ir.nodesByKey.values()]
        .filter((n) => !n.excluded && !n.isChoiceAlternative && n.key !== compiled.ir.root.key)
        .map((n) => compiled.symbols.presenceSym(n.key, 0));
      if (preferred.length > 0) {
        queries.push({
          id: "gen_full",
          assertions: [
            ...extraBase,
            ...blockAsserts,
            ...preferred.map((sym, i) => ({ name: `q_pref_${i}`, expr: sym })),
          ],
          requestModel: true,
        });
      }
    }

    // Fallback: satisfy only mandatory/rule/caller constraints
    queries.push({
      id: "gen_base",
      assertions: [...extraBase, ...blockAsserts],
      requestModel: true,
    });

    const batch = await runBatchedSmtQueries(
      compiled,
      queries,
      solver,
      options?.limits,
    );
    lastStats = batch.stats;

    const fullRes = batch.results.get("gen_full");
    const baseRes = batch.results.get("gen_base")!;
    const picked = fullRes?.verdict === "sat" && fullRes.values
      ? fullRes
      : baseRes;

    if (picked.verdict !== "sat" || !picked.values) {
      return {
        status: picked.verdict,
        ...(picked.error ? { error: picked.error } : {}),
        attempts: attempt,
        ...(lastInstance ? { instance: lastInstance } : {}),
        ...(lastReplay ? { replay: lastReplay } : {}),
        ...(lastValues ? { witnessValues: lastValues } : {}),
        assumptions: compiled.assumptions,
        stats: lastStats,
        compiled,
      };
    }

    const instance = materializeSmtWitness(
      template,
      compiled,
      picked.values,
      options?.language,
    );
    const replay = replayValidateInstance(instance, template);
    lastInstance = instance;
    lastReplay = replay;
    lastValues = picked.values;

    if (replay.valid) {
      return {
        status: "sat",
        instance,
        replay,
        attempts: attempt,
        witnessValues: picked.values,
        assumptions: compiled.assumptions,
        stats: lastStats,
        compiled,
      };
    }

    const block = buildBlockingClause(compiled, picked.values);
    if (!block) break;
    blockingClauses.push(block);
  }

  return {
    status: "sat",
    instance: lastInstance,
    replay: lastReplay,
    attempts: maxAttempts,
    witnessValues: lastValues,
    error: "Z3 returned sat witnesses, but replay validation reported errors after refinement attempts",
    assumptions: compiled.assumptions,
    stats: lastStats,
    compiled,
  };
}

/**
 * Alias focused on counterexample synthesis (e.g. for `intehrgrator` /
 * `fhirconnect-ts` passing `extraAssertions` describing a violated postcondition).
 */
export async function synthesizeCounterexample(
  template: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  extraAssertions: string[],
  solver: SmtSolver,
  options?: Omit<GenerateWithZ3Options, "extraAssertions">,
): Promise<Z3SynthesisResult> {
  return await generateWithZ3(template, solver, {
    ...options,
    mode: options?.mode ?? "minimal",
    extraAssertions,
  });
}
