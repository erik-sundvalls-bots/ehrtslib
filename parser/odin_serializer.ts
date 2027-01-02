/**
 * Serialize ODIN-shaped values (from AOM mapper) back to ADL2 / ADL 1.4 ODIN text.
 */

import type { TermDefinitionTable } from "./odin_aom_mapper.ts";
import type { OdinObject, OdinValue } from "./odin_parser.ts";
import * as openehr_base from "../base/openehr_base.ts";

function escapeString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Terminology code phrase form, e.g. ISO_639-1::en → [ISO_639-1::en] */
function looksLikeTerminologyCode(s: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_.-]*::.+$/.test(s);
}

function codeStringOf(
  lang: openehr_base.Terminology_code | undefined,
): string | undefined {
  if (!lang) return undefined;
  // OPT 1.4 parsing stores the language as a plain code string.
  if (typeof lang === "string") return lang || undefined;
  // Getters return plain strings (not String wrappers).
  const code = lang.code_string;
  return typeof code === "string" && code ? code : undefined;
}

function terminologyIdOf(
  lang: openehr_base.Terminology_code | undefined,
): string | undefined {
  if (!lang) return undefined;
  if (typeof lang === "string") return "ISO_639-1";
  const id = lang.terminology_id;
  return typeof id === "string" && id ? id : undefined;
}

function formatCodePhrase(
  lang: openehr_base.Terminology_code | undefined,
): string | undefined {
  const code = codeStringOf(lang);
  if (!code) return undefined;
  const tid = terminologyIdOf(lang);
  return tid ? `[${tid}::${code}]` : `[${code}]`;
}

function isPlainObject(value: OdinValue): value is OdinObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    (value as { _type?: string })._type !== "interval";
}

/**
 * Attributes whose ODIN value is a Hash (or keyed container). Their entries are
 * container keys and are written ["key"] = <...>, whatever the key is named.
 */
const HASH_VALUED_ATTRS = new Set([
  "original_author",
  "author",
  "details",
  "translations",
  "other_details",
  "term_definitions",
  "term_bindings",
  "constraint_definitions",
  "constraint_bindings",
  "items",
  "documentation",
  "rm_visibility",
]);

/** Hashes whose keyed values are themselves Hashes (annotations, rm_overlay). */
const NESTED_HASH_ATTRS = new Set(["documentation", "rm_visibility"]);

/** How the entries of an ODIN object are written. */
type EntryStyle = "attributes" | "keys";

function isPlainIdentifier(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

/**
 * Entry style of the object that is the value of key, where key is written
 * in an object of the given style belonging to the Hash attribute hashAttr.
 */
function valueEntryStyle(
  key: string,
  val: OdinValue,
  style: EntryStyle,
  hashAttr: string | undefined,
): { style: EntryStyle; hashAttr?: string } {
  if (style === "attributes") {
    return HASH_VALUED_ATTRS.has(key)
      ? { style: "keys", hashAttr: key }
      : { style: "attributes" };
  }
  if (hashAttr !== undefined && NESTED_HASH_ATTRS.has(hashAttr)) {
    return { style: "keys", hashAttr };
  }
  if (hashAttr === "term_definitions" && isPlainObject(val) && !("items" in val)) {
    // ADL2: language -> code -> term. ADL 1.4 wraps the codes in items.
    return { style: "keys", hashAttr: "items" };
  }
  // Keyed values of translations, details, items, bindings: objects with attributes.
  return { style: "attributes" };
}

export function serializeOdinValue(
  value: OdinValue,
  indent: string,
  level: number,
  keyHint?: string,
  entryStyle: EntryStyle = "attributes",
  hashAttr?: string,
): string {
  const pad = indent.repeat(level);
  if (value === null || value === undefined) {
    return "<>";
  }
  if (typeof value === "string") {
    if (
      (keyHint === "language" || keyHint === "lifecycle_state") &&
      looksLikeTerminologyCode(value)
    ) {
      return `<[${value}]>`;
    }
    return `<${escapeString(value)}>`;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return `<${String(value)}>`;
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => serializeOdinPrimitiveInline(v));
    return `<${parts.join(", ")}>`;
  }
  if (typeof value === "object" && (value as { _type?: string })._type === "interval") {
    return "<|...|>";
  }
  const obj = value as OdinObject;
  let out = "<\n";
  for (const [key, val] of Object.entries(obj)) {
    const keyed = entryStyle === "keys" || !isPlainIdentifier(key);
    const keyText = keyed ? `[${escapeString(key)}]` : key;
    const child = valueEntryStyle(key, val, entryStyle, hashAttr);
    out += `${pad}${indent}${keyText} = ${
      serializeOdinValue(val, indent, level + 1, key, child.style, child.hashAttr)
        .trimStart()
    }\n`;
  }
  out += `${pad}>`;
  return out;
}

function serializeOdinPrimitiveInline(value: OdinValue): string {
  if (typeof value === "string") return escapeString(value);
  return String(value);
}

