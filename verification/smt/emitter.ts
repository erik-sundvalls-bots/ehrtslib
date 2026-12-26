/**
 * Pure TypeScript SMT-LIB 2.6 compiler for openEHR Archetypes and Operational
 * Templates (zero WASM dependency).
 *
 * Emits a self-contained SMT-LIB2 preamble plus a {@link SmtSymbolTable}
 * mapping every solver variable and `:named` assertion back to AOM/RM paths
 * and human-readable descriptions.
 */

import type * as openehr_am from "../../am/openehr_am.ts";
import { nodeIdToAtCode } from "../../generation/id_to_at_code.ts";
import type { RuleExpr } from "../../validation/expression_ast.ts";
import { extractConstraintIr } from "./extract.ts";
import type {
  ExtractIrOptions,
  IrAssumption,
  IrAttributeNode,
  IrAttributeTuple,
  IrInterval,
  IrObjectNode,
  IrPrimitiveConstraint,
  IrRuleAssertion,
  IrTerminologyConstraint,
  IrTupleCellConstraint,
  TemplateConstraintIr,
} from "./ir.ts";
import {
  smtIntLiteral,
  smtRealLiteral,
  smtStringLiteral,
  translateRegexToSmtRegLan,
} from "./regex_smt.ts";
import { DEFAULT_SOLVER_LIMITS, type SolverLimits } from "./solver.ts";

export const JS_MAX_SAFE_INTEGER = 9_007_199_254_740_991;
export const DEFAULT_REAL_ABS_BOUND = 1e12;

export type SmtSort = "Bool" | "Int" | "Real" | "String";

export interface SmtAssertionMeta {
  name: string;
  kind:
    | "root"
    | "existence"
    | "occurrence"
    | "cardinality"
    | "choice"
    | "symmetry"
    | "exclusion"
    | "primitive"
    | "regex"
    | "terminology"
    | "quantity"
    | "ordinal"
    | "tuple"
    | "temporal"
    | "rule"
    | "rm_invariant"
    | "json_bounds"
    | "query";
  path: string;
  nodeKey?: string;
  ruleTag?: string;
  description: string;
}

export interface SmtVarMeta {
  symbol: string;
  sort: SmtSort;
  nodeKey: string;
  slot: number;
  field: string;
  aomPath: string;
}

export interface SmtSymbolTable {
  vars: Map<string, SmtVarMeta>;
  assertions: Map<string, SmtAssertionMeta>;
  presenceSym: (nodeKey: string, slot: number) => string;
  attrPresentSym: (attrKey: string, parentSlot: number) => string;
  valueSym: (nodeKey: string, slot: number) => string;
  codeStringSym: (nodeKey: string, slot: number) => string;
  termIdSym: (nodeKey: string, slot: number) => string;
  qtyMagSym: (nodeKey: string, slot: number) => string;
  qtyUnitsSym: (nodeKey: string, slot: number) => string;
  qtyPrecSym: (nodeKey: string, slot: number) => string;
  ordValSym: (nodeKey: string, slot: number) => string;
  ordSymCodeSym: (nodeKey: string, slot: number) => string;
  ordSymTermSym: (nodeKey: string, slot: number) => string;
  propNumSym: (nodeKey: string, slot: number) => string;
  propDenSym: (nodeKey: string, slot: number) => string;
  propTypeSym: (nodeKey: string, slot: number) => string;
  ivLowerSym: (nodeKey: string, slot: number) => string;
  ivUpperSym: (nodeKey: string, slot: number) => string;
  ivLowerUnbSym: (nodeKey: string, slot: number) => string;
  ivUpperUnbSym: (nodeKey: string, slot: number) => string;
  ivLowerIncSym: (nodeKey: string, slot: number) => string;
  ivUpperIncSym: (nodeKey: string, slot: number) => string;
  tupleColSym: (nodeKey: string, slot: number, col: string) => string;
  /** Value symbols for `(get-value (...))` witness extraction. */
  allModelSymbols: string[];
}

export interface CompileSmtOptions extends ExtractIrOptions {
  /** Prefix for all declared symbols (useful when encoding two templates together). */
  symbolPrefix?: string;
  /** Add IEEE-754 safe integer bounds (±(2^53 - 1)) and finite Real bounds (default true). */
  enforceJsonSafeBounds?: boolean;
  /** Optional opt-in finite UCUM equivalence table (default false). */
  enableFiniteUcumEquivalence?: boolean;
}

export interface RenderPreambleOptions {
  named?: boolean;
  produceModels?: boolean;
  produceUnsatCores?: boolean;
  limits?: SolverLimits;
  /** Skip emitting `(set-option ...)` lines (for combined scripts). */
  omitOptions?: boolean;
}

export interface CompiledTemplateSmt {
  ir: TemplateConstraintIr;
  /** Unnamed SMT-LIB2 preamble with default limits. */
  smt2Preamble: string;
  /** Render the preamble with explicit solver options / `:named` assertion labels. */
  renderPreamble: (opts?: RenderPreambleOptions) => string;
  symbols: SmtSymbolTable;
  assumptions: IrAssumption[];
  /** Raw assertion records for reuse (e.g. subsumption negation). */
  declarations: string[];
  assertions: Array<{ meta: SmtAssertionMeta; expr: string }>;
}

const RM_TERMINOLOGY_GROUPS: Record<string, { terminology: string; codes: string[] }> = {
  "COMPOSITION.category": { terminology: "openehr", codes: ["431", "433", "451"] },
  "EVENT_CONTEXT.setting": {
    terminology: "openehr",
    codes: [
      "225", "227", "228", "229", "230", "231", "232", "233", "234", "235",
      "236", "237", "238", "802",
    ],
  },
  "DV_ORDERED.normal_status": {
    terminology: "openehr",
    codes: ["HHH", "HH", "H", "N", "L", "LL", "LLL"],
  },
  "INTERVAL_EVENT.math_function": {
    terminology: "openehr",
    codes: [
      "144", "145", "146", "147", "148", "149", "267", "268", "521", "522",
      "640",
    ],
  },
  "ISM_TRANSITION.current_state": {
    terminology: "openehr",
    codes: ["245", "524", "526", "527", "528", "529", "530", "531", "532", "533"],
  },
  "ATTESTATION.reason": { terminology: "openehr", codes: ["240", "648"] },
  "AUDIT_DETAILS.change_type": {
    terminology: "openehr",
    codes: ["249", "250", "251", "252", "253", "523", "666"],
  },
};

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

function durationNominalSeconds(value: string): number | undefined {
  const match =
    /^(-)?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
      .exec(value.trim());
  if (!match || !/\d/.test(value)) return undefined;
  const num = (idx: number) => (match[idx] ? Number(match[idx]) : 0);
  const days = (num(2) * 12 + num(3)) * (365.2425 / 12) + num(4) * 7 + num(5);
  const seconds = (days * 24 + num(6)) * 3600 + num(7) * 60 + num(8);
  return (match[1] ? -1 : 1) * seconds;
}

function temporalToComparableNumber(
  value: string,
  temporalKind: "date" | "time" | "date_time" | "duration",
): number | undefined {
  if (temporalKind === "duration") return durationNominalSeconds(value);
  const s = value.trim();
  if (temporalKind === "date") {
    const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(s);
    if (!m) return undefined;
    const y = Number(m[1]);
    const mo = m[2] ? Number(m[2]) : 1;
    const d = m[3] ? Number(m[3]) : 1;
    return y * 10000 + mo * 100 + d;
  }
  if (temporalKind === "time") {
    const m = /^(\d{2})(?::(\d{2})(?::(\d{2}))?)?/.exec(s);
    if (!m) return undefined;
    const h = Number(m[1]);
    const mi = m[2] ? Number(m[2]) : 0;
    const sec = m[3] ? Number(m[3]) : 0;
    return h * 3600 + mi * 60 + sec;
  }
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2})(?::(\d{2})(?::(\d{2}))?)?)?)?)?/.exec(s);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = m[2] ? Number(m[2]) : 1;
  const d = m[3] ? Number(m[3]) : 1;
  const h = m[4] ? Number(m[4]) : 0;
  const mi = m[5] ? Number(m[5]) : 0;
  const sec = m[6] ? Number(m[6]) : 0;
  return (((y * 100 + mo) * 100 + d) * 86400) + h * 3600 + mi * 60 + sec;
}

