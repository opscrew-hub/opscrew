/**
 * The key=value adapter (research.md R3, "key=value"). Each line is blank, a comment (`#` or `;`
 * first) or `key=value`; anything else, and a line ending in `\` that a reader could continue, is
 * refused with its line number. Values have no escapes and are written as they are.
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

/** A parsed key=value file. */
export type KeyValueDoc = LineDoc;

// The single-line checks legacy edits make today (`GAME_CONFIG_EDIT_CHECKS` in iac-templates): no
// control characters or line separators, no `$`, backtick or `;`, and no `\` at the end.
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
const NOT_WRITABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029$`;]|\\$/;

function parse(bytes: Uint8Array): KeyValueDoc | ConfigRefusal {
  const file = scanLines(bytes);
  if (isConfigRefusal(file)) return file;
  const entries: LineEntry[] = [];
  for (const [index, { text }] of file.lines.entries()) {
    const trimmed = text.trim();
    if (text.endsWith("\\")) return { code: "unsupported-content", line: index + 1 };
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const span = splitKeyValue(text);
    if (!span) return { code: "unsupported-content", line: index + 1 };
    entries.push({ ...span, line: index, scope: "", quoted: false });
  }
  return { format: "keyvalue", file, entries };
}

/** `/<key>`, matched exactly. A key found more than once is `ambiguous`; a missing one goes last. */
function locate(doc: KeyValueDoc, pointer: string): LineSpot {
  const [key, ...rest] = parseGameConfigPointer(pointer);
  if (!key || rest.length > 0) {
    throw new Error(`"${pointer}" is not a key=value pointer: use /<key>.`);
  }
  const matches = doc.entries.filter((entry) => entry.key === key);
  const [only] = matches;
  if (!only) return { scope: "", key, at: doc.file.lines.length };
  return matches.length === 1 ? only : "ambiguous";
}

const lineRules: LineFormat<KeyValueDoc> = {
  parse,
  locate,
  writable: (text) => text.length <= 1024 && text === text.trim() && !NOT_WRITABLE.test(text),
};

/**
 * Reads and patches plain key=value files. A patch keeps the key, the spacing around `=` and the
 * line ending; a missing key goes at the end of the file.
 */
export const keyValueAdapter: GameConfigAdapter<KeyValueDoc> = {
  id: "keyvalue",
  version: 1,
  parse,
  read: (doc, fields) => readLines(lineRules, doc, fields),
  patch: (doc, set, fields) => patchLines(lineRules, doc, set, fields),
};
