import { assert, assertEquals } from "jsr:@std/assert";
import { dirname, join } from "jsr:@std/path";
import { relativeImportClosure } from "../../../scripts/library_package.ts";

const root = join(dirname(new URL(import.meta.url).pathname), "../../..");

Deno.test("mod.ts and mod_full.ts closures exclude verification/ and WASM", async () => {
  for (const entry of ["mod.ts", "mod_full.ts"]) {
    const closure = await relativeImportClosure(root, [entry]);
    const hits = [...closure].filter((rel) =>
      rel.startsWith("verification/") || rel.endsWith(".wasm")
    );
    assertEquals(
      hits,
      [],
      `${entry} must not pull in verification/ or .wasm modules`,
    );
  }
});

Deno.test("verification/smt/mod.ts closure has zero WASM or verification/z3 dependency", async () => {
  const closure = await relativeImportClosure(root, ["verification/smt/mod.ts"]);
  assert(closure.has("verification/smt/emitter.ts"));
  assert(closure.has("verification/smt/extract.ts"));
  assert(closure.has("verification/smt/subsumption.ts"));
  const hits = [...closure].filter((rel) =>
    rel.startsWith("verification/z3/") || rel.endsWith(".wasm")
  );
  assertEquals(hits, []);
});

Deno.test("deno.json exports ./verification-smt and ./verification-z3", async () => {
  const denoJson = JSON.parse(
    await Deno.readTextFile(join(root, "deno.json")),
  ) as { exports: Record<string, string> };
  assertEquals(
    denoJson.exports["./verification-smt"],
    "./verification/smt/mod.ts",
  );
  assertEquals(
    denoJson.exports["./verification-z3"],
    "./verification/z3/mod.ts",
  );
});
