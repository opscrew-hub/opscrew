/**
 * The shared part of the adapters that place a value by its offsets (`cvars`, `xml`, `yaml` and the
 * assignment formats): loading the text, reading and patching granted fields, and the check of the
 * adapter's own output (spec FR-8911).
 *
 * A format scans a file into marks: every token that matters to it (names, values, comments, block
 * ends), in order, each with its offsets. A patch replaces the text of whole values and adds lines
 * for missing ones. The output is then scanned again, and must have exactly the marks of the file
 * before, each moved by the edits in front of it. So a value that ended its own quotes, started a
 * comment or opened a block is caught whatever the format, because it would add or move a mark.
 */
import {
  type ConfigRefusal,
  type ConfigText,
  checkEscapes,
  decodeConfigText,
  encodeConfigText,
  type FieldRead,
  type FieldValue,
  type GameConfigAdapter,
  type GameConfigField,
  type GameConfigFormat,
  isConfigRefusal,
  lineAt,
  type ParsedConfig,
  TooManyItems,
} from "./adapter";
import { textFromValue } from "./lines";

/** One token of a scanned file. `id` says what it is, and is the same after a patch. */
export interface Mark {
  readonly id: string;
  readonly start: number;
  readonly end: number;
}

/** What a format's scan finds: its marks, in the order of the file, without overlaps. */
export interface Scan {
  readonly marks: readonly Mark[];
}

/** A scanned file. */
export interface SpanDoc<S extends Scan> extends ParsedConfig, ConfigText {
  readonly scan: S;
}

/** Text a patch adds at an offset for a missing value: one line, or a part of one. */
export interface Insertion {
  readonly at: number;
  readonly text: string;
}

/** Where a pointer leads. `value` is one of the scan's marks. */
export type SpanSpot<V extends Mark> =
  | { readonly kind: "found"; readonly value: V }
  /** Not there; `add` gives the text that adds it, or is absent when it has no place. */
  | { readonly kind: "missing"; readonly add?: (encoded: string) => Insertion }
  /** There, but no single value the format can place exactly: it reads as `invalid`. */
  | { readonly kind: "opaque" }
  | { readonly kind: "ambiguous" }
  /** There, and named as a secret by the file itself. */
  | { readonly kind: "sensitive" };

/** What a format adds to the shared read and patch. */
export interface SpanFormat<S extends Scan, V extends Mark> {
  readonly id: GameConfigFormat;
  readonly version: number;
  /** Scans the text, or refuses with a line number. */
  scan(text: string): S | ConfigRefusal;
  locate(text: string, scan: S, pointer: string): SpanSpot<V>;
  /** A value's stored text as the field's type. */
  read(
    text: string,
    value: V,
    field: GameConfigField,
  ): { state: "set"; value: FieldValue } | { state: "invalid" };
  /** Whether the field's type may replace `value`; any type may when this is absent. */
  holds?(text: string, value: V, field: GameConfigField): boolean;
  /**
   * The text that holds `plain` (the new value as the field's text, without control characters) in
   * place of `value`, or in an added line when that is undefined; `undefined` when the format can't
   * hold it there.
   */
  write(
    text: string,
    scan: S,
    value: V | undefined,
    field: GameConfigField,
    plain: string,
  ): string | undefined;
}

const UNSUPPORTED: ConfigRefusal = { code: "unsupported-content" };

/** An `unsupported-content` refusal at the line of `offset`. */
export function refuseAt(text: string, offset: number): ConfigRefusal {
  return { code: "unsupported-content", line: lineAt(text, offset) };
}

/**
 * What no new value holds: control characters, the line separators some readers end a line at, and
 * half of a surrogate pair, which UTF-8 can't hold.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cs}/u;

/** The first line ending of `text`, which added lines take; LF when it has none. */
export function eolOf(text: string): string {
  const lf = text.indexOf("\n");
  return lf > 0 && text[lf - 1] === "\r" ? "\r\n" : "\n";
}

