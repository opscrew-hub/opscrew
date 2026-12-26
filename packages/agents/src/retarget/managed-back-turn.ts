/**
 * The two sides of a move from a cloud to a server as `managed-turn.ts` starts, stops and empties
 * them (feature 104, plan.md decision 10), and what is said when a way back ends elsewhere.
 */
import { join } from "node:path";
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { isUserFacingError, listText, OpsCrewError, tfstateFile } from "@opscrew/core";
import { processServices } from "@opscrew/iac-templates";
import { isCloudProvider, requireWebProcess } from "@opscrew/plan-schema";
import { projectEngine, readServerAddresses } from "../shared";
import { pollUntil } from "../shared/wait";
import { asNew } from "./both-lost";
import { lookById } from "./lost";
import { askOldSide } from "./lost-check";
import { serverDatabase } from "./managed-back-check";
import { forgetCopied, serverSide } from "./managed-back-copy";
import { atCloud, type BackSide, newWords } from "./managed-back-side";
import { startOld, stopOld, whyOldCantStart } from "./managed-back-stop";
import { askApp } from "./managed-probe";
import {
  confirmOnce,
  enabledBeside,
  markStopped,
  reachCloud,
  type SideTexts,
  sayNotBack,
  sayUnstopped,
  stopOnServer,
  stopping,
  thisRun,
} from "./managed-rest";
import { cloudPhases, noteMove, notHere, readMoveRecord } from "./managed-side";
import {
  bringBack,
  emptyCopy,
  FIRST_TURN,
  isWhole,
  type NotBrought,
  runTo,
  type TurnSides,
} from "./managed-turn";
import { moveOf, saveMove, waitsOf } from "./session";
import { moveSide } from "./sides";
import { ABORT_COMMAND } from "./texts";
import {
  asOpsCrewError,
  audited,
  copiesData,
  quietly,
  stepBefore,
  waitHealthy,
  withoutAddresses,
} from "./window";

/** The minutes that the app at the cloud has to answer after a start. */
const ANSWER_MINUTES = 5;

/** The phases of the cloud that the app leaves. */
export const phasesAt = ({ old }: Pick<BackSide, "old">) =>
  cloudPhases(old.target.provider as ManagedCloudProviderId);

/** Where the app answers at the cloud, whatever its domain says. */
export async function placeAtCloud(side: BackSide) {
  const { outputs } = await atCloud(side);
  const endpoint = phasesAt(side).endpoint(outputs);
  return endpoint === undefined ? undefined : { endpoint, staticIp: outputs.static_ip };
}

/** Whether the app answers at the cloud's own address. */
async function answersAtCloud(side: BackSide): Promise<boolean> {
  const { base, old } = side;
  const { cloudProbe = askApp } = base.services;
  const at = await placeAtCloud(side);
  if (at === undefined) return false;
  const { domain } = old.dns;
  const status = await cloudProbe({
    address: at.endpoint,
    path: requireWebProcess(old, "the move").healthPath,
    ...(domain === undefined ? {} : { domain }),
  });
  return status >= 200 && status < 300;
}

/** Whether the app answers at the cloud within {@link ANSWER_MINUTES}. */
export async function waitAtCloud(side: BackSide): Promise<boolean> {
  const answers = await pollUntil(
    async () => ((await answersAtCloud(side).catch(() => false)) ? true : undefined),
    { timeoutMs: ANSWER_MINUTES * 60_000, intervalMs: 10_000, ...waitsOf(side.base.services) },
  );
  return answers === true;
}

function sideTexts(side: BackSide): SideTexts {
  const { base, cloud } = side;
  const to = newWords(side);
  return {
    base,
    from: cloud,
    to,
    reach: { from: reachCloud(cloud), to: `Check that ${to} is on and answers` },
    off: `Confirm only once the app is stopped or deleted in ${cloud}'s console. If it starts there again${copiesData(base.plan) ? ", it works on its old data" : ""}: stop it at once.`,
    silent: {
      off: `Confirm only once that server is deleted, or switched off for good. If it comes back, the app there may start by itself${copiesData(base.plan) ? " and work on its own copy of the data" : ""}: stop it at once, or delete the server. \`${ABORT_COMMAND}\` removes what the move made for it.`,
      giveUp: `If you can't repair that server, delete it or switch it off for good. Then OpsCrew asks you to confirm that the app there is off, and goes on without it.`,
    },
    minutes: ANSWER_MINUTES,
    data: copiesData(base.plan),
    beside: enabledBeside(base.plan),
    waits: () => besideWaits(side),
  };
}

/** Starts the app at the cloud as it was; from the start on the copy on the server is stale. */
async function startAtCloud(side: BackSide): Promise<void> {
  const { base, cloud } = side;
  // First: a run that is cut here starts it again.
  if (moveOf(base).step === "migrated") {
    await saveMove(base, { ...moveOf(base), step: "deployed" });
  }
  try {
    await startOld(side);
  } catch (error) {
    const { code, hint, message } = asOpsCrewError(error);
    const why = base.deps.redactor.redact(message).replace(/\.$/, "");
    throw new OpsCrewError(
      code,
      `OpsCrew could not start the app on ${cloud} again: ${why}. Your app is offline until it runs again.`,
      { ...(hint === undefined ? {} : { hint }), cause: error },
    );
  }
  // The app on the server may have written to its bucket. After the switch no window copies again.
  if (moveOf(base).step !== "switched") await forgetCopied(side);
  const { oldAppStoppedAt: _started, ...rest } = moveOf(base);
  await saveMove(base, rest);
}

