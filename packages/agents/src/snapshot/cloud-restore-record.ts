/**
 * What this computer notes of a restore of an app's database at AWS, Azure or Google Cloud (feature
 * 104, plan.md decision 6), beside the state, and the stops of commands that would get in the way of
 * one that hasn't ended. The database itself says how far a restore came (the data task's `look`), and
 * the throwaway server's name whose it is, so another computer can go on without this file.
 */
import { join } from "node:path";
import { errorText, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { databasePassword } from "../provision/managed-values";
import { DATA_TASK_NAME, runDataTask } from "../shared/data-task";
import { type ManagedDatabaseAt, managedCloudName, managedDatabase } from "../shared/managed-cloud";
import { readRecord, writeRecord } from "../shared/records";
import { type FoundCopies, findCopies } from "./cloud-copy";

const WaySchema = z.enum(["beside", "in-place"]);
/** How the data gets in: beside the app's own, or in its place where there is no room for both. */
export type RestoreWay = z.infer<typeof WaySchema>;

const UnfinishedSchema = z.object({
  /** The snapshot that is put back, and the data task's run that does it. */
  snapshot: z.string(),
  run: z.string(),
  /** The approval it runs under. */
  hash: z.string(),
  startedAt: z.string(),
  /** The last step that began. */
  step: z.enum(["copy", "way-back", "load", "loaded", "undo"]),
  way: WaySchema,
  /** What brings back the data the app had: a snapshot's id, or a point in time. */
  wayBack: z.string().optional(),
  /** Whether the app answered at its address right before the load. */
  answered: z.boolean().optional(),
  /** The throwaway server, once it answers. */
  server: z.object({ id: z.string(), host: z.string(), port: z.string() }).optional(),
});
export type UnfinishedRestore = z.infer<typeof UnfinishedSchema>;

const FilesSchema = z.object({
  /** What was given: the snapshot's id, or a moment. */
  of: z.string(),
  /** Whether the database goes back first: with no `unfinished` restore, it has. */
  withDatabase: z.boolean(),
  /** When the first run began to write: what undoes them all is before it. */
  began: z.string().optional(),
});

const RecordSchema = z.object({
  version: z.literal(1),
  unfinished: UnfinishedSchema.optional(),
  /** The app's files that still have to go back. */
  files: FilesSchema.optional(),
  /** The size of the data in a snapshot, for one that turned out larger than the app's now. */
  size: z.object({ snapshot: z.string(), bytes: z.number() }).optional(),
  /** The last load that ran from its start to its end, by its way. */
  loads: z.partialRecord(WaySchema, z.object({ seconds: z.number(), bytes: z.number() })),
});
export type RestoreRecord = z.infer<typeof RecordSchema>;

const recordFile = ({ paths }: Pick<PhaseDeps, "paths">) =>
  join(paths.stateDir, "cloud-restore.json");

export async function readRestoreRecord(deps: Pick<PhaseDeps, "paths">): Promise<RestoreRecord> {
  const file = recordFile(deps);
  const found = await readRecord(
    file,
    RecordSchema,
    () =>
      new OpsCrewError("INVALID_INPUT", `OpsCrew can't read its record of restores, ${file}.`, {
        hint: "Delete that file, then run the command again: the database itself says how far a restore came.",
      }),
  );
  return found ?? { version: 1, loads: {} };
}

export const writeRestoreRecord = (deps: Pick<PhaseDeps, "paths">, record: RestoreRecord) =>
  writeRecord(recordFile(deps), record);

/** Six letters and digits for a snapshot: long names of databases leave a server's no more room. */
export function snapshotKey(snapshot: string): string {
  return BigInt(`0x${sha256Hex(snapshot).slice(0, 15)}`)
    .toString(36)
    .padStart(6, "0")
    .slice(-6);
}
/** The data task's run that puts `snapshot` back: the same one on every computer. */
export const restoreRun = (snapshot: string) => `restore-${snapshotKey(snapshot)}`;

/** The stop of a command that would get in the way of an unfinished restore. */
function unfinishedStop(
  plan: Pick<DeployPlan, "target">,
  what: string,
  flags: string,
  snapshot?: string,
) {
  const cloud = managedCloudName(plan.target.provider);
  const again =
    snapshot === undefined
      ? "`opscrew restore <id>` with its snapshot"
      : `\`opscrew restore ${snapshot}${flags}\``;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `A restore of the app's database on ${cloud}${snapshot === undefined ? "" : ` from the snapshot ${snapshot}`} hasn't ended, so OpsCrew doesn't ${what} now. Nothing was changed.`,
    {
      hint: `End it first: ${again} goes on with it, and \`opscrew restore --undo${flags}\` puts back what the app had where that is still there. Then run this command again.`,
    },
  );
}

