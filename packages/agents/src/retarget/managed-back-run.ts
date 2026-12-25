/**
 * `opscrew retarget` of an app from AWS, Azure or Google Cloud to a server (feature 104, plan.md
 * decision 10): each step of `opscrew/plan.yaml`, from where the last run stopped.
 */
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  isManagedCloudProvider,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readRequirements } from "../shared";
import { startBack } from "./managed-back";
import { arriveStep } from "./managed-back-make";
import { type BackMove, inBackMove, openBack, recordedBack } from "./managed-back-side";
import { clearInterrupted, settle, switchStep, windowStep } from "./managed-back-window";
import { cloudNameOf } from "./managed-side";
import { moveOf, warnUnusedApproval } from "./session";
import { sideWords } from "./sides";
import { prepareStep, renameStep } from "./steps";
import { ABORT_COMMAND, FINISH_ABORT_HINT, RUN_COMMAND } from "./texts";
import type { RetargetOptions, RetargetResult } from "./types";

/** Refuses what a recorded move can't take from the command line, and says what it ignores. */
async function requireContinues(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<void> {
  const { from, abort } = moveOf({ plan });
  const cloud = cloudNameOf(from.target.provider);
  const words = sideWords(plan.target, "new");
  if (abort !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The move to ${words} is being aborted, so it cannot continue.`,
      { hint: FINISH_ABORT_HINT },
    );
  }
  if (options.to !== undefined && options.to !== plan.target.provider) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A move to ${words} is already in progress, so OpsCrew will not start another one.`,
      { hint: `Run \`${RUN_COMMAND}\` to continue it, or \`${ABORT_COMMAND}\` to undo it.` },
    );
  }
  if (options.serverLost !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `--server-lost is for a server that is gone, and this app moves from ${cloud}. Nothing was changed.`,
      {
        hint: `Run \`${RUN_COMMAND}\` to go on with the move, or \`${ABORT_COMMAND}\` to undo it.`,
      },
    );
  }
  if (
    options.option !== undefined ||
    options.empty !== undefined ||
    options.ownServer !== undefined
  ) {
    deps.reporter.warn(
      `Only a move's start uses --option, --empty and the server's answers; the move to ${words} continues as it started.`,
    );
  }
}

/** Goes on with the move that `plan` records. */
async function goOn(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<BackMove> {
  await requireContinues(deps, plan, options);
  const side = await recordedBack(deps, plan, {
    command: RUN_COMMAND,
    ...(options.services === undefined ? {} : { services: options.services }),
    ...(options.engine === undefined ? {} : { engine: options.engine }),
  });
  // Users first: a window that was cut left the app at the cloud stopped.
  await clearInterrupted(side);
  return openBack(side, options);
}

/** Starts a move from the cloud to the server `to`, or goes on with the one recorded. */
export async function runBackMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  to: string,
  options: RetargetOptions,
): Promise<RetargetResult> {
  const move = inBackMove(plan)
    ? await goOn(deps, plan, options)
    : await startBack(deps, plan, to, options);
  const result = await runSteps(move, options);
  warnUnusedApproval(move.base);
  return result;
}

async function runSteps(move: BackMove, options: RetargetOptions): Promise<RetargetResult> {
  const { base } = move;
  for (;;) {
    let stop: RetargetResult | undefined;
    switch (moveOf(base).step) {
      case "started":
        stop = await renameStep(base);
        break;
      case "renamed":
        stop = await prepareStep(base, options);
        break;
      case "created":
        stop = await arriveStep(move, options);
        break;
      case "deployed":
        stop = await windowStep(move, options);
        break;
      case "migrated":
        stop = await switchStep(move, options);
        break;
      case "switched":
        return settle(move);
    }
    if (stop !== undefined) return stop;
  }
}

/**
 * Where a run of `opscrew retarget` takes an app that runs on a managed cloud: the recorded move's
 * server, else `--to`'s, else the interview's; `undefined` for every other move.
 */
export async function backMoveOf(
  deps: PhaseDeps,
  plan: DeployPlan,
  to: RetargetOptions["to"],
): Promise<string | undefined> {
  if (inBackMove(plan)) return plan.target.provider;
  if (plan.retarget !== undefined || !isManagedCloudTarget(plan.target)) return undefined;
  const wanted = to ?? (await readRequirements(deps))?.provider;
  return wanted === undefined || isManagedCloudProvider(wanted) ? undefined : wanted;
}
