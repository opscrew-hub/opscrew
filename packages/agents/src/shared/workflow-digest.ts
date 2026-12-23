import { join } from "node:path";
import { canonicalJson, readTextIfExists, sha256Hex } from "@opscrew/core";
import {
  CHECK_WORKFLOW_FILE,
  contentDigest,
  homeMode,
  type Marker,
  OUTSIDE_CHECK_WORKFLOW_FILE,
  parseMarker,
  previewWorkflowPath,
  workflowStepPaths,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { followsBranch } from "../environments/branches";

type Read = (path: string) => Promise<string | undefined>;

/** Hash the YAML, every executed generated helper, and its checkout line-ending rules at one revision. */
export async function workflowDigestAt(plan: DeployPlan, read: Read, workflow?: string) {
  const yaml = workflow ?? (await read(plan.cicd.workflowPath));
  if (!yaml) return undefined;
  const entries = await Promise.all(
    workflowStepPaths(plan, yaml)
      .sort()
      .map(async (path) => {
        const body = await read(path);
        return body === undefined ? undefined : [path, sha256Hex(body)];
      }),
  );
  if (entries.some((entry) => entry === undefined)) return undefined;
  return sha256Hex(canonicalJson({ yaml: sha256Hex(yaml), helpers: entries }));
}

/** A marked generated workflow (or helper script executed by it) found in the local checkout. */
export interface MarkedWorkflowFile {
  path: string;
  marker: Marker;
}

/** One marked file whose copy at the deploy branch's tip differs from its approved marker. */
export interface WorkflowMismatch {
  path: string;
  reason: string;
}

/** Outcome of comparing marked workflows with the deploy branch's tip on GitHub (FR-6105). */
export type RunningWorkflowResult =
  | { status: "pass"; branch: string; files: string[] }
  | { status: "pending"; branch: string; files: WorkflowMismatch[] }
  | {
      status: "mismatch";
      branch: string;
      findings: WorkflowMismatch[];
      pending?: WorkflowMismatch[];
    }
  | { status: "not-checked"; reason: string; platformUnsupported?: true };

/** Read-only GitHub access needed to verify what runs at the deploy branch's tip. */
export interface RunningWorkflowGitHub {
  owner: string;
  repo: string;
  fileText?: (
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ) => Promise<string | undefined>;
  getDefaultBranch?: (owner: string, repo: string) => Promise<string>;
}

/** Repo-relative path of the scheduled check script. */
export const CHECK_SCRIPT_PATH = "opscrew/check/check.mjs";

/**
 * Pure list of generated workflow and helper-script paths that belong to `plan`, sorted by path.
 * Pass `deployWorkflowText` when already read so helper scripts referenced by `workflowStepPaths`
 * are included too. Shared by verify/drift (`markedWorkflowFiles`) and `opscrew workflows check`.
 */
export function generatedWorkflowPaths(plan: DeployPlan, deployWorkflowText?: string): string[] {
  const candidates = new Set<string>([plan.cicd.workflowPath]);
  if (plan.environment?.previews !== undefined) {
    candidates.add(previewWorkflowPath(plan));
  }
  const onGitHub = plan.cicd.provider === "github-actions";
  if (
    onGitHub &&
    plan.observability?.check?.enabled === true &&
    plan.observability.check.runner !== "cloudflare"
  ) {
    candidates.add(`.github/workflows/${CHECK_WORKFLOW_FILE}`);
    candidates.add(CHECK_SCRIPT_PATH);
  }
  if (onGitHub && homeMode(plan)) {
    candidates.add(`.github/workflows/${OUTSIDE_CHECK_WORKFLOW_FILE}`);
  }
  if (deployWorkflowText !== undefined) {
    for (const helper of workflowStepPaths(plan, deployWorkflowText)) {
      candidates.add(helper);
    }
  }
  return [...candidates].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Human-readable name for a non-GitHub CI/CD platform. */
function cicdPlatformLabel(provider: DeployPlan["cicd"]["provider"]): string {
  switch (provider) {
    case "gitlab-ci":
      return "GitLab CI";
    case "forgejo-actions":
      return "Forgejo Actions";
    case "gitea-actions":
      return "Gitea Actions";
    case "azure-pipelines":
      return "Azure Pipelines";
    case "bitbucket-pipelines":
      return "Bitbucket Pipelines";
    default:
      return provider;
  }
}

/** Formats an unknown error for a plain-English "not checked" reason. */
function reasonFromError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const detail = cause instanceof Error && cause.message ? ` (${cause.message})` : "";
    return `${error.message}${detail}`;
  }
  return String(error);
}

