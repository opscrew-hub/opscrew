import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeRegExp } from "../text";

/** What can be a token in code: a string, a comment, a regular expression, a backtick or a brace. */
const CODE =
  /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/|\/(?<=(?:^|[(,=:[!&|?{};\n>]|\breturn)\s*\/)(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/|[`{}]/g;
/** What can end or interrupt a template's own text. */
const TEMPLATE = /\\[\s\S]|`|\$\{/g;

/** `text` with its comments blanked out: every other character stays where it was. */
function withoutComments(text: string): string {
  let out = "";
  let at = 0;
  const open: string[] = [];
  for (;;) {
    const inTemplate = open.at(-1) === "`";
    const token = inTemplate ? TEMPLATE : CODE;
    token.lastIndex = at;
    const match = token.exec(text);
    if (match === null) return out + text.slice(at);
    const [found] = match;
    const comment = !inTemplate && (found.startsWith("//") || found.startsWith("/*"));
    out += text.slice(at, match.index) + (comment ? found.replace(/[^\n]/g, " ") : found);
    at = match.index + found.length;
    if (found === "`" && !inTemplate) open.push(found);
    else if (found === "${" || found === "{") open.push("{");
    else if (found === "`" || found === "}") open.pop();
  }
}

/** The ids a guard looks for. */
export interface ComparedIds {
  /** Ids no code may compare anything with. */
  ids: Iterable<string>;
  /** Ids too common as words for that: found only where a `.id` is compared with one. */
  ownIds?: Iterable<string>;
}

/** One of `ids` in quotes, as a regular expression's source; it never matches when there are none. */
function quoted(ids: Iterable<string>): string {
  const any = [...ids].map(escapeRegExp).join("|");
  return any === "" ? "(?!)" : `"(?:${any})"`;
}

/** Where `code` compares something with one of the ids: the offset of the id. */
function comparisonsIn(code: string, { ids, ownIds = [] }: ComparedIds): number[] {
  const id = quoted(ids);
  const own = quoted(ownIds);
  const forms = [
    `(?:[!=]==|\\?\\?|\\bcase)\\s*(?<id>${id})`,
    `(?<id>${id})\\s*(?:[!=]==|\\?\\?)`,
    `\\.id\\s*[!=]==\\s*(?<id>${own})`,
    `(?<id>${own})\\s*[!=]==\\s*[\\w.?]+\\.id\\b`,
    // A list asked whether it has something: each id in it.
    `(?<id>${id})(?=(?:\\s*,\\s*"[^"\\n]*")*\\s*,?\\s*\\](?:\\s*as\\s[^()]*\\))?\\s*\\.includes\\()`,
  ];
  const found = forms.flatMap((form) =>
    [...code.matchAll(new RegExp(form, "dg"))].map((m) => m.indices?.groups?.id?.[0] ?? m.index),
  );
  return [...new Set(found)].sort((a, b) => a - b);
}

/**
 * Each line that compares something with one of `ids`, in the `.ts` files under `dir` but those
 * `skip` names (by their path from `dir`, with `/`): `file:line: the line`, sorted by file. A guard
 * that shared code reads what differs by cloud or Git host from its own table and never asks for
 * one by name (feature 119). It finds `===`, `!==`, `??` and `case` with an id, and an id in a list
 * asked with `.includes(`; comments don't count.
 */
export function comparisonsUnder(
  dir: string,
  ids: ComparedIds,
  skip: (file: string) => boolean,
): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !skip(file))
    .sort()
    .flatMap((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      const lines = comparisonsIn(withoutComments(text), ids).map(
        (at) => text.slice(0, at).split("\n").length,
      );
      return [...new Set(lines)].map(
        (line) => `${file}:${line}: ${text.split("\n")[line - 1]?.trim()}`,
      );
    });
}
