/**
 * Optional runtime adapters for `regionstockholm/z3-wasm-singlethread` v0.1.0.
 *
 * Kept strictly separate from `mod.ts` and `ehrtslib/verification-smt` so core
 * bundles never pull in WASM glue or binaries (#333, ADR 0016).
 */

import type { SmtSolver } from "../smt/solver.ts";
import { Z3_RELEASE_PIN } from "./release_pin.ts";

export { Z3_RELEASE_PIN };
export type { SmtSolver };

export interface DenoZ3SolverOptions {
  /**
   * Absolute path to the extracted `z3-wasm-singlethread` package directory
   * containing `index.mjs`, `z3-built.mjs`, and `z3-built.wasm`.
   *
   * Defaults to `EHRTSLIB_Z3_DIR` env var, or
   * `<repo>/.cache/z3-wasm-singlethread/v0.1.0/pkg/`.
   */
  pkgDir?: string;
}

export interface BrowserZ3SolverOptions {
  /**
   * URL pointing to the staged `browser.mjs` file (with sibling `worker.mjs`,
   * `index.mjs`, `z3-built.mjs`, and `z3-built.wasm`).
   *
   * Defaults to `./vendor/z3/browser.mjs` resolved against `location.href`.
   */
  browserModuleUrl?: string;
}

interface RawZ3Instance {
  version(): string;
  evalSmtlib2(text: string): string | Promise<string>;
  cancel?(): Promise<void>;
  terminate?(): void;
}

function toFileUrlString(dirOrFile: string): string {
  const norm = dirOrFile.replaceAll("\\", "/").replace(/\/+$/, "");
  if (norm.startsWith("file://")) return norm;
  const prefix = norm.startsWith("/") ? "file://" : "file:///";
  return `${prefix}${norm}`;
}

/**
 * Initialize `z3-wasm-singlethread` v0.1.0 inside Deno / Node.
 * Uses dynamic `import()` so bundlers never statically pull in Z3.
 */
export async function createDenoZ3Solver(
  options?: DenoZ3SolverOptions,
): Promise<SmtSolver> {
  const defaultPkgDir = new URL(
    `../../.cache/z3-wasm-singlethread/${Z3_RELEASE_PIN.tag}/pkg/`,
    import.meta.url,
  );
  const envDir = typeof Deno !== "undefined"
    ? Deno.env.get("EHRTSLIB_Z3_DIR")
    : undefined;
  const pkgUrl = options?.pkgDir
    ? `${toFileUrlString(options.pkgDir)}/index.mjs`
    : envDir
    ? `${toFileUrlString(envDir)}/index.mjs`
    : new URL("index.mjs", defaultPkgDir).href;

  let mod: { init: (opts?: Record<string, unknown>) => Promise<RawZ3Instance> };
  try {
    mod = await import(/* @vite-ignore */ pkgUrl);
  } catch (err) {
    throw new Error(
      `Failed to load Z3 WASM module at ${pkgUrl}. Run 'deno task fetch:z3' first. (${
        err instanceof Error ? err.message : String(err)
      })`,
    );
  }
  const z3 = await mod.init();
  return {
    version: () => z3.version(),
    evalSmtlib2: (text: string) => z3.evalSmtlib2(text),
  };
}

/**
 * Lazy-load `z3-wasm-singlethread` v0.1.0 in a plain dedicated browser Web
 * Worker (no `SharedArrayBuffer`, no COOP/COEP headers — GitHub Pages safe).
 *
 * Uses a runtime-computed dynamic `import()` URL so esbuild/Vite/Rollup never
 * attempt to inline the 21.9 MB WASM module into the app bundle.
 */
export async function createBrowserZ3WorkerSolver(
  options?: BrowserZ3SolverOptions,
): Promise<SmtSolver> {
  const baseHref = typeof globalThis.location !== "undefined"
    ? globalThis.location.href
    : "http://localhost/";
  const moduleUrl = options?.browserModuleUrl ??
    new URL("./vendor/z3/browser.mjs", baseHref).href;

  // Indirection ensures bundlers treat this as a true runtime ESM import.
  const dynamicImport = new Function("u", "return import(u);") as (
    u: string,
  ) => Promise<{ createZ3Worker: () => Promise<RawZ3Instance> }>;

  const mod = await dynamicImport(moduleUrl);
  const worker = await mod.createZ3Worker();
  return {
    version: () => worker.version(),
    evalSmtlib2: (text: string) => worker.evalSmtlib2(text),
    cancel: worker.cancel ? () => worker.cancel!() : undefined,
    terminate: worker.terminate ? () => worker.terminate!() : undefined,
  };
}
