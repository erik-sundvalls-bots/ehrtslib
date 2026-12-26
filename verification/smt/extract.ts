/**
 * Extract a normalized {@link TemplateConstraintIr} from an AOM2
 * `OPERATIONAL_TEMPLATE` or `ARCHETYPE`.
 *
 * Pure TypeScript, zero WASM dependency. Never uses `.constructor.name` (#369).
 */

import * as openehr_am from "../../am/openehr_am.ts";
import type { TermDefinitionTable } from "../../am/util/ontology_merge.ts";
import { nodeIdToAtCode } from "../../generation/id_to_at_code.ts";
import { parseTermBinding } from "../../generation/term_binding.ts";
import { resolveTemplateLanguage } from "../../generation/term_codes.ts";
import {
  isPathArchetypeRef,
  lookupTermInBag,
  type OperationalTemplateWithTermScopes,
  termScopeOf,
  type TermScopeMeta,
  termTablesByScope,
} from "../../generation/term_scope.ts";
import {
  isQuantityTupleColumns,
  ordinalListFromTuple,
  quantityItemsFromTuple,
  scaleListFromTuple,
  tupleColumnNames,
} from "../../parser/attribute_tuple_support.ts";
import { collectTemplateAssertionSources } from "../../validation/archetype_rules.ts";
import { parseRuleStatement } from "../../validation/expression_ast.ts";
import { rmRequiredTerminology } from "../../validation/rm_specification_validator.ts";
import type {
  ExtractIrOptions,
  IrAssumption,
  IrAttributeNode,
  IrAttributeTuple,
  IrInterval,
  IrMultiplicity,
  IrObjectKind,
  IrObjectNode,
  IrOrdinalItem,
  IrPrimitiveConstraint,
  IrQuantityItem,
  IrRuleAssertion,
  IrTemporalKind,
  IrTerminologyConstraint,
  IrTupleCellConstraint,
  TemplateConstraintIr,
} from "./ir.ts";

type MultiplicityLike = {
  lower?: number;
  upper?: number;
  lower_unbounded?: boolean;
  upper_unbounded?: boolean;
  interval?: MultiplicityLike;
};

type RangeLike = {
  lower?: unknown;
  upper?: unknown;
  lower_included?: boolean;
  upper_included?: boolean;
  lower_unbounded?: boolean;
  upper_unbounded?: boolean;
};

type TermBindings = Record<string, Record<string, string>>;

interface ExtractContext {
  source: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE;
  language: string;
  maxMultiplicity: number;
  maxDepth: number;
  includeRmConstraints: boolean;
  includeRules: boolean;
  nodeCounter: number;
  attrCounter: number;
  nodesByKey: Map<string, IrObjectNode>;
  nodesByPath: Map<string, IrObjectNode[]>;
  attrsByKey: Map<string, IrAttributeNode>;
  assumptions: IrAssumption[];
  optionalNodeKeys: string[];
  choiceNodeKeys: string[];
  excludedNodeKeys: string[];
  mountNodesByArchetypeId: Map<string, IrObjectNode[]>;
  rootTerms: TermDefinitionTable;
  scopedTerms: Record<string, TermDefinitionTable>;
  rootValueSets: Record<string, string[]>;
  scopedValueSets: Record<string, Record<string, string[]>>;
  rootBindings: TermBindings;
  scopedBindings: Record<string, TermBindings>;
}

function readMultiplicity(
  raw: MultiplicityLike | undefined,
  defaultMin: number,
  defaultMax: number,
): IrMultiplicity {
  const interval = raw?.interval ?? raw;
  if (!interval) {
    return { min: defaultMin, max: defaultMax, unbounded: false };
  }
  const min = interval.lower_unbounded
    ? 0
    : Math.max(0, Number(interval.lower ?? defaultMin));
  const unbounded = interval.upper_unbounded === true;
  if (unbounded) {
    return { min, unbounded: true };
  }
  const rawUpper = interval.upper;
  const max = rawUpper === undefined || rawUpper === null
    ? defaultMax
    : Math.max(0, Number(rawUpper));
  return { min, max, unbounded: false };
}

function isExcludedMult(m: IrMultiplicity): boolean {
  return !m.unbounded && m.max === 0;
}

function readNumericInterval(
  range: RangeLike | undefined,
): IrInterval<number> | undefined {
  if (!range || typeof range !== "object") return undefined;
  const lowerUnbounded = range.lower_unbounded === true ||
    range.lower === undefined || range.lower === null;
  const upperUnbounded = range.upper_unbounded === true ||
    range.upper === undefined || range.upper === null;
  const lower = lowerUnbounded ? undefined : Number(range.lower);
  const upper = upperUnbounded ? undefined : Number(range.upper);
  if (
    (!lowerUnbounded && !Number.isFinite(lower)) ||
    (!upperUnbounded && !Number.isFinite(upper))
  ) {
    return undefined;
  }
  return {
    ...(lower !== undefined ? { lower } : {}),
    ...(upper !== undefined ? { upper } : {}),
    lowerIncluded: range.lower_included !== false,
    upperIncluded: range.upper_included !== false,
    lowerUnbounded,
    upperUnbounded,
  };
}

function readStringInterval(
  range: RangeLike | undefined,
): IrInterval<string> | undefined {
  if (!range || typeof range !== "object") return undefined;
  const lowerUnbounded = range.lower_unbounded === true ||
    range.lower === undefined || range.lower === null;
  const upperUnbounded = range.upper_unbounded === true ||
    range.upper === undefined || range.upper === null;
  return {
    ...(!lowerUnbounded ? { lower: String(range.lower) } : {}),
    ...(!upperUnbounded ? { upper: String(range.upper) } : {}),
    lowerIncluded: range.lower_included !== false,
    upperIncluded: range.upper_included !== false,
    lowerUnbounded,
    upperUnbounded,
  };
}

