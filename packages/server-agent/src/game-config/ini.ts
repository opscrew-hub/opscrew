/**
 * The INI adapter (research.md R3, "INI"). Each line is blank, a comment (`;` or `#` first), a
 * section header `[name]` or `key=value`; anything else is refused with its line number. Keys
 * before the first section are global. Section names match without regard to case, and a section
 * that appears again continues the same one. A value written as `(Name=Value,…)` can be read and
 * patched one member at a time (spec FR-8964). A key on a line the agent leaves as it is
 * ({@link joinedLines}, or one with a section or a key behind a `|`) is `invalid`, and a section
 * header on the first kind of line, or one with a very long name, refuses the file.
 */
import {
  type ConfigRefusal,
  type FieldValue,
  type GameConfigAdapter,
  isConfigRefusal,
  MAX_CONFIG_SETTINGS,
  patchOfEmpty,
  TooManyItems,
} from "./adapter";
import {
  afterBars,
  INI_NOT_WRITABLE,
  joinedLines,
  type LineDoc,
  type LineEntry,
  type LineFile,
  type LineFormat,
  type LineSpot,
  patchLines,
  readLines,
  scanLines,
  splitKeyValue,
} from "./lines";
import { parsePacked } from "./packed";
import { parseGameConfigPointer } from "./pointer";
import { isSecretConfigName } from "./values";

/** A parsed INI file. */
export interface IniDoc extends LineDoc {
  /**
   * Per lower-case section (`""` for the globals): the line index a missing key goes before, right
   * after the last header or key line of the section's last block; `undefined` when that line
   * is one the agent leaves as it is, and for a section that only a header the agent doesn't read
   * as its own may name.
   */
  ends: Map<string, number | undefined>;
  /** Whether a new section can go after the last line: not after one that the next may continue. */
  open: boolean;
}