export function serializeLanguageSection(
  lang: openehr_base.Terminology_code | undefined,
  indent: string,
  translations?: OdinValue,
): string {
  const phrase = formatCodePhrase(lang);
  if (!phrase && translations === undefined) {
    return "";
  }
  let out = "language\n";
  if (phrase) {
    out += `    original_language = <${phrase}>\n`;
  }
  if (translations !== undefined) {
    out += `    translations = ${serializeOdinValue(translations, indent, 2, "translations", "keys", "translations")}\n`;
  }
  return out + "\n";
}

export function serializeDescriptionSection(
  desc: openehr_base.RESOURCE_DESCRIPTION | undefined,
  indent: string,
  extraOtherDetails?: Record<string, string>,
): string {
  if (!desc && !extraOtherDetails) {
    return "";
  }
  const bag = (desc ?? {}) as Record<string, OdinValue>;
  let out = "description\n";
  if (bag.original_author !== undefined) {
    out += `    original_author = ${serializeOdinValue(bag.original_author, indent, 2, "original_author", "keys", "original_author")}\n`;
  }
  if (bag.other_contributors != null) {
    if (
      !Array.isArray(bag.other_contributors) ||
      !bag.other_contributors.every((v) => typeof v === "string")
    ) {
      throw new Error("description.other_contributors must be a list of strings");
    }
    out += `    other_contributors = ${serializeOdinValue(bag.other_contributors, indent, 2)}\n`;
  }
  if (bag.details !== undefined) {
    out += `    details = ${serializeOdinValue(bag.details, indent, 2, "details", "keys", "details")}\n`;
  }
  const otherDetails = extraOtherDetails
    ? { ...(bag.other_details as Record<string, OdinValue> | undefined), ...extraOtherDetails }
    : bag.other_details;
  if (otherDetails !== undefined) {
    out += `    other_details = ${serializeOdinValue(otherDetails, indent, 2, "other_details", "keys", "other_details")}\n`;
  }
  const lifeCode = codeStringOf(desc?.lifecycle_state);
  if (lifeCode) {
    const lifeTid = terminologyIdOf(desc?.lifecycle_state);
    const life = lifeTid && !looksLikeTerminologyCode(lifeCode)
      ? `[${lifeTid}::${lifeCode}]`
      : looksLikeTerminologyCode(lifeCode)
      ? `[${lifeCode}]`
      : escapeString(lifeCode);
    out += `    lifecycle_state = <${life}>\n`;
  }
  return out + "\n";
}

export function serializeComponentTerminologiesSection(
  archetypeTermDefinitions: Record<
    string,
    Record<string, Record<string, { text?: string; description?: string }>>
  > | undefined,
  indent: string,
): string {
  if (!archetypeTermDefinitions || Object.keys(archetypeTermDefinitions).length === 0) {
    return "";
  }
  const keyed: OdinObject = {};
  for (const [archId, byLang] of Object.entries(archetypeTermDefinitions).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    const termDefs: OdinObject = {};
    for (const [lang, terms] of Object.entries(byLang)) {
      termDefs[lang] = Object.fromEntries(
        Object.entries(terms).map(([code, t]) => [
          code,
          {
            text: t.text ?? "",
            ...(t.description ? { description: t.description } : {}),
          },
        ]),
      );
    }
    keyed[archId] = { term_definitions: termDefs };
  }
  return `component_terminologies\n${
    serializeOdinValue(keyed, indent, 2, undefined, "keys").trimStart()
  }\n\n`;
}

export function serializeTerminologySection(
  ontology: Record<string, unknown> | undefined,
  indent: string,
): string {
  const table = ontology?.term_definitions as TermDefinitionTable | undefined;
  if (!table || Object.keys(table).length === 0) {
    return "";
  }
  const keyed: OdinObject = {};
  for (const [lang, terms] of Object.entries(table)) {
    keyed[lang] = Object.fromEntries(
      Object.entries(terms).map(([code, t]) => [
        code,
        {
          text: t.text ?? "",
          ...(t.description ? { description: t.description } : {}),
        },
      ]),
    );
  }
  return `terminology\n    term_definitions = ${serializeOdinValue(keyed, indent, 2, "term_definitions", "keys", "term_definitions")}\n`;
}

export function serializeAnnotationsSection(
  documentation: OdinObject | undefined,
  indent: string,
): string {
  if (!documentation || Object.keys(documentation).length === 0) {
    return "";
  }
  return `annotations\n    documentation = ${
    serializeOdinValue(documentation, indent, 2, "documentation", "keys", "documentation").trimStart()
  }\n\n`;
}

export function serializeRmOverlaySection(
  rmVisibility: OdinObject | undefined,
  indent: string,
): string {
  if (!rmVisibility || Object.keys(rmVisibility).length === 0) {
    return "";
  }
  return `rm_overlay\n    rm_visibility = ${
    serializeOdinValue(rmVisibility, indent, 2, "rm_visibility", "keys", "rm_visibility").trimStart()
  }\n\n`;
}
