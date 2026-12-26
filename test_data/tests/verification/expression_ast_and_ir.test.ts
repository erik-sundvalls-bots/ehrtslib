import { assert, assertEquals } from "jsr:@std/assert";
import * as openehr_am from "../../../am/openehr_am.ts";
import { ADL2Parser } from "../../../parser/adl2_parser.ts";
import { ADL2Tokenizer } from "../../../parser/adl2_tokenizer.ts";
import { getOperationalTemplateFromInput } from "../../../parser/mod.ts";
import {
  inspectBmmExpressionSupport,
  parseRuleStatement,
} from "../../../validation/expression_ast.ts";
import { InvariantEvaluator } from "../../../validation/invariant_evaluator.ts";
import {
  compileTemplateToSmt,
  extractConstraintIr,
  translateRegexToSmtRegLan,
} from "../../../verification/smt/mod.ts";

const TEST_DATA = new URL("../../", import.meta.url);

Deno.test("BEOM rule AST parses arithmetic, variables, subpaths, and quantifiers", () => {
  const decl = parseRuleStatement(
    "$sbp: Real := /data[id2]/events[id3]/data[id4]/items[id5]/value/magnitude",
  );
  assertEquals(decl.ok, true);
  if (decl.ok) {
    assertEquals(decl.statement.kind, "var_decl");
  }

  const arith = parseRuleStatement(
    "Total_ok: $total = $a + $b * 2 - $c / 4",
  );
  assertEquals(arith.ok, true);
  if (arith.ok && arith.statement.kind === "assertion") {
    assertEquals(arith.statement.tag, "Total_ok");
    assertEquals(arith.statement.expression.kind, "binary");
  }

  const quant = parseRuleStatement(
    "for_all $e in /data[id2]/events : $e/data[id4]/items[id5]/value/magnitude > 0",
  );
  assertEquals(quant.ok, true);
  if (quant.ok && quant.statement.kind === "assertion") {
    assertEquals(quant.statement.expression.kind, "quantified");
    if (quant.statement.expression.kind === "quantified") {
      assertEquals(quant.statement.expression.bindingVar, "$e");
    }
  }
});

Deno.test("InvariantEvaluator evaluates arithmetic rules and quantified bindings", () => {
  const evalr = new InvariantEvaluator();
  const makeAssertion = (expr: string, tag?: string) => {
    const a = new openehr_am.ASSERTION();
    if (tag) a.tag = tag;
    a.string_expression = expr;
    return a;
  };
  const rules = [
    makeAssertion("$a: Integer := /data/a/value/magnitude"),
    makeAssertion("$b: Integer := /data/b/value/magnitude"),
    makeAssertion("$total: Integer := /data/total/value/magnitude"),
    makeAssertion("$total = $a + $b", "Sum_matches"),
  ];

  const ok = evalr.validateInvariants({
    data: {
      a: { value: { magnitude: 2 } },
      b: { value: { magnitude: 3 } },
      total: { value: { magnitude: 5 } },
    },
  }, rules);
  assertEquals(ok.length, 0);

  const bad = evalr.validateInvariants({
    data: {
      a: { value: { magnitude: 2 } },
      b: { value: { magnitude: 3 } },
      total: { value: { magnitude: 7 } },
    },
  }, rules);
  assertEquals(bad.length, 1);
  assertEquals(bad[0].archetypePath, "rules:Sum_matches");
});

Deno.test("inspectBmmExpressionSupport handles arithmetic and reports unsupported syntax explicitly", () => {
  const ok = inspectBmmExpressionSupport("numerator / denominator >= 0");
  assertEquals(ok.supported, true);

  const bad = inspectBmmExpressionSupport("items.for_all(x | x /= Void)");
  assertEquals(bad.supported, false);
  if (!bad.supported) {
    assert(bad.reason.length > 0);
  }
});

Deno.test("translateRegexToSmtRegLan handles safe patterns and flags lookarounds", () => {
  const ok = translateRegexToSmtRegLan("^[A-Z]{2,4}-\\d+$");
  assertEquals(ok.ok, true);
  if (ok.ok) {
    assert(ok.smtRegLan.includes("re.loop 2 4"));
  }

  const bad = translateRegexToSmtRegLan("(?=abc)abc");
  assertEquals(bad.ok, false);
});

Deno.test("extractConstraintIr and compileTemplateToSmt work on real OPT 1.4 blood pressure fixture", async () => {
  const xml = await Deno.readTextFile(
    new URL("opt14/ehrbase_blood_pressure_simple.de.v0.opt", TEST_DATA),
  );
  const opt = getOperationalTemplateFromInput(xml);
  assert(opt, "expected parsed OPT");

  const ir = extractConstraintIr(opt, { maxMultiplicity: 2 });
  assert(ir.nodesByKey.size > 10, "expected non-trivial node tree");
  const quantities = [...ir.nodesByKey.values()].filter((n) =>
    n.kind === "quantity"
  );
  assert(quantities.length >= 2, "expected systolic/diastolic DV_QUANTITY nodes");
  assert(
    quantities.some((q) => (q.quantityList?.length ?? 0) > 0),
    "expected C_QUANTITY list constraints",
  );

  const compiled = compileTemplateToSmt(opt, { maxMultiplicity: 2 });
  assert(compiled.smt2Preamble.includes("(declare-const "));
  assert(compiled.smt2Preamble.includes("mm[Hg]"));
  assert(
    compiled.assumptions.some((a) => a.kind === "bounded-multiplicity"),
    "expected bounded-multiplicity assumption on repeating nodes",
  );
});

Deno.test("extractConstraintIr parses rules from minimal_rules.v1.0.0.adls", async () => {
  const adl = await Deno.readTextFile(
    new URL("adl2/openEHR-TEST_PKG-WHOLE.minimal_rules.v1.0.0.adls", TEST_DATA),
  );
  const res = new ADL2Parser(new ADL2Tokenizer(adl).tokenize()).parse();
  assert(res.archetype);
  const ir = extractConstraintIr(res.archetype);
  assertEquals(ir.rules.length, 2);
  assertEquals(ir.rules[0].statement?.kind, "var_decl");
  assertEquals(ir.rules[1].tag, "Value_positive");
});
