/** The plans of a Docker Swarm deploy besides the app's stack, as a `--plan-only` run names them. */
import { SWARM_ADDON_NAMES, swarmAddonStackName } from "@opscrew/connector-ssh-host";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { TypedApproval } from "../shared/host-plan";
import type { ProvisionResult } from "./types";

/** One of those plans: what to call it, and the name typed to approve it, when its hash isn't enough. */
export interface SwarmStepPlan {
  hash: string;
  label: string;
  typed?: TypedApproval;
}

/** What approves a plan. */
export type StepApproval = Pick<SwarmStepPlan, "hash" | "typed">;

/** What follows `opscrew provision` to approve `steps` in a script, each typed name once. */
export function approveStepFlags(...steps: readonly StepApproval[]): string {
  const names = new Set(steps.flatMap(({ typed }) => (typed === undefined ? [] : [typed.phrase])));
  return [
    ...steps.map(({ hash }) => `--approve ${hash}`),
    ...[...names].map((name) => `--confirm ${name}`),
  ].join(" ");
}

/**
 * Said of a plan beside the app's stack, `what`, that wasn't approved in a run that applies: `command`
 * shows how to approve it, since the stack's own plan is asked for first again.
 */
export const stepNotApprovedText = (what: string, command: string): string =>
  `${what} was not approved. Run \`${command} --plan-only\` for the command that approves it with the stack's plan.`;

/** True when `name` is an add-on's stack on the Docker Swarm of `plan`: typed to remove it. */
export function isSwarmAddonStack(plan: Pick<DeployPlan, "target">, name: string): boolean {
  return (
    "swarm" in plan.target &&
    plan.target.swarm === true &&
    SWARM_ADDON_NAMES.some((addon) => swarmAddonStackName(addon) === name)
  );
}

/**
 * The result's fields that name each plan: `access`, the Cloudflare Access plan, which goes before
 * the stack, and `steps`, those after it, in the order they apply.
 */
export function swarmStepFields(
  access: SwarmStepPlan | undefined,
  steps: readonly SwarmStepPlan[],
): Pick<
  ProvisionResult,
  "swarmAccessPlanHash" | "swarmStepPlanHashes" | "planLabels" | "typedNames"
> {
  const all = [...(access === undefined ? [] : [access]), ...steps];
  if (all.length === 0) return {};
  const typed = all.flatMap((step) =>
    step.typed === undefined ? [] : [[step.hash, step.typed] as const],
  );
  return {
    ...(access === undefined ? {} : { swarmAccessPlanHash: access.hash }),
    ...(steps.length === 0 ? {} : { swarmStepPlanHashes: steps.map(({ hash }) => hash) }),
    planLabels: Object.fromEntries(all.map(({ hash, label }) => [hash, label])),
    ...(typed.length === 0 ? {} : { typedNames: Object.fromEntries(typed) }),
  };
}
