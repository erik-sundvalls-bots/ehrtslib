/**
 * Safe SMT-LIB 2.6 formatting and regular-expression translator (`RegLan`).
 *
 * Pure TypeScript, zero WASM dependency.
 */

export function smtStringLiteral(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === '"') {
      out += '""';
    } else if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else {
      const cp = value.codePointAt(i)!;
      if (cp > 0xffff) i++; // skip surrogate pair low unit
      out += `\\u{${cp.toString(16)}}`;
    }
  }
  out += '"';
  return out;
}

export function smtIntLiteral(value: number): string {
  const n = Math.trunc(value);
  if (!Number.isFinite(n)) return "0";
  return n < 0 ? `(- ${Math.abs(n)})` : String(n);
}

/**
 * Format a JS finite number as an exact SMT-LIB Real literal (never scientific
 * notation like `1e-7`, which SMT-LIB 2.6 rejects).
 */
export function smtRealLiteral(value: number): string {
  if (!Number.isFinite(value)) return "0.0";
  if (Object.is(value, -0)) return "0.0";
  const neg = value < 0;
  const abs = Math.abs(value);
  let s = String(abs);
  if (s.includes("e") || s.includes("E")) {
    const [mantissa, expStr] = s.split(/[eE]/);
    const exp = Number(expStr);
    const [intPart, fracPart = ""] = mantissa.split(".");
    const digits = intPart + fracPart;
    const decPos = intPart.length + exp;
    if (decPos <= 0) {
      s = `0.${"0".repeat(-decPos)}${digits}`;
    } else if (decPos >= digits.length) {
      s = `${digits}${"0".repeat(decPos - digits.length)}.0`;
    } else {
      s = `${digits.slice(0, decPos)}.${digits.slice(decPos)}`;
    }
  } else if (!s.includes(".")) {
    s = `${s}.0`;
  }
  return neg ? `(- ${s})` : s;
}

export interface RegexSmtResult {
  ok: true;
  smtRegLan: string;
}
export interface RegexSmtUnsupported {
  ok: false;
  reason: string;
}

/**
 * Translate a safe subset of JS/ADL regular expressions into an SMT-LIB 2.6
 * `RegLan` expression compatible with Z3 5.3.2 (`str.in_re`).
 *
 * Honors JS unanchored substring matching by wrapping with `(re.* re.allchar)`
 * unless anchored with `^` / `$`.
 */
