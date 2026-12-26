/**
 * Evaluate a subset of openEHR Expression Language used by BMM class invariants.
 *
 * Uses the shared typed AST from `./expression_ast.ts`. Expressions that use
 * an operator or call this module does not implement return `undefined` (skip)
 * from {@link evaluateBmmExpression}, while {@link inspectBmmExpressionSupport}
 * reports the explicit reason.
 */

import { OpenEHRTerminologyService } from "../term/terminology_service.ts";
import { BMM_CONSTANTS } from "./bmm_invariants.generated.ts";
import {
  type BmmExpr,
  type BmmSupportResult,
  inspectBmmExpressionSupport,
} from "./expression_ast.ts";

export { inspectBmmExpressionSupport };
export type { BmmExpr, BmmSupportResult };

const UNSUPPORTED = Symbol("unsupported");

type Val = unknown;

const astCache = new Map<string, BmmSupportResult>();

/** `true` / `false` when the expression is decided, otherwise skip. */
export function evaluateBmmExpression(
  expression: string,
  target: unknown,
): boolean | undefined {
  const text = expression.trim();
  if (!text) return undefined;
  let parsed = astCache.get(text);
  if (parsed === undefined) {
    parsed = inspectBmmExpressionSupport(text);
    astCache.set(text, parsed);
  }
  if (!parsed.supported) return undefined;
  const value = evalExpr(parsed.ast, target);
  if (value === UNSUPPORTED || typeof value !== "boolean") return undefined;
  return value;
}

