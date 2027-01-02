/** What merging a pull request of OpsCrew's does, in a sentence or two. */
import { isOwnSwarmPlan } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { followsBranch } from "../environments/branches";
import { willMergeTriggerDeploy, workflowPushPaths } from "../provision/push-paths";
import type { BranchFacts } from "./facts";
import { code } from "./markdown";

/**
 * What happens once a preview environment's workflow is on the repository's default branch: each
 * pull request from a branch of the repository that changes the app gets its preview.
 */
export function previewsNext(plan: DeployPlan): string {
  return `each pull request from a branch of this repository that changes the app gets its own preview at pr-<number>-<random>.${plan.environment?.previews?.domain}, an address nobody can guess, with a comment holding it; it is updated on each push and removed with its data when the pull request is closed or merged`;
}

/** What the sentences need beyond the plan. */
export interface MergeInput {
  /** The repository's root, on the pull request's branch. */
  root: string;
  plan: DeployPlan;
  facts: Pick<BranchFacts, "changes" | "plans">;
  /** ` --env <name>` for the commands they name. */
  flag: string;
}

/** Whether merging starts a deploy of `plan`, by the workflow's own path filter on the branch. */
async function deploys(root: string, plan: DeployPlan, changed: readonly string[]) {
  return willMergeTriggerDeploy({
    plan,
    workflowPaths: await workflowPushPaths(root, plan.cicd.workflowPath),
    changedPaths: changed,
  });
}

/** Whether a push to the plan's branch is what deploys it. */
const deployedByPush = (plan: DeployPlan) =>
  plan.environment?.previews === undefined && followsBranch(plan) && !isOwnSwarmPlan(plan);

/**
 * What merging the changes of `facts` into the branch `plan` follows does.
 */
export async function mergeEffect({ root, plan, facts, flag }: MergeInput): Promise<string> {
  const changed = facts.changes.map(({ path }) => path);
  if (plan.environment?.previews !== undefined) return `Once it is merged, ${previewsNext(plan)}.`;
  if (isOwnSwarmPlan(plan)) {
    return `Merging it deploys nothing by itself: a new version goes live with \`opscrew provision${flag}\`, once the workflow has built its image.`;
  }
  const source = plan.environment?.deploySource;
  if (source?.from === "promote") {
    const app = plan.app.key === undefined ? "" : ` --app ${plan.app.key}`;
    return `Merging this deploys nothing by itself: \`opscrew promote${app} --to ${plan.environment?.name ?? "prod"}\` does, with the build that ${code(source.source)} runs.`;
  }
  // Other environments and apps whose plan changes here, when they follow the same branch.
  const others: string[] = [];
  for (const { place, is } of facts.plans) {
    if (is.state !== "read" || !deployedByPush(is.plan)) continue;
    const { cicd } = is.plan;
    if (cicd.workflowPath === plan.cicd.workflowPath || cicd.branch !== plan.cicd.branch) continue;
    if (await deploys(root, is.plan, changed)) others.push(code(place));
  }
  const too = others.length === 0 ? "" : ` It deploys ${others.join(" and ")} too.`;
  if (!(await deploys(root, plan, changed))) {
    return others.length === 0
      ? "Merging this starts no deploy: it changes none of the files the deploy pipeline watches."
      : `Merging this deploys ${others.join(" and ")}.`;
  }
  if (plan.target.provider === "localhost") {
    return `Merging this deploys the app on your computer, while \`opscrew runner start --env ${plan.environment?.name ?? "prod"}\` runs there.${too}`;
  }
  return `Merging this deploys the app.${too}`;
}
