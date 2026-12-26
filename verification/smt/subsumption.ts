/**
 * Template Subsumption & Upgrade Compatibility Checker (`T_new ⊑ T_old`).
 *
 * Answers: *Is every RM instance valid under `tNew` (within bounded scope `K`)
 * also valid under `tOld`?*
 *
 * Query: `∃ instance : Valid(tNew, instance) ∧ ¬Valid(tOld, instance)`.
 * - `unsat` → `"subsumed"` (safe narrowing / equivalent within scope `K`).
 * - `sat`   → `"not-subsumed"` with concrete breaking changes, a materialized
 *             counterexample RM instance valid under `tNew`, and confirmed
 *             `TemplateValidator` + `validateArchetypeRules` errors against `tOld`.
 * - `unknown` / `error` → `"inconclusive"` (never reported as subsumed).
 */

import type * as openehr_am from "../../am/openehr_am.ts";
import { isSubtypeOf } from "../../meta/mod.ts";
import { validateArchetypeRules } from "../../validation/archetype_rules.ts";
import {
  TemplateValidator,
  type ValidationMessage,
} from "../../validation/template_validator.ts";
import {
  type CompileSmtOptions,
  compileTemplateToSmt,
  type CompiledTemplateSmt,
  type SmtAssertionMeta,
} from "./emitter.ts";
import type { IrAssumption, IrObjectNode } from "./ir.ts";
import { materializeSmtWitness } from "./materialize.ts";
import { parseGetValueOutput, type SmtValueMap } from "./sexpr.ts";
import {
  DEFAULT_SOLVER_LIMITS,
  type SmtSolver,
  type SolverLimits,
} from "./solver.ts";

export type SubsumptionStatus = "subsumed" | "not-subsumed" | "inconclusive";

export interface BreakingChange {
  kind:
    | "added-node"
    | "removed-mandatory-node"
    | "rm-type-mismatch"
    | "widened-constraint";
  path: string;
  description: string;
  oldAssertion?: SmtAssertionMeta;
}

export interface SubsumptionResult {
  status: SubsumptionStatus;
  breakingChanges: BreakingChange[];
  /** Concrete RM instance accepted by `tNew` and rejected by `tOld` (when `not-subsumed`). */
  counterexample?: Record<string, unknown>;
  /** Replay diagnostics confirming `counterexample` fails `TemplateValidator` on `tOld`. */
  oldValidatorErrors?: ValidationMessage[];
  /** Replay diagnostics confirming `counterexample` passes/fails on `tNew`. */
  newValidatorErrors?: ValidationMessage[];
  error?: string;
  assumptions: IrAssumption[];
  stats: {
    solverVersion: string;
    totalMs: number;
    alignedNodes: number;
    oldObligations: number;
  };
}

export interface SubsumptionOptions extends CompileSmtOptions {
  limits?: SolverLimits;
}

function matchNodeKey(node: IrObjectNode): string {
  const nameSuffix = node.fixedNameValue ? `::name=${node.fixedNameValue}` : "";
  return `${node.normalizedPath}${nameSuffix}`;
}

function alignNodes(
  oldCompiled: CompiledTemplateSmt,
  newCompiled: CompiledTemplateSmt,
): {
  oldToNew: Map<string, IrObjectNode>;
  newToOld: Map<string, IrObjectNode>;
} {
  const oldToNew = new Map<string, IrObjectNode>();
  const newToOld = new Map<string, IrObjectNode>();

  const oldByKey = new Map<string, IrObjectNode[]>();
  for (const node of oldCompiled.ir.nodesByKey.values()) {
    const k = matchNodeKey(node);
    const list = oldByKey.get(k) ?? [];
    list.push(node);
    oldByKey.set(k, list);
  }

  for (const newNode of newCompiled.ir.nodesByKey.values()) {
    const k = matchNodeKey(newNode);
    const candidates = oldByKey.get(k);
    if (!candidates?.length) continue;
    // Prefer exact RM type match, otherwise first unmatched candidate.
    let idx = candidates.findIndex((c) => c.rmTypeName === newNode.rmTypeName);
    if (idx < 0) idx = 0;
    const oldNode = candidates.splice(idx, 1)[0];
    oldToNew.set(oldNode.key, newNode);
    newToOld.set(newNode.key, oldNode);
  }

  return { oldToNew, newToOld };
}

function substituteSymbols(
  expr: string,
  substitutions: Map<string, string>,
): string {
  return expr.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (tok) =>
    substitutions.get(tok) ?? tok
  );
}

