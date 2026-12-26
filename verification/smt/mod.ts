/**
 * Pure TypeScript openEHR-to-SMT-LIB2 compiler and formal verification toolkit
 * (`ehrtslib/verification-smt`).
 *
 * Zero WASM dependency. Pair with `ehrtslib/verification-z3` (or any custom
 * {@link SmtSolver} implementation) to solve satisfiability, dead-branch
 * reachability, Z3-guided instance synthesis, and template subsumption queries.
 */

export * from "./ir.ts";
export { extractConstraintIr } from "./extract.ts";
export {
  DEFAULT_REAL_ABS_BOUND,
  JS_MAX_SAFE_INTEGER,
  compileTemplateToSmt,
  type CompiledTemplateSmt,
  type CompileSmtOptions,
  type RenderPreambleOptions,
  type SmtAssertionMeta,
  type SmtSort,
  type SmtSymbolTable,
  type SmtVarMeta,
} from "./emitter.ts";
export {
  smtIntLiteral,
  smtRealLiteral,
  smtStringLiteral,
  translateRegexToSmtRegLan,
  type RegexSmtResult,
  type RegexSmtUnsupported,
} from "./regex_smt.ts";
export {
  areUnitsComparable,
  FINITE_UCUM_TABLE,
  type UnitLinearFactor,
} from "./ucum_table.ts";
export {
  decodeSmtValue,
  parseGetValueOutput,
  parseSmtSExprs,
  parseUnsatCoreOutput,
  type SExpr,
  type SmtDecodedValue,
  type SmtValueMap,
} from "./sexpr.ts";
export {
  DEFAULT_SOLVER_LIMITS,
  type SmtSolver,
  type SmtVerdict,
  type SolverLimits,
} from "./solver.ts";
export {
  runBatchedSmtQueries,
  type BatchedSmtQuery,
  type BatchedSmtQueryResult,
  type BatchRunResult,
  type BatchStats,
} from "./batch_protocol.ts";
export {
  checkTemplateSatisfiability,
  findUnreachableConstraints,
  type CheckOptions,
  type ReachabilityResult,
  type SatisfiabilityResult,
  type UnreachableBranch,
} from "./checks.ts";
export {
  generateWithZ3,
  materializeSmtWitness,
  replayValidateInstance,
  synthesizeCounterexample,
  type GenerateWithZ3Options,
  type ReplayValidationReport,
  type Z3GenerationMode,
  type Z3SynthesisResult,
} from "./materialize.ts";
export {
  checkTemplateMigrationCompatibility,
  checkTemplateSubsumption,
  type BreakingChange,
  type SubsumptionOptions,
  type SubsumptionResult,
  type SubsumptionStatus,
} from "./subsumption.ts";
