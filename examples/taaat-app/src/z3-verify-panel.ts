/**
 * Lazy-loaded Z3 formal verification panel for TAAAT.
 *
 * Supports:
 * - Consistency & dead-branch checks with clickable paths selecting nodes in the outline tree
 * - Upgrade compatibility (`T_new ⊑ T_old`) against an in-memory snapshot or uploaded baseline
 * - Pure-TS SMT-LIB2 export/download without loading WASM
 * - Cancellation of in-flight Web Worker queries
 */

import type * as openehr_am from "../../../am/openehr_am.ts";
import { parseTemplateInput } from "../../../parser/mod.ts";
import type { SmtSolver } from "../../../verification/smt/solver.ts";

export interface TaaatZ3PanelCallbacks {
  resolveModel: () => openehr_am.OPERATIONAL_TEMPLATE | openehr_am.ARCHETYPE;
  getModelLabel: () => string;
  onSelectPath: (aomPath: string, nodeId?: string) => void;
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

export function mountTaaatZ3Panel(callbacks: TaaatZ3PanelCallbacks): void {
  const toggleBtn = document.getElementById("verify-model-btn");
  const panel = document.getElementById("taaat-z3-panel") as
    | HTMLElement
    | null;
  if (!toggleBtn || !panel) return;

  const btnClose = document.getElementById("taaat-z3-close");
  const btnVerify = document.getElementById("taaat-z3-run") as
    | HTMLButtonElement
    | null;
  const btnSnapshot = document.getElementById("taaat-z3-snapshot") as
    | HTMLButtonElement
    | null;
  const btnCompare = document.getElementById("taaat-z3-compare") as
    | HTMLButtonElement
    | null;
  const baselineInput = document.getElementById("taaat-z3-baseline-file") as
    | HTMLInputElement
    | null;
  const btnBaselineUpload = document.getElementById("taaat-z3-upload-baseline") as
    | HTMLButtonElement
    | null;
  const btnExport = document.getElementById("taaat-z3-export-smt") as
    | HTMLButtonElement
    | null;
  const btnCancel = document.getElementById("taaat-z3-cancel") as
    | HTMLButtonElement
    | null;
  const spinner = document.getElementById("taaat-z3-progress") as
    | HTMLProgressElement
    | null;
  const statusEl = document.getElementById("taaat-z3-status");
  const baselineLabel = document.getElementById("taaat-z3-baseline-label");
  const findingsEl = document.getElementById("taaat-z3-findings");
  const outputEl = document.getElementById("taaat-z3-output-code");

  let baselineModel:
    | openehr_am.OPERATIONAL_TEMPLATE
    | openehr_am.ARCHETYPE
    | undefined;
  let busy = false;

  const setBusy = (next: boolean) => {
    busy = next;
    if (btnVerify) btnVerify.disabled = next;
    if (btnSnapshot) btnSnapshot.disabled = next;
    if (btnCompare) btnCompare.disabled = next || !baselineModel;
    if (btnExport) btnExport.disabled = next;
    if (btnCancel) btnCancel.hidden = !next;
    if (spinner) spinner.hidden = !next;
  };

  const setStatus = (msg: string, state: "idle" | "ok" | "warn" | "err" = "idle") => {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.dataset.state = state;
  };

  const renderFindings = (
    items: Array<{ badge: string; path: string; nodeId?: string; detail: string }>,
  ) => {
    if (!findingsEl) return;
    findingsEl.innerHTML = "";
    if (!items.length) return;
    const ul = document.createElement("ul");
    ul.className = "z3-findings-list";
    for (const item of items) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "z3-finding-link";
      btn.textContent = `[${item.badge}] ${item.path}`;
      btn.addEventListener("click", () => {
        callbacks.onSelectPath(item.path, item.nodeId);
      });
      const desc = document.createElement("span");
      desc.className = "z3-finding-detail";
      desc.textContent = ` — ${item.detail}`;
      li.appendChild(btn);
      li.appendChild(desc);
      ul.appendChild(li);
    }
    findingsEl.appendChild(ul);
  };

  toggleBtn.addEventListener("click", () => {
    const nextOpen = panel.hidden;
    panel.hidden = !nextOpen;
    toggleBtn.setAttribute("aria-expanded", String(nextOpen));
  });

  btnClose?.addEventListener("click", () => {
    panel.hidden = true;
    toggleBtn.setAttribute("aria-expanded", "false");
  });

  btnCancel?.addEventListener("click", async () => {
    if (!cachedSolver?.cancel) return;
    try {
      await cachedSolver.cancel();
      setStatus("Z3 query cancelled (worker restarted).", "warn");
    } finally {
      setBusy(false);
    }
  });

  btnSnapshot?.addEventListener("click", () => {
    try {
      baselineModel = callbacks.resolveModel();
      if (baselineLabel) {
        baselineLabel.textContent = `Baseline: ${callbacks.getModelLabel()}`;
      }
      if (btnCompare) btnCompare.disabled = false;
      setStatus("Saved current model as baseline for upgrade compatibility check.", "ok");
    } catch (e) {
      setStatus(
        `Could not snapshot model: ${e instanceof Error ? e.message : String(e)}`,
        "err",
      );
    }
  });