/**
 * Check whether `tNew` subsumes into `tOld` (`T_new ⊑ T_old`), i.e. every
 * instance valid under `tNew` is also valid under `tOld`.
 */
export async function checkTemplateSubsumption(
  tOld: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  tNew: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  solver: SmtSolver,
  options?: SubsumptionOptions,
): Promise<SubsumptionResult> {
  const t0 = performance.now();
  const oldCompiled = compileTemplateToSmt(tOld, {
    ...options,
    symbolPrefix: "old",
  });
  const newCompiled = compileTemplateToSmt(tNew, {
    ...options,
    symbolPrefix: "new",
  });

  const { oldToNew, newToOld } = alignNodes(oldCompiled, newCompiled);
  const assumptions: IrAssumption[] = [
    ...oldCompiled.assumptions.map((a) => ({
      ...a,
      path: `old:${a.path}`,
    })),
    ...newCompiled.assumptions.map((a) => ({
      ...a,
      path: `new:${a.path}`,
    })),
  ];

  // Map `old_*` symbols to their aligned `new_*` counterparts so both theories
  // talk about the exact same instance variables.
  const subMap = new Map<string, string>();
  const oldVarsOnly: string[] = [];

  for (const [oldSym, meta] of oldCompiled.symbols.vars) {
    const newNode = oldToNew.get(meta.nodeKey);
    if (!newNode) {
      oldVarsOnly.push(`(declare-const ${oldSym} ${meta.sort})`);
      continue;
    }
    if (meta.field === "present") {
      if (meta.slot < newNode.slotCount) {
        subMap.set(oldSym, newCompiled.symbols.presenceSym(newNode.key, meta.slot));
      } else {
        oldVarsOnly.push(`(declare-const ${oldSym} ${meta.sort})`);
      }
      continue;
    }
    if (meta.field.startsWith("attr:")) {
      const attrName = meta.field.slice(5);
      const newAttr = newNode.attributes.find((a) =>
        a.rmAttributeName === attrName
      );
      if (newAttr && meta.slot < newNode.slotCount) {
        subMap.set(oldSym, newCompiled.symbols.attrPresentSym(newAttr.key, meta.slot));
      } else {
        oldVarsOnly.push(`(declare-const ${oldSym} ${meta.sort})`);
      }
      continue;
    }

    // Match field variable if declared with identical sort in `new`
    const fieldCandidate = newSymForField(newCompiled, newNode, meta.slot, meta.field);
    if (
      fieldCandidate &&
      newCompiled.symbols.vars.get(fieldCandidate)?.sort === meta.sort
    ) {
      subMap.set(oldSym, fieldCandidate);
    } else {
      oldVarsOnly.push(`(declare-const ${oldSym} ${meta.sort})`);
    }
  }

  // Force unaligned old variables (e.g. removed optional attributes) to false
  // when checking presence, because `tNew` never emits them.
  const unalignedOldAssertions: string[] = [];
  for (const [oldSym, meta] of oldCompiled.symbols.vars) {
    if (subMap.has(oldSym)) continue;
    if (meta.sort === "Bool" && (meta.field === "present" || meta.field.startsWith("attr:"))) {
      unalignedOldAssertions.push(`(assert (not ${oldSym}))`);
    }
  }

  // Collect breach-indicator obligations for every `tOld` constraint plus
  // structural additions / RM type mismatches in `tNew`.
  const breachMeta: Array<{ sym: string; change: BreakingChange }> = [];
  let breachIdx = 0;
  const addBreach = (expr: string, change: BreakingChange): string => {
    const sym = `breach_${breachIdx++}`;
    breachMeta.push({ sym, change });
    return `(assert (= ${sym} ${expr}))`;
  };

  const breachDecls: string[] = [];
  const breachAsserts: string[] = [];

  const registerBreach = (violatedExpr: string, change: BreakingChange) => {
    const sym = `breach_${breachIdx}`;
    breachDecls.push(`(declare-const ${sym} Bool)`);
    breachAsserts.push(addBreach(violatedExpr, change));
  };

  // 1. Check every aligned RM type compatibility
  for (const [oldNodeKey, newNode] of oldToNew) {
    const oldNode = oldCompiled.ir.nodesByKey.get(oldNodeKey)!;
    if (
      oldNode.rmTypeName !== newNode.rmTypeName &&
      !isSubtypeOf(newNode.rmTypeName, oldNode.rmTypeName)
    ) {
      const nPres = newCompiled.symbols.presenceSym(newNode.key, 0);
      registerBreach(nPres, {
        kind: "rm-type-mismatch",
        path: newNode.aomPath,
        description: `RM type changed from ${oldNode.rmTypeName} to ${newNode.rmTypeName}`,
      });
    }
  }

  // 2. Check nodes added in tNew that do not exist in tOld
  for (const newNode of newCompiled.ir.nodesByKey.values()) {
    if (newNode.excluded || newToOld.has(newNode.key)) continue;
    if (newNode.key === newCompiled.ir.root.key) continue;
    // Skip descendants whose parent is itself unaligned (highest ancestor governs)
    if (newNode.parentNodeKey && !newToOld.has(newNode.parentNodeKey)) continue;
    const oldOwner = newNode.parentNodeKey
      ? newToOld.get(newNode.parentNodeKey)
      : undefined;
    if (oldOwner) {
      const newParentAttr = newNode.parentAttrKey
        ? newCompiled.ir.attrsByKey.get(newNode.parentAttrKey)
        : undefined;
      const parentAttrName = newParentAttr?.rmAttributeName;
      if (parentAttrName) {
        const oldAttr = oldOwner.attributes.find((a) =>
          a.rmAttributeName === parentAttrName
        );
        // Unconstrained RM attribute in tOld: constraining it in tNew is a safe narrowing
        if (!oldAttr || (!oldAttr.excluded && oldAttr.children.length === 0)) {
          continue;
        }
        if (
          oldAttr.children.some((c) =>
            !c.excluded &&
            c.attributes.length === 0 &&
            !c.primitive &&
            !c.terminology &&
            !c.quantityList?.length &&
            !c.ordinalList?.length &&
            isSubtypeOf(newNode.rmTypeName, c.rmTypeName)
          )
        ) {
          continue;
        }
      }
    }
    const nPres = newCompiled.symbols.presenceSym(newNode.key, 0);
    registerBreach(nPres, {
      kind: "added-node",
      path: newNode.aomPath,
      description: `New node ${newNode.aomPath} (${newNode.rmTypeName}) is not declared in older template`,
    });
  }

  // 3. Check every `tOld` semantic constraint (excluding json_bounds / root / symmetry)
  const skippedKinds = new Set(["json_bounds", "symmetry"]);
  let oldObligations = 0;
  for (const a of oldCompiled.assertions) {
    if (skippedKinds.has(a.meta.kind)) continue;
    // Only consider constraints referencing at least one aligned variable or removed mandatory node
    const rewritten = substituteSymbols(a.expr, subMap);
    oldObligations++;
    registerBreach(`(not ${rewritten})`, {
      kind: a.meta.kind === "existence" && !subMap.has(a.expr)
        ? "removed-mandatory-node"
        : "widened-constraint",
      path: a.meta.path,
      description: `Violates old template constraint: ${a.meta.description}`,
      oldAssertion: a.meta,
    });
  }

  const limits = {
    rlimit: options?.limits?.rlimit ?? DEFAULT_SOLVER_LIMITS.rlimit,
    timeoutMs: options?.limits?.timeoutMs ?? DEFAULT_SOLVER_LIMITS.timeoutMs,
  };

  if (breachMeta.length === 0) {
    return {
      status: "subsumed",
      breakingChanges: [],
      assumptions,
      stats: {
        solverVersion: solver.version(),
        totalMs: Math.round(performance.now() - t0),
        alignedNodes: oldToNew.size,
        oldObligations,
      },
    };
  }

  const breachSyms = breachMeta.map((b) => b.sym);
  const scriptBase = [
    `(set-option :rlimit ${Math.max(1, Math.trunc(limits.rlimit))})`,
    `(set-option :timeout ${Math.max(1, Math.trunc(limits.timeoutMs))})`,
    newCompiled.renderPreamble({ named: false, omitOptions: true }),
    ...oldVarsOnly,
    ...unalignedOldAssertions,
    ...breachDecls,
    ...breachAsserts,
    `(assert (or ${breachSyms.join(" ")}))`,
  ];

  // Pass 1: check-sat
  const out1 = await solver.evalSmtlib2(
    [...scriptBase, "(check-sat)"].join("\n") + "\n",
  );
  const verdict = extractVerdict(out1);
  if (verdict === "unsat") {
    return {
      status: "subsumed",
      breakingChanges: [],
      assumptions,
      stats: {
        solverVersion: solver.version(),
        totalMs: Math.round(performance.now() - t0),
        alignedNodes: oldToNew.size,
        oldObligations,
      },
    };
  }
  if (verdict !== "sat") {
    return {
      status: "inconclusive",
      breakingChanges: [],
      error: out1.trim() || `Solver returned ${verdict}`,
      assumptions,
      stats: {
        solverVersion: solver.version(),
        totalMs: Math.round(performance.now() - t0),
        alignedNodes: oldToNew.size,
        oldObligations,
      },
    };
  }

  // Pass 2: extract witness values & breached obligation flags
  const allQuerySyms = [...newCompiled.symbols.allModelSymbols, ...breachSyms];
  const out2 = await solver.evalSmtlib2(
    [
      "(set-option :produce-models true)",
      ...scriptBase,
      "(check-sat)",
      `(get-value (${allQuerySyms.join(" ")}))`,
    ].join("\n") + "\n",
  );
  const values: SmtValueMap = parseGetValueOutput(out2);
  const breakingChanges = breachMeta
    .filter((b) => values.get(b.sym) === true)
    .map((b) => b.change);

  const counterexample = materializeSmtWitness(
    tNew,
    newCompiled,
    values,
    options?.language,
  );

  // Replay counterexample against both tOld and tNew
  const validator = new TemplateValidator({
    validateInvariants: true,
    validateRMSpecification: true,
    validateTerminology: true,
    validateIntervals: true,
    validateUnits: true,
  });
  const oldTplRes = validator.validate(counterexample, tOld);
  const oldRuleMsgs = validateArchetypeRules(counterexample, tOld)
    .filter((m) => m.severity === "error");
  const newTplRes = validator.validate(counterexample, tNew);
  const newRuleMsgs = validateArchetypeRules(counterexample, tNew)
    .filter((m) => m.severity === "error");

  return {
    status: "not-subsumed",
    breakingChanges,
    counterexample,
    oldValidatorErrors: [...oldTplRes.errors, ...oldRuleMsgs],
    newValidatorErrors: [...newTplRes.errors, ...newRuleMsgs],
    assumptions,
    stats: {
      solverVersion: solver.version(),
      totalMs: Math.round(performance.now() - t0),
      alignedNodes: oldToNew.size,
      oldObligations,
    },
  };
}