/**
 * Stops `what` while a restore of the app's database hasn't ended, begun here or on another computer:
 * that one's throwaway server is then still at the cloud. With `strict`, also when the cloud doesn't
 * say whether there is one; without it, the user is told.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with the commands that end the restore.
 */
export async function requireNoUnfinishedRestore(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  plan: Pick<DeployPlan, "target">,
  what: string,
  database: () => Promise<ManagedDatabaseAt>,
  o: { strict?: boolean } = {},
): Promise<void> {
  if (managedDatabase(plan) === undefined) return;
  const cloud = managedCloudName(plan.target.provider);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const { unfinished } = await readRestoreRecord(deps);
  if (unfinished !== undefined) throw unfinishedStop(plan, what, flags, unfinished.snapshot);
  let found: FoundCopies;
  try {
    const place = await database();
    const { listDatabaseCopies } = place.connector;
    if (listDatabaseCopies === undefined) return;
    found = await findCopies({ ...place, connector: { listDatabaseCopies } }, "restore");
  } catch (error) {
    if (o.strict === true) throw error;
    deps.reporter.warn(
      `OpsCrew couldn't see whether a restore of the app's database that began on another computer has ended: ${deps.redactor.redact(errorText(error))} Go on only if none runs.`,
    );
    return;
  }
  if (found.own.length === 0) return;
  deps.reporter.warn(
    `${cloud} still has ${listText(found.own.map(({ id }) => id))}, the throwaway database server of a restore.`,
  );
  throw unfinishedStop(plan, what, flags);
}

/**
 * Asks the database itself, before its password changes: a restore that was cut has a user there with
 * the old one, which alone lets the app in again.
 * @throws OpsCrewError `PHASE_PRECONDITION` while there is something of a restore, or one is at work.
 */
export async function requireNoCutRestore(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  plan: Pick<DeployPlan, "app" | "target">,
  what: string,
  at: Pick<ManagedDatabaseAt, "connector" | "region">,
  outputs: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { connector, region } = at;
  const password = await databasePassword(deps);
  if (connector.runDataTask === undefined || outputs[DATA_TASK_NAME] === undefined) return;
  if (password === undefined) return;
  const { root, environment, app } = deps.paths;
  deps.reporter.step("Looking whether a restore of the database was cut: this can take minutes");
  const result = await runDataTask({
    connector,
    appName: plan.app.name,
    environment,
    region,
    outputs,
    password,
    run: "look",
    job: { job: "look" },
  });
  const cut = result.ok ? result.found?.at !== "none" : result.reason === "locked";
  if (cut) {
    const flags = await commandFlags(root, environment, app);
    throw unfinishedStop(plan, what, flags);
  }
  if (!result.ok && result.reason === "other-job") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A restore or a copy of the app's database is at work now, so OpsCrew doesn't ${what}. Nothing was changed.`,
      { hint: "Wait until it ends, then run this command again." },
    );
  }
  // A new password is what helps a database that refuses this one.
  if (!result.ok && result.reason !== "login") {
    deps.reporter.warn(
      `OpsCrew couldn't see whether a restore of the database was cut: ${result.message} Go on only if none was.`,
    );
  }
}
