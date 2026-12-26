/**
 * Two-pass batching protocol for `regionstockholm/z3-wasm-singlethread`'s
 * single-shot `evalSmtlib2(text)` API (which creates a fresh `Z3_context` per
 * call).
 *
 * - Pass 1 runs `(push 1) ... (check-sat) (pop 1)` for every query in a single
 *   invocation delimited by `(echo "::ehrtslib-query-start:<id>")` /
 *   `(echo "::ehrtslib-query-end:<id>")`.
 * - Pass 2a runs `(get-value (...))` only for `sat` queries requesting models.
 * - Pass 2b runs `(set-option :produce-unsat-cores true)` with `:named`
 *   assertions and `(get-unsat-core)` only for `unsat` queries requesting cores.
 */

import type { CompiledTemplateSmt, SmtAssertionMeta } from "./emitter.ts";
import {
  parseGetValueOutput,
  parseUnsatCoreOutput,
  type SmtValueMap,
} from "./sexpr.ts";
import type { SmtSolver, SmtVerdict, SolverLimits } from "./solver.ts";

export interface BatchedSmtQuery {
  id: string;
  /** Additional SMT-LIB2 assertions pushed for this query only. */
  assertions: Array<{ name?: string; expr: string; description?: string; path?: string }>;
  /** Request `(get-value (...))` on `sat` (defaults to false). */
  requestModel?: boolean;
  /** Specific symbols to extract in Pass 2a (defaults to all model symbols). */
  modelSymbols?: string[];
  /** Request `(get-unsat-core)` on `unsat` (defaults to false). */
  requestUnsatCore?: boolean;
}

export interface BatchedSmtQueryResult {
  id: string;
  verdict: SmtVerdict;
  error?: string;
  values?: SmtValueMap;
  unsatCoreNames?: string[];
  unsatCoreDetails?: SmtAssertionMeta[];
}

export interface BatchStats {
  solverVersion: string;
  queryCount: number;
  pass1Ms: number;
  pass2ModelMs: number;
  pass2CoreMs: number;
  totalMs: number;
}

export interface BatchRunResult {
  results: Map<string, BatchedSmtQueryResult>;
  stats: BatchStats;
}

const START_PREFIX = "::ehrtslib-query-start:";
const END_PREFIX = "::ehrtslib-query-end:";