/**
 * Keeps the workers and cron on the server stopped until the switch, whatever deploys there: what they
 * do on the copied data would be lost with a way back.
 */
export async function holdBeside(side: BackSide): Promise<void> {
  const { base } = side;
  if (processServices(base.plan).length === 0) return;
  await noteMove(side, { waiting: true });
  await audited(base, "keep workers and cron stopped", newWords(side), async () => {
    await moveSide(base, "new").markBeside?.(base, true);
  });
}

/** That the new server's provider has no server with its id any more; `undefined` where it can't say so. */
async function deletedThere({ base }: BackSide): Promise<string | undefined> {
  const { deps, plan, services } = base;
  const { provider } = plan.target;
  if (!isCloudProvider(provider)) return undefined;
  const open = async () => {
    const { engine, env } = await projectEngine(deps, plan, { services });
    const dir = join(deps.paths.root, plan.infra.dir);
    const backendConfig = { path: tfstateFile(deps.paths) };
    return { engine, env, dir, prepare: () => engine.init(dir, { env, backendConfig }) };
  };
  try {
    const seen = await lookById(deps, provider, open, {});
    return seen.kind === "lost" && seen.proof === "deleted" ? seen.lines.join(" ") : undefined;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return undefined;
  }
}

/**
 * Why the new server is taken for gone: its provider has deleted it, whoever has its address now, or
 * nothing answers there at all. `undefined` as soon as something does, or when this computer's own
 * network may be the reason.
 */
async function goneServer(
  side: BackSide,
  tries: number,
): Promise<{ why: string; deleted: boolean } | undefined> {
  const { base } = side;
  const { deps, plan, servers, services } = base;
  const deleted = await deletedThere(side);
  if (deleted !== undefined) return { why: deleted, deleted: true };
  const { turn } = await readMoveRecord(side);
  if (tries > 1) {
    deps.reporter.step(`Asking whether ${newWords(side)} still answers (up to about a minute)`);
  }
  const answer = await askOldSide({
    deps,
    services,
    plan,
    target: plan.target,
    address: servers.next,
    own: (await readServerAddresses(deps.paths)).own,
    // Behind an edge only the domain shows that it serves, once visitors are led there.
    domain: turn?.visitors === "to",
    tries,
  });
  return answer.kind === "lost"
    ? { why: asNew(answer.lines.join(" ")), deleted: false }
    : undefined;
}

/**
 * Right before the new side is removed: whether its server is there. One that gives no answer is given
 * up with the user's word, unless it was before. One that is back isn't given up any more.
 */
export async function serverAtEnd(side: BackSide): Promise<"there" | "silent" | "deleted"> {
  const { base } = side;
  const { serverOff } = await readMoveRecord(side);
  const reached = await Promise.resolve(moveSide(base, "new").deployed?.(base)).then(
    (state) => state !== undefined,
    () => false,
  );
  const gone = reached ? undefined : await goneServer(side, 3);
  if (gone === undefined) {
    thisRun(side).serverOff = false;
    if (serverOff === true) await noteMove(side, { serverOff: false });
    return "there";
  }
  if (gone.deleted) return "deleted";
  if (serverOff !== true) {
    const texts = sideTexts(side);
    const ends = `OpsCrew removed nothing there; the app runs on ${side.cloud}.`;
    const silent = texts.silent === undefined ? {} : { silent: { ...texts.silent, ends } };
    await confirmOnce(side, { ...texts, ...silent }, backSides(side), { silent: gone.why });
    await noteMove(side, { serverOff: true });
  }
  return "silent";
}

/** Whether the workers and cron on the server wait until {@link releaseBeside}. */
const besideWaits = async (side: BackSide): Promise<boolean> =>
  (await readMoveRecord(side)).waiting === true;

/** Starts the workers and cron on the server: `managed-turn.ts` says when. */
async function releaseBeside(side: BackSide): Promise<void> {
  const { base } = side;
  const words = newWords(side);
  base.deps.reporter.step(`Starting ${listText(enabledBeside(base.plan))} on ${words}`);
  await audited(base, "start workers and cron", words, async () => {
    const fresh = moveSide(base, "new");
    await fresh.markBeside?.(base, false);
    await fresh.startApp(base);
  });
  await noteMove(side, { waiting: false });
}

