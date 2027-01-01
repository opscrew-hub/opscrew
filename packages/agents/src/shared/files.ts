import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovedArtifact } from "@opscrew/contracts";
import {
  type ApprovalGate,
  listText,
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
  type KeptServiceImage,
  keepNewerPins,
  type MovedServiceImage,
  PIPELINES,
  type PipelineSet,
  parseMarker,
  pipelineSets,
  type RenderedFile,
  serviceImageChanges,
  serviceImagesOf,
  splitDashboardBlock,
  stampMarker,
  TEMPLATE_REVISIONS,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { unifiedDiff } from "./line-diff";
import { leftoverScripts, pipelineProblem } from "./pipeline-set";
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
 * What the commit after a run's writes leaves out or takes along, by gate: the files whose copy the
 * user kept (theirs to commit), and the leftover scripts OpsCrew deleted.
 */
const COMMIT_CHANGES = new WeakMap<ApprovalGate, { kept: Set<string>; removed: Set<string> }>();

/** The files kept and removed by {@link approveAndWriteRenderedFiles} under `approvals` so far. */
export function commitChanges(approvals: ApprovalGate): {
  kept: Set<string>;
  removed: Set<string>;
} {
  let changes = COMMIT_CHANGES.get(approvals);
  if (changes === undefined) {
    changes = { kept: new Set(), removed: new Set() };
    COMMIT_CHANGES.set(approvals, changes);
  }
  return changes;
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
export function describeDiff(diff: RenderedFileDiff, removed: readonly string[] = []): string {
  const parts: string[] = [];
  if (diff.created.length > 0) parts.push(plural(diff.created.length, "new file"));
  if (diff.changed.length > 0) parts.push(`${diff.changed.length} changed`);
  if (removed.length > 0) parts.push(`${removed.length} removed`);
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

/** The flags with which a script accepts the replacement of `paths` and the run's other changes. */
export function confirmPaths(paths: readonly string[]): string {
  return ["--yes", ...paths.map((path) => `--confirm ${path}`)].join(" ");
}

/** One edited, unrecognized or newer file whose replacement was approved, not written yet. */
interface Replacement {
  file: RenderedFile;
  approvalId: string;
  artifacts: ApprovedArtifact[];
}

/**
 * Stamps every templated file with `deps.version`, keeps newer pins, classifies existing copies
 * and writes the approved files under `root`. Every question comes before the first write:
 * - Each `edited`, `unknown` or `newer` file gets its own `repo-write` approval whose details
 *   carry its state and unified diff, and whose phrase is its path. Declining keeps the file byte
 *   for byte, and with it every file of its pipeline's set ({@link pipelineSets}: the pipeline and
 *   the scripts it runs), since these work only together; the run goes on with the other files.
 * - Created files and unchanged/recognized copies then share one `repo-write` approval, with the
 *   leftover scripts no pipeline runs any more, which it deletes ({@link leftoverScripts}); an
 *   edited one stays and is named. Refusing it stops with `APPROVAL_REFUSED`, nothing written.
 * - Every `repo-write` approval carries `artifacts` for the files it covers, and the written
 *   artifacts are remembered on `deps.approvals` so the commit audit entry carries them with the
 *   approval id. The files kept and deleted are remembered too ({@link commitChanges}).
 * - `wording.recognized` names paths whose existing copy the caller knows is OpsCrew's own and
 *   untouched (a copy from before the marker, such as an earlier AWS deploy workflow): they join
 *   the shared approval as recognized copies.
 * - `wording.needed` is a pipeline this run can't leave as it is, and why (`doesn't …`).
 * `wording.note` is in the details of each approval: what the user should know of these files. A
 * database or another service whose image a file changes is there too ({@link movedImageLines}), and
 * one kept on an image OpsCrew doesn't know is named ({@link keptImageText}).
 * `wording.command` is the command that asks again for what was kept (by default `opscrew provision`).
 * Once anything is written, the plan records OpsCrew's version ({@link recordGeneratedBy}).
 * @throws OpsCrewError `PHASE_PRECONDITION`, nothing written, when a kept pipeline can't run with
 * its scripts ({@link pipelineProblem}) or is the one `wording.needed` names.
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
    needed?: { pipeline: string; why: string } | undefined;
    command?: string;
  } = {},
): Promise<RenderedFile[]> {
  const diff = await diffRenderedFiles(root, files, { version: deps.version });
  const sets = pipelineSets(files);
  const setOf = (path: string) => sets.find((set) => set.files.some((f) => f.path === path));
  const recognizedChanged: RenderedFile[] = [];
  const guardedChanged: GuardedFile[] = [];
  for (const file of diff.changed) {
    const state = wording.recognized?.includes(file.path) ? "recognized" : diff.states?.[file.path];
    if (state === undefined || state === "recognized") {
      recognizedChanged.push(file);
    } else {
      guardedChanged.push({ file, state });
    }
  }
  const leftovers = await leftoverScripts(root, sets);
  const changes = commitChanges(deps.approvals);
  for (const { path } of files) changes.kept.delete(path);
  const moved: (MovedServiceImage & { path: string })[] = [];
  for (const { path, content } of [...diff.changed, ...diff.unchanged]) {
    if (!/\.ya?ml$/.test(path)) continue;
    const images = serviceImageChanges(
      serviceImagesOf((await readTextIfExists(join(root, path))) ?? ""),
      serviceImagesOf(content),
    );
    moved.push(...images.moved.map((image) => ({ ...image, path })));
    for (const image of images.kept) {
      deps.reporter.info(keptImageText(image, `in ${path}`, `write ${image.ours} there instead`));
    }
  }
  /** The approval's lines on the images that move in those of `paths`, after an empty line. */
  const imageLines = (paths: readonly string[]): string[] => {
    const lines = movedImageLines(
      moved.filter(({ path }) => paths.includes(path)),
      "at the next deploy",
    );
    return lines.length === 0 ? [] : ["", ...lines];
  };
  if (diff.created.length + diff.changed.length + leftovers.length === 0) return [];

  const command =
    guardedChanged.length === 0
      ? ""
      : `${wording.command ?? "opscrew provision"}${await commandFlags(root, deps.paths.environment, deps.paths.app)}`;
  /** The paths that stay as they are: each kept file's, and its set's. */
  const kept = new Set<string>();
  let replacements: Replacement[] = [];
  for (const { file, state } of guardedChanged) {
    if (kept.has(file.path)) continue;
    const set = setOf(file.path);
    const together = (set?.files ?? [])
      .map(({ path }) => path)
      .filter((path) => path !== file.path);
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
        ...(together.length === 0
          ? []
          : [`Works only together with: ${together.join(", ")}. Keep it, and these stay too.`]),
        `In a script: \`${command} ${confirmPaths([file.path])}\`.`,
        ...(wording.note === undefined ? [] : [wording.note]),
        ...imageLines([file.path]),
        "",
        patch,
      ].join("\n"),
      confirmPhrase: file.path,
      artifacts,
    });
    if (approval.approved) {
      replacements.push({ file, approvalId: approval.id, artifacts });
      continue;
    }
    for (const path of [file.path, ...together]) kept.add(path);
    replacements = replacements.filter((replacement) => !kept.has(replacement.file.path));
    // Every edited file of the set needs its path, so all are named at once.
    const asks = guardedChanged
      .map((guarded) => guarded.file.path)
      .filter((path) => path === file.path || together.includes(path));
    const waits = [...diff.created, ...diff.changed]
      .map(({ path }) => path)
      .filter((path) => together.includes(path));
    deps.reporter.info(
      [
        `Kept your copy of ${file.path} (${stateText}).`,
        ...(waits.length === 0
          ? []
          : [
              `It works only together with ${listText(waits)}, so OpsCrew left ${waits.length === 1 ? "that file" : "those files"} as ${waits.length === 1 ? "it was" : "they were"} too.`,
            ]),
        `For OpsCrew's version, run \`${command}\` in a terminal and type the path when it asks, or add \`${confirmPaths(asks)}\` in a script; then make your change again.`,
      ].join(" "),
    );
  }
  await requireKeptSetsRun(deps, root, {
    sets: sets.filter(({ pipeline }) => kept.has(pipeline)),
    guarded: guardedChanged.map(({ file }) => file.path),
    needed: wording.needed,
    command,
  });

  const created = diff.created.filter(({ path }) => !kept.has(path));
  const recognized = recognizedChanged.filter(({ path }) => !kept.has(path));
  const loose = leftovers.filter(({ pipeline }) => !kept.has(pipeline));
  const removed = loose.filter(({ edited }) => !edited).map(({ path }) => path);
  for (const { path } of loose.filter(({ edited }) => edited)) {
    deps.reporter.info(
      `No pipeline runs ${path} any more. You edited it, so OpsCrew left it there: delete it when you no longer need it.`,
    );
  }
  const normal = [...created, ...recognized];
  if (normal.length + removed.length > 0) {
    const artifacts = artifactsOf(normal);
    const approval = await deps.approvals.request({
      kind: "repo-write",
      title: `Write ${wording.what ?? "the deployment files"} to the repository (${describeDiff({ created, changed: recognized, unchanged: [] }, removed)})`,
      details: [
        ...created.map((f) => `  new      ${f.path}`),
        ...recognized.map((f) => `  changed  ${f.path}${keptPipelines(f)}`),
        ...removed.map((path) => `  removed  ${path} (no pipeline runs it any more)`),
        ...(wording.note === undefined ? [] : ["", wording.note]),
        ...imageLines(recognized.map(({ path }) => path)),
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
    for (const path of removed) {
      await rm(join(root, path), { force: true });
      changes.removed.add(path);
    }
  }
  for (const { file, approvalId, artifacts } of replacements) {
    await writePreparedFiles(root, [file]);
    rememberApprovedWrites(deps.approvals, approvalId, artifacts);
  }
  for (const path of kept) {
    changes.kept.add(path);
    APPROVED_WRITES.get(deps.approvals)?.delete(path);
  }

  const changed = [...recognized, ...replacements.map(({ file }) => file)];
  const written = [...created, ...changed];
  if (written.length + removed.length > 0) {
    await recordGeneratedBy(deps);
    deps.reporter.success(`Wrote ${describeDiff({ created, changed, unchanged: [] }, removed)}.`);
  }
  return written;
}

/** The guide's section on what a new image does, with the notes of the versions that need some. */
const NEW_IMAGE_GUIDE = "https://docs.opscrew.dev/supply-chain/#when-an-image-changes";

/** pgvector's own notes for a new version, by the extension's name. */
const EXTENSION_NOTES: Readonly<Record<string, string>> = {
  pgvector: "https://github.com/pgvector/pgvector#upgrading",
};

/** A service whose image moves, and where: the Compose file, or none for a stack OpsCrew sends. */
export type MovedImage = MovedServiceImage & { path?: string };

/**
 * What an approval (`plain`) or a pull request (`markdown`) says of the services whose image moves:
 * each with its versions, that it restarts once, when (`at the next deploy`), and where its notes are.
 * Empty when none moves.
 */
export function movedImageLines(
  moved: readonly MovedImage[],
  when: string,
  as: "plain" | "markdown" = "plain",
): string[] {
  if (moved.length === 0) return [];
  const markdown = as === "markdown";
  const code = (text: string) => (markdown ? `\`${text}\`` : text);
  const notes = [...new Set(moved.flatMap(({ extension }) => extension ?? []))].flatMap((name) =>
    EXTENSION_NOTES[name] === undefined ? [] : [{ name, url: EXTENSION_NOTES[name] }],
  );
  const one = moved.length === 1;
  return [
    `${markdown ? "**" : ""}${one ? "A service gets" : "These services get"} a new image and ${one ? "restarts" : "restart"} once, ${when}.${markdown ? "**" : ""} The app can't reach ${one ? "it" : "them"} until ${one ? "it is" : "they are"} up again. ${one ? "Its" : "Their"} data stays where it is:`,
    ...(markdown ? [""] : []),
    ...moved.map(
      ({ service, title, from, to, path }) =>
        `${markdown ? "-" : " "} ${title} ${code(service)}${path === undefined ? "" : ` (${code(path)})`}: ${from === to ? `a newer build of ${to}` : `${from} to ${to}`}`,
    ),
    ...(markdown ? [""] : []),
    `What to know before: ${[NEW_IMAGE_GUIDE, ...notes.map(({ name, url }) => `${url} (${name})`)].join(" and ")}`,
  ];
}

/**
 * That a service stays on an image OpsCrew doesn't know, `where`, why, and how to take it further by
 * hand: `change` (`write … there instead`).
 */
export function keptImageText(
  { service, title, image, version }: KeptServiceImage,
  where: string,
  change: string,
): string {
  return `Kept the image of ${title} ${service} ${where}: ${image} doesn't name its full version, and OpsCrew doesn't know this build, so it may be newer than the ${version} OpsCrew pins. ${image.includes("@") ? "" : "Its tag can also name another build at any deploy. "}When you know it is older, ${change}. ${NEW_IMAGE_GUIDE}`;
}

/** A changed file OpsCrew doesn't replace without its own approval, and why. */
interface GuardedFile {
  file: RenderedFile;
  state: Exclude<CopyState, "recognized">;
}

/**
 * Stops before anything is written when the pipeline of a kept set (`sets`) can't stay as it is: it
 * can't run with the scripts the repository has, or the run needs OpsCrew's version of it
 * (`needed`). `guarded` are the files OpsCrew replaces only with their path typed.
 */
async function requireKeptSetsRun(
  deps: Pick<PhaseDeps, "version">,
  root: string,
  o: {
    sets: readonly PipelineSet[];
    guarded: readonly string[];
    needed: { pipeline: string; why: string } | undefined;
    command: string;
  },
): Promise<void> {
  for (const { pipeline, files } of o.sets) {
    const problem = await pipelineProblem(
      pipeline,
      (path) => readTextIfExists(join(root, path)),
      deps.version,
    );
    const needed = o.needed?.pipeline === pipeline ? o.needed.why : undefined;
    const why = problem ?? needed;
    if (why === undefined) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew stopped before it wrote any file, because your copy of ${pipeline} can't stay as it is: ${why}.`,
      {
        hint: keptPipelineHint({
          command: o.command,
          paths: files.map(({ path }) => path).filter((path) => o.guarded.includes(path)),
          mixed: problem !== undefined,
        }),
      },
    );
  }
}

/**
 * The way out when a pipeline can't stay as it is: OpsCrew's version of `paths`, the files of its
 * set the user edited (without any, the command alone updates them), and for one with another
 * version's scripts (`mixed`), its own scripts back.
 */
export function keptPipelineHint(o: {
  command: string;
  paths: readonly string[];
  mixed: boolean;
}): string {
  if (o.paths.length === 0) {
    return `Run \`${o.command}\`: nobody edited these files, so it writes OpsCrew's version of them.`;
  }
  const take = `Take OpsCrew's version: run \`${o.command}\` in a terminal and type ${o.paths.length === 1 ? "the path" : "each path"} when it asks, or add \`${confirmPaths(o.paths)}\` in a script; then make your change again (Git still has it).`;
  if (!o.mixed) return take;
  return `${take} Or put back the scripts your copy was written with, from the commit before they changed, then commit them: \`git restore --source <commit> -- <the scripts>\`, then \`git add\` and \`git commit\`.`;
}