function unwrapZ3ErrorEnvelope(output: string): string {
  const t = output.trim();
  if (!t.startsWith('(error "') || !t.endsWith('")')) return output;
  // Z3 WASM wrapper catches non-zero exit/error streams and quotes the whole output.
  const inner = t.slice('(error "'.length, -2);
  if (!inner.includes(START_PREFIX) && !inner.includes(END_PREFIX)) {
    return output;
  }
  return inner
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function parseBatchedOutput(
  output: string,
  queries: BatchedSmtQuery[],
): Map<string, { verdict: SmtVerdict; body: string; error?: string }> {
  const out = new Map<
    string,
    { verdict: SmtVerdict; body: string; error?: string }
  >();
  const lines = unwrapZ3ErrorEnvelope(output).split(/\r?\n/);

  let activeId: string | undefined;
  let buf: string[] = [];
  const globalErrors: string[] = [];

  const finalize = (id: string, bodyLines: string[]) => {
    const body = bodyLines.join("\n").trim();
    const errorLines = bodyLines.filter((l) => l.trim().startsWith("(error"));
    const nonEmpty = bodyLines.map((l) => l.trim()).filter(Boolean);
    const verdictToken = nonEmpty.find((t) =>
      t === "sat" || t === "unsat" || t === "unknown"
    );
    const isLimitError = errorLines.some((l) =>
      /cancel|resource limit|rlimit|timeout/i.test(l)
    );
    if (verdictToken) {
      out.set(id, {
        verdict: verdictToken as SmtVerdict,
        body,
        ...(errorLines.length ? { error: errorLines.join("; ") } : {}),
      });
    } else if (isLimitError) {
      out.set(id, {
        verdict: "unknown",
        body,
        error: errorLines.join("; "),
      });
    } else if (errorLines.length) {
      out.set(id, {
        verdict: "error",
        body,
        error: errorLines.join("; "),
      });
    } else {
      out.set(id, {
        verdict: "unknown",
        body,
        error: body ? `Unexpected solver output: ${body}` : "No verdict returned",
      });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const marker = trimmed.length >= 2 && trimmed.startsWith('"') &&
        trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed;
    if (marker.startsWith(START_PREFIX)) {
      activeId = marker.slice(START_PREFIX.length);
      buf = [];
      continue;
    }
    if (marker.startsWith(END_PREFIX)) {
      const endId = marker.slice(END_PREFIX.length);
      if (activeId === endId) {
        finalize(activeId, buf);
      }
      activeId = undefined;
      buf = [];
      continue;
    }
    if (activeId !== undefined) {
      buf.push(line);
    } else if (trimmed.startsWith("(error")) {
      globalErrors.push(trimmed);
    }
  }

  const globalIsLimit = globalErrors.length > 0 &&
    globalErrors.every((l) => /cancel|resource limit|rlimit|timeout/i.test(l));
  for (const q of queries) {
    if (!out.has(q.id)) {
      out.set(q.id, {
        verdict: globalErrors.length && !globalIsLimit ? "error" : "unknown",
        body: "",
        ...(globalErrors.length ? { error: globalErrors.join("; ") } : {}),
      });
    }
  }

  return out;
}

/**
 * Execute one or more queries sharing `compiled`'s preamble using the two-pass
 * protocol designed for single-context WASM evaluation.
 */
export async function runBatchedSmtQueries(
  compiled: CompiledTemplateSmt,
  queries: BatchedSmtQuery[],
  solver: SmtSolver,
  limits?: SolverLimits,
): Promise<BatchRunResult> {
  const tStart = performance.now();
  const results = new Map<string, BatchedSmtQueryResult>();
  if (!queries.length) {
    return {
      results,
      stats: {
        solverVersion: solver.version(),
        queryCount: 0,
        pass1Ms: 0,
        pass2ModelMs: 0,
        pass2CoreMs: 0,
        totalMs: 0,
      },
    };
  }

  // Pass 1: check-sat only (never triggers model-unavailable noise)
  const p1Parts: string[] = [compiled.renderPreamble({ named: false, limits })];
  for (const q of queries) {
    p1Parts.push(`(echo "${START_PREFIX}${q.id}")`);
    p1Parts.push("(push 1)");
    for (const a of q.assertions) {
      p1Parts.push(`(assert ${a.expr})`);
    }
    p1Parts.push("(check-sat)");
    p1Parts.push("(pop 1)");
    p1Parts.push(`(echo "${END_PREFIX}${q.id}")`);
  }
  const t1 = performance.now();
  const p1Out = await solver.evalSmtlib2(p1Parts.join("\n") + "\n");
  const pass1Ms = Math.round(performance.now() - t1);
  const parsed1 = parseBatchedOutput(p1Out, queries);

  for (const q of queries) {
    const res = parsed1.get(q.id)!;
    results.set(q.id, {
      id: q.id,
      verdict: res.verdict,
      ...(res.error ? { error: res.error } : {}),
    });
  }

  // Pass 2a: extract models only for `sat` queries requesting them
  let pass2ModelMs = 0;
  const modelQueries = queries.filter((q) =>
    q.requestModel && results.get(q.id)?.verdict === "sat"
  );
  if (modelQueries.length > 0) {
    const p2a: string[] = [
      compiled.renderPreamble({ named: false, produceModels: true, limits }),
    ];
    for (const q of modelQueries) {
      const syms = q.modelSymbols ?? compiled.symbols.allModelSymbols;
      p2a.push(`(echo "${START_PREFIX}${q.id}")`);
      p2a.push("(push 1)");
      for (const a of q.assertions) {
        p2a.push(`(assert ${a.expr})`);
      }
      p2a.push("(check-sat)");
      if (syms.length > 0) {
        p2a.push(`(get-value (${syms.join(" ")}))`);
      }
      p2a.push("(pop 1)");
      p2a.push(`(echo "${END_PREFIX}${q.id}")`);
    }
    const t2a = performance.now();
    const p2aOut = await solver.evalSmtlib2(p2a.join("\n") + "\n");
    pass2ModelMs = Math.round(performance.now() - t2a);
    const parsed2a = parseBatchedOutput(p2aOut, modelQueries);
    for (const q of modelQueries) {
      const block = parsed2a.get(q.id);
      if (block && block.verdict === "sat") {
        results.get(q.id)!.values = parseGetValueOutput(block.body);
      }
    }
  }

  // Pass 2b: extract unsat cores only for `unsat` queries requesting them
  let pass2CoreMs = 0;
  const coreQueries = queries.filter((q) =>
    q.requestUnsatCore && results.get(q.id)?.verdict === "unsat"
  );
  if (coreQueries.length > 0) {
    const p2b: string[] = [
      compiled.renderPreamble({
        named: true,
        produceUnsatCores: true,
        limits,
      }),
    ];
    const queryMetaByName = new Map<string, SmtAssertionMeta>();
    for (const q of coreQueries) {
      p2b.push(`(echo "${START_PREFIX}${q.id}")`);
      p2b.push("(push 1)");
      q.assertions.forEach((a, idx) => {
        const name = a.name ?? `q_${q.id}_${idx}`;
        queryMetaByName.set(name, {
          name,
          kind: "query",
          path: a.path ?? "/",
          description: a.description ?? `Query assertion ${name}`,
        });
        p2b.push(`(assert (! ${a.expr} :named ${name}))`);
      });
      p2b.push("(check-sat)");
      p2b.push("(get-unsat-core)");
      p2b.push("(pop 1)");
      p2b.push(`(echo "${END_PREFIX}${q.id}")`);
    }
    const t2b = performance.now();
    const p2bOut = await solver.evalSmtlib2(p2b.join("\n") + "\n");
    pass2CoreMs = Math.round(performance.now() - t2b);
    const parsed2b = parseBatchedOutput(p2bOut, coreQueries);
    for (const q of coreQueries) {
      const block = parsed2b.get(q.id);
      if (block && block.verdict === "unsat") {
        const names = parseUnsatCoreOutput(block.body);
        const entry = results.get(q.id)!;
        entry.unsatCoreNames = names;
        entry.unsatCoreDetails = names
          .map((n) =>
            compiled.symbols.assertions.get(n) ?? queryMetaByName.get(n)
          )
          .filter((m): m is SmtAssertionMeta => Boolean(m));
      }
    }
  }

  return {
    results,
    stats: {
      solverVersion: solver.version(),
      queryCount: queries.length,
      pass1Ms,
      pass2ModelMs,
      pass2CoreMs,
      totalMs: Math.round(performance.now() - tStart),
    },
  };
}