  btnBaselineUpload?.addEventListener("click", () => baselineInput?.click());
  baselineInput?.addEventListener("change", async () => {
    const file = baselineInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseTemplateInput(text);
      const model = parsed.operationalTemplate ?? parsed.template ??
        parsed.archetype;
      if (!model) {
        throw new Error(`Unsupported baseline file kind: ${parsed.kind}`);
      }
      baselineModel = model;
      if (baselineLabel) baselineLabel.textContent = `Baseline: ${file.name}`;
      if (btnCompare) btnCompare.disabled = false;
      setStatus(`Loaded baseline ${file.name}. Ready to check T_new ⊑ T_old.`, "ok");
    } catch (e) {
      setStatus(
        `Failed to load baseline: ${e instanceof Error ? e.message : String(e)}`,
        "err",
      );
    } finally {
      baselineInput.value = "";
    }
  });

  btnExport?.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
      const model = callbacks.resolveModel();
      const { compileTemplateToSmt } = await import(
        "../../../verification/smt/mod.ts"
      );
      const compiled = compileTemplateToSmt(model);
      const smt = compiled.renderPreamble({ named: true });
      if (outputEl) outputEl.textContent = smt;
      renderFindings([]);
      setStatus(
        `Compiled SMT-LIB2 (${compiled.assertions.length} assertions). Zero WASM loaded.`,
        "ok",
      );
    } catch (e) {
      setStatus(
        `SMT export failed: ${e instanceof Error ? e.message : String(e)}`,
        "err",
      );
    } finally {
      setBusy(false);
    }
  });

  btnVerify?.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
      const model = callbacks.resolveModel();
      const { checkTemplateSatisfiability, findUnreachableConstraints } =
        await import("../../../verification/smt/mod.ts");
      const solver = await ensureBrowserSolver((m) => setStatus(m));
      setStatus(`Checking consistency & dead branches with Z3 ${solver.version()}…`);
      const sat = await checkTemplateSatisfiability(model, solver);
      const reach = await findUnreachableConstraints(model, solver, {
        compiled: sat.compiled,
      });

      const findings: Array<{
        badge: string;
        path: string;
        nodeId?: string;
        detail: string;
      }> = [];
      for (const c of sat.unsatCore ?? []) {
        findings.push({
          badge: c.kind,
          path: c.path,
          detail: c.description,
        });
      }
      for (const u of reach.unreachable) {
        findings.push({
          badge: u.reason,
          path: u.aomPath,
          nodeId: u.nodeId,
          detail: u.label ?? `${u.rmTypeName} is unreachable`,
        });
      }
      renderFindings(findings);

      if (outputEl) {
        outputEl.textContent = [
          `Z3 ${sat.stats.solverVersion} (crossOriginIsolated=${String((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated)})`,
          `Satisfiability: ${sat.status} (${sat.stats.totalMs} ms)`,
          `Dead branches: ${reach.unreachable.length} / ${reach.checkedCount} checked (${reach.stats.totalMs} ms)`,
          `Excluded (0..0): ${reach.excluded.length}`,
          `Assumptions: ${sat.assumptions.length}`,
        ].join("\n");
      }

      if (sat.status === "sat" && reach.unreachable.length === 0) {
        setStatus("Model is consistent (sat) with 0 dead branches.", "ok");
      } else if (sat.status === "unsat") {
        setStatus("Model is contradictory (unsat). Click a finding below to inspect.", "err");
      } else if (reach.unreachable.length > 0) {
        setStatus(
          `Consistent, with ${reach.unreachable.length} unreachable branch(es).`,
          "warn",
        );
      } else {
        setStatus(`Verification status: ${sat.status}.`, "warn");
      }
    } catch (e) {
      setStatus(
        `Verification failed: ${e instanceof Error ? e.message : String(e)}`,
        "err",
      );
    } finally {
      setBusy(false);
    }
  });

  btnCompare?.addEventListener("click", async () => {
    if (busy || !baselineModel) return;
    setBusy(true);
    try {
      const current = callbacks.resolveModel();
      const { checkTemplateSubsumption } = await import(
        "../../../verification/smt/mod.ts"
      );
      const solver = await ensureBrowserSolver((m) => setStatus(m));
      setStatus(`Checking upgrade compatibility (T_new ⊑ T_old)…`);
      const res = await checkTemplateSubsumption(baselineModel, current, solver);
      renderFindings(
        res.breakingChanges.map((bc) => ({
          badge: bc.kind,
          path: bc.path,
          detail: bc.description,
        })),
      );
      if (outputEl) {
        outputEl.textContent = res.counterexample
          ? JSON.stringify(
            {
              status: res.status,
              breakingChanges: res.breakingChanges.length,
              oldValidatorErrors: res.oldValidatorErrors?.map((e) => e.message),
              counterexample: res.counterexample,
            },
            null,
            2,
          )
          : `Status: ${res.status} (${res.stats.totalMs} ms, aligned ${res.stats.alignedNodes} node(s))`;
      }
      if (res.status === "subsumed") {
        setStatus(
          `Safe narrowing (T_new ⊑ T_old) within bound K (${res.stats.totalMs} ms).`,
          "ok",
        );
      } else if (res.status === "not-subsumed") {
        setStatus(
          `Breaking change: ${res.breakingChanges.length} constraint(s) widened (counterexample below).`,
          "err",
        );
      } else {
        setStatus(`Compatibility check inconclusive: ${res.error ?? "unknown"}.`, "warn");
      }
    } catch (e) {
      setStatus(
        `Compatibility check failed: ${e instanceof Error ? e.message : String(e)}`,
        "err",
      );
    } finally {
      setBusy(false);
    }
  });
}
