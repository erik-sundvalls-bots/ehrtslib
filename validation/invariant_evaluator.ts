/**
 * Evaluate archetype-authored rules (`ARCHETYPE.rules` / `invariants` BEOM
 * assertions) against RM instances.
 *
 * Uses the shared typed AST from `./expression_ast.ts` so runtime evaluation
 * and SMT-LIB2 emission (`verification/smt/`) agree on operator precedence,
 * arithmetic, variable bindings, and quantifiers.
 *
 * This does **not** evaluate RM or BASE class invariants from the reference
 * model — use {@link RMSpecificationValidator.validateInstance} for those.
 */

import * as openehr_am from "../am/openehr_am.ts";
import type { ValidationMessage } from "./template_validator.ts";
import { ArchetypePathResolver } from "./archetype_path_resolver.ts";
import {
  parseRuleExpression,
  parseRuleStatement,
  type RuleExpr,
} from "./expression_ast.ts";

export interface InvariantEvalOptions {
  definition?: openehr_am.C_COMPLEX_OBJECT;
}

type EvalValue = boolean | number | string | null | undefined | unknown;

export class InvariantEvaluator {
  private pathResolver: ArchetypePathResolver;

  constructor(options?: InvariantEvalOptions) {
    this.pathResolver = new ArchetypePathResolver({
      definition: options?.definition,
    });
  }