function normalizePathToAtCodes(path: string): string {
  return path.replace(/\[(id\d+(?:\.\d+)*)\]/g, (_m, idCode: string) => {
    return `[${nodeIdToAtCode(idCode)}]`;
  });
}

function lookupLabel(
  ctx: ExtractContext,
  nodeId: string | undefined,
  scope: string | undefined,
): string | undefined {
  if (!nodeId) return undefined;
  const tables: TermDefinitionTable[] = [
    ...(scope && ctx.scopedTerms[scope] ? [ctx.scopedTerms[scope]] : []),
    ctx.rootTerms,
  ];
  for (const table of tables) {
    const langBag = table[ctx.language] ?? table.en ?? Object.values(table)[0];
    if (!langBag) continue;
    const text = lookupTermInBag(langBag, nodeId);
    if (text?.trim()) {
      return text.trim();
    }
  }
  return undefined;
}

function normalizeValueSetMap(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string[]> = {};
  for (const [acCode, val] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(val)) {
      const members = val.filter((m): m is string =>
        typeof m === "string" && m.length > 0
      );
      if (members.length) out[acCode] = members;
    } else if (val && typeof val === "object") {
      const rawMembers = (val as { members?: unknown }).members;
      if (Array.isArray(rawMembers)) {
        const members = rawMembers.filter((m): m is string =>
          typeof m === "string" && m.length > 0
        );
        if (members.length) out[acCode] = members;
      } else if (typeof rawMembers === "string") {
        const members = rawMembers.split(",").map((s) => s.trim()).filter(
          Boolean,
        );
        if (members.length) out[acCode] = members;
      }
    }
  }
  return out;
}

