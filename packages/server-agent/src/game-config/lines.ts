/**
 * The line scanner the line formats share (research.md R3, "Common to all"). On top of
 * {@link decodeConfigText} (strict UTF-8, the BOM, 1 MiB), it refuses a NUL and a lone CR, keeps
 * each line's own ending, and keeps the final newline, or keeps it missing. It also holds the
 * `key=value` line formats' shared read, patch and self-check (spec FR-8911), so INI and key=value
 * add only how they classify lines and place keys.
 */
import {
  type ConfigRefusal,
  decodeConfigText,
  encodeConfigText,
  type FieldRead,
  type FieldValue,
  type GameConfigField,
  isConfigRefusal,
  MAX_CONFIG_ITEMS,
  type ParsedConfig,
  TooManyItems,
} from "./adapter";

/** One physical line, without its ending. Only the last line may have no ending. */
export interface Line {
  text: string;
  eol: "" | "\n" | "\r\n";
}

/** A scanned file: its lines, whether it starts with a BOM, and the ending added lines get. */
export interface LineFile {
  bom: boolean;
  eol: "\n" | "\r\n";
  lines: Line[];
}

/**
 * Splits `bytes` into physical lines, after {@link decodeConfigText}'s checks. Refuses a NUL or a
 * CR not followed by LF as `unsupported-content` with its line number, and a file with more than
 * {@link MAX_CONFIG_ITEMS} lines as `too-large`. Lines added later take the
 * file's first line ending, LF when it has none.
 */
export function scanLines(bytes: Uint8Array): LineFile | ConfigRefusal {
  const decoded = decodeConfigText(bytes);
  if (isConfigRefusal(decoded)) return decoded;
  const { text, bom } = decoded;
  const lines: Line[] = [];
  for (let start = 0; start < text.length; ) {
    const lf = text.indexOf("\n", start);
    const end = lf === -1 ? text.length : lf;
    const crlf = lf !== -1 && end > start && text[end - 1] === "\r";
    const body = text.slice(start, crlf ? end - 1 : end);
    if (body.includes("\0") || body.includes("\r")) {
      return { code: "unsupported-content", line: lines.length + 1 };
    }
    if (lines.length === MAX_CONFIG_ITEMS) return { code: "too-large" };
    lines.push({ text: body, eol: lf === -1 ? "" : crlf ? "\r\n" : "\n" });
    start = end + 1;
  }
  const eol = lines.find((line) => line.eol !== "")?.eol ?? "\n";
  return { bom, eol: eol === "\r\n" ? "\r\n" : "\n", lines };
}

/**
 * Writes `file` back with `replace` (line index to its new text) and `insert` (line index to the
 * lines added before it; the line count adds them at the end). Added lines take the file's line
 * ending, and the final newline stays, or stays missing.
 */
export function rewriteLines(
  file: LineFile,
  replace: ReadonlyMap<number, string>,
  insert: ReadonlyMap<number, readonly string[]>,
): Uint8Array {
  const { lines } = file;
  const finalNewline = lines.length === 0 || lines[lines.length - 1]?.eol !== "";
  const out: Line[] = [];
  for (let index = 0; index <= lines.length; index++) {
    for (const text of insert.get(index) ?? []) out.push({ text, eol: file.eol });
    const line = lines[index];
    if (line) out.push({ text: replace.get(index) ?? line.text, eol: line.eol });
  }
  // Only the last line may lack an ending, and it does exactly when the file's last line did.
  for (const [index, line] of out.entries()) {
    const last = index === out.length - 1;
    if (!last && line.eol === "") line.eol = file.eol;
    if (last && !finalNewline) line.eol = "";
  }
  const text = out.map((line) => line.text + line.eol).join("");
  return encodeConfigText({ text, bom: file.bom });
}

/**
 * For each line of an INI file, whether the agent leaves it as it is: a line that ends in `\`,
 * comments included, or leaves a `{` open outside double quotes, and the lines after it up to the
 * one that closes it. After a `//` in an open brace that is every line.
 */
