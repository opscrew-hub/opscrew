/**
 * The YAML adapter (spec FR-8961, plan.md D9): values in block mappings, each alone on its key's
 * line. It is a strict reader of block mappings, block lists, flow collections and scalars, and
 * reads a value only when YAML 1.1 and 1.2 agree on it; its tests compare it with the `yaml` library.
 *
 * It refuses, with the line: a tab in indentation, an anchor, an alias, a tag, a merge key, a
 * complex key, a directive, a second document, children at uneven indentation, a character YAML 1.1
 * ends a line at, and any form it doesn't know. It keeps lists, flow collections, block scalars and
 * scalars of several lines, and places no value in them. It keeps two forms the same way that YAML
 * refuses and SCP: Secret Laboratory writes: `::`, and a text that starts with `%`.
 */
import {
  type ConfigRefusal,
  type GameConfigAdapter,
  type GameConfigField,
  ItemList,
} from "./adapter";
import { valueFromText } from "./lines";
import { parseGameConfigPointer } from "./pointer";
import {
  eolOf,
  type Mark,
  refuseAt,
  type Scan,
  type SpanDoc,
  type SpanSpot,
  spanAdapter,
  trimmed,
} from "./spans";

/** A scalar's place, from its key's `:` to its last character, so it is never empty. */
interface YamlValue extends Mark {
  readonly quote: '"' | "'" | "";
  /** Where the scalar itself starts, or `end` when the key has no value. */
  readonly from: number;
}

interface YamlEntry {
  /** Where the key starts. */
  readonly start: number;
  /** The scalar on the key's line, the mapping below it, or `undefined` for anything else. */
  readonly value: YamlValue | YamlMapping | undefined;
}

export interface YamlMapping {
  /** Per key, by its text: its entries, more than one when it is repeated. */
  readonly entries: ReadonlyMap<string, readonly YamlEntry[]>;
  /** The spaces before each key. */
  readonly indent: string;
}

export interface YamlScan extends Scan {
  readonly root: YamlMapping;
}

export const isMapping = (value: YamlValue | YamlMapping | undefined): value is YamlMapping =>
  value !== undefined && "entries" in value;

/** A line with something on it, or for a `- ` item the part after its dash. */
interface Row {
  /** The column its text starts at. */
  readonly indent: number;
  /** The offsets of its text, without the white space around it. */
  readonly start: number;
  readonly end: number;
}

/** Why a scan stops: something at `offset` it can't place. */
class Unplaced extends Error {
  constructor(readonly offset: number) {
    super("unplaced");
  }
}

/** The deepest nesting read; no game's file comes near it. */
const MAX_DEPTH = 64;
/** The longest key: YAML allows an implicit key 1024 characters. */
const MAX_KEY = 1000;

// Control characters YAML doesn't allow, a byte order mark inside the file, and the characters that
// end a line in YAML 1.1 but not in 1.2.
const NOT_YAML =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]|\p{Cs}/u;
/** What a plain scalar can't start with; `-`, `?` and `:` can when no space follows. */
const PLAIN_START = /^(?:[^\s\-?:,[\]{}#&*!|>'"%@`]|[-?:](?=\S))/;
/** A key's value YAML refuses, but whose end is sure when it is alone on the line. */
const NOT_YAML_VALUE = /^(?:%|::(?=[ \t]+#|[ \t]*$))/;
const SINGLE_QUOTED = /'(?:[^']|'')*'/y;
const DOUBLE_QUOTED = /"(?:[^"\\]|\\[\s\S])*"/y;
const ESCAPE = /\\(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(\r?\n|[\s\S]))/g;
const ESCAPES: Record<string, string> = {
  ...{ "0": "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b" },
  ...{ " ": " ", '"': '"', "\\": "\\", "/": "/", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029" },
};

/** A double-quoted scalar's text with its escapes resolved, or `undefined` for one YAML lacks. */
function unescapeDouble(raw: string): string | undefined {
  let known = true;
  const out = raw.replace(ESCAPE, (_all, x, u, wide, char) => {
    const hex = x ?? u ?? wide;
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (code <= 0x10ffff) return String.fromCodePoint(code);
    } else if (/^\r?\n$/.test(char)) {
      return "";
    } else if (ESCAPES[char] !== undefined) {
      return ESCAPES[char];
    }
    known = false;
    return "";
  });
  return known ? out : undefined;
}

