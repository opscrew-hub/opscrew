import { join } from "node:path";
import type { ApprovedArtifact } from "@opscrew/contracts";
import {
  type ApprovalGate,
  OpsCrewError,
  plural,
  readTextIfExists,
  redactKeyLines,
  writeFileAtomic,
} from "@opscrew/core";
import {
  type CopyState,
  classifyCopy,
  contentDigest,
  type DashboardBlock,
  joinDashboardBlock,
  keepNewerPins,
  PIPELINES,
  parseMarker,
  type RenderedFile,
  splitDashboardBlock,
  stampMarker,
  TEMPLATE_REVISIONS,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { z } from "zod";
import type { PhaseDeps } from "../context";
import { unifiedDiff } from "./line-diff";
import { recordGeneratedBy } from "./plan-file";

export interface RenderedFileDiff {
  created: RenderedFile[];
  changed: RenderedFile[];
  unchanged: RenderedFile[];
  /**
   * Classification of each existing templated file in `changed` (`recognized`, `edited`, `unknown`
   * or `newer`), keyed by path. Omitted when no changed file has a template.
   */
  states?: Record<string, CopyState>;
}

/**
 * Approved artifacts written during a run through `approveAndWriteRenderedFiles`, linked to the
 * `repo-write` approval id that covered each path, so the `git` commit audit entry can carry them
 * (feature 061, plan design 5).
 */
export interface ApprovedWriteRecord {
  approvalId: string;
  artifacts: ApprovedArtifact[];
}

const normalise = (text: string) => text.replace(/\r\n/g, "\n");

/** Per-gate record of approved written artifacts, keyed by repository path. */
const APPROVED_WRITES = new WeakMap<
  ApprovalGate,
  Map<string, { approvalId: string; artifact: ApprovedArtifact }>
>();

/**
 * Records `artifacts` written under `approvalId` for `approvals`, so the commit that carries those
 * paths can link back to the `repo-write` approval in the audit log.
 */
function rememberApprovedWrites(
  approvals: ApprovalGate,
  approvalId: string,
  artifacts: readonly ApprovedArtifact[],
): void {
  let byPath = APPROVED_WRITES.get(approvals);
  if (byPath === undefined) {
    byPath = new Map();
    APPROVED_WRITES.set(approvals, byPath);
  }
  for (const artifact of artifacts) {
    byPath.set(artifact.path, { approvalId, artifact });
  }
}

/**
 * Updates the recorded approved artifact for `file.path` under its existing `repo-write` approval
 * id, for a post-apply host-pinning rewrite of an already-approved workflow (such as Bitbucket).
 */
export function updateApprovedArtifact(approvals: ApprovalGate, file: RenderedFile): void {
  const byPath = APPROVED_WRITES.get(approvals);
  const existing = byPath?.get(file.path);
  if (existing === undefined) return;
  const [artifact] = artifactsOf([file]);
  if (artifact === undefined) return;
  byPath?.set(file.path, { approvalId: existing.approvalId, artifact });
}

/**
 * Consumes and returns the approved `repo-write` artifacts whose paths are in `paths`, grouped by
 * the `repo-write` approval id that covered them (in order). Each consumed path is cleared from
 * `APPROVED_WRITES` so a long-lived `ApprovalGate` (such as the MCP server) never reuses an old
 * approval on a later commit, and each file's current digest on disk under `root` is checked
 * against the recorded digest so a copy edited or kept after the earlier approval never carries
 * a stale `approvalId` or `artifacts`.
 */
export async function consumeApprovedArtifacts(
  approvals: ApprovalGate,
  root: string,
  paths: readonly string[],
): Promise<ApprovedWriteRecord[]> {
  const byPath = APPROVED_WRITES.get(approvals);
  if (byPath === undefined || byPath.size === 0) return [];
  const wanted = new Set(paths);
  const groups = new Map<string, ApprovedArtifact[]>();
  for (const [rel, entry] of [...byPath.entries()]) {
    if (!wanted.has(rel)) continue;
    byPath.delete(rel);
    const onDisk = await readTextIfExists(join(root, rel));
    if (onDisk === undefined || contentDigest(onDisk) !== entry.artifact.digest) continue;
    let list = groups.get(entry.approvalId);
    if (list === undefined) {
      list = [];
      groups.set(entry.approvalId, list);
    }
    list.push({ ...entry.artifact });
  }
  return [...groups.entries()].map(([approvalId, artifacts]) => ({ approvalId, artifacts }));
}

/** The `ApprovedArtifact` entry for each file in `files`. */
export function artifactsOf(files: readonly RenderedFile[]): ApprovedArtifact[] {
  return files.map((file) => ({
    path: file.path,
    digest: contentDigest(file.content),
    ...(file.template !== undefined
      ? { template: file.template.id, revision: file.template.revision }
      : {}),
  }));
}

/**
 * The JSON file's content when it is valid for `schema`; `undefined` when the file is missing, is
 * not JSON or does not match. Any other read error (for example a file OpsCrew may not read) is
 * thrown.
 */
export async function readValidJson<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** `text` normalized to LF with any valid leading OpsCrew marker line removed. */
function bodyWithoutMarker(text: string): string {
  const lines = normalise(text).split("\n");
  const at = lines[0]?.startsWith("#!") ? 1 : 0;
  if (parseMarker(text) !== undefined) lines.splice(at, 1);
  return lines.join("\n");
}

/**
 * What OpsCrew writes for `file` over `current`, the copy on disk: the rendered content with the
 * copy's newer image and action pins kept (FR-1222), so a pin the user or Dependabot updated is
 * never reverted, and stamped with its marker when `file` names a template. The dashboard's own
 * pipelines at the end of a Bitbucket file stay as they are ({@link dashboardPart}).
 * @throws OpsCrewError `PHASE_PRECONDITION` when those were changed by hand.
 */
export function prepareRenderedFile(
  file: RenderedFile,
  current: string | undefined,
  version: string,
): RenderedFile {
  const kept = current === undefined ? undefined : dashboardPart(file, current);
  const own = kept === undefined ? current : kept.own;
  const pinned = own === undefined ? file : { ...file, content: keepNewerPins(own, file.content) };
  const stamped =
    pinned.template === undefined
      ? pinned
      : stampMarker({ ...pinned, template: pinned.template }, version);
  return kept === undefined
    ? stamped
    : { ...stamped, content: joinDashboardBlock(stamped.content, kept.block) };
}

/**
 * The parts of `current`, the copy of `file` on disk, when it is a Bitbucket pipeline file with the
 * dashboard's pipelines at its end; undefined without them.
 * @throws OpsCrewError `PHASE_PRECONDITION` when they aren't as the dashboard wrote them: OpsCrew
 * neither repairs nor drops them.
 */
function dashboardPart(
  file: Pick<RenderedFile, "path" | "template">,
  current: string,
): { own: string; block: DashboardBlock } | undefined {
  if (file.template?.id !== "bitbucket-deploy") return undefined;
  const split = splitDashboardBlock(current);
  if (split.problem === undefined) {
    return split.block === undefined ? undefined : { own: split.own, block: split.block };
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The part of ${file.path} that the OpsCrew dashboard wrote can't be kept as it is: ${split.problem} (line ${split.line}). Nothing was changed.`,
    {
      hint: "Let the dashboard write its part again, or delete everything from its first `# opscrew-dashboard` mark to the last, then run the command again.",
    },
  );
}

/**
 * Stops before any change when the dashboard's part of the repository's Bitbucket pipeline file
 * isn't as the dashboard wrote it, so no run finds out after it changed something.
 */
export async function requireDashboardPart(
  root: string,
  { cicd }: Pick<DeployPlan, "cicd">,
): Promise<void> {
  if (!PIPELINES[cicd.provider].singleFile) return;
  const current = await readTextIfExists(join(root, cicd.workflowPath));
  if (current === undefined) return;
  dashboardPart(
    {
      path: cicd.workflowPath,
      template: { id: "bitbucket-deploy", revision: TEMPLATE_REVISIONS["bitbucket-deploy"] },
    },
    current,
  );
}

/** What an approval adds beside a file that keeps the dashboard's pipelines: which ones. */
function keptPipelines(file: RenderedFile): string {
  if (file.template?.id !== "bitbucket-deploy") return "";
  const split = splitDashboardBlock(file.content);
  const names = split.problem === undefined ? split.block?.pipelines : undefined;
  return names === undefined
    ? ""
    : ` (keeps the dashboard's ${plural(names.length, "pipeline")} as ${names.length === 1 ? "it is" : "they are"}: ${names.join(", ")})`;
}

/**
 * True when `current` already matches `prepared` (ignoring CRLF): byte-equal, or for a templated
 * file a valid marker for the same template and revision whose body is identical (so upgrading
 * OpsCrew to a newer `generator=` version alone does not mark an untouched copy as changed, while
 * an unmarked copy still goes to `changed` so its marker gets added).
 */
export function sameRenderedCopy(current: string, prepared: RenderedFile): boolean {
  if (normalise(current) === normalise(prepared.content)) return true;
  if (prepared.template === undefined) return false;
  const marker = parseMarker(current);
  if (marker === undefined) return false;
  return (
    marker.template === prepared.template.id &&
    marker.revision === prepared.template.revision &&
    marker.digest === contentDigest(current) &&
    bodyWithoutMarker(current) === bodyWithoutMarker(prepared.content)
  );
}

/**
 * The repository's copies of those of `paths` that exist under `root`, joined: what OpsCrew
 * passes to `keepNewerPins` for content it sends to a server or compares with one instead of
 * writing it (FR-1222), so it carries the pins the user or Dependabot set in the committed files.
 */
export async function committedText(root: string, paths: readonly string[]): Promise<string> {
  const copies = await Promise.all(paths.map((path) => readTextIfExists(join(root, path))));
  return copies.filter((copy) => copy !== undefined).join("\n");
}

/**
 * Compares rendered files with what is on disk under `root` (line endings ignored). A file on disk
 * is compared with, and `changed` and `unchanged` hold, the rendered content with its newer pins
 * kept and stamped with `options.version` when the file names a template. Existing templated files
 * that differ are classified into `states` (`recognized`, `edited`, `unknown`, `newer`).
 */
export async function diffRenderedFiles(
  root: string,
  files: readonly RenderedFile[],
  options: { version: string },
): Promise<RenderedFileDiff> {
  const diff: RenderedFileDiff = { created: [], changed: [], unchanged: [] };
  const states: Record<string, CopyState> = {};
  for (const rendered of files) {
    const current = await readTextIfExists(join(root, rendered.path));
    const file = prepareRenderedFile(rendered, current, options.version);
    if (current === undefined) {
      diff.created.push(file);
    } else if (sameRenderedCopy(current, file)) {
      diff.unchanged.push(file);
    } else {
      diff.changed.push(file);
      if (file.template !== undefined) {
        states[file.path] = classifyCopy(current, file.content);
      }
    }
  }
  if (Object.keys(states).length > 0) diff.states = states;
  return diff;
}

/**
 * Writes rendered files under `root` atomically with LF line endings, keeping the newer pins of a
 * file already there and stamping templated files with `options.version`. Returns the prepared
 * files written.
 */
export async function writeRenderedFiles(
  root: string,
  files: readonly RenderedFile[],
  options: { version: string },
): Promise<RenderedFile[]> {
  const written: RenderedFile[] = [];
  for (const rendered of files) {
    const target = join(root, rendered.path);
    const file = prepareRenderedFile(rendered, await readTextIfExists(target), options.version);
    await writeFileAtomic(target, normalise(file.content), {
      ...(file.mode !== undefined ? { mode: file.mode } : {}),
    });
    written.push(file);
  }
  return written;
}

/** Writes already-prepared rendered files under `root` atomically with LF line endings. */
async function writePreparedFiles(root: string, files: readonly RenderedFile[]): Promise<void> {
  for (const file of files) {
    await writeFileAtomic(join(root, file.path), normalise(file.content), {
      ...(file.mode !== undefined ? { mode: file.mode } : {}),
    });
  }
}

/** Plain-English summary of a diff for approvals, e.g. "3 new files, 1 changed". */
export function describeDiff(diff: RenderedFileDiff): string {
  const parts: string[] = [];
  if (diff.created.length > 0) parts.push(plural(diff.created.length, "new file"));
  if (diff.changed.length > 0) parts.push(`${diff.changed.length} changed`);
  if (parts.length === 0) return "no changes";
  return parts.join(", ");
}

/** Plain-English description of a guarded copy state (`edited`, `unknown`, `newer`). */
function describeCopyState(state: Exclude<CopyState, "recognized">, current: string): string {
  if (state === "edited") return "edited by hand";
  if (state === "unknown") return "unknown (no OpsCrew marker)";
  const generator = parseMarker(current)?.generator;
  return generator !== undefined
    ? `written by a newer OpsCrew (${generator})`
    : "written by a newer OpsCrew";
}

/**
 * Stamps every templated file with `deps.version`, keeps newer pins, classifies existing copies
 * and writes the approved files under `root`:
 * - Created files and unchanged/recognized copies share one `repo-write` approval; refusing it
 *   stops with `APPROVAL_REFUSED` before anything is written.
 * - Each `edited`, `unknown` or `newer` file gets its own `repo-write` approval whose details
 *   carry its state and unified diff; declining keeps the file byte for byte and the run goes on.
 * - Every `repo-write` approval carries `artifacts` for the files it covers, and the written
 *   artifacts are remembered on `deps.approvals` so the commit audit entry carries them with the
 *   approval id.
 * - `wording.recognized` names paths whose existing copy the caller knows is OpsCrew's own and
 *   untouched (a copy from before the marker, such as an earlier AWS deploy workflow): they join
 *   the shared approval as recognized copies.
 * `wording.note` is in the details of each approval: what the user should know of these files.
 * Once anything is written, the plan records OpsCrew's version ({@link recordGeneratedBy}).
 */
export async function approveAndWriteRenderedFiles(
  deps: Pick<PhaseDeps, "approvals" | "reporter" | "paths" | "clock" | "version">,
  root: string,
  files: readonly RenderedFile[],
  wording: {
    what?: string;
    refused?: string;
    recognized?: readonly string[];
    note?: string | undefined;
  } = {},
): Promise<RenderedFile[]> {
  const diff = await diffRenderedFiles(root, files, { version: deps.version });
  const recognizedChanged: RenderedFile[] = [];
  const guardedChanged: { file: RenderedFile; state: Exclude<CopyState, "recognized"> }[] = [];
  for (const file of diff.changed) {
    const state = wording.recognized?.includes(file.path) ? "recognized" : diff.states?.[file.path];
    if (state === undefined || state === "recognized") {
      recognizedChanged.push(file);
    } else {
      guardedChanged.push({ file, state });
    }
  }
  const normal = [...diff.created, ...recognizedChanged];
  if (normal.length === 0 && guardedChanged.length === 0) return [];

  const writtenCreated: RenderedFile[] = [];
  const writtenChanged: RenderedFile[] = [];

  if (normal.length > 0) {
    const normalDiff: RenderedFileDiff = {
      created: diff.created,
      changed: recognizedChanged,
      unchanged: [],
    };
    const artifacts = artifactsOf(normal);
    const approval = await deps.approvals.request({
      kind: "repo-write",
      title: `Write ${wording.what ?? "the deployment files"} to the repository (${describeDiff(normalDiff)})`,
      details: [
        ...diff.created.map((f) => `  new      ${f.path}`),
        ...recognizedChanged.map((f) => `  changed  ${f.path}${keptPipelines(f)}`),
        ...(wording.note === undefined ? [] : ["", wording.note]),
      ].join("\n"),
      artifacts,
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        wording.refused ?? "Nothing was written and nothing was created.",
      );
    }
    await writePreparedFiles(root, normal);
    rememberApprovedWrites(deps.approvals, approval.id, artifacts);
    writtenCreated.push(...diff.created);
    writtenChanged.push(...recognizedChanged);
  }

  for (const { file, state } of guardedChanged) {
    const current = (await readTextIfExists(join(root, file.path))) ?? "";
    const stateText = describeCopyState(state, current);
    // A hunk can start inside a key.
    const patch = redactKeyLines(unifiedDiff(file.path, current, file.content));
    const artifacts = artifactsOf([file]);
    const approval = await deps.approvals.request({
      kind: "repo-write",
      title: `Replace ${file.path} (${stateText})`,
      details: [
        `State: ${stateText}${keptPipelines(file)}`,
        ...(wording.note === undefined ? [] : [wording.note]),
        "",
        patch,
      ].join("\n"),
      confirmPhrase: file.path,
      artifacts,
    });
    if (approval.approved) {
      await writePreparedFiles(root, [file]);
      rememberApprovedWrites(deps.approvals, approval.id, artifacts);
      writtenChanged.push(file);
    } else {
      APPROVED_WRITES.get(deps.approvals)?.delete(file.path);
      deps.reporter.info(`Kept your copy of ${file.path} (${stateText}).`);
    }
  }

  const written = [...writtenCreated, ...writtenChanged];
  if (written.length > 0) {
    await recordGeneratedBy(deps);
    deps.reporter.success(
      `Wrote ${describeDiff({ created: writtenCreated, changed: writtenChanged, unchanged: [] })}.`,
    );
  }
  return written;
}
