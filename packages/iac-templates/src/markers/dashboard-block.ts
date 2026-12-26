/**
 * The hosted dashboard's own pipelines in `bitbucket-pipelines.yml` (#638): Bitbucket reads one file
 * at the repository's root, so they share it with OpsCrew's deploy. The dashboard writes them as the
 * file's tail, inside `pipelines.custom`, between two marks:
 *
 *     # opscrew-dashboard: begin v1 sha256=<64 hex>
 *     opscrew-cloud-plan: …
 *     # opscrew-dashboard: end
 *
 * OpsCrew writes everything above the marks and keeps what is between them as it is. The digest
 * covers the lines between the marks, with LF endings and the last newline. It shows a copy that was
 * changed by accident; it proves nothing about who wrote it, since whoever can push can state it
 * again. Without a `custom:` of OpsCrew's own above (a LinuxGSM game), the part's first line is
 * `  custom:`.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAlias, isMap, isNode, isScalar, parseDocument, visit } from "yaml";

/** The Bitbucket deployment environment of the dashboard's jobs: never an app's. */
export const DASHBOARD_ENVIRONMENT = "opscrew-cloud";

/** OpsCrew's own limits; Bitbucket documents none. */
export const MAX_DASHBOARD_BYTES = 64 * 1024;
export const MAX_DASHBOARD_PIPELINES = 40;

const MARK = /^\s*#\s*opscrew-dashboard\b/i;
const BEGIN = /^ {4}# opscrew-dashboard: begin v(\d{1,4}) sha256=([0-9a-f]{64})$/;
const END = "    # opscrew-dashboard: end";
const HEADER = "  custom:";
const PIPELINE_NAME = /^opscrew-cloud-[a-z0-9-]{1,40}$/;

/** The dashboard's part of a file, checked. */
export interface DashboardBlock {
  /** The lines between the marks, each with its newline. */
  text: string;
  /** The names of its pipelines. */
  pipelines: string[];
}

/** A file's own part and the dashboard's, or why its marks or what is between them can't be kept. */
export type DashboardSplit =
  | { own: string; block?: DashboardBlock; problem?: undefined }
  | { problem: string; line: number };

const digestOf = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Whether the pipeline file `own` has a `custom:` of its own; undefined when it can't be read. */
function customOf(own: string): Record<string, unknown> | undefined {
  const document = parseDocument(own);
  if (document.errors.length > 0) return undefined;
  const root: unknown = document.toJS();
  return (root as { pipelines?: { custom?: Record<string, unknown> } } | null)?.pipelines?.custom;
}

/**
 * Whether `text` has a control character beside a newline, or one of the line breaks only some YAML
 * readers know (a lone CR, U+0085, U+2028, U+2029): such a reader could see keys where this one
 * sees a comment.
 */
function hasControlCharacter(text: string): boolean {
  return [...text].some((character) => {
    const code = character.codePointAt(0) as number;
    if (code === 0x0a) return false;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
  });
}

/** What is wrong with the YAML of a block's pipelines, `body` without the `custom:` line. */
function pipelinesProblem(body: string): string | { pipelines: Record<string, unknown> } {
  if (body.includes("\t")) return "it has a tab";
  if (hasControlCharacter(body)) {
    return "it has a control character, or a line break other than a newline";
  }
  if (body.includes("${{"))
    return "it has ${{ }}, which Bitbucket replaces before it reads the file";
  const outside = body.split("\n").find((line) => line.trim() !== "" && !line.startsWith("    "));
  if (outside !== undefined) return "a line is indented by fewer than four spaces";
  const document = parseDocument(`custom:\n${body}`);
  if (document.errors.length > 0) return "it isn't valid YAML";
  let shared = false;
  visit(document, (_key, node) => {
    if (!isNode(node)) return undefined;
    const anchored = isAlias(node) || node.anchor !== undefined || node.tag !== undefined;
    if (anchored || (isScalar(node) && node.value === "<<")) {
      shared = true;
      return visit.BREAK;
    }
    return undefined;
  });
  if (shared) return "it has an anchor, an alias, a tag or a merge key";
  if (!isMap(document.contents)) return "it isn't valid YAML";
  const { custom } = document.toJS() as { custom: unknown };
  if (typeof custom !== "object" || custom === null || Array.isArray(custom)) {
    return "it has no pipeline";
  }
  const pipelines = custom as Record<string, unknown>;
  const names = Object.keys(pipelines);
  const foreign = names.find((name) => !PIPELINE_NAME.test(name));
  if (foreign !== undefined) return "a pipeline's name isn't one of the dashboard's";
  if (names.length > MAX_DASHBOARD_PIPELINES) {
    return `it has more than ${MAX_DASHBOARD_PIPELINES} pipelines`;
  }
  for (const pipeline of Object.values(pipelines)) {
    const problem = Array.isArray(pipeline)
      ? stepsProblem(pipeline)
      : "a pipeline isn't a list of steps";
    if (problem !== undefined) return problem;
  }
  return { pipelines };
}