/**
 * Plain text that isn't a string in YAML 1.1 or in 1.2: null, a boolean, a number in any of their
 * forms, a time, and 1.1's `=`.
 */
const NOT_TEXT = [
  /^(?:|~|null|Null|NULL|=|<<)$/,
  /^(?:true|True|TRUE|false|False|FALSE|y|Y|n|N)$/,
  /^(?:yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF)$/,
  /^[-+]?(?:0b[01_]+|0o[0-7_]+|0x[0-9A-Fa-f_]+)$/,
  /^(?=.*[0-9.])[-+]?(?:[0-9][0-9_]*)?(?:\.[0-9_]*)?(?:[eE][-+]?[0-9_]+)?$/,
  /^[-+]?[0-9][0-9_]*(?::[0-9]{1,2})+(?:\.[0-9_]*)?$/,
  /^[-+]?\.(?:inf|Inf|INF)$|^\.(?:nan|NaN|NAN)$/,
  /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:(?:[Tt]|[ \t]+)[0-9].*)?$/,
];
const isText = (plain: string): boolean => !NOT_TEXT.some((form) => form.test(plain));
/** The numbers written the same way in both versions. */
const NUMBER = /^(?:0|-?[1-9][0-9]*|-?(?:0|[1-9][0-9]*)\.[0-9]+)$/;

function scan(text: string): YamlScan | ConfigRefusal {
  const bad = NOT_YAML.exec(text);
  if (bad !== null) return refuseAt(text, bad.index);
  try {
    return new Reader(text).document();
  } catch (error) {
    if (error instanceof Unplaced) return refuseAt(text, error.offset);
    throw error;
  }
}

/** Reads one document, row by row. Every method leaves {@link next} at the first row after it. */
class Reader {
  /** The offset the next row is looked for from, always the start of a line or in an item's row. */
  private next: Row | undefined;
  private readonly marks: Mark[] = new ItemList();

  constructor(private readonly text: string) {}

