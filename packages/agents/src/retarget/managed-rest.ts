/**
 * The two sides of a move to a cloud as `managed-turn.ts` starts, stops and empties them (feature
 * 104, plan.md decision 10), and what is said when a way back ends elsewhere. The workers at the
 * cloud wait until the window has copied the data.
 */
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import type {
  ManagedCloudConnector,
  ManagedRunningApp,
  ManagedStoppedApp,
} from "@opscrew/contracts";
import { canonicalJson, errorMessage, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { portainerStackName } from "@opscrew/iac-templates";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { pollUntil } from "../shared/wait";
import { movedDatabase } from "./managed-check";
import { clearCloud, lookAtCloud, MOVE_RUNS } from "./managed-copy";
import {
  type CloudSide,
  cloudDatabaseOf,
  cloudOutputs,
  noteMove,
  phasesOf,
  readMoveRecord,
} from "./managed-side";
import {
  bringBack,
  emptyCopy,
  FIRST_TURN,
  type NotBrought,
  refusalText,
  runTo,
  TurnRefused,
  type TurnSides,
} from "./managed-turn";
import { auditMove, type MoveBase, moveOf, saveMove, waitsOf } from "./session";
import { moveSide, sideWords } from "./sides";
import { ABORT_COMMAND, FINISH_COMMAND, RUN_COMMAND } from "./texts";
import { asOpsCrewError, audited, quietly, restartOldApp, withoutAddresses } from "./window";

/** The app's workers that run, by name. */
export const enabledWorkers = (plan: Pick<DeployPlan, "processes">): string[] =>
  plan.processes.workers.filter(({ enabled }) => enabled).map(({ name }) => name);

/** The app at the cloud, and the connector that stops it. */
async function runningApp(
  side: CloudSide,
): Promise<{ connector: ManagedCloudConnector; app: ManagedRunningApp }> {
  const { plan, fresh } = side;
  if (!isManagedCloudTarget(plan.target)) throw new Error("The new side is no managed cloud.");
  const { connector } = await phasesOf(side).plugin(fresh);
  const app = {
    region: plan.target.region,
    appName: plan.app.name,
    environment: fresh.paths.environment,
    computeKind: plan.target.compute,
    workers: enabledWorkers(plan),
  };
  return { connector, app };
}

/** Keeps on this computer what runs before it stops, for the way back. */
export const noteStopped =
  (side: Pick<CloudSide, "fresh" | "base">) =>
  async (ran: ManagedStoppedApp): Promise<void> => {
    // What an earlier stop noted is how it was: a repeat may find it half stopped.
    const { stopped = {} } = await readMoveRecord(side);
    const workers = { ...ran.workers, ...stopped.workers };
    await noteMove(side, {
      stopped: { ...ran, ...stopped, ...(Object.keys(workers).length === 0 ? {} : { workers }) },
    });
  };

/** Stops the app there, or its workers alone, and keeps what ran for {@link startThere}. */
async function stopThere(side: CloudSide, keepWeb: boolean): Promise<void> {
  const { connector, app } = await runningApp(side);
  if (connector.stopApp === undefined) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `The installed ${side.cloud} package can't stop an app.`,
      { hint: `Update it with \`opscrew plugin add ${side.plan.target.provider}\`.` },
    );
  }
  await connector.stopApp({
    ...app,
    ...(keepWeb ? { keepWeb } : {}),
    note: noteStopped(side),
  });
}

/** Stops the workers there until the window: the first deploys have an empty database. */
export async function stopWorkers(side: CloudSide): Promise<void> {
  const workers = enabledWorkers(side.plan);
  if (workers.length === 0) return;
  const { base, cloud } = side;
  base.deps.reporter.step(`Keeping ${listText(workers)} stopped on ${cloud} for now`);
  await audited(base, "stop workers", cloud, () => stopThere(side, true));
}

/** Starts what OpsCrew stopped there, as it was: the web process or the workers. */
export async function startThere(side: CloudSide, part: "web" | "workers"): Promise<void> {
  const { stopped = {} } = await readMoveRecord(side);
  if (stopped[part] === undefined) return;
  const { base, cloud } = side;
  const { connector, app } = await runningApp(side);
  const what = part === "web" ? "the app" : listText(Object.keys(stopped.workers ?? {}));
  base.deps.reporter.step(`Starting ${what} on ${cloud}`);
  await audited(base, `start ${part}`, cloud, async () => {
    await connector.startApp?.({ ...app, stopped: { [part]: stopped[part] } });
  });
  const { [part]: _started, ...left } = stopped;
  await noteMove(side, { stopped: left });
}

