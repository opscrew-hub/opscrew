/**
 * The two sides of a move to a cloud as `managed-turn.ts` starts, stops and empties them (feature
 * 104, plan.md decision 10), and what is said when a way back ends elsewhere. The workers and the
 * scheduled jobs at the cloud wait until the switch, and until the old app is stopped.
 */
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import type {
  ManagedCloudConnector,
  ManagedRunningApp,
  ManagedStoppedApp,
} from "@opscrew/contracts";
import {
  canonicalJson,
  errorMessage,
  listText,
  OpsCrewError,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import { portainerStackName, processServices } from "@opscrew/iac-templates";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { pollUntil } from "../shared/wait";
import { movedDatabase } from "./managed-check";
import { clearCloud, lookAtCloud, MOVE_RUNS } from "./managed-copy";
import {
  type CloudSide,
  cloudDatabaseOf,
  cloudOutputs,
  noteMove,
  notHere,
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
  type TurnSide,
  type TurnSides,
} from "./managed-turn";
import { auditMove, type MoveBase, moveOf, saveMove, waitsOf } from "./session";
import { moveSide, sideWords } from "./sides";
import { ABORT_COMMAND, FINISH_COMMAND, RUN_COMMAND } from "./texts";
import {
  asOpsCrewError,
  audited,
  quietly,
  restartOldApp,
  stepBefore,
  withoutAddresses,
} from "./window";

/** The app's workers that run, by name. */
export const enabledWorkers = (plan: Pick<DeployPlan, "processes">): string[] =>
  plan.processes.workers.filter(({ enabled }) => enabled).map(({ name }) => name);

/** The app's scheduled jobs whose times count, by name. */
export const enabledJobs = (plan: Pick<DeployPlan, "processes">): string[] =>
  plan.processes.cron.filter(({ enabled }) => enabled).map(({ name }) => name);

/** What the app runs beside its web process, by name. */
export const enabledBeside = (plan: Pick<DeployPlan, "processes">): string[] => [
  ...enabledWorkers(plan),
  ...enabledJobs(plan),
];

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
    jobs: enabledJobs(plan),
  };
  return { connector, app };
}

/** Keeps on this computer what runs at the cloud before it stops, for its start; `found` hears of it. */
export const noteStopped =
  (side: Pick<CloudSide, "fresh" | "base">, found: () => void = () => undefined) =>
  async (ran: ManagedStoppedApp): Promise<void> => {
    found();
    // What an earlier stop noted is how it was: a repeat may find it half stopped.
    const { stopped = {} } = await readMoveRecord(side);
    const workers = { ...ran.workers, ...stopped.workers };
    const jobs = { ...ran.jobs, ...stopped.jobs };
    await noteMove(side, {
      stopped: {
        ...ran,
        ...stopped,
        ...(Object.keys(workers).length === 0 ? {} : { workers }),
        ...(Object.keys(jobs).length === 0 ? {} : { jobs }),
      },
    });
  };

/** Stops the app there, or what runs beside its web process alone, and keeps what ran for {@link startThere}. */
async function stopThere(
  side: CloudSide,
  keepWeb: boolean,
  /** Something ran there. */
  found?: () => void,
): Promise<void> {
  const { connector, app } = await runningApp(side);
  if (connector.stopApp === undefined) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `The installed ${side.cloud} package can't stop an app.`,
      { hint: `Update it with \`opscrew plugin add ${side.plan.target.provider}\`.` },
    );
  }
  const again = !keepWeb && thisRun(side).stopped.has("to");
  await connector.stopApp({
    ...app,
    ...(keepWeb ? { keepWeb } : {}),
    ...(again ? { again } : {}),
    note: async (ran) => {
      // Each deploy from now on leaves these out, so they may miss a version.
      if ((ran.workers ?? ran.jobs) !== undefined && deploysLeaveStopped(side.plan)) {
        await noteMove(side, { undeployed: true });
      }
      await noteStopped(side, found)(ran);
    },
  });
}

/**
 * Whether a deploy to this cloud leaves a stopped worker or job without the app: Azure doesn't
 * document what a change of one starts. On the others it gets the app and stays stopped.
 */
export const deploysLeaveStopped = ({ target }: Pick<DeployPlan, "target">): boolean =>
  target.provider === "azure";

/**
 * Stops the workers and jobs there until the switch: the first deploys have an empty database, and
 * what they do on the copy before the switch would be lost on the way back.
 */