export function joinedLines(lines: readonly { readonly text: string }[]): boolean[] {
  const joined: boolean[] = [];
  let depth = 0;
  let quoted = false;
  let open = false;
  let unsure = false;
  for (const { text } of lines) {
    const before = open;
    let slashes = false;
    if (!before) quoted = false;
    for (let at = 0; at < text.length; at++) {
      const char = text[at];
      if (quoted && char === "\\" && /["\\]/.test(text[at + 1] ?? "")) at++;
      else if (char === '"') quoted = !quoted;
      else if (!quoted && char === "{") depth++;
      else if (!quoted && char === "}" && depth > 0) depth--;
      else if (!quoted && char === "/" && text[at + 1] === "/") {
        slashes = true;
        if (depth > 0) unsure = true;
      }
    }
    if (slashes && depth > 0) unsure = true;
    open = unsure || depth > 0 || text.endsWith("\\");
    joined.push(before || open);
  }
  return joined;
}

/** The parts of an INI line after each `|` outside double quotes. */
export function afterBars(text: string): string[] {
  if (!text.includes("|")) return [];
  const bars: number[] = [];
  let quoted = false;
  for (let at = 0; at < text.length; at++) {
    if (quoted && text[at] === "\\" && /["\\]/.test(text[at + 1] ?? "")) at++;
    else if (text[at] === '"') quoted = !quoted;
    else if (!quoted && text[at] === "|") bars.push(at);
    if (bars.length > MAX_CONFIG_ITEMS) throw new TooManyItems();
  }
  return bars.map((bar, index) => text.slice(bar + 1, bars[index + 1]));
}

/** What a new value on an INI line may not hold, whatever quotes are around it. */
export const INI_NOT_WRITABLE = /[{}]|\\$|\|(?:\s*\[|[^|]*=)/;

/** Where a `key=value` line's key and value are; the spacing around `=` lies outside both. */
export interface KeyValueSpan {
  key: string;
  valueStart: number;
  valueEnd: number;
}

/** Splits `key=value` at the first `=`, or `undefined` when the line has no key before one. */
export function splitKeyValue(text: string): KeyValueSpan | undefined {
  const equals = text.indexOf("=");
  const key = text.slice(0, Math.max(equals, 0)).trim();
  if (equals <= 0 || key === "") return undefined;
  let valueStart = equals + 1;
  let valueEnd = text.length;
  while (valueStart < valueEnd && /\s/.test(text.charAt(valueStart))) valueStart++;
  while (valueEnd > valueStart && /\s/.test(text.charAt(valueEnd - 1))) valueEnd--;
  return { key, valueStart, valueEnd };
}

const INTEGER = /^-?\d+$/;
const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function spellings(field: GameConfigField): readonly [string, string] {
  return (field.type === "boolean" && field.text) || ["true", "false"];
}

/**
 * Reads a field's stored text as its type: `invalid` for text that isn't one, an integer outside
 * the safe range, or a boolean in neither of the field's spellings. Limits are checked elsewhere.
 */
export function valueFromText(
  field: GameConfigField,
  text: string,
): { state: "set"; value: FieldValue } | { state: "invalid" } {
  switch (field.type) {
    case "string":
      return { state: "set", value: text };
    case "integer": {
      const value = Number(text);
      return INTEGER.test(text) && Number.isSafeInteger(value)
        ? { state: "set", value }
        : { state: "invalid" };
    }
    case "number": {
      const value = Number(text);
      return NUMBER.test(text) && Number.isFinite(value)
        ? { state: "set", value }
        : { state: "invalid" };
    }
    case "boolean": {
      const [on, off] = spellings(field);
      if (text === on) return { state: "set", value: true };
      if (text === off) return { state: "set", value: false };
      return { state: "invalid" };
    }
  }
}

/** Writes a value as the field's text, or `undefined` when the value isn't of the field's type. */
export function textFromValue(field: GameConfigField, value: FieldValue): string | undefined {
  switch (field.type) {
    case "string":
      return typeof value === "string" ? value : undefined;
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : undefined;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
    case "boolean":
      return typeof value === "boolean" ? spellings(field)[value ? 0 : 1] : undefined;
  }
}

/** A `key=value` line in a scanned file. `scope` is the lower-case INI section, `""` for none. */
export interface LineEntry extends KeyValueSpan {
  line: number;
  scope: string;
  /** The stored value is in double quotes, which a patch keeps (INI only). */
  quoted: boolean;
  /** Only one member of the line's value, a packed one (INI only). */
  member?: boolean;
  /** The agent leaves the line as it is ({@link joinedLines}, {@link afterBars}; INI only). */
  joined?: boolean;
}

/** A parsed `key=value` line-format file. */
export interface LineDoc extends ParsedConfig {
  file: LineFile;
  entries: LineEntry[];
}

/**
 * Where a pointer leads: its entry, `ambiguous`, `opaque` for a value whose end isn't sure,
 * `sensitive` for one with a secret-shaped name, or a missing key and where it would go.
 */
export type LineSpot =
  | LineEntry
  | "ambiguous"
  | "opaque"
  | "sensitive"
  | {
      scope: string;
      key: string;
      /** The line index a new line goes before, or `undefined` when the key has no place. */
      at: number | undefined;
      /** The section to add before the key, at the end of the file (INI only). */
      section?: string;
    };

/** What a line format adds to the shared read and patch. */
export interface LineFormat<Doc extends LineDoc> {
  parse(bytes: Uint8Array): Doc | ConfigRefusal;
  locate(doc: Doc, pointer: string): LineSpot;
  /** Whether a new value's text may be written at `spot`, before any quotes are added. */
  writable(text: string, doc: Doc, spot: LineSpot): boolean;
}

function storedText(doc: LineDoc, entry: LineEntry): string {
  const raw = doc.file.lines[entry.line]?.text.slice(entry.valueStart, entry.valueEnd) ?? "";
  return entry.quoted ? raw.slice(1, -1) : raw;
}

/** Reads each asked field, and nothing else (spec FR-8922). */
export function readLines<Doc extends LineDoc>(
  format: LineFormat<Doc>,
  doc: Doc,
  fields: readonly GameConfigField[],
): FieldRead[] {
  return fields.map((field) => {
    const spot = format.locate(doc, field.pointer);
    if (spot === "ambiguous" || spot === "sensitive") {
      return { pointer: field.pointer, state: spot };
    }
    if (spot === "opaque") return { pointer: field.pointer, state: "invalid" };
    if (!("line" in spot)) return { pointer: field.pointer, state: "missing" };
    return { pointer: field.pointer, ...valueFromText(field, storedText(doc, spot)) };
  });
}

/** A key a patch adds, with its value's text. */
interface AddedKey {
  readonly scope: string;
  readonly key: string;
  readonly text: string;
}

/**
 * True when `after` holds the entries of `before` in their order, with the `changed` lines' new
 * texts, and besides them exactly the `added` keys. It compares them one by one, because lists of
 * every name and value of a large file would take much of the agent's memory.
 */
function sameEntries(
  before: LineDoc,
  after: LineDoc,
  changed: ReadonlyMap<number, string>,
  added: readonly AddedKey[],
): boolean {
  const left = [...added];
  let next = 0;
  for (const entry of after.entries) {
    const text = storedText(after, entry);
    const holds = (scope: string, key: string, wanted: string) =>
      entry.scope === scope && entry.key === key && text === wanted;
    const old = before.entries[next];
    if (old && holds(old.scope, old.key, changed.get(old.line) ?? storedText(before, old))) {
      next++;
      continue;
    }
    const at = left.findIndex((one) => holds(one.scope, one.key, one.text));
    if (at === -1) return false;
    left.splice(at, 1);
  }
  return next === before.entries.length && left.length === 0;
}

/**
 * Sets each value of `set` on its line, keeping the key, the spacing, quotes and the line ending,
 * and adds a missing key where the format places it. Refuses as a whole: an ungranted pointer
 * (`not-granted`), a `read` field (`read-only`), a value of the wrong type or one the format can't
 * hold (`invalid-value`), an `ambiguous` key, and a key with no place (`unsupported-content`).
 * It then parses its own output: every set field must read back as its new value and every other
 * value must be unchanged, or the result is `unsupported-content` (spec FR-8911).
 */
export function patchLines<Doc extends LineDoc>(
  format: LineFormat<Doc>,
  doc: Doc,
  set: ReadonlyMap<string, FieldValue>,
  fields: readonly GameConfigField[],
): Uint8Array | ConfigRefusal {
  const edits = new Map<number, { start: number; end: number; raw: string }[]>();
  const insert = new Map<number, string[]>();
  const changed = new Map<number, string>();
  const added: AddedKey[] = [];
  /** New sections, by their scope: the header and its keys. */
  const sections = new Map<string, string[]>();
  for (const [pointer, value] of set) {
    const field = fields.find((candidate) => candidate.pointer === pointer);
    if (!field) return { code: "not-granted" };
    if (field.access === "read") return { code: "read-only" };
    const text = textFromValue(field, value);
    const spot = format.locate(doc, pointer);
    if (text === undefined || !format.writable(text, doc, spot)) return { code: "invalid-value" };
    if (spot === "ambiguous" || spot === "sensitive") return { code: spot };
    if (spot === "opaque") return { code: "unsupported-content" };
    if ("line" in spot) {
      const { valueStart: start, valueEnd: end } = spot;
      const others = edits.get(spot.line) ?? [];
      if (others.some((edit) => start <= edit.end && edit.start <= end)) {
        return { code: "ambiguous" };
      }
      edits.set(spot.line, [...others, { start, end, raw: spot.quoted ? `"${text}"` : text }]);
    } else {
      if (spot.at === undefined) return { code: "unsupported-content" };
      const line = `${spot.key}=${text}`;
      if (spot.section === undefined) {
        insert.set(spot.at, [...(insert.get(spot.at) ?? []), line]);
      } else {
        sections.set(spot.scope, [...(sections.get(spot.scope) ?? [`[${spot.section}]`]), line]);
      }
      added.push({ scope: spot.scope, key: spot.key, text });
    }
  }
  const end = doc.file.lines.length;
  for (const lines of sections.values()) {
    const tail = insert.get(end) ?? [];
    const last = tail[tail.length - 1] ?? doc.file.lines[end - 1]?.text ?? "";
    insert.set(end, [...tail, ...(last.trim() === "" ? [] : [""]), ...lines]);
  }
  const replace = new Map<number, string>();
  for (const [index, ofLine] of edits) {
    const before = doc.file.lines[index]?.text ?? "";
    let line = before;
    for (const { start, end, raw } of ofLine.sort((a, b) => b.start - a.start)) {
      line = line.slice(0, start) + raw + line.slice(end);
    }
    replace.set(index, line);
    const entry = doc.entries.find((one) => one.line === index);
    if (entry === undefined) return { code: "unsupported-content" };
    const stored = line.slice(entry.valueStart, entry.valueEnd + line.length - before.length);
    changed.set(index, entry.quoted ? stored.slice(1, -1) : stored);
  }
  const bytes = rewriteLines(doc.file, replace, insert);
  const after = format.parse(bytes);
  if (isConfigRefusal(after)) return { code: "unsupported-content" };
  const readBack = readLines(format, after, fields).filter((read) => set.has(read.pointer));
  const exact =
    sameEntries(doc, after, changed, added) &&
    readBack.every((read) => read.state === "set" && read.value === set.get(read.pointer));
  return exact ? bytes : { code: "unsupported-content" };
}
