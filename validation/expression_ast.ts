/**
 * Shared typed AST and recursive-descent parsers for openEHR expression languages:
 *
 * 1. **BEOM / ADL2 `rules` assertions** (`parseRuleStatement`, `parseRuleExpression`)
 * 2. **BMM class invariant expressions** (`parseBmmExpression`, `inspectBmmExpressionSupport`)
 *
 * Zero dependencies so both runtime validators (`validation/invariant_evaluator.ts`,
 * `validation/bmm_invariant_eval.ts`) and the pure-TS SMT-LIB2 compiler
 * (`verification/smt/`) share the exact same syntax tree without pulling
 * `verification/` into `mod.ts`.
 */

// ---------------------------------------------------------------------------
// 1. BEOM / ADL2 Rules AST
// ---------------------------------------------------------------------------

export type RuleComparisonOp =
  | "="
  | "/="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "member_of"
  | "matches";

export type RuleBinaryOp =
  | "implies"
  | "or"
  | "xor"
  | "and"
  | RuleComparisonOp
  | "+"
  | "-"
  | "*"
  | "/";

export type RuleUnaryOp = "not" | "exists" | "-" | "+";

export type RuleExpr =
  | { kind: "int"; value: number }
  | { kind: "real"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "string"; value: string }
  | { kind: "code"; value: string }
  | { kind: "var"; name: string; subPath?: string }
  | { kind: "path"; path: string }
  | { kind: "list"; items: RuleExpr[] }
  | { kind: "unary"; op: RuleUnaryOp; operand: RuleExpr }
  | { kind: "binary"; op: RuleBinaryOp; left: RuleExpr; right: RuleExpr }
  | {
    kind: "quantified";
    quantifier: "for_all" | "there_exists";
    bindingVar?: string;
    collection: RuleExpr;
    body: RuleExpr;
  };

export type RuleStatement =
  | {
    kind: "var_decl";
    name: string;
    declaredType?: string;
    initializer: RuleExpr;
    raw: string;
  }
  | {
    kind: "assertion";
    tag?: string;
    expression: RuleExpr;
    raw: string;
  };

export type RuleParseResult =
  | { ok: true; statement: RuleStatement }
  | { ok: false; reason: string; raw: string };

export type RuleExprParseResult =
  | { ok: true; expr: RuleExpr }
  | { ok: false; reason: string; raw: string };

const RULE_KEYWORDS = new Set([
  "for_all",
  "there_exists",
  "in",
  "implies",
  "or",
  "xor",
  "and",
  "not",
  "exists",
  "member_of",
  "matches",
  "true",
  "false",
]);

const RULE_TYPE_NAMES = new Set([
  "Integer",
  "Real",
  "Boolean",
  "String",
  "Object_ref",
  "Date",
  "Time",
  "Date_time",
  "Duration",
]);

type RuleToken =
  | { k: "num"; raw: string; isReal: boolean; value: number }
  | { k: "str"; value: string }
  | { k: "code"; value: string }
  | { k: "var"; name: string; subPath?: string }
  | { k: "path"; path: string }
  | { k: "id"; value: string }
  | { k: "kw"; value: string }
  | { k: "op"; value: string }
  | { k: "punct"; value: string }
  | { k: "eof" };

function isIdentStart(c: string): boolean {
  return /[A-Za-z_]/.test(c);
}

function isIdentCont(c: string): boolean {
  return /[A-Za-z0-9_]/.test(c);
}

/**
 * Scan an ADL path starting at `start` (which points at `/` or an identifier
 * followed by `[` or `/`). Respects balanced `[...]` predicates.
 */
