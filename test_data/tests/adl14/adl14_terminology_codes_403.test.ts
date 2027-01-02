/**
 * Regression for https://github.com/ErikSundvall/ehrtslib/issues/403
 *
 * ADL 1.4 terminology constraints name their terminology: [local::at0003].
 * Node identifiers remain bare: ELEMENT[at0001].
 */

import { assert, assertEquals } from "@std/assert";
import { parseAdl } from "../../../parser/mod.ts";
import { ADL14Serializer } from "../../../generation/adl14_serializer.ts";
import { ADL2Serializer } from "../../../generation/adl2_serializer.ts";

function adl14(code: string): string {
  return [
    "archetype (adl_version=1.4)",
    "    openEHR-EHR-CLUSTER.example.v1",
    "concept",
    "    [at0000]",
    "language",
    "    original_language = <[ISO_639-1::en]>",
    "definition",
    "    CLUSTER[at0000] matches {",
    "        items cardinality matches {0..*; unordered} matches {",
    "            ELEMENT[at0001] matches {",
    "                value matches {",
    "                    DV_CODED_TEXT matches {",
    "                        defining_code matches {" + code + "}",
    "                    }",
    "                }",
    "            }",
    "            ELEMENT[at0002] matches {",
    "                value matches {",
    "                    1|[local::at0003],",
    "                    2|[local::at0004]",
    "                }",
    "            }",
    "            ELEMENT[at0005] matches {",
    "                value matches {",
    "                    DV_QUANTITY matches {",
    "                        property matches {[local::at0003]}",
    "                        magnitude matches {|>=0|}",
    "                    }",
    "                }",
    "            }",
    "        }",
    "    }",
    "ontology",
    "    term_definitions = <",
    '        ["en"] = <',
    "            items = <",
    ...["at0000", "at0001", "at0002", "at0003", "at0004", "at0005"].map(
      (c) =>
        '                ["' + c + '"] = <text = <"' + c +
        '"> description = <"' + c + '"> >',
    ),
    "            >",
    "        >",
    "    >",
    "",
  ].join("\n");
}

function adl2(code: string, valueSets = ""): string {
  return [
    "archetype (adl_version=2.0.6; rm_release=1.1.0)",
    "    openEHR-EHR-CLUSTER.example.v1.0.0",
    "language",
    "    original_language = <[ISO_639-1::en]>",
    "definition",
    "    CLUSTER[id1] matches {",
    "        items matches {",
    "            ELEMENT[id2] matches {",
    "                value matches {",
    "                    DV_CODED_TEXT matches {",
    "                        defining_code matches {" + code + "}",
    "                    }",
    "                }",
    "            }",
    "        }",
    "    }",
    "terminology",
    "    term_definitions = <",
    '        ["en"] = <',
    ...["id1", "id2", "at5", "at6", "ac1"].map(
      (c) =>
        '            ["' + c + '"] = <text = <"' + c +
        '"> description = <"' + c + '"> >',
    ),
    "        >",
    "    >",
    valueSets,
    "",
  ].join("\n");
}

function parse(text: string) {
  const parsed = parseAdl(text);
  assertEquals(parsed.errors ?? [], [], text);
  assert(parsed.archetype, "did not parse:\n" + text);
  return parsed.archetype;
}

function definingCode(text: string): string | undefined {
  return /defining_code matches \{\s*(\[[^\]]+\](?:\s*,\s*\[[^\]]+\])*)/.exec(
    text,
  )?.[1];
}

for (
  const [name, input] of [
    ["local code", "[local::at0003]"],
    ["specialised local code", "[local::at0003.1]"],
    ["external code", "[SNOMED-CT::123456]"],
  ]
) {
  Deno.test("issue #403: ADL 1.4 round trip keeps " + name, () => {
    const out = new ADL14Serializer().serialize(parse(adl14(input)));
    assertEquals(definingCode(out), input, out);
    assert(out.includes("CLUSTER[at0000]"), out);
    assert(out.includes("ELEMENT[at0001]"), out);
    assert(out.includes("concept\n    [at0000]"), out);
    const again = new ADL14Serializer().serialize(parse(out));
    assertEquals(definingCode(again), input, again);
  });
}

Deno.test(
  "issue #403: tuple and quantity codes use local::; ADL2 keeps bare codes",
  () => {
    const archetype = parse(adl14("[local::at0003]"));
    const out = new ADL14Serializer().serialize(archetype);
    assert(out.includes("[value, symbol]"), out);
    assert(/\[\{\|1(\.0)?\|\},\s*\{\[local::at0003\]\}\]/.test(out), out);
    assert(/\[\{\|2(\.0)?\|\},\s*\{\[local::at0004\]\}\]/.test(out), out);
    assert(out.includes("property matches {[local::at0003]}"), out);

    const out2 = new ADL2Serializer().serialize(archetype);
    assertEquals(definingCode(out2), "[at0003]", out2);
    assert(out2.includes("{[at0004]}"), out2);
    assert(out2.includes("property matches {[at0003]}"), out2);
  },
);

Deno.test("issue #403: ADL2 value codes are converted and qualified", () => {
  for (
    const [code, expected] of [
      ["[at5]", "[local::at0004]"],
      ["[local::at5]", "[local::at0004]"],
      ["[id2]", "[local::at0001]"],
      ["[SNOMED-CT::123456]", "[SNOMED-CT::123456]"],
      ["[ac1]", "[ac1]"],
    ]
  ) {
    const out = new ADL14Serializer().serialize(parse(adl2(code)));
    assertEquals(definingCode(out), expected, out);
    parse(out);
  }
});

Deno.test("issue #403: ADL2 value sets are still expanded", () => {
  const sets = [
    "    value_sets = <",
    '        ["ac1"] = <',
    '            id = <"ac1">',
    '            members = <"at5", "at6">',
    "        >",
    "    >",
  ].join("\n");
  const out = new ADL14Serializer().serialize(parse(adl2("[ac1]", sets)));
  assertEquals(definingCode(out), "[local::at0004, at0005]", out);
});
