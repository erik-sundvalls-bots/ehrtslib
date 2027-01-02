import { assert, assertEquals, assertThrows } from "@std/assert";
import { convertAdl14ToAdl2, parseAdl } from "../../../parser/mod.ts";
import { ADL2Tokenizer } from "../../../parser/adl2_tokenizer.ts";
import { ADL2Parser } from "../../../parser/adl2_parser.ts";

const fixture = (await Deno.readTextFile(
  new URL(
    "../../adl14/openEHR-EHR-CLUSTER.concept_comment.v1.adl",
    import.meta.url,
  ),
)).replace(/\r\n/g, "\n");

const ID = "openEHR-EHR-CLUSTER.concept_comment.v1.0.0";

for (
  const comment of [
    "IGA eczema (TREAT)",
    "Examination of a zygote",
    "Zulu",
    "Plain example",
  ]
) {
  Deno.test(`#393: ADL 1.4 concept comment "${comment}" is removed`, () => {
    const source = fixture.replace("IGA eczema (TREAT)", comment);
    for (
      const input of [
        source,
        "\uFEFF" + source.split("\n").join("\r\n"),
      ]
    ) {
      const converted = convertAdl14ToAdl2(input).adl2Text;
      assert(!converted.includes(comment));
      const result = parseAdl(input);
      assertEquals(result.errors, []);
      assertEquals(result.archetype?.archetype_id?.value, ID);
      assertEquals(result.archetype?.definition?.rm_type_name, "CLUSTER");
      assertEquals(result.archetype?.definition?.attributes?.length, 1);
      assert(result.archetype?.original_language);
    }
  });
}

Deno.test("#393: final concept and revision sections are removed at end of input", () => {
  const header =
    "archetype (adl_version=1.4)\n\topenEHR-EHR-CLUSTER.example.v1\n";
  for (const end of ["", "\n"]) {
    const converted = convertAdl14ToAdl2(
      header + "concept\n\t[at0000]\t-- Zebra" + end,
    ).adl2Text;
    assert(!/concept|Zebra/.test(converted));

    const withRevision = convertAdl14ToAdl2(
      fixture + "revision\n\trevision_history = <> -- Zebra" + end,
    ).adl2Text;
    assert(!/revision|Zebra/.test(withRevision));
  }
});

Deno.test("#393: unexpected content that loses the definition is an error", () => {
  const converted = convertAdl14ToAdl2(fixture).adl2Text;
  for (
    const stray of [
      "zema (TREAT)",
      "(unexpected)",
    ]
  ) {
    const broken = converted.replace("\nlanguage\n", `\n${stray}\nlanguage\n`);
    assertThrows(() => parseAdl(broken), Error, "Missing definition");
    const direct = new ADL2Parser(new ADL2Tokenizer(broken).tokenize()).parse();
    assert(direct.errors.some((e) => e.includes("Missing definition")));
  }
});

Deno.test("#393: id-coded ADL 1.4 conversion preserves the id and definition", () => {
  const result = parseAdl(fixture, { adl2CodingSystem: "id-coded" });
  assertEquals(result.errors, []);
  assertEquals(result.archetype?.archetype_id?.value, ID);
  assertEquals(result.archetype?.definition?.rm_type_name, "CLUSTER");
});

Deno.test("#393: partial header-only input is still accepted", () => {
  const result = parseAdl(
    "archetype (adl_version=2.4.0)\n\topenEHR-EHR-CLUSTER.example.v1.0.0\n",
  );
  assertEquals(result.errors, []);
  assertEquals(result.archetype?.definition, undefined);
});
