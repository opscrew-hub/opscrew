import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { readTextIfExists, resolveProjectPaths, toPosixRelative } from "@opscrew/core";
import {
  AFFECTED_REVISIONS,
  type AffectedRevision,
  affectedAdvisories,
  affectedRepairHint,
  CHECK_WORKFLOW_FILE,
  type CopyState,
  classifyCopy,
  contentDigest,
  homeMode,
  markerLine,
  OUTSIDE_CHECK_WORKFLOW_FILE,
  parseMarker,
  previewWorkflowPath,
  workflowStepPaths,
} from "@opscrew/iac-templates";
import { appsOf, environmentsOf, readOptionalArtifact } from "@opscrew/plan-schema";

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
  /** True when no file is affected (or edited past an affected revision). */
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

const CHECK_SCRIPT_PATH = "opscrew/check/check.mjs";
const SCAN_DIRS = [
  ".github/workflows",
  ".forgejo/workflows",
  ".gitea/workflows",
  ".gitlab",
  ".azure-pipelines",
  "opscrew",
];
const SCAN_ROOT_FILES = [".gitlab-ci.yml", "bitbucket-pipelines.yml", "azure-pipelines.yml"];
const SKIP_DIRS = new Set(["node_modules", ".git", ".opscrew", "dist", ".terraform"]);
const MAX_SCAN_BYTES = 1024 * 1024;

/** Known generated pipeline paths declared by every app and environment plan in `root`. */
async function planWorkflowPaths(root: string): Promise<string[]> {
  const paths = new Set<string>();
  let apps: Awaited<ReturnType<typeof appsOf>>;
  try {
    apps = await appsOf(root);
  } catch {
    return [];
  }

  for (const app of apps) {
    let envs: string[];
    try {
      envs = await environmentsOf(root, app.key);
    } catch {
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
      } catch {
        continue;
      }
      if (plan === undefined) continue;
      paths.add(plan.cicd.workflowPath);
      if (plan.environment?.previews !== undefined) {
        paths.add(previewWorkflowPath(plan));
      }
      if (
        plan.observability?.check?.enabled === true &&
        plan.observability.check.runner !== "cloudflare"
      ) {
        paths.add(`.github/workflows/${CHECK_WORKFLOW_FILE}`);
        paths.add(CHECK_SCRIPT_PATH);
      }
      if (homeMode(plan)) {
        paths.add(`.github/workflows/${OUTSIDE_CHECK_WORKFLOW_FILE}`);
      }
      const workflowText = await readTextIfExists(join(root, plan.cicd.workflowPath));
      if (workflowText !== undefined) {
        for (const stepPath of workflowStepPaths(plan, workflowText)) {
          paths.add(stepPath);
        }
      }
    }
  }
  return [...paths];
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

/** Finds any file in the checkout's workflow/artefact folders carrying an OpsCrew marker. */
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
 * Inspects every generated workflow and pipeline file in `options.root` offline (no rendering, no
 * network): classifies each file against its own marker (`recognized`, `edited`, `unknown`, or
 * `newer`) and checks its template revision against `options.affected` (default
 * {@link AFFECTED_REVISIONS}).
 */
export async function checkWorkflows(options: CheckWorkflowsOptions): Promise<WorkflowCheckResult> {
  const { root, version } = options;
  const affectedTable = options.affected ?? AFFECTED_REVISIONS;

  const discovered = new Set<string>([
    ...(await planWorkflowPaths(root)),
    ...(await markedFilesInCheckout(root)),
  ]);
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

  const affectedCount = files.filter((file) => file.affected).length;
  return {
    files,
    affectedCount,
    ok: affectedCount === 0,
  };
}
