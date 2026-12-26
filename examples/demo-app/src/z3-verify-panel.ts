/**
 * Lazy-loaded Z3 formal verification panel for the ehrtslib Converter Demo.
 *
 * Uses dynamic `import()` for both `verification/smt/mod.ts` and
 * `verification/z3/mod.ts` so the initial Demo load fetches zero Z3/WASM bytes
 * and runs in a plain Web Worker without COOP/COEP headers (GitHub Pages safe).
 */

import type * as openehr_am from "../../../am/openehr_am.ts";
import type { SmtSolver } from "../../../verification/smt/solver.ts";

export interface DemoZ3PanelCallbacks {
  resolveTemplate: () => openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE;
  getGenerationMode: () => "minimal" | "example" | "maximal";
  getLanguage: () => string | undefined;
  onSynthesizedInstance: (instance: Record<string, unknown>) => Promise<void>;
}

let cachedSolver: SmtSolver | undefined;

async function ensureBrowserSolver(
  onStatus: (msg: string) => void,
): Promise<SmtSolver> {
  if (cachedSolver) return cachedSolver;
  onStatus("Loading Z3 WASM worker (first run downloads ~6 MB gzipped)…");
  const { createBrowserZ3WorkerSolver } = await import(
    "../../../verification/z3/mod.ts"
  );
  cachedSolver = await createBrowserZ3WorkerSolver({
    browserModuleUrl: new URL("./vendor/z3/browser.mjs", globalThis.location.href).href,
  });
  return cachedSolver;
}

