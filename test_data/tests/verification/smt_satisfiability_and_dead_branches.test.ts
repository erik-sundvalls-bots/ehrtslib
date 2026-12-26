import { assert, assertEquals } from "jsr:@std/assert";
import * as openehr_am from "../../../am/openehr_am.ts";
import * as openehr_base from "../../../base/openehr_base.ts";
import { initArchetypeId } from "../../../base/init_helpers.ts";
import { getOperationalTemplateFromInput } from "../../../parser/mod.ts";
import {
  checkTemplateSatisfiability,
  findUnreachableConstraints,
} from "../../../verification/smt/mod.ts";
import { createDenoZ3Solver } from "../../../verification/z3/mod.ts";

const TEST_DATA = new URL("../../", import.meta.url);

function mult(min: number, max?: number): openehr_base.Multiplicity_interval {
  const m = new openehr_base.Multiplicity_interval();
  m.lower = min;
  m.lower_included = true;
  m.lower_unbounded = false;
  if (max === undefined) {
    m.upper_unbounded = true;
  } else {
    m.upper = max;
    m.upper_included = true;
    m.upper_unbounded = false;
  }
  return m;
}

function makeIntElement(
  nodeId: string,
  min: number,
  max: number,
  occurrences: [number, number] = [1, 1],
): openehr_am.C_COMPLEX_OBJECT {
  const el = new openehr_am.C_COMPLEX_OBJECT();
  el.rm_type_name = "ELEMENT";
  el.node_id = nodeId;
  el.occurrences = mult(occurrences[0], occurrences[1]);

  const valAttr = new openehr_am.C_SINGLE_ATTRIBUTE();
  valAttr.rm_attribute_name = "value";
  valAttr.existence = mult(1, 1);

  const countObj = new openehr_am.C_COMPLEX_OBJECT();
  countObj.rm_type_name = "DV_COUNT";
  countObj.node_id = "id9999";

  const magAttr = new openehr_am.C_SINGLE_ATTRIBUTE();
  magAttr.rm_attribute_name = "magnitude";
  magAttr.existence = mult(1, 1);

  const prim = new openehr_am.C_PRIMITIVE_OBJECT();
  prim.rm_type_name = "INTEGER";
  const cint = new openehr_am.C_INTEGER();
  const range = {
    lower: min,
    upper: max,
    lower_included: true,
    upper_included: true,
    lower_unbounded: false,
    upper_unbounded: false,
  };
  (cint as { range?: unknown }).range = range;
  prim.item = cint;

  magAttr.children = [prim];
  countObj.attributes = [magAttr];
  valAttr.children = [countObj];
  el.attributes = [valAttr];
  return el;
}

function makeContainerOpt(
  id: string,
  items: openehr_am.C_OBJECT[],
  card: [number, number],
  rules: Array<{ tag?: string; expr: string }> = [],
): openehr_am.OPERATIONAL_TEMPLATE {
  const opt = new openehr_am.OPERATIONAL_TEMPLATE();
  opt.archetype_id = initArchetypeId(id);
  const root = new openehr_am.C_COMPLEX_OBJECT();
  root.rm_type_name = "ITEM_TREE";
  root.node_id = "id1";
  const attr = new openehr_am.C_MULTIPLE_ATTRIBUTE();
  attr.rm_attribute_name = "items";
  attr.existence = mult(1, 1);
  attr.cardinality = {
    is_ordered: false,
    is_unique: false,
    interval: mult(card[0], card[1]),
  } as unknown as openehr_base.CARDINALITY;
  attr.children = items;
  root.attributes = [attr];
  opt.definition = root;
  opt.invariants = rules.map((r) => {
    const a = new openehr_am.ASSERTION();
    if (r.tag) a.tag = r.tag;
    a.string_expression = r.expr;
    return a;
  });
  return opt;
}

