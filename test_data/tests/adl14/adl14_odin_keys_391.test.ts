/**
 * Regression for https://github.com/ErikSundvall/ehrtslib/issues/391
 *
 * ODIN Hash entries are written ["key"] = <...>; object attributes stay bare.
 * The choice depends on the position, not on the key name.
 */

import { assert, assertEquals } from "@std/assert";
import { parseAdl } from "../../../parser/mod.ts";
import { ADL14Serializer } from "../../../generation/adl14_serializer.ts";
import { ADL2Serializer } from "../../../generation/adl2_serializer.ts";

const ROM = "test_data/adl14/openEHR-EHR-CLUSTER.range_of_motion.v1.adl";

/** Lines of the block that starts at the first line matching `header`. */
function block(text: string, header: RegExp): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => header.test(l));
  assert(start >= 0, `missing block ${header}`);
  const indent = lines[start].search(/\S/);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === ">" && line.search(/\S/) <= indent) break;
    out.push(line);
  }
  return out;
}

/** Direct entries of a block: "key" or ["key"], ignoring nested blocks and string continuations. */
function entryKeys(lines: string[], depthIndent: number): string[] {
  const keys: string[] = [];
  let depth = 0;
  let inString = false;
  for (const line of lines) {
    if (!inString) {
      const m = /^(\s*)(\["[^"]*"\]|[A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (m && depth === 0 && m[1].length === depthIndent) keys.push(m[2]);
    }
    // Track multi-line strings by counting unescaped quotes.
    const quotes = (line.match(/(?<!\\)"/g) ?? []).length;
    if (quotes % 2 === 1) inString = !inString;
    if (inString) continue;
    for (const ch of line.replace(/"(?:[^"\\]|\\.)*"/g, "")) {
      if (ch === "<") depth++;
      else if (ch === ">") depth--;
    }
  }
  return keys;
}

function serialize14(text: string): string {
  const parsed = parseAdl(text);
  assert(parsed.archetype, "fixture did not parse");
  return new ADL14Serializer().serialize(parsed.archetype!);
}

Deno.test("issue #391: ADL 1.4 other_details entries are written as keyed Hash entries", async () => {
  const out = serialize14(await Deno.readTextFile(ROM));
  const od = block(
    out.slice(out.search(/^description$/m)),
    /^\s*other_details\s*=\s*<\s*$/,
  );
  const indent = od.find((l) => l.trim())!.search(/\S/);
  const keys = entryKeys(od, indent);
  for (
    const k of ["licence", "custodian_organisation", "custodian_namespace"]
  ) {
    assert(
      keys.includes(`["${k}"]`),
      `expected ["${k}"], got ${keys.join(", ")}`,
    );
  }
  for (const k of keys) {
    assert(
      k.startsWith('["'),
      `bare Hash key in description other_details: ${k}`,
    );
  }
});

Deno.test("issue #391: translation other_details keys are keyed, accreditation stays an attribute", async () => {
  const out = serialize14(await Deno.readTextFile(ROM));
  const lang = out.slice(
    out.search(/^language$/m),
    out.search(/^description$/m),
  );
  assert(
    /\n\s*accreditation = </.test(lang),
    "accreditation must be a bare attribute",
  );
  assert(
    !lang.includes('["accreditation"]'),
    "accreditation must not be a keyed entry",
  );
  const od = block(lang, /^\s*other_details\s*=\s*<\s*$/);
  const indent = od.find((l) => l.trim())!.search(/\S/);
  assertEquals(entryKeys(od, indent), ['["other_contributors"]']);
});

Deno.test("issue #391: ADL 1.4 output re-parses and keeps other_details content", async () => {
  const src = await Deno.readTextFile(ROM);
  const before = parseAdl(src).archetype!;
  const out = serialize14(src);
  const again = parseAdl(out);
  assertEquals(again.errors ?? [], []);
  assert(again.archetype, "serialized ADL 1.4 did not parse");
  const od = (a: typeof before) =>
    (a.description as { other_details?: Record<string, unknown> } | undefined)
      ?.other_details ?? {};
  assertEquals(od(again.archetype!), od(before));
  const tr = (a: typeof before) =>
    (a as {
      translations?: Record<
        string,
        { other_details?: unknown; accreditation?: unknown }
      >;
    })
      .translations?.de;
  assertEquals(tr(again.archetype!)?.other_details, tr(before)?.other_details);
  assertEquals(tr(again.archetype!)?.accreditation, tr(before)?.accreditation);
});

Deno.test("issue #391: ADL2 output uses the same ODIN key rules", async () => {
  const src = await Deno.readTextFile(
    "test_data/adl2/ckm_roundtrip_127/openEHR-EHR-CLUSTER.organisation.v1.adl",
  );
  const parsed = parseAdl(src);
  assert(parsed.archetype, "fixture did not parse");
  const out = new ADL2Serializer().serialize(parsed.archetype!);
  const od = block(out, /^\s*other_details\s*=\s*<\s*$/);
  const indent = od.find((l) => l.trim())!.search(/\S/);
  const keys = entryKeys(od, indent);
  assert(keys.length > 0, "no other_details entries");
  for (const k of keys) {
    assert(k.startsWith('["'), `bare Hash key in ADL2 other_details: ${k}`);
  }
  assert(
    !out.includes('["accreditation"]'),
    "accreditation must not be a keyed entry",
  );
});
