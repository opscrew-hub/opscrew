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
 * - UTF-8 only, at most 1 MiB, no NUL and no lone CR. A BOM, the file's line ending and its final
 *   newline (or the lack of one) are kept.
 */

// ---------------------------------------------------------------------------------------------
// PRIVATE COPY (T8905): the adapter interface of `./adapter` (T8903) and the parts of the shared
// line scanner of `./lines` (T8904) this file needs, built beside them. When the wave merges,
// replace this block with imports from `./adapter`, `./pointer` and `./lines`.
// ---------------------------------------------------------------------------------------------

type GameConfigFormat = "json" | "ini" | "properties" | "keyvalue";

type RefusalCode =
  | "unsupported-format"
  | "unsupported-content"
  | "ambiguous"
  | "not-granted"
  | "read-only"
  | "sensitive"
  | "invalid-value"
  | "stale-revision"
  | "bad-request"
  | "missing-file"
  | "path-escape"
  | "not-regular-file"
  | "owner-mismatch"
  | "too-large"
  | "game-running"
  | "busy"
  | "changed-during-write"
  | "changed-after-write"
  | "write-failed"
  | "no-recovery";

/** Why an adapter refused, never with any of the file's content. */
interface ConfigRefusal {
  code: RefusalCode;
  line?: number;
}

type FieldValue = string | number | boolean;

type GameConfigAccess = "read" | "read-write";

type GameConfigField =
  | {
      pointer: string;
      access?: GameConfigAccess;
      type: "string";
      maxLength: number;
      enum?: readonly string[];
    }
  | {
      pointer: string;
      access?: GameConfigAccess;
      type: "integer" | "number";
      min: number;
      max: number;
    }
  | {
      pointer: string;
      access?: GameConfigAccess;
      type: "boolean";
      text?: readonly [string, string];
    };

type FieldState = "set" | "missing" | "invalid" | "ambiguous";

interface FieldRead {
  pointer: string;
  state: FieldState;
  value?: FieldValue;
}

interface ParsedConfig {
  readonly format: GameConfigFormat;
}

interface GameConfigAdapter<Doc extends ParsedConfig> {
  readonly id: GameConfigFormat;
  readonly version: number;
  parse(bytes: Uint8Array): Doc | ConfigRefusal;
  read(doc: Doc, fields: readonly GameConfigField[]): FieldRead[];
  patch(
    doc: Doc,
    set: ReadonlyMap<string, FieldValue>,
    fields: readonly GameConfigField[],
  ): Uint8Array | ConfigRefusal;
}

