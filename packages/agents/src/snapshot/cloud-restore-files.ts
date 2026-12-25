/**
 * `opscrew restore <id>` at AWS, Azure or Google Cloud with the app's files (feature 104, US1.3,
 * FR-10407): `--files` puts them back to the snapshot's time after the database, `--only files` alone,
 * to a snapshot's time or any moment. Database and files have an approval each, both given before the
 * first change. The database goes first: when it fails the files stay as they are, and when the files
 * fail, `--only files` goes on with them while the database's restore has ended.
 */
import type { ManagedCloudFilesResult } from "@opscrew/contracts";
import { errorText, OpsCrewError } from "@opscrew/core";
import { formatUtc } from "@opscrew/secops";
import { place } from "./cloud";
import {
  approveCloudFiles,
  type CloudFilesPlan,
  planCloudFiles,
  runCloudFiles,
} from "./cloud-files";
import { chosen, databaseOf, refuseOptions, restoreAtCloud, TIME } from "./cloud-restore";
import { type RestoreRecord, readRestoreRecord, writeRestoreRecord } from "./cloud-restore-record";
import type { RestoredSnapshot, RestoreSnapshotOptions } from "./restore-checks";
import type { SnapshotRun } from "./run";

const filesAlone = ({ flags }: SnapshotRun, id: string) =>
  `opscrew restore ${id} --only files${flags}`;

/** The moment the files go back to for `id`: the snapshot's, or the one it says. */
async function momentOf(run: SnapshotRun, id: string): Promise<string> {
  if (TIME.test(id)) return id;
  const at = await databaseOf(run, `restore ${id}`);
  return (await chosen(run, at, id)).backup.createdAt;
}

/** Notes, or with undefined forgets, that files have to go back. */
async function keepFiles(run: SnapshotRun, files: RestoreRecord["files"]): Promise<void> {
  const { deps } = run;
  const { files: _before, ...rest } = await readRestoreRecord(deps);
  await writeRestoreRecord(deps, files === undefined ? rest : { ...rest, files });
}

/** Puts the approved files back; `database` says how the app's database is, for a failure. */
async function putBack(
  run: SnapshotRun,
  id: string,
  plan: CloudFilesPlan,
  database: string,
): Promise<ManagedCloudFilesResult> {
  const { deps } = run;
  const before = (await readRestoreRecord(deps)).files;
  // A run that was cut said no moment, so what undoes all of them is before the first one.
  const earlier = before?.of === id ? before.began : undefined;
  const failure = (why: string) =>
    new OpsCrewError("COMMAND_FAILED", `${database}${why}`, {
      hint: `Run \`${filesAlone(run, id)}\`: it does only what is left.${earlier === undefined ? "" : ` An earlier run of it began at ${earlier}: \`${filesAlone(run, earlier)}\` puts back what the files had before that one.`}`,
    });
  await keepFiles(run, {
    of: id,
    withDatabase: database !== "",
    began: earlier ?? deps.clock.now().toISOString(),
  });
  let result: ManagedCloudFilesResult;
  try {
    result = await runCloudFiles(run, plan);
  } catch (error) {
    const said = deps.redactor.redact(errorText(error));
    throw failure(`The app's files may not all be back: ${said}`);
  }
  if (result.failed > 0 || result.stopped !== undefined) {
    throw failure("Not all of the app's files are back to that time.");
  }
  await keepFiles(run, undefined);
  if (earlier !== undefined) {
    deps.reporter.info(
      `An earlier run of it, which was cut, began at ${earlier}: \`${filesAlone(run, earlier)}\` puts back what the files had before that one.`,
    );
  }
  return result;
}

/** `opscrew restore <id> --only files`. */
async function restoreFiles(
  run: SnapshotRun,
  id: string,
  database = "",
): Promise<RestoredSnapshot> {
  const plan = await planCloudFiles(run, { moment: await momentOf(run, id) });
  const restored = { id, where: place(run.plan), services: [{ name: "files" }] };
  if (plan.total === 0) {
    run.deps.reporter.info(plan.lines.join("\n"));
    if ((await readRestoreRecord(run.deps)).files?.of === id) await keepFiles(run, undefined);
    return { ...restored, saved: {} };
  }
  await approveCloudFiles(run, plan, filesAlone(run, id));
  const { undo } = await putBack(run, id, plan, database);
  return { ...restored, saved: undo === undefined ? {} : { files: undo } };
}

/** `opscrew restore <id> --files`: the database, then the files. */
async function restoreBoth(
  run: SnapshotRun,
  id: string,
  options: RestoreSnapshotOptions,
): Promise<RestoredSnapshot> {
  const { deps, plan } = run;
  const own: SnapshotRun = { ...run, withFiles: id };
  const files = await planCloudFiles(own, { moment: await momentOf(own, id) });
  if (files.total === 0) deps.reporter.info(files.lines.join("\n"));
  let signal: AbortSignal | undefined;
  const { stop } = options;
  const { restored: database, ended } = await restoreAtCloud(
    own,
    id,
    {
      ...options,
      ...(stop === undefined
        ? {}
        : {
            stop: () => {
              const stopping = stop();
              signal = stopping.signal;
              return stopping;
            },
          }),
    },
    async (approved) => {
      if (files.total === 0) return;
      const again = `opscrew restore ${id} --files${run.flags}${approved === undefined ? "" : ` --confirm ${plan.app.name} --approve ${approved}`}`;
      await approveCloudFiles(own, files, again);
    },
  );
  if (files.total === 0) {
    await keepFiles(run, undefined);
    return database;
  }
  const done = ended
    ? `The database's restore of ${id} has ended. `
    : `The database's restore of ${id} has ended, but its throwaway server is still there and costs money: \`opscrew restore --undo${run.flags}\` deletes it and leaves the data as it is. `;
  if (signal?.aborted === true) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${done}The app's files weren't put back, because it was stopped from here.`,
      { hint: `Run \`${filesAlone(run, id)}\` to put them back to ${formatUtc(files.moment)}.` },
    );
  }
  const { undo } = await putBack(own, id, files, done);
  return {
    ...database,
    services: [...database.services, { name: "files" }],
    saved: { ...database.saved, ...(undo === undefined ? {} : { files: undo }) },
  };
}

/**
 * `opscrew restore <id>` of an app at a cloud: its database, its files, or both.
 * @throws OpsCrewError as `restoreAtCloud` and `planCloudFiles` do, and `COMMAND_FAILED` when files
 * aren't back, with how the database is and the command that goes on.
 */
export async function restoreFromCloud(
  run: SnapshotRun,
  id: string,
  options: RestoreSnapshotOptions,
): Promise<RestoredSnapshot> {
  if (options.only === "files") {
    refuseOptions(run, id, options, "files");
    return restoreFiles(run, id);
  }
  const { files, unfinished } = await readRestoreRecord(run.deps);
  const pending = files?.of === id && files.withDatabase;
  if (options.files === true && pending && unfinished === undefined) {
    run.deps.reporter.info(
      `The database of this restore has ended already, so only the files go on. \`opscrew restore ${id}${run.flags}\` puts the database back once more.`,
    );
    return restoreFiles(run, id, `The database's restore of ${id} has ended. `);
  }
  // The command that a cut run names goes on with all of it.
  if (options.files === true || (pending && unfinished?.snapshot === id)) {
    return restoreBoth(run, id, options);
  }
  return (await restoreAtCloud(run, id, options)).restored;
}
