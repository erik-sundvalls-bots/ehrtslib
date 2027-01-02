import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import * as openehr_am from "../../../am/openehr_am.ts";
import { parseAdl } from "../../../parser/mod.ts";
import { ADL14Serializer } from "../../../generation/adl14_serializer.ts";
import { ADL2Serializer } from "../../../generation/adl2_serializer.ts";

type Interval = {
  lower?: number;
  upper?: number;
  lower_included?: boolean;
  upper_included?: boolean;
  lower_unbounded?: boolean;
  upper_unbounded?: boolean;
};
type Item = { units?: string; magnitude?: Interval; precision?: Interval };
type Quantity = Omit<openehr_am.C_QUANTITY, "list"> & {
  list?: Item[];
  assumed_value?: Record<string, unknown>;
};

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

function parse(text: string): openehr_am.ARCHETYPE {
  const result = parseAdl(text);
  assertEquals(result.errors ?? [], []);
  assert(result.archetype, "archetype did not parse");
  return result.archetype;
}

function quantity(a: openehr_am.ARCHETYPE): Quantity {
  let found: Quantity | undefined;
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object") return;
    if (x instanceof openehr_am.C_QUANTITY) found = x as unknown as Quantity;
    const node = x as { attributes?: unknown[]; children?: unknown[] };
    for (
      const child of [...(node.attributes ?? []), ...(node.children ?? [])]
    ) {
      walk(child);
    }
  };
  walk(a.definition);
  assert(found, "quantity not found");
  return found;
}

function interval(i?: Interval) {
  if (!i) return undefined;
  return {
    lower: i.lower_unbounded ? undefined : i.lower,
    upper: i.upper_unbounded ? undefined : i.upper,
    lowerIncluded: i.lower === undefined
      ? undefined
      : i.lower_included !== false,
    upperIncluded: i.upper === undefined
      ? undefined
      : i.upper_included !== false,
  };
}

function definition(text: string): string {
  return text.slice(
    text.indexOf("\ndefinition\n"),
    text.indexOf("\nontology\n"),
  );
}

function roundTrip(source: string) {
  const before = parse(source);
  const out = new ADL14Serializer().serialize(before);
  const after = parse(out);
  const a = quantity(before);
  const b = quantity(after);
  const view = (q: Quantity) =>
    (q.list ?? []).map((item) => ({
      units: item.units,
      magnitude: interval(item.magnitude),
      precision: interval(item.precision),
    }));
  assertEquals(view(b), view(a));
  assertEquals(b.property, a.property);
  assertEquals(
    definition(new ADL14Serializer().serialize(after)),
    definition(out),
  );
  return { out, before, after };
}

const MIXED: Record<string, string>[] = [
  { units: '"mg"', magnitude: "|>=0.0|" },
  { units: '"g"' },
];

Deno.test("#404: ADL 1.4 writes unconstrained quantity magnitudes as omitted C_DV_QUANTITY fields", () => {
  const quoted = JSON.stringify('a;b,c{d}"\\e');
  const { out, before } = roundTrip(domain([
    { units: '"mg"', magnitude: "|>0.0..<100.0|" },
    { units: quoted },
    { units: '""' },
  ]));
  assertStringIncludes(out, "C_DV_QUANTITY <");
  assertStringIncludes(out, "property = <[openehr::124]>");
  assertStringIncludes(out, "magnitude = <|>0.0..<100.0|>");
  assertStringIncludes(out, "units = <" + quoted + ">");
  assert(!out.includes("{*}"), out);
  assertEquals(quantity(before).list?.[1].magnitude, undefined);
});

Deno.test("#404: ADL 1.4 preserves mixed constrained and unconstrained precision", () => {
  const { out } = roundTrip(domain([
    { units: '"cm"', magnitude: "|0.0..500.0|", precision: "|1|" },
    { units: '"[in_i]"', magnitude: "|0.0..<200.0|" },
    { units: '"mm"', precision: "|0|" },
  ]));
  assertStringIncludes(out, "C_DV_QUANTITY <");
  assertStringIncludes(out, "precision = <|1|>");
  assertStringIncludes(out, "precision = <|0|>");
  assert(!out.includes("{*}"), out);
});

Deno.test("#404: ADL 1.4 quantity conversion preserves assumed values", () => {
  for (
    const assumed of [
      { units: "kg", magnitude: 70.5 },
      { units: "g", magnitude: 20.0 },
    ]
  ) {
    const { out, after } = roundTrip(domain(
      MIXED,
      [
        "assumed_value = <",
        "magnitude = <" + assumed.magnitude.toFixed(1) + ">",
        "units = <" + JSON.stringify(assumed.units) + ">",
        ">",
      ].join("\n"),
    ));
    assertStringIncludes(out, "assumed_value = <");
    assertEquals<unknown>(quantity(after).assumed_value, assumed);
  }
});

Deno.test("#404: ADL2 retains wildcard tuple cells and converts quantity lists to ADL 1.4", () => {
  const source = domain(MIXED);
  const adl2 = new ADL2Serializer().serialize(parse(source));
  assertStringIncludes(adl2, '[{"g"}, {*}]');
  assert(!adl2.includes("C_DV_QUANTITY"));

  const fromAdl2 = parse(fixture(
    [
      "DV_QUANTITY matches {",
      "    [units, magnitude] matches {",
      "        [{*}, {|>=0.0|}],",
      '        [{"g"}, {*}]',
      "    }",
      "}",
    ].join("\n"),
    true,
  ));
  const out = new ADL14Serializer().serialize(fromAdl2);
  assertStringIncludes(out, "C_DV_QUANTITY <");
  assert(!out.includes("{*}"), out);
  assertEquals(quantity(parse(out)).list?.map((i) => i.units), [
    undefined,
    "g",
  ]);

  const listOnly = parse(source);
  const q = quantity(listOnly) as Quantity & { attribute_tuples?: unknown[] };
  delete q.attribute_tuples;
  const listOut = new ADL14Serializer().serialize(listOnly);
  assertStringIncludes(listOut, "C_DV_QUANTITY <");
  assertEquals(
    quantity(parse(listOut)).list?.map((i) => i.units),
    ["mg", "g"],
  );
});

Deno.test("#404: fully constrained quantities and unbounded multiplicities keep their existing syntax", () => {
  const { out } = roundTrip(domain([
    { units: '"mg"', magnitude: "|>=0.0|" },
    { units: '"g"', magnitude: "|<=10.0|" },
  ]));
  assertStringIncludes(out, '[{"mg"}, {|>=0.0|}]');
  assertStringIncludes(out, '[{"g"}, {|<=10.0|}]');
  assertStringIncludes(out, "cardinality matches {0..*; unordered}");
  assert(!out.includes("C_DV_QUANTITY"));
});

Deno.test("#404: fails rather than dropping a node id that C_DV_QUANTITY cannot represent", () => {
  const a = parse(domain(MIXED));
  quantity(a).node_id = a.definition!.node_id;
  assertThrows(
    () => new ADL14Serializer().serialize(a),
    Error,
    "cannot represent a node id or occurrences",
  );
});
