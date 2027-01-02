import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parseAdl } from "../../../parser/mod.ts";
import { ADL14Serializer } from "../../../generation/adl14_serializer.ts";
import { ADL2Serializer } from "../../../generation/adl2_serializer.ts";

function fixture(constraint: string, adl2 = false): string {
  const root = adl2 ? "id1" : "at0000";
  const child = adl2 ? "id2" : "at0001";
  const terms = [["Root", root], ["Value", child]].map(([text, code]) =>
    '["' + code + '"] = <text = <"' + text + '"> description = <"' + text +
    '">>'
  ).join("\n");
  return [
    "archetype (adl_version=" + (adl2 ? "2.0.6" : "1.4") + ")",
    "    openEHR-EHR-CLUSTER.example." + (adl2 ? "v1.0.0" : "v1"),
    "",
    ...(adl2 ? [] : ["concept", "    [at0000]", ""]),
    "language",
    "    original_language = <[ISO_639-1::en]>",
    "",
    "description",
    '    lifecycle_state = <"unmanaged">',
    "",
    "definition",
    "    CLUSTER[" + root + "] matches {",
    "        items cardinality matches {0..*; unordered} matches {",
    "            ELEMENT[" + child + "] matches {",
    "                value matches {",
    constraint,
    "                }",
    "            }",
    "        }",
    "    }",
    "",
    ...(adl2
      ? [
        "terminology",
        "    term_definitions = <",
        '        ["en"] = <',
        terms,
        "        >",
        "    >",
      ]
      : [
        "ontology",
        "    term_definitions = <",
        '        ["en"] = <',
        "            items = <",
        terms,
        "            >",
        "        >",
        "    >",
      ]),
    "",
  ].join("\n");
}

function domain(items: Record<string, string>[], extra = ""): string {
  const list = items.map((fields, i) =>
    [
      '["' + (i + 1) + '"] = <',
      ...Object.entries(fields).map(([key, value]) =>
        key + " = <" + value + ">"
      ),
      ">",
    ].join("\n")
  ).join("\n");
  return fixture(
    [
      "C_DV_QUANTITY <",
      "property = <[openehr::124]>",
      "list = <",
      list,
      ">",
      extra,
      ">",
    ].join("\n"),
  );
}

for (
  const [input, expected] of [
    ["125.0", "125.0"],
    ["-5.0", "-5.0"],
    ["0.0", "0.0"],
    ["125.5", "125.5"],
  ]
) {
  Deno.test("ADL tuples preserve assumed real value " + input, () => {
    const constraint =
      "DV_QUANTITY matches {\n[units, magnitude, precision] matches {\n" +
      '[{"kHz"}, {|0.125..16.0|}, {|3|}],\n' +
      '[{"Hz"; "Hz"}, {|-10.0..16000.0|; ' + input + "}, {|0|; 0}]\n}\n}";
    const parsed = parseAdl(fixture(constraint));
    assertEquals(parsed.errors ?? [], []);
    assert(parsed.archetype);
    for (
      const serializer of [new ADL14Serializer(), new ADL2Serializer()]
    ) {
      const out = serializer.serialize(parsed.archetype);
      assertStringIncludes(out, "{|-10.0..16000.0|; " + expected + "}", out);
      assertStringIncludes(out, "{|0|; 0}", out);
      const again = parseAdl(out);
      assertEquals(again.errors ?? [], [], out);
    }
  });
}

Deno.test("ADL 1.4 quantity domain preserves whole-number real assumed values", () => {
  const parsed = parseAdl(domain(
    [
      { units: '"kHz"', magnitude: "|0.125..16.0|", precision: "|3|" },
      { units: '"Hz"', magnitude: "|125.0..16000.0|", precision: "|0|" },
    ],
    'assumed_value = <\nunits = <"Hz">\nprecision = <0>\nmagnitude = <125.0>\n>',
  ));
  assertEquals(parsed.errors ?? [], []);
  assert(parsed.archetype);
  const out = new ADL14Serializer().serialize(parsed.archetype);
  assertStringIncludes(out, "; 125.0}", out);
});
