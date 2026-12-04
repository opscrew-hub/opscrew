import { parseGitHubRepo } from "@opscrew/connector-github";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GitHubApi, ProvisionServices } from "../provision/types";
import { namedEnvironmentFlag } from "../runners/words";
import {
  checkRunningWorkflows,
  gitClient,
  githubClientFromToken,
  type RunningWorkflowGitHub,
} from "../shared";
import type { WorkflowDrift } from "./types";

/**
 * Checks each marked workflow at the deploy branch's tip on GitHub against its approved marker
 * (feature 061, FR-6105). Returns `undefined` when every marked workflow matches or when the
 * checkout has no marked workflows on GitHub Actions.
 */
export async function workflowDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "github"> = {},
  flag = namedEnvironmentFlag(plan),
  knownRepo?: { owner: string; repo: string },
): Promise<WorkflowDrift | undefined> {
  if (plan.cicd.provider !== "github-actions") {
    const outcome = await checkRunningWorkflows({ root: deps.paths.root, plan });
    if (outcome?.status === "not-checked") {
      return { status: "not-checked", findings: [], reason: outcome.reason };
    }
    return undefined;
  }

  let coords = knownRepo;
  if (coords === undefined) {
    try {
      const remote = await gitClient(deps).remoteUrl();
      coords = remote ? parseGitHubRepo(remote) : undefined;
    } catch {
      coords = undefined;
    }
  }

  let reader: RunningWorkflowGitHub | undefined;
  if (coords !== undefined) {
    let api: Pick<GitHubApi, "fileText" | "getRepo"> | null | undefined = services.github;
    if (api === undefined) {
      api = (await githubClientFromToken(deps)) ?? null;
    }
    reader = {
      owner: coords.owner,
      repo: coords.repo,
      ...(api !== null && api.fileText !== undefined
        ? {
            fileText: api.fileText.bind(api),
            getDefaultBranch: async (owner, repo) => (await api.getRepo(owner, repo)).defaultBranch,
          }
        : {}),
    };
  }

  const outcome = await checkRunningWorkflows({
    root: deps.paths.root,
    plan,
    ...(reader !== undefined ? { github: reader } : {}),
  });
  if (outcome === undefined || outcome.status === "pass") return undefined;

  if (outcome.status === "pending") {
    const reasons = outcome.files.map((item) => item.reason).join("; ");
    return {
      status: "pending",
      branch: outcome.branch,
      findings: [],
      reason: deps.redactor.redact(
        `${reasons}. Merge OpsCrew's pull request into ${outcome.branch}, or pull.`,
      ),
    };
  }

  if (outcome.status === "not-checked") {
    return { status: "not-checked", findings: [], reason: deps.redactor.redact(outcome.reason) };
  }

  return {
    status: "mismatch",
    branch: outcome.branch,
    findings: outcome.findings.map((finding) => ({
      path: finding.path,
      title: "The running workflow differs from the approved one",
      detail: `${finding.reason}. Inspect it on GitHub or run \`opscrew provision${flag}\` to restore what OpsCrew approved.`,
    })),
  };
}