export function translateRegexToSmtRegLan(
  pattern: string,
): RegexSmtResult | RegexSmtUnsupported {
  if (!pattern) return { ok: true, smtRegLan: "(re.* re.allchar)" };
  // Reject unsupported constructs explicitly rather than mis-encoding.
  if (/\(\?[=!<]/.test(pattern)) {
    return { ok: false, reason: "lookahead/lookbehind not supported in RegLan" };
  }
  if (/\\[1-9]/.test(pattern)) {
    return { ok: false, reason: "backreferences not supported in RegLan" };
  }
  if (/\\[bB]/.test(pattern)) {
    return { ok: false, reason: "word boundaries not supported in RegLan" };
  }

  let i = 0;
  let anchoredStart = false;
  let anchoredEnd = false;

  if (pattern.startsWith("^")) {
    anchoredStart = true;
    i = 1;
  }
  let end = pattern.length;
  if (end > i && pattern[end - 1] === "$" && !isEscaped(pattern, end - 1)) {
    anchoredEnd = true;
    end--;
  }

  const body = pattern.slice(i, end);
  const p = new RegexParser(body);
  let expr: string;
  try {
    expr = p.parseAlternation();
    if (!p.atEnd()) {
      return { ok: false, reason: `unexpected token at position ${p.pos}` };
    }
  } catch (e) {
    return {
      ok: false,
      reason: e instanceof Error ? e.message : String(e),
    };
  }

  const parts: string[] = [];
  if (!anchoredStart) parts.push("(re.* re.allchar)");
  parts.push(expr);
  if (!anchoredEnd) parts.push("(re.* re.allchar)");
  const full = parts.length === 1 ? parts[0] : `(re.++ ${parts.join(" ")})`;
  return { ok: true, smtRegLan: full };
}

function isEscaped(src: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && src[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

class RegexParser {
  pos = 0;
  constructor(private readonly src: string) {}

  atEnd(): boolean {
    return this.pos >= this.src.length;
  }

  private peek(): string {
    return this.src[this.pos] ?? "";
  }

  parseAlternation(): string {
    const branches: string[] = [this.parseSequence()];
    while (this.peek() === "|") {
      this.pos++;
      branches.push(this.parseSequence());
    }
    return branches.length === 1
      ? branches[0]
      : `(re.union ${branches.join(" ")})`;
  }

  private parseSequence(): string {
    const items: string[] = [];
    while (!this.atEnd() && this.peek() !== "|" && this.peek() !== ")") {
      items.push(this.parseQuantified());
    }
    if (items.length === 0) return '(str.to_re "")';
    return items.length === 1 ? items[0] : `(re.++ ${items.join(" ")})`;
  }

  private parseQuantified(): string {
    const atom = this.parseAtom();
    const ch = this.peek();
    if (ch === "*") {
      this.pos++;
      if (this.peek() === "?") this.pos++; // lazy modifier has same language
      return `(re.* ${atom})`;
    }
    if (ch === "+") {
      this.pos++;
      if (this.peek() === "?") this.pos++;
      return `(re.+ ${atom})`;
    }
    if (ch === "?") {
      this.pos++;
      if (this.peek() === "?") this.pos++;
      return `(re.opt ${atom})`;
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(this.src.slice(this.pos));
      if (m) {
        this.pos += m[0].length;
        if (this.peek() === "?") this.pos++;
        const min = Number(m[1]);
        if (min > 256) throw new Error(`quantifier bound ${min} too large`);
        if (m[2] === undefined) {
          return `((_ re.loop ${min} ${min}) ${atom})`;
        }
        if (m[2] === "") {
          if (min === 0) return `(re.* ${atom})`;
          return `(re.++ ((_ re.loop ${min} ${min}) ${atom}) (re.* ${atom}))`;
        }
        const max = Number(m[2]);
        if (max < min || max > 256) {
          throw new Error(`invalid quantifier range {${min},${max}}`);
        }
        return `((_ re.loop ${min} ${max}) ${atom})`;
      }
    }
    return atom;
  }

  private parseAtom(): string {
    const ch = this.peek();
    if (ch === "(") {
      this.pos++;
      if (this.src.startsWith("?:", this.pos)) {
        this.pos += 2;
      } else if (this.src.startsWith("?", this.pos)) {
        throw new Error("unsupported group modifier");
      }
      const inner = this.parseAlternation();
      if (this.peek() !== ")") throw new Error("unclosed '('");
      this.pos++;
      return inner;
    }
    if (ch === "[") {
      return this.parseCharClass();
    }
    if (ch === ".") {
      this.pos++;
      return "(re.diff re.allchar (str.to_re \"\\u{a}\"))";
    }
    if (ch === "^" || ch === "$") {
      throw new Error(`embedded anchor '${ch}' not supported`);
    }
    if (ch === "\\") {
      return this.parseEscape();
    }
    this.pos++;
    return `(str.to_re ${smtStringLiteral(ch)})`;
  }

  private parseEscape(): string {
    this.pos++; // consume '\'
    if (this.atEnd()) throw new Error("dangling backslash");
    const c = this.src[this.pos++];
    switch (c) {
      case "d":
        return '(re.range "0" "9")';
      case "w":
        return '(re.union (re.range "a" "z") (re.range "A" "Z") (re.range "0" "9") (str.to_re "_"))';
      case "s":
        return '(re.union (str.to_re " ") (str.to_re "\\u{9}") (str.to_re "\\u{a}") (str.to_re "\\u{d}"))';
      case "D":
        return '(re.diff re.allchar (re.range "0" "9"))';
      case "n":
        return '(str.to_re "\\u{a}")';
      case "r":
        return '(str.to_re "\\u{d}")';
      case "t":
        return '(str.to_re "\\u{9}")';
      default:
        return `(str.to_re ${smtStringLiteral(c)})`;
    }
  }

  private parseCharClass(): string {
    this.pos++; // consume '['
    let negated = false;
    if (this.peek() === "^") {
      negated = true;
      this.pos++;
    }
    const members: string[] = [];
    while (!this.atEnd() && this.peek() !== "]") {
      const first = this.readClassChar();
      if (this.peek() === "-" && this.src[this.pos + 1] !== "]") {
        this.pos++;
        const second = this.readClassChar();
        if (first.kind === "char" && second.kind === "char") {
          members.push(
            `(re.range ${smtStringLiteral(first.val)} ${smtStringLiteral(second.val)})`,
          );
        } else {
          throw new Error("unsupported range in character class");
        }
      } else {
        members.push(
          first.kind === "re" ? first.val : `(str.to_re ${smtStringLiteral(first.val)})`,
        );
      }
    }
    if (this.peek() !== "]") throw new Error("unclosed '['");
    this.pos++;
    if (members.length === 0) {
      return negated ? "re.allchar" : "re.none";
    }
    const union = members.length === 1
      ? members[0]
      : `(re.union ${members.join(" ")})`;
    return negated ? `(re.diff re.allchar ${union})` : union;
  }

  private readClassChar(): { kind: "char" | "re"; val: string } {
    if (this.peek() === "\\") {
      this.pos++;
      if (this.atEnd()) throw new Error("dangling escape in class");
      const c = this.src[this.pos++];
      if (c === "d") return { kind: "re", val: '(re.range "0" "9")' };
      if (c === "w") {
        return {
          kind: "re",
          val: '(re.union (re.range "a" "z") (re.range "A" "Z") (re.range "0" "9") (str.to_re "_"))',
        };
      }
      if (c === "s") {
        return {
          kind: "re",
          val: '(re.union (str.to_re " ") (str.to_re "\\u{9}") (str.to_re "\\u{a}") (str.to_re "\\u{d}"))',
        };
      }
      if (c === "n") return { kind: "char", val: "\n" };
      if (c === "r") return { kind: "char", val: "\r" };
      if (c === "t") return { kind: "char", val: "\t" };
      return { kind: "char", val: c };
    }
    return { kind: "char", val: this.src[this.pos++] };
  }
}