Deno.test("Z3 verifies real blood pressure OPT 1.4 is satisfiable", async () => {
  const solver = await createDenoZ3Solver();
  assert(solver.version().startsWith("5.3.2"));

  const xml = await Deno.readTextFile(
    new URL("opt14/ehrbase_blood_pressure_simple.de.v0.opt", TEST_DATA),
  );
  const opt = getOperationalTemplateFromInput(xml);
  const res = await checkTemplateSatisfiability(opt, solver, {
    maxMultiplicity: 2,
  });
  assertEquals(res.status, "sat");
  assert(res.witnessValues && res.witnessValues.size > 0);
});

Deno.test("Z3 detects contradictory primitive rule and returns unsat core", async () => {
  const solver = await createDenoZ3Solver();
  const opt = makeContainerOpt(
    "openEHR-EHR-ITEM_TREE.contra_rule.v1",
    [makeIntElement("id2", 0, 10)],
    [1, 1],
    [
      { tag: "Must_exceed_20", expr: "/items[id2]/value/magnitude > 20" },
    ],
  );
  const res = await checkTemplateSatisfiability(opt, solver);
  assertEquals(res.status, "unsat");
  assert(res.unsatCore && res.unsatCore.length >= 2);
  assert(
    res.unsatCore.some((c) => c.ruleTag === "Must_exceed_20"),
    `expected Must_exceed_20 in unsat core: ${JSON.stringify(res.unsatCore)}`,
  );
});

Deno.test("Z3 detects contradictory cardinality vs mandatory occurrences", async () => {
  const solver = await createDenoZ3Solver();
  const opt = makeContainerOpt(
    "openEHR-EHR-ITEM_TREE.contra_card.v1",
    [
      makeIntElement("id2", 0, 10, [1, 1]),
      makeIntElement("id3", 0, 10, [1, 1]),
    ],
    [0, 1], // max 1 item, yet both id2 and id3 require min 1
  );
  const res = await checkTemplateSatisfiability(opt, solver);
  assertEquals(res.status, "unsat");
  assert(
    res.unsatCore?.some((c) =>
      c.kind === "cardinality" || c.kind === "occurrence"
    ),
  );
});

Deno.test("Z3 detects contradictory C_DV_QUANTITY magnitude bounds (lower > upper)", async () => {
  const solver = await createDenoZ3Solver();
  const opt = new openehr_am.OPERATIONAL_TEMPLATE();
  opt.archetype_id = initArchetypeId("openEHR-EHR-ITEM_TREE.contra_qty.v1");
  const root = new openehr_am.C_COMPLEX_OBJECT();
  root.rm_type_name = "ITEM_TREE";
  root.node_id = "id1";
  const attr = new openehr_am.C_SINGLE_ATTRIBUTE();
  attr.rm_attribute_name = "value";
  attr.existence = mult(1, 1);

  const qty = new openehr_am.C_QUANTITY();
  qty.rm_type_name = "DV_QUANTITY";
  (qty as { list?: unknown[] }).list = [
    {
      units: "mm[Hg]",
      magnitude: {
        lower: 200,
        upper: 100, // impossible
        lower_included: true,
        upper_included: true,
        lower_unbounded: false,
        upper_unbounded: false,
      },
    },
  ];
  attr.children = [qty];
  root.attributes = [attr];
  opt.definition = root;

  const res = await checkTemplateSatisfiability(opt, solver);
  assertEquals(res.status, "unsat");
  assert(res.unsatCore?.some((c) => c.kind === "quantity"));
});