/**
 * Convenience helper for Contribution Builder `migrate-template` workflows.
 */
export async function checkTemplateMigrationCompatibility(
  sourceTemplate: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  targetTemplate: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  solver: SmtSolver,
  options?: SubsumptionOptions,
): Promise<SubsumptionResult> {
  return await checkTemplateSubsumption(
    sourceTemplate,
    targetTemplate,
    solver,
    options,
  );
}

function newSymForField(
  compiled: CompiledTemplateSmt,
  node: IrObjectNode,
  slot: number,
  field: string,
): string | undefined {
  const s = compiled.symbols;
  switch (field) {
    case "value":
      if (node.kind === "ordinal" || node.kind === "scale") {
        return s.ordValSym(node.key, slot);
      }
      return s.valueSym(node.key, slot);
    case "temporal_ord":
      return s.valueSym(node.key, slot);
    case "code_string":
      return s.codeStringSym(node.key, slot);
    case "terminology_id":
      return s.termIdSym(node.key, slot);
    case "magnitude":
      return s.qtyMagSym(node.key, slot);
    case "units":
      return s.qtyUnitsSym(node.key, slot);
    case "precision":
      return s.qtyPrecSym(node.key, slot);
    case "symbol_code":
      return s.ordSymCodeSym(node.key, slot);
    case "symbol_terminology":
      return s.ordSymTermSym(node.key, slot);
    case "numerator":
      return s.propNumSym(node.key, slot);
    case "denominator":
      return s.propDenSym(node.key, slot);
    case "type":
      return s.propTypeSym(node.key, slot);
    case "lower":
      return s.ivLowerSym(node.key, slot);
    case "upper":
      return s.ivUpperSym(node.key, slot);
    case "lower_unbounded":
      return s.ivLowerUnbSym(node.key, slot);
    case "upper_unbounded":
      return s.ivUpperUnbSym(node.key, slot);
    case "lower_included":
      return s.ivLowerIncSym(node.key, slot);
    case "upper_included":
      return s.ivUpperIncSym(node.key, slot);
    default:
      if (field.startsWith("tuple:")) {
        return s.tupleColSym(node.key, slot, field.slice(6));
      }
      return undefined;
  }
}

function extractVerdict(out: string): "sat" | "unsat" | "unknown" | "error" {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    if (l === "sat" || l === "unsat" || l === "unknown") return l;
  }
  if (lines.some((l) => l.startsWith("(error"))) return "error";
  return "unknown";
}