class SmtBuilder {
  readonly prefix: string;
  readonly vars = new Map<string, SmtVarMeta>();
  readonly declared = new Set<string>();
  readonly declarations: string[] = [];
  readonly assertions: Array<{ meta: SmtAssertionMeta; expr: string }> = [];
  readonly assertionMap = new Map<string, SmtAssertionMeta>();
  readonly allModelSymbols: string[] = [];
  readonly assumptions: IrAssumption[];
  readonly enforceJsonSafeBounds: boolean;
  readonly enableFiniteUcumEquivalence: boolean;
  private assertCounter = 0;

  constructor(
    readonly ir: TemplateConstraintIr,
    options?: CompileSmtOptions,
  ) {
    this.prefix = options?.symbolPrefix ? `${sanitizeIdent(options.symbolPrefix)}_` : "";
    this.assumptions = [...ir.assumptions];
    this.enforceJsonSafeBounds = options?.enforceJsonSafeBounds ?? true;
    this.enableFiniteUcumEquivalence = options?.enableFiniteUcumEquivalence ?? false;

    if (this.enforceJsonSafeBounds) {
      this.assumptions.push({
        kind: "safe-json-int-bounds",
        path: "/",
        message: `Integer variables bounded to IEEE-754 safe range ±${JS_MAX_SAFE_INTEGER}`,
      });
      this.assumptions.push({
        kind: "real-vs-float64",
        path: "/",
        message: `Real variables use mathematical SMT Real sort (bounded to ±${DEFAULT_REAL_ABS_BOUND}) rather than IEEE-754 binary64 rounding`,
      });
    }
    if (!this.enableFiniteUcumEquivalence) {
      this.assumptions.push({
        kind: "ucum-uninterpreted",
        path: "/",
        message: "UCUM unit strings are matched verbatim; unit dimension equivalence is deferred to UcumService replay",
      });
    }
  }