/** Identifiers that name attributes, for overlapping hand-written constraints. */
export function attributeNamesInExpression(expression: string): string[] {
  const names: string[] = [];
  const re = /[A-Za-z_][A-Za-z0-9_]*/g;
  const skip = new Set([
    "and",
    "or",
    "xor",
    "not",
    "implies",
    "then",
    "Void",
    "void",
    "True",
    "False",
    "true",
    "false",
    "terminology",
    "code_set",
    "is_null",
    "is_empty",
    "is_equal",
    "has_code",
    "has_code_for_group_id",
    "is_valid_match_code",
  ]);
  for (const match of expression.matchAll(re)) {
    const name = match[0];
    if (skip.has(name) || name in BMM_CONSTANTS) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function evalExpr(expr: BmmExpr, ctx: unknown): Val {
  switch (expr.t) {
    case "void":
      return null;
    case "bool":
      return expr.v;
    case "str":
      return expr.v;
    case "num":
      return expr.v;
    case "name":
      return evalName(expr.v, ctx);
    case "not": {
      const v = evalExpr(expr.x, ctx);
      if (v === UNSUPPORTED || typeof v !== "boolean") return UNSUPPORTED;
      return !v;
    }
    case "neg": {
      const v = evalExpr(expr.x, ctx);
      if (v === UNSUPPORTED || typeof v !== "number") return UNSUPPORTED;
      return -v;
    }
    case "binop":
      return evalBinop(expr.op, expr.l, expr.r, ctx);
    case "member":
      return evalMember(evalExpr(expr.x, ctx), expr.name, undefined, ctx);
    case "call":
      return evalCall(expr, ctx);
  }
}

function evalBinop(op: string, left: BmmExpr, right: BmmExpr, ctx: unknown): Val {
  if (op === "implies") {
    const l = evalExpr(left, ctx);
    if (l === UNSUPPORTED || typeof l !== "boolean") return UNSUPPORTED;
    if (!l) return true;
    const r = evalExpr(right, ctx);
    return typeof r === "boolean" ? r : UNSUPPORTED;
  }
  if (op === "and" || op === "and then") {
    const l = evalExpr(left, ctx);
    if (l === UNSUPPORTED || typeof l !== "boolean") return UNSUPPORTED;
    if (!l) return false;
    const r = evalExpr(right, ctx);
    return typeof r === "boolean" ? r : UNSUPPORTED;
  }
  if (op === "or") {
    const l = evalExpr(left, ctx);
    if (l === UNSUPPORTED || typeof l !== "boolean") return UNSUPPORTED;
    if (l) return true;
    const r = evalExpr(right, ctx);
    return typeof r === "boolean" ? r : UNSUPPORTED;
  }
  const l = evalExpr(left, ctx);
  const r = evalExpr(right, ctx);
  if (l === UNSUPPORTED || r === UNSUPPORTED) return UNSUPPORTED;
  if (op === "xor") {
    if (typeof l !== "boolean" || typeof r !== "boolean") return UNSUPPORTED;
    return l !== r;
  }
  if (op === "=") return valuesEqual(l, r);
  if (op === "/=") return !valuesEqual(l, r);
  if (typeof l === "number" && typeof r === "number") {
    if (op === "<") return l < r;
    if (op === ">") return l > r;
    if (op === "<=") return l <= r;
    if (op === ">=") return l >= r;
    if (op === "+") return l + r;
    if (op === "-") return l - r;
    if (op === "*") return l * r;
    if (op === "/") return r === 0 ? UNSUPPORTED : l / r;
  }
  return UNSUPPORTED;
}

function evalCall(
  expr: { t: "call"; x: BmmExpr; args: BmmExpr[] },
  ctx: unknown,
): Val {
  if (expr.x.t === "name") {
    if (expr.x.v === "is_null" && expr.args.length === 0) {
      return isNullValue(ctx);
    }
    if (expr.x.v === "terminology" && expr.args.length === 1) {
      const id = evalExpr(expr.args[0], ctx);
      if (id === UNSUPPORTED) return UNSUPPORTED;
      return { kind: "terminology", id: String(id) };
    }
    if (expr.x.v === "code_set" && expr.args.length === 1) {
      const id = evalExpr(expr.args[0], ctx);
      if (id === UNSUPPORTED) return UNSUPPORTED;
      return { kind: "code_set", id: String(id) };
    }
    // TERM_MAPPING.Match_valid: is_valid_match_code(match).
    // BMM postcondition: Result = c is '>', '=', '<' or '?'.
    // A plain JSON instance has no method, so the call used to stay unknown
    // and '~' was accepted.
    if (expr.x.v === "is_valid_match_code" && expr.args.length === 1) {
      const code = evalExpr(expr.args[0], ctx);
      if (code === UNSUPPORTED) return UNSUPPORTED;
      return isValidMatchCode(code);
    }
    return UNSUPPORTED;
  }
  if (expr.x.t === "member") {
    const receiver = evalExpr(expr.x.x, ctx);
    const args: Val[] = [];
    for (const arg of expr.args) {
      const value = evalExpr(arg, ctx);
      if (value === UNSUPPORTED) return UNSUPPORTED;
      args.push(value);
    }
    return evalMember(receiver, expr.x.name, args, ctx);
  }
  return UNSUPPORTED;
}

function evalName(name: string, ctx: unknown): Val {
  if (name in BMM_CONSTANTS) return BMM_CONSTANTS[name];
  if (name === "is_null") return isNullValue(ctx);
  if (ctx && typeof ctx === "object" && name in (ctx as object)) {
    return (ctx as Record<string, unknown>)[name];
  }
  // An attribute that is not on the instance is Void.
  return null;
}

function evalMember(
  receiver: Val,
  name: string,
  args: Val[] | undefined,
  _ctx: unknown,
): Val {
  if (receiver === UNSUPPORTED) return UNSUPPORTED;
  if (name === "is_empty") {
    if (isVoid(receiver)) return UNSUPPORTED;
    if (typeof receiver === "string") return receiver.length === 0;
    if (Array.isArray(receiver)) return receiver.length === 0;
    return UNSUPPORTED;
  }
  if (name === "is_null" && !args?.length) return isNullValue(receiver);
  if (name === "is_equal" && args?.length === 1) {
    return valuesEqual(receiver, args[0]);
  }
  if (
    isService(receiver, "terminology") && name === "has_code_for_group_id" &&
    args?.length === 2
  ) {
    return hasGroupCode(String(args[0]), args[1]);
  }
  if (
    isService(receiver, "code_set") && name === "has_code" && args?.length === 1
  ) {
    return hasCodeSetCode(receiver.id, args[0]);
  }
  if (isVoid(receiver)) return UNSUPPORTED;
  if (typeof receiver === "object" && receiver && name in receiver) {
    const prop = (receiver as Record<string, unknown>)[name];
    if (typeof prop === "function") return UNSUPPORTED;
    if (args) return UNSUPPORTED;
    return prop;
  }
  return UNSUPPORTED;
}

function isNullValue(receiver: unknown): Val {
  if (isVoid(receiver)) return true;
  if (typeof receiver !== "object") return UNSUPPORTED;
  const rec = receiver as {
    is_null?: () => { value?: boolean } | boolean;
    value?: unknown;
  };
  if (typeof rec.is_null === "function") {
    const result = rec.is_null();
    if (typeof result === "boolean") return result;
    if (result && typeof result === "object" && "value" in result) {
      return result.value === true;
    }
  }
  // Absent value is Void, which is what ELEMENT.is_null() means.
  return isVoid(rec.value);
}

function hasGroupCode(groupName: string, codeValue: unknown): Val {
  const code = codeStringOf(codeValue);
  if (!code) return UNSUPPORTED;
  const service = OpenEHRTerminologyService.getInstance();
  const groupId = service.getGroupIdByName(groupName) ?? groupName;
  const codes = service.getCodesForGroup(groupId);
  if (codes.length === 0) return UNSUPPORTED;
  return codes.includes(code);
}

function hasCodeSetCode(codeSetId: string, codeValue: unknown): Val {
  const code = codeStringOf(codeValue);
  if (!code) return UNSUPPORTED;
  const service = OpenEHRTerminologyService.getInstance();
  const byId = service.getCodeSet(codeSetId);
  const byName = byId ?? findCodeSetByName(service, codeSetId);
  if (!byName || byName.codes.length === 0) return UNSUPPORTED;
  return byName.codes.some((entry) => entry.code === code);
}

function findCodeSetByName(
  service: OpenEHRTerminologyService,
  name: string,
) {
  const wanted = name.toLowerCase();
  for (const id of service.getCodeSetIdentifiers()) {
    const set = service.getCodeSet(id);
    if (set && (set.name.toLowerCase() === wanted || set.openehr_id === name)) {
      return set;
    }
  }
  return undefined;
}

/** openEHR TERM_MAPPING match codes (ISO 2788/5964 plus '?'). */
const VALID_MATCH_CODES = new Set([">", "=", "<", "?"]);

function isValidMatchCode(code: unknown): boolean {
  const text = matchCodeText(code);
  return text !== undefined && VALID_MATCH_CODES.has(text);
}

function matchCodeText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "value" in value) {
    const inner = (value as { value?: unknown }).value;
    if (typeof inner === "string") return inner;
  }
  return undefined;
}

function codeStringOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (!value || typeof value !== "object") return undefined;
  const rec = value as Record<string, unknown>;
  if (typeof rec.code_string === "string") return rec.code_string;
  if (typeof rec.codeString === "string") return rec.codeString;
  if (rec.defining_code) return codeStringOf(rec.defining_code);
  return undefined;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (isVoid(left) && isVoid(right)) return true;
  if (isVoid(left) || isVoid(right)) return false;
  if (typeof left === "boolean" || typeof right === "boolean") {
    return left === right;
  }
  if (typeof left === "number" || typeof right === "number") {
    return left === right;
  }
  if (typeof left === "string" || typeof right === "string") {
    return left === right;
  }
  return false;
}

function isVoid(value: unknown): boolean {
  return value === null || value === undefined;
}

function isService(
  value: unknown,
  kind: "terminology" | "code_set",
): value is { kind: "terminology" | "code_set"; id: string } {
  return !!value && typeof value === "object" &&
    (value as { kind?: string }).kind === kind;
}
