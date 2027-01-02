/**
 * OpsCrew's part of a pull request's text between two lines nobody sees, so the part can be written
 * again at each push while what the user wrote around it, and the boxes they ticked in it, stay.
 */
import type { GitPlatformChangeRequestText } from "@opscrew/contracts";

type Comments = GitPlatformChangeRequestText["comments"];

/** They read harmlessly should a host ever show them as text. */
const BEGIN = "opscrew:begin OpsCrew updates this part. What you write above or below it stays.";
const END = "opscrew:end";

/** A line that the host's Markdown leaves out. */
const hiddenLine = (text: string, comments: Comments): string =>
  comments === "html" ? `<!-- ${text} -->` : `[//]: # (${text})`;

/** A marker's line in either form, so a text moved between hosts is still recognised. */
const MARKER_LINE = /^ {0,3}(?:<!--|\[\/\/\]: # \()\s*opscrew:(begin|end)\b/;

const markerOf = (line: string) => MARKER_LINE.exec(line)?.[1];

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

function split(text: string): SplitText {
  const lines = linesOf(text);
  const begin = lines.findIndex((line) => markerOf(line) === "begin");
  const end = lines.findIndex((line, at) => at > begin && markerOf(line) === "end");
  const join = (part: readonly string[]) => part.filter((line) => !markerOf(line)).join("\n");
  // With one marker gone, nobody can tell what is OpsCrew's any more: all of it stays.
  if (begin === -1 || end === -1) return { before: join(lines), after: "" };
  return {
    before: join(lines.slice(0, begin)),
    part: join(lines.slice(begin + 1, end)),
    after: join(lines.slice(end + 1)),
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

/** The last line of the texts OpsCrew wrote before it had markers, and how they began. */
const OLD_END = /^Opened by OpsCrew(?: \S+\.)?$/;
const OLD_START =
  /^(?:This (?:pull|merge) request (?:adds the deployment setup that OpsCrew generated from |updates the deployment of \*\*|sets up previews of pull requests for \*\*|writes the pipeline files of \*\*|prepares the app |removes `|moves the encrypted recovery copy )|The rotation of |`opscrew db promote` made )/;

/** The lines only those older texts had. */
const OLD_LINES: readonly RegExp[] = [
  /^- (?:The infrastructure code \(works with OpenTofu and Terraform\)|The scheduled check|The deploy workflow|The app's Kubernetes manifests, which `opscrew provision[^`]*` applies, never the workflow|The runbook and reports|The runtime the app runs with|Other files): `[^`]+`(?:, `[^`]+`)*(?: and \d+ more)?\.$/,
  /^- `[^`]+`(?: and `opscrew\/infra\/modules\/`)?: (?:the encrypted recovery copy |the keys that open |the deployment plan|keeps the (?:recovery )?copy's line endings |the outside check|the copy, encrypted again to the new key\.$|when (?:the key|it) was rotated \(no value\)\.$|removed, since no app of this repository is at home any more\.$)/,
  /^- `[^`]+`$/,
  /^(?:Checked by OpsCrew|For you to check):$/,
  /^- \[[ xX]\] (?:OpsCrew's secret rules found no secret value|Every action the workflow uses is pinned|The workflow also uses actions by )[^*`]+$/,
  /^Nothing else is needed before merging: the deploy secrets are stored [^*`]+\.$/,
  /^OpsCrew has no record of storing the deploy secrets [^*`]+, so a deploy would fail\. \*\*Before merging, run `opscrew provision[^`]*` in a terminal in the project directory\.\*\*$/,
  /^Older commits of \S+ can still be opened with the old key\. If the old key may have leaked, change the secrets themselves too [^*`]+$/,
];

/**
 * Whether `text`, which has no markers, is one an older OpsCrew wrote and nobody changed: it starts
 * and ends as those did, and each line between is one they had or `part` has. Anything else counts
 * as somebody's own words.
 */
function isOldText(text: string, part: string): boolean {
  const lines = linesOf(text)
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  const last = lines.at(-1);
  if (last === undefined || !OLD_END.test(last) || !OLD_START.test(lines[0] ?? "")) return false;
  // A box somebody ticked is carried over, so it isn't a change of the text.
  const unticked = (line: string) => line.trimEnd().replace(BOX, "$1[ ] $3");
  const now = new Set(linesOf(part).map(unticked));
  return lines
    .slice(1, -1)
    .every((line) => now.has(unticked(line)) || OLD_LINES.some((pattern) => pattern.test(line)));
}

/**
 * The text of a pull request that says `open` now ("" for a new one) with `part` as OpsCrew's: in
 * the place of its last one, else of an unchanged text of an older OpsCrew, else below what is
 * there.
 */
export function withOwnPart(open: string, part: string, comments: Comments): string {
  const { before, part: old, after } = split(open);
  const ours = marked(keepTicks(part, old ?? open), comments);
  if (old === undefined && isOldText(before, part)) return ours;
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
