import { assert, assertEquals } from "jsr:@std/assert";
import * as openehr_am from "../../../am/openehr_am.ts";
import * as openehr_base from "../../../base/openehr_base.ts";
import { initArchetypeId } from "../../../base/init_helpers.ts";
import {
  checkTemplateMigrationCompatibility,
  checkTemplateSubsumption,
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

function makeRangeTemplate(
  id: string,
  min: number,
  max: number,
  occ: [number, number] = [1, 1],
  units = ["mm[Hg]"],
  ruleExpr?: string,
): openehr_am.OPERATIONAL_TEMPLATE {
  const opt = new openehr_am.OPERATIONAL_TEMPLATE();
  opt.archetype_id = initArchetypeId(id);
  const root = new openehr_am.C_COMPLEX_OBJECT();
  root.rm_type_name = "ITEM_TREE";
  root.node_id = "id1";

  const items = new openehr_am.C_MULTIPLE_ATTRIBUTE();
  items.rm_attribute_name = "items";
  items.existence = mult(occ[0] > 0 ? 1 : 0, 1);
  items.cardinality = {
    is_ordered: false,
    is_unique: false,
    interval: mult(occ[0], occ[1]),
  } as unknown as openehr_base.CARDINALITY;

  const el = new openehr_am.C_COMPLEX_OBJECT();
  el.rm_type_name = "ELEMENT";
  el.node_id = "id2";
  el.occurrences = mult(occ[0], occ[1]);

  const valAttr = new openehr_am.C_SINGLE_ATTRIBUTE();
  valAttr.rm_attribute_name = "value";
  valAttr.existence = mult(1, 1);

  const q = new openehr_am.C_QUANTITY();
  q.rm_type_name = "DV_QUANTITY";
  (q as { list?: unknown[] }).list = units.map((u) => ({
    units: u,
    magnitude: {
      lower: min,
      upper: max,
      lower_included: true,
      upper_included: true,
      lower_unbounded: false,
      upper_unbounded: false,
    },
  }));
  valAttr.children = [q];
  el.attributes = [valAttr];
  items.children = [el];
  root.attributes = [items];
  opt.definition = root;

  if (ruleExpr) {
    const a = new openehr_am.ASSERTION();
    a.tag = "Range_rule";
    a.string_expression = ruleExpr;
    opt.invariants = [a];
  }
  return opt;
}

Deno.test("subsumption proves narrowed range is safe (T_new ⊑ T_old)", async () => {
  const solver = await createDenoZ3Solver();
  const tOld = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v1", 0, 500);
  const tNew = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v2", 50, 200);
  const res = await checkTemplateSubsumption(tOld, tNew, solver);
  assertEquals(res.status, "subsumed");
  assertEquals(res.breakingChanges.length, 0);
});

Deno.test("subsumption detects widened range and replays counterexample against tOld", async () => {
  const solver = await createDenoZ3Solver();
  const tOld = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v1", 50, 200);
  const tNew = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v2", 0, 500);
  const res = await checkTemplateSubsumption(tOld, tNew, solver);
  assertEquals(res.status, "not-subsumed");
  assert(res.breakingChanges.length > 0);
  assert(res.counterexample);
  assert(
    (res.oldValidatorErrors?.length ?? 0) > 0,
    `expected counterexample to fail TemplateValidator on tOld: ${JSON.stringify(res.counterexample)}`,
  );
  assertEquals(res.newValidatorErrors?.length ?? 0, 0);
});

Deno.test("subsumption detects newly added unit in C_DV_QUANTITY", async () => {
  const solver = await createDenoZ3Solver();
  const tOld = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v1", 50, 200, [1, 1], ["mm[Hg]"]);
  const tNew = makeRangeTemplate(
    "openEHR-EHR-ITEM_TREE.bp.v2",
    50,
    200,
    [1, 1],
    ["mm[Hg]", "kPa"],
  );
  const res = await checkTemplateMigrationCompatibility(tOld, tNew, solver);
  assertEquals(res.status, "not-subsumed");
  assert(res.breakingChanges.length > 0);
  assert((res.oldValidatorErrors?.length ?? 0) > 0);
});

Deno.test("subsumption proves adding a stricter rule is safe narrowing", async () => {
  const solver = await createDenoZ3Solver();
  const tOld = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v1", 0, 300);
  const tNew = makeRangeTemplate(
    "openEHR-EHR-ITEM_TREE.bp.v2",
    0,
    300,
    [1, 1],
    ["mm[Hg]"],
    "/items[id2]/value/magnitude <= 180",
  );
  const res = await checkTemplateSubsumption(tOld, tNew, solver);
  assertEquals(res.status, "subsumed");
});

Deno.test("subsumption detects relaxing 1..1 to 0..1", async () => {
  const solver = await createDenoZ3Solver();
  const tOld = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v1", 50, 200, [1, 1]);
  const tNew = makeRangeTemplate("openEHR-EHR-ITEM_TREE.bp.v2", 50, 200, [0, 1]);
  const res = await checkTemplateSubsumption(tOld, tNew, solver);
  assertEquals(res.status, "not-subsumed");
  assert(res.breakingChanges.length > 0);
});

Deno.test("subsumption proves constraining an unconstrained ELEMENT is safe narrowing", async () => {
  const solver = await createDenoZ3Solver();
  const tOld = new openehr_am.OPERATIONAL_TEMPLATE();
  tOld.archetype_id = initArchetypeId("openEHR-EHR-ITEM_TREE.open_el.v1");
  const oldRoot = new openehr_am.C_COMPLEX_OBJECT();
  oldRoot.rm_type_name = "ITEM_TREE";
  oldRoot.node_id = "id1";
  const oldItems = new openehr_am.C_MULTIPLE_ATTRIBUTE();
  oldItems.rm_attribute_name = "items";
  oldItems.existence = mult(1, 1);
  oldItems.cardinality = {
    is_ordered: false,
    is_unique: false,
    interval: mult(1, 1),
  } as unknown as openehr_base.CARDINALITY;
  const oldEl = new openehr_am.C_COMPLEX_OBJECT();
  oldEl.rm_type_name = "ELEMENT";
  oldEl.node_id = "id2";
  oldEl.occurrences = mult(1, 1);
  oldEl.attributes = [];
  oldItems.children = [oldEl];
  oldRoot.attributes = [oldItems];
  tOld.definition = oldRoot;

  const tNew = makeRangeTemplate("openEHR-EHR-ITEM_TREE.open_el.v2", 50, 200, [1, 1]);
  const res = await checkTemplateSubsumption(tOld, tNew, solver);
  assertEquals(res.status, "subsumed");
  assertEquals(res.breakingChanges.length, 0);
});

