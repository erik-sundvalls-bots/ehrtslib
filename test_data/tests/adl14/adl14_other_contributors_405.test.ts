/** #405: description.other_contributors survives ADL round trips. */

import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { ADL14Serializer } from "../../../generation/adl14_serializer.ts";
import { ADL2Serializer } from "../../../generation/adl2_serializer.ts";
import { parseAdl } from "../../../parser/mod.ts";

function odin(values: string[]): string {
  return "<" + values.map((v) => JSON.stringify(v)).join(", ") + ">";
}

const nested = "Nested metadata, not the description list";

function fixture(
  contributors: string | undefined,
  adl2 = false,
): string {
  return [
    adl2 ? "archetype (adl_version=2.0.6)" : "archetype (adl_version=1.4)",
    adl2
      ? "openEHR-EHR-ELEMENT.contributors.v1.0.0"
      : "openEHR-EHR-ELEMENT.contributors.v1",
    ...(adl2 ? [] : ["concept", "[at0000]"]),
    "language",
    "original_language = <[ISO_639-1::en]>",
    "description",
    "original_author = <",
    '["name"] = <"Author">',
    ">",
    ...(contributors === undefined
      ? []
      : ["other_contributors = " + contributors]),
    'lifecycle_state = <"published">',
    "other_details = <",
    '["other_contributors"] = <' + JSON.stringify(nested) + ">",
    ">",
    "definition",
    ...(adl2
      ? ["ELEMENT[at0000] matches {", "value matches { DV_TEXT }", "}"]
      : ["ELEMENT[at0000] matches {*}"]),
    adl2 ? "terminology" : "ontology",
    "term_definitions = <",
    '["en"] = <',
    ...(adl2
      ? ['["at0000"] = <text = <"Value">, description = <"A value">>']
      : ["items = <", '["at0000"] = <text = <"Value">>', ">"]),
    ">",
    ">",
  ].join("\n");
}

function parse(source: string) {
  const result = parseAdl(source);
  assertEquals(result.errors, []);
  assert(result.archetype, "archetype did not parse");
  return result;
}

function assertRoundTrips(source: string, expected: string[] | undefined) {
  const parsed = parse(source);
  assertEquals(parsed.archetype!.description?.other_contributors, expected);
  for (const serializer of [new ADL14Serializer(), new ADL2Serializer()]) {
    const out = serializer.serialize(parsed.archetype!);
    const desc = out.slice(
      out.search(/^description$/m),
      out.search(/^definition$/m),
    );
    if (expected === undefined) {
      assert(!/^ {4}other_contributors\s*=/m.test(desc), desc);
    } else {
      assertStringIncludes(
        desc,
        "    other_contributors = " + odin(expected) + "\n",
      );
    }
    const again = parse(out).archetype!;
    assertEquals(again.description?.other_contributors, expected);
    const details =
      (again.description as { other_details?: Record<string, unknown> })
        .other_details;
    assertEquals(details?.other_contributors, nested);
  }
}

const cases: [string, string[]][] = [
  ["multiple contributors", [
    "Alice Example <alice@example.org>",
    "Bob, Example Organisation",
    "Åsa Öberg, 中国",
  ]],
  ["a single contributor", ["Alice Example <alice@example.org>"]],
  ["an empty list", []],
  ["escaped characters", [
    'Alice "A." Example',
    "Bob " + String.fromCharCode(92) + " Example",
  ]],
];

for (const adl2 of [false, true]) {
  for (const [name, values] of cases) {
    Deno.test(
      "#405: " + (adl2 ? "ADL 2" : "ADL 1.4") + " preserves " + name,
      () => {
        const source = fixture(odin(values), adl2);
        const parsed = parse(source);
        assertEquals(parsed.convertedFrom14, !adl2);
        assertStringIncludes(parsed.adl2Source, "other_contributors");
        assertRoundTrips(source, values);
      },
    );
  }
}

Deno.test("#405: multi-line contributor lists preserve order", () => {
  assertRoundTrips(
    fixture(["<", '"Bob",', '"Alice",', '"Carol"', ">"].join("\n")),
    ["Bob", "Alice", "Carol"],
  );
});

Deno.test("#405: absent description contributors remain absent", () => {
  assertRoundTrips(fixture(undefined), undefined);
  assertRoundTrips(fixture(undefined, true), undefined);
});

Deno.test("#405: non-string description contributors are rejected", () => {
  assertThrows(
    () => parseAdl(fixture('<42, "Alice">')),
    Error,
    "description.other_contributors must be a list of strings",
  );
});
