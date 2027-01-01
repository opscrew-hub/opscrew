/**
 * A move and `opscrew maintenance` (feature 107). Nothing of a move opens a closed app: no maintenance
 * window begins and no traffic is switched while the old side is closed, and a move that goes back
 * leaves it closed there. Until the window stops the old side, `opscrew maintenance off` opens the app
 * on it, with the plan as it was before the move.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, upperFirst } from "@opscrew/core";
import { canClose } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { withScheduleStops } from "../design/strategy";
import { commandFlags } from "../environments/choice";
import { askClosedAgain } from "../shared/closed";
import { oldSideTarget } from "./layouts";
import { networkBeforeMove } from "./network";
import { type MoveBase, type MoveSession, moveBase, moveOf } from "./session";
import { moveSide, sideWords } from "./sides";
import { ABORT_COMMAND, RUN_COMMAND } from "./texts";
import type { RetargetServices } from "./types";

/** The switch's refusal for a closed app. */
export class ClosedOldSide extends OpsCrewError {
  /** `sent`: visitors are sent to the new side already; else no DNS record was changed yet. */
  constructor(
    message: string,
    readonly sent: boolean,
    options: { hint: string },
  ) {
    super("PHASE_PRECONDITION", message, options);
  }
}

/** `opscrew maintenance off` with the environment's flags. */
export async function openCommand(deps: Pick<PhaseDeps, "paths">): Promise<string> {
  const { root, environment, app } = deps.paths;
  return `opscrew maintenance off${await commandFlags(root, environment, app)}`;
}

/** Whether the app is closed on the old side; undefined when its server doesn't say. */
export async function oldSideClosed(session: MoveBase): Promise<boolean | undefined> {
  // Only a server can close an app: the user's Portainer has no shell.
  const remote = await moveSide(session, "old").shell?.(session);
  if (remote === undefined) return false;
  const said = await askClosedAgain(remote, session.plan.app.name, session.services.sleep);
  return said === undefined ? undefined : said !== "open";
}

const KEPT = "The app there and its data are as they were.";

/** An old side that didn't say whether the app is closed, in words. */
export const closedUnknown = (oldWords: string): string =>
  `${oldWords} did not say whether the app is closed for maintenance`;

/**
 * Stops the move while the app is closed on the old side, as going on would open it on the new one:
 * before its next step (`run`), before the window stops anything (`window`), and before visitors go to
 * the new side (`switch`, or `sent` when they are sent there already; the way back says the rest). An
 * old side that doesn't answer, asked again, stops only the window, which needs it anyway; otherwise
 * the user is told. One that is gone is never asked.
 */
export async function requireOldSideOpen(
  session: MoveSession,
  at: "run" | "window" | "switch" | "sent",
): Promise<void> {
  const { deps, plan } = session;
  const move = moveOf(session);
  if (move.lost !== undefined || session.gaveUp !== undefined) return;
  const closed = await oldSideClosed(session);
  if (closed === false) return;
  const old = sideWords(move.from.target, "old");
  if (closed === undefined) {
    const unknown = closedUnknown(old);
    if (at !== "window") {
      deps.reporter.warn(`${upperFirst(unknown)}. If it is, this move opens it on the new side.`);
      return;
    }
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${upperFirst(unknown)}, so OpsCrew did not start the maintenance window. ${KEPT}`,
      { hint: `Check that ${old} is on and answers, then run \`${RUN_COMMAND}\` again.` },
    );
  }
  const why = `the app is closed for maintenance on ${old}, and this move would open it on ${sideWords(plan.target, "new")}`;
  const open = `Open it with \`${await openCommand(deps)}\``;
  if (at === "switch" || at === "sent") {
    throw new ClosedOldSide(why, at === "sent", { hint: `${open}.` });
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${upperFirst(why)}, so OpsCrew ${at === "window" ? "did not start the maintenance window" : "takes the move no further"}. ${KEPT}`,
    {
      hint: `${open}, then run \`${RUN_COMMAND}\` again, or undo the move with \`${ABORT_COMMAND}\`, which leaves the app closed.`,
    },
  );
}

