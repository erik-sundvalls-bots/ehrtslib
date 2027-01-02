import { assert, assertEquals, assertThrows } from "@std/assert";
import { convertAdl14ToAdl2 } from "../../../parser/adl14_to_adl2_converter.ts";
import { parseAdl } from "../../../parser/parse_adl.ts";

const source = Deno.readTextFileSync(
  new URL(
    "../../adl14/openEHR-DEMOGRAPHIC-CLUSTER.constraint_terms_392.v0.adl",
    import.meta.url,
  ),
);

function terms(text: string, adl2CodingSystem?: "id-coded" | "at-coded") {
  // deno-lint-ignore no-explicit-any
  const a: any = parseAdl(text, adl2CodingSystem ? { adl2CodingSystem } : {})
    .archetype;
  const defs = (a.ontology ?? a.terminology).term_definitions;
  const result: Record<string, Record<string, string[]>> = {};
  for (const [lang, table] of Object.entries(defs)) {
    const entries = table instanceof Map
      ? [...table.entries()]
      : Object.entries(table as Record<string, unknown>);
    result[lang] = {};
    for (const [code, value] of entries) {
      // deno-lint-ignore no-explicit-any
      const v: any = value;
      result[lang][code] = [v.text, v.description];
    }
  }
  return result;
}

Deno.test("#392 nested multilingual constraint definitions are preserved", () => {
  const { adl2Text } = convertAdl14ToAdl2(source);
  assert(!/constraint_definitions\s*=/.test(adl2Text), adl2Text);
  assertEquals(
    [...adl2Text.matchAll(/^ {4}\["([^"]+)"\] = <$/gm)].map((m) => m[1]),
    ["en", "sv"],
  );
  assertEquals(terms(source), {
    en: {
      at0000: ["Identifier", "Identifier for a person."],
      at0001: ["City", "City of issue."],
      ac0001: ["City codes", "Valid codes for cities."],
      ac0002: ["Country codes", "Valid codes for countries."],
    },
    sv: {
      at0000: ["Identifierare", "Identifierare för en person."],
      at0001: ["Stad", "Stad där identifieraren utfärdades."],
      ac0001: ["Stadskoder", "Giltiga koder för städer."],
      ac0002: ["Landskoder", "Giltiga koder för länder."],
    },
  });
});

Deno.test("#392 constraint definitions merge in id-coded ADL2", () => {
  const t = terms(source, "id-coded");
  assertEquals(Object.keys(t), ["en", "sv"]);
  assertEquals(Object.values(t.en), [
    ["Identifier", "Identifier for a person."],
    ["City", "City of issue."],
    ["City codes", "Valid codes for cities."],
    ["Country codes", "Valid codes for countries."],
  ]);
});

Deno.test("#392 removing constraint definitions keeps following terminology", () => {
  const binding = '	term_bindings = <\n\t\t["SNOMED-CT"] = <\n\t\t>\n\t>\n';
  const withBinding = source.trimEnd() + "\n" + binding;
  const { adl2Text } = convertAdl14ToAdl2(withBinding);
  assert(!/constraint_definitions\s*=/.test(adl2Text), adl2Text);
  assert(adl2Text.includes("term_bindings = <"), adl2Text);
  assertEquals(adl2Text.split('"City codes"').length - 1, 1, adl2Text);
  assertEquals(terms(withBinding).en.ac0001, [
    "City codes",
    "Valid codes for cities.",
  ]);
});

Deno.test("#392 duplicate terminology keys report the code and language", () => {
  const duplicate = source.replace('["at0001"] = <', '["at0000"] = <');
  assertThrows(
    () => parseAdl(duplicate),
    Error,
    "Duplicate key 'at0000' in term_definitions for language 'en'.",
  );
  const duplicateConstraint = source.replace(
    '["ac0002"] = <',
    '["ac0001"] = <',
  );
  assertThrows(
    () => parseAdl(duplicateConstraint),
    Error,
    "Duplicate key 'ac0001' in constraint_definitions for language 'en'.",
  );
});
