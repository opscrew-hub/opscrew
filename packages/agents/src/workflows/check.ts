import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readTextIfExists, resolveProjectPaths, toPosixRelative } from "@opscrew/core";
import {
  AFFECTED_REVISIONS,
  type AffectedRevision,
  affectedAdvisories,
  affectedRepairHint,
  type CopyState,
  classifyCopy,
  contentDigest,
  isPipelineFile,
  markerLine,
  parseMarker,
} from "@opscrew/iac-templates";
import { appsOf, environmentsOf, readOptionalArtifact } from "@opscrew/plan-schema";
import { commandFlags } from "../environments/choice";
import { generatedWorkflowPaths } from "../shared";
import { keptPipelineHint } from "../shared/files";
import { editedPipelineFiles, pipelineProblem } from "../shared/pipeline-set";

/** One advisory hit on a generated file's template revision. */
export interface WorkflowAdvisoryHit {
  id: string;
  template: string;
  revisions: readonly number[];
  fixedIn: string;
  summary: string;
  repair: string;
}

/** Offline classification and advisory status of one generated workflow or pipeline file. */
export interface WorkflowFileCheck {
  path: string;
  state: CopyState;
  template?: string;
  revision?: number;
  generator?: string;
  digest?: string;
  /** True when the file's template revision is in the affected table (including edited copies). */
  affected: boolean;
  advisories: readonly WorkflowAdvisoryHit[];
}

/** Result of {@link checkWorkflows}. */
export interface WorkflowCheckResult {
  files: WorkflowFileCheck[];
  affectedCount: number;
  /**
   * Each pipeline that can't run with the scripts beside it, in plain English: one it runs isn't
   * there, or is of another OpsCrew version (issue #749), and what to do. Left out without any.
   */
  problems?: { problem: string; fix: string }[];
  /** Plain-English notes for skipped or unreadable plan files encountered during discovery. */
  notes?: string[];
  /** True when no file is affected (or edited past an affected revision) and none is in `problems`. */
  ok: boolean;
}

/** Options for {@link checkWorkflows} (strictly offline; no render, no network). */
export interface CheckWorkflowsOptions {
  root: string;
  /** Running OpsCrew version used to classify markers from newer releases as `newer`. */
  version: string;
  /** Advisories table (default {@link AFFECTED_REVISIONS}). */
  affected?: readonly AffectedRevision[];
}

/**
 * The folders whose marked files are checked: the workflow and pipeline folders. Step scripts under
 * `opscrew/` count only when a plan's workflow runs them ({@link planWorkflowPaths}), so a script a
 * renamed step left behind is not reported.
 */
const SCAN_DIRS = [
  ".github/workflows",
  ".forgejo/workflows",
  ".gitea/workflows",
  ".gitlab",
  ".azure-pipelines",
];
const SCAN_ROOT_FILES = [".gitlab-ci.yml", "bitbucket-pipelines.yml", "azure-pipelines.yml"];
const SKIP_DIRS = new Set(["node_modules", ".git", ".opscrew", "dist", ".terraform"]);
const MAX_SCAN_BYTES = 1024 * 1024;

function errorReason(root: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? raw;
  const absRoot = resolve(root).replace(/\\/g, "/");
  return firstLine
    .replace(/\\/g, "/")
    .replaceAll(`${absRoot}/`, "")
    .replace(/[.:]+$/, "");
}

/**
 * Known generated pipeline paths declared by every app and environment plan in `root`, with the step
 * scripts each plan's workflow runs (`workflowStepPaths`).
 */
async function planWorkflowPaths(
  root: string,
): Promise<{ paths: string[]; notes: string[]; flags: Map<string, string> }> {
  const paths = new Set<string>();
  /** By workflow, what `opscrew provision` adds for its app and environment. */
  const flags = new Map<string, string>();
  const notes: string[] = [];
  let apps: Awaited<ReturnType<typeof appsOf>>;
  try {
    apps = await appsOf(root);
  } catch (error) {
    notes.push(`Could not read apps under opscrew/: ${errorReason(root, error)}.`);
    return { paths: [], notes, flags };
  }

  for (const app of apps) {
    let envs: string[];
    try {
      envs = await environmentsOf(root, app.key);
    } catch (error) {
      notes.push(
        `Could not list environments for ${app.key ?? "the default app"}: ${errorReason(root, error)}.`,
      );
      continue;
    }
    for (const environment of envs) {
      const projectPaths = resolveProjectPaths(root, {
        ...(app.key !== undefined ? { app: app.key } : {}),
        environment,
      });
      let plan: Awaited<ReturnType<typeof readOptionalArtifact<"plan">>>;
      try {
        plan = await readOptionalArtifact("plan", projectPaths.files.plan);
      } catch (error) {
        const relPlan = toPosixRelative(root, projectPaths.files.plan);
        notes.push(`Could not read ${relPlan}: ${errorReason(root, error)}.`);
        continue;
      }
      if (plan === undefined) continue;
      flags.set(plan.cicd.workflowPath, await commandFlags(root, environment, app.key));
      const workflowText = await readTextIfExists(join(root, plan.cicd.workflowPath));
      for (const rel of generatedWorkflowPaths(plan, workflowText)) {
        paths.add(rel);
      }
    }
  }
  return { paths: [...paths], notes, flags };
}

