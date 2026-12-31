/**
 * The app's database at a managed cloud during a move there (feature 104, plan.md decision 10): what
 * the old server's dump becomes, and the way back to an empty database. The cloud's data task does
 * the work beside the database, and its `look` says what is there, so a run that was cut goes on.
 *
 * A dump goes in twice: once as a trial while the old app serves, which proves that this database
 * takes this data and how long that is, and once in the maintenance window. The trial goes away
 * again before the app is first deployed there, so no worker ever acts on copied rows while the old
 * app does.
 */
import type { ManagedCloudConnector, ManagedCloudDumpPlace } from "@opscrew/contracts";
import { errorText, OpsCrewError, realSleep } from "@opscrew/core";
import { EMPTY_MYSQL_DUMP } from "@opscrew/iac-templates";
import type { PhaseDeps } from "../context";
import {
  type DataTaskFound,
  type DataTaskJob,
  type DataTaskResult,
  requireDataTask,
  requireFreeDataTask,
  runDataTask,
} from "../shared/data-task";
import { chooseWay } from "../snapshot/cloud-restore-plan";
import { type SentDump, sendDump } from "./managed-send";
import type { SideDocker } from "./sides/types";

/** The names of a move's runs of the data task, by which `look` tells whose data is there. */
export const MOVE_RUNS = {
  trial: "move-trial",
  window: "move-window",
  empty: "move-empty",
} as const;

const POLL_MS = 15_000;
/** Two hours, as long as the data task itself may run. */
const POLLS = 480;
const GB = 1024 ** 3;

