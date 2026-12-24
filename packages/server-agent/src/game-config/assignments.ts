/**
 * The adapters of four formats that are assignments in nested blocks (spec FR-8969, plan.md D15):
 * `armacfg` (Arma 3, DayZ), `sii` (both truck simulators, Project CARS), `lua` (Just Cause 2,
 * Necesse) and `toml` (Velocity). One reader holds what they share: comments, strings, brackets and
 * the tree of blocks. Each dialect adds its own grammar, refuses what isn't in it with the line,
 * and evaluates nothing.
 *
 * A value is a string, a number, a boolean or a word that ends on its line. Arrays, inline tables,
 * strings of several lines, a Lua call on one line and any other form are kept whole, and a field
 * on one is `invalid`.
 */
import {
  type ConfigRefusal,
  type GameConfigAdapter,
  type GameConfigField,
  ItemList,
  MAX_CONFIG_ITEMS,
  TooManyItems,
} from "./adapter";
import { valueFromText } from "./lines";
import { parseGameConfigPointer } from "./pointer";
import {
  eolOf,
  type Insertion,
  type Mark,
  type NewFile,
  refuseAt,
  type Scan,
  type SpanDoc,
  type SpanSpot,
  spanAdapter,
  trimmed,
} from "./spans";

type DialectId = "armacfg" | "sii" | "lua" | "toml";

/** A value's place. Its quotes, when it has them, are inside. */
interface Value extends Mark {
  readonly quote: '"' | "'" | "";
}

export interface Block {
  /** Per name (in lower case where case doesn't matter): what has it, more than one if repeated. */
  readonly entries: Map<string, Entry[]>;
}

interface Entry {
  readonly name: string;
  /** `undefined` for a value kept whole. */
  readonly value: Value | Block | undefined;
  /** For a value in this block alone on its line: where a line for another setting goes. */
  readonly line?: { readonly start: number; readonly end: number };
}

export interface AssignmentScan extends Scan {
  readonly root: Block;
}

interface Dialect {
  /** What starts a comment that runs to the line's end. */
  readonly comments: readonly string[];
  /** What starts and ends a longer comment; Lua's are read by {@link Reader.longBracket}. */
  readonly blockComments: boolean;
  /** The marks a string may stand in, and how it holds one of them: `""`, `\"`, or as TOML does. */
  readonly quotes: string;
  readonly strings: "doubled" | "escaped" | "toml";
  /** `//` right after a value is a division, not a comment. */
  readonly divides?: boolean;
  /** Names match whatever their letter case. */
  readonly caseless: boolean;
  readonly document: (reader: Reader) => Block;
  /** A string's text, without its quotes; `undefined` for an escape whose meaning isn't sure. */
  readonly decode: (inner: string, quote: string) => string | undefined;
  /** A string's text as it stands between `quote`, or `undefined` when it can't. */
  readonly encode: (plain: string, quote: string) => string | undefined;
  /** Whether a word without quotes is a string there. */
  readonly bareText: (word: string) => boolean;
  /** The line of a new setting, without its indentation. */
  readonly added: (name: string, encoded: string, inBlock: boolean) => string | undefined;
  /** How a new file's blocks look; absent for a dialect whose files need more (spec FR-8988). */
  readonly newFile?: Pick<NewFile, "indent" | "open" | "close">;
}

/** Why a scan stops: something at `offset` that isn't in the dialect. */
class Unplaced extends Error {
  constructor(readonly offset: number) {
    super("unplaced");
  }
}