  presenceSym = (nodeKey: string, slot: number) =>
    `${this.prefix}p_${nodeKey}_${slot}`;
  attrPresentSym = (attrKey: string, parentSlot: number) =>
    `${this.prefix}ap_${attrKey}_${parentSlot}`;
  valueSym = (nodeKey: string, slot: number) =>
    `${this.prefix}v_${nodeKey}_${slot}`;
  codeStringSym = (nodeKey: string, slot: number) =>
    `${this.prefix}cs_${nodeKey}_${slot}`;
  termIdSym = (nodeKey: string, slot: number) =>
    `${this.prefix}tid_${nodeKey}_${slot}`;
  qtyMagSym = (nodeKey: string, slot: number) =>
    `${this.prefix}qm_${nodeKey}_${slot}`;
  qtyUnitsSym = (nodeKey: string, slot: number) =>
    `${this.prefix}qu_${nodeKey}_${slot}`;
  qtyPrecSym = (nodeKey: string, slot: number) =>
    `${this.prefix}qp_${nodeKey}_${slot}`;
  ordValSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ov_${nodeKey}_${slot}`;
  ordSymCodeSym = (nodeKey: string, slot: number) =>
    `${this.prefix}oc_${nodeKey}_${slot}`;
  ordSymTermSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ot_${nodeKey}_${slot}`;
  propNumSym = (nodeKey: string, slot: number) =>
    `${this.prefix}pn_${nodeKey}_${slot}`;
  propDenSym = (nodeKey: string, slot: number) =>
    `${this.prefix}pd_${nodeKey}_${slot}`;
  propTypeSym = (nodeKey: string, slot: number) =>
    `${this.prefix}pt_${nodeKey}_${slot}`;
  ivLowerSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ivl_${nodeKey}_${slot}`;
  ivUpperSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ivu_${nodeKey}_${slot}`;
  ivLowerUnbSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ivlu_${nodeKey}_${slot}`;
  ivUpperUnbSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ivuu_${nodeKey}_${slot}`;
  ivLowerIncSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ivli_${nodeKey}_${slot}`;
  ivUpperIncSym = (nodeKey: string, slot: number) =>
    `${this.prefix}ivui_${nodeKey}_${slot}`;
  tupleColSym = (nodeKey: string, slot: number, col: string) =>
    `${this.prefix}tc_${nodeKey}_${slot}_${sanitizeIdent(col)}`;

  declareVar(
    symbol: string,
    sort: SmtSort,
    nodeKey: string,
    slot: number,
    field: string,
    aomPath: string,
    includeInModel = true,
  ): string {
    if (this.declared.has(symbol)) return symbol;
    this.declared.add(symbol);
    this.declarations.push(`(declare-const ${symbol} ${sort})`);
    this.vars.set(symbol, { symbol, sort, nodeKey, slot, field, aomPath });
    if (includeInModel) this.allModelSymbols.push(symbol);

    if (this.enforceJsonSafeBounds) {
      if (sort === "Int") {
        this.addAssertion(
          `(=> true (and (>= ${symbol} ${smtIntLiteral(-JS_MAX_SAFE_INTEGER)}) (<= ${symbol} ${smtIntLiteral(JS_MAX_SAFE_INTEGER)})))`,
          {
            kind: "json_bounds",
            path: aomPath,
            nodeKey,
            description: `IEEE-754 safe Int bound on ${field}`,
          },
        );
      } else if (sort === "Real") {
        this.addAssertion(
          `(and (>= ${symbol} ${smtRealLiteral(-DEFAULT_REAL_ABS_BOUND)}) (<= ${symbol} ${smtRealLiteral(DEFAULT_REAL_ABS_BOUND)}))`,
          {
            kind: "json_bounds",
            path: aomPath,
            nodeKey,
            description: `Finite Real bound on ${field}`,
          },
        );
      }
    }
    return symbol;
  }

  addAssertion(
    expr: string,
    meta: Omit<SmtAssertionMeta, "name">,
  ): string {
    const name = `${this.prefix}a_${meta.kind}_${this.assertCounter++}`;
    const fullMeta: SmtAssertionMeta = { name, ...meta };
    this.assertionMap.set(name, fullMeta);
    this.assertions.push({ meta: fullMeta, expr });
    return name;
  }

  build(): void {
    const root = this.ir.root;
    const rootPres = this.declareVar(
      this.presenceSym(root.key, 0),
      "Bool",
      root.key,
      0,
      "present",
      root.aomPath,
    );
    this.addAssertion(rootPres, {
      kind: "root",
      path: root.aomPath,
      nodeKey: root.key,
      description: `Root ${root.rmTypeName} is always present`,
    });

    this.emitObjectNode(root, 0, undefined);

    if (this.ir.options.includeRules) {
      this.emitAllRules();
    }
  }

  private emitObjectNode(
    node: IrObjectNode,
    slot: number,
    parentPres: string | undefined,
  ): void {
    const pres = this.declareVar(
      this.presenceSym(node.key, slot),
      "Bool",
      node.key,
      slot,
      "present",
      node.aomPath,
    );

    if (node.excluded) {
      this.addAssertion(`(not ${pres})`, {
        kind: "exclusion",
        path: node.aomPath,
        nodeKey: node.key,
        description: `Prohibited node ${node.aomPath} (occurrences 0..0)`,
      });
    }

    if (parentPres) {
      this.addAssertion(`(=> ${pres} ${parentPres})`, {
        kind: "existence",
        path: node.aomPath,
        nodeKey: node.key,
        description: `Node ${node.aomPath} requires parent presence`,
      });
    }

    // Leaf / domain constraints
    if (node.primitive) {
      this.emitPrimitive(node, slot, pres, node.primitive);
    }
    if (node.terminology) {
      this.emitTerminology(node, slot, pres, node.terminology);
    }
    if (node.kind === "quantity") {
      this.emitQuantity(node, slot, pres);
    }
    if (node.kind === "ordinal" || node.kind === "scale") {
      this.emitOrdinalOrScale(node, slot, pres);
    }
    if (node.attributeTuples?.length) {
      for (const tuple of node.attributeTuples) {
        this.emitGeneralTuple(node, slot, pres, tuple);
      }
    }

    // RM-level structural / invariant constraints on common data value types
    if (this.ir.options.includeRmConstraints) {
      this.emitRmInvariantsForNode(node, slot, pres);
    }

    // Descend into attributes
    for (const attr of node.attributes) {
      this.emitAttributeNode(attr, slot, pres);
    }
  }

  private emitAttributeNode(
    attr: IrAttributeNode,
    parentSlot: number,
    parentPres: string,
  ): void {
    const attrPres = this.declareVar(
      this.attrPresentSym(attr.key, parentSlot),
      "Bool",
      attr.ownerNodeKey,
      parentSlot,
      `attr:${attr.rmAttributeName}`,
      attr.aomPath,
    );

    // Attribute presence requires owning node presence
    this.addAssertion(`(=> ${attrPres} ${parentPres})`, {
      kind: "existence",
      path: attr.aomPath,
      nodeKey: attr.ownerNodeKey,
      description: `Attribute ${attr.aomPath} requires owner presence`,
    });

    if (attr.excluded) {
      this.addAssertion(`(not ${attrPres})`, {
        kind: "exclusion",
        path: attr.aomPath,
        nodeKey: attr.ownerNodeKey,
        description: `Prohibited attribute ${attr.aomPath}`,
      });
    } else if (attr.existence.min > 0) {
      this.addAssertion(`(=> ${parentPres} ${attrPres})`, {
        kind: "existence",
        path: attr.aomPath,
        nodeKey: attr.ownerNodeKey,
        description: `Mandatory attribute ${attr.aomPath} (existence >= ${attr.existence.min})`,
      });
    }

    const children = attr.children;
    if (!children.length) return;

    if (!attr.isMultiple) {
      // Single-valued attribute: children are mutually exclusive choice alternatives
      const childPresSyms: string[] = [];
      for (const child of children) {
        const cPres = this.presenceSym(child.key, 0);
        this.declareVar(cPres, "Bool", child.key, 0, "present", child.aomPath);
        childPresSyms.push(cPres);
        this.emitObjectNode(child, 0, attrPres);
      }
      if (childPresSyms.length === 1) {
        this.addAssertion(`(=> ${attrPres} ${childPresSyms[0]})`, {
          kind: "existence",
          path: attr.aomPath,
          nodeKey: attr.ownerNodeKey,
          description: `Attribute ${attr.aomPath} implies its sole child`,
        });
      } else {
        this.addAssertion(`(=> ${attrPres} (or ${childPresSyms.join(" ")}))`, {
          kind: "choice",
          path: attr.aomPath,
          nodeKey: attr.ownerNodeKey,
          description: `Single attribute ${attr.aomPath} must pick one choice alternative`,
        });
        // Pairwise mutual exclusion
        for (let i = 0; i < childPresSyms.length; i++) {
          for (let j = i + 1; j < childPresSyms.length; j++) {
            this.addAssertion(
              `(not (and ${childPresSyms[i]} ${childPresSyms[j]}))`,
              {
                kind: "choice",
                path: attr.aomPath,
                nodeKey: attr.ownerNodeKey,
                description: `Choice alternatives under ${attr.aomPath} are mutually exclusive`,
              },
            );
          }
        }
      }
      return;
    }

    // Multiple-valued container attribute
    const allSlotSyms: string[] = [];
    for (const child of children) {
      const childSlotSyms: string[] = [];
      for (let k = 0; k < child.slotCount; k++) {
        const cPres = this.presenceSym(child.key, k);
        this.declareVar(cPres, "Bool", child.key, k, "present", child.aomPath);
        childSlotSyms.push(cPres);
        allSlotSyms.push(cPres);
        this.emitObjectNode(child, k, attrPres);
        // Prefix symmetry breaking: slot k requires slot k-1
        if (k > 0) {
          this.addAssertion(`(=> ${cPres} ${childSlotSyms[k - 1]})`, {
            kind: "symmetry",
            path: child.aomPath,
            nodeKey: child.key,
            description: `Prefix symmetry breaking on ${child.aomPath}[${k}]`,
          });
        }
      }

      if (!child.excluded && childSlotSyms.length > 0) {
        const sumExpr = childSlotSyms.length === 1
          ? `(ite ${childSlotSyms[0]} 1 0)`
          : `(+ ${childSlotSyms.map((s) => `(ite ${s} 1 0)`).join(" ")})`;
        if (child.occurrences.min > 0) {
          this.addAssertion(
            `(=> ${attrPres} (>= ${sumExpr} ${smtIntLiteral(child.occurrences.min)}))`,
            {
              kind: "occurrence",
              path: child.aomPath,
              nodeKey: child.key,
              description: `${child.aomPath} requires at least ${child.occurrences.min} occurrence(s)`,
            },
          );
        }
        if (!child.occurrences.unbounded && child.occurrences.max !== undefined) {
          this.addAssertion(
            `(=> ${attrPres} (<= ${sumExpr} ${smtIntLiteral(child.occurrences.max)}))`,
            {
              kind: "occurrence",
              path: child.aomPath,
              nodeKey: child.key,
              description: `${child.aomPath} allows at most ${child.occurrences.max} occurrence(s)`,
            },
          );
        }
      }
    }

    if (attr.cardinality && allSlotSyms.length > 0) {
      const totalExpr = allSlotSyms.length === 1
        ? `(ite ${allSlotSyms[0]} 1 0)`
        : `(+ ${allSlotSyms.map((s) => `(ite ${s} 1 0)`).join(" ")})`;
      if (attr.cardinality.min > 0) {
        this.addAssertion(
          `(=> ${attrPres} (>= ${totalExpr} ${smtIntLiteral(attr.cardinality.min)}))`,
          {
            kind: "cardinality",
            path: attr.aomPath,
            nodeKey: attr.ownerNodeKey,
            description: `Container ${attr.aomPath} requires cardinality >= ${attr.cardinality.min}`,
          },
        );
      }
      if (!attr.cardinality.unbounded && attr.cardinality.max !== undefined) {
        this.addAssertion(
          `(=> ${attrPres} (<= ${totalExpr} ${smtIntLiteral(attr.cardinality.max)}))`,
          {
            kind: "cardinality",
            path: attr.aomPath,
            nodeKey: attr.ownerNodeKey,
            description: `Container ${attr.aomPath} allows cardinality <= ${attr.cardinality.max}`,
          },
        );
      }
    }
  }

  private intervalPredicate(
    sym: string,
    iv: IrInterval<number>,
    sort: "Int" | "Real",
  ): string[] {
    const lit = sort === "Int" ? smtIntLiteral : smtRealLiteral;
    const clauses: string[] = [];
    if (!iv.lowerUnbounded && iv.lower !== undefined) {
      clauses.push(
        `(${iv.lowerIncluded ? ">=" : ">"} ${sym} ${lit(iv.lower)})`,
      );
    }
    if (!iv.upperUnbounded && iv.upper !== undefined) {
      clauses.push(
        `(${iv.upperIncluded ? "<=" : "<"} ${sym} ${lit(iv.upper)})`,
      );
    }
    return clauses;
  }

  private emitPrimitive(
    node: IrObjectNode,
    slot: number,
    pres: string,
    prim: IrPrimitiveConstraint,
  ): void {
    const vSym = this.valueSym(node.key, slot);

    if (prim.kind === "integer") {
      this.declareVar(vSym, "Int", node.key, slot, "value", node.aomPath);
      if (prim.range) {
        const clauses = this.intervalPredicate(vSym, prim.range, "Int");
        if (clauses.length) {
          this.addAssertion(
            `(=> ${pres} ${clauses.length === 1 ? clauses[0] : `(and ${clauses.join(" ")})`})`,
            {
              kind: "primitive",
              path: node.aomPath,
              nodeKey: node.key,
              description: `Integer range constraint at ${node.aomPath}`,
            },
          );
        }
      }
      if (prim.list?.length) {
        const eqs = prim.list.map((n) => `(= ${vSym} ${smtIntLiteral(n)})`);
        this.addAssertion(
          `(=> ${pres} ${eqs.length === 1 ? eqs[0] : `(or ${eqs.join(" ")})`})`,
          {
            kind: "primitive",
            path: node.aomPath,
            nodeKey: node.key,
            description: `Integer list constraint [${prim.list.join(", ")}] at ${node.aomPath}`,
          },
        );
      }
      return;
    }

    if (prim.kind === "real") {
      this.declareVar(vSym, "Real", node.key, slot, "value", node.aomPath);
      if (prim.range) {
        const clauses = this.intervalPredicate(vSym, prim.range, "Real");
        if (clauses.length) {
          this.addAssertion(
            `(=> ${pres} ${clauses.length === 1 ? clauses[0] : `(and ${clauses.join(" ")})`})`,
            {
              kind: "primitive",
              path: node.aomPath,
              nodeKey: node.key,
              description: `Real range constraint at ${node.aomPath}`,
            },
          );
        }
      }
      if (prim.list?.length) {
        const eqs = prim.list.map((n) => `(= ${vSym} ${smtRealLiteral(n)})`);
        this.addAssertion(
          `(=> ${pres} ${eqs.length === 1 ? eqs[0] : `(or ${eqs.join(" ")})`})`,
          {
            kind: "primitive",
            path: node.aomPath,
            nodeKey: node.key,
            description: `Real list constraint at ${node.aomPath}`,
          },
        );
      }
      return;
    }

    if (prim.kind === "boolean") {
      this.declareVar(vSym, "Bool", node.key, slot, "value", node.aomPath);
      if (!prim.trueValid && !prim.falseValid) {
        this.addAssertion(`(=> ${pres} false)`, {
          kind: "primitive",
          path: node.aomPath,
          nodeKey: node.key,
          description: `Boolean constraint forbids both true and false at ${node.aomPath}`,
        });
      } else if (!prim.trueValid) {
        this.addAssertion(`(=> ${pres} (not ${vSym}))`, {
          kind: "primitive",
          path: node.aomPath,
          nodeKey: node.key,
          description: `Boolean constraint requires false at ${node.aomPath}`,
        });
      } else if (!prim.falseValid) {
        this.addAssertion(`(=> ${pres} ${vSym})`, {
          kind: "primitive",
          path: node.aomPath,
          nodeKey: node.key,
          description: `Boolean constraint requires true at ${node.aomPath}`,
        });
      }
      return;
    }

    if (prim.kind === "string") {
      this.declareVar(vSym, "String", node.key, slot, "value", node.aomPath);
      if (prim.list?.length && !prim.listOpen) {
        const eqs = prim.list.map((s) => `(= ${vSym} ${smtStringLiteral(s)})`);
        this.addAssertion(
          `(=> ${pres} ${eqs.length === 1 ? eqs[0] : `(or ${eqs.join(" ")})`})`,
          {
            kind: "primitive",
            path: node.aomPath,
            nodeKey: node.key,
            description: `String list constraint at ${node.aomPath}`,
          },
        );
      }
      if (prim.pattern) {
        const re = translateRegexToSmtRegLan(prim.pattern);
        if (re.ok) {
          this.addAssertion(`(=> ${pres} (str.in_re ${vSym} ${re.smtRegLan}))`, {
            kind: "regex",
            path: node.aomPath,
            nodeKey: node.key,
            description: `String regex pattern /${prim.pattern}/ at ${node.aomPath}`,
          });
        } else {
          this.assumptions.push({
            kind: "regex-overapproximated",
            path: node.aomPath,
            message: `Regex /${prim.pattern}/ over-approximated (${re.reason}); checked on replay`,
            detail: { pattern: prim.pattern, reason: re.reason },
          });
        }
      }
      return;
    }

    if (prim.kind === "temporal") {
      // Model temporal values as numeric order keys for relational/range rules.
      this.declareVar(vSym, "Real", node.key, slot, "temporal_ord", node.aomPath);
      if (prim.range) {
        const lowerNum = prim.range.lower !== undefined && !prim.range.lowerUnbounded
          ? temporalToComparableNumber(prim.range.lower, prim.temporalKind)
          : undefined;
        const upperNum = prim.range.upper !== undefined && !prim.range.upperUnbounded
          ? temporalToComparableNumber(prim.range.upper, prim.temporalKind)
          : undefined;
        const clauses: string[] = [];
        if (lowerNum !== undefined) {
          clauses.push(
            `(${prim.range.lowerIncluded ? ">=" : ">"} ${vSym} ${smtRealLiteral(lowerNum)})`,
          );
        }
        if (upperNum !== undefined) {
          clauses.push(
            `(${prim.range.upperIncluded ? "<=" : "<"} ${vSym} ${smtRealLiteral(upperNum)})`,
          );
        }
        if (clauses.length) {
          this.addAssertion(
            `(=> ${pres} ${clauses.length === 1 ? clauses[0] : `(and ${clauses.join(" ")})`})`,
            {
              kind: "temporal",
              path: node.aomPath,
              nodeKey: node.key,
              description: `Temporal ${prim.temporalKind} range at ${node.aomPath}`,
            },
          );
        }
      }
      if (prim.pattern) {
        this.assumptions.push({
          kind: "temporal-approximate",
          path: node.aomPath,
          message: `Temporal pattern ${prim.pattern} checked precisely during replay materialization`,
          detail: { temporalKind: prim.temporalKind, pattern: prim.pattern },
        });
      }
    }
  }

  private emitTerminology(
    node: IrObjectNode,
    slot: number,
    pres: string,
    term: IrTerminologyConstraint,
  ): void {
    const csSym = this.declareVar(
      this.codeStringSym(node.key, slot),
      "String",
      node.key,
      slot,
      "code_string",
      node.aomPath,
    );
    const tidSym = this.declareVar(
      this.termIdSym(node.key, slot),
      "String",
      node.key,
      slot,
      "terminology_id",
      node.aomPath,
    );

    // Non-empty code_string and terminology_id when present
    this.addAssertion(`(=> ${pres} (and (not (= ${csSym} "")) (not (= ${tidSym} ""))))`, {
      kind: "terminology",
      path: node.aomPath,
      nodeKey: node.key,
      description: `CODE_PHRASE requires non-empty terminology_id and code_string at ${node.aomPath}`,
    });

    // Only assert closed membership when constraint_status is required (0) and not open
    if (!term.isOpen && term.constraintStatus === 0 && term.allowedCodes.length > 0) {
      const options: string[] = [];
      for (const code of term.allowedCodes) {
        if (term.terminologyId) {
          options.push(
            `(and (= ${tidSym} ${smtStringLiteral(term.terminologyId)}) (= ${csSym} ${smtStringLiteral(code)}))`,
          );
        } else {
          options.push(`(= ${csSym} ${smtStringLiteral(code)})`);
        }
        // Allow bound external codes (e.g. local::at9000 -> openehr::433, #353)
        const bound = term.boundCodes?.[code];
        if (bound?.length) {
          for (const bCode of bound) {
            options.push(
              `(and (= ${tidSym} "openehr") (= ${csSym} ${smtStringLiteral(bCode)}))`,
            );
          }
        }
      }
      this.addAssertion(
        `(=> ${pres} ${options.length === 1 ? options[0] : `(or ${options.join(" ")})`})`,
        {
          kind: "terminology",
          path: node.aomPath,
          nodeKey: node.key,
          description: `Terminology code list constraint at ${node.aomPath}`,
        },
      );
    } else if (term.terminologyId) {
      this.addAssertion(
        `(=> ${pres} (= ${tidSym} ${smtStringLiteral(term.terminologyId)}))`,
        {
          kind: "terminology",
          path: node.aomPath,
          nodeKey: node.key,
          description: `Terminology id constraint "${term.terminologyId}" at ${node.aomPath}`,
        },
      );
    }
  }

  private emitQuantity(
    node: IrObjectNode,
    slot: number,
    pres: string,
  ): void {
    const mag = this.declareVar(
      this.qtyMagSym(node.key, slot),
      "Real",
      node.key,
      slot,
      "magnitude",
      node.aomPath,
    );
    const units = this.declareVar(
      this.qtyUnitsSym(node.key, slot),
      "String",
      node.key,
      slot,
      "units",
      node.aomPath,
    );
    const prec = this.declareVar(
      this.qtyPrecSym(node.key, slot),
      "Int",
      node.key,
      slot,
      "precision",
      node.aomPath,
    );

    const list = node.quantityList ?? [];
    if (!list.length) return;

    const rowClauses: string[] = [];
    for (const item of list) {
      const conj: string[] = [];
      if (item.units !== undefined) {
        conj.push(`(= ${units} ${smtStringLiteral(item.units)})`);
      }
      if (item.magnitude) {
        conj.push(...this.intervalPredicate(mag, item.magnitude, "Real"));
      }
      if (item.precision) {
        conj.push(...this.intervalPredicate(prec, item.precision, "Int"));
      }
      if (conj.length > 0) {
        rowClauses.push(conj.length === 1 ? conj[0] : `(and ${conj.join(" ")})`);
      }
    }
    if (rowClauses.length > 0) {
      this.addAssertion(
        `(=> ${pres} ${rowClauses.length === 1 ? rowClauses[0] : `(or ${rowClauses.join(" ")})`})`,
        {
          kind: "quantity",
          path: node.aomPath,
          nodeKey: node.key,
          description: `C_DV_QUANTITY coupled [units, magnitude, precision] constraint at ${node.aomPath}`,
        },
      );
    }
  }

  private emitOrdinalOrScale(
    node: IrObjectNode,
    slot: number,
    pres: string,
  ): void {
    const sort: "Int" | "Real" = node.kind === "scale" ? "Real" : "Int";
    const lit = sort === "Int" ? smtIntLiteral : smtRealLiteral;
    const val = this.declareVar(
      this.ordValSym(node.key, slot),
      sort,
      node.key,
      slot,
      "value",
      node.aomPath,
    );
    const code = this.declareVar(
      this.ordSymCodeSym(node.key, slot),
      "String",
      node.key,
      slot,
      "symbol_code",
      node.aomPath,
    );
    const term = this.declareVar(
      this.ordSymTermSym(node.key, slot),
      "String",
      node.key,
      slot,
      "symbol_terminology",
      node.aomPath,
    );

    const list = node.ordinalList ?? [];
    if (!list.length) return;

    const rowClauses: string[] = [];
    for (const item of list) {
      const conj: string[] = [];
      if (item.value !== undefined) conj.push(`(= ${val} ${lit(item.value)})`);
      if (item.symbolCode) {
        conj.push(`(= ${code} ${smtStringLiteral(item.symbolCode)})`);
      }
      if (item.symbolTerminologyId) {
        conj.push(`(= ${term} ${smtStringLiteral(item.symbolTerminologyId)})`);
      }
      if (conj.length > 0) {
        rowClauses.push(conj.length === 1 ? conj[0] : `(and ${conj.join(" ")})`);
      }
    }
    if (rowClauses.length > 0) {
      this.addAssertion(
        `(=> ${pres} ${rowClauses.length === 1 ? rowClauses[0] : `(or ${rowClauses.join(" ")})`})`,
        {
          kind: "ordinal",
          path: node.aomPath,
          nodeKey: node.key,
          description: `${node.kind === "scale" ? "C_DV_SCALE" : "C_DV_ORDINAL"} coupled [value, symbol] constraint at ${node.aomPath}`,
        },
      );
    }
  }

  private emitGeneralTuple(
    node: IrObjectNode,
    slot: number,
    pres: string,
    tuple: IrAttributeTuple,
  ): void {
    const colSorts = new Map<string, SmtSort>();
    for (const row of tuple.rows) {
      for (const cell of row) {
        if (cell.kind === "string" || cell.kind === "terminology") {
          colSorts.set(cell.column, "String");
        } else if (cell.kind === "integer") {
          if (!colSorts.has(cell.column)) colSorts.set(cell.column, "Int");
        } else if (cell.kind === "real" || cell.kind === "interval") {
          colSorts.set(cell.column, "Real");
        }
      }
    }

    const colSyms = new Map<string, { sym: string; sort: SmtSort }>();
    for (const col of tuple.columns) {
      const sort = colSorts.get(col) ?? "Real";
      let sym: string;
      if (col === "magnitude" && node.rmTypeName === "DV_QUANTITY") {
        sym = this.qtyMagSym(node.key, slot);
      } else if (col === "units" && node.rmTypeName === "DV_QUANTITY") {
        sym = this.qtyUnitsSym(node.key, slot);
      } else if (col === "precision" && node.rmTypeName === "DV_QUANTITY") {
        sym = this.qtyPrecSym(node.key, slot);
      } else {
        sym = this.tupleColSym(node.key, slot, col);
      }
      this.declareVar(sym, sort, node.key, slot, `tuple:${col}`, node.aomPath);
      colSyms.set(col, { sym, sort });
    }

    const rowClauses: string[] = [];
    for (const row of tuple.rows) {
      const conj = row.flatMap((cell) =>
        this.encodeTupleCell(cell, colSyms.get(cell.column)!)
      );
      if (conj.length > 0) {
        rowClauses.push(conj.length === 1 ? conj[0] : `(and ${conj.join(" ")})`);
      }
    }
    if (rowClauses.length > 0) {
      this.addAssertion(
        `(=> ${pres} ${rowClauses.length === 1 ? rowClauses[0] : `(or ${rowClauses.join(" ")})`})`,
        {
          kind: "tuple",
          path: node.aomPath,
          nodeKey: node.key,
          description: `C_ATTRIBUTE_TUPLE [${tuple.columns.join(", ")}] at ${node.aomPath}`,
        },
      );
    }
  }

  private encodeTupleCell(
    cell: IrTupleCellConstraint,
    target: { sym: string; sort: SmtSort },
  ): string[] {
    if (cell.kind === "string" && cell.allowedStrings?.length) {
      const eqs = cell.allowedStrings.map((s) =>
        `(= ${target.sym} ${smtStringLiteral(s)})`
      );
      return [eqs.length === 1 ? eqs[0] : `(or ${eqs.join(" ")})`];
    }
    if (cell.kind === "terminology" && cell.allowedCodes?.length) {
      const eqs = cell.allowedCodes.map((s) =>
        `(= ${target.sym} ${smtStringLiteral(s)})`
      );
      return [eqs.length === 1 ? eqs[0] : `(or ${eqs.join(" ")})`];
    }
    if (
      (cell.kind === "integer" || cell.kind === "real" ||
        cell.kind === "interval") &&
      cell.range
    ) {
      const sort: "Int" | "Real" = target.sort === "Int" ? "Int" : "Real";
      return this.intervalPredicate(target.sym, cell.range, sort);
    }
    return [];
  }

  private emitRmInvariantsForNode(
    node: IrObjectNode,
    slot: number,
    pres: string,
  ): void {
    const rmType = node.rmTypeName;

    // DV_TEXT.value != "" (when value attribute is constrained as string)
    if (rmType === "DV_TEXT" || rmType === "DV_CODED_TEXT") {
      const valAttr = node.attributes.find((a) => a.rmAttributeName === "value");
      const valChild = valAttr?.children?.[0];
      if (valChild?.primitive?.kind === "string") {
        const vSym = this.declareVar(
          this.valueSym(valChild.key, 0),
          "String",
          valChild.key,
          0,
          "value",
          valChild.aomPath,
        );
        const cPres = this.declareVar(
          this.presenceSym(valChild.key, 0),
          "Bool",
          valChild.key,
          0,
          "present",
          valChild.aomPath,
        );
        this.addAssertion(`(=> ${cPres} (not (= ${vSym} "")))`, {
          kind: "rm_invariant",
          path: valChild.aomPath,
          nodeKey: valChild.key,
          description: `${rmType}.value must be non-empty`,
        });
      }
    }

    // ELEMENT.Inv_null_flavour_indicated: value xor null_flavour when both attributes appear
    if (rmType === "ELEMENT") {
      const valAttr = node.attributes.find((a) => a.rmAttributeName === "value");
      const nfAttr = node.attributes.find((a) =>
        a.rmAttributeName === "null_flavour"
      );
      if (valAttr && nfAttr) {
        const vPres = this.attrPresentSym(valAttr.key, slot);
        const nfPres = this.attrPresentSym(nfAttr.key, slot);
        this.addAssertion(`(=> ${pres} (xor ${vPres} ${nfPres}))`, {
          kind: "rm_invariant",
          path: node.aomPath,
          nodeKey: node.key,
          description: `ELEMENT.Inv_null_flavour_indicated (value xor null_flavour)`,
        });
      }
    }

    // DV_PROPORTION.Valid_denominator (denominator != 0.0)
    if (rmType === "DV_PROPORTION") {
      const num = this.declareVar(
        this.propNumSym(node.key, slot),
        "Real",
        node.key,
        slot,
        "numerator",
        node.aomPath,
      );
      const den = this.declareVar(
        this.propDenSym(node.key, slot),
        "Real",
        node.key,
        slot,
        "denominator",
        node.aomPath,
      );
      const typ = this.declareVar(
        this.propTypeSym(node.key, slot),
        "Int",
        node.key,
        slot,
        "type",
        node.aomPath,
      );
      this.addAssertion(`(=> ${pres} (not (= ${den} 0.0)))`, {
        kind: "rm_invariant",
        path: node.aomPath,
        nodeKey: node.key,
        description: `DV_PROPORTION.Valid_denominator (denominator /= 0.0)`,
      });
      this.addAssertion(`(=> ${pres} (and (>= ${typ} 0) (<= ${typ} 4)))`, {
        kind: "rm_invariant",
        path: node.aomPath,
        nodeKey: node.key,
        description: `DV_PROPORTION.type in 0..4`,
      });
      // type=2 (pk_percent): denominator == 100.0
      this.addAssertion(`(=> (and ${pres} (= ${typ} 2)) (= ${den} 100.0))`, {
        kind: "rm_invariant",
        path: node.aomPath,
        nodeKey: node.key,
        description: `DV_PROPORTION pk_percent implies denominator = 100.0`,
      });
      // type=1 (pk_unitary): denominator == 1.0
      this.addAssertion(`(=> (and ${pres} (= ${typ} 1)) (= ${den} 1.0))`, {
        kind: "rm_invariant",
        path: node.aomPath,
        nodeKey: node.key,
        description: `DV_PROPORTION pk_unitary implies denominator = 1.0`,
      });
      // Suppress unused warning by referencing num
      void num;
    }

    // Interval.Limits_consistent + unbounded flags
    if (rmType.startsWith("DV_INTERVAL") || rmType.startsWith("INTERVAL<")) {
      const lo = this.declareVar(
        this.ivLowerSym(node.key, slot),
        "Real",
        node.key,
        slot,
        "lower",
        node.aomPath,
      );
      const up = this.declareVar(
        this.ivUpperSym(node.key, slot),
        "Real",
        node.key,
        slot,
        "upper",
        node.aomPath,
      );
      const loUnb = this.declareVar(
        this.ivLowerUnbSym(node.key, slot),
        "Bool",
        node.key,
        slot,
        "lower_unbounded",
        node.aomPath,
      );
      const upUnb = this.declareVar(
        this.ivUpperUnbSym(node.key, slot),
        "Bool",
        node.key,
        slot,
        "upper_unbounded",
        node.aomPath,
      );
      const loInc = this.declareVar(
        this.ivLowerIncSym(node.key, slot),
        "Bool",
        node.key,
        slot,
        "lower_included",
        node.aomPath,
      );
      const upInc = this.declareVar(
        this.ivUpperIncSym(node.key, slot),
        "Bool",
        node.key,
        slot,
        "upper_included",
        node.aomPath,
      );
      this.addAssertion(
        `(=> (and ${pres} (not ${loUnb}) (not ${upUnb})) (<= ${lo} ${up}))`,
        {
          kind: "rm_invariant",
          path: node.aomPath,
          nodeKey: node.key,
          description: `Interval.Limits_consistent (lower <= upper)`,
        },
      );
      this.addAssertion(`(=> (and ${pres} ${loUnb}) (not ${loInc}))`, {
        kind: "rm_invariant",
        path: node.aomPath,
        nodeKey: node.key,
        description: `Interval.Lower_included_valid`,
      });
      this.addAssertion(`(=> (and ${pres} ${upUnb}) (not ${upInc}))`, {
        kind: "rm_invariant",
        path: node.aomPath,
        nodeKey: node.key,
        description: `Interval.Upper_included_valid`,
      });
    }

    // RM coded-text value sets (e.g. COMPOSITION.category, EVENT_CONTEXT.setting)
    for (const attr of node.attributes) {
      const rmKey = `${rmType}.${attr.rmAttributeName}`;
      const group = RM_TERMINOLOGY_GROUPS[rmKey];
      if (!group) continue;
      for (const child of attr.children) {
        const dcAttr = child.attributes.find((a) =>
          a.rmAttributeName === "defining_code"
        );
        const dcChild = dcAttr?.children?.[0];
        if (!dcChild?.terminology) continue;
        const csSym = this.codeStringSym(dcChild.key, 0);
        const tidSym = this.termIdSym(dcChild.key, 0);
        const cPres = this.presenceSym(dcChild.key, 0);
        const allowed = group.codes
          .map((c) => `(= ${csSym} ${smtStringLiteral(c)})`)
          .join(" ");
        this.addAssertion(
          `(=> ${cPres} (and (= ${tidSym} ${smtStringLiteral(group.terminology)}) (or ${allowed})))`,
          {
            kind: "rm_invariant",
            path: dcChild.aomPath,
            nodeKey: dcChild.key,
            description: `RM constraint ${rmKey} in ${group.terminology}::{${group.codes.join(",")}}`,
          },
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // BEOM rules lowering
  // -------------------------------------------------------------------------

  private emitAllRules(): void {
    const envByMount = new Map<string, Map<string, LoweredExpr>>();

    for (const rule of this.ir.rules) {
      if (!rule.statement) continue;
      const mount = this.ir.nodesByKey.get(rule.mountNodeKey);
      if (!mount) continue;
      let env = envByMount.get(mount.key);
      if (!env) {
        env = new Map();
        envByMount.set(mount.key, env);
      }

      if (rule.statement.kind === "var_decl") {
        const lowered = this.lowerRuleExpr(
          rule.statement.initializer,
          mount,
          0,
          env,
          rule,
        );
        if (lowered) {
          env.set(rule.statement.name, lowered);
        }
        continue;
      }

      // Assertion rule: quantify over each bounded slot of the mount node
      for (let slot = 0; slot < mount.slotCount; slot++) {
        const lowered = this.lowerRuleExpr(
          rule.statement.expression,
          mount,
          slot,
          env,
          rule,
        );
        if (!lowered || lowered.sort !== "Bool") {
          this.assumptions.push({
            kind: "rule-unsupported",
            path: `${rule.mountPath}#rules:${rule.tag ?? rule.id}`,
            message: `Rule could not be lowered to Bool SMT expression: ${rule.raw}`,
            detail: { raw: rule.raw, archetypeId: rule.archetypeId },
          });
          continue;
        }
        const mountPres = this.presenceSym(mount.key, slot);
        const guardParts = [mountPres, ...lowered.guards];
        const guard = guardParts.length === 1
          ? guardParts[0]
          : `(and ${guardParts.join(" ")})`;
        this.addAssertion(`(=> ${guard} ${lowered.smt})`, {
          kind: "rule",
          path: `${rule.mountPath}#rules:${rule.tag ?? rule.id}`,
          nodeKey: mount.key,
          ruleTag: rule.tag,
          description: rule.tag
            ? `Rule '${rule.tag}': ${rule.raw}`
            : `Rule: ${rule.raw}`,
        });
      }
    }
  }

  private lowerRuleExpr(
    expr: RuleExpr,
    scopeNode: IrObjectNode,
    scopeSlot: number,
    env: Map<string, LoweredExpr>,
    rule: IrRuleAssertion,
  ): LoweredExpr | undefined {
    switch (expr.kind) {
      case "int":
        return { smt: smtIntLiteral(expr.value), sort: "Int", guards: [] };
      case "real":
        return { smt: smtRealLiteral(expr.value), sort: "Real", guards: [] };
      case "bool":
        return { smt: expr.value ? "true" : "false", sort: "Bool", guards: [] };
      case "string":
      case "code":
        return { smt: smtStringLiteral(expr.value), sort: "String", guards: [] };
      case "list":
        return undefined; // handled directly inside member_of
      case "var": {
        const bound = env.get(expr.name);
        if (!bound) return undefined;
        if (!expr.subPath) return bound;
        if (bound.targetNode) {
          return this.resolveRulePath(
            expr.subPath,
            bound.targetNode,
            bound.targetSlot ?? 0,
            rule,
          );
        }
        return undefined;
      }
      case "path":
        return this.resolveRulePath(expr.path, scopeNode, scopeSlot, rule);
      case "unary": {
        if (expr.op === "exists") {
          if (expr.operand.kind === "path") {
            const target = this.resolvePathNode(expr.operand.path, scopeNode);
            if (!target) return undefined;
            const syms: string[] = [];
            for (let k = 0; k < target.node.slotCount; k++) {
              syms.push(this.presenceSym(target.node.key, k));
            }
            return {
              smt: syms.length === 1 ? syms[0] : `(or ${syms.join(" ")})`,
              sort: "Bool",
              guards: [],
            };
          }
          const inner = this.lowerRuleExpr(expr.operand, scopeNode, scopeSlot, env, rule);
          if (!inner?.targetNode) return undefined;
          return {
            smt: this.presenceSym(inner.targetNode.key, inner.targetSlot ?? 0),
            sort: "Bool",
            guards: [],
          };
        }
        const operand = this.lowerRuleExpr(expr.operand, scopeNode, scopeSlot, env, rule);
        if (!operand) return undefined;
        if (expr.op === "not" && operand.sort === "Bool") {
          return {
            smt: `(not ${operand.smt})`,
            sort: "Bool",
            guards: operand.guards,
          };
        }
        if ((expr.op === "-" || expr.op === "+") && isNumericSort(operand.sort)) {
          return {
            smt: expr.op === "-" ? `(- ${operand.smt})` : operand.smt,
            sort: operand.sort,
            guards: operand.guards,
          };
        }
        return undefined;
      }
      case "binary": {
        if (expr.op === "member_of") {
          const left = this.lowerRuleExpr(expr.left, scopeNode, scopeSlot, env, rule);
          if (!left) return undefined;
          if (expr.right.kind === "list") {
            const items = expr.right.items
              .map((it) => this.lowerRuleExpr(it, scopeNode, scopeSlot, env, rule))
              .filter((x): x is LoweredExpr => Boolean(x));
            if (!items.length) return { smt: "false", sort: "Bool", guards: left.guards };
            const eqs = items.map((it) => `(= ${left.smt} ${it.smt})`);
            return {
              smt: eqs.length === 1 ? eqs[0] : `(or ${eqs.join(" ")})`,
              sort: "Bool",
              guards: left.guards,
            };
          }
          return undefined;
        }
        if (expr.op === "matches") {
          const left = this.lowerRuleExpr(expr.left, scopeNode, scopeSlot, env, rule);
          if (!left || left.sort !== "String" || expr.right.kind !== "string") {
            return undefined;
          }
          const re = translateRegexToSmtRegLan(expr.right.value);
          if (!re.ok) return undefined;
          return {
            smt: `(str.in_re ${left.smt} ${re.smtRegLan})`,
            sort: "Bool",
            guards: left.guards,
          };
        }

        const left = this.lowerRuleExpr(expr.left, scopeNode, scopeSlot, env, rule);
        const right = this.lowerRuleExpr(expr.right, scopeNode, scopeSlot, env, rule);
        if (!left || !right) return undefined;
        const guards = [...new Set([...left.guards, ...right.guards])];

        if (expr.op === "and" || expr.op === "or" || expr.op === "xor" || expr.op === "implies") {
          if (left.sort !== "Bool" || right.sort !== "Bool") return undefined;
          const smtOp = expr.op === "implies" ? "=>" : expr.op;
          return {
            smt: `(${smtOp} ${left.smt} ${right.smt})`,
            sort: "Bool",
            guards,
          };
        }

        if (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "/") {
          if (!isNumericSort(left.sort) || !isNumericSort(right.sort)) {
            return undefined;
          }
          const sort: "Int" | "Real" =
            left.sort === "Real" || right.sort === "Real" || expr.op === "/"
              ? "Real"
              : "Int";
          const lSmt = sort === "Real" && left.sort === "Int"
            ? `(to_real ${left.smt})`
            : left.smt;
          const rSmt = sort === "Real" && right.sort === "Int"
            ? `(to_real ${right.smt})`
            : right.smt;
          const extraGuards = expr.op === "/"
            ? [...guards, `(not (= ${rSmt} 0.0))`]
            : guards;
          return {
            smt: `(${expr.op} ${lSmt} ${rSmt})`,
            sort,
            guards: extraGuards,
          };
        }

        // Comparisons
        if (
          expr.op === "=" || expr.op === "/=" || expr.op === "!=" ||
          expr.op === "<" || expr.op === "<=" || expr.op === ">" ||
          expr.op === ">="
        ) {
          let lSmt = left.smt;
          let rSmt = right.smt;
          if (left.sort === "Int" && right.sort === "Real") {
            lSmt = `(to_real ${lSmt})`;
          } else if (left.sort === "Real" && right.sort === "Int") {
            rSmt = `(to_real ${rSmt})`;
          } else if (left.sort !== right.sort) {
            return undefined;
          }
          const cmp = expr.op === "/=" || expr.op === "!="
            ? `(not (= ${lSmt} ${rSmt}))`
            : `(${expr.op} ${lSmt} ${rSmt})`;
          return { smt: cmp, sort: "Bool", guards };
        }
        return undefined;
      }
      case "quantified": {
        if (expr.collection.kind !== "path") return undefined;
        const target = this.resolvePathNode(expr.collection.path, scopeNode);
        if (!target) return undefined;
        const slotExprs: string[] = [];
        for (let k = 0; k < target.node.slotCount; k++) {
          const innerEnv = new Map(env);
          const itemPres = this.presenceSym(target.node.key, k);
          if (expr.bindingVar) {
            innerEnv.set(expr.bindingVar, {
              smt: itemPres,
              sort: "Bool",
              guards: [],
              targetNode: target.node,
              targetSlot: k,
            });
          }
          const bodyScope = expr.bindingVar ? scopeNode : target.node;
          const bodySlot = expr.bindingVar ? scopeSlot : k;
          const body = this.lowerRuleExpr(
            expr.body,
            bodyScope,
            bodySlot,
            innerEnv,
            rule,
          );
          if (!body || body.sort !== "Bool") return undefined;
          const allG = [itemPres, ...body.guards.filter((g) => g !== itemPres)];
          if (expr.quantifier === "for_all") {
            slotExprs.push(`(=> (and ${allG.join(" ")}) ${body.smt})`);
          } else {
            slotExprs.push(`(and ${allG.join(" ")} ${body.smt})`);
          }
        }
        if (!slotExprs.length) {
          return {
            smt: expr.quantifier === "for_all" ? "true" : "false",
            sort: "Bool",
            guards: [],
          };
        }
        const comb = expr.quantifier === "for_all" ? "and" : "or";
        return {
          smt: slotExprs.length === 1 ? slotExprs[0] : `(${comb} ${slotExprs.join(" ")})`,
          sort: "Bool",
          guards: [],
        };
      }
    }
  }

  private resolveRulePath(
    path: string,
    startNode: IrObjectNode,
    slot: number,
    rule: IrRuleAssertion,
  ): LoweredExpr | undefined {
    const resolved = this.resolvePathNode(path, startNode);
    if (!resolved) {
      this.assumptions.push({
        kind: "rule-unresolved-path",
        path: `${rule.mountPath}#rules:${rule.tag ?? rule.id}`,
        message: `Could not resolve rule path "${path}" in constraint IR`,
        detail: { path, raw: rule.raw },
      });
      return undefined;
    }

    const { node, field } = resolved;
    const effectiveSlot = slot < node.slotCount ? slot : 0;
    const pres = this.presenceSym(node.key, effectiveSlot);

    // Explicit field suffix (e.g. `/magnitude`, `/units`, `/value`, `/code_string`)
    if (field === "magnitude" && node.kind === "quantity") {
      return {
        smt: this.declareVar(
          this.qtyMagSym(node.key, effectiveSlot),
          "Real",
          node.key,
          effectiveSlot,
          "magnitude",
          node.aomPath,
        ),
        sort: "Real",
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    if (field === "units" && node.kind === "quantity") {
      return {
        smt: this.declareVar(
          this.qtyUnitsSym(node.key, effectiveSlot),
          "String",
          node.key,
          effectiveSlot,
          "units",
          node.aomPath,
        ),
        sort: "String",
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    if (field === "value" && (node.kind === "ordinal" || node.kind === "scale")) {
      const sort = node.kind === "scale" ? "Real" : "Int";
      return {
        smt: this.declareVar(
          this.ordValSym(node.key, effectiveSlot),
          sort,
          node.key,
          effectiveSlot,
          "value",
          node.aomPath,
        ),
        sort,
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    if (field === "numerator" && node.rmTypeName === "DV_PROPORTION") {
      return {
        smt: this.declareVar(
          this.propNumSym(node.key, effectiveSlot),
          "Real",
          node.key,
          effectiveSlot,
          "numerator",
          node.aomPath,
        ),
        sort: "Real",
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    if (field === "denominator" && node.rmTypeName === "DV_PROPORTION") {
      return {
        smt: this.declareVar(
          this.propDenSym(node.key, effectiveSlot),
          "Real",
          node.key,
          effectiveSlot,
          "denominator",
          node.aomPath,
        ),
        sort: "Real",
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }

    // If the path ended on a node itself, map to its natural value variable
    if (node.kind === "quantity") {
      return {
        smt: this.declareVar(
          this.qtyMagSym(node.key, effectiveSlot),
          "Real",
          node.key,
          effectiveSlot,
          "magnitude",
          node.aomPath,
        ),
        sort: "Real",
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    if (node.kind === "ordinal" || node.kind === "scale") {
      const sort = node.kind === "scale" ? "Real" : "Int";
      return {
        smt: this.declareVar(
          this.ordValSym(node.key, effectiveSlot),
          sort,
          node.key,
          effectiveSlot,
          "value",
          node.aomPath,
        ),
        sort,
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    if (node.kind === "terminology_code" || node.kind === "coded_text") {
      return {
        smt: this.declareVar(
          this.codeStringSym(node.key, effectiveSlot),
          "String",
          node.key,
          effectiveSlot,
          "code_string",
          node.aomPath,
        ),
        sort: "String",
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    if (node.primitive) {
      const vSym = this.valueSym(node.key, effectiveSlot);
      const sort: SmtSort = node.primitive.kind === "integer"
        ? "Int"
        : node.primitive.kind === "boolean"
        ? "Bool"
        : node.primitive.kind === "string"
        ? "String"
        : "Real";
      return {
        smt: this.declareVar(vSym, sort, node.key, effectiveSlot, "value", node.aomPath),
        sort,
        guards: [pres],
        targetNode: node,
        targetSlot: effectiveSlot,
      };
    }
    // Check if there is a `magnitude` or `value` child attribute
    const magAttr = node.attributes.find((a) => a.rmAttributeName === "magnitude");
    if (magAttr?.children?.[0]?.primitive) {
      const child = magAttr.children[0];
      const sort: SmtSort = child.primitive!.kind === "integer" ? "Int" : "Real";
      return {
        smt: this.declareVar(
          this.valueSym(child.key, 0),
          sort,
          child.key,
          0,
          "value",
          child.aomPath,
        ),
        sort,
        guards: [this.presenceSym(child.key, 0)],
        targetNode: child,
        targetSlot: 0,
      };
    }
    const valAttr = node.attributes.find((a) => a.rmAttributeName === "value");
    if (valAttr?.children?.[0]) {
      const child = valAttr.children[0];
      if (child.kind === "quantity") {
        return {
          smt: this.declareVar(
            this.qtyMagSym(child.key, 0),
            "Real",
            child.key,
            0,
            "magnitude",
            child.aomPath,
          ),
          sort: "Real",
          guards: [this.presenceSym(child.key, 0)],
          targetNode: child,
          targetSlot: 0,
        };
      }
      if (child.primitive) {
        const sort: SmtSort = child.primitive.kind === "integer"
          ? "Int"
          : child.primitive.kind === "boolean"
          ? "Bool"
          : child.primitive.kind === "string"
          ? "String"
          : "Real";
        return {
          smt: this.declareVar(
            this.valueSym(child.key, 0),
            sort,
            child.key,
            0,
            "value",
            child.aomPath,
          ),
          sort,
          guards: [this.presenceSym(child.key, 0)],
          targetNode: child,
          targetSlot: 0,
        };
      }
    }

    // Complex node reference (e.g. for variable binding `$s := /data[id2]/...`)
    return {
      smt: pres,
      sort: "Bool",
      guards: [],
      targetNode: node,
      targetSlot: effectiveSlot,
    };
  }

  private resolvePathNode(
    path: string,
    startNode: IrObjectNode,
  ): { node: IrObjectNode; field?: string } | undefined {
    const trimmed = path.trim().replace(/^\/+/, "");
    if (!trimmed) return { node: startNode };
    const segments = trimmed.split("/").filter(Boolean);
    let current: IrObjectNode = startNode;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const m = /^([A-Za-z_][\w]*)(?:\[([^\]]+)\])?$/.exec(seg);
      if (!m) return undefined;
      const attrName = m[1];
      const nodeId = m[2];
      const atCode = nodeId ? nodeIdToAtCode(nodeId) : undefined;

      const attr = current.attributes.find((a) =>
        a.rmAttributeName === attrName
      );
      if (!attr) {
        // Last segment might be a scalar leaf field on the current domain object
        if (i === segments.length - 1) {
          return { node: current, field: attrName };
        }
        return undefined;
      }

      const child = attr.children.find((c) => {
        if (!nodeId) return true;
        return c.nodeId === nodeId ||
          (c.nodeId && nodeIdToAtCode(c.nodeId) === atCode) ||
          c.archetypeRef === nodeId;
      }) ?? (!nodeId ? attr.children[0] : undefined);

      if (!child) return undefined;
      current = child;
    }

    return { node: current };
  }

  renderPreamble(opts?: RenderPreambleOptions): string {
    const lines: string[] = [];
    const limits = {
      rlimit: opts?.limits?.rlimit ?? DEFAULT_SOLVER_LIMITS.rlimit,
      timeoutMs: opts?.limits?.timeoutMs ?? DEFAULT_SOLVER_LIMITS.timeoutMs,
    };
    if (!opts?.omitOptions) {
      if (opts?.produceUnsatCores) {
        lines.push("(set-option :produce-unsat-cores true)");
      }
      if (opts?.produceModels) {
        lines.push("(set-option :produce-models true)");
      }
      lines.push(`(set-option :rlimit ${Math.max(1, Math.trunc(limits.rlimit))})`);
      lines.push(`(set-option :timeout ${Math.max(1, Math.trunc(limits.timeoutMs))})`);
    }
    lines.push(...this.declarations);
    for (const a of this.assertions) {
      if (opts?.named) {
        lines.push(`(assert (! ${a.expr} :named ${a.meta.name}))`);
      } else {
        lines.push(`(assert ${a.expr})`);
      }
    }
    return lines.join("\n") + "\n";
  }
}

interface LoweredExpr {
  smt: string;
  sort: SmtSort;
  guards: string[];
  targetNode?: IrObjectNode;
  targetSlot?: number;
}

function isNumericSort(sort: SmtSort): sort is "Int" | "Real" {
  return sort === "Int" || sort === "Real";
}

/**
 * Compile an `OPERATIONAL_TEMPLATE` or `ARCHETYPE` into a pure SMT-LIB 2.6
 * theory, symbol table, and structured assumptions manifest.
 */
export function compileTemplateToSmt(
  template: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  options?: CompileSmtOptions,
): CompiledTemplateSmt {
  const ir = extractConstraintIr(template, options);
  const builder = new SmtBuilder(ir, options);
  builder.build();

  const symbols: SmtSymbolTable = {
    vars: builder.vars,
    assertions: builder.assertionMap,
    presenceSym: builder.presenceSym,
    attrPresentSym: builder.attrPresentSym,
    valueSym: builder.valueSym,
    codeStringSym: builder.codeStringSym,
    termIdSym: builder.termIdSym,
    qtyMagSym: builder.qtyMagSym,
    qtyUnitsSym: builder.qtyUnitsSym,
    qtyPrecSym: builder.qtyPrecSym,
    ordValSym: builder.ordValSym,
    ordSymCodeSym: builder.ordSymCodeSym,
    ordSymTermSym: builder.ordSymTermSym,
    propNumSym: builder.propNumSym,
    propDenSym: builder.propDenSym,
    propTypeSym: builder.propTypeSym,
    ivLowerSym: builder.ivLowerSym,
    ivUpperSym: builder.ivUpperSym,
    ivLowerUnbSym: builder.ivLowerUnbSym,
    ivUpperUnbSym: builder.ivUpperUnbSym,
    ivLowerIncSym: builder.ivLowerIncSym,
    ivUpperIncSym: builder.ivUpperIncSym,
    tupleColSym: builder.tupleColSym,
    allModelSymbols: builder.allModelSymbols,
  };

  return {
    ir,
    smt2Preamble: builder.renderPreamble(),
    renderPreamble: (opts) => builder.renderPreamble(opts),
    symbols,
    assumptions: builder.assumptions,
    declarations: builder.declarations,
    assertions: builder.assertions,
  };
}
