import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { convertAdl14ToAdl2 } from "../../../parser/adl14_to_adl2_converter.ts";
import { parseAdl } from "../../../parser/parse_adl.ts";

interface Description {
  details?: Record<string, { use?: string }>;
}
interface Ontology {
  term_definitions: Record<
    string,
    Record<string, { text?: string; description?: string }>
  >;
}

const fixture = await Deno.readTextFile(
  new URL("../../adl14/multiline_394/multiline.adl", import.meta.url),
);

const description = [
  "Use cases:",
  "- first bullet",
  "- second bullet",
  "-- not a comment",
  "<less and greater>",
  "ontology",
  "definition",
  "  matches {*} [at0001]",
  '\tShe said "quoted" and wrote a backslash \\ at the end.',
  "$& ADL14MULTILINE0",
  "",
].join("\n");

const term = [
  "Term description:",
  "  - indented bullet",
  "  -- literal dashes and < > ",
  '  escaped "quote"',
  "\t\t\t\t\t",
].join("\n");

for (const coding of ["at-coded", "id-coded"] as const) {
  Deno.test("#394 ADL 1.4 preserves multiline strings (" + coding + ")", () => {
    for (const source of [fixture, fixture.replace(/\n/g, "\r\n")]) {
      const result = parseAdl(source, { adl2CodingSystem: coding });
      const a = result.archetype!;
      assert(a.definition);
      assertEquals(
        (a.description as unknown as Description).details?.en.use,
        description,
      );
      const terms = (a.ontology as unknown as Ontology).term_definitions.en;
      assertEquals(
        (terms.at0000 ?? terms.id1).description,
        term,
      );
      assertStringIncludes(JSON.stringify(a.definition), ">-P1Y");
    }
  });
}

Deno.test("#394 multiline strings survive merging constraint definitions", () => {
  const extra = [
    "\tconstraint_definitions = <",
    '\t\t["en"] = <',
    '\t\t\t["at0000"] = <',
    '\t\t\t\tcomment = <"  Constraint <value>',
    "-- text",
    'text = <\\"not a field\\">  ">',
    "\t\t\t>",
    "\t\t>",
    "\t>",
    "",
  ].join("\n");
  const source = fixture + extra;
  const converted = convertAdl14ToAdl2(source).adl2Text;
  assertStringIncludes(
    converted,
    'comment = <"  Constraint <value>\n-- text\ntext = <\\"not a field\\">  ">',
  );
  assertStringIncludes(
    converted,
    'description = <"Term description:\n  - indented bullet\n  -- literal dashes and < > \n  escaped \\"quote\\"\n\t\t\t\t\t">',
  );
});

Deno.test("#394 parses negative duration constraints in ADL 1.4 and ADL 2", () => {
  for (
    const interval of [
      ">-P1Y",
      ">=-P1Y",
      "<-PT1H",
      "<=-PT1H",
      "-P1Y",
      "-P2Y..-P1Y",
      "-PT1.5H..<PT0S",
    ]
  ) {
    const source = fixture.replace(">-P1Y", interval);
    const adl2 = convertAdl14ToAdl2(source).adl2Text;
    for (const text of [source, adl2]) {
      const result = parseAdl(text);
      assertStringIncludes(
        JSON.stringify(result.archetype!.definition),
        interval,
      );
      assertStringIncludes(
        JSON.stringify(result.archetype!.definition),
        "Duration",
      );
    }
  }
});

Deno.test("#394 rejects invalid negative duration literals", () => {
  assertThrows(
    () => parseAdl(fixture.replace(">-P1Y", ">-P")),
    Error,
    "Unexpected character '-'",
  );
});