/** What is wrong with the steps anywhere in `node`: each names its image, and no app's environment. */
function stepsProblem(node: unknown): string | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  if (!Array.isArray(node)) {
    const { step, deployment } = node as { step?: unknown; deployment?: unknown };
    if (deployment !== undefined && deployment !== DASHBOARD_ENVIRONMENT) {
      return `a step deploys to an environment other than ${DASHBOARD_ENVIRONMENT}`;
    }
    if (step !== undefined && !(step as { image?: unknown } | null)?.image) {
      return "a step names no image of its own";
    }
  }
  for (const value of Object.values(node)) {
    const problem = stepsProblem(value);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * Splits `text`, a `bitbucket-pipelines.yml`, into the part above the dashboard's marks and the
 * dashboard's. A file without marks is all its own. The dashboard's part is returned only when its
 * digest matches, it is the file's end, it holds only pipelines of the dashboard's, and the file read
 * as a whole is the part above plus exactly those: nothing in it replaces or escapes anything.
 */
export function splitDashboardBlock(text: string): DashboardSplit {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const first = lines.findIndex((line) => MARK.test(line));
  if (first === -1) return { own: text };
  const line = first + 1;
  const stop = (problem: string, at = line): DashboardSplit => ({ problem, line: at });
  const begin = BEGIN.exec(lines[first] ?? "");
  if (begin === null) return stop("its first mark isn't one OpsCrew knows");
  if (begin[1] !== "1") return stop("a newer dashboard wrote it: update OpsCrew first");
  const end = lines.findIndex((each, index) => index > first && MARK.test(each));
  if (end === -1 || lines[end] !== END) return stop("its end mark is missing");
  const after = lines.findIndex((each, index) => index > end && each !== "");
  if (after !== -1) return stop("something comes after its end mark", after + 1);

  const between = lines.slice(first + 1, end);
  const block = between.map((each) => `${each}\n`).join("");
  if (Buffer.byteLength(block, "utf8") > MAX_DASHBOARD_BYTES) {
    return stop(`it is larger than ${MAX_DASHBOARD_BYTES / 1024} KiB`);
  }
  if (digestOf(block) !== begin[2]) return stop("it isn't what the dashboard wrote");

  const own = lines
    .slice(0, first)
    .map((each) => `${each}\n`)
    .join("");
  const custom = customOf(own);
  if ((custom === undefined) !== (between[0] === HEADER)) {
    return stop("it doesn't fit the pipelines above it");
  }
  const read = pipelinesProblem(custom === undefined ? block.slice(HEADER.length + 1) : block);
  if (typeof read === "string") return stop(read);
  const document = parseDocument(own + block);
  const above = parseDocument(own);
  if (document.errors.length > 0 || above.errors.length > 0) return stop("it isn't valid YAML");
  const root = above.toJS() as { pipelines?: Record<string, unknown> } | null;
  const expected = {
    ...root,
    pipelines: { ...root?.pipelines, custom: { ...custom, ...read.pipelines } },
  };
  if (!isDeepStrictEqual(document.toJS(), expected)) {
    return stop("it changes the pipelines above it");
  }
  return { own, block: { text: block, pipelines: Object.keys(read.pipelines) } };
}

/**
 * `own`, a pipeline file OpsCrew rendered, with the dashboard's part after it, byte for byte. Only
 * the part's `  custom:` line follows `own`: added when `own` has no `custom:`, left out when it has.
 */
export function joinDashboardBlock(own: string, block: DashboardBlock): string {
  const start = own.endsWith("\n") ? own : `${own}\n`;
  const pipelines = block.text.startsWith(`${HEADER}\n`)
    ? block.text.slice(HEADER.length + 1)
    : block.text;
  const text = customOf(start) === undefined ? `${HEADER}\n${pipelines}` : pipelines;
  const joined = `${start}    # opscrew-dashboard: begin v1 sha256=${digestOf(text)}\n${text}${END}\n`;
  const read = splitDashboardBlock(joined);
  if (read.problem !== undefined) {
    throw new Error(
      `The dashboard's pipelines don't fit the file OpsCrew rendered: ${read.problem}`,
    );
  }
  return joined;
}