Deno.test("findUnreachableConstraints catches dead optional node locked out by rule", async () => {
  const solver = await createDenoZ3Solver();
  const opt = makeContainerOpt(
    "openEHR-EHR-ITEM_TREE.dead_opt.v1",
    [
      makeIntElement("id2", 0, 10, [1, 1]),
      makeIntElement("id3", 50, 100, [0, 1]), // optional, but impossible if rule forces id3 < id2
    ],
    [1, 2],
    [
      {
        tag: "Dead_branch_rule",
        expr: "/items[id3]/value/magnitude < /items[id2]/value/magnitude",
      },
    ],
  );
  const res = await findUnreachableConstraints(opt, solver);
  assertEquals(res.templateStatus, "sat");
  assertEquals(res.unreachable.length, 1);
  assertEquals(res.unreachable[0].nodeId, "id3");
  assertEquals(res.unreachable[0].reason, "dead-optional");
  assert(
    res.unreachable[0].unsatCore?.some((c) => c.ruleTag === "Dead_branch_rule"),
  );
});

Deno.test("findUnreachableConstraints detects dead choice alternative", async () => {
  const solver = await createDenoZ3Solver();
  const opt = new openehr_am.OPERATIONAL_TEMPLATE();
  opt.archetype_id = initArchetypeId("openEHR-EHR-ELEMENT.dead_choice.v1");
  const root = new openehr_am.C_COMPLEX_OBJECT();
  root.rm_type_name = "ELEMENT";
  root.node_id = "id1";
  const attr = new openehr_am.C_SINGLE_ATTRIBUTE();
  attr.rm_attribute_name = "value";
  attr.existence = mult(1, 1);

  const b1 = new openehr_am.C_COMPLEX_OBJECT();
  b1.rm_type_name = "DV_COUNT";
  b1.node_id = "id2";
  const b1Mag = new openehr_am.C_SINGLE_ATTRIBUTE();
  b1Mag.rm_attribute_name = "magnitude";
  b1Mag.existence = mult(1, 1);
  const b1Prim = new openehr_am.C_PRIMITIVE_OBJECT();
  b1Prim.rm_type_name = "INTEGER";
  const c1 = new openehr_am.C_INTEGER();
  (c1 as { range?: unknown }).range = {
    lower: 1,
    upper: 5,
    lower_included: true,
    upper_included: true,
  };
  b1Prim.item = c1;
  b1Mag.children = [b1Prim];
  b1.attributes = [b1Mag];

  const b2 = new openehr_am.C_COMPLEX_OBJECT();
  b2.rm_type_name = "DV_COUNT";
  b2.node_id = "id3";
  const b2Mag = new openehr_am.C_SINGLE_ATTRIBUTE();
  b2Mag.rm_attribute_name = "magnitude";
  b2Mag.existence = mult(1, 1);
  const b2Prim = new openehr_am.C_PRIMITIVE_OBJECT();
  b2Prim.rm_type_name = "INTEGER";
  const c2 = new openehr_am.C_INTEGER();
  (c2 as { range?: unknown }).range = {
    lower: 20,
    upper: 10, // contradictory choice branch
    lower_included: true,
    upper_included: true,
  };
  b2Prim.item = c2;
  b2Mag.children = [b2Prim];
  b2.attributes = [b2Mag];

  attr.children = [b1, b2];
  root.attributes = [attr];
  opt.definition = root;

  const res = await findUnreachableConstraints(opt, solver);
  assertEquals(res.templateStatus, "sat");
  assertEquals(res.unreachable.length, 1);
  assertEquals(res.unreachable[0].nodeId, "id3");
  assertEquals(res.unreachable[0].reason, "dead-choice");
});

Deno.test("explicit :rlimit reports unknown cleanly (never unsat)", async () => {
  const solver = await createDenoZ3Solver();
  const xml = await Deno.readTextFile(
    new URL("opt14/ehrbase_blood_pressure_simple.de.v0.opt", TEST_DATA),
  );
  const opt = getOperationalTemplateFromInput(xml);
  const res = await checkTemplateSatisfiability(opt, solver, {
    limits: { rlimit: 1, timeoutMs: 1000 },
  });
  assert(
    res.status === "unknown" || res.status === "sat",
    `rlimit=1 must never report unsat, got ${res.status}`,
  );
});
