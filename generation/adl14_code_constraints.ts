/** ADL 1.4 C_CODE_PHRASE syntax, applied after code conversion and value-set expansion. */

const conversions = new WeakSet<object>();

/** @internal */
export function enableAdl14CodeConstraints(serializer: object): void {
  conversions.add(serializer);
}

/** @internal */
export function usesAdl14CodeConstraints(serializer: object): boolean {
  return conversions.has(serializer);
}

/** Intermediate separator; keeps each code separate while codes are renumbered. */
export const ADL14_ASSUMED_SEPARATOR = "; assumed ";

/** Extract an assumed code from the string or CODE_PHRASE form. */
export function assumedCodePhrase(
  value: unknown,
  terminology: string | undefined,
): { terminology: string | undefined; code: string } | undefined {
  if (typeof value === "string" && value) {
    const i = value.indexOf("::");
    return i >= 0
      ? { terminology: value.slice(0, i), code: value.slice(i + 2) }
      : { terminology, code: value };
  }
  if (value && typeof value === "object") {
    const v = value as { code_string?: unknown; terminology_id?: unknown };
    if (typeof v.code_string === "string" && v.code_string) {
      const t = v.terminology_id;
      const tid = typeof t === "string"
        ? t
        : t && typeof t === "object" && "value" in t &&
            typeof (t as { value: unknown }).value === "string"
        ? (t as { value: string }).value
        : terminology;
      return { terminology: tid || terminology, code: v.code_string };
    }
  }
  return undefined;
}

const CODE =
  "\\[(?:[A-Za-z0-9_().-]+(?:[ ]+[A-Za-z0-9_().-]+)*::[A-Za-z0-9_.-]+(?:[ ]*,[ ]*[A-Za-z0-9_.-]+)*|(?:at|ac|id)\\d+(?:\\.\\d+)*)\\]";
const CONSTRAINT = new RegExp(
  "(?<![\\w>\\]])(" + CODE + "(?:, *" + CODE + ")*)" +
    "(?:" + ADL14_ASSUMED_SEPARATOR + "(" + CODE + "))?",
  "gi",
);

function parseCode(text: string): { terminology: string; codes: string[] } {
  const body = text.slice(1, -1);
  const i = body.indexOf("::");
  if (i < 0) return { terminology: "local", codes: [body.trim()] };
  const terminology = body.slice(0, i).trim().replace(/\s*\(\s*/g, "(")
    .replace(/\s*\)/g, ")");
  return {
    terminology: terminology.toLowerCase() === "local" ? "local" : terminology,
    codes: body.slice(i + 2).split(",").map((c) => c.trim()),
  };
}

function convertLine(line: string): string {
  const rewrite = (part: string) =>
    part.replace(
      CONSTRAINT,
      (full: string, list: string, assumedText: string | undefined) => {
        const items = [...list.matchAll(new RegExp(CODE, "gi"))].map((m) =>
          parseCode(m[0])
        );
        if (items.length < 2 && !assumedText) return full;

        const assumed = assumedText ? parseCode(assumedText) : undefined;
        const terminology = items[0].terminology;
        if (
          items.some((item) => item.terminology !== terminology) ||
          (assumed && assumed.terminology !== terminology)
        ) {
          throw new Error(
            "ADL14Serializer: cannot write codes from different terminologies as one ADL 1.4 code constraint: " +
              full,
          );
        }
        const suffix = assumed ? "; " + assumed.codes[0] : "";
        return "[" + terminology + "::" +
          items.flatMap((item) => item.codes).join(", ") + suffix + "]";
      },
    );

  // Leave quoted strings, comments and regular expressions unchanged.
  return line.split(
    /("(?:\\.|[^"\\])*"|--.*$|(?:matches *\{|\{|, *)\/(?:\\.|[^/\\])+\/)/g,
  ).map((part, i) => i % 2 === 1 ? part : rewrite(part)).join("");
}

/** Combine separate bracketed codes in the definition section into ADL 1.4 constraints. */
export function toAdl14CodeConstraints(adl: string): string {
  let inDefinition = false;
  return adl.split("\n").map((line) => {
    if (/^definition\b/.test(line)) {
      inDefinition = true;
      return line;
    }
    if (/^[A-Za-z_]/.test(line)) {
      inDefinition = false;
      return line;
    }
    return inDefinition ? convertLine(line) : line;
  }).join("\n");
}