  document(): YamlScan {
    this.next = this.rowFrom(0);
    const first = this.next;
    if (first && first.indent === 0 && /^---(?:[ \t]|$)/.test(this.rowText(first))) {
      if (!/^---(?:[ \t]+#.*)?$/.test(this.rowText(first))) throw new Unplaced(first.start);
      this.marks.push({ id: "document", start: first.start, end: first.start + 3 });
      this.next = this.rowFrom(this.lineEnd(first.end));
    }
    if (this.next === undefined) {
      return { marks: this.sorted(), root: { entries: new Map(), indent: "" } };
    }
    const root = this.node(-1, 0, 0);
    if (!isMapping(root) || this.next !== undefined) throw new Unplaced(this.next?.start ?? 0);
    return { marks: this.sorted(), root };
  }

  /** The marks in the file's order, without what lies in a span that is kept whole. */
  private sorted(): Mark[] {
    let end = 0;
    return this.marks
      .sort((a, b) => a.start - b.start || b.end - a.end)
      .filter((mark) => {
        if (mark.start < end) return false;
        end = mark.end;
        return true;
      });
  }

  private rowText(row: Row): string {
    return this.text.slice(row.start, row.end);
  }

  /** The offset after the line `offset` is on. */
  private lineEnd(offset: number): number {
    const lf = this.text.indexOf("\n", offset);
    return lf === -1 ? this.text.length : lf + 1;
  }

  /** The first line from `offset` with something on it but a comment. */
  private rowFrom(offset: number): Row | undefined {
    for (let start = offset; start < this.text.length; start = this.lineEnd(start)) {
      const content = trimmed(this.text, start, this.lineEnd(start));
      if (this.text.slice(start, content.start).includes("\t")) throw new Unplaced(start);
      if (content.start === content.end) continue;
      const indent = content.start - start;
      const row = { indent, ...content };
      if (this.text[row.start] === "#") {
        this.marks.push({ id: "comment", start: row.start, end: row.end });
        continue;
      }
      // A directive, a second document or the end of this one.
      if (
        indent === 0 &&
        /^(?:%|(?:---|\.\.\.)(?:[ \t]|$))/.test(this.rowText(row)) &&
        offset > 0
      ) {
        throw new Unplaced(start);
      }
      return row;
    }
    return undefined;
  }

  /**
   * The value at the next row, which is deeper than `parent` and stands for what is before `from`;
   * `undefined` for one kept whole.
   */
  private node(parent: number, depth: number, from: number): YamlMapping | undefined {
    const row = this.next as Row;
    if (depth > MAX_DEPTH) throw new Unplaced(row.start);
    if (/^-(?:[ \t]|$)/.test(this.rowText(row))) {
      this.list(row.indent, depth);
      return undefined;
    }
    if (this.keyOf(row) !== undefined) return this.mapping(row.indent, depth);
    // A text below its key and a comment, which the readers don't agree on.
    if (/^[|>]/.test(this.rowText(row)) || this.text.slice(from, row.start).includes("#")) {
      throw new Unplaced(row.start);
    }
    this.scalarOrFlow(row, row.start, parent);
    return undefined;
  }

  private mapping(indent: number, depth: number): YamlMapping {
    const entries = new Map<string, YamlEntry[]>();
    const first = (this.next as Row).start - indent;
    for (let row = this.next; row !== undefined && row.indent >= indent; row = this.next) {
      if (row.indent > indent) throw new Unplaced(row.start);
      const key = this.keyOf(row);
      if (key === undefined) throw new Unplaced(row.start);
      this.marks.push({ id: `key ${key.text}`, start: row.start, end: key.colon });
      const entry = { start: row.start, value: this.entryValue(row, key.colon, depth) };
      const same = entries.get(key.text);
      if (same) same.push(entry);
      else entries.set(key.text, [entry]);
    }
    return { entries, indent: this.text.slice(first, first + indent) };
  }

  /** The value after the `:` at `colon` in `row`. */
  private entryValue(row: Row, colon: number, depth: number): YamlEntry["value"] {
    const { start: from } = trimmed(this.text, colon + 1, row.end);
    if (from < row.end && this.text[from] !== "#") {
      if (this.text.slice(colon + 1, from).includes("\t")) throw new Unplaced(colon);
      return this.inline(row, from, colon);
    }
    if (from < row.end) this.marks.push({ id: "comment", start: from, end: row.end });
    this.next = this.rowFrom(this.lineEnd(row.end));
    const below = this.next;
    const listHere = below?.indent === row.indent && /^-(?:[ \t]|$)/.test(this.rowText(below));
    if (below === undefined || (below.indent <= row.indent && !listHere)) {
      const value: YamlValue = {
        id: "value",
        start: colon,
        end: colon + 1,
        from: colon + 1,
        quote: "",
      };
      this.marks.push(value);
      return value;
    }
    const mapping = this.node(row.indent, depth + 1, colon);
    if (mapping === undefined) this.kept(colon);
    return mapping;
  }

  /** Marks everything from `start` to the next row as one span that no value is placed in. */
  private kept(start: number): void {
    const end = this.next === undefined ? this.text.length : this.next.start - this.next.indent;
    this.marks.push({ id: "kept", start, end });
  }

  /** A list's items: their rows start with `-` at `indent`. */
  private list(indent: number, depth: number): void {
    if (depth > MAX_DEPTH) throw new Unplaced((this.next as Row).start);
    for (let row = this.next; row !== undefined && row.indent >= indent; row = this.next) {
      const text = this.rowText(row);
      if (row.indent > indent) throw new Unplaced(row.start);
      if (!/^-(?:[ \t]|$)/.test(text)) return;
      const { start } = trimmed(this.text, row.start + 1, row.end);
      const first = this.text[start] ?? "";
      if (start === row.end || first === "#") {
        this.next = this.rowFrom(this.lineEnd(row.end));
        if (this.next !== undefined && this.next.indent > indent)
          this.node(indent, depth + 1, row.end);
        continue;
      }
      if (this.text.slice(row.start, start).includes("\t")) throw new Unplaced(row.start);
      if (first === "|" || first === ">") {
        this.blockScalar(row, start, indent);
        continue;
      }
      this.next = { indent: row.indent + start - row.start, start, end: row.end };
      this.node(indent, depth + 1, start);
    }
  }

  /** A value on its key's line: a scalar that ends there, or `undefined` for one kept whole. */
  private inline(row: Row, from: number, colon: number): YamlValue | undefined {
    if (/^[|>]/.test(this.text.slice(from, row.end))) {
      this.blockScalar(row, from, row.indent);
      this.kept(colon);
      return undefined;
    }
    const refused = NOT_YAML_VALUE.exec(this.text.slice(from, row.end))?.[0];
    if (refused !== undefined) {
      this.plainPart(from + refused.length, row.end);
      this.next = this.rowFrom(this.lineEnd(row.end));
      // It may go on in a deeper line, or a list may follow that belongs to the key.
      if (this.next !== undefined && this.next.indent > row.indent) {
        throw new Unplaced(this.next.start);
      }
      this.kept(colon);
      return undefined;
    }
    const scalar = this.scalarOrFlow(row, from, row.indent);
    if (scalar === undefined) {
      this.kept(colon);
      return undefined;
    }
    const value: YamlValue = { id: "value", start: colon, from, ...scalar };
    this.marks.push(value);
    return value;
  }

  /**
   * The scalar or flow collection at `from` in `row`, whose further lines are deeper than `parent`.
   * Returns a scalar that ends on its line; `undefined` for anything longer.
   */
  private scalarOrFlow(
    row: Row,
    from: number,
    parent: number,
  ): { end: number; quote: YamlValue["quote"] } | undefined {
    const first = this.text[from] ?? "";
    if (first === "[" || first === "{") {
      this.after(this.flow(from, parent), row);
      return undefined;
    }
    if (first === '"' || first === "'") {
      const end = this.quoted(from, parent);
      this.after(end, row);
      return end <= row.end ? { end, quote: first } : undefined;
    }
    if (!PLAIN_START.test(this.text.slice(from, from + 2))) throw new Unplaced(from);
    const code = this.plainPart(from, row.end);
    this.next = this.rowFrom(this.lineEnd(row.end));
    if (this.next === undefined || this.next.indent <= parent) return { end: code, quote: "" };
    // More lines of a plain scalar. A comment ends it, so nothing deeper may follow one.
    let commented = code < row.end;
    let last = row;
    for (
      let line: Row | undefined = this.next;
      line !== undefined && line.indent > parent;
      line = this.next
    ) {
      if (commented || this.text.slice(last.end, line.start).includes("#")) {
        throw new Unplaced(line.start);
      }
      commented = this.plainPart(line.start, line.end) < line.end;
      last = line;
      this.next = this.rowFrom(this.lineEnd(line.end));
    }
    return undefined;
  }

  /** Where the plain text from `from` ends: at `end`, or before a comment. */
  private plainPart(from: number, end: number): number {
    const part = this.text.slice(from, end);
    const hash = part.search(/[ \t]#/);
    const stop = trimmed(this.text, from, hash === -1 ? end : from + hash).end;
    const plain = this.text.slice(from, stop);
    // A `: ` in a plain scalar would start a mapping where none can be.
    const colon = /:(?:[ \t]|$)/.exec(plain);
    if (colon !== null) throw new Unplaced(from + colon.index);
    if (hash !== -1) this.marks.push({ id: "comment", start: from + hash + 1, end });
    return stop;
  }

  /** Checks that only a comment follows a value that ends at `end`, and goes to the next row. */
  private after(end: number, row: Row): void {
    const lineEnd = this.lineEnd(end);
    const rest = trimmed(this.text, end, lineEnd);
    if (rest.start < rest.end) {
      if (this.text[rest.start] !== "#" || rest.start === end) throw new Unplaced(end);
      this.marks.push({ id: "comment", ...rest });
    }
    this.next = this.rowFrom(Math.max(lineEnd, this.lineEnd(row.end)));
  }

  /** The end of the quoted scalar at `from`, whose further lines are deeper than `parent`. */
  private quoted(from: number, parent: number): number {
    const form = this.text[from] === "'" ? SINGLE_QUOTED : DOUBLE_QUOTED;
    form.lastIndex = from;
    const raw = form.exec(this.text)?.[0];
    if (raw === undefined) throw new Unplaced(from);
    if (raw.startsWith('"') && unescapeDouble(raw.slice(1, -1)) === undefined) {
      throw new Unplaced(from);
    }
    this.deeper(raw, from, parent);
    return from + raw.length;
  }

  /** Checks that every further line of `raw`, at `from`, is blank or deeper than `parent`. */
  private deeper(raw: string, from: number, parent: number): void {
    for (const { index } of raw.matchAll(/\n/g)) {
      const line = /^( *)([\s\S]?)/.exec(raw.slice(index + 1, index + 1 + parent + 3));
      const first = line?.[2] ?? "";
      if (first === "\t" || (/[^ \r\n]/.test(first) && (line?.[1] ?? "").length <= parent)) {
        throw new Unplaced(from + index + 1);
      }
    }
  }

  /** The end of the flow collection at `from`: lists and mappings of scalars and collections. */
  private flow(from: number, parent: number): number {
    const { text } = this;
    const open: ("[" | "{")[] = [];
    let at = from;
    // What may come next: a value (or the end), a mapping's `:`, or a `,` (or the end).
    let expect: "value" | "colon" | "comma" = "value";
    let inKey = false;
    const skip = () => {
      for (;;) {
        const space = /[ \t\r\n]*/y;
        space.lastIndex = at;
        const gap = space.exec(text)?.[0] ?? "";
        at += gap.length;
        if (text[at] !== "#") return;
        if (gap === "") throw new Unplaced(at);
        at = this.lineEnd(at);
      }
    };
    for (;;) {
      skip();
      const char = text[at];
      const inside = open[open.length - 1];
      if (char === undefined) throw new Unplaced(from);
      if (char === "]" || char === "}") {
        if (inside !== (char === "]" ? "[" : "{") || expect === "colon") throw new Unplaced(at);
        open.pop();
        at++;
        expect = "comma";
        inKey = false;
        if (open.length === 0) break;
        continue;
      }
      if (expect === "comma") {
        if (char !== ",") throw new Unplaced(at);
        at++;
        expect = "value";
        inKey = inside === "{";
        skip();
        if (text[at] === ",") throw new Unplaced(at);
        continue;
      }
      if (expect === "colon") {
        if (char !== ":" || !/\s/.test(text[at + 1] ?? "")) throw new Unplaced(at);
        at++;
        expect = "value";
        inKey = false;
        skip();
        // `{a: }` and `{a: , b: 1}` have no value.
        if (text[at] === ",") expect = "comma";
        continue;
      }
      if (char === "[" || char === "{") {
        if (inKey || open.length > MAX_DEPTH) throw new Unplaced(at);
        open.push(char);
        at++;
        inKey = char === "{";
        skip();
        if (text[at] === ",") throw new Unplaced(at);
        continue;
      }
      if (char === '"' || char === "'") {
        const end = this.quoted(at, parent);
        if (inKey && text.slice(at, end).includes("\n")) throw new Unplaced(at);
        at = end;
      } else {
        const plain = /[^\s,[\]{}#:](?:[^\r\n,[\]{}#:]|:(?=[^\s,[\]{}])|(?<=\S)#)*/y;
        plain.lastIndex = at;
        const length = plain.exec(text)?.[0].length ?? 0;
        const word = text.slice(at, trimmed(text, at, at + length).end);
        if (!PLAIN_START.test(word) || word === "<<") throw new Unplaced(at);
        if (word.length > MAX_KEY && inKey) throw new Unplaced(at);
        at += word.length;
      }
      expect = inKey ? "colon" : "comma";
    }
    this.deeper(text.slice(from, at), from, parent);
    return at;
  }

  /** The block scalar whose `|` or `>` is at `from` in `row`. Its lines are deeper than `parent`. */
  private blockScalar(row: Row, from: number, parent: number): void {
    const header = /^[|>](?:[-+]?([1-9])?|([1-9])[-+])(?:[ \t]+#.*)?$/.exec(
      this.text.slice(from, row.end),
    );
    if (header === null) throw new Unplaced(from);
    const given = header[1] ?? header[2];
    let indent = given === undefined ? undefined : Math.max(parent, 0) + Number(given);
    let blank = 0;
    let at = this.lineEnd(row.end);
    for (; at < this.text.length; at = this.lineEnd(at)) {
      const line = this.text.slice(at, this.lineEnd(at)).replace(/\r?\n$/, "");
      const spaces = /^ */.exec(line)?.[0].length ?? 0;
      if (spaces === line.length) {
        blank = Math.max(blank, spaces);
        continue;
      }
      if (spaces <= parent) break;
      if (indent === undefined) {
        // Blank lines deeper than the first line of text, which YAML refuses.
        if (blank > spaces) throw new Unplaced(at);
        indent = spaces;
      }
      if (spaces < indent) {
        // Only a comment may follow the text at a depth between the key's and the text's.
        if (line[spaces] === "#") break;
        throw new Unplaced(at);
      }
    }
    this.next = this.rowFrom(at);
  }

  /** A row's key and its `:`, or `undefined` when it isn't one of a mapping. */
  private keyOf(row: Row): { text: string; colon: number } | undefined {
    const line = this.rowText(row);
    const first = line[0] ?? "";
    let raw: string | undefined;
    let key: string | undefined;
    if (first === '"' || first === "'") {
      const form = first === "'" ? SINGLE_QUOTED : DOUBLE_QUOTED;
      form.lastIndex = 0;
      raw = form.exec(line)?.[0];
      const inner = raw?.slice(1, -1);
      key = first === "'" ? inner?.replace(/''/g, "'") : unescapeDouble(inner ?? "");
      if (raw === undefined || !/^ *:(?:[ \t]|$)/.test(line.slice(raw.length))) return undefined;
    } else {
      if (first === "[" || first === "{") return undefined;
      if (!PLAIN_START.test(line)) {
        // `|` and `>` are refused where a scalar is read; the rest have no place anywhere.
        if (first === "|" || first === ">") return undefined;
        throw new Unplaced(row.start);
      }
      const colon = /:(?:[ \t]|$)/.exec(line);
      const comment = /\s#/.exec(line);
      if (colon === null || (comment !== null && comment.index < colon.index)) return undefined;
      raw = line.slice(0, trimmed(line, 0, colon.index).end);
      key = raw;
      if (raw.includes("\t") || line.slice(raw.length, colon.index).includes("\t")) {
        throw new Unplaced(row.start);
      }
    }
    if (key === undefined || key === "<<" || raw.length > MAX_KEY) throw new Unplaced(row.start);
    return { text: key, colon: row.start + line.indexOf(":", raw.length) };
  }
}

/** Where a line for a missing key of `mapping` goes: after its last value on one line. */
function addTo(text: string, mapping: YamlMapping, key: string) {
  if (mapping.entries.size === 0) return undefined;
  return (encoded: string) => {
    const eol = eolOf(text);
    let after = -1;
    let first = text.length;
    for (const entries of mapping.entries.values()) {
      for (const { start, value } of entries) {
        first = Math.min(first, start);
        if (value !== undefined && !isMapping(value)) after = Math.max(after, value.end);
      }
    }
    const line = `${mapping.indent}${writtenText(key)}: ${encoded}`;
    if (after === -1) return { at: first - mapping.indent.length, text: `${line}${eol}` };
    const lf = text.indexOf("\n", after);
    return lf === -1
      ? { at: text.length, text: `${eol}${line}` }
      : { at: lf + 1, text: `${line}${eol}` };
  };
}

/** `plain` as it stands, when both versions read it back as this text; otherwise in quotes. */
function writtenText(plain: string): string {
  const bare =
    PLAIN_START.test(plain) &&
    plain === plain.trim() &&
    isText(plain) &&
    !/:(?:\s|$)|\s#/.test(plain);
  return bare ? plain : `'${plain.replace(/'/g, "''")}'`;
}

function locate(text: string, { root }: YamlScan, pointer: string): SpanSpot<YamlValue> {
  const tokens = parseGameConfigPointer(pointer);
  const leaf = tokens.pop() ?? "";
  let mapping = root;
  for (const token of tokens) {
    const entries = mapping.entries.get(token) ?? [];
    if (entries.length > 1) return { kind: "ambiguous" };
    const [entry] = entries;
    if (entry === undefined) return { kind: "missing" };
    // The key may be in a list or a flow collection, where no value is placed.
    if (entry.value === undefined) return { kind: "opaque" };
    if (!isMapping(entry.value)) return { kind: "missing" };
    mapping = entry.value;
  }
  const entries = mapping.entries.get(leaf) ?? [];
  if (entries.length > 1) return { kind: "ambiguous" };
  const [entry] = entries;
  if (entry === undefined) {
    const add = addTo(text, mapping, leaf);
    return { kind: "missing", ...(add ? { add } : {}) };
  }
  return entry.value === undefined || isMapping(entry.value)
    ? { kind: "opaque" }
    : { kind: "found", value: entry.value };
}

function read(text: string, value: YamlValue, field: GameConfigField) {
  const raw = text.slice(value.from, value.end);
  if (field.type === "string") {
    if (value.quote === "'") {
      return { state: "set" as const, value: raw.slice(1, -1).replace(/''/g, "'") };
    }
    if (value.quote === '"') {
      // `\/` is only in YAML 1.2.
      const plain = /(?<!\\)(?:\\\\)*\\\//.test(raw) ? undefined : unescapeDouble(raw.slice(1, -1));
      if (plain !== undefined) return { state: "set" as const, value: plain };
    } else if (isText(raw)) {
      return { state: "set" as const, value: raw };
    }
    return { state: "invalid" as const };
  }
  if (value.quote !== "") return { state: "invalid" as const };
  if (field.type !== "boolean" && !NUMBER.test(raw)) return { state: "invalid" as const };
  return valueFromText(field, raw);
}

/** The adapter of YAML files, `yaml@1`. */
export const yamlAdapter: GameConfigAdapter<SpanDoc<YamlScan>> = spanAdapter<YamlScan, YamlValue>({
  id: "yaml",
  version: 1,
  newFile: {
    indent: "  ",
    line: (name, encoded) => `${writtenText(name)}: ${encoded}`,
    open: (path) => [`${writtenText(path[path.length - 1] ?? "")}:`],
  },
  scan,
  locate,
  read,
  write(text, _scan, value, field, plain) {
    if (NOT_YAML.test(plain)) return undefined;
    let written = plain;
    if (field.type === "string") {
      written =
        value?.quote === '"'
          ? `"${plain.replace(/["\\]/g, "\\$&")}"`
          : value?.quote === "'"
            ? `'${plain.replace(/'/g, "''")}'`
            : writtenText(plain);
    } else if (field.type === "boolean" ? !/^[\w.-]+$/.test(plain) : !NUMBER.test(plain)) {
      // An exponent (`1e-7`) is text in YAML 1.1.
      return undefined;
    }
    if (value === undefined) return written;
    const gap = text.slice(value.start, value.from);
    return `${gap === ":" ? ": " : gap}${written}`;
  },
});
