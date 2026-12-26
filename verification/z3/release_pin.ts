/**
 * Single source of truth for the pinned single-threaded Z3 WASM release.
 *
 * Uses `regionstockholm/z3-wasm-singlethread` v0.1.0 (Z3 5.3.2) built without
 * SharedArrayBuffer / COOP-COEP so the exact same binary runs in Deno, Node,
 * CI, and plain browser Web Workers on GitHub Pages.
 */

export const Z3_RELEASE_PIN = {
  repo: "regionstockholm/z3-wasm-singlethread",
  tag: "v0.1.0",
  commit: "f7913333a1456b7bbfebf5711e822fcb88284e7a",
  z3Version: "5.3.2",
  tarball: "z3-wasm-singlethread-v0.1.0.tar.gz",
  tarballSha256:
    "76afbdd80edcfc37e87e3fe751cf6e98f6db0e7ed1c85e410075c461345fe5fb",
  wasmSha256:
    "228258f7523f47b9d50486736a98f3902b7851478056f646a1602b6341453f84",
  downloadBaseUrl:
    "https://github.com/regionstockholm/z3-wasm-singlethread/releases/download/v0.1.0",
  browserFiles: [
    "browser.mjs",
    "index.mjs",
    "worker.mjs",
    "z3-built.mjs",
    "z3-built.wasm",
    "LICENSE",
    "Z3-LICENSE.txt",
  ] as const,
} as const;