export async function stopBeside(side: CloudSide): Promise<void> {
  const names = enabledBeside(side.plan);
  if (names.length === 0) return;
  const { base, cloud } = side;
  base.deps.reporter.step(`Keeping ${listText(names)} stopped on ${cloud} for now`);
  if (deploysLeaveStopped(side.plan)) await noteMove(side, { undeployed: true });
  await audited(base, "stop workers and jobs", cloud, () => stopThere(side, true));
}

/** `workers` as they were stopped: one that had no copy then has as many as the plan says. */
export function asPlanned(
  plan: Pick<DeployPlan, "processes">,
  workers: NonNullable<ManagedStoppedApp["workers"]>,
): NonNullable<ManagedStoppedApp["workers"]> {
  const planned = new Map(plan.processes.workers.map(({ name, count }) => [name, count]));
  return Object.fromEntries(
    Object.entries(workers).map(([name, had]) => {
      const copies = planned.get(name);
      return [name, copies === undefined ? had : { copies, ...had }];
    }),
  );
}

/** Starts what OpsCrew stopped there, as it was: the web process, or what runs beside it. */
async function startThere(side: CloudSide, part: "web" | "beside"): Promise<void> {
  const { stopped = {} } = await readMoveRecord(side);
  const { web, ...beside } = stopped;
  const workers = asPlanned(side.plan, beside.workers ?? {});
  const starts =
    part === "web"
      ? web && { web }
      : (beside.workers ?? beside.jobs) && {
          ...(beside.workers === undefined ? {} : { workers }),
          ...(beside.jobs === undefined ? {} : { jobs: beside.jobs }),
        };
  if (starts === undefined) return;
  const { base, cloud } = side;
  thisRun(side).stopped.delete("to");
  const { connector, app } = await runningApp(side);
  const names = [beside.workers, beside.jobs].flatMap((ones) => Object.keys(ones ?? {}));
  const what = part === "web" ? "the app" : listText(names);
  base.deps.reporter.step(`Starting ${what} on ${cloud}`);
  await audited(base, `start ${part === "web" ? part : "workers and jobs"}`, cloud, async () => {
    await connector.startApp?.({ ...app, stopped: starts });
  });
  await noteMove(side, { stopped: part === "web" ? beside : web === undefined ? {} : { web } });
}

/** Starts the web process alone: `managed-turn.ts` says when the workers and jobs start. */
export const startWeb = (side: CloudSide): Promise<void> => startThere(side, "web");

