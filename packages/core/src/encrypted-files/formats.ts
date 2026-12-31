/**
 * The values of a dotenv, INI, JSON or YAML file with their names and lines, read without a parser
 * that needs the whole file to be right: a line these don't read is a value too, so that nothing in
 * a file is passed over. YAML is read the way SOPS writes it, one value to a line.
 */

/** One value of a file. */
export interface Leaf {
  /** Its name, with the names it is inside of and its place in a list. */
  path: readonly string[];
  value: string;
  /** Its line, from 1. */
  line: number;
}

export interface ParsedFile {
  values: Leaf[];
  /** The values comments hold, such as a line someone took out; not in YAML or JSON. */
  comments: Leaf[];
  /** Whether a line is there that this format doesn't have. */
  stray: boolean;
}

/**
 * The names a value can be inside of; those further in are left out of its path. No file that SOPS
 * writes comes near, and without an end a crafted one would fill the memory.
 */
const MAX_DEPTH = 100;

const COMMENT = /^\s*[#;]+\s*(?:export\s+)?([\w.-]+)\s*=\s*(\S+)\s*$/;

function comment(text: string, line: number): Leaf[] {
  const match = COMMENT.exec(text);
  return match === null ? [] : [{ path: [match[1] ?? ""], value: scalar(match[2] ?? ""), line }];
}

/** A value without its quotes or the comment after it. One that isn't written right stays whole. */
function scalar(raw: string): string {
  const text = raw.trim();
  const quote = /^(?:"""|["'`])/.exec(text)?.[0];
  if (quote === undefined) return text.replace(/\s#[^\n]*$/, "").trim();
  const end = text.indexOf(quote, quote.length);
  if (end < 0) return text;
  const after = text.slice(end + quote.length).trim();
  return after === "" || after.startsWith("#") ? text.slice(quote.length, end) : text;
}

/** SOPS's own fields in a file without nesting: `age__list_0__map_enc` is `age`, `0`, `enc`. */
const unflattened = (name: string) => name.split(/__(?:list_|map_)/);

const DOTENV_LINE = /^\s*(?:export\s+)?([\w.-]+)\s*=(.*)$/;
const INI_LINE = /^\s*([^\s=[][^=]*)=(.*)$/;

/**
 * A dotenv file, or with `ini` an INI file. SOPS's own fields are under `sops`. With `strict` it
 * stops at the first stray line.
 */
export function parseLines(text: string, { ini = false, strict = false } = {}): ParsedFile {
  const lines = text.split(/\r?\n/);
  const parsed: ParsedFile = { values: [], comments: [], stray: false };
  let section: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const written = lines[i] ?? "";
    const line = i + 1;
    if (written.trim() === "") continue;
    if (/^\s*#/.test(written) || (ini && /^\s*;/.test(written))) {
      parsed.comments.push(...comment(written, line));
      continue;
    }
    const header = ini ? /^\s*\[([^\]]+)\]\s*$/.exec(written) : null;
    if (header !== null) {
      section = [header[1] ?? ""];
      continue;
    }
    const match = (ini ? INI_LINE : DOTENV_LINE).exec(written);
    if (match === null) {
      parsed.stray = true;
      if (strict) return parsed;
      parsed.values.push({ path: section, value: written.trim(), line });
      continue;
    }
    const name = (match[1] ?? "").trim();
    let value = (match[2] ?? "").trim();
    const quote = /^(?:"""|["'`])/.exec(value)?.[0];
    if (quote !== undefined && value.indexOf(quote, quote.length) < 0) {
      let end = i + 1;
      while (end < lines.length && !lines[end]?.includes(quote)) end++;
      if (end < lines.length) {
        value = [value, ...lines.slice(i + 1, end + 1)].join("\n");
        i = end;
      }
    }
    const path =
      section[0] === "sops"
        ? [...section, ...unflattened(name)]
        : !ini && name.startsWith("sops_")
          ? ["sops", ...unflattened(name.slice("sops_".length))]
          : [...section, name];
    parsed.values.push({ path, value: scalar(value), line });
  }
  return parsed;
}

const JSON_TOKEN = /\n|"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g;

/**
 * A JSON object; undefined for anything else, and for one with more inside each other than any real
 * file has. When a name is in one object twice, both of its values are here, although JSON readers
 * see only the last.
 */
export function parseJson(text: string): (ParsedFile & { twice: boolean }) | undefined {
  try {
    if (!/^\s*\{/.test(text)) return undefined;
    JSON.parse(text);
  } catch {
    return undefined;
  }
  const values: Leaf[] = [];
  let twice = false;
  let line = 1;
  /** The objects and lists around the current place; `at` is the name or index in each. */
  const around: { names?: Set<string>; at: string | undefined; empty: boolean }[] = [];
  const add = (value: string) => {
    const top = around.at(-1);
    if (top !== undefined) top.empty = false;
    values.push({ path: around.map(({ at }) => at ?? ""), value, line });
  };
  for (const [token] of text.matchAll(JSON_TOKEN)) {
    const top = around.at(-1);
    if (around.length > MAX_DEPTH) return undefined;
    if (token === "\n") line++;
    else if (token === "{") around.push({ names: new Set(), at: undefined, empty: true });
    else if (token === "[") around.push({ at: "0", empty: true });
    else if (token === "}" || token === "]") {
      around.pop();
      if (top?.empty && around.length > 0) add("");
      const outer = around.at(-1);
      if (outer !== undefined) outer.empty = false;
    } else if (token === ",") {
      if (top !== undefined) top.at = top.names ? undefined : String(Number(top.at) + 1);
    } else if (token === ":") {
      // The name before it is in `at` already.
    } else if (top?.names !== undefined && top.at === undefined) {
      top.at = JSON.parse(token) as string;
      twice ||= top.names.has(top.at);
      top.names.add(top.at);
    } else add(token.startsWith('"') ? (JSON.parse(token) as string) : token);
  }
  return { values, comments: [], stray: false, twice };
}

const YAML_KEY =
  /^("[^"\\]*(?:\\.[^"\\]*)*"|'(?:[^']|'')*'|[^\s"'[\]{},#&*!|>%@`][^\n]*?):(?:\s+([^\n]*))?$/;

/**
 * A YAML file as SOPS writes it; anything else in it (flow lists, anchors) is a plain value. With
 * `strict` it stops at the first stray line.
 */
export function parseYaml(text: string, { strict = false } = {}): ParsedFile {
  const lines = text.split(/\r?\n/);
  const parsed: ParsedFile = { values: [], comments: [], stray: false };
  /** The names and list places around the current line, each with its column. */
  const around: { column: number; name: string; item: boolean }[] = [];
  const leave = (gone: (top: { column: number; item: boolean }) => boolean) => {
    for (let top = around.at(-1); top !== undefined && gone(top); top = around.at(-1)) around.pop();
  };
  for (let i = 0; i < lines.length; i++) {
    const written = lines[i] ?? "";
    const line = i + 1;
    let rest = written.trim();
    if (rest === "" || rest === "---" || rest === "..." || rest.startsWith("#")) continue;
    let column = written.length - written.trimStart().length;
    let item: number | undefined;
    for (let dash = /^-(?:\s+|$)/.exec(rest); dash !== null; dash = /^-(?:\s+|$)/.exec(rest)) {
      leave((top) => top.column > column);
      const last = around.at(-1);
      const next = last?.item && last.column === column ? Number(around.pop()?.name) + 1 : 0;
      if (around.length >= MAX_DEPTH) break;
      around.push({ column, name: String(next), item: true });
      item = column;
      column += dash[0].length;
      rest = rest.slice(dash[0].length);
    }
    if (rest === "") continue;
    const key = YAML_KEY.exec(rest);
    let raw = rest;
    if (key !== null) {
      leave((top) => top.column >= column);
      if (around.length < MAX_DEPTH) {
        around.push({ column, name: scalar(key[1] ?? ""), item: false });
      }
      raw = key[2] ?? "";
      if (raw === "" || raw.startsWith("#")) continue;
    } else if (item === undefined) {
      parsed.stray = true;
      if (strict) return parsed;
    }
    let value = scalar(raw);
    if (/^[|>][-+\d]*(?:\s+#.*)?$/.test(raw)) {
      const inside = key === null ? (item ?? 0) : column;
      const block: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1] ?? "";
        if (next.trim() !== "" && next.length - next.trimStart().length <= inside) break;
        block.push(next.trim());
        i++;
      }
      value = `${block.join("\n").trimEnd()}\n`;
    }
    parsed.values.push({ path: around.map(({ name }) => name), value, line });
  }
  return parsed;
}