/** `error` for a sentence: no secret, no address and no full stop. */
async function sayer(base: MoveBase): Promise<(error: unknown) => string> {
  const clean = await withoutAddresses(base);
  return (error) =>
    base.deps.redactor
      .redact(clean(errorMessage(error)))
      .trim()
      .replace(/\.$/, "");
}

/** Both sides of the move as `managed-turn.ts` starts, stops and empties them. */
export function cloudSides(side: CloudSide): TurnSides & { closed(): boolean } {
  const { base, cloud } = side;
  const { deps } = base;
  const words = sideWords(moveOf(base).from.target, "old");
  const read = async () => (await readMoveRecord(side)).turn ?? FIRST_TURN;
  let closed = false;
  return {
    data: movedDatabase(base.plan) !== undefined,
    /** Whether the old app was closed for maintenance when it was started. */
    closed: () => closed,
    read,
    note: async (change) => noteMove(side, { turn: { ...(await read()), ...change } }),
    cant: () => whyOldCantStart(base),
    stop: async (which) => {
      if (which === "from") {
        // First: a run that is cut here has it started again.
        const oldAppStoppedAt = moveOf(base).oldAppStoppedAt ?? deps.clock.now().toISOString();
        await saveMove(base, { ...moveOf(base), oldAppStoppedAt });
        deps.reporter.step(`Stopping ${base.plan.app.name} on ${words}`);
        return audited(base, "stop app", words, () => moveSide(base, "old").stopApp(base));
      }
      // Nothing of it is there any more, or not yet.
      if (Object.keys(await cloudOutputs(side)).length === 0) return;
      deps.reporter.step(`Stopping the app on ${cloud}`);
      await audited(base, "stop the app there", cloud, () => stopThere(side, false));
    },
    start: async (which) => {
      if (which === "from") {
        closed = await restartOldApp(base, "", false);
        return;
      }
      const { abort: _mark, ...rest } = moveOf(base);
      const step = (await read()).visitors === "to" ? "switched" : "migrated";
      await saveMove(base, { ...rest, step });
      await startThere(side, "web");
      await startThere(side, "workers");
    },
    answers: async () => closed || oldAnswers(base),
    loaded: async () => {
      const db = await cloudDatabaseOf(side);
      if (db === undefined) return false;
      const { run, at } = await lookAtCloud(db);
      return run === MOVE_RUNS.window && at === "loaded";
    },
    empty: async () => {
      const db = await cloudDatabaseOf(side);
      if (db === undefined) return;
      deps.reporter.step(`Taking the copied data out of the database on ${cloud}`);
      const docker = await moveSide(base, "old").docker(base);
      try {
        await audited(base, "clear the copy", cloud, () => clearCloud(db, docker, true));
      } finally {
        await docker.close();
      }
    },
    confirm: (why) => confirmOff(sideTexts(side), why),
  };
}

/** What the user reads about the two sides, whichever way the app moves. */
export interface SideTexts {
  readonly base: MoveBase;
  /** The side that the app leaves, and the one it moves to. */
  readonly from: string;
  readonly to: string;
  /** What to do where a side doesn't answer: how a sentence starts. */
  readonly reach: { readonly from: string; readonly to: string };
  /** What must be true before the user types that the app at the old side is off. */
  readonly off: string;
  /** The minutes that the app at the old side has to answer. */
  readonly minutes: number;
}

/** What to do where a cloud doesn't answer. */
export const reachCloud = (cloud: string): string =>
  `Check your sign-in to ${cloud} and that this computer reaches it`;

function sideTexts({ base, cloud }: Pick<CloudSide, "base" | "cloud">): SideTexts {
  const from = sideWords(moveOf(base).from.target, "old");
  return {
    base,
    from,
    to: cloud,
    reach: { from: `Bring ${from} back`, to: reachCloud(cloud) },
    off: "Confirm only once that server is off for good, or the app is stopped there. If the server comes back, the app there may start by itself and work on its old data: stop it at once.",
    minutes: 3,
  };
}

