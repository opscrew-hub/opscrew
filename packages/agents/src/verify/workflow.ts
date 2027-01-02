import type { GitHubClient } from "@opscrew/connector-github";
import type { CheckResult } from "@opscrew/contracts";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import { namedEnvironmentFlag } from "../runners/words";
import { checkResult, checkRunningWorkflows, type RunningWorkflowGitHub } from "../shared";

/** Input for {@link checkWorkflowMatches}. */
export interface CheckWorkflowMatchesInput {
  root: string;
  plan: DeployPlan;
  /** Repository coordinates and GitHub API client when available. */
  github?: {
    repo?: { owner: string; repo: string };
    client?: Pick<GitHubClient, "fileText" | "getRepo">;
  };
  /** ` --env <name>` for commands named in remediation text. */
  flag?: string;
}

const CHECK_ID = "workflow-matches";
const CHECK_TITLE = "Running workflow matches the approved copy";

/**
 * Checks that every marked workflow at the deploy branch's tip on GitHub still matches its
 * approved marker digest (feature 061, FR-6105). Returns `undefined` when the plan uses GitHub
 * Actions and the checkout has no marked workflows.
 */
export async function checkWorkflowMatches(
  input: CheckWorkflowMatchesInput,
): Promise<CheckResult | undefined> {
  const { root, plan, github } = input;
  // No pipeline of the app to compare: one that is still there is said by `pipelineGoneCheck`.
  if (releasedByUser(plan)) return undefined;
  const flag = input.flag ?? namedEnvironmentFlag(plan);
  let reader: RunningWorkflowGitHub | undefined;
  if (github?.repo !== undefined) {
    const client = github.client;
    reader = {
      owner: github.repo.owner,
      repo: github.repo.repo,
      ...(client !== undefined
        ? {
            fileText: (owner, repo, path, ref) => client.fileText(owner, repo, path, ref),
            getDefaultBranch: async (owner, repo) =>
              (await client.getRepo(owner, repo)).defaultBranch,
          }
        : {}),
    };
  }

  const outcome = await checkRunningWorkflows({
    root,
    plan,
    ...(reader !== undefined ? { github: reader } : {}),
  });
  if (outcome === undefined) return undefined;

  if (outcome.status === "pass") {
    return checkResult(
      CHECK_ID,
      CHECK_TITLE,
      "high",
      "pass",
      `Checked on ${outcome.branch}: ${outcome.files.join(", ")} match the approved marker.`,
      { target: outcome.files[0] },
    );
  }

  if (outcome.status === "pending") {
    const files = outcome.files.map((item) => item.path).join(", ");
    const reasons = outcome.files.map((item) => item.reason).join("; ");
    return checkResult(
      CHECK_ID,
      CHECK_TITLE,
      "medium",
      "warn",
      `Pending on ${outcome.branch}: ${files} (${reasons}). Merge OpsCrew's pull request into ${outcome.branch}, or pull.`,
      {
        remediation: `Merge OpsCrew's pull request into ${outcome.branch}, or pull the latest ${outcome.branch} and run \`opscrew verify${flag}\` again.`,
        target: outcome.files[0]?.path,
      },
    );
  }

  if (outcome.status === "not-checked") {
    if (outcome.platformUnsupported) {
      return checkResult(
        CHECK_ID,
        CHECK_TITLE,
        "medium",
        "skip",
        `Not checked: ${outcome.reason}.`,
      );
    }
    return checkResult(CHECK_ID, CHECK_TITLE, "medium", "warn", `Not checked: ${outcome.reason}.`, {
      remediation: `Check ${plan.cicd.workflowPath} on GitHub yourself, or re-run \`opscrew verify${flag}\` with a GitHub token that can read the repository.`,
    });
  }

  const files = outcome.findings.map((finding) => finding.path).join(", ");
  const reasons = outcome.findings.map((finding) => finding.reason).join("; ");
  return checkResult(
    CHECK_ID,
    CHECK_TITLE,
    "high",
    "fail",
    `The running workflow differs from the approved one: ${files} (${reasons}).`,
    {
      remediation: `Inspect ${files} on ${outcome.branch} in GitHub and run \`opscrew provision${flag}\` to restore what OpsCrew approved.`,
      target: outcome.findings[0]?.path,
    },
  );
}