function scanPath(src: string, start: number): { path: string; end: number } {
  let i = start;
  let bracket = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "[") {
      bracket++;
      i++;
      continue;
    }
    if (c === "]") {
      if (bracket > 0) bracket--;
      i++;
      continue;
    }
    if (bracket > 0) {
      i++;
      continue;
    }
    if (/[A-Za-z0-9_.\-/]/.test(c)) {
      if (c === "/" && (src[i + 1] === "=" || src[i + 1] === " ")) {
        break;
      }
      if (c === "-" && !/[A-Za-z0-9_]/.test(src[i - 1] ?? "")) {
        break;
      }
      if (c === "-" && /\s/.test(src[i + 1] ?? "")) {
        break;
      }
      i++;
      continue;
    }
    break;
  }
  // Avoid trailing bare operator chars like "-" if followed by space/EOF
  while (i > start && src[i - 1] === "-") i--;
  return { path: src.slice(start, i), end: i };
}

function tokenizeRule(src: string): RuleToken[] {
  const tokens: RuleToken[] = [];
  let i = 0;

  const prevCanEndPrimary = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return false;
    return prev.k === "num" ||
      prev.k === "str" ||
      prev.k === "code" ||
      prev.k === "var" ||
      prev.k === "path" ||
      prev.k === "id" ||
      (prev.k === "kw" && (prev.value === "true" || prev.value === "false")) ||
      (prev.k === "punct" && (prev.value === ")" || prev.value === "]"));
  };

  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // Line comments in ADL rules
    if (c === "-" && src[i + 1] === "-") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }

    // String literals
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      let s = "";
      while (i < src.length && src[i] !== quote) {
        if (src[i] === "\\" && i + 1 < src.length) {
          i++;
          const esc = src[i];
          s += esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "r" ? "\r" : esc;
        } else {
          s += src[i];
        }
        i++;
      }
      if (i >= src.length) throw new Error(`Unterminated string literal`);
      i++;
      tokens.push({ k: "str", value: s });
      continue;
    }

    // Bracketed code literal `[at0004]`, `[local::at0004]`, `[id5]`
    if (c === "[" && !prevCanEndPrimary()) {
      const close = src.indexOf("]", i + 1);
      if (close > i + 1) {
        const inner = src.slice(i + 1, close).trim();
        if (/^(?:[A-Za-z0-9_.\-]+::)?(?:at|id|ac)\d+(?:\.\d+)*$/.test(inner)) {
          tokens.push({ k: "code", value: inner });
          i = close + 1;
          continue;
        }
      }
    }

    // Variable reference `$var` or `$var/sub/path`
    if (c === "$") {
      i++;
      const start = i;
      while (i < src.length && isIdentCont(src[i])) i++;
      if (i === start) throw new Error("Expected variable name after '$'");
      const name = `$${src.slice(start, i)}`;
      let subPath: string | undefined;
      if (src[i] === "/" && src[i + 1] !== "=" && !/\s/.test(src[i + 1] ?? " ")) {
        const scanned = scanPath(src, i);
        subPath = scanned.path;
        i = scanned.end;
      }
      tokens.push({ k: "var", name, ...(subPath ? { subPath } : {}) });
      continue;
    }

    // Multi-char operators
    if (src.startsWith(":=", i)) {
      tokens.push({ k: "op", value: ":=" });
      i += 2;
      continue;
    }
    if (src.startsWith("/=", i) || src.startsWith("!=", i)) {
      tokens.push({ k: "op", value: src.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (src.startsWith("<=", i) || src.startsWith(">=", i)) {
      tokens.push({ k: "op", value: src.slice(i, i + 2) });
      i += 2;
      continue;
    }

    // Slash: division when following a primary expression; path start otherwise
    if (c === "/") {
      if (prevCanEndPrimary()) {
        tokens.push({ k: "op", value: "/" });
        i++;
        continue;
      }
      const scanned = scanPath(src, i);
      if (scanned.path === "/") {
        throw new Error("Expected path segment after '/'");
      }
      tokens.push({ k: "path", path: scanned.path });
      i = scanned.end;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(c)) {
      const start = i;
      while (i < src.length && /[0-9]/.test(src[i])) i++;
      let isReal = false;
      if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
        isReal = true;
        i++;
        while (i < src.length && /[0-9]/.test(src[i])) i++;
      }
      if ((src[i] === "e" || src[i] === "E") && /[0-9+\-]/.test(src[i + 1] ?? "")) {
        isReal = true;
        i++;
        if (src[i] === "+" || src[i] === "-") i++;
        while (i < src.length && /[0-9]/.test(src[i])) i++;
      }
      const raw = src.slice(start, i);
      tokens.push({ k: "num", raw, isReal, value: Number(raw) });
      continue;
    }

    // Single-char operators & punctuation
    if ("=<>+-*".includes(c)) {
      tokens.push({ k: "op", value: c });
      i++;
      continue;
    }
    if ("(),:{}".includes(c)) {
      tokens.push({ k: "punct", value: c });
      i++;
      continue;
    }
    if (c === "[" || c === "]") {
      tokens.push({ k: "punct", value: c });
      i++;
      continue;
    }

    // Identifiers, keywords, or relative paths (e.g. `data[id2]/value/magnitude`)
    if (isIdentStart(c)) {
      const start = i;
      while (i < src.length && isIdentCont(src[i])) i++;
      const word = src.slice(start, i);
      const lower = word.toLowerCase();

      if (RULE_KEYWORDS.has(lower) && src[i] !== "[" && src[i] !== "/") {
        tokens.push({ k: "kw", value: lower });
        continue;
      }

      // Relative ADL path immediately attached to `[` or `/` (no space)
      if (src[i] === "[" || (src[i] === "/" && src[i + 1] !== "=" && !/\s/.test(src[i + 1] ?? " "))) {
        const scanned = scanPath(src, start);
        tokens.push({ k: "path", path: scanned.path });
        i = scanned.end;
        continue;
      }

      tokens.push({ k: "id", value: word });
      continue;
    }

    throw new Error(`Unexpected character '${c}' in rule expression`);
  }

  tokens.push({ k: "eof" });
  return tokens;
}