/** Only the user can know that the old app is off, or that what it wrote may go. */
export async function confirmOff(
  { base, from: words, to: cloud, reach, off }: SideTexts,
  { gone, stale }: { gone?: unknown; stale: boolean },
): Promise<void> {
  const { deps } = base;
  const app = base.plan.app.name;
  const phrase = `${app} is off`;
  const say = await sayer(base);
  const lines = [
    ...(gone === undefined
      ? []
      : [
          `OpsCrew can't check that the app on ${words} is stopped: ${say(gone)}. It may run there.`,
        ]),
    ...(stale
      ? [
          `The app on ${words} may have served since its data was copied. What it wrote since then isn't on ${cloud}, and is lost when you go on.`,
        ]
      : []),
  ];
  if (!deps.interactive) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `${lines.join(" ")} OpsCrew didn't start the app on ${cloud}.`,
      {
        hint: `${reach.from}, then run \`${base.command}\` again. If it is gone for good, run that in a terminal: it asks you to confirm that by typing "${phrase}".`,
      },
    );
  }
  const body = { action: "retarget-old-off", app, startedAt: moveOf(base).startedAt };
  const planHash = sha256Hex(canonicalJson(body));
  const details = [
    ...lines,
    `If you confirm, OpsCrew starts the app on ${cloud} with the data it has there.`,
    ...(gone === undefined ? [`It stops the app on ${words} first.`] : [off]),
    `Hash (SHA-256): ${planHash}`,
  ].join("\n");
  deps.reporter.info(details);
  const approval = await deps.approvals.request({
    kind: "host-apply",
    title: `Run ${app} on ${cloud}, without the app on ${words}`,
    details,
    planHash,
    confirmPhrase: phrase,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `You didn't confirm that the app on ${words} is off, so OpsCrew didn't start the one on ${cloud}.`,
      { hint: `${reach.from}, then run \`${base.command}\` again.` },
    );
  }
  await auditMove(base, {
    kind: "phase",
    action: "old app off, confirmed by the user",
    target: planHash,
    decision: "approved",
    detail: `the app at the old side is off as the user says; OpsCrew ${gone === undefined ? "stops it" : "couldn't check it"}`,
  });
}

/** Takes the copied data out of the database there, whose app is stopped; a failure is said. */
export async function clearLeft(side: CloudSide): Promise<void> {
  const { base, cloud } = side;
  await quietly(
    base,
    await withoutAddresses(base),
    `take the copied data out of ${cloud}'s database, so don't push to the branch until the move goes on or is aborted`,
    () => emptyCopy(cloudSides(side)),
  );
}

/** The way on before the switch when the old side can't start the app. */
const goneHint = ({ reach, to }: SideTexts): string =>
  `${reach.from}, then run \`${ABORT_COMMAND}\` to undo the move. If it is gone for good, \`${RUN_COMMAND}\` goes on to ${to}, which has the app's data, and \`${FINISH_COMMAND}\` ends the move there.`;

/** {@link sayNotBack} for a move to a cloud. */
export const notBack = (
  side: CloudSide,
  brought: NotBrought,
  how: { halted: boolean; before?: string },
): Promise<OpsCrewError> => sayNotBack(sideTexts(side), cloudSides(side), brought, how);

/**
 * What to say after a way back that ended with `brought`: why, which app runs now, and the command
 * that goes on. `halted`: the app at the new side was stopped before this run.
 */
