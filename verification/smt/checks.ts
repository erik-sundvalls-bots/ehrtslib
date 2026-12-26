/**
 * Design-time formal checks for openEHR Archetypes and Operational Templates:
 *
 * - {@link checkTemplateSatisfiability}: proves consistency or reports minimal
 *   unsat-core explanations of contradictory constraints/tuples/rules.
 * - {@link findUnreachableConstraints}: batches reachability queries for all
 *   optional nodes and choice alternatives in one Z3 round-trip, returning
 *   dead branches with unsat cores and explicitly excluded (`0..0`) nodes.
 */

import type * as openehr_am from "../../am/openehr_am.ts";
import {
  type BatchStats,
  type BatchedSmtQuery,
  runBatchedSmtQueries,
} from "./batch_protocol.ts";
import {
  type CompiledTemplateSmt,
  type CompileSmtOptions,
  compileTemplateToSmt,
  type SmtAssertionMeta,
} from "./emitter.ts";
import type { IrAssumption } from "./ir.ts";
import type { SmtValueMap } from "./sexpr.ts";
import type { SmtSolver, SmtVerdict, SolverLimits } from "./solver.ts";

export interface CheckOptions extends CompileSmtOptions {
  limits?: SolverLimits;
  /** Skip compiling if caller already holds a compiled theory. */
  compiled?: CompiledTemplateSmt;
  /** Include `(get-value (...))` witness map when `sat` (default true for satisfiability check). */
  includeWitness?: boolean;
  /** Include `(get-unsat-core)` diagnosis when `unsat` (default true). */
  includeUnsatCore?: boolean;
}

export interface SatisfiabilityResult {
  status: SmtVerdict;
  error?: string;
  witnessValues?: SmtValueMap;
  unsatCore?: SmtAssertionMeta[];
  assumptions: IrAssumption[];
  stats: BatchStats;
  compiled: CompiledTemplateSmt;
}

export interface UnreachableBranch {
  nodeKey: string;
  aomPath: string;
  rmPath: string;
  rmTypeName: string;
  nodeId?: string;
  label?: string;
  reason: "excluded" | "dead-optional" | "dead-choice";
  unsatCore?: SmtAssertionMeta[];
}

export interface ReachabilityResult {
  templateStatus: SmtVerdict;
  unreachable: UnreachableBranch[];
  excluded: UnreachableBranch[];
  inconclusive: Array<{
    nodeKey: string;
    aomPath: string;
    label?: string;
    verdict: SmtVerdict;
    error?: string;
  }>;
  checkedCount: number;
  assumptions: IrAssumption[];
  stats: BatchStats;
  compiled: CompiledTemplateSmt;
}

/**
 * Check whether at least one valid RM instance satisfies `template` (within
 * bounded multiplicity `K` and encoded constraint subset).
 */
export async function checkTemplateSatisfiability(
  template: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  solver: SmtSolver,
  options?: CheckOptions,
): Promise<SatisfiabilityResult> {
  const compiled = options?.compiled ?? compileTemplateToSmt(template, options);
  const query: BatchedSmtQuery = {
    id: "sat_root",
    assertions: [],
    requestModel: options?.includeWitness ?? true,
    requestUnsatCore: options?.includeUnsatCore ?? true,
  };
  const batch = await runBatchedSmtQueries(
    compiled,
    [query],
    solver,
    options?.limits,
  );
  const res = batch.results.get("sat_root")!;
  return {
    status: res.verdict,
    ...(res.error ? { error: res.error } : {}),
    ...(res.values ? { witnessValues: res.values } : {}),
    ...(res.unsatCoreDetails ? { unsatCore: res.unsatCoreDetails } : {}),
    assumptions: compiled.assumptions,
    stats: batch.stats,
    compiled,
  };
}

/**
 * Find optional nodes (`occurrences.min === 0, max !== 0`) and choice
 * alternatives (`C_SINGLE_ATTRIBUTE` siblings) that can never be instantiated
 * under the template's structural, tuple, RM, and BEOM rule constraints.
 */
export async function findUnreachableConstraints(
  template: openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE,
  solver: SmtSolver,
  options?: CheckOptions,
): Promise<ReachabilityResult> {
  const compiled = options?.compiled ?? compileTemplateToSmt(template, options);
  const ir = compiled.ir;

  const excluded: UnreachableBranch[] = ir.excludedNodeKeys
    .map((key) => ir.nodesByKey.get(key)!)
    .filter(Boolean)
    .map((node) => ({
      nodeKey: node.key,
      aomPath: node.aomPath,
      rmPath: node.rmPath,
      rmTypeName: node.rmTypeName,
      ...(node.nodeId ? { nodeId: node.nodeId } : {}),
      ...(node.label ? { label: node.label } : {}),
      reason: "excluded" as const,
    }));

  const targetKeys = [
    ...new Set([...ir.optionalNodeKeys, ...ir.choiceNodeKeys]),
  ];

  const queries: BatchedSmtQuery[] = [
    {
      id: "root",
      assertions: [],
      requestUnsatCore: options?.includeUnsatCore ?? true,
    },
    ...targetKeys.map((key) => {
      const node = ir.nodesByKey.get(key)!;
      return {
        id: `reach_${key}`,
        assertions: [
          {
            name: `q_present_${key}`,
            expr: compiled.symbols.presenceSym(key, 0),
            path: node.aomPath,
            description: `Require presence of ${node.aomPath}`,
          },
        ],
        requestUnsatCore: options?.includeUnsatCore ?? true,
      };
    }),
  ];

  const batch = await runBatchedSmtQueries(
    compiled,
    queries,
    solver,
    options?.limits,
  );
  const rootRes = batch.results.get("root")!;
  const unreachable: UnreachableBranch[] = [];
  const inconclusive: ReachabilityResult["inconclusive"] = [];

  for (const key of targetKeys) {
    const node = ir.nodesByKey.get(key)!;
    const res = batch.results.get(`reach_${key}`)!;
    if (res.verdict === "unsat") {
      unreachable.push({
        nodeKey: node.key,
        aomPath: node.aomPath,
        rmPath: node.rmPath,
        rmTypeName: node.rmTypeName,
        ...(node.nodeId ? { nodeId: node.nodeId } : {}),
        ...(node.label ? { label: node.label } : {}),
        reason: node.isChoiceAlternative ? "dead-choice" : "dead-optional",
        ...(res.unsatCoreDetails ? { unsatCore: res.unsatCoreDetails } : {}),
      });
    } else if (res.verdict === "unknown" || res.verdict === "error") {
      inconclusive.push({
        nodeKey: node.key,
        aomPath: node.aomPath,
        ...(node.label ? { label: node.label } : {}),
        verdict: res.verdict,
        ...(res.error ? { error: res.error } : {}),
      });
    }
  }

  return {
    templateStatus: rootRes.verdict,
    unreachable,
    excluded,
    inconclusive,
    checkedCount: targetKeys.length,
    assumptions: compiled.assumptions,
    stats: batch.stats,
    compiled,
  };
}