/** Text that adds `line` as the file's last line, with a final newline kept, or kept missing. */
export function appendedLine(text: string, line: string): Insertion {
  const eol = eolOf(text);
  const ended = text === "" || text.endsWith("\n");
  return { at: text.length, text: ended ? `${line}${eol}` : `${eol}${line}` };
}

/** The offsets of `text` from `start` to `end` without the spaces, tabs and line ends around it. */
export function trimmed(text: string, start: number, end: number): { start: number; end: number } {
  // Not JavaScript's `trim`, which also takes a no-break space that a game reads as text.
  const blank = (at: number) => " \t\r\n".includes(text[at] ?? "x");
  let from = start;
  let to = end;
  while (from < to && blank(from)) from++;
  while (to > from && blank(to - 1)) to--;
  return { start: from, end: to };
}

/** Decodes a file, refusing a NUL and a CR that no LF follows with their line. */
export function loadText(bytes: Uint8Array): ConfigText | ConfigRefusal {
  const decoded = decodeConfigText(bytes);
  if (isConfigRefusal(decoded)) return decoded;
  const bad = /\0|\r(?!\n)/.exec(decoded.text);
  return bad === null ? decoded : refuseAt(decoded.text, bad.index);
}

interface Replacement {
  readonly value: Mark;
  readonly text: string;
}

/** `text` with whole values replaced and lines added. Added text goes before what is at its place. */
function applyEdits(
  text: string,
  replacements: readonly Replacement[],
  insertions: readonly Insertion[],
): string {
  const edits = [
    ...insertions.map(({ at, text: added }, order) => ({ start: at, end: at, added, order })),
    ...replacements.map(({ value, text: added }) => ({
      start: value.start,
      end: value.end,
      added,
      order: insertions.length,
    })),
  ].sort((a, b) => a.start - b.start || a.order - b.order);
  let out = "";
  let from = 0;
  for (const { start, end, added } of edits) {
    out += text.slice(from, start) + added;
    from = end;
  }
  return out + text.slice(from);
}

/** True when two scans hold the same marks at the same places. */
function sameMarks(a: readonly Mark[], b: readonly Mark[]): boolean {
  return (
    a.length === b.length &&
    a.every((mark, index) => {
      const other = b[index];
      return mark.id === other?.id && mark.start === other.start && mark.end === other.end;
    })
  );
}

/**
 * The marks the output must have outside the added text, and where the added text is: every mark
 * of the file before, moved by the edits in front of it, the replaced values with their new ends.
 */
function movedMarks(
  marks: readonly Mark[],
  replacements: readonly Replacement[],
  insertions: readonly Insertion[],
): { marks: Mark[]; added: { start: number; end: number }[] } {
  const replaced = new Map(replacements.map(({ value, text }) => [value, text]));
  const ordered = [...insertions].sort((a, b) => a.at - b.at);
  const added: { start: number; end: number }[] = [];
  let next = 0;
  let shift = 0;
  const insertUpTo = (offset: number) => {
    for (let one = ordered[next]; one !== undefined && one.at <= offset; one = ordered[++next]) {
      added.push({ start: one.at + shift, end: one.at + shift + one.text.length });
      shift += one.text.length;
    }
  };
  const moved = marks.map((mark) => {
    insertUpTo(mark.start);
    const start = mark.start + shift;
    const text = replaced.get(mark);
    if (text === undefined) return { id: mark.id, start, end: mark.end + shift };
    shift += text.length - (mark.end - mark.start);
    return { id: mark.id, start, end: start + text.length };
  });
  insertUpTo(Number.POSITIVE_INFINITY);
  return { marks: moved, added };
}