export async function sayNotBack(
  texts: SideTexts,
  sides: Pick<TurnSides, "read">,
  brought: NotBrought,
  { halted, before = "" }: { halted: boolean; before?: string },
): Promise<OpsCrewError> {
  const { base, from, to: cloud, reach, minutes } = texts;
  const { at, error, again } = brought;
  const say = await sayer(base);
  const text = (one: unknown) =>
    one instanceof TurnRefused
      ? one.why === "no-answer"
        ? `The app on ${from} didn't answer its health check within ${minutes} minutes`
        : refusalText(one, { from, to: cloud }, say)
      : say(one);
  const gone = error instanceof TurnRefused && error.why === "gone";
  const { code, hint } =
    error instanceof TurnRefused
      ? { code: "COMMAND_FAILED" as const, hint: undefined }
      : asOpsCrewError(error);
  const { visitors } = await sides.read();
  // It isn't, once the app at the cloud runs.
  const why = `${before}${text(error)}`.replace(/\. Your app is offline until it runs again$/, "");
  const fail = (now: string, next: string) =>
    new OpsCrewError(code === "APPROVAL_REFUSED" ? code : "COMMAND_FAILED", `${why}. ${now}`, {
      hint: next,
      cause: error,
    });
  const silent =
    error instanceof TurnRefused && (error.why === "not-stopped" || error.why === "not-emptied")
      ? `${reach.to}, then run \`${base.command}\` again.`
      : undefined;
  if (at === "to") {
    const back =
      code === "APPROVAL_REFUSED"
        ? `Run \`${ABORT_COMMAND}\` again to go back, or \`${FINISH_COMMAND}\` to keep the app there.`
        : `${gone ? reach.from : `Look at ${from}`}, then run \`${ABORT_COMMAND}\` again. If it is gone for good, \`${FINISH_COMMAND}\` keeps the app on ${cloud}.`;
    const next = silent ?? (visitors === "to" ? back : goneHint(texts));
    if (!gone || halted) {
      return fail(`The app runs on ${cloud} again, with its data. Nothing was deleted.`, next);
    }
    return fail(
      visitors === "to"
        ? `Nothing was changed; the app stays on ${cloud}.`
        : `Nothing was changed: the app runs on ${cloud} with its data, and your visitors aren't sent there yet.`,
      next,
    );
  }
  const offline = "Your app is offline: it is stopped on both sides.";
  if (at === "whole") {
    return fail(`${offline} ${cloud} has a whole copy of its data.`, goneHint(texts));
  }
  if (again instanceof TurnRefused) {
    return fail(
      gone ? "Nothing was changed." : "Nothing was deleted.",
      silent ?? hint ?? `${reach.from}, then run \`${base.command}\` again.`,
    );
  }
  const cause = asOpsCrewError(again);
  if (cause.code === "APPROVAL_REFUSED") return fail(`${say(again)}.`, cause.hint ?? "");
  return fail(
    `The app on ${cloud} is still stopped too: OpsCrew couldn't start it again (${say(again)}). Your app is offline.`,
    `Run \`${moveOf(base).abort === undefined ? RUN_COMMAND : ABORT_COMMAND}\`: it goes on from here.`,
  );
}

/** Whether OpsCrew stopped the web process there, and hasn't started it since. */
export const isHalted = async (side: CloudSide): Promise<boolean> =>
  (await readMoveRecord(side)).stopped?.web !== undefined;

/**
 * Starts the old app again before the switch, or throws which one runs instead: then with `before`,
 * what went wrong until now.
 */
export async function bringOldBack(side: CloudSide, before = ""): Promise<void> {
  const halted = await isHalted(side);
  const brought = await bringBack(cloudSides(side));
  if (brought.at !== "from") throw await notBack(side, brought, { halted, before });
  await clearLeft(side);
}

/** Starts the app at the cloud again when a way back that was cut had stopped it. */
export async function resumeCloud(side: CloudSide): Promise<void> {
  if (await isHalted(side)) await runTo(cloudSides(side));
}

/**
 * Why the old side can't start the app, in words: its server or its Docker doesn't answer, or the
 * app's container is gone. `undefined` when it can. Changes nothing.
 */
export async function whyOldCantStart(base: MoveBase): Promise<string | undefined> {
  const { plan, deps } = base;
  const words = sideWords(moveOf(base).from.target, "old");
  const projects = [plan.app.name, portainerStackName(plan)];
  try {
    const docker = await moveSide(base, "old").docker(base);
    try {
      const found = await docker.client.listContainers([`${COMPOSE_SERVICE_LABEL}=app`]);
      return found.some(({ labels }) => projects.includes(labels[COMPOSE_PROJECT_LABEL] ?? ""))
        ? undefined
        : `the app's container isn't on ${words} any more`;
    } finally {
      await docker.close();
    }
  } catch (error) {
    const clean = await withoutAddresses(base);
    const reason = deps.redactor.redact(clean(errorMessage(error))).replace(/\.$/, "");
    return `${words} doesn't answer (${reason})`;
  }
}

/** Whether the app answers its health check on the old side within 3 minutes. */
async function oldAnswers(base: MoveBase): Promise<boolean> {
  base.deps.reporter.step(
    `Checking the app on ${sideWords(moveOf(base).from.target, "old")} (up to 3 minutes)`,
  );
  const answers = await pollUntil(
    async () =>
      (await moveSide(base, "old")
        .healthy(base)
        .catch(() => false))
        ? true
        : undefined,
    { timeoutMs: 3 * 60_000, intervalMs: 5_000, ...waitsOf(base.services) },
  );
  return answers === true;
}
