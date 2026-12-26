#!/usr/bin/env -S deno run -A
/**
 * Fetch and SHA-256-verify the pinned `regionstockholm/z3-wasm-singlethread`
 * release tarball into `.cache/z3-wasm-singlethread/<tag>/pkg/`, and optionally
 * stage the browser runtime files into a static app directory (e.g.
 * `docs/demo/vendor/z3/` or `docs/taaat/vendor/z3/`).
 *
 * Idempotent: fast-paths when `.stamp` and `z3-built.wasm` match the pin.
 *
 * Usage:
 *   deno run -A scripts/fetch_z3_wasm.ts
 *   deno run -A scripts/fetch_z3_wasm.ts --stage docs/demo/vendor/z3
 */
import { copy, ensureDir } from "https://deno.land/std@0.210.0/fs/mod.ts";
import { fromFileUrl, join, resolve } from "https://deno.land/std@0.210.0/path/mod.ts";
import { Z3_RELEASE_PIN } from "../verification/z3/release_pin.ts";

const defaultRoot = join(fromFileUrl(new URL(".", import.meta.url)), "..");

export function z3CacheDir(repoRoot: string): string {
  return join(repoRoot, ".cache", "z3-wasm-singlethread", Z3_RELEASE_PIN.tag);
}

export function z3PkgDir(repoRoot: string): string {
  return join(z3CacheDir(repoRoot), "pkg");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes).buffer as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fileSha256(path: string): Promise<string> {
  return await sha256Hex(await Deno.readFile(path));
}

async function cacheReady(repoRoot: string): Promise<boolean> {
  const cacheDir = z3CacheDir(repoRoot);
  const pkgDir = z3PkgDir(repoRoot);
  const stampPath = join(cacheDir, ".stamp");
  try {
    const stamp = (await Deno.readTextFile(stampPath)).trim();
    if (stamp !== Z3_RELEASE_PIN.wasmSha256) return false;
    for (const file of Z3_RELEASE_PIN.browserFiles) {
      await Deno.stat(join(pkgDir, file));
    }
    const wasmGot = await fileSha256(join(pkgDir, "z3-built.wasm"));
    return wasmGot === Z3_RELEASE_PIN.wasmSha256;
  } catch {
    return false;
  }
}

/**
 * Ensure the pinned Z3 WASM package is downloaded, extracted, and SHA-256
 * verified under `<repoRoot>/.cache/z3-wasm-singlethread/<tag>/pkg/`.
 * Returns the absolute path to `pkg/`.
 */
export async function ensureZ3WasmCache(
  repoRoot: string = defaultRoot,
): Promise<string> {
  const pkgDir = z3PkgDir(repoRoot);
  if (await cacheReady(repoRoot)) {
    return pkgDir;
  }

  const cacheDir = z3CacheDir(repoRoot);
  const tgzPath = join(cacheDir, Z3_RELEASE_PIN.tarball);
  await ensureDir(pkgDir);

  let tarBytes: Uint8Array | undefined;
  try {
    const existing = await Deno.readFile(tgzPath);
    if ((await sha256Hex(existing)) === Z3_RELEASE_PIN.tarballSha256) {
      tarBytes = existing;
    }
  } catch {
    // Download below
  }

  if (!tarBytes) {
    const url = `${Z3_RELEASE_PIN.downloadBaseUrl}/${Z3_RELEASE_PIN.tarball}`;
    console.log(`Downloading ${url} ...`);
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
    }
    tarBytes = new Uint8Array(await res.arrayBuffer());
    const tarSha = await sha256Hex(tarBytes);
    if (tarSha !== Z3_RELEASE_PIN.tarballSha256) {
      throw new Error(
        `Z3 tarball SHA-256 mismatch: got ${tarSha}, expected ${Z3_RELEASE_PIN.tarballSha256}`,
      );
    }
    await Deno.writeFile(tgzPath, tarBytes);
  }

  const untar = await new Deno.Command("tar", {
    args: ["xzf", tgzPath, "-C", pkgDir],
  }).output();
  if (!untar.success) {
    throw new Error(
      `Failed to extract ${tgzPath}: ${new TextDecoder().decode(untar.stderr)}`,
    );
  }

  const sumsText = await Deno.readTextFile(join(pkgDir, "SHA256SUMS"));
  for (const rawLine of sumsText.trim().split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [expected, name] = line.split(/\s+/);
    if (!expected || !name || name === Z3_RELEASE_PIN.tarball) continue;
    const actual = await fileSha256(join(pkgDir, name));
    if (actual !== expected) {
      throw new Error(
        `Z3 asset ${name} SHA-256 mismatch vs SHA256SUMS: got ${actual}, expected ${expected}`,
      );
    }
  }

  const wasmSha = await fileSha256(join(pkgDir, "z3-built.wasm"));
  if (wasmSha !== Z3_RELEASE_PIN.wasmSha256) {
    throw new Error(
      `z3-built.wasm SHA-256 mismatch: got ${wasmSha}, expected ${Z3_RELEASE_PIN.wasmSha256}`,
    );
  }

  await Deno.writeTextFile(
    join(cacheDir, ".stamp"),
    `${Z3_RELEASE_PIN.wasmSha256}\n`,
  );
  console.log(
    `Verified ${Z3_RELEASE_PIN.repo}@${Z3_RELEASE_PIN.tag} (Z3 ${Z3_RELEASE_PIN.z3Version}) at ${pkgDir}`,
  );
  return pkgDir;
}

/**
 * Copy browser-required Z3 WASM files into `destDir` (e.g. `docs/demo/vendor/z3`).
 */
export async function stageZ3BrowserAssets(
  repoRoot: string,
  destDir: string,
): Promise<void> {
  const pkgDir = await ensureZ3WasmCache(repoRoot);
  await ensureDir(destDir);
  for (const file of Z3_RELEASE_PIN.browserFiles) {
    await copy(join(pkgDir, file), join(destDir, file), { overwrite: true });
  }
}

if (import.meta.main) {
  const args = Deno.args;
  const stageIdx = args.indexOf("--stage");
  if (stageIdx >= 0) {
    const target = args[stageIdx + 1];
    if (!target) {
      console.error("Missing directory after --stage");
      Deno.exit(1);
    }
    const dest = resolve(defaultRoot, target);
    await stageZ3BrowserAssets(defaultRoot, dest);
    console.log(`Staged Z3 browser assets to ${dest}`);
  } else {
    const pkgDir = await ensureZ3WasmCache(defaultRoot);
    console.log(`Z3 WASM ready at ${pkgDir}`);
  }
}
