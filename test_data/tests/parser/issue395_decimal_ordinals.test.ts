/** #395: decimal values in ADL 1.4 ordinal shorthand. */

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import * as openehr_am from "../../../am/openehr_am.ts";
import { ADL14Serializer } from "../../../generation/adl14_serializer.ts";
import { ADL2Serializer } from "../../../generation/adl2_serializer.ts";
import { convertAdl14ToAdl2 } from "../../../parser/adl14_to_adl2_converter.ts";
import { parseAdl } from "../../../parser/mod.ts";

function fixture(...values: string[]): string {
  return [
    "archetype (adl_version=1.4)",
    "openEHR-EHR-ELEMENT.decimal_ordinal.v1",
    "concept",
    "[at0000]",
    "language",
    "original_language = <[ISO_639-1::en]>",
    "definition",
    "ELEMENT[at0000] matches {",
    "value matches {",
    ...values,
    "}",
    "}",
    "ontology",
    "term_definitions = <",
    '["en"] = <',
    "items = <",
    '["at0000"] = <text = <"Score">>',
    '["at0001"] = <text = <"Low">>',
    '["at0002"] = <text = <"Middle">>',
    '["at0003"] = <text = <"High">>',
    ">",
    ">",
    ">",
  ].join(String.fromCharCode(10));
}

type Constraint = openehr_am.C_DOMAIN_TYPE & {
  list?: Array<{ value?: number; symbol?: { code_string?: string } }>;
  attribute_tuples?: openehr_am.C_ATTRIBUTE_TUPLE[];
};

function constraints(node: unknown): Constraint[] {
  if (!node || typeof node !== "object") return [];
  if (
    node instanceof openehr_am.C_ORDINAL || node instanceof openehr_am.C_SCALE
  ) {
    return [node as Constraint];
  }
  const rec = node as { attributes?: unknown[]; children?: unknown[] };
  return [...(rec.attributes ?? []), ...(rec.children ?? [])].flatMap(
    constraints,
  );
}

function only(source: string): Constraint {
  const found = constraints(parseAdl(source).archetype?.definition);
  assertEquals(found.length, 1);
  return found[0];
}

function values(c: Constraint) {
  return c.list?.map((i) => i.value);
}

Deno.test("#395: whole-number decimals normalize to integer DV_ORDINAL values with a warning", () => {
  const source = fixture(
    "-2.0|[local::at0001], -0.0|[local::at0002], +3.00|[local::at0003]; 3.0",
  );
  const parsed = parseAdl(source);
  const [c] = constraints(parsed.archetype?.definition);
  assertInstanceOf(c, openehr_am.C_ORDINAL);
  assertEquals(c.rm_type_name, "DV_ORDINAL");
  assertEquals(values(c), [-2, 0, 3]);
  assertStringIncludes(parsed.adl2Source, "[{-2}, {[at0001]}]");
  assertStringIncludes(parsed.adl2Source, "[{0}, {[at0002]}]");
  assertStringIncludes(parsed.adl2Source, "[{3; 3}, {[at0003]}]");
  assertEquals((c.assumed_value as unknown as { value: number }).value, 3);
  assert(
    parsed.warnings.some((w) =>
      w.includes("Normalized whole-number decimal values to integers")
    ),
  );

  const adl2 = new ADL2Serializer().serialize(parsed.archetype!);
  assertEquals(values(only(adl2)), [-2, 0, 3]);
});

Deno.test("#395: fractional values map the whole list to DV_SCALE and preserve values", () => {
  const source = fixture(
    "-0.5|[local::at0001], -- negative",
    "0|[local::at0002],",
    "1.25|[local::at0003]",
  );
  const parsed = parseAdl(source);
  const [c] = constraints(parsed.archetype?.definition);
  assertInstanceOf(c, openehr_am.C_SCALE);
  assertEquals(c.rm_type_name, "DV_SCALE");
  assertEquals(values(c), [-0.5, 0, 1.25]);
  assertEquals(c.list?.map((i) => i.symbol?.code_string), [
    "at0001",
    "at0002",
    "at0003",
  ]);
  assertStringIncludes(parsed.adl2Source, "[{-0.5}, {[at0001]}]");
  assertStringIncludes(parsed.adl2Source, "[{0.0}, {[at0002]}]");
  assertStringIncludes(parsed.adl2Source, "[{1.25}, {[at0003]}]");
  assert(
    parsed.warnings.some((w) => w.includes("fractional values to DV_SCALE")),
  );

  const adl2 = new ADL2Serializer().serialize(parsed.archetype!);
  assertStringIncludes(adl2, "DV_SCALE matches {");
  assertEquals(values(only(adl2)), [-0.5, 0, 1.25]);

  const adl14 = new ADL14Serializer().serialize(parsed.archetype!);
  assertEquals(values(only(adl14)), [-0.5, 0, 1.25]);
});

Deno.test("#395: decimal scale assumed values are preserved", () => {
  const c = only(
    fixture("0.0|[local::at0001], 0.5|[local::at0002]; 0.5"),
  );
  assertInstanceOf(c, openehr_am.C_SCALE);
  assertEquals((c.assumed_value as unknown as { value: number }).value, 0.5);
  const tupleCell = c.attribute_tuples?.[0].tuples?.[1].members?.[0] as
    | openehr_am.C_PRIMITIVE_OBJECT
    | undefined;
  assertEquals(
    (tupleCell?.item as unknown as { assumed_value?: number }).assumed_value,
    0.5,
  );
});

Deno.test("#395: integer ordinals add no decimal warning and malformed decimals fail", () => {
  const parsed = parseAdl(fixture("0|[local::at0001], 1|[local::at0002]"));
  const [c] = constraints(parsed.archetype?.definition);
  assertInstanceOf(c, openehr_am.C_ORDINAL);
  assertEquals(values(c), [0, 1]);
  assertEquals(
    parsed.warnings.filter((w) =>
      w.includes("Normalized whole-number") || w.includes("fractional values")
    ),
    [],
  );

  for (
    const bad of [
      "0..5|[local::at0001]",
      "0.5.1|[local::at0001]",
      "0.|[local::at0001]",
      "1|[local::at0001], 2..5|[local::at0002]",
    ]
  ) {
    assertThrows(() => parseAdl(fixture(bad)), Error, undefined, bad);
  }

  const comments = fixture(
    "-- 0.5|[local::at0002]",
    "1|[local::at0001]",
  );
  assertEquals(values(only(comments)), [1]);
  assertEquals(
    convertAdl14ToAdl2(comments).warnings.some((w) =>
      w.includes("fractional values")
    ),
    false,
  );
});