class RuleExprParser {
  private i = 0;
  constructor(private readonly tokens: RuleToken[]) {}

  atEnd(): boolean {
    return this.peek().k === "eof";
  }

  peek(offset = 0): RuleToken {
    return this.tokens[this.i + offset] ?? { k: "eof" };
  }

  private advance(): RuleToken {
    const t = this.peek();
    this.i++;
    return t;
  }

  private eatKw(kw: string): boolean {
    const t = this.peek();
    if (t.k === "kw" && t.value === kw) {
      this.i++;
      return true;
    }
    return false;
  }

  private eatOp(op: string): boolean {
    const t = this.peek();
    if (t.k === "op" && t.value === op) {
      this.i++;
      return true;
    }
    return false;
  }

  private eatPunct(p: string): boolean {
    const t = this.peek();
    if (t.k === "punct" && t.value === p) {
      this.i++;
      return true;
    }
    return false;
  }

  private expectPunct(p: string): void {
    if (!this.eatPunct(p)) {
      throw new Error(`Expected '${p}' in rule expression`);
    }
  }

  parseExpr(): RuleExpr {
    return this.parseQuantified();
  }

  private parseQuantified(): RuleExpr {
    const t = this.peek();
    if (t.k === "kw" && (t.value === "for_all" || t.value === "there_exists")) {
      const quantifier = t.value;
      this.advance();

      let bindingVar: string | undefined;
      const next1 = this.peek(1);
      if (this.peek().k === "var" && next1.k === "kw" && next1.value === "in") {
        const vTok = this.advance() as { k: "var"; name: string };
        bindingVar = vTok.name;
        this.advance(); // consume 'in'
      }

      const collection = this.parsePrimaryOrPath();
      if (!this.eatKw("implies") && !this.eatPunct(":")) {
        throw new Error(`Expected 'implies' or ':' in ${quantifier} expression`);
      }
      const body = this.parseExpr();
      return {
        kind: "quantified",
        quantifier,
        ...(bindingVar ? { bindingVar } : {}),
        collection,
        body,
      };
    }
    return this.parseImplies();
  }