/** The app's database at the cloud, as this move reaches it. */
export interface CloudDatabase {
  readonly deps: Pick<PhaseDeps, "reporter" | "redactor">;
  readonly connector: ManagedCloudConnector &
    Required<Pick<ManagedCloudConnector, "runDataTask" | "startDumpUpload" | "deleteDump">>;
  readonly kind: "postgres" | "mysql";
  readonly appName: string;
  readonly environment: string;
  readonly region: string;
  /** The infrastructure's outputs. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** The app's password there, or the administrator's where the database has one of its own. */
  readonly password: string;
  /** The password of `app_owner` there, which loads the data then. */
  readonly ownerPassword?: string | undefined;
  readonly diskGb: number;
  /** The cloud's name, for messages. */
  readonly cloud: string;
  /** The old side's dump volume, with which a one-off container that was left there goes. */
  readonly dumpVolume?: string;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** A dump on the old server, and the size of the database it is of. */
export interface OldDump {
  readonly dump: Extract<SentDump, { volume: string }>;
  readonly sha256: string;
  readonly sourceBytes: number;
}

function task(db: CloudDatabase, run: string, job: DataTaskJob): Promise<DataTaskResult> {
  const { connector, appName, environment, region, outputs, password, ownerPassword } = db;
  return runDataTask({
    ...{ connector, appName, environment, region, outputs, password, run, job },
    ownerPassword,
  });
}

/** Runs `job` and throws what it says when it didn't do it. */
export async function must(db: CloudDatabase, run: string, job: DataTaskJob, what: string) {
  const result = await task(db, run, job);
  if (result.ok) return result;
  throw new OpsCrewError("COMMAND_FAILED", `${what}: ${result.message}`, { hint: result.hint });
}

/** Waits for a run of the data task that an earlier run of this command started. */
async function waitUntilFree(db: CloudDatabase, file?: string): Promise<void> {
  const { connector, appName, environment, region, outputs } = db;
  const input = { connector, appName, environment, region, outputs };
  for (let poll = 0; ; poll++) {
    try {
      return await requireFreeDataTask({ ...input, ...(file === undefined ? {} : { file }) });
    } catch (error) {
      if (poll >= POLLS || !errorText(error).includes("still runs")) throw error;
      if (poll === 0) {
        db.deps.reporter.step(
          `OpsCrew's data task on ${db.cloud} still runs, from an earlier run of this command: OpsCrew waits until it ends, two hours at most`,
        );
      }
      await (db.sleep ?? realSleep)(POLL_MS);
    }
  }
}

/**
 * What the database there holds of a run of OpsCrew's. It stops where the infrastructure has no place
 * for `file`, which a dump will leave there.
 */
export async function lookAtCloud(db: CloudDatabase, file?: string): Promise<DataTaskFound> {
  await waitUntilFree(db, file);
  const what = `OpsCrew couldn't look at the app's database on ${db.cloud}`;
  const { found } = await must(db, "look", { job: "look" }, what);
  if (found !== undefined) return found;
  throw new OpsCrewError("COMMAND_FAILED", `${what}: the data task said nothing of it.`, {
    hint: "Run this command again.",
  });
}

const moves = (run: string | undefined): run is string =>
  run !== undefined && (Object.values(MOVE_RUNS) as string[]).includes(run);

/** Where the data task finds `file`. */
export const placeOf = (db: CloudDatabase, file: string): ManagedCloudDumpPlace => ({
  region: db.region,
  task: requireDataTask(db.connector, db.outputs).task,
  file,
});

export const fileOf = (db: CloudDatabase, run: string) =>
  `${run}.${db.kind === "postgres" ? "dump" : "sql"}`;

/** Azure has no bucket that forgets by itself: the dump is in the app's own container registry. */
const inRegistry = ({ outputs }: Pick<CloudDatabase, "outputs">) =>
  typeof outputs.data_task === "object" &&
  outputs.data_task !== null &&
  "registry" in outputs.data_task;

/** Deletes `file` at the cloud. What is left is named, and never stops the move. */
export async function dropDump(db: CloudDatabase, file: string): Promise<void> {
  await db.connector.deleteDump(placeOf(db, file)).catch((error: unknown) => {
    const why = db.deps.redactor.redact(errorText(error)).replace(/\.?$/, ".");
    db.deps.reporter.warn(
      `OpsCrew couldn't delete the database's copy ${file} that its data task on ${db.cloud} loads from: ${why}${inRegistry(db) ? "" : " Its bucket deletes the copy after a week."}`,
    );
  });
}

/**
 * Takes the move's copy out of the database there, whatever a run that was cut left: PostgreSQL has
 * what was there before beside it, and MySQL gets an empty dump. Where nothing of the move's is
 * there it changes nothing, but for MySQL with `filled`, whose finished copy leaves no mark.
 */
export async function clearCloud(
  db: CloudDatabase,
  old: Pick<SideDocker, "client">,
  filled: boolean,
): Promise<void> {
  const found = await lookAtCloud(db);
  const what = `OpsCrew couldn't take the copied data out of the app's database on ${db.cloud}`;
  if (found.run !== undefined && !moves(found.run)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${what}: something else than this move left a restore there unfinished.`,
      { hint: "Finish or undo that restore first, then run this command again." },
    );
  }
  if (found.at === "none" && !(db.kind === "mysql" && filled)) return;
  if (db.kind === "postgres") {
    const { run } = found;
    if (run !== undefined) await must(db, run, { job: "undo" }, what);
    return;
  }
  // A finished run lets another one begin. One that was cut goes on with the empty dump instead.
  const whole = found.at === "ready" || found.at === "loaded";
  if (whole && found.run !== undefined) await must(db, found.run, { job: "finish" }, what);
  const run = !whole && found.run !== undefined ? found.run : MOVE_RUNS.empty;
  const data = Buffer.from(EMPTY_MYSQL_DUMP);
  const file = fileOf(db, MOVE_RUNS.empty);
  await sendDump(old, db.connector, placeOf(db, file), { data, goesWith: db.dumpVolume }, db.cloud);
  try {
    await must(
      db,
      run,
      {
        job: "load",
        file,
        sourceBytes: data.length,
        diskBytes: db.diskGb * GB,
        owners: "drop",
        way: "in-place",
      },
      what,
    );
  } finally {
    await dropDump(db, file);
  }
  await must(db, run, { job: "finish" }, what);
}

/**
 * Stops unless the database's disk there has room for `sourceBytes`: for PostgreSQL beside what is
 * there, the way that {@link clearCloud} goes back by. `unchanged` says how the app is.
 */
export function requireCloudRoom(
  db: Pick<CloudDatabase, "kind" | "diskGb" | "cloud">,
  found: Pick<DataTaskFound, "bytes" | "others">,
  sourceBytes: number,
  unchanged: string,
): void {
  const chosen = chooseWay(db.kind, db.diskGb * GB, found, sourceBytes);
  const needs = chosen.way === undefined ? chosen.needs : chosen.lacks;
  if (needs === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app's database has ${(sourceBytes / GB).toFixed(1)} GB, and the new one on ${db.cloud} has a disk of ${db.diskGb} GB, where the copy needs ${(needs / GB).toFixed(1)} GB. ${unchanged}`,
    {
      hint: `Enlarge that database's disk in ${db.cloud}'s console, then run this command again.`,
    },
  );
}

/** Sends the old server's dump to the cloud, where {@link loadCloud} finds it. */
export function uploadToCloud(
  db: CloudDatabase,
  old: Pick<SideDocker, "client">,
  run: string,
  { dump }: OldDump,
): Promise<void> {
  return sendDump(old, db.connector, placeOf(db, fileOf(db, run)), dump, db.cloud);
}

/** Puts the dump of `run` in the place of the app's database there, and deletes the file. */
export async function loadCloud(db: CloudDatabase, run: string, old: OldDump): Promise<void> {
  const file = fileOf(db, run);
  try {
    await must(
      db,
      run,
      {
        job: "load",
        file,
        sha256: old.sha256,
        sourceBytes: old.sourceBytes,
        diskBytes: db.diskGb * GB,
        owners: "drop",
        ...(db.kind === "mysql" ? { way: "in-place" as const } : {}),
      },
      `The app's database on ${db.cloud} didn't take the copy`,
    );
  } finally {
    // Also after a failure: the next run makes a new dump.
    await dropDump(db, file);
  }
}

/** Once the move is finished: deletes what a load kept beside the app's database there. */
export async function finishCloud(db: CloudDatabase): Promise<void> {
  // A copy that couldn't be deleted after its load.
  if (inRegistry(db)) await dropDump(db, fileOf(db, MOVE_RUNS.window));
  const { run, at } = await lookAtCloud(db);
  if (!moves(run) || at === "none") return;
  await must(
    db,
    run,
    { job: "finish" },
    `OpsCrew couldn't delete what the move kept beside the app's database on ${db.cloud}`,
  );
}