export const SECTION = /^\[([^\]]+)\]$/;
/** A section's name that a new header can hold: no space at its ends, and nothing that ends it. */
const NEW_SECTION = /^(?! )[ !#-Z^-z~]{1,256}(?<! )$/;
/** The longest section name: every setting in the section carries it, in a small heap. */
const MAX_SECTION = 1024;
// A value stays on its line and keeps its meaning: no control characters or line separators, no
// `"` (quotes are the file's), and no `;` or `#`, where some readers cut an inline comment.
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
const NOT_WRITABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029";#]/;
/** A packed member's word, without quotes: nothing that could end it. */
const WORD = /^[A-Za-z0-9_.+-]+$/;

function parse(bytes: Uint8Array): IniDoc | ConfigRefusal {
  const file = scanLines(bytes);
  if (isConfigRefusal(file)) return file;
  try {
    return parseLines(file);
  } catch (error) {
    if (error instanceof TooManyItems) return { code: "too-large" };
    throw error;
  }
}

function parseLines(file: LineFile): IniDoc | ConfigRefusal {
  const entries: LineEntry[] = [];
  const ends = new Map<string, number | undefined>([["", 0]]);
  const joined = joinedLines(file.lines);
  let scope = "";
  /**
   * The section behind a `|`, or in a header with a note, since the last header: the keys after it
   * may be in either.
   */
  let other: string | undefined;
  const add = (entry: Omit<LineEntry, "scope" | "joined">, sure: boolean) => {
    const { key, line, valueStart, valueEnd, quoted } = entry;
    // Written out, because a spread takes several times the memory, and a file has thousands.
    const put = (inScope: string, joined: boolean) =>
      entries.push({ key, line, valueStart, valueEnd, quoted, scope: inScope, joined });
    put(scope, !sure || other !== undefined);
    if (other !== undefined) put(other, true);
    if (entries.length > MAX_CONFIG_SETTINGS) throw new TooManyItems();
  };
  /** The section is neither there for sure nor missing, unless a header of its own says more. */
  const unsure = (name: string) => {
    if (!ends.has(name)) ends.set(name, undefined);
  };
  for (const [index, { text }] of file.lines.entries()) {
    const trimmed = text.trim();
    const comment = trimmed.startsWith(";") || trimmed.startsWith("#");
    const parts = comment ? [] : afterBars(text).filter((part) => /^\s*\[|=/.test(part));
    const sure = joined[index] !== true && parts.length === 0;
    if (trimmed !== "" && !comment) {
      const header = SECTION.exec(trimmed);
      if (header?.[1]) {
        if (joined[index] || header[1].length > MAX_SECTION) {
          return { code: "unsupported-content", line: index + 1 };
        }
        scope = header[1].toLowerCase();
        other = undefined;
        ends.set(scope, index + 1);
        // A game may trim `[ Server ]` or cut a note after it, and then a new `[Server]` is a second.
        unsure(scope.trim());
      } else {
        const span = splitKeyValue(text);
        if (!span) return { code: "unsupported-content", line: index + 1 };
        const raw = text.slice(span.valueStart, span.valueEnd);
        const quoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"');
        add({ ...span, line: index, quoted }, sure);
        ends.set(scope, sure && other === undefined ? index + 1 : undefined);
        // `[Server] ; a=b`: a game that cuts the note has a header here, and the next keys in it.
        const [, near, note] = /^\[([^\]]*)\]\s*(;|#|\/\/)?/.exec(trimmed) ?? [];
        if (near !== undefined) {
          if (near.length > MAX_SECTION) return { code: "unsupported-content", line: index + 1 };
          unsure(near.trim().toLowerCase());
          if (note !== undefined) {
            other = near.trim().toLowerCase();
            ends.set(scope, undefined);
          }
        }
      }
    }
    for (const part of parts) {
      const section = /^\s*\[([^\]]*)/.exec(part)?.[1];
      if (section !== undefined && section.length > MAX_SECTION) {
        return { code: "unsupported-content", line: index + 1 };
      }
      const key = part.slice(0, part.indexOf("=")).trim();
      if (section !== undefined) {
        other = section.toLowerCase();
        unsure(other);
      } else add({ key, line: index, valueStart: 0, valueEnd: 0, quoted: false }, false);
      ends.set(scope, undefined);
    }
  }
  return { format: "ini", file, entries, ends, open: joined[joined.length - 1] === true };
}

/** The line a one-member pointer is on, its value's members, and the raw text they are in. */
function packedOf(doc: IniDoc, entry: LineEntry) {
  const raw = doc.file.lines[entry.line]?.text.slice(entry.valueStart, entry.valueEnd) ?? "";
  return { raw, members: parsePacked(raw) };
}

/** One member of the packed value at `entry`, as a place on its line. */
function locateMember(doc: IniDoc, entry: LineEntry, name: string): LineSpot {
  const { members } = packedOf(doc, entry);
  if (members === undefined) return "opaque";
  const matches = members.filter((one) => one.name.toLowerCase() === name.toLowerCase());
  const [member] = matches;
  // Which value a new member would need, quoted or not, isn't known, so none is added.
  if (member === undefined) return { scope: entry.scope, key: name, at: undefined };
  if (matches.length > 1 || member.name !== name) return "ambiguous";
  // The plan's schema refuses these names; this is the place that must never return one.
  if (isSecretConfigName(name)) return "sensitive";
  if (member.form === false) return "opaque";
  return {
    ...entry,
    valueStart: entry.valueStart + member.start,
    valueEnd: entry.valueStart + member.end,
    quoted: member.form === "quoted",
    member: true,
  };
}

/** True when every packed value but the members of `set` has the same bytes in both files. */
function keepsMembers(before: IniDoc, after: IniDoc, set: ReadonlyMap<string, FieldValue>) {
  for (const pointer of set.keys()) {
    const [section = "", key = "", member] = parseGameConfigPointer(pointer);
    if (member === undefined) continue;
    const others = [before, after].map((doc) => {
      const spot = locateKey(doc, section, key);
      if (typeof spot === "string" || !("line" in spot)) return undefined;
      const { raw, members } = packedOf(doc, spot);
      const changed = new Set([...set.keys()].filter((one) => sameValue(one, pointer)).map(nameOf));
      return members?.map(({ name, start, end }) =>
        changed.has(name) ? [name] : [name, raw.slice(start, end)],
      );
    });
    if (others[0] === undefined || JSON.stringify(others[0]) !== JSON.stringify(others[1])) {
      return false;
    }
  }
  return true;
}

const nameOf = (pointer: string): string => parseGameConfigPointer(pointer)[2] ?? "";
/** True when two pointers name members of one packed value. */
const sameValue = (a: string, b: string): boolean => {
  const [x, y] = [parseGameConfigPointer(a), parseGameConfigPointer(b)];
  return (
    x.length === 3 && x[0]?.toLowerCase() === y[0]?.toLowerCase() && x[1] === y[1] && y.length === 3
  );
};

/**
 * `/<key>` is a global key, `/<section>/<key>` a section's, and `/<section>/<key>/<member>` one
 * member of a packed value. A key found more than once in its
 * section (across its blocks), or only with other letter case, is `ambiguous`: the adapter can't
 * tell which line the game reads.
 */
function locate(doc: IniDoc, pointer: string): LineSpot {
  const tokens = parseGameConfigPointer(pointer);
  const [first = "", second, member] = tokens;
  if (tokens.length > 3 || !tokens[tokens.length - 1]) {
    throw new Error(`"${pointer}" is not an INI pointer: use /<key> or /<section>/<key>.`);
  }
  const spot = second === undefined ? locateKey(doc, "", first) : locateKey(doc, first, second);
  if (member === undefined || typeof spot === "string") return spot;
  // The packed value itself is missing, and a member alone can't stand for it.
  return "line" in spot
    ? locateMember(doc, spot, member)
    : { scope: spot.scope, key: member, at: undefined };
}

function locateKey(doc: IniDoc, section: string, key: string): LineSpot {
  const scope = section.toLowerCase();
  const wanted = key.toLowerCase();
  const matches = doc.entries.filter(
    (entry) => entry.scope === scope && entry.key.toLowerCase() === wanted,
  );
  const [only] = matches;
  if (!only) {
    // A section that isn't there goes at the end of the file.
    return doc.ends.has(scope) || doc.open || !NEW_SECTION.test(section)
      ? { scope, key, at: doc.ends.get(scope) }
      : { scope, key, at: doc.file.lines.length, section };
  }
  if (matches.length > 1 || only.key !== key) return "ambiguous";
  return only.joined ? "opaque" : only;
}

const lineRules: LineFormat<IniDoc> = {
  parse,
  locate,
  writable: (text, _doc, spot) =>
    text === text.trim() &&
    !NOT_WRITABLE.test(text) &&
    !INI_NOT_WRITABLE.test(text) &&
    // In a packed value a bare word stays one, and a `\` may be an escape.
    (typeof spot === "string" ||
      !("line" in spot) ||
      !spot.member ||
      (spot.quoted ? !text.includes("\\") : WORD.test(text))),
};

/**
 * Reads and patches INI files. A patch keeps the key, the spacing around `=`, the line ending and
 * double quotes around an old value; a missing key goes at the end of its section's last block,
 * and a missing section goes, with its new keys, at the end of the file (spec FR-8987).
 */
export const iniAdapter: GameConfigAdapter<IniDoc> = {
  id: "ini",
  version: 2,
  parse,
  create: (set, fields) => patchOfEmpty(iniAdapter, set, fields),
  read: (doc, fields) => readLines(lineRules, doc, fields),
  patch(doc, set, fields) {
    const bytes = patchLines(lineRules, doc, set, fields);
    if (isConfigRefusal(bytes)) return bytes;
    const after = parse(bytes);
    const kept = !isConfigRefusal(after) && keepsMembers(doc, after, set);
    return kept ? bytes : { code: "unsupported-content" };
  },
};