const MAX_DEPTH = 64;
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/y;
/** A word or a number without quotes. */
const WORD = /[A-Za-z0-9_.+-]+/y;
/** The numbers every dialect writes the same way. */
const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
/** Lua's comment of several lines. */
const LONG_COMMENT = /--\[=*\[/y;
const CLOSING: Record<string, string> = { "{": "}", "[": "]", "(": ")" };

export const isBlock = (value: Value | Block | undefined): value is Block =>
  value !== undefined && "entries" in value;
const newBlock = (): Block => ({ entries: new Map() });

/** What the dialects' grammars read with: a place in the text, and the marks found so far. */
class Reader {
  at = 0;
  readonly marks: Mark[] = new ItemList();
  private added = 0;
  /** The line {@link ownLine} last looked at: its start, its first character and its end. */
  private line = { start: 0, first: 0, end: -1 };

  constructor(
    readonly text: string,
    readonly dialect: Dialect,
  ) {}

  get char(): string {
    return this.text[this.at] ?? "";
  }

  refuse(offset = this.at): never {
    throw new Unplaced(offset);
  }

  mark(id: string, start: number, end = this.at): void {
    this.marks.push({ id, start, end });
  }

  /** Skips blanks and comments. True when that reached another line or the end of the file. */
  skip(): boolean {
    const from = this.at;
    for (;;) {
      while (this.char !== "" && " \t\r\n".includes(this.char)) this.at++;
      if (!this.comment()) break;
    }
    return this.at === this.text.length || this.text.slice(from, this.at).includes("\n");
  }

  private comment(): boolean {
    const start = this.at;
    if (this.dialect.blockComments && this.text.startsWith("/*", start)) {
      const end = this.text.indexOf("*/", start + 2);
      if (end === -1) this.refuse();
      this.at = end + 2;
    } else if (this.dialect.comments.some((mark) => this.text.startsWith(mark, start))) {
      const long = this.text.startsWith("--[", start) ? this.longBracket(start + 2) : undefined;
      this.at = long ?? this.lineEnd();
    } else {
      return false;
    }
    this.mark("comment", start, trimmed(this.text, start, this.at).end);
    return true;
  }

  /** The end of Lua's `[[ … ]]` or `[=[ … ]=]` at `from`, or `undefined` when none starts there. */
  longBracket(from: number): number | undefined {
    const open = /\[(=*)\[/y;
    open.lastIndex = from;
    const level = open.exec(this.text)?.[1];
    if (level === undefined) return undefined;
    const close = `]${level}]`;
    const end = this.text.indexOf(close, open.lastIndex);
    return end === -1 ? this.refuse(from) : end + close.length;
  }

  /** The offset where the line ends, before its line ending. */
  lineEnd(from = this.at): number {
    const lf = this.text.indexOf("\n", from);
    if (lf === -1) return this.text.length;
    return this.text[lf - 1] === "\r" ? Math.max(lf - 1, from) : lf;
  }

  /** Reads `form` here, or `undefined`. */
  take(form: RegExp): string | undefined {
    form.lastIndex = this.at;
    const found = form.exec(this.text)?.[0];
    if (found !== undefined) this.at += found.length;
    return found;
  }

  /** Reads the one character `char`, or refuses. */
  expect(char: string): void {
    if (this.char !== char) this.refuse();
    this.at++;
  }

  /** The string here. Leaves {@link at} after it; `undefined` when it has several lines. */
  string(): Value | undefined {
    const start = this.at;
    const quote = this.char as '"' | "'";
    const { strings } = this.dialect;
    const toml = strings === "toml";
    const fence = toml && this.text.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
    const escapes = strings === "escaped" || (toml && quote === '"');
    let at = start + fence.length;
    for (; ; at++) {
      const char = this.text[at];
      if (char === undefined) this.refuse(start);
      if (char === "\\" && escapes) at++;
      else if (strings === "doubled" && this.text.startsWith('""', at)) at++;
      else if (this.text.startsWith(fence, at)) break;
    }
    at += fence.length;
    // A toml string of several lines may end in one or two quotes of its own.
    for (let own = 0; own < 2 && fence.length === 3 && this.text[at] === quote; own++) at++;
    this.at = at;
    const several = fence.length === 3 || this.text.slice(start, at).includes("\n");
    return several ? undefined : { id: "value", start, end: at, quote };
  }

  /** Skips the bracket here with everything in it. */
  group(): void {
    const start = this.at;
    const open: string[] = [];
    do {
      const { char } = this;
      const close = CLOSING[char];
      if (close !== undefined) {
        open.push(close);
        this.at++;
      } else if (char === open[open.length - 1]) {
        open.pop();
        this.at++;
      } else if (char === "" || char === "}" || char === "]" || char === ")") {
        this.refuse(start);
      } else if (this.isQuote()) {
        this.string();
      } else {
        this.at++;
      }
      if (open.length > 0) this.skip();
    } while (open.length > 0);
  }

  isQuote(): boolean {
    return this.char !== "" && this.dialect.quotes.includes(this.char);
  }

  /**
   * The value here: a string or a word, or `undefined` for one kept whole. `kept` skips what is
   * neither, up to the value's end; without it, or when it finds nothing, the file is refused.
   */
  value(ends: () => boolean, kept?: () => void): Value | undefined {
    const start = this.at;
    const marks = this.marks.length;
    let value: Value | undefined;
    if (this.isQuote()) value = this.string();
    else if (CLOSING[this.char] !== undefined) this.group();
    else {
      const word = this.take(WORD) ?? "";
      if (this.dialect.divides && this.text.startsWith("//", this.at)) this.refuse(start);
      // Any other word stands for something else: a constant, a time, a number in another form.
      if (NUMBER.test(word) || /^(?:true|false)$/i.test(word) || this.dialect.bareText(word)) {
        value = { id: "value", start, end: this.at, quote: "" };
      }
    }
    if (this.at === start || !this.peek(ends)) {
      if (kept === undefined) this.refuse(start);
      value = undefined;
      kept();
      if (!this.peek(ends)) this.refuse(start);
    }
    this.marks.length = marks;
    if (value) this.marks.push(value);
    else if (this.at > start) this.mark("kept", start);
    return value;
  }

  /** Whether `ends` holds after the blanks and comments here, without going there. */
  private peek(ends: () => boolean): boolean {
    const { at } = this;
    const marks = this.marks.length;
    const found = ends();
    this.at = at;
    this.marks.length = marks;
    return found;
  }

  add(block: Block, name: string, entry: Omit<Entry, "name">): void {
    if (++this.added > MAX_CONFIG_ITEMS) throw new TooManyItems();
    const key = this.dialect.caseless ? name.toLowerCase() : name;
    const same = block.entries.get(key);
    if (same) same.push({ name, ...entry });
    else block.entries.set(key, [{ name, ...entry }]);
  }

  /**
   * The line of the value set from `start` to here, when nothing else but a comment is on it, as
   * the place where another setting's line can go after.
   */
  ownLine(start: number): Entry["line"] {
    const { start: lineStart, first } = this.lineAt(start);
    if (first !== start) return undefined;
    const { end } = this.lineAt(this.at);
    let next = this.at;
    while (next < end && " \t".includes(this.text[next] ?? "")) next++;
    LONG_COMMENT.lastIndex = next;
    const alone =
      next === end ||
      (this.dialect.comments.some((mark) => this.text.startsWith(mark, next)) &&
        !LONG_COMMENT.test(this.text));
    return alone ? { start: lineStart, end } : undefined;
  }

  /** The line `offset` is on, looked up once for all the values on it. */
  private lineAt(offset: number): { start: number; first: number; end: number } {
    if (offset < this.line.start || offset > this.line.end) {
      const start = this.text.lastIndexOf("\n", offset - 1) + 1;
      let first = start;
      while (" \t".includes(this.text[first] ?? "x")) first++;
      this.line = { start, first, end: this.lineEnd(offset) };
    }
    return this.line;
  }
}

// ---------------------------------------------------------------------------------------------
// armacfg: `name = value;`, `name[] = { … };` and `class Name { … };`.
// ---------------------------------------------------------------------------------------------

function armaStatements(reader: Reader, depth: number): Block {
  const block = newBlock();
  if (depth > MAX_DEPTH) reader.refuse();
  for (;;) {
    reader.skip();
    if (reader.char === (depth === 0 ? "" : "}")) return block;
    const start = reader.at;
    const word = reader.take(IDENTIFIER);
    if (word === undefined) reader.refuse(start);
    if (word === "class") {
      reader.skip();
      const name = reader.take(IDENTIFIER);
      if (name === undefined) reader.refuse(start);
      reader.skip();
      if (reader.char === ":") {
        reader.at++;
        reader.skip();
        if (reader.take(IDENTIFIER) === undefined) reader.refuse(start);
        reader.skip();
      }
      reader.expect("{");
      reader.mark(`class ${name}`, start);
      const value = armaStatements(reader, depth + 1);
      const close = reader.at;
      reader.expect("}");
      reader.mark("end", close);
      reader.skip();
      reader.expect(";");
      reader.add(block, name, { value });
      continue;
    }
    const array = reader.take(/[ \t]*\[[ \t]*\]/y) !== undefined;
    reader.skip();
    if (array && reader.char === "+") reader.at++;
    reader.expect("=");
    reader.mark(`${word}${array ? "[]" : ""} =`, start);
    reader.skip();
    const from = reader.at;
    const value = reader.value(
      () => {
        reader.skip();
        return reader.char === ";";
      },
      // An expression, or strings joined with `\n`, on one line.
      () => {
        while (reader.char !== ";") {
          if (reader.isQuote()) reader.string();
          else if (reader.char === "" || "\n{}#/".includes(reader.char)) reader.refuse(from);
          else reader.at++;
        }
      },
    );
    reader.skip();
    reader.expect(";");
    if (array) {
      if (value !== undefined) reader.refuse(from);
      reader.add(block, `${word}[]`, { value });
    } else {
      reader.add(block, word, { value, ...lineOf(reader, start) });
    }
  }
}

const lineOf = (reader: Reader, start: number): Pick<Entry, "line"> => {
  const line = reader.ownLine(start);
  return line ? { line } : {};
};

// ---------------------------------------------------------------------------------------------
// sii: `name: value` lines, in `class : id { … }` inside `SiiNunit { … }`, or alone.
// ---------------------------------------------------------------------------------------------

const SII_NAME = /[A-Za-z_][A-Za-z0-9_.]*/y;
/** Project CARS also takes a name in quotes; one with an escape has no sure end. */
const SII_QUOTED_NAME = /"[^"\\\r\n]+"/y;

function siiDocument(reader: Reader): Block {
  reader.skip();
  const start = reader.at;
  if (reader.take(/SiiNunit(?![A-Za-z0-9_.])/y) === undefined) return siiLines(reader, "");
  const root = newBlock();
  reader.skip();
  reader.expect("{");
  reader.mark("SiiNunit", start);
  for (;;) {
    reader.skip();
    if (reader.text[reader.at] === "}") break;
    if (siiInclude(reader)) continue;
    const from = reader.at;
    const name = reader.take(SII_NAME);
    if (name === undefined) reader.refuse(from);
    reader.skip();
    reader.expect(":");
    reader.skip();
    if (reader.take(/[A-Za-z0-9_.]+/y) === undefined) reader.refuse(from);
    reader.skip();
    reader.expect("{");
    reader.mark(`unit ${name}`, from);
    const value = siiLines(reader, "}");
    reader.at++;
    reader.mark("end", reader.at - 1);
    reader.add(root, name, { value });
  }
  reader.at++;
  reader.mark("end", reader.at - 1);
  reader.skip();
  if (reader.char !== "") reader.refuse();
  return root;
}

/** Keeps an `@include` line. */
function siiInclude(reader: Reader): boolean {
  const start = reader.at;
  if (reader.take(/@include[ \t]+(?=")/y) === undefined) return false;
  if (reader.string() === undefined) reader.refuse(start);
  reader.mark("include", start);
  if (!reader.skip()) reader.refuse(start);
  return true;
}

function siiLines(reader: Reader, end: "" | "}"): Block {
  const block = newBlock();
  // A comment mark right after a word may be a part of it.
  const ends = () =>
    (reader.char === "" || " \t\r\n}".includes(reader.char)) &&
    (reader.skip() || (end === "}" && reader.char === "}"));
  for (;;) {
    reader.skip();
    if (reader.char === end) return block;
    if (siiInclude(reader)) continue;
    const start = reader.at;
    const quoted = end === "" ? reader.take(SII_QUOTED_NAME) : undefined;
    const name = quoted?.slice(1, -1) ?? reader.take(SII_NAME);
    if (name === undefined) reader.refuse(start);
    const array = (quoted === undefined && reader.take(/\[[0-9]*\]/y)) || "";
    reader.take(/[ \t]+/y);
    reader.expect(":");
    reader.mark(`${quoted ?? name}${array}:`, start);
    reader.take(/[ \t]+/y);
    const from = reader.at;
    const value = reader.value(ends, () => {
      // A vector or another form of numbers, up to a comment; nothing that could go on.
      const line = reader.text.slice(from, reader.lineEnd(from));
      const code = line.split(/[ \t](?:#|\/[/*])/, 1)[0] ?? "";
      if (/["'{}]|\/[/*]/.test(code) || code.trim() === "") reader.refuse(from);
      reader.at = trimmed(reader.text, from, from + code.length).end;
    });
    if (array !== "") reader.add(block, `${name}[]`, { value: undefined });
    else reader.add(block, name, { value, ...lineOf(reader, start) });
  }
}

// ---------------------------------------------------------------------------------------------
// lua: `Name = { key = value, … }`, whose values are literals.
// ---------------------------------------------------------------------------------------------

function luaDocument(reader: Reader): Block {
  const block = newBlock();
  for (;;) {
    reader.skip();
    if (reader.char === "") return block;
    const start = reader.at;
    const name = reader.take(IDENTIFIER);
    if (name === undefined || LUA_WORDS.has(name)) reader.refuse(start);
    const value = luaAssigned(reader, start, name, 0, () => reader.skip() || reader.char === ";");
    const line = lineOf(reader, start);
    reader.skip();
    if (reader.char === ";") reader.at++;
    reader.add(block, name, { value, ...line });
  }
}

const LUA_WORDS = new Set(
  `and break do else elseif end false for function goto if in local nil not or repeat return then
  true until while`.split(/\s+/),
);

const LUA_NAME = `(?!(?:${[...LUA_WORDS].join("|")})(?![A-Za-z0-9_]))[A-Za-z_][A-Za-z0-9_]*`;
const LUA_PATH = `${LUA_NAME}(?:\\.${LUA_NAME})*`;
const LUA_ARGUMENT = [
  "-?[0-9]+(?:\\.[0-9]+)?(?![A-Za-z0-9_.])",
  "(?:true|false|nil)(?![A-Za-z0-9_.])",
  LUA_PATH,
  '"(?:[^"\\\\\\r\\n]|\\\\[^\\r\\n])*"',
  "'(?:[^'\\\\\\r\\n]|\\\\[^\\r\\n])*'",
].join("|");
/**
 * A call whose end is sure: on one line, with only numbers, words and strings in it. `//` after it
 * would be a division, not a comment.
 */
const LUA_CALL = new RegExp(
  `${LUA_PATH}[ \\t]*\\([ \\t]*(?:(?:${LUA_ARGUMENT})[ \\t]*(?:,[ \\t]*(?:${LUA_ARGUMENT})[ \\t]*)*)?\\)(?![ \\t]*//)`,
  "y",
);

/** `= value` after a name. */
function luaAssigned(
  reader: Reader,
  start: number,
  name: string,
  depth: number,
  ends: () => boolean,
): Value | Block | undefined {
  reader.skip();
  reader.expect("=");
  reader.mark(`${name} =`, start);
  const after = reader.at;
  const marks = reader.marks.length;
  const nextLine = reader.skip();
  if (reader.char === "{") return luaTable(reader, depth + 1);
  // Necesse writes nothing for an empty value.
  if (nextLine || reader.char === "," || reader.char === "}") {
    if (depth === 0) reader.refuse(start);
    reader.at = after;
    reader.marks.length = marks;
    return undefined;
  }
  return luaValue(reader, ends);
}

function luaValue(reader: Reader, ends: () => boolean): Value | undefined {
  const start = reader.at;
  const long = reader.longBracket(start);
  if (long === undefined) {
    return reader.value(ends, () => {
      reader.at = start;
      if (reader.take(LUA_CALL) === undefined) reader.refuse(start);
    });
  }
  reader.at = long;
  reader.mark("kept", start);
  return undefined;
}

function luaTable(reader: Reader, depth: number): Block {
  const block = newBlock();
  const open = reader.at;
  if (depth > MAX_DEPTH) reader.refuse();
  reader.expect("{");
  reader.mark("{", open);
  const ends = () => {
    const nextLine = reader.skip();
    return reader.char === "," || reader.char === ";" || reader.char === "}" || nextLine;
  };
  for (;;) {
    reader.skip();
    const start = reader.at;
    if (reader.char === "}") {
      reader.at++;
      reader.mark("}", start);
      return block;
    }
    let name: string | undefined;
    if (reader.char === "[" && reader.longBracket(start) === undefined) {
      reader.at++;
      reader.skip();
      const key = reader.isQuote() ? reader.string() : undefined;
      // A key that isn't a string (`[1] = …`) has no name a pointer could give.
      name = key ? luaText(reader.text.slice(key.start + 1, key.end - 1)) : undefined;
      if (key === undefined && reader.take(/-?[0-9]+/y) === undefined) reader.refuse(start);
      if (key !== undefined && name === undefined) reader.refuse(start);
      reader.skip();
      reader.expect("]");
      name ??= "";
    } else {
      const marks = reader.marks.length;
      name = reader.take(IDENTIFIER);
      reader.skip();
      if (name !== undefined && (reader.char !== "=" || LUA_WORDS.has(name))) {
        // A word on its own is a value of the list part.
        name = undefined;
      }
      if (name === undefined) {
        reader.at = start;
        reader.marks.length = marks;
      }
    }
    if (name === undefined) {
      if (reader.char === "{") luaTable(reader, depth + 1);
      else luaValue(reader, ends);
    }
    const value = name === undefined ? undefined : luaAssigned(reader, start, name, depth, ends);
    const valueEnd = reader.at;
    const nextLine = reader.skip();
    const separated = reader.char === "," || reader.char === ";";
    if (separated) reader.at++;
    // Without a separator, only the end of the table may follow.
    else if (reader.char !== "}") reader.refuse(nextLine ? valueEnd : reader.at);
    if (name === undefined || name === "") continue;
    const line = separated ? lineOf(reader, start) : {};
    reader.add(block, name, { value, ...line });
  }
}

const LUA_ESCAPES: Record<string, string> = {
  ...{ a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" },
  ...{ "\\": "\\", '"': '"', "'": "'" },
};

/** Text with the escapes in `known` resolved, `undefined` when it has another one. */
function unescaped(inner: string, form: RegExp, known: (code: string) => string | undefined) {
  let sure = true;
  const out = inner.replace(form, (_all, code: string) => {
    const char = known(code);
    if (char === undefined) sure = false;
    return char ?? "";
  });
  return sure ? out : undefined;
}

const luaText = (inner: string): string | undefined =>
  unescaped(inner, /\\([0-9]{1,3}|[\s\S])/g, (code) => {
    if (!/^[0-9]/.test(code)) return LUA_ESCAPES[code];
    // A byte above 127 is part of a character, whose others may be written another way.
    return Number(code) < 128 ? String.fromCharCode(Number(code)) : undefined;
  });

// ---------------------------------------------------------------------------------------------
// toml: `[table]` headers and `key = value` lines.
// ---------------------------------------------------------------------------------------------

const TOML_KEY = /[A-Za-z0-9_-]+/y;

/** A dotted key's names. */
function tomlKey(reader: Reader): string[] {
  const names: string[] = [];
  for (;;) {
    reader.take(/[ \t]+/y);
    const start = reader.at;
    const quoted = reader.isQuote() ? reader.string() : undefined;
    const name = quoted
      ? tomlText(reader.text.slice(quoted.start + 1, quoted.end - 1), quoted.quote)
      : reader.take(TOML_KEY);
    if (name === undefined) reader.refuse(start);
    names.push(name);
    if (names.length > MAX_DEPTH) reader.refuse(start);
    reader.take(/[ \t]+/y);
    if (reader.char !== ".") return names;
    reader.at++;
  }
}

/**
 * The block `names` lead to from `from`, made when it isn't there; `undefined` when they lead into
 * an array of tables, whose settings have no pointer.
 */
function tomlBlock(reader: Reader, from: Block, names: readonly string[]): Block | undefined {
  let block = from;
  for (const name of names) {
    const [entry] = block.entries.get(name) ?? [];
    if (entry === undefined) {
      const value = newBlock();
      reader.add(block, name, { value });
      block = value;
    } else if (isBlock(entry.value)) {
      block = entry.value;
    } else if (entry.value === undefined) {
      return undefined;
    } else {
      reader.refuse();
    }
  }
  return block;
}

function tomlDocument(reader: Reader): Block {
  const root = newBlock();
  const headers = new Set<Block>();
  let table = root;
  for (;;) {
    reader.skip();
    if (reader.char === "") return root;
    const start = reader.at;
    if (reader.char === "[") {
      const array = reader.text.startsWith("[[", start);
      reader.at += array ? 2 : 1;
      const names = tomlKey(reader);
      for (let left = array ? 2 : 1; left > 0; left--) reader.expect("]");
      reader.mark(`table ${JSON.stringify(names)}`, start);
      const last = names[names.length - 1] ?? "";
      const parent = tomlBlock(reader, root, names.slice(0, -1));
      const own = parent?.entries.get(last)?.[0];
      if (parent !== undefined && array) {
        if (own !== undefined && own.value !== undefined) reader.refuse(start);
        if (own === undefined) reader.add(parent, last, { value: undefined });
      }
      const block = array || parent === undefined ? undefined : tomlBlock(reader, parent, [last]);
      // A table given twice, which TOML refuses, is ambiguous: its name leads to two.
      if (block !== undefined && headers.has(block) && parent !== undefined) {
        reader.add(parent, last, { value: block });
      }
      table = block ?? newBlock();
      headers.add(table);
    } else {
      const names = tomlKey(reader);
      reader.expect("=");
      reader.mark(`${JSON.stringify(names)} =`, start);
      reader.take(/[ \t]+/y);
      const from = reader.at;
      const value = reader.value(
        () => reader.skip(),
        () => {
          // A date with a time, or a number in another form, up to a comment.
          const line = reader.text.slice(from, reader.lineEnd(from));
          const code = line.split("#", 1)[0] ?? "";
          if (!/^[0-9A-Za-z_.:+-][0-9A-Za-z_.:+ -]*[ \t]*$/.test(code)) reader.refuse(from);
          reader.at = trimmed(reader.text, from, from + code.length).end;
        },
      );
      const block = tomlBlock(reader, table, names.slice(0, -1));
      if (block === undefined) reader.refuse(start);
      const line = names.length === 1 ? lineOf(reader, start) : {};
      reader.add(block, names[names.length - 1] ?? "", { value, ...line });
    }
    if (!reader.skip()) reader.refuse();
  }
}

const TOML_ESCAPES: Record<string, string> = {
  ...{ b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" },
};

function tomlText(inner: string, quote: string): string | undefined {
  if (quote === "'") return inner;
  return unescaped(inner, /\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g, (code) => {
    if (code.length === 1) return TOML_ESCAPES[code];
    const point = Number.parseInt(code.slice(1), 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : undefined;
  });
}

// ---------------------------------------------------------------------------------------------
// The dialects.
// ---------------------------------------------------------------------------------------------

/** Marks some readers of these files take for a comment, or an escape, even in a string. */
const UNSURE = /\\|\/\/|\/\*/;
const escaped = (plain: string, quote: string): string =>
  plain.replace(/[\\"']/g, (char) => (char === "\\" || char === quote ? `\\${char}` : char));

const DIALECTS: Record<DialectId, Dialect> = {
  armacfg: {
    comments: ["//"],
    blockComments: true,
    quotes: '"',
    strings: "doubled",
    caseless: true,
    document: (reader) => armaStatements(reader, 0),
    decode: (inner) => inner.replace(/""/g, '"'),
    encode: (plain) => (UNSURE.test(plain) ? undefined : plain.replace(/"/g, '""')),
    bareText: () => false,
    added: (name, encoded) => `${name} = ${encoded};`,
    newFile: { indent: "\t", open: (path) => [`class ${path[path.length - 1]}`, "{"], close: "};" },
  },
  sii: {
    comments: ["#", "//"],
    blockComments: true,
    quotes: '"',
    strings: "escaped",
    caseless: true,
    document: siiDocument,
    decode: (inner) => (inner.includes("\\") ? undefined : inner),
    encode: (plain) => (UNSURE.test(plain) || plain.includes('"') ? undefined : plain),
    // The truck simulators write a string of one word without quotes.
    bareText: (word) => /^(?!(?:true|false|nil)$)[A-Za-z_][A-Za-z0-9_]*$/.test(word),
    added: (name, encoded) => `${name}: ${encoded}`,
  },
  lua: {
    comments: ["--", "//"],
    blockComments: false,
    quotes: "\"'",
    strings: "escaped",
    caseless: false,
    divides: true,
    document: luaDocument,
    decode: luaText,
    encode: escaped,
    bareText: () => false,
    added: (name, encoded, inBlock) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !LUA_WORDS.has(name)
        ? `${name} = ${encoded}${inBlock ? "," : ""}`
        : undefined,
  },
  toml: {
    comments: ["#"],
    blockComments: false,
    quotes: "\"'",
    strings: "toml",
    caseless: false,
    document: tomlDocument,
    decode: tomlText,
    encode: (plain, quote) => (quote === "'" ? plain : escaped(plain, quote)),
    bareText: () => false,
    added: (name, encoded) => `${tomlName(name)} = ${encoded}`,
    newFile: { indent: "", open: (path) => [`[${path.map(tomlName).join(".")}]`] },
  },
};

/** A key of a toml file, in quotes when it needs them. */
function tomlName(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : `"${escaped(name, '"')}"`;
}

/** Where a line for a missing `name` of `block` goes: after its last value alone on a line. */
function addTo(text: string, dialect: Dialect, block: Block, name: string, inBlock: boolean) {
  let after: Entry["line"];
  for (const entries of block.entries.values()) {
    for (const { line } of entries) if (line && line.end > (after?.end ?? -1)) after = line;
  }
  if (after === undefined || dialect.added(name, "", inBlock) === undefined) return undefined;
  const { start, end } = after;
  const indent = /^[ \t]*/.exec(text.slice(start, end))?.[0] ?? "";
  return (encoded: string): Insertion => {
    const line = `${indent}${dialect.added(name, encoded, inBlock)}`;
    const lf = text.indexOf("\n", end);
    return lf === -1
      ? { at: text.length, text: `${eolOf(text)}${line}` }
      : { at: lf + 1, text: `${line}${eolOf(text)}` };
  };
}

function assignmentsAdapter(id: DialectId): GameConfigAdapter<SpanDoc<AssignmentScan>> {
  const dialect = DIALECTS[id];
  const keyOf = (name: string) => (dialect.caseless ? name.toLowerCase() : name);

  function scan(text: string): AssignmentScan | ConfigRefusal {
    const reader = new Reader(text, dialect);
    try {
      const root = dialect.document(reader);
      return { marks: reader.marks, root };
    } catch (error) {
      if (error instanceof Unplaced) return refuseAt(text, error.offset);
      throw error;
    }
  }

  function locate(text: string, { root }: AssignmentScan, pointer: string): SpanSpot<Value> {
    const tokens = parseGameConfigPointer(pointer);
    const leaf = tokens.pop() ?? "";
    let block = root;
    for (const token of tokens) {
      const entries = block.entries.get(keyOf(token)) ?? [];
      if (entries.length > 1) return { kind: "ambiguous" };
      const [entry] = entries;
      if (entry === undefined) return { kind: "missing" };
      if (entry.value === undefined) return { kind: "opaque" };
      if (!isBlock(entry.value)) return { kind: "missing" };
      block = entry.value;
    }
    const entries = block.entries.get(keyOf(leaf)) ?? [];
    if (entries.length > 1) return { kind: "ambiguous" };
    const [entry] = entries;
    if (entry === undefined) {
      const add = addTo(text, dialect, block, leaf, tokens.length > 0);
      return { kind: "missing", ...(add ? { add } : {}) };
    }
    return entry.value === undefined || isBlock(entry.value)
      ? { kind: "opaque" }
      : { kind: "found", value: entry.value };
  }

  function read(text: string, value: Value, field: GameConfigField) {
    const raw = text.slice(value.start, value.end);
    const invalid = { state: "invalid" as const };
    if (field.type === "string") {
      const plain =
        value.quote !== ""
          ? dialect.decode(raw.slice(1, -1), value.quote)
          : dialect.bareText(raw)
            ? raw
            : undefined;
      return plain === undefined ? invalid : { state: "set" as const, value: plain };
    }
    if (value.quote !== "" || (field.type !== "boolean" && !NUMBER.test(raw))) return invalid;
    return valueFromText(field, raw);
  }

  return spanAdapter<AssignmentScan, Value>({
    id,
    version: 1,
    ...(dialect.newFile === undefined
      ? {}
      : { newFile: { ...dialect.newFile, caseless: dialect.caseless, line: dialect.added } }),
    scan,
    locate,
    read,
    // A string where the file has a number, or the other way around, isn't what the game reads.
    holds: (text, value, field) =>
      field.type === "string"
        ? value.quote !== "" || dialect.bareText(text.slice(value.start, value.end))
        : value.quote === "",
    write(text, _scan, value, field, plain) {
      if (field.type === "string") {
        // A quote in a toml string without escapes needs the other kind.
        const literal = value?.quote === "'" && !(id === "toml" && plain.includes("'"));
        const quote = literal ? "'" : '"';
        const inner = dialect.encode(plain, quote);
        return inner === undefined ? undefined : `${quote}${inner}${quote}`;
      }
      if (field.type === "boolean") return /^[\w.-]+$/.test(plain) ? plain : undefined;
      if (!NUMBER.test(plain)) return undefined;
      // In toml a whole number has another type than `1.0`, which a `number` field may need.
      const float =
        id === "toml" &&
        field.type === "number" &&
        !plain.includes(".") &&
        !/^-?[0-9]+$/.test(value === undefined ? "" : text.slice(value.start, value.end));
      return float ? `${plain}.0` : plain;
    },
  });
}

/** `armacfg@1`: Arma 3's and DayZ's `name = value;` files. */
export const armacfgAdapter = assignmentsAdapter("armacfg");
/** `sii@1`: the truck simulators' `.sii` files and Project CARS' `name : value` lines. */
export const siiAdapter = assignmentsAdapter("sii");
/** `lua@1`: files of Lua tables whose values are literals. */
export const luaAdapter = assignmentsAdapter("lua");
/** `toml@1`: TOML 1.0's tables and one-line values. */
export const tomlAdapter = assignmentsAdapter("toml");
