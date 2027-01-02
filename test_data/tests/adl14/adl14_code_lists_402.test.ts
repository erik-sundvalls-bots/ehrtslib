/** Regression for https://github.com/ErikSundvall/ehrtslib/issues/402 */
import { assert, assertEquals } from "@std/assert";
import { parseAdl } from "../../../parser/mod.ts";
import { ADL14Serializer } from "../../../generation/adl14_serializer.ts";
import { ADL2Serializer } from "../../../generation/adl2_serializer.ts";
import * as am from "../../../am/openehr_am.ts";
import * as base from "../../../base/openehr_base.ts";

const TEMPLATE = `archetype (adl_version=1.4)
    openEHR-EHR-CLUSTER.code_lists.v1

concept
    [at0000]

language
    original_language = <[ISO_639-1::en]>

definition
    CLUSTER[at0000] matches {
        items cardinality matches {0..*} matches {
            ELEMENT[at0001] matches {
                value matches {
                    DV_CODED_TEXT matches {
                        defining_code matches {CONSTRAINT}
                    }
                }
            }
        }
    }

ontology
    term_definitions = <
        ["en"] = <
            items = <
                ["at0000"] = <
                    text = <"Test">
                    description = <"Test">
                >
                ["at0001"] = <
                    text = <"Item">
                    description = <"Item">
                >
                ["at0002"] = <
                    text = <"A">
                    description = <"A">
                >
                ["at0003"] = <
                    text = <"B">
                    description = <"B">
                >
                ["at0004"] = <
                    text = <"Text">
                    description = <"Text">
                >
            >
        >
    >
`;

function fixture(c: string): string {
  return TEMPLATE.replace("CONSTRAINT", c);
}

type Term = am.C_TERMINOLOGY_CODE & {
  code_list?: string[];
  terminology_id?: string;
};

function findTerm(root: unknown, seen = new Set<unknown>()): Term | undefined {
  if (!root || typeof root !== "object" || seen.has(root)) return undefined;
  seen.add(root);
  if (root instanceof am.C_TERMINOLOGY_CODE) return root as Term;
  for (const value of Object.values(root)) {
    const found = findTerm(value, seen);
    if (found) return found;
  }
  return undefined;
}

function parse(text: string): am.ARCHETYPE {
  const r = parseAdl(text);
  assertEquals(r.errors ?? [], []);
  assert(r.archetype, "archetype did not parse");
  return r.archetype;
}

function definingCode(text: string): string {
  const prefix = "defining_code matches {";
  const start = text.indexOf(prefix);
  assert(start >= 0, text);
  return text.slice(start + prefix.length, text.indexOf("}", start)).trim();
}

function assumed(term: Term): string | undefined {
  const v = term.assumed_value as unknown;
  return typeof v === "string"
    ? v
    : (v as { code_string?: string } | undefined)?.code_string;
}