  private parseImplies(): RuleExpr {
    const left = this.parseOrXor();
    if (this.eatKw("implies")) {
      const right = this.parseImplies(); // right-associative
      return { kind: "binary", op: "implies", left, right };
    }
    return left;
  }

  private parseOrXor(): RuleExpr {
    let left = this.parseAnd();
    while (true) {
      if (this.eatKw("or")) {
        left = { kind: "binary", op: "or", left, right: this.parseAnd() };
      } else if (this.eatKw("xor")) {
        left = { kind: "binary", op: "xor", left, right: this.parseAnd() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseAnd(): RuleExpr {
    let left = this.parseNot();
    while (this.eatKw("and")) {
      left = { kind: "binary", op: "and", left, right: this.parseNot() };
    }
    return left;
  }

  private parseNot(): RuleExpr {
    if (this.eatKw("not")) {
      return { kind: "unary", op: "not", operand: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): RuleExpr {
    const left = this.parseAdditive();
    const t = this.peek();
    if (
      t.k === "op" &&
      (t.value === "=" || t.value === "/=" || t.value === "!=" ||
        t.value === "<" || t.value === "<=" || t.value === ">" ||
        t.value === ">=")
    ) {
      const op = t.value as RuleComparisonOp;
      this.advance();
      return { kind: "binary", op, left, right: this.parseAdditive() };
    }
    if (t.k === "kw" && (t.value === "member_of" || t.value === "matches")) {
      const op = t.value as RuleComparisonOp;
      this.advance();
      return { kind: "binary", op, left, right: this.parseAdditive() };
    }
    return left;
  }

  private parseAdditive(): RuleExpr {
    let left = this.parseMultiplicative();
    while (true) {
      if (this.eatOp("+")) {
        left = { kind: "binary", op: "+", left, right: this.parseMultiplicative() };
      } else if (this.eatOp("-")) {
        left = { kind: "binary", op: "-", left, right: this.parseMultiplicative() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): RuleExpr {
    let left = this.parseUnary();
    while (true) {
      if (this.eatOp("*")) {
        left = { kind: "binary", op: "*", left, right: this.parseUnary() };
      } else if (this.eatOp("/")) {
        left = { kind: "binary", op: "/", left, right: this.parseUnary() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): RuleExpr {
    if (this.eatOp("-")) {
      const operand = this.parseUnary();
      if (operand.kind === "int") return { kind: "int", value: -operand.value };
      if (operand.kind === "real") return { kind: "real", value: -operand.value };
      return { kind: "unary", op: "-", operand };
    }
    if (this.eatOp("+")) {
      return { kind: "unary", op: "+", operand: this.parseUnary() };
    }
    if (this.eatKw("exists")) {
      return { kind: "unary", op: "exists", operand: this.parsePrimaryOrPath() };
    }
    return this.parsePrimaryOrPath();
  }

  private parsePrimaryOrPath(): RuleExpr {
    const t = this.peek();
    if (t.k === "num") {
      this.advance();
      return t.isReal
        ? { kind: "real", value: t.value }
        : { kind: "int", value: t.value };
    }
    if (t.k === "str") {
      this.advance();
      return { kind: "string", value: t.value };
    }
    if (t.k === "code") {
      this.advance();
      return { kind: "code", value: t.value };
    }
    if (t.k === "kw" && (t.value === "true" || t.value === "false")) {
      this.advance();
      return { kind: "bool", value: t.value === "true" };
    }
    if (t.k === "var") {
      this.advance();
      return {
        kind: "var",
        name: t.name,
        ...(t.subPath ? { subPath: t.subPath } : {}),
      };
    }
    if (t.k === "path") {
      this.advance();
      return { kind: "path", path: t.path };
    }
    if (t.k === "id") {
      this.advance();
      // Bare identifier in a rule acts as a relative path segment (e.g., `magnitude`)
      return { kind: "path", path: t.value };
    }
    if (this.eatPunct("(")) {
      const inner = this.parseExpr();
      this.expectPunct(")");
      return inner;
    }
    if (this.eatPunct("{")) {
      const items: RuleExpr[] = [];
      if (!this.eatPunct("}")) {
        items.push(this.parseExpr());
        while (this.eatPunct(",")) {
          const next = this.peek();
          if (next.k === "punct" && next.value === "}") break;
          items.push(this.parseExpr());
        }
        this.expectPunct("}");
      }
      return { kind: "list", items };
    }
    throw new Error(`Unexpected token '${t.k}' in rule expression`);
  }
}

/** Parse a BEOM rule expression (no tag or variable declaration prefix). */
export function parseRuleExpression(text: string): RuleExprParseResult {
  const raw = text.trim();
  if (!raw) return { ok: false, reason: "Empty rule expression", raw };
  try {
    const parser = new RuleExprParser(tokenizeRule(raw));
    const expr = parser.parseExpr();
    if (!parser.atEnd()) {
      return {
        ok: false,
        reason: `Unexpected trailing token '${parser.peek().k}'`,
        raw,
      };
    }
    return { ok: true, expr };
  } catch (e) {
    return {
      ok: false,
      reason: e instanceof Error ? e.message : String(e),
      raw,
    };
  }
}

/** Parse a full BEOM rule statement (`$v: Type := expr`, `$v := expr`, or `[Tag:] expr`). */
export function parseRuleStatement(
  text: string,
  explicitTag?: string,
): RuleParseResult {
  const raw = text.trim();
  if (!raw) return { ok: false, reason: "Empty rule statement", raw };

  const typedDecl = /^\$([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w.]*)\s*:=\s*(.+)$/is
    .exec(raw);
  if (typedDecl) {
    const init = parseRuleExpression(typedDecl[3]);
    if (!init.ok) return init;
    return {
      ok: true,
      statement: {
        kind: "var_decl",
        name: `$${typedDecl[1]}`,
        declaredType: typedDecl[2],
        initializer: init.expr,
        raw,
      },
    };
  }

  const untypedDecl = /^\$([A-Za-z_]\w*)\s*:=\s*(.+)$/is.exec(raw);
  if (untypedDecl) {
    const init = parseRuleExpression(untypedDecl[2]);
    if (!init.ok) return init;
    return {
      ok: true,
      statement: {
        kind: "var_decl",
        name: `$${untypedDecl[1]}`,
        initializer: init.expr,
        raw,
      },
    };
  }

  let tag = explicitTag;
  let exprText = raw;
  if (!tag) {
    const tagged = /^([A-Za-z_][\w]*)\s*:\s*(.+)$/is.exec(raw);
    if (
      tagged &&
      !RULE_TYPE_NAMES.has(tagged[1]) &&
      tagged[1].toLowerCase() !== "for_all" &&
      tagged[1].toLowerCase() !== "there_exists"
    ) {
      tag = tagged[1];
      exprText = tagged[2].trim();
    }
  }

  const parsed = parseRuleExpression(exprText);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    statement: {
      kind: "assertion",
      ...(tag ? { tag } : {}),
      expression: parsed.expr,
      raw,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. BMM Class Invariant Expression AST
// ---------------------------------------------------------------------------

export type BmmExpr =
  | { t: "void" }
  | { t: "bool"; v: boolean }
  | { t: "str"; v: string }
  | { t: "num"; v: number }
  | { t: "name"; v: string }
  | { t: "not"; x: BmmExpr }
  | { t: "neg"; x: BmmExpr }
  | { t: "binop"; op: string; l: BmmExpr; r: BmmExpr }
  | { t: "member"; x: BmmExpr; name: string }
  | { t: "call"; x: BmmExpr; args: BmmExpr[] };

export type BmmSupportResult =
  | { supported: true; ast: BmmExpr }
  | { supported: false; reason: string };

type BmmToken =
  | { k: "id"; v: string }
  | { k: "str"; v: string }
  | { k: "num"; v: number }
  | { k: "op"; v: string }
  | { k: "punct"; v: string }
  | { k: "eof" };

function tokenizeBmm(text: string): BmmToken[] {
  const tokens: BmmToken[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (
      c === '"' || c === "“" || c === "”" || c === "'" || c === "‘" || c === "’"
    ) {
      const end = c === "“" ? "”" : c === "‘" ? "’" : c;
      i++;
      let s = "";
      while (i < text.length && text[i] !== end) {
        s += text[i];
        i++;
      }
      i++;
      tokens.push({ k: "str", v: s });
      continue;
    }
    if (/[0-9]/.test(c)) {
      let s = "";
      while (i < text.length && /[0-9.]/.test(text[i])) {
        s += text[i];
        i++;
      }
      tokens.push({ k: "num", v: Number(s) });
      continue;
    }
    if (c === "/" && text[i + 1] === "=") {
      tokens.push({ k: "op", v: "/=" });
      i += 2;
      continue;
    }
    if ((c === "<" || c === ">") && text[i + 1] === "=") {
      tokens.push({ k: "op", v: c + "=" });
      i += 2;
      continue;
    }
    if ("=<>+-*/".includes(c)) {
      tokens.push({ k: "op", v: c });
      i++;
      continue;
    }
    if ("().,".includes(c)) {
      tokens.push({ k: "punct", v: c });
      i++;
      continue;
    }
    if (isIdentStart(c)) {
      let s = "";
      while (i < text.length && isIdentCont(text[i])) {
        s += text[i];
        i++;
      }
      if (s === "and") {
        const rest = text.slice(i).match(/^\s+then\b/);
        if (rest) {
          tokens.push({ k: "op", v: "and then" });
          i += rest[0].length;
          continue;
        }
      }
      if (["and", "or", "xor", "not", "implies"].includes(s)) {
        tokens.push({ k: "op", v: s });
      } else {
        tokens.push({ k: "id", v: s });
      }
      continue;
    }
    throw new Error(`Unsupported character '${c}' in BMM expression`);
  }
  tokens.push({ k: "eof" });
  return tokens;
}

class BmmParser {
  private i = 0;
  constructor(private readonly tokens: BmmToken[]) {}

  atEnd(): boolean {
    return this.peek().k === "eof";
  }

  peek(): BmmToken {
    return this.tokens[this.i] ?? { k: "eof" };
  }

  parseImplies(): BmmExpr {
    let left = this.parseXor();
    while (this.eatOp("implies")) {
      left = { t: "binop", op: "implies", l: left, r: this.parseXor() };
    }
    return left;
  }

  parseXor(): BmmExpr {
    let left = this.parseOr();
    while (this.eatOp("xor")) {
      left = { t: "binop", op: "xor", l: left, r: this.parseOr() };
    }
    return left;
  }

  parseOr(): BmmExpr {
    let left = this.parseAnd();
    while (this.eatOp("or")) {
      left = { t: "binop", op: "or", l: left, r: this.parseAnd() };
    }
    return left;
  }

  parseAnd(): BmmExpr {
    let left = this.parseNot();
    while (this.peekOp("and") || this.peekOp("and then")) {
      const tok = this.tokens[this.i];
      if (tok.k !== "op") break;
      const op = tok.v;
      this.i++;
      left = { t: "binop", op, l: left, r: this.parseNot() };
    }
    return left;
  }

  parseNot(): BmmExpr {
    if (this.eatOp("not")) return { t: "not", x: this.parseNot() };
    return this.parseCmp();
  }

  parseCmp(): BmmExpr {
    let left = this.parseAdd();
    const peeked = this.peek();
    const op = peeked.k === "op" ? peeked.v : "";
    if (["=", "/=", "<", ">", "<=", ">="].includes(op)) {
      this.i++;
      left = { t: "binop", op, l: left, r: this.parseAdd() };
    }
    return left;
  }

  parseAdd(): BmmExpr {
    let left = this.parseMul();
    while (this.peekOp("+") || this.peekOp("-")) {
      const tok = this.tokens[this.i] as { k: "op"; v: string };
      this.i++;
      left = { t: "binop", op: tok.v, l: left, r: this.parseMul() };
    }
    return left;
  }

  parseMul(): BmmExpr {
    let left = this.parseNeg();
    while (this.peekOp("*") || this.peekOp("/")) {
      const tok = this.tokens[this.i] as { k: "op"; v: string };
      this.i++;
      left = { t: "binop", op: tok.v, l: left, r: this.parseNeg() };
    }
    return left;
  }

  parseNeg(): BmmExpr {
    if (this.eatOp("-")) return { t: "neg", x: this.parseNeg() };
    return this.parsePostfix();
  }

  parsePostfix(): BmmExpr {
    let expr = this.parsePrimary();
    while (true) {
      if (this.eatPunct(".")) {
        const name = this.expectId();
        if (this.eatPunct("(")) {
          expr = {
            t: "call",
            x: { t: "member", x: expr, name },
            args: this.parseArgs(),
          };
        } else {
          expr = { t: "member", x: expr, name };
        }
        continue;
      }
      if (this.eatPunct("(")) {
        expr = { t: "call", x: expr, args: this.parseArgs() };
        continue;
      }
      break;
    }
    return expr;
  }

  parsePrimary(): BmmExpr {
    const tok = this.peek();
    if (tok.k === "num") {
      this.i++;
      return { t: "num", v: tok.v };
    }
    if (tok.k === "str") {
      this.i++;
      return { t: "str", v: tok.v };
    }
    if (tok.k === "punct" && tok.v === "(") {
      this.i++;
      const inner = this.parseImplies();
      this.expectPunct(")");
      return inner;
    }
    if (tok.k === "id") {
      this.i++;
      if (tok.v === "Void" || tok.v === "void") return { t: "void" };
      if (tok.v === "True" || tok.v === "true") return { t: "bool", v: true };
      if (tok.v === "False" || tok.v === "false") {
        return { t: "bool", v: false };
      }
      return { t: "name", v: tok.v };
    }
    throw new Error(`Unexpected token '${tok.k}' in BMM expression`);
  }

  private parseArgs(): BmmExpr[] {
    const args: BmmExpr[] = [];
    if (this.eatPunct(")")) return args;
    args.push(this.parseImplies());
    while (this.eatPunct(",")) args.push(this.parseImplies());
    this.expectPunct(")");
    return args;
  }

  private peekOp(op: string): boolean {
    const tok = this.peek();
    return tok.k === "op" && tok.v === op;
  }

  private eatOp(op: string): boolean {
    if (!this.peekOp(op)) return false;
    this.i++;
    return true;
  }

  private eatPunct(v: string): boolean {
    const tok = this.peek();
    if (tok.k === "punct" && tok.v === v) {
      this.i++;
      return true;
    }
    return false;
  }

  private expectPunct(v: string): void {
    if (!this.eatPunct(v)) throw new Error(`Expected '${v}' in BMM expression`);
  }

  private expectId(): string {
    const tok = this.peek();
    if (tok.k !== "id") throw new Error("Expected identifier after '.'");
    this.i++;
    return tok.v;
  }
}

/**
 * Parse a BMM class invariant expression and report either its typed AST or an
 * explicit reason why it is outside the supported subset.
 */
export function inspectBmmExpressionSupport(
  expression: string,
): BmmSupportResult {
  const text = expression.trim();
  if (!text) return { supported: false, reason: "Empty expression" };
  try {
    const parser = new BmmParser(tokenizeBmm(text));
    const ast = parser.parseImplies();
    if (!parser.atEnd()) {
      return {
        supported: false,
        reason: `Unexpected trailing token '${parser.peek().k}'`,
      };
    }
    return { supported: true, ast };
  } catch (e) {
    return {
      supported: false,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}
