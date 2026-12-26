/**
 * Minimal SMT-LIB 2.6 S-expression parser for `(get-value ...)` and
 * `(get-unsat-core)` outputs from Z3 5.3.2.
 *
 * Pure TypeScript, zero WASM dependency.
 */

export type SExpr =
  | { kind: "atom"; value: string }
  | { kind: "string"; value: string }
  | { kind: "list"; items: SExpr[] };

export type SmtDecodedValue = boolean | number | string | null;
export type SmtValueMap = Map<string, SmtDecodedValue>;

/** Parse all top-level S-expressions from solver stdout. */
export function parseSmtSExprs(input: string): SExpr[] {
  const out: SExpr[] = [];
  let i = 0;
  const len = input.length;

  const skipWs = () => {
    while (i < len) {
      const c = input[i];
      if (/\s/.test(c)) {
        i++;
      } else if (c === ";") {
        while (i < len && input[i] !== "\n") i++;
      } else {
        break;
      }
    }
  };

  const readString = (): SExpr => {
    i++; // opening quote
    let s = "";
    while (i < len) {
      const c = input[i++];
      if (c === '"') {
        if (input[i] === '"') {
          s += '"';
          i++;
          continue;
        }
        return { kind: "string", value: s };
      }
      if (c === "\\" && input.startsWith("u{", i)) {
        const close = input.indexOf("}", i + 2);
        if (close > i + 2) {
          const hex = input.slice(i + 2, close);
          const cp = parseInt(hex, 16);
          if (Number.isFinite(cp)) {
            s += String.fromCodePoint(cp);
            i = close + 1;
            continue;
          }
        }
      }
      s += c;
    }
    return { kind: "string", value: s };
  };

  const readOne = (): SExpr | undefined => {
    skipWs();
    if (i >= len) return undefined;
    const c = input[i];
    if (c === "(") {
      i++;
      const items: SExpr[] = [];
      while (true) {
        skipWs();
        if (i >= len) break;
        if (input[i] === ")") {
          i++;
          break;
        }
        const child = readOne();
        if (!child) break;
        items.push(child);
      }
      return { kind: "list", items };
    }
    if (c === ")") {
      i++;
      return undefined;
    }
    if (c === '"') return readString();
    if (c === "|") {
      i++;
      const end = input.indexOf("|", i);
      if (end < 0) {
        const val = input.slice(i);
        i = len;
        return { kind: "atom", value: val };
      }
      const val = input.slice(i, end);
      i = end + 1;
      return { kind: "atom", value: val };
    }
    const start = i;
    while (i < len && !/[\s()";]/.test(input[i])) i++;
    return { kind: "atom", value: input.slice(start, i) };
  };

  while (true) {
    const expr = readOne();
    if (!expr) break;
    out.push(expr);
  }
  return out;
}

/** Decode an SMT-LIB value S-expression (`true`, `(- 7)`, `(- (/ 3.0 2.0))`, `"hi"`). */
export function decodeSmtValue(expr: SExpr): SmtDecodedValue {
  if (expr.kind === "string") return expr.value;
  if (expr.kind === "atom") {
    if (expr.value === "true") return true;
    if (expr.value === "false") return false;
    if (/^\d+(?:\.\d+)?$/.test(expr.value)) return Number(expr.value);
    return expr.value;
  }
  const items = expr.items;
  if (items.length === 2 && items[0].kind === "atom" && items[0].value === "-") {
    const inner = decodeSmtValue(items[1]);
    return typeof inner === "number" ? -inner : null;
  }
  if (
    items.length === 3 &&
    items[0].kind === "atom" &&
    items[0].value === "/"
  ) {
    const num = decodeSmtValue(items[1]);
    const den = decodeSmtValue(items[2]);
    if (typeof num === "number" && typeof den === "number" && den !== 0) {
      return num / den;
    }
    return null;
  }
  return null;
}

/** Parse `(get-value (...))` output block into a `Map<symbol, value>`. */
export function parseGetValueOutput(blockText: string): SmtValueMap {
  const map: SmtValueMap = new Map();
  const exprs = parseSmtSExprs(blockText);
  // Find the last list of (symbol value) pairs (ignoring leading `sat` atom)
  for (let i = exprs.length - 1; i >= 0; i--) {
    const e = exprs[i];
    if (e.kind !== "list") continue;
    if (
      e.items.length > 0 &&
      e.items[0].kind === "atom" &&
      e.items[0].value === "error"
    ) {
      continue;
    }
    let looksLikeBindings = true;
    for (const pair of e.items) {
      if (pair.kind !== "list" || pair.items.length !== 2 || pair.items[0].kind !== "atom") {
        looksLikeBindings = false;
        break;
      }
    }
    if (!looksLikeBindings) continue;
    for (const pair of e.items) {
      if (pair.kind === "list" && pair.items.length === 2 && pair.items[0].kind === "atom") {
        map.set(pair.items[0].value, decodeSmtValue(pair.items[1]));
      }
    }
    break;
  }
  return map;
}

/** Parse `(get-unsat-core)` output block into an ordered array of named assertion labels. */
export function parseUnsatCoreOutput(blockText: string): string[] {
  const exprs = parseSmtSExprs(blockText);
  for (let i = exprs.length - 1; i >= 0; i--) {
    const e = exprs[i];
    if (e.kind !== "list") continue;
    if (
      e.items.length > 0 &&
      e.items[0].kind === "atom" &&
      e.items[0].value === "error"
    ) {
      continue;
    }
    if (e.items.every((item) => item.kind === "atom")) {
      return e.items.map((item) => (item as { kind: "atom"; value: string }).value);
    }
  }
  return [];
}
