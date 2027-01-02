/**
 * What a pull request says of a merge while its environment's deploys are paused, as far as this run
 * knows: from the pause the command read, else from this computer's own unfinished rotation. It asks
 * nobody, so with neither it says nothing.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { promotionRecorded } from "../replica/stay-paused";
import { readPendingRotation, rotationBegan } from "../rotate/values-pending";
import { type DeployPause, rotationWindowText } from "../shared/deploy-pause";
import type { BranchFacts } from "./facts";

/** The command that deploys a promoted environment. */
export const promoteCommand = (plan: DeployPlan): string =>
  `opscrew promote${plan.app.key === undefined ? "" : ` --app ${plan.app.key}`} --to ${plan.environment?.name ?? "prod"}`;

/** What {@link pausedMerge} needs to know of the pull request. */
export interface PausedInput {
  plan: DeployPlan;
  facts: Pick<BranchFacts, "plans">;
  /** ` --env <name>` for the commands it names. */
  flag: string;
  /** The environment's pause, when the command read it. */
  paused?: DeployPause | undefined;
}

/**
 * This computer's unfinished rotation as a pause: on the servers and in the user's Portainer it holds
 * the deploys until it, or its undo, ends. A damaged file says nothing here; the commands that need
 * it stop at it.
 */
async function ownRotation(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
): Promise<{ reason: "rotation"; hash: string; restore?: { server: string } } | undefined> {
  const pending = await readPendingRotation(deps).catch(() => undefined);
  if (pending === undefined || !rotationBegan(pending)) return undefined;
  return pending.target === undefined || pending.target === "portainer"
    ? { reason: "rotation", hash: pending.hash }
    : undefined;
}

/**
 * The sentence that takes the place of "Merging this deploys the app." while a rollback, a
 * credential rotation or a database's promotion pauses the deploys, with the command that ends it;
 * `undefined` when none is known.
 */
export async function pausedMerge(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  { plan, facts, flag, paused }: PausedInput,
): Promise<string | undefined> {
  const pause = paused ?? (await ownRotation(deps));
  const promotes = plan.environment?.deploySource.from === "promote";
  // A promoted environment deploys by `opscrew promote` alone, which refuses while they are paused.
  const so = promotes
    ? `\`${promoteCommand(plan)}\` refuses`
    : "merging this doesn't deploy the app";
  const joined = promotes ? `and ${so}` : `so ${so}`;
  switch (pause?.reason) {
    case "rollback":
      return `Deploys are paused after a rollback, ${joined} until \`opscrew rollback${flag} --resume${promotes ? "" : " --deploy"}\` resumes them.`;
    case "rotation":
      return `Deploys are paused for ${await rotationWindowText(deps, plan, flag, pause.hash, pause.restore)}. Until then, ${so}.`;
    case "promote": {
      // With the promoted plan on the branch already, this run resumes them.
      const own = facts.plans.find(({ is }) => is.state === "read" && samePlan(is.plan, plan));
      if (own === undefined) return undefined;
      const { was } = own;
      if (was.state === "read" && promotionRecorded(was.plan.deployment.replicas, pause.since)) {
        return undefined;
      }
      return `Deploys are paused for a database's promotion, ${joined} until \`opscrew provision${flag}\` runs again after the merge.`;
    }
    default:
      return undefined;
  }
}

/** Whether both are the plan of the same app's same environment. */
const samePlan = (a: DeployPlan, b: DeployPlan): boolean =>
  a.app.key === b.app.key && a.environment?.name === b.environment?.name;
