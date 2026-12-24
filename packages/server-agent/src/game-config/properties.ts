/**
 * The `properties` config adapter (feature 089, research.md R3): reads and patches granted keys of
 * a Java `.properties` file, such as Minecraft's `server.properties`, following
 * `java.util.Properties.load`, and leaves every other byte as it was.
 *
 * - Separators `=`, `:` and whitespace are read; a patch replaces only the value and keeps the
 *   key and its separator.
 * - `#` and `!` start comments. A line ending in an odd number of backslashes continues on the
 *   next one, and the two are read as one logical line. A patch to a key on a continued line is
 *   refused; other continued lines are kept byte for byte.
 * - Written values escape `\`, a leading space and every non-ASCII character (as `\uXXXX`), so
 *   Java's ISO-8859-1 reader and a UTF-8 reader read them the same.
 * - Lines, values and writing come from `./lines`, as in the other line adapters: UTF-8 only, at
 *   most 1 MiB, no NUL and no lone CR; a BOM, the file's line ending and its final newline (or the
 *   lack of one) are kept; a value reads as its field's type, or as `invalid`. The edit core
 *   checks the field's limits.
 */

import {
  type ConfigRefusal,
  type FieldRead,
  type FieldValue,
  type GameConfigAdapter,
  type GameConfigField,
  isConfigRefusal,
  MAX_CONFIG_ITEMS,
  type ParsedConfig,
  patchOfEmpty,
} from "./adapter";
import {
  type Line,
  type LineFile,
  rewriteLines,
  scanLines,
  textFromValue,
  valueFromText,
} from "./lines";
import { parseGameConfigPointer } from "./pointer";

/** One `key` + value logical line of the file. */
interface PropertiesEntry {
  key: string;
  value: string;
  /** 1-based number of its first physical line. */
  line: number;
  /** Index of its first physical line in the file's lines. */
  index: number;
  /** Whether it spans more than one physical line. */
  continued: boolean;
  /** Where its raw value starts in its (single) physical line's text. */
  valueStart: number;
  /** Whether the key is followed by a separator (`=`, `:` or whitespace). */
  separated: boolean;
}

/** A parsed `.properties` file: its physical lines, kept as they were, and its entries. */
export interface PropertiesDoc extends ParsedConfig {
  readonly format: "properties";
  readonly file: LineFile;
  readonly entries: readonly PropertiesEntry[];
}

const WHITESPACE = new Set([" ", "\t", "\f"]);

function skipWhitespace(text: string, from: number): number {
  let at = from;
  while (at < text.length && WHITESPACE.has(text[at] as string)) at++;
  return at;
}

/** Whether a line ends in an odd number of backslashes, so it continues on the next one. */
function continues(text: string): boolean {
  let count = 0;
  for (let at = text.length - 1; at >= 0 && text[at] === "\\"; at--) count++;
  return count % 2 === 1;
}

const ESCAPES: Record<string, string> = { t: "\t", r: "\r", n: "\n", f: "\f" };

/** `Properties.loadConvert`: resolves escapes, or `undefined` for a malformed `\u`. */
function loadConvert(raw: string): string | undefined {
  let known = true;
  // One pass that builds the text whole: one character at a time would fill the agent's heap.
  const out = raw.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]?))/g, (_all, hex, char = "") => {
    if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
    if (char === "u") known = false;
    return ESCAPES[char] ?? char;
  });
  return known ? out : undefined;
}

/** Splits a logical line into its raw key, where its raw value starts and whether it's separated. */
function splitEntry(content: string): { rawKey: string; valueStart: number; separated: boolean } {
  let keyEnd = 0;
  let hasSeparator = false;
  let valueStart = content.length;
  let separated = false;
  while (keyEnd < content.length) {
    const char = content[keyEnd] as string;
    if (char === "\\") {
      keyEnd += 2;
      continue;
    }
    if (char === "=" || char === ":") {
      hasSeparator = true;
      separated = true;
      valueStart = keyEnd + 1;
      break;
    }
    if (WHITESPACE.has(char)) {
      separated = true;
      valueStart = keyEnd + 1;
      break;
    }
    keyEnd++;
  }
  keyEnd = Math.min(keyEnd, content.length);
  while (valueStart < content.length) {
    const char = content[valueStart] as string;
    if (WHITESPACE.has(char)) {
      valueStart++;
    } else if (!hasSeparator && (char === "=" || char === ":")) {
      hasSeparator = true;
      valueStart++;
    } else {
      break;
    }
  }
  return { rawKey: content.slice(0, keyEnd), valueStart, separated };
}