/** Both sides of the move as `managed-turn.ts` starts, stops and empties them. */
export function backSides(side: BackSide): TurnSides {
  const { base } = side;
  const { deps } = base;
  const words = newWords(side);
  const fresh = () => moveSide(base, "new");
  const run = thisRun(side);
  const read = async () => {
    const { turn } = await readMoveRecord(side);
    // From the first deploy on it is noted: without it this computer doesn't know what runs.
    if (turn === undefined && !stepBefore(moveOf(base).step, "deployed")) throw notHere(side);
    return turn ?? FIRST_TURN;
  };
  return {
    data: copiesData(base.plan),
    beside: enabledBeside(base.plan).length > 0,
    read,
    note: async (change) => {
      if (change.from === "stopped") await markStopped(base);
      await noteMove(side, { turn: { ...(await read()), ...change } });
    },
    cant: () => whyOldCantStart(side),
    stop: async (which) => {
      if (which === "from") {
        // First: a run that is cut here has it started again.
        await markStopped(base);
        return stopping(side, "from", "stop app", side.cloud, () => stopOld(side));
      }
      await noteMove(side, { halted: true });
      try {
        if (!run.stopped.has("to")) await holdBeside(side);
        const ran = await stopping(side, "to", "stop app", words, async () => {
          const found = await stopOnServer(side, "new");
          // From here on a deploy there doesn't start it either.
          await fresh().markMove?.(base, "waiting");
          return found;
        });
        // A server that was taken for gone is back.
        run.serverOff = false;
        if ((await readMoveRecord(side)).serverOff === true) {
          await noteMove(side, { serverOff: false });
        }
        return ran;
      } catch (error) {
        if (run.serverOff && (await goneServer(side, 1)) !== undefined) return false;
        throw error;
      }
    },
    silent: async () => (await goneServer(side, 3))?.why,
    halted: () => isHalted(side),
    start: async (which) => {
      run.stopped.delete(which);
      if (which === "from") {
        run.off = false;
        return startAtCloud(side);
      }
      const { abort: _mark, ...rest } = moveOf(base);
      const step = (await read()).visitors === "to" ? "switched" : "migrated";
      await saveMove(base, { ...rest, step });
      deps.reporter.step(`Starting the app on ${words}`);
      await audited(base, "start app", words, () => fresh().startApp(base, { webOnly: true }));
      await waitHealthy(base, fresh());
      await fresh().markMove?.(base, undefined);
      await noteMove(side, { halted: false });
    },
    runs: async () =>
      moveOf(base).oldAppStoppedAt === undefined && (await answersAtCloud(side).catch(() => false)),
    waits: () => besideWaits(side),
    startBeside: () => releaseBeside(side),
    answers: async () => {
      deps.reporter.step(`Checking the app on ${side.cloud} (up to ${ANSWER_MINUTES} minutes)`);
      return waitAtCloud(side);
    },
    // Nothing on the server says how a load ended whose answer was lost.
    loaded: async () => false,
    empty: async () => {
      if (serverDatabase(base.plan) === undefined) return;
      const { empty, name } = await serverSide(side);
      deps.reporter.step(`Taking the copied data out of ${name} on ${words}`);
      const docker = await fresh().docker(base);
      try {
        await audited(base, "clear the copy", words, () => empty(docker));
      } finally {
        await docker.close();
      }
    },
    confirm: async (why) => {
      await confirmOnce(side, sideTexts(side), { read, halted: () => isHalted(side) }, why);
      if (why.silent !== undefined) await noteMove(side, { serverOff: true });
    },
    unstopped: (error) => sayUnstopped(sideTexts(side), error),
  };
}

/** What to say after a way back that ended elsewhere. */
export const notBack = (
  side: BackSide,
  brought: NotBrought,
  how: { halted: boolean; before?: string },
): Promise<OpsCrewError> => sayNotBack(sideTexts(side), backSides(side), brought, how);

/** Whether OpsCrew stopped the app on the server, and hasn't started it since. */
export const isHalted = async (side: BackSide): Promise<boolean> =>
  (await readMoveRecord(side)).halted === true;

/**
 * Starts the app on the server again when a way back that was cut had stopped it. Its workers and cron
 * follow once it answers there, in `requireServed`.
 */
export async function resumeServer(side: BackSide): Promise<void> {
  if (await isHalted(side)) await runTo(backSides(side), { later: true });
}

/** Whether the app at the cloud was stopped, or may have died since with a whole copy left. */
export const leftStopped = async (side: BackSide): Promise<boolean> =>
  moveOf(side.base).oldAppStoppedAt !== undefined || isWhole(await backSides(side).read());

/** Takes the copied data out of the database on the server, whose app is stopped. */
export async function clearLeft(side: BackSide): Promise<void> {
  const { base } = side;
  await quietly(
    base,
    await withoutAddresses(base),
    `take the copied data out of the database on ${newWords(side)}`,
    () => emptyCopy(backSides(side)),
  );
}

/**
 * Starts the app at the cloud again before the switch, or throws which one runs instead: then with
 * `before`, what went wrong until now.
 */
export async function bringCloudBack(side: BackSide, before = ""): Promise<void> {
  const halted = await isHalted(side);
  const brought = await bringBack(backSides(side));
  if (brought.at !== "from") throw await notBack(side, brought, { halted, before });
  await clearLeft(side);
}