/** The words after a way back that left the app closed on the old side. */
export async function stillClosed(session: MoveBase): Promise<string> {
  const old = sideWords(moveOf(session).from.target, "old");
  return `The app on ${old} is still closed for maintenance (\`${await openCommand(session.deps)}\` opens it)`;
}

/**
 * The plan as it was before its move, for what the move changed in it: the target, the deploy
 * settings, the image build, the tuning, the services a scheduled snapshot stops, the bucket and the
 * network. Its cost stays the new side's.
 */
export function planBeforeMove(plan: DeployPlan): DeployPlan {
  const { from } = moveOf({ plan });
  // The settings of the new server are for it alone.
  const { retarget: _move, tuning: _new, ...rest } = plan;
  const { build: _moved, ...unbuilt } = rest.app;
  // Whom the web ports are open to was recorded for the new side.
  const { webPortsOpenTo: _web, ...deployment } = rest.deployment;
  const snapshots = snapshotsBeforeMove(plan);
  return {
    ...rest,
    app: from.build === undefined ? unbuilt : { ...unbuilt, build: from.build },
    target: oldSideTarget({ from }),
    deployment,
    deploy: from.deploy,
    ...(from.tuning === undefined ? {} : { tuning: from.tuning }),
    ...(snapshots === undefined ? {} : { snapshots }),
    ...(from.objectStorage !== undefined
      ? { storage: { ...rest.storage, objectStorage: from.objectStorage } }
      : {}),
    // The old app server's member of the private network is `app` again.
    ...(rest.network !== undefined ? { network: networkBeforeMove(plan) } : {}),
  };
}

/**
 * The plan's `snapshots` with the services its schedule stopped before the move, when the new side
 * can't stop them (`retarget.from.scheduleStop`, #785). The rest is as it is now: a move changes
 * nothing else there, so what differs is the user's own change, a schedule turned off included.
 */
export function snapshotsBeforeMove(plan: DeployPlan): DeployPlan["snapshots"] {
  const { from } = moveOf({ plan });
  const { services, snapshots, target } = plan;
  const schedule = snapshots?.schedule;
  const stop = from.scheduleStop ?? [];
  if (schedule === undefined || stop.length === 0) return snapshots;
  if (withScheduleStops({ target, services }, schedule, stop).stop !== undefined) return snapshots;
  const before = withScheduleStops({ target: from.target, services }, schedule, stop);
  return { ...snapshots, schedule: before };
}

/**
 * The services of `plan` whose place in `snapshots.schedule.stop` an abort of its move can't know:
 * an earlier version started the move without recording the list (`retarget.from.scheduleStop`,
 * #785), and the new side stops no service for a copy, so the user took the list out to move there.
 */
export function unrecordedStops(plan: DeployPlan): string[] {
  const { from } = moveOf({ plan });
  const schedule = plan.snapshots?.schedule;
  if (from.scheduleStop !== undefined || schedule === undefined || schedule.stop !== undefined) {
    return [];
  }
  const { services } = plan;
  const names = services.map(({ name }) => name);
  const stops = (target: Pick<DeployPlan["target"], "provider">) =>
    withScheduleStops({ target, services }, schedule, names).stop ?? [];
  return stops(plan.target).length > 0 ? [] : stops(from.target);
}

/**
 * The plan `opscrew maintenance off` opens the app with while a move is recorded: {@link planBeforeMove}
 * as long as the old side serves the app. Undefined once the move's window stopped the app there,
 * once its data or its traffic is on the new side, and for an old side that can't close an app.
 */
export function openableOldPlan(plan: DeployPlan): DeployPlan | undefined {
  const move = plan.retarget;
  if (move === undefined || move.lost !== undefined || move.oldAppStoppedAt !== undefined) {
    return undefined;
  }
  if (move.step === "migrated" || move.step === "switched") return undefined;
  const before = planBeforeMove(plan);
  return canClose(before) ? before : undefined;
}

/** The deploy user's shell on the server the app of `plan` moves from. */
export async function oldSideShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  command: string,
  services: Pick<RetargetServices, "remote">,
): Promise<RemoteExec> {
  const base = await moveBase(deps, plan, { command, services });
  const shell = await moveSide(base, "old").shell?.(base);
  if (shell === undefined) throw new OpsCrewError("INTERNAL", "The old side has no shell.");
  return shell;
}