  /**
   * Evaluate archetype rule assertions in order (variable declarations accumulate).
   *
   * When `invariants` is omitted or not an array, returns an empty list (no RM
   * rules are inferred from the instance type).
   */
  validateInvariants(
    rmInstance: unknown,
    invariants?: openehr_am.ASSERTION[] | null,
    definition?: openehr_am.C_COMPLEX_OBJECT,
  ): ValidationMessage[] {
    if (definition) {
      this.pathResolver = new ArchetypePathResolver({ definition });
    }

    const rules = Array.isArray(invariants) ? invariants : [];
    const messages: ValidationMessage[] = [];
    const env = new Map<string, EvalValue>();

    for (const assertion of rules) {
      const expr = assertion.string_expression?.trim();
      if (!expr) continue;

      const stmtParsed = parseRuleStatement(expr, assertion.tag);
      if (stmtParsed.ok && stmtParsed.statement.kind === "var_decl") {
        try {
          env.set(
            stmtParsed.statement.name,
            this.evalAst(rmInstance, stmtParsed.statement.initializer, env),
          );
        } catch {
          env.set(stmtParsed.statement.name, undefined);
        }
        continue;
      }

      // Legacy fallback: assertion.variables populated without inline var_decl syntax
      this.applyLegacyVariables(rmInstance, assertion, env);

      const tag = assertion.tag ??
        (stmtParsed.ok && stmtParsed.statement.kind === "assertion"
          ? stmtParsed.statement.tag
          : undefined);
      const isTaggedRule = Boolean(tag);

      try {
        let ok: boolean;
        if (stmtParsed.ok && stmtParsed.statement.kind === "assertion") {
          // Prefer the shared typed AST when the string expression parses cleanly
          // (handles arithmetic, `$var/sub/path`, and `for_all $v in /path` that
          // the older shallow parser leaves flat).
          ok = this.toBoolean(
            this.evalAst(rmInstance, stmtParsed.statement.expression, env),
          );
        } else if (assertion.expression) {
          ok = this.evaluateExprTree(rmInstance, assertion.expression, env);
        } else {
          throw new Error(
            stmtParsed.ok ? `Unsupported expression: ${expr}` : stmtParsed.reason,
          );
        }

        if (!ok) {
          messages.push({
            path: "/",
            archetypePath: tag ? `rules:${tag}` : "rules",
            message: tag
              ? `Invariant '${tag}' failed: ${expr}`
              : `Invariant failed: ${expr}`,
            severity: "error",
            constraintType: "invariant",
          });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        messages.push({
          path: "/",
          archetypePath: tag ? `rules:${tag}` : "rules",
          message: isTaggedRule
            ? `Invariant '${tag}' could not be evaluated: ${msg}`
            : `Invariant could not be evaluated: ${msg}`,
          severity: "warning",
          constraintType: "invariant",
        });
      }
    }

    return messages;
  }

  private applyLegacyVariables(
    root: unknown,
    assertion: openehr_am.ASSERTION,
    env: Map<string, EvalValue>,
  ): void {
    for (const v of assertion.variables ?? []) {
      if (!v.name || !v.definition) continue;
      const def = v.definition.trim();
      const inner = def.includes(":=")
        ? def.split(":=").slice(1).join(":=").trim()
        : def;
      const parsed = parseRuleExpression(inner);
      if (parsed.ok) {
        env.set(v.name, this.evalAst(root, parsed.expr, env));
      }
    }
  }

  evaluateString(
    root: unknown,
    expr: string,
    env: Map<string, EvalValue>,
  ): boolean {
    const parsed = parseRuleExpression(expr);
    if (!parsed.ok) {
      throw new Error(`Unsupported expression: ${expr} (${parsed.reason})`);
    }
    return this.toBoolean(this.evalAst(root, parsed.expr, env));
  }

  private evalAst(
    root: unknown,
    node: RuleExpr,
    env: Map<string, EvalValue>,
  ): EvalValue {
    switch (node.kind) {
      case "int":
      case "real":
      case "bool":
      case "string":
      case "code":
        return node.value;
      case "list":
        return node.items.map((item) => this.evalAst(root, item, env));
      case "var": {
        if (!env.has(node.name)) return undefined;
        const bound = env.get(node.name);
        if (!node.subPath) return bound;
        return this.pathResolver.resolve(bound, node.subPath);
      }
      case "path":
        return this.pathResolver.resolve(root, node.path);
      case "unary": {
        if (node.op === "exists") {
          if (node.operand.kind === "path") {
            return this.pathResolver.exists(root, node.operand.path);
          }
          if (node.operand.kind === "var") {
            const val = this.evalAst(root, node.operand, env);
            if (val === null || val === undefined) return false;
            if (Array.isArray(val)) return val.length > 0;
            return true;
          }
          const val = this.evalAst(root, node.operand, env);
          return val !== null && val !== undefined;
        }
        const val = this.evalAst(root, node.operand, env);
        if (node.op === "not") return !this.toBoolean(val);
        const n = this.toNumber(val);
        if (n === null) return undefined;
        return node.op === "-" ? -n : n;
      }
      case "binary": {
        if (node.op === "implies") {
          const left = this.evalAst(root, node.left, env);
          if (!this.toBoolean(left)) return true;
          return this.toBoolean(this.evalAst(root, node.right, env));
        }
        if (node.op === "and") {
          const left = this.evalAst(root, node.left, env);
          if (!this.toBoolean(left)) return false;
          return this.toBoolean(this.evalAst(root, node.right, env));
        }
        if (node.op === "or") {
          const left = this.evalAst(root, node.left, env);
          if (this.toBoolean(left)) return true;
          return this.toBoolean(this.evalAst(root, node.right, env));
        }
        const left = this.evalAst(root, node.left, env);
        const right = this.evalAst(root, node.right, env);
        return this.applyBinary(node.op, left, right);
      }
      case "quantified": {
        const raw = this.evalAst(root, node.collection, env);
        const items = Array.isArray(raw)
          ? raw
          : raw != null
          ? [raw]
          : [];
        if (node.quantifier === "for_all") {
          if (items.length === 0) return true;
          for (const item of items) {
            const innerEnv = node.bindingVar ? new Map(env) : env;
            if (node.bindingVar) innerEnv.set(node.bindingVar, item);
            const scopeRoot = node.bindingVar ? root : item;
            if (!this.toBoolean(this.evalAst(scopeRoot, node.body, innerEnv))) {
              return false;
            }
          }
          return true;
        }
        for (const item of items) {
          const innerEnv = node.bindingVar ? new Map(env) : env;
          if (node.bindingVar) innerEnv.set(node.bindingVar, item);
          const scopeRoot = node.bindingVar ? root : item;
          if (this.toBoolean(this.evalAst(scopeRoot, node.body, innerEnv))) {
            return true;
          }
        }
        return false;
      }
    }
  }

  private evaluateExprTree(
    root: unknown,
    node: openehr_am.EXPR_ITEM,
    env: Map<string, EvalValue>,
  ): boolean {
    return this.toBoolean(this.evalTreeNode(root, node, env));
  }

  private evalTreeNode(
    root: unknown,
    node: openehr_am.EXPR_ITEM,
    env: Map<string, EvalValue>,
  ): EvalValue {
    if (node instanceof openehr_am.EXPR_ARCHETYPE_REF) {
      const path = node.path ??
        (typeof node.item === "string" ? node.item : undefined);
      if (!path) return undefined;
      if (path.toLowerCase().startsWith("exists ")) {
        return this.pathResolver.exists(
          root,
          path.replace(/^exists\s+/i, "").trim(),
        );
      }
      if (path.startsWith("$") && env.has(path)) return env.get(path);
      return this.pathResolver.resolve(root, path);
    }

    if (node instanceof openehr_am.EXPR_BINARY_OPERATOR) {
      const op = this.operatorCode(node);
      if (op === "for_all" || op === "there_exists") {
        return this.evalQuantifiedTree(root, op, node, env);
      }
      const left = node.left_operand
        ? this.evalTreeNode(root, node.left_operand, env)
        : undefined;
      const right = node.right_operand
        ? this.evalTreeNode(root, node.right_operand, env)
        : undefined;
      return this.applyBinary(op, left, right);
    }

    if (node instanceof openehr_am.EXPR_UNARY_OPERATOR) {
      const op = this.operatorCode(node);
      const operand = node.operand
        ? this.evalTreeNode(root, node.operand, env)
        : undefined;
      if (op === "not") return !this.toBoolean(operand);
      if (op === "exists") {
        const path = typeof operand === "string"
          ? operand
          : String(operand ?? "");
        return this.pathResolver.exists(root, path);
      }
    }

    return undefined;
  }

  private evalQuantifiedTree(
    root: unknown,
    op: "for_all" | "there_exists",
    node: openehr_am.EXPR_BINARY_OPERATOR,
    env: Map<string, EvalValue>,
  ): boolean {
    const leftPath = this.pathFromExprRef(node.left_operand);
    const condition = node.right_operand;
    if (!leftPath || !condition) return false;

    const collection = this.pathResolver.resolve(root, leftPath);
    const items = Array.isArray(collection)
      ? collection
      : collection != null
      ? [collection]
      : [];

    if (op === "for_all") {
      if (items.length === 0) return true;
      for (const item of items) {
        if (!this.evaluateExprTree(item, condition, env)) return false;
      }
      return true;
    }

    for (const item of items) {
      if (this.evaluateExprTree(item, condition, env)) return true;
    }
    return false;
  }

  private pathFromExprRef(node?: openehr_am.EXPR_ITEM): string | undefined {
    if (!node) return undefined;
    if (node instanceof openehr_am.EXPR_ARCHETYPE_REF) {
      return node.path ??
        (typeof node.item === "string" ? node.item : undefined);
    }
    return undefined;
  }

  private operatorCode(node: openehr_am.EXPR_OPERATOR): string {
    const raw = node.operator?.value ?? node.operator;
    if (typeof raw === "string") return raw.toLowerCase();
    return "";
  }

  private applyBinary(op: string, left: EvalValue, right: EvalValue): EvalValue {
    const ln = this.toNumber(left);
    const rn = this.toNumber(right);
    const bothNumeric = ln !== null && rn !== null;

    switch (op) {
      case "+":
        return bothNumeric ? ln! + rn! : undefined;
      case "-":
        return bothNumeric ? ln! - rn! : undefined;
      case "*":
        return bothNumeric ? ln! * rn! : undefined;
      case "/":
        return bothNumeric && rn! !== 0 ? ln! / rn! : undefined;
      case "=":
        if (bothNumeric) return ln === rn;
        return left === right;
      case "!=":
      case "/=":
        if (bothNumeric) return ln !== rn;
        return left !== right;
      case ">=":
        return bothNumeric && ln! >= rn!;
      case "<=":
        return bothNumeric && ln! <= rn!;
      case ">":
        return bothNumeric && ln! > rn!;
      case "<":
        return bothNumeric && ln! < rn!;
      case "and":
        return this.toBoolean(left) && this.toBoolean(right);
      case "or":
        return this.toBoolean(left) || this.toBoolean(right);
      case "xor":
        return this.toBoolean(left) !== this.toBoolean(right);
      case "implies":
        return !this.toBoolean(left) || this.toBoolean(right);
      case "member_of": {
        if (Array.isArray(right)) return right.includes(left);
        if (typeof right === "string" && typeof left === "string") {
          return right.split(",").map((s) => s.trim()).includes(left);
        }
        return false;
      }
      case "matches": {
        if (typeof left === "string" && typeof right === "string") {
          try {
            return new RegExp(right).test(left);
          } catch {
            return false;
          }
        }
        return false;
      }
      default:
        throw new Error(`Unknown operator: ${op}`);
    }
  }

  private toNumber(v: EvalValue): number | null {
    if (typeof v === "number" && !Number.isNaN(v)) return v;
    if (typeof v === "object" && v !== null) {
      if ("magnitude" in v) {
        const m = (v as { magnitude?: unknown }).magnitude;
        if (typeof m === "number") return m;
      }
      if ("value" in v) {
        const inner = (v as { value?: unknown }).value;
        if (typeof inner === "number" && !Number.isNaN(inner)) return inner;
      }
    }
    if (typeof v === "string" && v.match(/^-?\d+(\.\d+)?$/)) return Number(v);
    return null;
  }

  private toBoolean(v: EvalValue): boolean {
    if (typeof v === "boolean") return v;
    if (v === null || v === undefined) return false;
    if (typeof v === "number") return v !== 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return true;
    if (typeof v === "string") {
      if (/^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
      return v.length > 0;
    }
    return Boolean(v);
  }
}
