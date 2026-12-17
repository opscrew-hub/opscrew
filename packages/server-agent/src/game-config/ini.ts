/**
 * The INI adapter (research.md R3, "INI"). Each line is blank, a comment (`;` or `#` first), a
 * section header `[name]` or `key=value`; anything else is refused with its line number. Keys
 * before the first section are global. Section names match without regard to case, and a section
 * that appears again continues the same one.
 */
import { type ConfigRefusal, type GameConfigAdapter, isConfigRefusal } from "./adapter";
import {
  type LineDoc,
  type LineEntry,
  type LineFormat,
  type LineSpot,
  patchLines,
  readLines,
  scanLines,
  splitKeyValue,
} from "./lines";
import { parseGameConfigPointer } from "./pointer";

/** A parsed INI file. */
export interface IniDoc extends LineDoc {
  /**
   * Per lower-case section (`""` for the globals): the line index a missing key goes before, right
   * after the last header or key line of the section's last block.
   */
  ends: Map<string, number>;
}

const SECTION = /^\[([^\]]+)\]$/;
// A value stays on its line and keeps its meaning: no control characters or line separators, no
// `"` (quotes are the file's), and no `;` or `#`, where some readers cut an inline comment.
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
const NOT_WRITABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029";#]/;

function parse(bytes: Uint8Array): IniDoc | ConfigRefusal {
  const file = scanLines(bytes);
  if (isConfigRefusal(file)) return file;
  const entries: LineEntry[] = [];
  const ends = new Map<string, number>([["", 0]]);
  let scope = "";
  for (const [index, { text }] of file.lines.entries()) {
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith(";") || trimmed.startsWith("#")) continue;
    const header = SECTION.exec(trimmed);
    if (header?.[1]) {
      scope = header[1].toLowerCase();
      ends.set(scope, index + 1);
      continue;
    }
    const span = splitKeyValue(text);
    if (!span) return { code: "unsupported-content", line: index + 1 };
    const raw = text.slice(span.valueStart, span.valueEnd);
    const quoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"');
    entries.push({ ...span, line: index, scope, quoted });
    ends.set(scope, index + 1);
  }
  return { format: "ini", file, entries, ends };
}

/**
 * `/<key>` is a global key, `/<section>/<key>` a section's. A key found more than once in its
 * section (across its blocks), or only with other letter case, is `ambiguous`: the adapter can't
 * tell which line the game reads.
 */
function locate(doc: IniDoc, pointer: string): LineSpot {
  const tokens = parseGameConfigPointer(pointer);
  const key = tokens[tokens.length - 1];
  if (tokens.length > 2 || !key) {
    throw new Error(`"${pointer}" is not an INI pointer: use /<key> or /<section>/<key>.`);
  }
  const scope = tokens.length === 2 ? (tokens[0] ?? "").toLowerCase() : "";
  const wanted = key.toLowerCase();
  const matches = doc.entries.filter(
    (entry) => entry.scope === scope && entry.key.toLowerCase() === wanted,
  );
  const [only] = matches;
  if (!only) return { scope, key, at: doc.ends.get(scope) };
  return matches.length === 1 && only.key === key ? only : "ambiguous";
}

const lineRules: LineFormat<IniDoc> = {
  parse,
  locate,
  writable: (text) => text === text.trim() && !NOT_WRITABLE.test(text),
};

/**
 * Reads and patches INI files. A patch keeps the key, the spacing around `=`, the line ending and
 * double quotes around an old value; a missing key goes at the end of its section's last block,
 * and a missing section is refused.
 */
export const iniAdapter: GameConfigAdapter<IniDoc> = {
  id: "ini",
  version: 1,
  parse,
  read: (doc, fields) => readLines(lineRules, doc, fields),
  patch: (doc, set, fields) => patchLines(lineRules, doc, set, fields),
};