function lookupValueSetMembers(
  ctx: ExtractContext,
  scope: string | undefined,
  acCode: string,
): string[] | undefined {
  if (scope) {
    const direct = ctx.scopedValueSets[scope]?.[acCode];
    if (direct?.length) return direct;
    const baseScope = scope.replace(/#.*$/, "");
    if (baseScope !== scope) {
      const base = ctx.scopedValueSets[baseScope]?.[acCode];
      if (base?.length) return base;
    }
  }
  const root = ctx.rootValueSets[acCode];
  return root?.length ? root : undefined;
}

function readBoundCodes(
  ctx: ExtractContext,
  scope: string | undefined,
  allowedCodes: string[],
  requiredTerminology: string | undefined,
): Record<string, string[]> | undefined {
  if (!requiredTerminology || !allowedCodes.length) return undefined;
  const tables: TermBindings[] = [];
  if (scope && ctx.scopedBindings[scope]) {
    tables.push(ctx.scopedBindings[scope]);
  }
  tables.push(ctx.rootBindings);
  const out: Record<string, string[]> = {};
  for (const localCode of allowedCodes) {
    const bound = new Set<string>();
    for (const table of tables) {
      const target: string | undefined = table?.[requiredTerminology]?.[localCode];
      if (typeof target !== "string") continue;
      const parsed: { terminology?: string; code?: string } | undefined =
        parseTermBinding(requiredTerminology, target).binding;
      if (parsed?.terminology === requiredTerminology && parsed.code) {
        bound.add(parsed.code);
      }
    }
    if (bound.size > 0) out[localCode] = [...bound];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isBooleanCarrier(rmType: string | undefined): boolean {
  if (!rmType) return false;
  const base = rmType.replace(/<.*$/, "").toUpperCase();
  return base === "DV_BOOLEAN" || base === "BOOLEAN";
}

function booleanLiteralTokensFromString(
  cStr: openehr_am.C_STRING,
): string[] | undefined {
  const list = (cStr as { list?: string[] }).list;
  const pattern = cStr.pattern;
  const raw = [
    ...(list ?? []),
    ...(pattern ? pattern.split(/[|,]/) : []),
  ].map((s) => s.trim()).filter(Boolean);
  if (!raw.length) return undefined;
  const lower = raw.map((s) => s.toLowerCase());
  if (!lower.every((t) => t === "true" || t === "false")) return undefined;
  return lower;
}

function extractPrimitive(
  cObject: openehr_am.C_OBJECT,
  parentRmType: string | undefined,
): IrPrimitiveConstraint | undefined {
  const inner = cObject instanceof openehr_am.C_PRIMITIVE_OBJECT &&
      !(cObject instanceof openehr_am.C_TERMINOLOGY_CODE)
    ? (cObject.item ?? cObject)
    : cObject;

  if (inner instanceof openehr_am.C_INTEGER) {
    const list = (inner as { list?: number[] }).list;
    const range = readNumericInterval(
      (inner as { range?: RangeLike }).range,
    );
    const assumed = inner.assumed_value?.value;
    return {
      kind: "integer",
      ...(list?.length ? { list: [...list] } : {}),
      ...(range ? { range } : {}),
      ...(typeof assumed === "number" ? { assumedValue: assumed } : {}),
    };
  }

  if (inner instanceof openehr_am.C_REAL) {
    const list = (inner as { list?: number[] }).list;
    const range = readNumericInterval(
      (inner as { range?: RangeLike }).range,
    );
    const assumed = (inner.assumed_value as { value?: number } | undefined)
      ?.value;
    return {
      kind: "real",
      ...(list?.length ? { list: [...list] } : {}),
      ...(range ? { range } : {}),
      ...(typeof assumed === "number" ? { assumedValue: assumed } : {}),
    };
  }

  if (inner instanceof openehr_am.C_BOOLEAN) {
    const assumed = inner.assumed_value?.value;
    return {
      kind: "boolean",
      trueValid: inner.true_valid !== false,
      falseValid: inner.false_valid !== false,
      ...(typeof assumed === "boolean" ? { assumedValue: assumed } : {}),
    };
  }

  if (inner instanceof openehr_am.C_STRING) {
    // Handle pre-#313 OPT shape where DV_BOOLEAN.value had C_STRING "True"|"False"
    if (isBooleanCarrier(parentRmType) || isBooleanCarrier(cObject.rm_type_name)) {
      const tokens = booleanLiteralTokensFromString(inner);
      if (tokens) {
        return {
          kind: "boolean",
          trueValid: tokens.includes("true"),
          falseValid: tokens.includes("false"),
        };
      }
    }
    const list = (inner as { list?: string[] }).list;
    const assumed = inner.assumed_value?.value;
    return {
      kind: "string",
      ...(list?.length ? { list: [...list] } : {}),
      ...(inner.list_open ? { listOpen: true } : {}),
      ...(inner.pattern ? { pattern: inner.pattern } : {}),
      ...(typeof assumed === "string" ? { assumedValue: assumed } : {}),
    };
  }

  const temporalKind: IrTemporalKind | undefined =
    inner instanceof openehr_am.C_DATE
      ? "date"
      : inner instanceof openehr_am.C_TIME
      ? "time"
      : inner instanceof openehr_am.C_DATE_TIME
      ? "date_time"
      : inner instanceof openehr_am.C_DURATION
      ? "duration"
      : undefined;

  if (temporalKind) {
    const pat = (inner as { pattern?: string; pattern_constraint?: string })
      .pattern ??
      (inner as { pattern_constraint?: string }).pattern_constraint;
    const range = readStringInterval(
      (inner as { range?: RangeLike }).range,
    );
    const assumedRaw = (inner as { assumed_value?: unknown }).assumed_value;
    const assumedValue = typeof assumedRaw === "string"
      ? assumedRaw
      : (assumedRaw && typeof assumedRaw === "object" && "value" in assumedRaw
        ? String((assumedRaw as { value?: unknown }).value)
        : undefined);
    return {
      kind: "temporal",
      temporalKind,
      ...(pat ? { pattern: pat } : {}),
      ...(range ? { range } : {}),
      ...(assumedValue !== undefined ? { assumedValue } : {}),
    };
  }

  return undefined;
}

function extractTerminology(
  ctx: ExtractContext,
  cObject: openehr_am.C_TERMINOLOGY_CODE | openehr_am.C_CODED_TEXT,
  scope: string | undefined,
  parentRmType: string | undefined,
  parentAttrName: string | undefined,
  aomPath: string,
): IrTerminologyConstraint {
  const rec = cObject as {
    terminology_id?: string;
    terminology?: string;
    code_list?: string[];
    constraint?: string;
    reference?: string;
    constraint_status?: number | { value?: number };
    assumed_value?: { code_string?: string };
    default_value?: { code_string?: string };
  };

  const rawConstraint = rec.constraint ?? rec.reference;
  const terminologyId = rec.terminology_id ?? rec.terminology;
  const codeList = Array.isArray(rec.code_list)
    ? rec.code_list.filter((c): c is string => typeof c === "string" && c.length > 0)
    : [];

  const isAcCode = typeof rawConstraint === "string" && /^ac\d+/i.test(rawConstraint);
  const expandedMembers = isAcCode && codeList.length === 0 && rawConstraint
    ? lookupValueSetMembers(ctx, scope, rawConstraint)
    : undefined;
  const allowedCodes = codeList.length > 0
    ? [...codeList]
    : (expandedMembers
      ? [...expandedMembers]
      : (rawConstraint && !isAcCode ? [rawConstraint] : []));

  const statusRaw = rec.constraint_status;
  const constraintStatus = typeof statusRaw === "number"
    ? statusRaw
    : typeof statusRaw === "object" && statusRaw !== null &&
        typeof statusRaw.value === "number"
    ? statusRaw.value
    : 0; // ADL2 default: required (0)

  const isOpen = allowedCodes.length === 0;
  if (isOpen) {
    ctx.assumptions.push({
      kind: "terminology-open",
      path: aomPath,
      message: isAcCode
        ? `Open value set ${rawConstraint} has no expanded code_list; modeled as open String`
        : "Terminology constraint has no enumerated codes; modeled as open String",
      detail: { rawConstraint, terminologyId },
    });
  } else if (constraintStatus > 0) {
    ctx.assumptions.push({
      kind: "terminology-non-required",
      path: aomPath,
      message: `Terminology constraint status=${constraintStatus} (non-required); any code may appear at runtime`,
      detail: { constraintStatus, rawConstraint, allowedCodes },
    });
  }

  const requiredTerm = parentAttrName
    ? rmRequiredTerminology(parentRmType, parentAttrName)
    : undefined;
  const boundCodes = readBoundCodes(ctx, scope, allowedCodes, requiredTerm);

  return {
    ...(terminologyId ? { terminologyId } : {}),
    allowedCodes,
    ...(boundCodes ? { boundCodes } : {}),
    isOpen,
    constraintStatus,
    ...(rawConstraint ? { rawConstraint } : {}),
    ...(rec.assumed_value?.code_string
      ? { assumedCode: rec.assumed_value.code_string }
      : {}),
    ...(rec.default_value?.code_string
      ? { defaultCode: rec.default_value.code_string }
      : {}),
  };
}

function extractQuantityList(
  cObject: openehr_am.C_QUANTITY,
): IrQuantityItem[] {
  const out: IrQuantityItem[] = [];
  const rawList = (cObject as {
    list?: Array<{
      units?: string;
      magnitude?: RangeLike;
      precision?: RangeLike;
    }>;
  }).list ?? [];

  for (const item of rawList) {
    const mag = readNumericInterval(item.magnitude);
    const prec = readNumericInterval(item.precision);
    out.push({
      ...(item.units !== undefined ? { units: item.units } : {}),
      ...(mag ? { magnitude: mag } : {}),
      ...(prec ? { precision: prec } : {}),
    });
  }

  // Fallback: derive from attribute_tuples when `list` is empty
  if (!out.length) {
    const tuples = (cObject as {
      attribute_tuples?: openehr_am.C_ATTRIBUTE_TUPLE[];
    }).attribute_tuples ?? [];
    for (const t of tuples) {
      if (!isQuantityTupleColumns(tupleColumnNames(t))) continue;
      for (const item of quantityItemsFromTuple(t)) {
        const mag = readNumericInterval(
          (item as { magnitude?: RangeLike }).magnitude,
        );
        const prec = readNumericInterval(
          (item as { precision?: RangeLike }).precision,
        );
        out.push({
          ...(item.units !== undefined ? { units: item.units } : {}),
          ...(mag ? { magnitude: mag } : {}),
          ...(prec ? { precision: prec } : {}),
        });
      }
    }
  }
  return out;
}

function extractOrdinalList(
  cObject: openehr_am.C_ORDINAL | openehr_am.C_SCALE,
): IrOrdinalItem[] {
  const isScale = cObject instanceof openehr_am.C_SCALE;
  const rawList = (cObject as {
    list?: Array<{
      value?: number;
      symbol?: {
        code_string?: string;
        terminology_id?: string | { value?: string };
        defining_code?: {
          code_string?: string;
          terminology_id?: string | { value?: string };
        };
      };
    }>;
  }).list ?? [];

  const fromItems = (
    items: typeof rawList,
  ): IrOrdinalItem[] =>
    items.map((item) => {
      const sym = item.symbol?.defining_code ?? item.symbol;
      const tid = typeof sym?.terminology_id === "string"
        ? sym.terminology_id
        : sym?.terminology_id?.value;
      return {
        ...(typeof item.value === "number" ? { value: item.value } : {}),
        ...(sym?.code_string ? { symbolCode: sym.code_string } : {}),
        ...(tid ? { symbolTerminologyId: tid } : {}),
      };
    });

  if (rawList.length > 0) return fromItems(rawList);

  const tuples = (cObject as {
    attribute_tuples?: openehr_am.C_ATTRIBUTE_TUPLE[];
  }).attribute_tuples ?? [];
  for (const t of tuples) {
    const cols = tupleColumnNames(t);
    if (!cols.includes("value") && !cols.includes("symbol")) continue;
    const list = isScale ? scaleListFromTuple(t) : ordinalListFromTuple(t);
    if (list.length > 0) {
      return fromItems(list as unknown as typeof rawList);
    }
  }
  return [];
}

function extractTupleCell(
  ctx: ExtractContext,
  cell: openehr_am.C_OBJECT,
  column: string,
  aomPath: string,
): IrTupleCellConstraint {
  if (cell instanceof openehr_am.C_TERMINOLOGY_CODE) {
    const codes = (cell as { code_list?: string[] }).code_list ??
      (cell.constraint ? [cell.constraint] : []);
    const cellTermId = (cell as { terminology_id?: string }).terminology_id;
    return {
      column,
      kind: "terminology",
      ...(cellTermId ? { terminologyId: cellTermId } : {}),
      allowedCodes: codes,
    };
  }
  if (cell instanceof openehr_am.C_PRIMITIVE_OBJECT) {
    const body = cell.item;
    if (body instanceof openehr_am.C_STRING) {
      const list = (body as { list?: string[] }).list;
      if (list?.length) {
        return { column, kind: "string", allowedStrings: [...list] };
      }
      if (body.pattern && body.pattern !== "*") {
        const parsed = parseSimpleIntervalPattern(body.pattern);
        if (parsed) return { column, kind: "interval", range: parsed };
        return { column, kind: "string", allowedStrings: [body.pattern] };
      }
    }
    if (body instanceof openehr_am.C_INTEGER) {
      const list = (body as { list?: number[] }).list;
      const range = readNumericInterval(
        (body as { range?: RangeLike }).range,
      );
      if (list?.length === 1) {
        return {
          column,
          kind: "integer",
          point: list[0],
          range: {
            lower: list[0],
            upper: list[0],
            lowerIncluded: true,
            upperIncluded: true,
            lowerUnbounded: false,
            upperUnbounded: false,
          },
        };
      }
      if (range) return { column, kind: "integer", range };
    }
    if (body instanceof openehr_am.C_REAL) {
      const list = (body as { list?: number[] }).list;
      const range = readNumericInterval(
        (body as { range?: RangeLike }).range,
      );
      if (list?.length === 1) {
        return {
          column,
          kind: "real",
          point: list[0],
          range: {
            lower: list[0],
            upper: list[0],
            lowerIncluded: true,
            upperIncluded: true,
            lowerUnbounded: false,
            upperUnbounded: false,
          },
        };
      }
      if (range) return { column, kind: "real", range };
    }
  }
  if (cell instanceof openehr_am.C_COMPLEX_OBJECT) {
    // Common ADL2 ordinal/scale tuple shape: DV_CODED_TEXT { defining_code matches {[atNNNN]} }
    const defAttr = cell.attributes?.find((a) =>
      a.rm_attribute_name === "defining_code"
    );
    const defChild = defAttr?.children?.[0];
    if (defChild) {
      return extractTupleCell(ctx, defChild, column, aomPath);
    }
  }
  ctx.assumptions.push({
    kind: "tuple-unsupported-cell",
    path: aomPath,
    message: `Tuple column '${column}' cell could not be lowered precisely; treated as unconstrained`,
  });
  return { column, kind: "any" };
}

function parseSimpleIntervalPattern(
  expr: string,
): IrInterval<number> | undefined {
  const t = expr.trim();
  const range = /^(.*?)\.\.(<)?(.*)$/.exec(t);
  if (range) {
    const lp = range[1].trim();
    const excUp = range[2] === "<";
    const up = range[3].trim();
    const lowerUnbounded = !lp || lp === "*";
    const upperUnbounded = !up || up === "*";
    const lowerIncluded = !lp.startsWith(">");
    const upperIncluded = !excUp && !up.startsWith("<");
    const lower = lowerUnbounded
      ? undefined
      : parseFloat(lp.replace(/^>/, ""));
    const upper = upperUnbounded
      ? undefined
      : parseFloat(up.replace(/^</, ""));
    if (
      (!lowerUnbounded && !Number.isFinite(lower)) ||
      (!upperUnbounded && !Number.isFinite(upper))
    ) {
      return undefined;
    }
    return {
      ...(lower !== undefined ? { lower } : {}),
      ...(upper !== undefined ? { upper } : {}),
      lowerIncluded,
      upperIncluded,
      lowerUnbounded,
      upperUnbounded,
    };
  }
  const exact = /^-?\d+(?:\.\d+)?$/.exec(t);
  if (exact) {
    const n = parseFloat(exact[0]);
    return {
      lower: n,
      upper: n,
      lowerIncluded: true,
      upperIncluded: true,
      lowerUnbounded: false,
      upperUnbounded: false,
    };
  }
  return undefined;
}

function extractGeneralTuples(
  ctx: ExtractContext,
  cObject: openehr_am.C_OBJECT,
  aomPath: string,
): IrAttributeTuple[] | undefined {
  const rawTuples = (cObject as {
    attribute_tuples?: openehr_am.C_ATTRIBUTE_TUPLE[];
  }).attribute_tuples;
  if (!rawTuples?.length) return undefined;
  const out: IrAttributeTuple[] = [];
  for (const tuple of rawTuples) {
    const cols = tupleColumnNames(tuple);
    if (!cols.length) continue;
    // Skip tuples already converted to quantityList / ordinalList
    if (
      cObject instanceof openehr_am.C_QUANTITY && isQuantityTupleColumns(cols)
    ) {
      continue;
    }
    if (
      (cObject instanceof openehr_am.C_ORDINAL ||
        cObject instanceof openehr_am.C_SCALE) &&
      cols.includes("value") &&
      cols.includes("symbol")
    ) {
      continue;
    }
    const rows: IrTupleCellConstraint[][] = [];
    for (const row of tuple.tuples ?? []) {
      const members = row.members ?? [];
      rows.push(
        cols.map((col, idx) =>
          members[idx]
            ? extractTupleCell(ctx, members[idx], col, aomPath)
            : { column: col, kind: "any" }
        ),
      );
    }
    if (rows.length > 0) out.push({ columns: cols, rows });
  }
  return out.length > 0 ? out : undefined;
}

function extractFixedNameValue(
  cObject: openehr_am.C_OBJECT,
): string | undefined {
  if (!(cObject instanceof openehr_am.C_COMPLEX_OBJECT)) return undefined;
  const nameAttr = cObject.attributes?.find((a) =>
    a.rm_attribute_name === "name"
  );
  const nameObj = nameAttr?.children?.[0];
  if (!(nameObj instanceof openehr_am.C_COMPLEX_OBJECT)) return undefined;
  const valAttr = nameObj.attributes?.find((a) =>
    a.rm_attribute_name === "value"
  );
  const valObj = valAttr?.children?.[0];
  const inner = valObj instanceof openehr_am.C_PRIMITIVE_OBJECT
    ? valObj.item
    : valObj;
  if (inner instanceof openehr_am.C_STRING) {
    const list = (inner as { list?: string[] }).list;
    if (list?.length === 1) return list[0];
  }
  return undefined;
}

function classifyObjectKind(cObject: openehr_am.C_OBJECT): IrObjectKind {
  if (cObject instanceof openehr_am.C_QUANTITY) return "quantity";
  if (cObject instanceof openehr_am.C_ORDINAL) return "ordinal";
  if (cObject instanceof openehr_am.C_SCALE) return "scale";
  if (cObject instanceof openehr_am.C_CODED_TEXT) return "coded_text";
  if (cObject instanceof openehr_am.C_TERMINOLOGY_CODE) {
    return "terminology_code";
  }
  if (cObject instanceof openehr_am.C_PRIMITIVE_OBJECT) return "primitive";
  if (cObject instanceof openehr_am.ARCHETYPE_SLOT) return "slot";
  if (cObject instanceof openehr_am.C_ARCHETYPE_ROOT) return "archetype_root";
  return "complex";
}

function buildObjectNode(
  ctx: ExtractContext,
  cObject: openehr_am.C_OBJECT,
  aomPath: string,
  rmPath: string,
  depth: number,
  siblingIndex: number,
  isChoiceAlternative: boolean,
  parentAttrKey: string | undefined,
  parentNodeKey: string | undefined,
  parentRmType: string | undefined,
  parentAttrName: string | undefined,
  parentTermScope: string | undefined,
  slotCount: number,
): IrObjectNode {
  const key = `n${ctx.nodeCounter++}`;
  const kind = classifyObjectKind(cObject);
  const rmTypeName = cObject.rm_type_name ??
    (kind === "quantity"
      ? "DV_QUANTITY"
      : kind === "ordinal"
      ? "DV_ORDINAL"
      : kind === "scale"
      ? "DV_SCALE"
      : kind === "coded_text"
      ? "DV_CODED_TEXT"
      : "LOCATABLE");
  const nodeId = cObject.node_id;
  const archetypeRef = cObject instanceof openehr_am.C_ARCHETYPE_ROOT
    ? cObject.archetype_ref
    : undefined;
  const useArchetypeRefAsNodeId = cObject instanceof openehr_am.C_ARCHETYPE_ROOT
    ? isPathArchetypeRef(cObject)
    : false;
  const termScope = termScopeOf(cObject as TermScopeMeta) ?? archetypeRef ??
    parentTermScope;
  const label = lookupLabel(ctx, nodeId, termScope);
  const occurrences = readMultiplicity(
    cObject.occurrences as MultiplicityLike | undefined,
    1,
    1,
  );
  const excluded = isExcludedMult(occurrences);
  const optional = !excluded && occurrences.min === 0;
  const normalizedPath = normalizePathToAtCodes(aomPath);

  const node: IrObjectNode = {
    key,
    aomPath,
    normalizedPath,
    rmPath,
    ...(parentAttrKey ? { parentAttrKey } : {}),
    ...(parentNodeKey ? { parentNodeKey } : {}),
    slotCount,
    siblingIndex,
    kind,
    rmTypeName,
    ...(nodeId ? { nodeId } : {}),
    ...(archetypeRef ? { archetypeRef } : {}),
    useArchetypeRefAsNodeId,
    ...(termScope ? { termScope } : {}),
    ...(label ? { label } : {}),
    occurrences,
    excluded,
    optional,
    isChoiceAlternative,
    attributes: [],
  };

  if (kind === "primitive") {
    node.primitive = extractPrimitive(cObject, parentRmType);
  }
  if (
    cObject instanceof openehr_am.C_TERMINOLOGY_CODE ||
    cObject instanceof openehr_am.C_CODED_TEXT
  ) {
    node.terminology = extractTerminology(
      ctx,
      cObject,
      termScope,
      parentRmType,
      parentAttrName,
      aomPath,
    );
  }
  if (cObject instanceof openehr_am.C_QUANTITY) {
    node.quantityList = extractQuantityList(cObject);
    const assumed = cObject.assumed_value as
      | { magnitude?: number; units?: string; precision?: number }
      | undefined;
    if (assumed && typeof assumed === "object") {
      node.quantityAssumed = {
        ...(typeof assumed.magnitude === "number"
          ? { magnitude: assumed.magnitude }
          : {}),
        ...(typeof assumed.units === "string" ? { units: assumed.units } : {}),
        ...(typeof assumed.precision === "number"
          ? { precision: assumed.precision }
          : {}),
      };
    }
  }
  if (
    cObject instanceof openehr_am.C_ORDINAL ||
    cObject instanceof openehr_am.C_SCALE
  ) {
    node.ordinalList = extractOrdinalList(cObject);
  }
  const generalTuples = extractGeneralTuples(ctx, cObject, aomPath);
  if (generalTuples) node.attributeTuples = generalTuples;

  const fixedName = extractFixedNameValue(cObject);
  if (fixedName) node.fixedNameValue = fixedName;

  ctx.nodesByKey.set(key, node);
  const pathList = ctx.nodesByPath.get(normalizedPath) ?? [];
  pathList.push(node);
  ctx.nodesByPath.set(normalizedPath, pathList);

  if (archetypeRef) {
    const mounts = ctx.mountNodesByArchetypeId.get(archetypeRef) ?? [];
    mounts.push(node);
    ctx.mountNodesByArchetypeId.set(archetypeRef, mounts);
  }
  if (!parentNodeKey) {
    const rootArchId = ctx.source.archetype_id?.value;
    if (rootArchId) {
      const mounts = ctx.mountNodesByArchetypeId.get(rootArchId) ?? [];
      mounts.push(node);
      ctx.mountNodesByArchetypeId.set(rootArchId, mounts);
    }
  }

  if (excluded) {
    ctx.excludedNodeKeys.push(key);
  } else {
    if (optional) ctx.optionalNodeKeys.push(key);
    if (isChoiceAlternative) ctx.choiceNodeKeys.push(key);
  }

  if (depth >= ctx.maxDepth) {
    ctx.assumptions.push({
      kind: "max-depth-truncated",
      path: aomPath,
      message: `Definition tree truncated at maxDepth=${ctx.maxDepth}`,
    });
    return node;
  }

  if (
    cObject instanceof openehr_am.C_COMPLEX_OBJECT &&
    cObject.attributes?.length
  ) {
    for (const cAttr of cObject.attributes) {
      const attrName = cAttr.rm_attribute_name;
      if (!attrName) continue;
      const attrNode = buildAttributeNode(
        ctx,
        cAttr,
        node,
        depth + 1,
      );
      node.attributes.push(attrNode);
    }
  }

  return node;
}

function buildAttributeNode(
  ctx: ExtractContext,
  cAttr: openehr_am.C_ATTRIBUTE,
  ownerNode: IrObjectNode,
  depth: number,
): IrAttributeNode {
  const attrName = cAttr.rm_attribute_name!;
  const isMultiple = cAttr instanceof openehr_am.C_MULTIPLE_ATTRIBUTE;
  const existence = readMultiplicity(
    cAttr.existence as MultiplicityLike | undefined,
    0,
    1,
  );
  const cardinality = isMultiple
    ? readMultiplicity(
      (cAttr as openehr_am.C_MULTIPLE_ATTRIBUTE).cardinality
        ?.interval as MultiplicityLike | undefined,
      0,
      1,
    )
    : undefined;
  const excluded = isExcludedMult(existence) ||
    (cardinality !== undefined && isExcludedMult(cardinality));
  const aomPath = ownerNode.aomPath === "/"
    ? `/${attrName}`
    : `${ownerNode.aomPath}/${attrName}`;
  const attrKey = `a${ctx.attrCounter++}`;

  const attrNode: IrAttributeNode = {
    key: attrKey,
    ownerNodeKey: ownerNode.key,
    rmAttributeName: attrName,
    aomPath,
    normalizedPath: normalizePathToAtCodes(aomPath),
    isMultiple,
    existence,
    ...(cardinality ? { cardinality } : {}),
    excluded,
    children: [],
  };
  ctx.attrsByKey.set(attrKey, attrNode);

  const rawChildren = cAttr.children ?? [];
  const isChoice = !isMultiple && rawChildren.length > 1;

  // Compute bounded slot counts for container children
  const slotCounts = rawChildren.map((child) => {
    if (!isMultiple) return 1;
    const occ = readMultiplicity(
      child.occurrences as MultiplicityLike | undefined,
      1,
      1,
    );
    if (isExcludedMult(occ)) return 1;
    if (!occ.unbounded && occ.max !== undefined && occ.max <= 1) return 1;
    const desired = occ.unbounded
      ? Math.max(occ.min, ctx.maxMultiplicity)
      : Math.max(occ.min, Math.min(occ.max ?? ctx.maxMultiplicity, ctx.maxMultiplicity));
    if (occ.unbounded || (occ.max !== undefined && occ.max > desired)) {
      ctx.assumptions.push({
        kind: "bounded-multiplicity",
        path: `${aomPath}[${child.node_id ?? child.rm_type_name ?? "?"}]`,
        message: `Bounded repeating child to K=${desired} slot(s) (declared upper=${occ.unbounded ? "*" : occ.max})`,
        detail: { bound: desired, declaredMin: occ.min, declaredMax: occ.unbounded ? "*" : occ.max },
      });
    }
    return Math.max(1, desired);
  });

  // If container cardinality.min exceeds sum of capped child slots, bump extensible children
  if (isMultiple && cardinality && cardinality.min > 0) {
    let total = slotCounts.reduce((acc, s, idx) => {
      const occ = readMultiplicity(
        rawChildren[idx].occurrences as MultiplicityLike | undefined,
        1,
        1,
      );
      return acc + (isExcludedMult(occ) ? 0 : s);
    }, 0);
    for (let i = 0; i < rawChildren.length && total < cardinality.min; i++) {
      const occ = readMultiplicity(
        rawChildren[i].occurrences as MultiplicityLike | undefined,
        1,
        1,
      );
      if (isExcludedMult(occ)) continue;
      const room = occ.unbounded
        ? cardinality.min - total
        : Math.max(0, (occ.max ?? 1) - slotCounts[i]);
      if (room > 0) {
        const add = Math.min(room, cardinality.min - total);
        slotCounts[i] += add;
        total += add;
      }
    }
  }

  for (let i = 0; i < rawChildren.length; i++) {
    const child = rawChildren[i];
    const idSeg = child instanceof openehr_am.C_ARCHETYPE_ROOT &&
        isPathArchetypeRef(child) && child.archetype_ref
      ? `[${child.archetype_ref}]`
      : (child.node_id && child.node_id !== "id9999"
        ? `[${child.node_id}]`
        : "");
    const childAomPath = `${aomPath}${idSeg}`;
    const childRmPath = isMultiple
      ? `${ownerNode.rmPath === "/" ? "" : ownerNode.rmPath}/${attrName}[0]`
      : `${ownerNode.rmPath === "/" ? "" : ownerNode.rmPath}/${attrName}`;
    attrNode.children.push(
      buildObjectNode(
        ctx,
        child,
        childAomPath,
        childRmPath,
        depth,
        i,
        isChoice,
        attrKey,
        ownerNode.key,
        ownerNode.rmTypeName,
        attrName,
        ownerNode.termScope,
        slotCounts[i],
      ),
    );
  }

  return attrNode;
}

function extractRules(ctx: ExtractContext): IrRuleAssertion[] {
  if (!ctx.includeRules) return [];
  const sources = collectTemplateAssertionSources(ctx.source);
  const out: IrRuleAssertion[] = [];
  let idx = 0;
  for (const src of sources) {
    const mounts = ctx.mountNodesByArchetypeId.get(src.archetypeId) ??
      [ctx.nodesByKey.get("n0")!];
    for (const mount of mounts) {
      if (!mount) continue;
      for (const assertion of src.assertions) {
        const raw = assertion.string_expression?.trim();
        if (!raw) continue;
        const parsed = parseRuleStatement(raw, assertion.tag);
        const id = `r${idx++}`;
        if (parsed.ok) {
          out.push({
            id,
            archetypeId: src.archetypeId,
            mountPath: mount.aomPath,
            mountNodeKey: mount.key,
            ...(parsed.statement.kind === "assertion" && parsed.statement.tag
              ? { tag: parsed.statement.tag }
              : (assertion.tag ? { tag: assertion.tag } : {})),
            raw,
            statement: parsed.statement,
          });
        } else {
          out.push({
            id,
            archetypeId: src.archetypeId,
            mountPath: mount.aomPath,
            mountNodeKey: mount.key,
            ...(assertion.tag ? { tag: assertion.tag } : {}),
            raw,
            parseError: parsed.reason,
          });
          ctx.assumptions.push({
            kind: "rule-unsupported",
            path: `${mount.aomPath}#rules:${assertion.tag ?? id}`,
            message: `Rule could not be parsed into typed AST: ${parsed.reason}`,
            detail: { raw, archetypeId: src.archetypeId },
          });
        }
      }
    }
  }
  return out;
}

/**
 * Extract normalized Constraint IR from an `OPERATIONAL_TEMPLATE` or `ARCHETYPE`.
 */
export function extractConstraintIr(
  source: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  options?: ExtractIrOptions,
): TemplateConstraintIr {
  if (!source.definition) {
    throw new Error("Template/archetype has no definition");
  }
  const language = options?.language?.trim() ||
    resolveTemplateLanguage(source as Parameters<typeof resolveTemplateLanguage>[0]);
  const maxMultiplicity = Math.max(1, options?.maxMultiplicity ?? 2);
  const maxDepth = Math.max(1, options?.maxDepth ?? 40);
  const includeRmConstraints = options?.includeRmConstraints ?? true;
  const includeRules = options?.includeRules ?? true;

  const scoped = source as OperationalTemplateWithTermScopes & {
    archetype_term_bindings?: Record<string, TermBindings>;
    archetype_value_sets?: Record<string, unknown>;
    component_terminologies?: Record<string, { value_sets?: unknown }>;
    ontology?: {
      term_definitions?: TermDefinitionTable;
      term_bindings?: TermBindings;
      value_sets?: unknown;
    };
  };

  const scopedValueSets: Record<string, Record<string, string[]>> = {};
  if (scoped.archetype_value_sets && typeof scoped.archetype_value_sets === "object") {
    for (const [scope, rawMap] of Object.entries(scoped.archetype_value_sets)) {
      const norm = normalizeValueSetMap(rawMap);
      if (Object.keys(norm).length) scopedValueSets[scope] = norm;
    }
  }
  if (scoped.component_terminologies && typeof scoped.component_terminologies === "object") {
    for (const [scope, term] of Object.entries(scoped.component_terminologies)) {
      const norm = normalizeValueSetMap(term?.value_sets);
      if (Object.keys(norm).length) {
        scopedValueSets[scope] = { ...(scopedValueSets[scope] ?? {}), ...norm };
      }
    }
  }

  const ctx: ExtractContext = {
    source,
    language,
    maxMultiplicity,
    maxDepth,
    includeRmConstraints,
    includeRules,
    nodeCounter: 0,
    attrCounter: 0,
    nodesByKey: new Map(),
    nodesByPath: new Map(),
    attrsByKey: new Map(),
    assumptions: [],
    optionalNodeKeys: [],
    choiceNodeKeys: [],
    excludedNodeKeys: [],
    mountNodesByArchetypeId: new Map(),
    rootTerms: scoped.ontology?.term_definitions ?? {},
    scopedTerms: termTablesByScope(scoped),
    rootValueSets: normalizeValueSetMap(scoped.ontology?.value_sets),
    scopedValueSets,
    rootBindings: scoped.ontology?.term_bindings ?? {},
    scopedBindings: scoped.archetype_term_bindings ?? {},
  };

  const root = buildObjectNode(
    ctx,
    source.definition,
    "/",
    "/",
    0,
    0,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    source.archetype_id?.value,
    1,
  );

  // Also extract component rules when explicitly supplied
  const rules = extractRules(ctx);
  if (includeRules && options?.componentArchetypes?.length) {
    const extraSources = collectTemplateAssertionSources(source, {
      componentArchetypes: options.componentArchetypes as openehr_am.ARCHETYPE[],
    });
    const existingKeys = new Set(
      rules.map((r) => `${r.archetypeId}:${r.tag ?? ""}:${r.raw}`),
    );
    let idx = rules.length;
    for (const src of extraSources) {
      const mounts = ctx.mountNodesByArchetypeId.get(src.archetypeId) ?? [root];
      for (const mount of mounts) {
        for (const assertion of src.assertions) {
          const raw = assertion.string_expression?.trim();
          if (!raw) continue;
          const dedupKey = `${src.archetypeId}:${assertion.tag ?? ""}:${raw}`;
          if (existingKeys.has(dedupKey)) continue;
          existingKeys.add(dedupKey);
          const parsed = parseRuleStatement(raw, assertion.tag);
          const id = `r${idx++}`;
          if (parsed.ok) {
            rules.push({
              id,
              archetypeId: src.archetypeId,
              mountPath: mount.aomPath,
              mountNodeKey: mount.key,
              ...(assertion.tag ? { tag: assertion.tag } : {}),
              raw,
              statement: parsed.statement,
            });
          } else {
            rules.push({
              id,
              archetypeId: src.archetypeId,
              mountPath: mount.aomPath,
              mountNodeKey: mount.key,
              ...(assertion.tag ? { tag: assertion.tag } : {}),
              raw,
              parseError: parsed.reason,
            });
          }
        }
      }
    }
  }

  const archetypeId = source.archetype_id?.value ?? "unknown";
  const templateId =
    (source as { template_id?: { value?: string } }).template_id?.value ??
      archetypeId;

  return {
    templateId,
    archetypeId,
    language,
    root,
    nodesByKey: ctx.nodesByKey,
    nodesByPath: ctx.nodesByPath,
    attrsByKey: ctx.attrsByKey,
    rules,
    assumptions: ctx.assumptions,
    optionalNodeKeys: ctx.optionalNodeKeys,
    choiceNodeKeys: ctx.choiceNodeKeys,
    excludedNodeKeys: ctx.excludedNodeKeys,
    options: {
      maxMultiplicity,
      maxDepth,
      language,
      includeRmConstraints,
      includeRules,
    },
  };
}
