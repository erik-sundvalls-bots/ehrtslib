import { assert, assertEquals } from "jsr:@std/assert";
import * as openehr_am from "../../../am/openehr_am.ts";
import * as openehr_base from "../../../base/openehr_base.ts";
import { initArchetypeId } from "../../../base/init_helpers.ts";
import { RMInstanceGenerator } from "../../../generation/rm_instance_generator.ts";
import { validateArchetypeRules } from "../../../validation/archetype_rules.ts";
import {
  generateWithZ3,
  synthesizeCounterexample,
} from "../../../verification/smt/mod.ts";
import { createDenoZ3Solver } from "../../../verification/z3/mod.ts";

function mult(min: number, max?: number): openehr_base.Multiplicity_interval {
  const m = new openehr_base.Multiplicity_interval();
  m.lower = min;
  m.lower_included = true;
  m.lower_unbounded = false;
  if (max === undefined) m.upper_unbounded = true;
  else {
    m.upper = max;
    m.upper_included = true;
    m.upper_unbounded = false;
  }
  return m;
}

function qtyElement(
  nodeId: string,
  units: string,
  min: number,
  max: number,
): openehr_am.C_COMPLEX_OBJECT {
  const el = new openehr_am.C_COMPLEX_OBJECT();
  el.rm_type_name = "ELEMENT";
  el.node_id = nodeId;
  el.occurrences = mult(1, 1);

  const valAttr = new openehr_am.C_SINGLE_ATTRIBUTE();
  valAttr.rm_attribute_name = "value";
  valAttr.existence = mult(1, 1);

  const q = new openehr_am.C_QUANTITY();
  q.rm_type_name = "DV_QUANTITY";
  (q as { list?: unknown[] }).list = [
    {
      units,
      magnitude: {
        lower: min,
        upper: max,
        lower_included: true,
        upper_included: true,
        lower_unbounded: false,
        upper_unbounded: false,
      },
    },
  ];
  valAttr.children = [q];
  el.attributes = [valAttr];
  return el;
}

function countElement(
  nodeId: string,
  min: number,
  max: number,
): openehr_am.C_COMPLEX_OBJECT {
  const el = new openehr_am.C_COMPLEX_OBJECT();
  el.rm_type_name = "ELEMENT";
  el.node_id = nodeId;
  el.occurrences = mult(1, 1);

  const valAttr = new openehr_am.C_SINGLE_ATTRIBUTE();
  valAttr.rm_attribute_name = "value";
  valAttr.existence = mult(1, 1);

  const dv = new openehr_am.C_COMPLEX_OBJECT();
  dv.rm_type_name = "DV_COUNT";
  dv.node_id = "id9999";

  const magAttr = new openehr_am.C_SINGLE_ATTRIBUTE();
  magAttr.rm_attribute_name = "magnitude";
  magAttr.existence = mult(1, 1);

  const prim = new openehr_am.C_PRIMITIVE_OBJECT();
  prim.rm_type_name = "INTEGER";
  const c = new openehr_am.C_INTEGER();
  (c as { range?: unknown }).range = {
    lower: min,
    upper: max,
    lower_included: true,
    upper_included: true,
    lower_unbounded: false,
    upper_unbounded: false,
  };
  prim.item = c;

  magAttr.children = [prim];
  dv.attributes = [magAttr];
  valAttr.children = [dv];
  el.attributes = [valAttr];
  return el;
}