function parseProperties(bytes: Uint8Array): PropertiesDoc | ConfigRefusal {
  const file = scanLines(bytes);
  if (isConfigRefusal(file)) return file;
  const { lines } = file;
  const entries: PropertiesEntry[] = [];
  // Names and values, and the escapes in them.
  let items = 0;
  for (let index = 0; index < lines.length; index++) {
    const first = (lines[index] as Line).text;
    const lead = skipWhitespace(first, 0);
    if (lead === first.length || first[lead] === "#" || first[lead] === "!") continue;
    const start = index;
    let content = first.slice(lead);
    while (continues(content) && index + 1 < lines.length) {
      index++;
      const next = (lines[index] as Line).text;
      content = content.slice(0, -1) + next.slice(skipWhitespace(next, 0));
    }
    if (continues(content)) content = content.slice(0, -1);
    items += 2;
    for (let at = 0; at < content.length; at++) {
      if (content[at] !== "\\") continue;
      items++;
      at++;
    }
    if (items > MAX_CONFIG_ITEMS) return { code: "too-large" };
    const { rawKey, valueStart, separated } = splitEntry(content);
    const key = loadConvert(rawKey);
    const value = loadConvert(content.slice(valueStart));
    if (key === undefined || value === undefined) {
      return { code: "unsupported-content", line: start + 1 };
    }
    entries.push({
      key,
      value,
      line: start + 1,
      index: start,
      continued: index > start,
      valueStart: lead + valueStart,
      separated,
    });
  }
  return { format: "properties", file, entries };
}

/** Whether a text holds a control character, which no single-line value may hold. */
function hasControl(text: string): boolean {
  return [...text].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}

/** `Properties.saveConvert` for a value: `\`, a leading space and non-ASCII escaped. */
function escapeValue(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; at++) {
    const char = text[at] as string;
    const code = char.charCodeAt(0);
    if (char === "\\") out += "\\\\";
    else if (char === " " && at === 0) out += "\\ ";
    else if (code > 0x7e) out += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
    else out += char;
  }
  return out;
}

/** A key a new line can name as it is: printable ASCII with no separator, escape or comment start. */
const PLAIN_KEY = /^[^\s=:\\#!][^\s=:\\]*$/;

function keyOf(pointer: string): string | undefined {
  const tokens = parseGameConfigPointer(pointer);
  return tokens.length === 1 && tokens[0] !== "" ? tokens[0] : undefined;
}

function readProperties(doc: PropertiesDoc, fields: readonly GameConfigField[]): FieldRead[] {
  return fields.map((field): FieldRead => {
    const key = keyOf(field.pointer);
    if (key === undefined) return { pointer: field.pointer, state: "invalid" };
    const matches = doc.entries.filter((entry) => entry.key === key);
    if (matches.length === 0) return { pointer: field.pointer, state: "missing" };
    if (matches.length > 1) return { pointer: field.pointer, state: "ambiguous" };
    return {
      pointer: field.pointer,
      ...valueFromText(field, (matches[0] as PropertiesEntry).value),
    };
  });
}

function patchProperties(
  doc: PropertiesDoc,
  set: ReadonlyMap<string, FieldValue>,
  fields: readonly GameConfigField[],
): Uint8Array | ConfigRefusal {
  const replace = new Map<number, string>();
  const added: string[] = [];
  const expected = new Map<string, string>();
  for (const [pointer, value] of set) {
    const field = fields.find((candidate) => candidate.pointer === pointer);
    if (field === undefined) return { code: "not-granted" };
    if (field.access === "read") return { code: "read-only" };
    const key = keyOf(pointer);
    if (key === undefined) return { code: "bad-request" };
    const text = textFromValue(field, value);
    if (text === undefined || hasControl(text)) return { code: "invalid-value" };
    const escaped = escapeValue(text);
    const matches = doc.entries.filter((entry) => entry.key === key);
    const entry = matches[0];
    if (matches.length > 1) return { code: "ambiguous", line: entry?.line };
    if (entry === undefined) {
      if (!PLAIN_KEY.test(key)) return { code: "bad-request" };
      added.push(`${key}=${escaped}`);
    } else {
      if (entry.continued) return { code: "unsupported-content", line: entry.line };
      const head = (doc.file.lines[entry.index] as Line).text.slice(0, entry.valueStart);
      replace.set(entry.index, entry.separated ? head + escaped : `${head}=${escaped}`);
    }
    expected.set(key, text);
  }

  const bytes = rewriteLines(doc.file, replace, new Map([[doc.file.lines.length, added]]));
  return selfCheck(doc, bytes, expected) ? bytes : { code: "unsupported-content" };
}

/**
 * Parses the output again: every entry but the changed ones must read as before, and each changed
 * key must read as exactly the text written for it.
 */
function selfCheck(doc: PropertiesDoc, bytes: Uint8Array, expected: Map<string, string>): boolean {
  const again = parseProperties(bytes);
  if (isConfigRefusal(again)) return false;
  const before = doc.entries.map((entry) => [entry.key, expected.get(entry.key) ?? entry.value]);
  for (const [key, text] of expected) {
    if (!doc.entries.some((entry) => entry.key === key)) before.push([key, text]);
  }
  const after = again.entries.map((entry) => [entry.key, entry.value]);
  return JSON.stringify(before) === JSON.stringify(after);
}

/** The `properties` adapter. Bump `version` whenever parsing or writing changes. */
export const propertiesAdapter: GameConfigAdapter<PropertiesDoc> = {
  id: "properties",
  version: 1,
  parse: parseProperties,
  create: (set, fields) => patchOfEmpty(propertiesAdapter, set, fields),
  read: readProperties,
  patch: patchProperties,
};