/** Makes a format's adapter from its scan and its rules for one value. */
export function spanAdapter<S extends Scan, V extends Mark>(
  format: SpanFormat<S, V>,
): GameConfigAdapter<SpanDoc<S>> {
  /** The format's scan, or `too-large` for a file with more in it than the agent can hold. */
  function scanned(text: string): S | ConfigRefusal {
    try {
      checkEscapes(text);
      return format.scan(text);
    } catch (error) {
      if (error instanceof TooManyItems) return { code: "too-large" };
      throw error;
    }
  }

  function readField(text: string, scan: S, field: GameConfigField): FieldRead {
    const { pointer } = field;
    const spot = format.locate(text, scan, pointer);
    if (spot.kind === "opaque") return { pointer, state: "invalid" };
    if (spot.kind !== "found") return { pointer, state: spot.kind };
    return { pointer, ...format.read(text, spot.value, field) };
  }

  return {
    id: format.id,
    version: format.version,

    parse(bytes) {
      const loaded = loadText(bytes);
      if (isConfigRefusal(loaded)) return loaded;
      const scan = scanned(loaded.text);
      return isConfigRefusal(scan) ? scan : { format: format.id, ...loaded, scan };
    },

    read(doc, fields) {
      return fields.map((field) => readField(doc.text, doc.scan, field));
    },

    patch(doc, set, fields) {
      const { text, scan } = doc;
      const replacements: Replacement[] = [];
      const insertions: Insertion[] = [];
      for (const [pointer, next] of set) {
        const field = fields.find((candidate) => candidate.pointer === pointer);
        if (field === undefined) return { code: "not-granted" };
        if (field.access === "read") return { code: "read-only" };
        const spot = format.locate(text, scan, pointer);
        if (spot.kind === "ambiguous" || spot.kind === "sensitive") return { code: spot.kind };
        if (spot.kind === "opaque") return UNSUPPORTED;
        if (spot.kind === "found" && format.holds?.(text, spot.value, field) === false) {
          return UNSUPPORTED;
        }
        if (spot.kind === "missing" && spot.add === undefined) return UNSUPPORTED;
        const plain = textFromValue(field, next);
        if (plain === undefined || CONTROL_CHARACTERS.test(plain)) return { code: "invalid-value" };
        const value = spot.kind === "found" ? spot.value : undefined;
        const encoded = format.write(text, scan, value, field, plain);
        if (encoded === undefined) return { code: "invalid-value" };
        if (value !== undefined) {
          // Two fields that lead to one value: which of the two would win is a guess.
          if (replacements.some((other) => other.value === value)) return { code: "ambiguous" };
          replacements.push({ value, text: encoded });
        } else {
          const insertion = spot.kind === "missing" ? spot.add?.(encoded) : undefined;
          if (insertion === undefined) return UNSUPPORTED;
          insertions.push(insertion);
        }
      }

      // The self-check (spec FR-8911): scanned again, the output has every mark of the file before,
      // each only moved, and nothing else but the added values; each field reads back as set, and
      // every other granted field reads as it did.
      const after = applyEdits(text, replacements, insertions);
      const rescan = scanned(after);
      if (isConfigRefusal(rescan)) return UNSUPPORTED;
      const expected = movedMarks(scan.marks, replacements, insertions);
      // An empty mark where the added text starts was there before it.
      const isAdded = (mark: Mark) =>
        expected.added.some(
          ({ start, end }) => mark.start >= start && mark.end <= end && mark.end > start,
        );
      const kept = rescan.marks.filter((mark) => !isAdded(mark));
      if (!sameMarks(kept, expected.marks)) return UNSUPPORTED;
      for (const field of fields) {
        const read = readField(after, rescan, field);
        const want = set.has(field.pointer)
          ? { pointer: field.pointer, state: "set", value: set.get(field.pointer) }
          : readField(text, scan, field);
        if (JSON.stringify(read) !== JSON.stringify(want)) return UNSUPPORTED;
      }
      return encodeConfigText({ text: after, bom: doc.bom });
    },
  };
}
