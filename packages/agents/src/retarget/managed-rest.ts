/**
 * The app at the cloud while it must not work (feature 104, plan.md decision 10). The old app and the
 * one at the cloud never work on the same data: whatever starts the old one again stops the other
 * first ({@link restCloud}), and the workers there wait until the window has copied the data.
 */
import type {
  ManagedCloudConnector,
  ManagedRunningApp,
  ManagedStoppedApp,
} from "@opscrew/contracts";
import { errorMessage, listText, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { type CloudDatabase, clearCloud } from "./managed-copy";
import {
  type CloudSide,
  cloudDatabaseOf,
  cloudOutputs,
  noteMove,
  phasesOf,
  readMoveRecord,
} from "./managed-side";
import { moveOf } from "./session";
import { moveSide, sideWords } from "./sides";
import type { SideDocker } from "./sides/types";
import { audited, stepBefore, withoutAddresses } from "./window";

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

/** Takes a copy out of the database there, when one may be in it. */
export async function clearCopy(
  side: CloudSide,
  db: CloudDatabase,
  docker: SideDocker,
): Promise<void> {
  if ((await readMoveRecord(side)).filled !== true) return;
  side.base.deps.reporter.step(`Taking the copied data out of the database on ${side.cloud}`);
  await audited(side.base, "clear the copy", side.cloud, () => clearCloud(db, docker, true));
  await noteMove(side, { filled: false });
}

/** {@link clearCopy} with connections of its own; false for an app without a database. */
async function clearThere(side: CloudSide): Promise<boolean> {
  const db = await cloudDatabaseOf(side);
  if (db === undefined) return false;
  const docker = await moveSide(side.base, "old").docker(side.base);
  try {
    await clearCopy(side, db, docker);
    return true;
  } finally {
    await docker.close();
  }
}

/**
 * Before the old app starts again: stops the app at the cloud with its workers, or takes the copied
 * data out of its database where it can't be stopped. That may only happen once the loss of what is
 * there is approved, or while no visitor was sent there.
 * @throws OpsCrewError, after `before`, when neither worked: the old app must not start then.
 */
export async function restCloud(side: CloudSide, before = ""): Promise<void> {
  const { base, cloud } = side;
  const { deps } = base;
  const { filled } = await readMoveRecord(side);
  // Until the window the app there works on an empty database of its own.
  if (filled !== true && stepBefore(moveOf(base).step, "migrated")) return;
  const clean = await withoutAddresses(base);
  const said = (error: unknown) =>
    deps.redactor.redact(clean(errorMessage(error))).replace(/\.$/, "");
  let stopping: string;
  try {
    // Nothing of it is there any more, or not yet.
    if (Object.keys(await cloudOutputs(side)).length === 0) return;
    deps.reporter.step(`Stopping the app on ${cloud}`);
    return await audited(base, "stop the app there", cloud, () => stopThere(side, false));
  } catch (error) {
    stopping = said(error);
  }
  try {
    const cleared = await clearThere(side);
    deps.reporter.warn(
      `OpsCrew couldn't stop the app on ${cloud} (${stopping})${cleared ? ", so it took the copied data out of its database there" : ", which has no data of the app's"}.`,
    );
  } catch (error) {
    const words = sideWords(moveOf(base).from.target, "old");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${before}OpsCrew could neither stop the app on ${cloud} (${stopping}) nor take the copied data out of its database there (${said(error)}). It didn't start the app on ${words}, since both would work on the same data.`,
      {
        hint: `Check your sign-in to ${cloud} and that this computer reaches it, then run \`${base.command}\` again: it goes on from here.`,
        cause: error,
      },
    );
  }
}
