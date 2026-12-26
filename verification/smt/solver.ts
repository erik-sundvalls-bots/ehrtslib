/**
 * Minimal solver port shared by pure-TS verification code and runtime adapters
 * (Deno/Node `index.mjs` or browser Web Worker `browser.mjs`).
 */

export interface SmtSolver {
  /** Evaluate an SMT-LIB2 script in a fresh solver context and return stdout. */
  evalSmtlib2(smt2: string): Promise<string> | string;
  /** Full solver version string (e.g. `"5.3.2.0"`). */
  version(): string;
  /** Optional cancellation handle (terminates and restarts Worker in browser). */
  cancel?(): Promise<void>;
  /** Optional cleanup handle. */
  terminate?(): void;
}

export type SmtVerdict = "sat" | "unsat" | "unknown" | "error";

export interface SolverLimits {
  /** Deterministic Z3 resource limit (`(set-option :rlimit <N>)`). Default 2_000_000. */
  rlimit?: number;
  /** Wall-clock safety timeout in ms (`(set-option :timeout <ms>)`). Default 10_000. */
  timeoutMs?: number;
}

export const DEFAULT_SOLVER_LIMITS: Required<SolverLimits> = {
  rlimit: 2_000_000,
  timeoutMs: 10_000,
};
