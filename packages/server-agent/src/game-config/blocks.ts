/**
 * The adapters of two games' own formats, both a setting a line in nested blocks (spec FR-8989 and
 * FR-8990, plan.md D18), read as the games' own parsers read them: `unturned`, whose blocks are in
 * braces, and OpenRA's `miniyaml`, whose blocks are nested by tabs or four spaces. A line a person
 * would take another way than the game does is refused with its number.
 */
import { type GameConfigAdapter, ItemList } from "./adapter";
import { valueFromText } from "./lines";
import { parseGameConfigPointer } from "./pointer";
import {
  appendedLine,
  lineAfter,
  type Mark,
  type NewFile,
  type Scan,
  type SpanDoc,
  type SpanSpot,
  spanAdapter,
  trimmed,
  Unplaced,
} from "./spans";

/** A name of the file. With neither a `value` nor a `slot`, what it has is kept whole. */
export interface TreeEntry {
  readonly name: string;
  /** The offset of its name, the first on its line. */
  readonly start: number;
  /** Where its line ends, or its block's `{` line. */
  end: number;
  value?: Mark | undefined;
  /** For a name without a value: where one goes, and what goes in front of it. */
  slot?: { readonly at: number; readonly before: string } | undefined;
  /** What is nested in it, by name (in lower case where case doesn't matter). */
  block?: Map<string, TreeEntry[]>;
}

export interface TreeScan extends Scan {
  readonly root: TreeEntry;
}

interface TreeFormat {
  readonly id: "unturned" | "miniyaml";
  /** Unturned finds a name in any letter case, and has a block only where braces are. */
  readonly caseless: boolean;
  readonly line: (name: string, encoded: string) => string;
  readonly newFile: Omit<NewFile, "line">;
  scan(text: string): TreeScan;
  /** A value's text as the game reads it. */
  decode(raw: string): string;
  /** `plain` in place of the value `raw`, `""` for none. */
  encode(plain: string, raw: string): string;
}

const MAX_DEPTH = 64;
/** .NET's white space on a line, which both games trim or split at. */
const BLANK =
  "\t\v\f \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";

/** `text` without the white space around it, as .NET's `Trim` takes it off. */
function stripped(text: string): string {
  const { start, end } = trimmed(text, 0, text.length, BLANK);
  return text.slice(start, end);
}

function add(parent: TreeEntry, key: string, entry: TreeEntry): void {
  parent.block ??= new Map();
  const same = parent.block.get(key);
  if (same) same.push(entry);
  else parent.block.set(key, [entry]);
}

const newRoot = (): TreeEntry => ({ name: "", start: 0, end: 0, block: new Map() });

function treeAdapter(format: TreeFormat): GameConfigAdapter<SpanDoc<TreeScan>> {
  const { id, caseless, line, scan } = format;

  /** Where a line for a missing `name` of `parent` goes: after its last setting on one line. */
  function adding(text: string, root: TreeEntry, parent: TreeEntry, name: string) {
    let last: TreeEntry | undefined;
    for (const entries of parent.block?.values() ?? []) {
      for (const one of entries) {
        const plain = one.block === undefined && (one.value ?? one.slot) !== undefined;
        if (plain && one.end > (last?.end ?? -1)) last = one;
      }
    }
    const { start, end } = last ?? parent;
    const indent = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
    return (encoded: string) => {
      const added = line(name, encoded);
      if (last === undefined && parent === root) return appendedLine(text, added);
      return lineAfter(text, end, `${indent}${last ? "" : "\t"}${added}`);
    };
  }

  function locate(text: string, { root }: TreeScan, pointer: string): SpanSpot<Mark> {
    const tokens = parseGameConfigPointer(pointer);
    let at = root;
    for (const [index, token] of tokens.entries()) {
      const { block, value, slot } = at;
      if ((block ?? value ?? slot) === undefined) return { kind: "opaque" };
      const [found, second] = block?.get(caseless ? token.toLowerCase() : token) ?? [];
      if (second !== undefined) return { kind: "ambiguous" };
      if (found === undefined) {
        // OpenRA gets a missing block of its first level (spec FR-8990), and no deeper one.
        const [, name] = tokens;
        if (id === "miniyaml" && index === 0 && name !== undefined && tokens.length === 2) {
          const unit = /^ {4}/m.test(text) && !/^\t/m.test(text) ? "    " : "\t";
          const add = (encoded: string) => ({
            at: text.length,
            text: unit + line(name, encoded),
            block: `${token}:`,
          });
          return { kind: "missing", add };
        }
        // A line can add a setting, not the block it is in.
        const holds = block !== undefined || (id === "miniyaml" && slot !== undefined);
        return holds && index === tokens.length - 1
          ? { kind: "missing", add: adding(text, root, at, token) }
          : { kind: "missing" };
      }
      at = found;
    }
    const { value, slot, block } = at;
    if (value !== undefined) return { kind: "found", value };
    if (slot === undefined || block !== undefined) return { kind: "opaque" };
    const add = (encoded: string) => ({ at: slot.at, text: slot.before + encoded });
    return { kind: "missing", add };
  }

  return spanAdapter<TreeScan, Mark>({
    id,
    version: 1,
    newFile: { ...format.newFile, caseless, line },
    scan,
    locate,
    read: (text, { start, end }, field) =>
      valueFromText(field, format.decode(text.slice(start, end))),
    write(text, _scan, value, _field, plain) {
      const encoded = format.encode(plain, value ? text.slice(value.start, value.end) : "");
      const exact = encoded !== "" && stripped(encoded) === encoded;
      return exact && format.decode(encoded) === plain ? encoded : undefined;
    },
  });
}

