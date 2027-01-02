/**
 * OpsCrew's part of a pull request's text between two lines nobody sees, so the part can be written
 * again at each push while what the user wrote around it, and the boxes they ticked in it, stay.
 */
import type { GitPlatformChangeRequestText } from "@opscrew/contracts";
import { isOldText, type OwnNames } from "./old-text";

type Comments = GitPlatformChangeRequestText["comments"];

/** They read harmlessly should a host ever show them as text. */
const BEGIN = "opscrew:begin OpsCrew updates this part. What you write above or below it stays.";
const END = "opscrew:end";

/** A line that the host's Markdown leaves out. */
const hiddenLine = (text: string, comments: Comments): string =>
  comments === "html" ? `<!-- ${text} -->` : `[//]: # (${text})`;

/** A marker's line in either form, so a text moved between hosts is still recognised. */
const MARKER_LINE = /^ {0,3}(?:<!--|\[\/\/\]: # \()\s*opscrew:(begin|end)\b/;

/** A code block's first line, and its last: as many of the same character, or more. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The lines of `lines` that are in a code block, which shows a marker instead of hiding it. */
function quotedLines(lines: readonly string[]): ReadonlySet<number> {
  const quoted = new Set<number>();
  for (let at = 0; at < lines.length; at++) {
    const fence = FENCE.exec(lines[at] as string)?.[1];
    if (fence === undefined) continue;
    const closes = (line: string) =>
      line.trim().length >= fence.length &&
      line.trim() === (fence[0] as string).repeat(line.trim().length) &&
      FENCE.test(line);
    const end = lines.findIndex((line, other) => other > at && closes(line));
    // One that never ends would take in OpsCrew's own part, so it counts as none.
    if (end === -1) continue;
    for (let line = at; line <= end; line++) quoted.add(line);
    at = end;
  }
  return quoted;
}

/** `part` between its markers. */
function marked(part: string, comments: Comments): string {
  // A reference can't follow a paragraph directly, or it would belong to it.
  return [hiddenLine(BEGIN, comments), "", part.trim(), "", hiddenLine(END, comments)].join("\n");
}

const linesOf = (text: string): string[] => text.replace(/\r\n?/g, "\n").split("\n");

/** The text before and after OpsCrew's part, and the part; no `part` when its markers aren't whole. */
interface SplitText {
  before: string;
  part?: string;
  after: string;
}

/**
 * Takes the first end marker that has a begin marker above it, and the nearest one: with an end
 * marker gone, what follows that part, up to the next one, may be the user's.
 */
function split(text: string): SplitText {
  const lines = linesOf(text);
  const quoted = quotedLines(lines);
  const markers = lines.map((line, at) =>
    quoted.has(at) ? undefined : (MARKER_LINE.exec(line)?.[1] as "begin" | "end" | undefined),
  );
  const first = markers.indexOf("begin");
  const end = markers.findIndex((marker, at) => marker === "end" && first !== -1 && at > first);
  const join = (from: number, to: number) =>
    lines.filter((_, at) => at >= from && at < to && markers[at] === undefined).join("\n");
  // With one marker gone, nobody can tell what is OpsCrew's any more: all of it stays.
  if (end === -1) return { before: join(0, lines.length), after: "" };
  const begin = markers.lastIndexOf("begin", end);
  return {
    before: join(0, begin),
    part: join(begin + 1, end),
    after: join(end + 1, lines.length),
  };
}

const BOX = /^(\s*[-*] )\[( |x|X)\] (.*)$/;

/** `part` with the boxes ticked that are ticked at the same item in `old`. */
function keepTicks(part: string, old: string): string {
  const ticked = new Set(
    linesOf(old).flatMap((line) => {
      const [, , box, item] = BOX.exec(line) ?? [];
      return item === undefined || box === " " ? [] : [item.trim()];
    }),
  );
  return linesOf(part)
    .map((line) => {
      const [, start, box, item] = BOX.exec(line) ?? [];
      return box === " " && ticked.has((item ?? "").trim()) ? `${start}[x] ${item}` : line;
    })
    .join("\n");
}

/**
 * The text of a pull request that says `open` now ("" for a new one) with `part` as OpsCrew's: in
 * the place of its last one, else of an unchanged text of an older OpsCrew ({@link isOldText}),
 * else below what is there.
 */
export function withOwnPart(
  open: string,
  part: string,
  comments: Comments,
  own: OwnNames = { app: "", paths: [] },
): string {
  const { before, part: old, after } = split(open);
  const ours = marked(keepTicks(part, old ?? open), comments);
  if (old === undefined && isOldText(before, part, own)) return ours;
  return [before.trim(), ours, after.trim()].filter((text) => text !== "").join("\n\n");
}

/** Whether two texts read the same: hosts change line ends and the space around a text. */
export function sameText(a: string, b: string): boolean {
  const normal = (text: string) =>
    linesOf(text)
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
  return normal(a) === normal(b);
}