/** Recursively collects regular file paths under `dir` up to {@link MAX_SCAN_BYTES}. */
async function collectFiles(root: string, dir: string, out: string[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await collectFiles(root, full, out);
    } else if (entry.isFile()) {
      try {
        const info = await stat(full);
        if (info.size <= MAX_SCAN_BYTES) out.push(toPosixRelative(root, full));
      } catch {
        // Ignore unreadable entries.
      }
    }
  }
}

/** Finds any file in the checkout's workflow and pipeline folders carrying an OpsCrew marker. */
async function markedFilesInCheckout(root: string): Promise<string[]> {
  const candidates: string[] = [];
  for (const dir of SCAN_DIRS) {
    await collectFiles(root, join(root, dir), candidates);
  }
  for (const rel of SCAN_ROOT_FILES) {
    candidates.push(rel);
  }
  const marked: string[] = [];
  for (const rel of candidates) {
    const text = await readTextIfExists(join(root, rel));
    if (text !== undefined && parseMarker(text) !== undefined) {
      marked.push(rel);
    }
  }
  return marked;
}

/**
 * Inspects every generated workflow and pipeline file in `options.root`, and each step script a
 * plan's workflow runs, offline (no rendering, no network): classifies each file against its own
 * marker (`recognized`, `edited`, `unknown`, or `newer`) and checks its template revision against
 * `options.affected` (default {@link AFFECTED_REVISIONS}).
 */
export async function checkWorkflows(options: CheckWorkflowsOptions): Promise<WorkflowCheckResult> {
  const { root, version } = options;
  const affectedTable = options.affected ?? AFFECTED_REVISIONS;

  const fromPlans = await planWorkflowPaths(root);
  const discovered = new Set<string>([...fromPlans.paths, ...(await markedFilesInCheckout(root))]);
  const sortedPaths = [...discovered].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const files: WorkflowFileCheck[] = [];
  for (const rel of sortedPaths) {
    const text = await readTextIfExists(join(root, rel));
    if (text === undefined) continue;
    const marker = parseMarker(text);
    if (marker === undefined) {
      files.push({
        path: rel,
        state: "unknown",
        affected: false,
        advisories: [],
      });
      continue;
    }

    // Reuse `classifyCopy` offline without rendering: passing a synthetic marker line with the
    // running CLI version preserves exact recognized / edited / newer semantics.
    const reference = markerLine(
      {
        generator: version,
        template: marker.template,
        revision: marker.revision,
        digest: marker.digest,
      },
      "#",
    );
    const state = classifyCopy(text, reference);
    const digest = contentDigest(text);
    const hits: WorkflowAdvisoryHit[] = affectedAdvisories(
      marker.template,
      marker.revision,
      affectedTable,
    ).map((entry) => ({
      id: entry.id,
      template: entry.template,
      revisions: entry.revisions,
      fixedIn: entry.fixedIn,
      summary: entry.summary,
      repair: affectedRepairHint(entry.fixedIn),
    }));

    files.push({
      path: rel,
      state,
      template: marker.template,
      revision: marker.revision,
      generator: marker.generator,
      digest,
      affected: hits.length > 0,
      advisories: hits,
    });
  }

  const problems: { problem: string; fix: string }[] = [];
  const onDisk = (rel: string) => readTextIfExists(join(root, rel));
  for (const { path, template } of files) {
    if (template === undefined || !isPipelineFile(path)) continue;
    const problem = await pipelineProblem(path, onDisk, version);
    if (problem === undefined) continue;
    const fix = keptPipelineHint({
      command: `npx opscrew provision${fromPlans.flags.get(path) ?? ""}`,
      paths: await editedPipelineFiles(path, onDisk, version),
      mixed: true,
    });
    problems.push({ problem, fix });
  }

  const affectedCount = files.filter((file) => file.affected).length;
  return {
    files,
    affectedCount,
    ...(problems.length > 0 ? { problems } : {}),
    ...(fromPlans.notes.length > 0 ? { notes: fromPlans.notes } : {}),
    ok: affectedCount === 0 && problems.length === 0,
  };
}