/** Whether OpsCrew stopped the workers and jobs there, and hasn't started them since. */
export async function besideHalted(side: CloudSide): Promise<boolean> {
  const { stopped } = await readMoveRecord(side);
  return (stopped?.workers ?? stopped?.jobs) !== undefined;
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

/** What this run proved or was told: the next one asks again. */
interface ThisRun {
  /** The sides whose app it stopped, and didn't start since. */
  stopped: Set<TurnSide>;
  /** The user typed that the app at the old side is off. */
  off: boolean;
  /** The same of the new side, whose server gives no answer. */
  serverOff: boolean;
}
const runs = new WeakMap<CloudSide["fresh"], ThisRun>();
export function thisRun({ fresh }: Pick<CloudSide, "fresh">): ThisRun {
  const run = runs.get(fresh) ?? { stopped: new Set(), off: false, serverOff: false };
  runs.set(fresh, run);
  return run;
}

/**
 * The app's containers on a server that run or have run: when each started, as Docker says it.
 * `web`: whether the app's own one runs.
 */
export async function startsOn(
  base: MoveBase,
  which: "old" | "new",
): Promise<{ runs: boolean; web: boolean; at: Record<string, string> }> {
  const { plan } = base;
  const projects = [plan.app.name, portainerStackName(plan)];
  const services = ["app", ...processServices(plan)];
  const docker = await moveSide(base, which).docker(base);
  try {
    const found = (await docker.client.listContainers([COMPOSE_SERVICE_LABEL])).filter(
      ({ labels }) =>
        projects.includes(labels[COMPOSE_PROJECT_LABEL] ?? "") &&
        services.includes(labels[COMPOSE_SERVICE_LABEL] ?? ""),
    );
    const at: Record<string, string> = {};
    for (const { id } of found) {
      const started = await docker.client.startedAt(id);
      // Docker's word for one that was made and never started.
      if (!started.startsWith("0001-")) at[id] = started;
    }
    const running = found.filter(({ state }) => state === "running" || state === "restarting");
    const web = running.some(({ labels }) => labels[COMPOSE_SERVICE_LABEL] === "app");
    return { runs: running.length > 0, web, at };
  } finally {
    await docker.close();
  }
}

/** Whether an app whose containers started at `after` ran since the stop that noted `known`. */
export const ranSince = (
  after: Readonly<Record<string, string>>,
  known: Readonly<Record<string, string>> | undefined,
): boolean | undefined =>
  known === undefined ? undefined : Object.entries(after).some(([id, at]) => known[id] !== at);

/**
 * Stops the app on the server of this move, and says whether it ran since the last stop, by its
 * containers' own starts.
 */
export async function stopOnServer(
  side: Pick<CloudSide, "base" | "fresh">,
  which: "old" | "new",
): Promise<boolean | undefined> {
  const { base } = side;
  // Where only Docker doesn't answer, the stop still counts, and nobody can tell.
  const look = () => startsOn(base, which).catch(() => undefined);
  const before = await look();
  await moveSide(base, which).stopApp(base);
  const after = await look();
  const { serverStarts: known } = await readMoveRecord(side);
  if (after !== undefined) await noteMove(side, { serverStarts: after.at });
  if (before?.runs === true) return true;
  return after === undefined ? undefined : ranSince(after.at, known);
}

/** Marks the old app as stopped by the move: what starts it again looks at that. */
export async function markStopped(base: MoveBase): Promise<void> {
  if (moveOf(base).oldAppStoppedAt !== undefined) return;
  const oldAppStoppedAt = base.deps.clock.now().toISOString();
  await saveMove(base, { ...moveOf(base), oldAppStoppedAt });
}

/** Stops an app: said and audited once in a run, and whenever it had been started again. */
export async function stopping(
  side: Pick<CloudSide, "base" | "fresh">,
  which: TurnSide,
  what: string,
  where: string,
  stop: () => Promise<boolean | undefined>,
): Promise<boolean | undefined> {
  const { base } = side;
  const { deps } = base;
  const run = thisRun(side);
  let ran: boolean | undefined;
  if (!run.stopped.has(which)) {
    deps.reporter.step(`Stopping ${which === "from" ? base.plan.app.name : "the app"} on ${where}`);
    await audited(base, what, where, async () => {
      ran = await stop();
    });
    run.stopped.add(which);
    return ran;
  }
  ran = await stop();
  if (ran !== true) return ran;
  deps.reporter.warn(
    `The app on ${where} was started again since OpsCrew stopped it. It is stopped now.`,
  );
  await auditMove(base, {
    kind: "remote-exec",
    action: what,
    target: where,
    decision: "approved",
    detail: "it was started again after the last stop, so it is stopped again",
  });
  return true;
}

/** Both sides of the move as `managed-turn.ts` starts, stops and empties them. */
export function cloudSides(side: CloudSide): TurnSides & { closed(): boolean } {
  const { base, cloud } = side;
  const { deps } = base;
  const words = sideWords(moveOf(base).from.target, "old");
  const read = async () => {
    const { turn } = await readMoveRecord(side);
    // From the first deploy on it is noted: without it this computer doesn't know what runs.
    if (turn === undefined && !stepBefore(moveOf(base).step, "deployed")) throw notHere(side);
    return turn ?? FIRST_TURN;
  };
  const run = thisRun(side);
  let closed = false;
  return {
    data: movedDatabase(base.plan) !== undefined,
    beside: enabledBeside(side.plan).length > 0,
    /** Whether the old app was closed for maintenance when it was started. */
    closed: () => closed,
    read,
    note: async (change) => {
      if (change.from === "stopped") await markStopped(base);
      await noteMove(side, { turn: { ...(await read()), ...change } });
    },
    cant: () => whyOldCantStart(base),
    stop: async (which) => {
      if (which === "from") {
        // First: a run that is cut here has it started again.
        await markStopped(base);
        return stopping(side, "from", "stop app", words, () => stopOnServer(side, "old"));
      }
      // Nothing of it is there any more, or not yet.
      if (Object.keys(await cloudOutputs(side)).length === 0) return false;
      return stopping(side, "to", "stop the app there", cloud, async () => {
        // A cloud shows what runs now, and not what was started and stopped again before this run.
        let ran: boolean | undefined = run.stopped.has("to") ? false : undefined;
        await stopThere(side, false, () => {
          ran = true;
        });
        return ran;
      });
    },
    halted: () => isHalted(side),
    start: async (which) => {
      run.stopped.delete(which);
      if (which === "from") {
        run.off = false;
        // One that somebody else stopped starts too: what starts it looks at the move's own mark.
        const now = await startsOn(base, "old").catch(() => undefined);
        if (now?.web === false) await markStopped(base);
        closed = await restartOldApp(base, "", false);
        return;
      }
      const { abort: _mark, ...rest } = moveOf(base);
      const switched = (await read()).visitors === "to";
      await saveMove(base, { ...rest, step: switched ? "switched" : "migrated" });
      await startWeb(side);
    },
    runs: async () =>
      moveOf(base).oldAppStoppedAt === undefined &&
      (await startsOn(base, "old").catch(() => undefined))?.web === true,
    waits: () => besideHalted(side),
    startBeside: () => startThere(side, "beside"),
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
    confirm: (why) =>
      confirmOnce(side, sideTexts(side), { read, halted: () => isHalted(side) }, why),
    unstopped: (error) => sayUnstopped(sideTexts(side), error),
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
  /** The same of a new side whose server is gone, and how to give up one that isn't. */
  readonly silent?: {
    readonly off: string;
    readonly giveUp: string;
    /** At the end of a move, where nothing starts any more: what a "no" leaves. */
    readonly ends?: string;
  };
  /** The minutes that the app at the old side has to answer. */
  readonly minutes: number;
  /** Whether the app has a database, as in {@link TurnSides.data}. */
  readonly data: boolean;
  /** The workers and scheduled jobs that run at the new side, by name. */
  readonly beside: readonly string[];
  readonly waits: TurnSides["waits"];
}

/** What to do where a cloud doesn't answer. */
export const reachCloud = (cloud: string): string =>
  `Check your sign-in to ${cloud} and that this computer reaches it`;

function sideTexts(side: CloudSide): SideTexts {
  const { base, cloud, plan } = side;
  const data = movedDatabase(base.plan) !== undefined;
  const from = sideWords(moveOf(base).from.target, "old");
  return {
    base,
    from,
    to: cloud,
    reach: { from: `Bring ${from} back`, to: reachCloud(cloud) },
    off: `Confirm only once that server is off for good, or the app is stopped there. If the server comes back, the app there may start by itself${data ? " and work on its old data" : ""}: stop it at once.`,
    minutes: 3,
    data,
    beside: enabledBeside(plan),
    waits: () => besideHalted(side),
  };
}

/** {@link TurnSides.unstopped} in words. */
export async function sayUnstopped({ base, from, to }: SideTexts, error: unknown): Promise<void> {
  const say = await sayer(base);
  base.deps.reporter.warn(
    `OpsCrew couldn't stop the app on ${to} (${say(error)}), so it may still run there. It shares no data with the one on ${from}, which starts anyway.`,
  );
}

/** {@link TurnSides.confirm}: that the old app is off is asked once in a run. */
export async function confirmOnce(
  side: Pick<CloudSide, "fresh">,
  texts: SideTexts,
  sides: Pick<TurnSides, "read" | "halted">,
  { gone, silent, lost }: { gone?: unknown; silent?: string; lost?: TurnSide },
): Promise<void> {
  const run = thisRun(side);
  const asked = {
    ...(gone === undefined || run.off ? {} : { gone }),
    ...(silent === undefined || run.serverOff ? {} : { silent }),
    lost,
  };
  if (asked.gone === undefined && asked.silent === undefined && lost === undefined) return;
  const { to } = await sides.read();
  const switched = !stepBefore(moveOf(texts.base).step, "switched");
  const serves = switched && to === "may-run" && !(await sides.halted());
  await confirmLoss(texts, asked, serves);
  if (gone !== undefined) run.off = true;
  if (silent !== undefined) run.serverOff = true;
}

/** Only the user can know that an app is off, or say that what one side alone has may go. */
async function confirmLoss(
  texts: SideTexts,
  { gone, silent, lost }: { gone?: unknown; silent?: string; lost: TurnSide | undefined },
  /** After the switch, with the app at the new side running: it does so whatever they say. */
  serves: boolean,
): Promise<void> {
  const { base, beside, data, from: words, to: cloud, off, reach } = texts;
  const { deps } = base;
  const app = base.plan.app.name;
  const say = await sayer(base);
  const both = data
    ? ` What it wrote since its data was copied, if it did, isn't on ${cloud}.`
    : beside.length > 0
      ? " Its workers and scheduled commands would then run on both sides."
      : "";
  const back = lost === "to" || silent !== undefined;
  const [kept, left] = back ? [words, cloud] : [cloud, words];
  const ends = silent === undefined ? undefined : texts.silent?.ends;
  const refusal = ends ?? `OpsCrew didn't go on with the app on ${kept}.`;
  const questions = [
    ...(silent === undefined
      ? []
      : [
          {
            phrase: `${app} is off on ${cloud}`,
            refused: `the app on ${cloud} is off`,
            title:
              ends === undefined
                ? `Run ${app} on ${words}, without the app on ${cloud}`
                : `End the move of ${app}, without the app on ${cloud}`,
            lines: [
              `OpsCrew couldn't ${ends === undefined ? "stop" : "reach"} the app on ${cloud}, which gives no answer: ${silent}${lost === "to" ? ` What the app wrote there since its data was last the same on both sides isn't on ${words}.` : ""}`,
            ],
            ask: texts.silent?.off ?? "",
            audit: "new app off, confirmed by the user",
            detail: "the app at the new side is off as the user says; its server gave no answer",
          },
        ]),
    ...(gone === undefined
      ? []
      : [
          {
            phrase: `${app} is off on ${words}`,
            refused: `the app on ${words} is off`,
            title: `Run ${app} on ${cloud}, without the app on ${words}`,
            lines: [
              `OpsCrew can't check that the app on ${words} is stopped: ${say(gone)}. It may run there.${both}`,
            ],
            ask: off,
            audit: "old app off, confirmed by the user",
            detail: "the app at the old side is off as the user says; OpsCrew couldn't check it",
          },
        ]),
    ...(lost === undefined
      ? []
      : [
          {
            phrase: `lose the newer data on ${left}`,
            refused: `what only ${left} has may be lost`,
            title: `Run ${app} on ${kept}, without the newer data on ${left}`,
            lines: [
              `The app on ${left} may have served since its data was last the same on both sides. What it wrote since then isn't on ${kept}, and is lost when you go on.`,
            ],
            ask: `If you confirm, OpsCrew goes on with the data on ${kept}.`,
            audit: "loss of newer data, confirmed by the user",
            detail: `what only the ${lost === "to" ? "new" : "old"} side has may be lost, as the user says`,
          },
        ]),
  ];
  const again = `run \`${base.command}\` again`;
  const without = (await texts.waits()) ? `, without ${listText(beside)}` : "";
  const still = serves && !back ? ` The app still runs on ${cloud}${without}.` : "";
  const instead =
    still === "" || base.command === ABORT_COMMAND
      ? ""
      : ` \`${ABORT_COMMAND}\` goes back to ${words} instead, and what the app wrote on ${cloud} is lost with that.`;
  const reached = gone !== undefined ? reach.from : silent !== undefined ? reach.to : undefined;
  if (!deps.interactive) {
    const typed = `it asks you to confirm that by typing ${listText(questions.map(({ phrase }) => `"${phrase}"`))}.`;
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `${questions.flatMap(({ lines }) => lines).join(" ")} ${refusal}${still}`,
      {
        hint: `${
          reached === undefined
            ? `${upperFirst(again)} in a terminal: ${typed}`
            : `${reached}, then ${again}. If it is gone for good, run that in a terminal: ${typed}`
        }${instead}`,
      },
    );
  }
  for (const { phrase, refused, title, lines, ask, audit, detail } of questions) {
    const body = { action: "retarget-loss", app, phrase, title, startedAt: moveOf(base).startedAt };
    const planHash = sha256Hex(canonicalJson(body));
    const details = [...lines, ask, `Hash (SHA-256): ${planHash}`].join("\n");
    deps.reporter.info(details);
    const approval = await deps.approvals.request({
      kind: "host-apply",
      title,
      details,
      planHash,
      confirmPhrase: phrase,
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `You didn't confirm that ${refused}, so ${refusal}${still}`,
        {
          hint: `${
            reached === undefined
              ? `${upperFirst(again)}: it asks again.`
              : `${reached}, then ${again}.${silent === undefined ? "" : " If it is gone for good, it asks again."}`
          }${instead}`,
        },
      );
    }
    await auditMove(base, {
      kind: "phase",
      action: audit,
      target: planHash,
      decision: "approved",
      detail,
    });
  }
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

/**
 * What to say after a way back that ended with `brought`: why, which app runs now, and the command
 * that goes on. `halted`: the app at the new side was stopped before this run.
 */
export async function sayNotBack(
  texts: SideTexts,
  sides: Pick<TurnSides, "data" | "read">,
  brought: NotBrought,
  { halted, before = "" }: { halted: boolean; before?: string },
): Promise<OpsCrewError> {
  const { base, from, to: cloud, reach, minutes, beside } = texts;
  const { at, error, again, waits } = brought;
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
  const { data } = sides;
  const { from: atOld, to: atNew, visitors } = await sides.read();
  // It isn't, once the app at the cloud runs.
  const why = `${before}${text(error)}`.replace(/\. Your app is offline until it runs again$/, "");
  const fail = (now: string, next: string) =>
    new OpsCrewError(code === "APPROVAL_REFUSED" ? code : "COMMAND_FAILED", `${why}. ${now}`, {
      hint: next,
      cause: error,
    });
  const silent =
    error instanceof TurnRefused && ["not-stopped", "not-emptied", "beside"].includes(error.why)
      ? `${reach.to}, then run \`${base.command}\` again.${texts.silent === undefined ? "" : ` ${texts.silent.giveUp}`}`
      : undefined;
  if (at === "to") {
    const names = listText(beside);
    const off =
      waits === undefined
        ? ""
        : asOpsCrewError(waits).code === "APPROVAL_REFUSED"
          ? ` OpsCrew left ${names} stopped there, since it couldn't make sure that the app on ${from} is stopped. \`${RUN_COMMAND}\` does that, then starts them.`
          : ` OpsCrew couldn't start ${names} there (${say(waits)}): \`${RUN_COMMAND}\` tries again.`;
    const back =
      code === "APPROVAL_REFUSED"
        ? `Run \`${ABORT_COMMAND}\` again to go back, or \`${FINISH_COMMAND}\` to keep the app there.`
        : `${gone ? reach.from : `Look at ${from}`}, then run \`${ABORT_COMMAND}\` again. If it is gone for good, \`${FINISH_COMMAND}\` keeps the app on ${cloud}.`;
    const next =
      silent ??
      (visitors === "to"
        ? back
        : code === "APPROVAL_REFUSED"
          ? `Run \`${RUN_COMMAND}\` to go on to ${cloud}, or \`${ABORT_COMMAND}\` to go back: it asks again.`
          : goneHint(texts));
    if (!gone || halted) {
      const its = data ? ", with its data" : "";
      return fail(`The app runs on ${cloud} again${its}. Nothing was deleted.${off}`, next);
    }
    return fail(
      visitors === "to"
        ? `Nothing was changed; the app stays on ${cloud}.${off}`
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
  if (cause.code === "APPROVAL_REFUSED") {
    // Neither loss was let go: the old app was left as it was, and the one at the cloud is stopped.
    const kept = code === cause.code && atOld === "may-run" && atNew === "stopped";
    const now = kept
      ? ` The app on ${cloud} is stopped, and OpsCrew left the one on ${from} as it was.`
      : "";
    return fail(`${say(again)}.${now}`, (kept ? hint : undefined) ?? cause.hint ?? "");
  }
  return fail(
    `The app on ${cloud} is still stopped too: OpsCrew couldn't start it again (${say(again)}). Your app is offline.`,
    // What was declined is what brings the app back.
    (code === "APPROVAL_REFUSED" ? hint : undefined) ??
      // A server that can't even start the app may never do so again.
      (texts.silent === undefined ? undefined : silent) ??
      `Run \`${moveOf(base).abort === undefined ? RUN_COMMAND : ABORT_COMMAND}\`: it goes on from here.`,
  );
}

/** {@link sayNotBack} for a move to a cloud. */
export const notBack = (
  side: CloudSide,
  brought: NotBrought,
  how: { halted: boolean; before?: string },
): Promise<OpsCrewError> => sayNotBack(sideTexts(side), cloudSides(side), brought, how);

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

/**
 * Starts the app at the cloud again when a way back that was cut had stopped it. Its workers and jobs
 * follow once it answers there, in `requireServed`.
 */
export async function resumeCloud(side: CloudSide): Promise<void> {
  if (await isHalted(side)) await runTo(cloudSides(side), { later: true });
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
