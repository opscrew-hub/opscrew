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
import { DATA_TASK_NAME, type DataTaskFound, runDataTask } from "../shared/data-task";
import { type ManagedDatabaseAt, managedCloudName, managedDatabase } from "../shared/managed-cloud";
import { readRecord, writeRecord } from "../shared/records";
import { findCopies } from "./cloud-copy";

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
  /** The last step that began; `loaded` and `ended` are done. */
  step: z.enum(["copy", "way-back", "load", "loaded", "ended", "undo"]),
  way: WaySchema,
  /** What brings back the data the app had: a snapshot's id, or a point in time. */
  wayBack: z.string().optional(),
  /** When that was. */
  wayBackAt: z.string().optional(),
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
  /** The snapshots that restores from here took first: Google Cloud's own ids don't say it. */
  wayBacks: z.array(z.string()).optional(),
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

/** How long a restore can be at work before the cloud lists its server: the wait for a request. */
const STARTING_MS = 2 * 3_600_000;

/**
 * What ends a restore, by what its database says (`found`; undefined for a user that is locked out).
 * `snapshot` is the one it puts back, where that is known.
 */
export function waysOut(
  found: DataTaskFound | undefined,
  snapshot: string | undefined,
  flags: string,
): string {
  const again =
    snapshot === undefined
      ? "`opscrew restore <id>` with its snapshot"
      : `\`opscrew restore ${snapshot}${flags}\``;
  const undo = `\`opscrew restore --undo${flags}\``;
  if (found?.at === "loaded") {
    const keeps = `${again} only ends it, and the app keeps the snapshot's data with what it wrote since`;
    return found.back
      ? `${keeps}; ${undo} puts back what the app had before, and what it wrote since is lost`
      : keeps;
  }
  const goesOn = `${again} goes on with it, and the app gets the snapshot's data`;
  if (found === undefined) {
    return `${goesOn}; ${undo} puts back what the app had where that is still there`;
  }
  return found.back
    ? `${undo} takes away what it left, and the app keeps the data it has; ${goesOn}`
    : goesOn;
}

/** Where the app's database is, and what the infrastructure put out, once either is needed. */
export interface RestoredDatabase {
  readonly database: () => Promise<ManagedDatabaseAt>;
  readonly outputs: () => Promise<Readonly<Record<string, unknown>>>;
}

/** What the database says of a restore, or why that can't be told, with the data task's word for it. */
type Looked =
  | { readonly found: DataTaskFound; readonly reason?: undefined }
  | { readonly found?: undefined; readonly reason: string; readonly why: string };

async function looked(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  plan: Pick<DeployPlan, "app">,
  { connector, region }: ManagedDatabaseAt,
  outputs: RestoredDatabase["outputs"],
): Promise<Looked> {
  try {
    const has = await outputs();
    if (connector.runDataTask === undefined || has[DATA_TASK_NAME] === undefined) {
      return {
        reason: "no-task",
        why: "The app's infrastructure has no data task to ask it with.",
      };
    }
    const password = await databasePassword(deps);
    if (password === undefined) {
      return {
        reason: "no-password",
        why: "This computer doesn't have the database's password: `opscrew secrets restore` brings it.",
      };
    }
    deps.redactor.addLiteral(password, "database-password");
    deps.reporter.step(
      "Asking the app's database whether a restore of it hasn't ended: this can take minutes",
    );
    const result = await runDataTask({
      ...{ connector, region, outputs: has, password, appName: plan.app.name },
      environment: deps.paths.environment,
      run: "look",
      job: { job: "look" },
    });
    if (!result.ok) {
      return { reason: result.reason, why: `${result.message} ${result.hint}`.trim() };
    }
    if (result.found !== undefined) return { found: result.found };
    return { reason: "error", why: "The data task didn't say." };
  } catch (error) {
    return { reason: "error", why: deps.redactor.redact(errorText(error)) };
  }
}

/**
 * Stops `what` while a restore of the app's database hasn't ended, begun here or on another computer.
 * This computer's record of one, or its throwaway server at the cloud, is only the reason to ask the
 * database itself, whose answer counts: a record of a restore that ended elsewhere is dropped. With
 * `strict` the database is always asked: before its password changes, since a restore that was cut has a
 * user there with the old one, which alone lets the app in again.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with what ends the restore in the state it is in.
 */