/** RFC 6901 tokens of a pointer, or `undefined` when it isn't one. */
function pointerTokens(pointer: string): string[] | undefined {
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return undefined;
  return pointer
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

const MAX_FILE_BYTES = 1024 * 1024;
const BOM = "\ufeff";

/** One physical line: its text without the line ending, and the ending it had. */
interface NaturalLine {
  text: string;
  eol: "" | "\n" | "\r\n";
}

interface ScannedText {
  bom: boolean;
  lines: NaturalLine[];
}

/** Decodes and splits a line-oriented config file, refusing what no line adapter accepts. */
function scanLines(bytes: Uint8Array): ScannedText | ConfigRefusal {
  if (bytes.length > MAX_FILE_BYTES) return { code: "too-large" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { code: "unsupported-content" };
  }
  const bom = text.startsWith(BOM);
  if (bom) text = text.slice(1);
  const lines: NaturalLine[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    let body = text.slice(start, end);
    let eol: NaturalLine["eol"] = newline === -1 ? "" : "\n";
    if (eol === "\n" && body.endsWith("\r")) {
      body = body.slice(0, -1);
      eol = "\r\n";
    }
    const line = lines.length + 1;
    if (body.includes("\r") || body.includes("\u0000"))
      return { code: "unsupported-content", line };
    lines.push({ text: body, eol });
    start = end + 1;
  }
  return { bom, lines };
}

// ---------------------------------------------------------------------------------------------
// End of the private copy.
// ---------------------------------------------------------------------------------------------

/** One `key` + value logical line of the file. */
interface PropertiesEntry {
  key: string;
  value: string;
  /** 1-based number of its first physical line. */
  line: number;
  /** Index of its first physical line in {@link PropertiesDoc.lines}. */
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
  readonly bom: boolean;
  readonly lines: readonly NaturalLine[];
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

/** `Properties.loadConvert`: resolves escapes, or `undefined` for a malformed `\u`. */
function loadConvert(raw: string): string | undefined {
  let out = "";
  for (let at = 0; at < raw.length; at++) {
    const char = raw[at] as string;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[++at];
    if (next === undefined) break;
    if (next === "u") {
      const hex = raw.slice(at + 1, at + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
      out += String.fromCharCode(Number.parseInt(hex, 16));
      at += 4;
    } else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else if (next === "n") out += "\n";
    else if (next === "f") out += "\f";
    else out += next;
  }
  return out;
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
  const scanned = scanLines(bytes);
  if ("code" in scanned) return scanned;
  const { lines } = scanned;
  const entries: PropertiesEntry[] = [];
  for (let index = 0; index < lines.length; index++) {
    const first = (lines[index] as NaturalLine).text;
    const lead = skipWhitespace(first, 0);
    if (lead === first.length || first[lead] === "#" || first[lead] === "!") continue;
    const start = index;
    let content = first.slice(lead);
    while (continues(content) && index + 1 < lines.length) {
      index++;
      const next = (lines[index] as NaturalLine).text;
      content = content.slice(0, -1) + next.slice(skipWhitespace(next, 0));
    }
    if (continues(content)) content = content.slice(0, -1);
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
  return { format: "properties", bom: scanned.bom, lines, entries };
}

const INTEGER_TEXT = /^[-+]?\d+$/;
const NUMBER_TEXT = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const BOOLEAN_TEXT: readonly [string, string] = ["true", "false"];

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** Whether a value fits its field's type and limits. */
function fitsField(field: GameConfigField, value: FieldValue): boolean {
  switch (field.type) {
    case "string":
      return (
        typeof value === "string" &&
        utf8Bytes(value) <= field.maxLength &&
        (field.enum === undefined || field.enum.includes(value))
      );
    case "integer":
      return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= field.min &&
        value <= field.max
      );
    case "number":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= field.min &&
        value <= field.max
      );
    case "boolean":
      return typeof value === "boolean";
  }
}

/** A stored text as the field's value, or `undefined` when it doesn't fit the field. */
function fromText(field: GameConfigField, text: string): FieldValue | undefined {
  let value: FieldValue | undefined;
  switch (field.type) {
    case "string":
      value = text;
      break;
    case "integer":
      value = INTEGER_TEXT.test(text) ? Number(text) : undefined;
      break;
    case "number":
      value = NUMBER_TEXT.test(text) ? Number(text) : undefined;
      break;
    case "boolean": {
      const [on, off] = field.text ?? BOOLEAN_TEXT;
      value = text === on ? true : text === off ? false : undefined;
      break;
    }
  }
  return value !== undefined && fitsField(field, value) ? value : undefined;
}

/** A value as the text Java reads back to it. */
function toText(field: GameConfigField, value: FieldValue): string {
  if (field.type === "boolean") {
    const [on, off] = field.text ?? BOOLEAN_TEXT;
    return value ? on : off;
  }
  return String(value);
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
  const tokens = pointerTokens(pointer);
  return tokens?.length === 1 && tokens[0] !== "" ? tokens[0] : undefined;
}

function readProperties(doc: PropertiesDoc, fields: readonly GameConfigField[]): FieldRead[] {
  return fields.map((field): FieldRead => {
    const key = keyOf(field.pointer);
    if (key === undefined) return { pointer: field.pointer, state: "invalid" };
    const matches = doc.entries.filter((entry) => entry.key === key);
    if (matches.length === 0) return { pointer: field.pointer, state: "missing" };
    if (matches.length > 1) return { pointer: field.pointer, state: "ambiguous" };
    const value = fromText(field, (matches[0] as PropertiesEntry).value);
    return value === undefined
      ? { pointer: field.pointer, state: "invalid" }
      : { pointer: field.pointer, state: "set", value };
  });
}

function patchProperties(
  doc: PropertiesDoc,
  set: ReadonlyMap<string, FieldValue>,
  fields: readonly GameConfigField[],
): Uint8Array | ConfigRefusal {
  const texts = doc.lines.map((line) => line.text);
  const added: string[] = [];
  const expected = new Map<string, string>();
  for (const [pointer, value] of set) {
    const field = fields.find((candidate) => candidate.pointer === pointer);
    if (field === undefined) return { code: "not-granted" };
    if (field.access === "read") return { code: "read-only" };
    const key = keyOf(pointer);
    if (key === undefined) return { code: "bad-request" };
    if (!fitsField(field, value)) return { code: "invalid-value" };
    const text = toText(field, value);
    if (hasControl(text)) return { code: "invalid-value" };
    const escaped = escapeValue(text);
    const matches = doc.entries.filter((entry) => entry.key === key);
    const entry = matches[0];
    if (matches.length > 1) return { code: "ambiguous", line: entry?.line };
    if (entry === undefined) {
      if (!PLAIN_KEY.test(key)) return { code: "bad-request" };
      added.push(`${key}=${escaped}`);
    } else {
      if (entry.continued) return { code: "unsupported-content", line: entry.line };
      const old = texts[entry.index] as string;
      const head = old.slice(0, entry.valueStart);
      texts[entry.index] = entry.separated ? head + escaped : `${head}=${escaped}`;
    }
    expected.set(key, text);
  }

  const eol = doc.lines.find((line) => line.eol !== "")?.eol ?? "\n";
  const last = doc.lines[doc.lines.length - 1];
  const finalNewline = last !== undefined && last.eol !== "";
  let out = doc.bom ? BOM : "";
  doc.lines.forEach((line, index) => {
    out += (texts[index] as string) + line.eol;
  });
  for (const line of added) {
    if (finalNewline || doc.lines.length === 0) out += line + eol;
    else out += eol + line;
  }
  if (doc.lines.length === 0 && added.length > 0) out = out.slice(0, -eol.length);

  const bytes = new TextEncoder().encode(out);
  return selfCheck(doc, bytes, expected) ? bytes : { code: "write-failed" };
}

/**
 * Parses the output again: every entry but the changed ones must read as before, and each changed
 * key must read as exactly the text written for it.
 */
function selfCheck(doc: PropertiesDoc, bytes: Uint8Array, expected: Map<string, string>): boolean {
  const again = parseProperties(bytes);
  if ("code" in again) return false;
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
  read: readProperties,
  patch: patchProperties,
};
