/**
 * What a pull request says of a merge while its environment's deploys are paused: from what the
 * publishing command was answered ({@link PauseLookup}), else from this computer's own unfinished
 * rotation. It fails at nothing it can't read.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { promotionRecorded } from "../replica/stay-paused";
import { readPendingRotation, rotationBegan } from "../rotate/values-pending";
import { type PauseAnswer, rotationWindowText } from "../shared/deploy-pause";
import type { BranchFacts } from "./facts";
import { code } from "./markdown";
import { valuesPlace } from "./new-values";

/** The command that deploys a promoted environment. */
export const promoteCommand = (plan: DeployPlan): string =>
  `opscrew promote${plan.app.key === undefined ? "" : ` --app ${plan.app.key}`} --to ${plan.environment?.name ?? "prod"}`;

/** `plan`'s environment as the texts name it: `prod`, or `<key>/prod` of a further app. */
export const placeOfPlan = (plan: DeployPlan): string =>
  valuesPlace({ app: plan.app.key, environment: plan.environment?.name ?? "prod" });

/** What {@link pausedMerge} needs to know of the pull request. */
export interface PausedInput {
  plan: DeployPlan;
  facts: Pick<BranchFacts, "plans">;
  /** ` --env <name>` for the commands it names. */
  flag: string;
  /** Whether the environment's deploys are paused. */
  paused: PauseAnswer;
  /** True for `opscrew provision`, which ends a promotion's pause once its plan is published. */
  resumes?: boolean;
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
 * The sentence that takes the place of "Merging this deploys the app." while something pauses the
 * deploys, with what ends it; `undefined` when nothing known does.
 */
export async function pausedMerge(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  { plan, facts, flag, paused, resumes }: PausedInput,
): Promise<string | undefined> {
  const pause = typeof paused === "object" ? paused : await ownRotation(deps);
  const promotes = plan.environment?.deploySource.from === "promote";
  // A promoted environment deploys by `opscrew promote` alone, which refuses while they are paused.
  const so = promotes
    ? `\`${promoteCommand(plan)}\` refuses`
    : "merging this doesn't deploy the app";
  const joined = promotes ? `and ${so}` : `so ${so}`;
  const held = `The deploys of ${code(placeOfPlan(plan))} are paused`;
  switch (pause?.reason) {
    case "rollback":
      return `${held} after a rollback, ${joined} until \`opscrew rollback${flag} --resume${promotes ? "" : " --deploy"}\` resumes them.`;
    case "rotation": {
      const window = await rotationWindowText(deps, plan, flag, pause.hash, pause.restore).catch(
        () =>
          "a credential rotation's window: `opscrew rotate` with its services, or with `--undo`, ends it",
      );
      return `${held} for ${window}. Until then, ${so}.`;
    }
    case "promote": {
      // A plan the branch doesn't change is on the base branch as it is here.
      const own = facts.plans.find(({ is }) => is.state === "read" && samePlan(is.plan, plan));
      const was = own === undefined ? plan : own.was.state === "read" ? own.was.plan : undefined;
      const published =
        was !== undefined && promotionRecorded(was.deployment.replicas, pause.since);
      if (published && resumes === true) return undefined;
      return `${held} for a database's promotion, ${joined} until \`opscrew provision${flag}\` runs again${published ? "" : " after the merge"}.`;
    }
    case "move":
      return `${held} for a move's maintenance window. Until that move ends, ${so}.`;
    case "postgres-rebuild":
      return `${held} for PostgreSQL maintenance, ${joined} until \`opscrew provision${flag}\` finishes it.`;
    default:
      return undefined;
  }
}

/** Whether both are the plan of the same app's same environment. */
export const samePlan = (a: DeployPlan, b: DeployPlan): boolean =>
  a.app.key === b.app.key && a.environment?.name === b.environment?.name;