/**
 * Finds every marked workflow (and marked helper script referenced by the deploy workflow) that
 * belongs to `plan` in the local checkout `root`, sorted by path.
 */
export async function markedWorkflowFiles(
  root: string,
  plan: DeployPlan,
): Promise<MarkedWorkflowFile[]> {
  const deployText = await readTextIfExists(join(root, plan.cicd.workflowPath));
  const found: MarkedWorkflowFile[] = [];
  for (const path of generatedWorkflowPaths(plan, deployText)) {
    const text =
      path === plan.cicd.workflowPath ? deployText : await readTextIfExists(join(root, path));
    if (text === undefined) continue;
    const marker = parseMarker(text);
    if (marker !== undefined) found.push({ path, marker });
  }
  return found;
}

/**
 * Reads each marked workflow at the deploy branch's tip on GitHub through `github.fileText`,
 * computes its pin-normalized `contentDigest`, and compares it with the marker (FR-6105).
 * Returns `undefined` when the plan uses GitHub Actions and the checkout has no marked workflows.
 */
export async function checkRunningWorkflows(input: {
  root: string;
  plan: DeployPlan;
  github?: RunningWorkflowGitHub;
}): Promise<RunningWorkflowResult | undefined> {
  const { root, plan, github } = input;
  if (plan.cicd.provider !== "github-actions") {
    return {
      status: "not-checked",
      platformUnsupported: true,
      reason: `only GitHub Actions workflows are checked after merge (${cicdPlatformLabel(plan.cicd.provider)} is not checked yet)`,
    };
  }

  const marked = await markedWorkflowFiles(root, plan);
  if (marked.length === 0) return undefined;

  if (github === undefined) {
    return {
      status: "not-checked",
      reason: "no GitHub remote named origin was found",
    };
  }
  if (github.fileText === undefined) {
    return {
      status: "not-checked",
      reason: "no GitHub token is available (set GITHUB_TOKEN or run `gh auth login`)",
    };
  }

  let branch = plan.cicd.branch;
  if (!followsBranch(plan)) {
    if (github.getDefaultBranch === undefined) {
      return {
        status: "not-checked",
        reason: "could not determine the repository's default branch on GitHub",
      };
    }
    try {
      branch = await github.getDefaultBranch(github.owner, github.repo);
    } catch (error) {
      return {
        status: "not-checked",
        reason: `could not read the repository's default branch on GitHub: ${reasonFromError(error)}`,
      };
    }
  }

  const findings: WorkflowMismatch[] = [];
  const pending: WorkflowMismatch[] = [];
  for (const { path, marker } of marked) {
    let remoteText: string | undefined;
    try {
      remoteText = await github.fileText(github.owner, github.repo, path, branch);
    } catch (error) {
      return {
        status: "not-checked",
        reason: `could not read ${path} on ${branch}: ${reasonFromError(error)}`,
      };
    }
    if (remoteText === undefined) {
      pending.push({ path, reason: `${path} is not on ${branch} yet` });
      continue;
    }
    const remoteMarker = parseMarker(remoteText);
    const remoteDigest = contentDigest(remoteText);
    if (remoteMarker === undefined) {
      findings.push({ path, reason: `${path} on ${branch} has no OpsCrew marker` });
    } else if (remoteDigest !== remoteMarker.digest) {
      findings.push({
        path,
        reason: `${path} on ${branch} differs from its marker digest`,
      });
    } else if (remoteDigest !== marker.digest) {
      pending.push({
        path,
        reason: `${path} on ${branch} has a different approved OpsCrew copy than this checkout`,
      });
    }
  }

  if (findings.length > 0) {
    return {
      status: "mismatch",
      branch,
      findings,
      ...(pending.length > 0 ? { pending } : {}),
    };
  }
  if (pending.length > 0) {
    return { status: "pending", branch, files: pending };
  }
  return { status: "pass", branch, files: marked.map((file) => file.path) };
}
