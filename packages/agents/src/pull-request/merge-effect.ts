/** What merging a pull request of OpsCrew's does, in a sentence or two. */
import { join } from "node:path";
import { exists } from "@opscrew/core";
import { checkEnvironmentKey, isOwnSwarmPlan } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { repositoryEnvironments } from "../apps/names";
import type { PhaseDeps } from "../context";
import { followsBranch } from "../environments/branches";
import { willMergeTriggerDeploy, workflowPushPaths } from "../provision/push-paths";
import type { PauseLookup } from "../shared/deploy-pause";
import type { BranchFacts } from "./facts";
import { code } from "./markdown";
import { pausedMerge, placeOfPlan, promoteCommand } from "./paused";

/**
 * What happens once a preview environment's workflow is on the repository's default branch: each
 * pull request from a branch of the repository that changes the app gets its preview.
 */
export function previewsNext(plan: DeployPlan): string {
  return `each pull request from a branch of this repository that changes the app gets its own preview at pr-<number>-<random>.${plan.environment?.previews?.domain}, an address nobody can guess, with a comment holding it; it is updated on each push and removed with its data when the pull request is closed or merged`;
}

/** What the sentences need beyond the plan. */
export interface MergeInput {
  plan: DeployPlan;
  facts: Pick<BranchFacts, "changes" | "plans">;
  /** ` --env <name>` for the commands they name. */
  flag: string;
  /** Whether an environment's deploys are paused. */
  paused: PauseLookup;
  /** True for `opscrew provision`, which ends a promotion's pause once its plan is published. */
  resumes?: boolean;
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
export const deployedByPush = (plan: DeployPlan) =>
  plan.environment?.previews === undefined && followsBranch(plan) && !isOwnSwarmPlan(plan);

const and = (items: readonly string[]): string =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** The other environments and apps the same merge deploys, and those it would if none paused them. */
interface Others {
  deployed: string[];
  paused: string[];
  /** Whether nobody could tell if one of {@link deployed} is paused. */
  unknown: boolean;
}

/**
 * The repository's other environments that the merge deploys, by each one's own pipeline: where the
 * Git host has no path filter, all that follow the same branch.
 */
async function othersOf(
  deps: Pick<PhaseDeps, "paths">,
  { plan, facts, paused }: MergeInput,
): Promise<Others> {
  const { root } = deps.paths;
  const changed = facts.changes.map(({ path }) => path);
  // A plan nobody can read is no reason to have no text: the ones the branch changes stay.
  const all = await repositoryEnvironments(deps.paths, undefined, {
    deployed: true,
    lenient: true,
  }).catch(() => []);
  const plans = new Map<string, DeployPlan>();
  for (const { is } of facts.plans) {
    if (is.state === "read") plans.set(checkEnvironmentKey(is.plan), is.plan);
  }
  for (const { plan: one } of all) if (one !== undefined) plans.set(checkEnvironmentKey(one), one);
  plans.delete(checkEnvironmentKey(plan));
  const others: Others = { deployed: [], paused: [], unknown: false };
  for (const one of plans.values()) {
    if (!deployedByPush(one) || one.cicd.branch !== plan.cicd.branch) continue;
    // One that is only designed has no pipeline yet.
    if (!(await exists(join(root, one.cicd.workflowPath)))) continue;
    if (!(await deploys(root, one, changed))) continue;
    const answer = await paused(one);
    others.unknown ||= answer === "unknown";
    others[typeof answer === "object" ? "paused" : "deployed"].push(code(placeOfPlan(one)));
  }
  return others;
}

/**
 * What merging the changes of `facts` into the branch `plan` follows does. `deps` are the plan's
 * environment's, whose root is on the pull request's branch.
 */
export async function mergeEffect(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  input: MergeInput,
): Promise<string> {
  const { plan, facts, flag } = input;
  if (plan.environment?.previews !== undefined) return `Once it is merged, ${previewsNext(plan)}.`;
  if (isOwnSwarmPlan(plan)) {
    return `Merging it deploys nothing by itself: a new version goes live with \`opscrew provision${flag}\`, once the workflow has built its image.`;
  }
  const others = await othersOf(deps, input);
  const named = and(others.deployed);
  const some = others.deployed.length > 0;
  const unless = others.unknown ? ", unless their deploys are paused" : "";
  /** Said after what becomes of the environment itself. */
  const stay =
    others.paused.length === 0 ? "" : ` The deploys of ${and(others.paused)} are paused.`;
  const source = plan.environment?.deploySource;
  const answer = await input.paused(plan);
  if (source?.from === "promote") {
    const held = await pausedMerge(deps, { ...input, paused: answer });
    if (held !== undefined)
      return `${held}${some ? ` Merging this deploys ${named}${unless}.` : ""}${stay}`;
    const promote = `\`${promoteCommand(plan)}\` does, with the build that ${code(source.source)} runs.${stay}`;
    return some
      ? `Merging this deploys ${named}${unless}, but not ${code(placeOfPlan(plan))}: ${promote}`
      : `Merging this deploys nothing by itself: ${promote}`;
  }
  const changed = facts.changes.map(({ path }) => path);
  if (!(await deploys(deps.paths.root, plan, changed))) {
    return some
      ? `Merging this deploys ${named}${unless}.${stay}`
      : stay === ""
        ? "Merging this starts no deploy: it changes none of the files the deploy pipeline watches."
        : `Merging this starts no deploy.${stay}`;
  }
  const held = await pausedMerge(deps, { ...input, paused: answer });
  if (held !== undefined)
    return `${held}${some ? ` It does deploy ${named}${unless}.` : ""}${stay}`;
  const too = `${some ? ` It deploys ${named} too${unless}.` : ""}${stay}`;
  const but = answer === "unknown" ? ", unless its deploys are paused" : "";
  if (plan.target.provider === "localhost") {
    return `Merging this deploys the app on your computer, while \`opscrew runner start --env ${plan.environment?.name ?? "prod"}\` runs there${but}.${too}`;
  }
  return `Merging this deploys the app${but}.${too}`;
}