export function mountDemoZ3VerifyPanel(callbacks: DemoZ3PanelCallbacks): void {
  const details = document.getElementById("z3-verify-panel") as
    | HTMLDetailsElement
    | null;
  if (!details) return;

  const btnVerify = document.getElementById("z3-btn-verify") as
    | HTMLButtonElement
    | null;
  const btnGenerate = document.getElementById("z3-btn-generate") as
    | HTMLButtonElement
    | null;
  const btnExport = document.getElementById("z3-btn-export-smt") as
    | HTMLButtonElement
    | null;
  const btnCancel = document.getElementById("z3-btn-cancel") as
    | HTMLButtonElement
    | null;
  const spinner = document.getElementById("z3-progress") as
    | HTMLProgressElement
    | null;
  const statusEl = document.getElementById("z3-status");
  const outputEl = document.getElementById("z3-output-code");

  let busy = false;

  const setBusy = (next: boolean) => {
    busy = next;
    if (btnVerify) btnVerify.disabled = next;
    if (btnGenerate) btnGenerate.disabled = next;
    if (btnExport) btnExport.disabled = next;
    if (btnCancel) btnCancel.hidden = !next;
    if (spinner) spinner.hidden = !next;
  };

  const setStatus = (text: string, state: "idle" | "ok" | "warn" | "err" = "idle") => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.state = state;
  };

  const setOutput = (text: string) => {
    if (outputEl) outputEl.textContent = text;
  };

  btnCancel?.addEventListener("click", async () => {
    if (!cachedSolver?.cancel) return;
    setStatus("Cancelling active Z3 query…", "warn");
    try {
      await cachedSolver.cancel();
      setStatus("Z3 query cancelled (worker restarted).", "warn");
    } catch (e) {
      setStatus(
        `Cancel failed: ${e instanceof Error ? e.message : String(e)}`,
        "err",
      );
    } finally {
      setBusy(false);
    }
  });

  btnExport?.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
      const tpl = callbacks.resolveTemplate();
      setStatus("Compiling template to SMT-LIB2 (pure TS, no WASM)…");
      const { compileTemplateToSmt } = await import(
        "../../../verification/smt/mod.ts"
      );
      const compiled = compileTemplateToSmt(tpl, {
        language: callbacks.getLanguage(),
      });
      const smtText = compiled.renderPreamble({ named: true });
      setOutput(smtText);
      setStatus(
        `Exported SMT-LIB2 (${compiled.assertions.length} assertions, ${compiled.assumptions.length} assumptions). No WASM loaded.`,
        "ok",
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStatus(`SMT export failed: ${msg}`, "err");
      setOutput(msg);
    } finally {
      setBusy(false);
    }
  });

  btnVerify?.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
      const tpl = callbacks.resolveTemplate();
      const { checkTemplateSatisfiability, findUnreachableConstraints } =
        await import("../../../verification/smt/mod.ts");
      const solver = await ensureBrowserSolver((m) => setStatus(m));
      setStatus(`Running Z3 ${solver.version()} consistency & dead-branch checks…`);
      const sat = await checkTemplateSatisfiability(tpl, solver, {
        language: callbacks.getLanguage(),
      });
      const reach = await findUnreachableConstraints(tpl, solver, {
        compiled: sat.compiled,
      });

      const lines: string[] = [
        `Solver: Z3 ${sat.stats.solverVersion} (crossOriginIsolated=${String((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated)})`,
        `Satisfiability: ${sat.status} (${sat.stats.totalMs} ms)`,
      ];
      if (sat.unsatCore?.length) {
        lines.push("", "Unsat core (contradicting constraints):");
        for (const c of sat.unsatCore) {
          lines.push(`  - [${c.kind}] ${c.path}: ${c.description}`);
        }
      }
      lines.push(
        "",
        `Reachability: checked ${reach.checkedCount} optional/choice node(s) in ${reach.stats.totalMs} ms`,
        `  Dead (unsat) branches: ${reach.unreachable.length}`,
        `  Explicitly excluded (0..0): ${reach.excluded.length}`,
        `  Inconclusive (unknown/error): ${reach.inconclusive.length}`,
      );
      for (const u of reach.unreachable) {
        lines.push(`  - [${u.reason}] ${u.aomPath}${u.label ? ` (${u.label})` : ""}`);
      }
      if (sat.assumptions.length) {
        lines.push("", `Assumptions (${sat.assumptions.length}):`);
        for (const a of sat.assumptions.slice(0, 12)) {
          lines.push(`  - [${a.kind}] ${a.path}: ${a.message}`);
        }
        if (sat.assumptions.length > 12) {
          lines.push(`  … (${sat.assumptions.length - 12} more)`);
        }
      }
      setOutput(lines.join("\n"));

      if (sat.status === "sat" && reach.unreachable.length === 0) {
        setStatus(
          `Consistent (sat), 0 dead branches (${sat.stats.totalMs + reach.stats.totalMs} ms).`,
          "ok",
        );
      } else if (sat.status === "unsat") {
        setStatus(
          `Contradictory template (unsat): ${sat.unsatCore?.length ?? 0} core constraint(s).`,
          "err",
        );
      } else if (reach.unreachable.length > 0) {
        setStatus(
          `Consistent (sat), but found ${reach.unreachable.length} unreachable branch(es).`,
          "warn",
        );
      } else {
        setStatus(`Verification status: ${sat.status}.`, "warn");
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStatus(`Verification failed: ${msg}`, "err");
      setOutput(msg);
    } finally {
      setBusy(false);
    }
  });

  btnGenerate?.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
      const tpl = callbacks.resolveTemplate();
      const { generateWithZ3 } = await import(
        "../../../verification/smt/mod.ts"
      );
      const solver = await ensureBrowserSolver((m) => setStatus(m));
      setStatus(`Synthesizing rule-valid RM sample with Z3 ${solver.version()}…`);
      const res = await generateWithZ3(tpl, solver, {
        mode: callbacks.getGenerationMode(),
        language: callbacks.getLanguage(),
      });
      if (res.status !== "sat" || !res.instance) {
        setStatus(`Cannot synthesize sample: ${res.status}`, "err");
        setOutput(res.error ?? `Solver returned ${res.status}`);
        return;
      }

      await callbacks.onSynthesizedInstance(res.instance);
      const replayValid = res.replay?.valid === true;
      const errCount = (res.replay?.templateErrors.length ?? 0) +
        (res.replay?.rmSpecErrors.length ?? 0) +
        (res.replay?.ruleErrors.length ?? 0);
      setStatus(
        replayValid
          ? `Generated & replay-verified sample (0 errors, ${res.attempts} attempt(s), ${res.stats.totalMs} ms).`
          : `Generated sample, replay reported ${errCount} error(s) (${res.attempts} attempt(s)).`,
        replayValid ? "ok" : "warn",
      );
      setOutput(JSON.stringify(res.instance, null, 2));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStatus(`Synthesis failed: ${msg}`, "err");
      setOutput(msg);
    } finally {
      setBusy(false);
    }
  });
}