const cases: {
  name: string;
  input: string;
  output: string;
  codes: string[];
  terminology?: string;
  assumed?: string;
}[] = [
  {
    "name": "local codes",
    "input": "[local::at0002, at0003]",
    "output": "[local::at0002, at0003]",
    "codes": ["at0002", "at0003"],
    "terminology": "local",
  },
  {
    "name": "local codes with assumed value",
    "input": "[local::at0002, at0003; at0003]",
    "output": "[local::at0002, at0003; at0003]",
    "codes": ["at0002", "at0003"],
    "terminology": "local",
    "assumed": "at0003",
  },
  {
    "name": "single local code with assumed value",
    "input": "[local::at0002; at0002]",
    "output": "[local::at0002; at0002]",
    "codes": ["at0002"],
    "terminology": "local",
    "assumed": "at0002",
  },
  {
    "name": "specialised local codes",
    "input": "[local::at0002.1, at0003.1]",
    "output": "[local::at0002.1, at0003.1]",
    "codes": ["at0002.1", "at0003.1"],
    "terminology": "local",
  },
  {
    "name": "external terminology",
    "input": "[SNOMED-CT::123, 456]",
    "output": "[SNOMED-CT::123, 456]",
    "codes": ["123", "456"],
    "terminology": "SNOMED-CT",
  },
  {
    "name": "external terminology with assumed value",
    "input": "[LOINC::1234-5, 6789-0; 6789-0]",
    "output": "[LOINC::1234-5, 6789-0; 6789-0]",
    "codes": ["1234-5", "6789-0"],
    "terminology": "LOINC",
    "assumed": "6789-0",
  },
  {
    "name": "versioned external terminology",
    "input": "[ICD10AM(1998)::F23, F24; F23]",
    "output": "[ICD10AM(1998)::F23, F24; F23]",
    "codes": ["F23", "F24"],
    "assumed": "F23",
  },
  {
    "name": "value-set reference",
    "input": "[ac0001]",
    "output": "[ac0001]",
    "codes": ["ac0001"],
  },
  {
    "name": "value-set reference with assumed value",
    "input": "[ac0001; at0002]",
    "output": "[local::ac0001; at0002]",
    "codes": ["ac0001"],
    "terminology": "local",
    "assumed": "at0002",
  },
  {
    "name": "qualified value-set reference with assumed value",
    "input": "[local::ac0001; at0003]",
    "output": "[local::ac0001; at0003]",
    "codes": ["ac0001"],
    "terminology": "local",
    "assumed": "at0003",
  },
];

for (const c of cases) {
  Deno.test("issue #402: ADL 1.4 " + c.name, () => {
    const original = parse(fixture(c.input));
    const out = new ADL14Serializer().serialize(original);
    assertEquals(definingCode(out), c.output, out);
    assert(
      out.includes("ELEMENT[at0001]"),
      "node identifiers stay unqualified",
    );

    const reparsed = parse(out);
    const after = findTerm(reparsed.definition);
    assert(after);
    assertEquals(after.code_list ?? [after.constraint], c.codes);
    assertEquals(assumed(after), c.assumed);
    if (c.terminology) assertEquals(after.terminology_id, c.terminology);
    assertEquals(
      definingCode(new ADL14Serializer().serialize(reparsed)),
      c.output,
    );
  });
}

Deno.test("issue #402: writes assumed values from CODE_PHRASE objects", () => {
  const a = parse(fixture("[local::at0002, at0003]"));
  const t = findTerm(a.definition);
  assert(t);
  const v = new base.Terminology_code();
  v.terminology_id = "local";
  v.code_string = "at0002";
  t.assumed_value = v;
  assertEquals(
    definingCode(new ADL14Serializer().serialize(a)),
    "[local::at0002, at0003; at0002]",
  );
});

Deno.test("issue #402: renumbers ADL2 codes and assumed values", () => {
  const a = parse(fixture("[local::at0002, at0003; at0003]"));
  const t = findTerm(a.definition);
  assert(t);
  t.code_list = ["at5", "at6"];
  (t as unknown as { assumed_value: string }).assumed_value = "at6";
  const out = new ADL14Serializer().serialize(a);
  assertEquals(definingCode(out), "[local::at0004, at0005; at0005]", out);
});

Deno.test("issue #402: expands ADL2 value sets and keeps assumed values", () => {
  const a = parse(fixture("[local::ac0001; at0003]"));
  const ontology = a.ontology as unknown as Record<string, unknown>;
  ontology.value_sets = {
    ac0001: { id: "ac0001", members: ["at0002", "at0003"] },
  };
  const out = new ADL14Serializer().serialize(a);
  assertEquals(definingCode(out), "[local::at0002, at0003; at0003]", out);
});

Deno.test("issue #402: ADL2 output keeps its own code syntax", () => {
  const a = parse(fixture("[local::at0002, at0003]"));
  assertEquals(
    definingCode(new ADL2Serializer().serialize(a)),
    "[at0002], [at0003]",
  );
});