// ---------------------------------------------------------------------------------------------
// unturned: `Name Value` lines, and `{ … }` or `[ … ]` on the lines after a name.
// ---------------------------------------------------------------------------------------------

const SPACE = new RegExp(`[\r\n${BLANK}]*`, "y");
const WORD = new RegExp(`[^\r\n${BLANK}]+`, "y");
/** What may follow a string or a bracket on its line; the game leaves out one comma. */
const REST = /,?[ \t]*(?:\/[^\r\n]*)?(?=\r?\n|$)/y;
/** An opening bracket, first on the next line. */
const OPENS = new RegExp(`\\r?\\n[${BLANK}]*(?=[[{])`, "y");

function unturnedScan(text: string): TreeScan {
  const marks: Mark[] = new ItemList();
  let at = 0;
  const mark = (id: string, start: number): Mark => {
    const one = { id, start, end: at };
    marks.push(one);
    return one;
  };
  const refuse = (offset: number): never => {
    throw new Unplaced(offset);
  };
  const take = (form: RegExp): string | undefined => {
    form.lastIndex = at;
    const found = form.exec(text)?.[0];
    at += found?.length ?? 0;
    return found;
  };
  /** Reads the rest of a line that says no more. */
  const rest = () => {
    const start = at;
    if ((take(REST) ?? refuse(start)).includes("/")) mark("comment", start);
  };
  const string = (): string => {
    const start = at++;
    for (; text[at] !== '"'; at++) {
      if (text[at] === "\\") at++;
      if (at >= text.length) refuse(start);
    }
    return text.slice(start, ++at);
  };
  /** Reads to the end of the line, which a `\` there would join to the next. */
  const line = (): string => {
    const start = at;
    const lf = text.indexOf("\n", at);
    at = lf === -1 ? text.length : lf;
    if (at > start && text[at - 1] === "\r") at--;
    let slashes = 0;
    while (at - slashes > start && text[at - slashes - 1] === "\\") slashes++;
    return slashes % 2 > 0 ? refuse(start) : text.slice(start, at);
  };

  /** Reads the settings of a block, or a list's values, up to the bracket that closes it. */
  function inside(parent: TreeEntry, close: string, opened: number, depth: number): void {
    if (depth > MAX_DEPTH) refuse(opened);
    for (;;) {
      take(SPACE);
      const start = at;
      const char = text[at] ?? "";
      if (char === close) return;
      if (char === "") refuse(opened);
      if (char === "/") {
        take(/[^\r\n]*/y);
        mark("comment", start);
      } else if (close === "]" && "{[".includes(char)) bracket(newRoot(), depth);
      else if ("{}[]".includes(char)) refuse(start);
      else if (close !== "]") setting(parent, depth);
      else if (char === '"') {
        string();
        take(/,/y);
      } else line();
    }
  }

  /** Reads the bracket here and all that is in it. */
  function bracket(entry: TreeEntry, depth: number): void {
    const start = at++;
    const list = text[start] === "[";
    const before = marks.length;
    mark("open", start);
    rest();
    entry.end = at;
    inside(entry, list ? "]" : "}", start, depth + 1);
    at++;
    if (list) marks.length = before;
    mark(list ? "kept" : "end", list ? start : at - 1);
    rest();
  }

  function setting(parent: TreeEntry, depth: number): void {
    const start = at;
    const quoted = text[at] === '"';
    const word = quoted ? string() : (take(WORD) ?? refuse(start));
    if (word.includes("\n")) refuse(start);
    const name = quoted ? unturnedText(word) : word;
    const entry: TreeEntry = { name, start, end: at };
    mark(`name ${name}`, start);
    if (quoted) take(/,/y);
    const gap = take(/[ \t]*/y);
    const from = at;
    if (text[at] === '"') {
      const several = string().includes("\n");
      const value = mark(several ? "kept" : "value", from);
      if (!several) entry.value = value;
      rest();
    } else {
      const value = line();
      const shown = stripped(value);
      // More white space than the game skips here, or a bracket that it reads as the value.
      if (value[0] !== shown[0] || /^[{[]$/.test(shown)) refuse(from);
      if (value === "") entry.slot = { at, before: gap ? "" : " " };
      else entry.value = mark("value", from);
    }
    entry.end = at;
    if (take(OPENS) !== undefined) {
      // The game takes what is in the brackets, and not a value on the name's line.
      entry.value = undefined;
      entry.slot = undefined;
      const list = text[at] === "[";
      if (!list) entry.block = new Map();
      bracket(list ? newRoot() : entry, depth);
    }
    add(parent, name.toLowerCase(), entry);
  }

  const root = newRoot();
  inside(root, "", 0, 0);
  return { marks, root };
}

function unturnedText(raw: string): string {
  const quoted = raw.startsWith('"');
  return (quoted ? raw.slice(1, -1) : raw).replace(/\\([\s\S])/g, (both, char: string) =>
    char === "n"
      ? "\n"
      : char === "t"
        ? "\t"
        : char === "\\" || (quoted && char === '"')
          ? char
          : both,
  );
}

function unturnedWritten(plain: string, raw: string): string {
  const escaped = plain.replace(/\\/g, "\\\\");
  const bare = !raw.startsWith('"') && plain === stripped(plain) && /^[^"{[]/.test(plain);
  return bare ? escaped : `"${escaped.replace(/"/g, '\\"')}"`;
}

/** `unturned@1`: Unturned's `Config.txt`. */
export const unturnedAdapter = treeAdapter({
  id: "unturned",
  caseless: true,
  line: (name, encoded) => `${unturnedName(name)} ${encoded}`,
  newFile: {
    indent: "\t",
    open: (path) => [unturnedName(path[path.length - 1] ?? ""), "{"],
    close: "}",
  },
  scan: unturnedScan,
  decode: unturnedText,
  encode: unturnedWritten,
});

function unturnedName(name: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(name) ? name : unturnedWritten(name, '"');
}

// ---------------------------------------------------------------------------------------------
// miniyaml: `Name: Value` lines, each as deep as its tabs and fours of spaces.
// ---------------------------------------------------------------------------------------------

function miniyamlScan(text: string): TreeScan {
  const marks: Mark[] = new ItemList();
  const root = newRoot();
  /** What the next line of each depth is nested in; nothing under a blank or a comment line. */
  const parents: (TreeEntry | undefined)[] = [root];
  let deepest = 0;
  for (let offset = 0; offset < text.length; ) {
    const lf = text.indexOf("\n", offset);
    const next = lf === -1 ? text.length : lf + 1;
    const all = text.slice(offset, next).replace(/\r?\n$/, "");
    const hash = all.search(/(?<!\\)#/);
    const code = hash === -1 ? all : all.slice(0, hash);
    const indent = /^[ \t]*/.exec(code)?.[0] ?? "";
    const spaces = indent.replaceAll("\t", "").length;
    const level = indent.length - spaces + Math.floor(spaces / 4);
    const [name = ""] = code.slice(indent.length).split(":", 1);
    const key = stripped(name);
    const colon = indent.length + name.length;
    const rest = code.slice(colon + 1);
    const parent = parents[level];
    // A name the game would leave out, or read in another block than the one it seems to be in.
    const lost = parent === undefined || key === "" || spaces % 4 > 0 || level > MAX_DEPTH;
    if (level > deepest || (lost && code.trim() !== "")) throw new Unplaced(offset);
    let entry: TreeEntry | undefined;
    if (parent !== undefined && key !== "") {
      const start = offset + indent.length + name.indexOf(key);
      entry = { name: key, start, end: offset + all.length };
      marks.push({ id: `name ${level} ${key}`, start, end: start + key.length });
      const plain = stripped(rest);
      if (plain !== "") {
        const from = offset + colon + 1 + rest.indexOf(plain);
        entry.value = { id: "value", start: from, end: from + plain.length };
        marks.push(entry.value);
      } else if (code[colon] === ":") {
        entry.slot = { at: offset + colon + 1, before: " " };
      } else entry.slot = { at: start + key.length, before: ": " };
      add(parent, key, entry);
    }
    if (code.length < all.length) {
      marks.push({ id: "comment", start: offset + code.length, end: offset + all.length });
    }
    parents[level + 1] = entry;
    deepest = level + 1;
    offset = next;
  }
  return { marks, root };
}

/** `miniyaml@1`: OpenRA's `settings.yaml`. */
export const miniyamlAdapter = treeAdapter({
  id: "miniyaml",
  caseless: false,
  line: (name, encoded) => `${name}: ${encoded}`,
  newFile: { indent: "\t", open: (path) => [`${path[path.length - 1]}:`] },
  scan: miniyamlScan,
  // A `\` guards a space at either end, and a `#` that starts no comment.
  decode: (raw) =>
    raw
      .replace(/^\\(?=[ \t])/, "")
      .replace(/(?<=[ \t])\\$/, "")
      .replaceAll("\\#", "#"),
  encode: (plain) => plain.replaceAll("#", "\\#").replace(/^ /, "\\ ").replace(/ $/, " \\"),
});