export async function requireNoUnfinishedRestore(
  deps: Pick<PhaseDeps, "clock" | "paths" | "redactor" | "reporter">,
  plan: Pick<DeployPlan, "app" | "target">,
  what: string,
  its: RestoredDatabase,
  o: { strict?: boolean } = {},
): Promise<void> {
  if (managedDatabase(plan) === undefined) return;
  const cloud = managedCloudName(plan.target.provider);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const record = await readRestoreRecord(deps);
  const { unfinished } = record;
  const refused = (why: string, hint: string) =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `${why}, so OpsCrew doesn't ${what} now. Nothing was changed.`,
      { hint: `${hint} Then run this command again.` },
    );
  const unsure = (why: string) =>
    refused(
      `A restore of the app's database on ${cloud} ${unfinished === undefined ? "left its throwaway server" : `from the snapshot ${unfinished.snapshot} was begun here`}, and OpsCrew couldn't ask the database whether it has ended (${why.replace(/[.\s]+$/, "")})`,
      `The restore can only be ended or ruled out once OpsCrew reaches the database.${unfinished === undefined ? "" : ` If that database is gone for good, delete ${recordFile(deps)}.`}`,
    );

  let at: ManagedDatabaseAt;
  let servers: string[] = [];
  try {
    at = await its.database();
    const { listDatabaseCopies } = at.connector;
    if (listDatabaseCopies !== undefined) {
      const copies = await findCopies({ ...at, connector: { listDatabaseCopies } }, "restore");
      servers = copies.own.map(({ id }) => id);
    }
  } catch (error) {
    if (unfinished !== undefined) throw unsure(deps.redactor.redact(errorText(error)));
    if (o.strict === true) throw error;
    deps.reporter.warn(
      `OpsCrew couldn't see whether a restore of the app's database that began on another computer has ended: ${deps.redactor.redact(errorText(error))} Go on only if none runs.`,
    );
    return;
  }
  const signs = unfinished !== undefined || servers.length > 0;
  if (!signs && o.strict !== true) return;
  if (servers.length > 0) {
    deps.reporter.warn(
      `${cloud} still has ${listText(servers)}, the throwaway database server of a restore.`,
    );
  }

  const { found, ...failed } = await looked(deps, plan, at, its.outputs);
  if (found === undefined) {
    const { reason, why } = failed as Extract<Looked, { reason: string }>;
    if (reason === "other-job") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A restore or a copy of the app's database on ${cloud} is at work now, so OpsCrew doesn't ${what}. Nothing was changed.`,
        { hint: "Wait until it ends, then run this command again." },
      );
    }
    if (reason === "locked") {
      throw refused(
        `A restore of the app's database on ${cloud} hasn't ended`,
        `End it first: ${waysOut(undefined, unfinished?.snapshot, flags)}.`,
      );
    }
    if (signs) throw unsure(why);
    // A new password is what helps a database that refuses this one.
    if (!["login", "no-task", "no-password"].includes(reason)) {
      deps.reporter.warn(
        `OpsCrew couldn't see whether a restore of the database was cut: ${why} Go on only if none was.`,
      );
    }
    return;
  }
  if (found.at !== "none" || found.app === "out") {
    const known = found.run === unfinished?.run ? unfinished?.snapshot : undefined;
    throw refused(
      `A restore of the app's database on ${cloud}${known === undefined ? "" : ` from the snapshot ${known}`} hasn't ended${found.app === "in" ? "" : ", and THE APP CAN'T REACH ITS DATABASE"}`,
      `End it first: ${waysOut(found, known, flags)}.`,
    );
  }
  const undo = `\`opscrew restore --undo${flags}\``;
  if (servers.length > 0) {
    throw refused(
      `Nothing of a restore is in the app's database on ${cloud}, but its throwaway server is still there`,
      `If a restore runs now on another computer, wait until it has ended. Otherwise ${undo} deletes that server and leaves the database as it is.`,
    );
  }
  if (unfinished === undefined) return;
  // It may be about to ask for its server, in another terminal.
  const since = deps.clock.now().getTime() - Date.parse(unfinished.startedAt);
  if (unfinished.step === "copy" && since < STARTING_MS) {
    throw refused(
      `A restore of the snapshot ${unfinished.snapshot} was begun here at ${unfinished.startedAt}, and may still run`,
      `If it runs in another terminal, wait until it has ended. Otherwise ${undo} forgets it and leaves the database as it is.`,
    );
  }
  const { unfinished: _ended, ...rest } = record;
  await writeRestoreRecord(deps, rest);
  deps.reporter.info(
    `The restore of ${unfinished.snapshot} that was begun here has ended: nothing of it is in the database or at ${cloud} any more.`,
  );
}