Deno.test("generateWithZ3 solves systolic > diastolic where greedy RMInstanceGenerator fails", async () => {
  const solver = await createDenoZ3Solver();
  const opt = new openehr_am.OPERATIONAL_TEMPLATE();
  opt.archetype_id = initArchetypeId("openEHR-EHR-ITEM_TREE.bp_rule.v1");
  const root = new openehr_am.C_COMPLEX_OBJECT();
  root.rm_type_name = "ITEM_TREE";
  root.node_id = "id1";
  const items = new openehr_am.C_MULTIPLE_ATTRIBUTE();
  items.rm_attribute_name = "items";
  items.existence = mult(1, 1);
  items.cardinality = {
    is_ordered: false,
    is_unique: false,
    interval: mult(2, 2),
  } as unknown as openehr_base.CARDINALITY;
  items.children = [
    qtyElement("id2", "mm[Hg]", 40, 250), // systolic
    qtyElement("id3", "mm[Hg]", 20, 180), // diastolic
  ];
  root.attributes = [items];
  opt.definition = root;

  const r1 = new openehr_am.ASSERTION();
  r1.tag = "Systolic_gt_diastolic";
  r1.string_expression =
    "/items[id2]/value/magnitude > /items[id3]/value/magnitude";
  opt.invariants = [r1];

  // Confirm greedy generator fails the rule (both default to 1.0!)
  const greedy = new RMInstanceGenerator({ mode: "example" }).generate(opt);
  const greedyRuleErrs = validateArchetypeRules(greedy, opt);
  assert(greedyRuleErrs.length > 0, "expected greedy instance to violate BP rule");

  // Z3-guided synthesis satisfies all constraints AND passes mandatory replay gate
  const res = await generateWithZ3(opt, solver, { mode: "example" });
  assertEquals(res.status, "sat");
  assert(res.instance);
  assertEquals(
    res.replay?.valid,
    true,
    `replay failed: ${JSON.stringify(res.replay)}`,
  );
  const arr = (res.instance!.items as Array<{ value: { magnitude: number; units: string } }>);
  assert(arr[0].value.magnitude > arr[1].value.magnitude);
  assertEquals(arr[0].value.units, "mm[Hg]");
});

Deno.test("generateWithZ3 solves arithmetic NEWS2/Apgar score sum rule", async () => {
  const solver = await createDenoZ3Solver();
  const opt = new openehr_am.OPERATIONAL_TEMPLATE();
  opt.archetype_id = initArchetypeId("openEHR-EHR-ITEM_TREE.score_sum.v1");
  const root = new openehr_am.C_COMPLEX_OBJECT();
  root.rm_type_name = "ITEM_TREE";
  root.node_id = "id1";
  const items = new openehr_am.C_MULTIPLE_ATTRIBUTE();
  items.rm_attribute_name = "items";
  items.existence = mult(1, 1);
  items.cardinality = {
    is_ordered: false,
    is_unique: false,
    interval: mult(3, 3),
  } as unknown as openehr_base.CARDINALITY;
  items.children = [
    countElement("id2", 1, 3), // part A
    countElement("id3", 2, 3), // part B
    countElement("id4", 0, 10), // total
  ];
  root.attributes = [items];
  opt.definition = root;

  const r1 = new openehr_am.ASSERTION();
  r1.tag = "Total_sum";
  r1.string_expression =
    "/items[id4]/value/magnitude = /items[id2]/value/magnitude + /items[id3]/value/magnitude";
  opt.invariants = [r1];

  const res = await generateWithZ3(opt, solver, { mode: "example" });
  assertEquals(res.status, "sat");
  assertEquals(
    res.replay?.valid,
    true,
    `replay failed: ${JSON.stringify(res.replay)}`,
  );
  const arr = res.instance!.items as Array<{ value: { magnitude: number } }>;
  assertEquals(
    arr[2].value.magnitude,
    arr[0].value.magnitude + arr[1].value.magnitude,
  );

  // Counterexample synthesis with caller-provided extra valid SMT constraint
  let partASym: string | undefined;
  for (const [sym, meta] of res.compiled.symbols.vars) {
    const node = res.compiled.ir.nodesByKey.get(meta.nodeKey);
    if (
      node &&
      node.aomPath.includes("[id2]/value") &&
      meta.field === "value" &&
      meta.slot === 0
    ) {
      partASym = sym;
      break;
    }
  }
  assert(partASym, "expected SMT symbol for /items[id2]/value");

  const ce = await synthesizeCounterexample(
    opt,
    [`(= ${partASym} 3)`],
    solver,
  );
  assertEquals(ce.status, "sat");
  assertEquals(
    ce.replay?.valid,
    true,
    `counterexample replay failed: ${JSON.stringify(ce.replay)}`,
  );
  const ceItems = ce.instance!.items as Array<{ value: { magnitude: number } }>;
  assertEquals(ceItems[0].value.magnitude, 3);
  assertEquals(
    ceItems[2].value.magnitude,
    ceItems[0].value.magnitude + ceItems[1].value.magnitude,
  );
});
