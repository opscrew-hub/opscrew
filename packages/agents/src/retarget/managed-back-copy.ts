/**
 * What the app has at its cloud on the way to its new server (feature 104, plan.md decision 10): the
 * database by the dump of the cloud's data task, once as a trial while the app there serves and once
 * in the maintenance window, and the bucket's files, of which each copy takes only what changed. The
 * trial goes out of the server's database again before the app starts there.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudFileStore } from "@opscrew/contracts";
import { OpsCrewError, writeFileAtomic } from "@opscrew/core";
import { z } from "zod";
import { providerBucket, storageLogin } from "../provision";
import { requireStorageKey } from "../provision/storage";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import { storageBucket } from "../shared/s3";
import { olderPackage } from "../snapshot/cloud";
import { serverDatabase } from "./managed-back-check";
import {
  atCloud,
  type BackMove,
  type BackSide,
  type OldDatabase,
  oldDatabase,
} from "./managed-back-side";
import { dropDump, fileOf, lookAtCloud, MOVE_RUNS, must, placeOf } from "./managed-copy";
import { fetchDump } from "./managed-fetch";
import { copyFiles, currentFiles, type FilesTarget, uncopyable } from "./managed-files";
import { noteMove, readMoveRecord } from "./managed-side";
import { moveOf, waitsOf } from "./session";
import { composeProject, moveSide, sideWords } from "./sides";
import {
  checkCopiedMysqlDump,
  emptyMysqlDatabase,
  mysqlDumpVolume,
  removeMysqlDumpVolume,
  restoreMysqlDatabase,
} from "./sides/mysql";
import {
  checkCopiedDump,
  emptyPostgres,
  ensureDumpVolume,
  moveDumpVolume,
  removeDumpVolume,
  restoreCheckedDump,
} from "./sides/postgres";
import type { SideDocker } from "./sides/types";
import { audited, mysqlOn, postgresOn, quietly, withoutAddresses } from "./window";

/** The app's database at the cloud; `undefined` for an app without one. */
export async function databaseOf(side: BackSide): Promise<OldDatabase | undefined> {
  const { deps, old, base } = side;
  if (serverDatabase(base.plan) === undefined) return undefined;
  return (await oldDatabase(deps, old, await atCloud(side), base.services))?.db;
}

/** The server's database by its kind: its login, its dump's volume, and what a copy does there. */
async function serverSide(side: BackSide) {
  const { base } = side;
  const { plan, services } = base;
  const service = serverDatabase(plan);
  if (service === undefined) throw new Error("The server has no database for the app's.");
  const { name } = service;
  const fresh = moveSide(base, "new");
  const waits = waitsOf(services);
  if (service.kind === "postgres") {
    const login = { ...(await postgresOn(base, fresh, name)), foreign: true };
    return {
      name,
      volume: moveDumpVolume(plan.app.name),
      file: "app.dump",
      make: ({ client }: SideDocker) => ensureDumpVolume(client, plan.app.name),
      check: (docker: SideDocker, sha256: string) => checkCopiedDump(docker, login, sha256),
      load: (docker: SideDocker) => restoreCheckedDump(docker, login, waits),
      empty: (docker: SideDocker) => emptyPostgres(docker, login),
      remove: ({ client }: SideDocker) => removeDumpVolume(client, plan.app.name),
    };
  }
  const login = {
    ...(await mysqlOn(base, fresh, { name, kind: "mysql" })),
    kind: "mysql" as const,
  };
  const volume = mysqlDumpVolume(login);
  return {
    name,
    volume,
    file: "all.sql",
    make: async ({ client }: SideDocker) => {
      if (!(await client.volumeExists(volume))) await client.createVolume(volume);
    },
    check: (docker: SideDocker, sha256: string) => checkCopiedMysqlDump(docker, login, sha256),
    load: (docker: SideDocker) => restoreMysqlDatabase(docker, login, waits),
    empty: (docker: SideDocker) => emptyMysqlDatabase(docker, login),
    remove: ({ client }: SideDocker) => removeMysqlDumpVolume(client, login),
  };
}

/** Puts the cloud's database in the place of the server's, by one dump. */
export async function copyDatabase(
  side: BackSide,
  db: OldDatabase,
  docker: SideDocker,
  run: string,
): Promise<void> {
  const { base, cloud } = side;
  const { reporter } = base.deps;
  const words = sideWords(base.plan.target, "new");
  const there = await serverSide(side);
  const file = fileOf(db, run);
  try {
    // Waits for a run of the task that a killed run of this command left.
    await lookAtCloud(db);
    reporter.step(`Dumping the app's database on ${cloud}`);
    let made: { bytes: number; sha256: string } | undefined;
    await audited(base, `dump ${there.name}`, cloud, async () => {
      const what = `OpsCrew couldn't dump the app's database on ${cloud}`;
      made = (await must(db, run, { job: "dump", file }, what)).file;
    });
    if (made === undefined) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The data task on ${cloud} didn't say how large the database's dump is.`,
        { hint: "Run the command again: it makes a new one." },
      );
    }
    const { bytes, sha256 } = made;
    reporter.step(`Reading the dump on ${words}`);
    await audited(base, `read ${there.name}'s dump`, words, async () => {
      await there.make(docker);
      const { volume, file: name } = there;
      await fetchDump(docker, db.connector, placeOf(db, file), { volume, name, bytes }, cloud);
      await there.check(docker, sha256);
    });
    reporter.step(`Loading the dump into ${there.name} on ${words}`);
    // Before it begins: a run that is cut here leaves a copy that the next one takes out.
    await noteMove(side, { filled: true });
    await audited(base, `load ${there.name}`, words, () => there.load(docker));
  } finally {
    await dropDump(db, file);
    const clean = await withoutAddresses(base);
    await quietly(base, clean, `remove the database's dump on ${words}`, () =>
      there.remove(docker),
    );
  }
}

/** Takes a copy out of the server's database, when one may be in it. */
export async function clearServer(side: BackSide, docker: SideDocker): Promise<void> {
  if ((await readMoveRecord(side)).filled !== true) return;
  const words = sideWords(side.base.plan.target, "new");
  const there = await serverSide(side);
  side.base.deps.reporter.step(`Taking the copied data out of ${there.name} on ${words}`);
  await audited(side.base, "clear the copy", words, () => there.empty(docker));
  await noteMove(side, { filled: false });
}

/** The copy while the app at the cloud serves: the proof that the server's database takes this data. */
export async function trialCopy(side: BackSide): Promise<void> {
  if ((await readMoveRecord(side)).trial === "cleared") return;
  const db = await databaseOf(side);
  if (db === undefined) return;
  const { base } = side;
  const docker = await moveSide(base, "new").docker(base);
  try {
    await clearServer(side, docker);
    if ((await readMoveRecord(side)).trial === undefined) {
      const from = base.deps.clock.now().getTime();
      await copyDatabase(side, db, docker, MOVE_RUNS.trial);
      const seconds = Math.max(0, (base.deps.clock.now().getTime() - from) / 1000);
      await noteMove(side, { trial: "loaded", seconds });
      await clearServer(side, docker);
    }
  } finally {
    await docker.close();
  }
  await noteMove(side, { trial: "cleared" });
  base.deps.reporter.success(
    `The trial copy of the database went well, and is out of ${sideWords(base.plan.target, "new")}'s database again.`,
  );
}

const CopiedSchema = z.object({
  startedAt: z.string(),
  files: z.array(z.tuple([z.string(), z.string()])),
});

/** Which version of each file the new bucket has, on this computer. */
const copiedFile = ({ fresh }: Pick<BackSide, "fresh">) => join(fresh.paths.stateDir, "files.json");

/** The next copy takes every file again: the app on the server may have written to its bucket. */
export const forgetCopied = (side: Pick<BackSide, "fresh">): Promise<void> =>
  rm(copiedFile(side), { force: true });

/** The app's bucket at the cloud; `undefined` for an app without one, or one OpsCrew can't list. */
async function filesAt(side: BackSide): Promise<ManagedCloudFileStore | undefined> {
  const { old } = side;
  const components = "components" in old.target ? old.target.components : {};
  if (!("storage" in components) || components.storage === undefined) return undefined;
  const { connector, region, outputs } = await atCloud(side);
  return connector.fileStore?.({ region, files: outputs.files });
}

/** The bucket of the server's design with its key, as the server reaches it. */
async function targetOf(
  move: BackMove,
): Promise<{ target: FilesTarget; network?: string } | undefined> {
  const { base } = move;
  const { cloudflare, command, deps, plan, services } = base;
  const bucket = plan.storage?.objectStorage;
  if (bucket === undefined) return undefined;
  if (providerBucket(plan) === undefined) {
    const garage = plan.services.find(({ enabled, kind }) => enabled && kind === "garage");
    const values = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
    const own = values?.services?.[garage?.name ?? ""] ?? {};
    const { "key-id": accessKeyId, "secret-key": secretAccessKey } = own;
    if (garage === undefined || accessKeyId === undefined || secretAccessKey === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "This computer doesn't have the key of the app's bucket on the new server, so OpsCrew can't copy the files there.",
        { hint: `Run \`${command}\` on the computer that started the move.` },
      );
    }
    deps.redactor.addLiteral(secretAccessKey, "app-env");
    return {
      target: {
        endpoint: `http://${garage.name}:3900`,
        region: "garage",
        bucket: bucket.bucket,
        accessKeyId,
        secretAccessKey,
      },
      network: `${composeProject(moveSide(base, "new"), plan)}_internal`,
    };
  }
  const key = await requireStorageKey(deps, plan, services, {
    command,
    already: "The new bucket is there; set its key and run the command again to go on.",
  });
  const login = storageLogin(plan, key, cloudflare);
  const { accessKeyId, secretAccessKey } = login;
  return { target: { ...storageBucket(bucket, login), accessKeyId, secretAccessKey } };
}

/**
 * Makes the new bucket hold the files that the cloud's has now. `serves` ends a refusal: where the
 * app runs.
 */
export async function copyBucketFiles(
  move: BackMove,
  docker: SideDocker,
  serves: string,
): Promise<void> {
  const { base, cloud, old } = move;
  const { deps, plan } = base;
  const store = await filesAt(move);
  if (store === undefined) return;
  const to = await targetOf(move);
  deps.reporter.step(`Listing the app's files on ${cloud}`);
  const files = await currentFiles(store);
  const problem = uncopyable(files);
  if (problem !== undefined || (to === undefined && files.length > 0)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      problem === undefined
        ? `The app's bucket on ${cloud} has files now, and the server's design has no bucket for them. ${serves}`
        : `The app's bucket on ${cloud} has ${problem}. ${serves}`,
      {
        hint:
          problem === undefined
            ? "Abort the move with `opscrew retarget --abort`, answer in `opscrew interview` where the bucket goes, and start it again."
            : "Restore, move, rename or delete them there, then run the command again.",
      },
    );
  }
  if (to === undefined) return;
  const { open } = store;
  if (open === undefined) throw olderPackage(old, "copy the app's files to another bucket");
  const { startedAt } = moveOf(base);
  const kept = await readValidJson(copiedFile(move), CopiedSchema);
  const copied = new Map(kept?.startedAt === startedAt ? kept.files : []);
  deps.reporter.step("Copying the app's files to its new bucket, and checking them there");
  const database = serverDatabase(plan);
  const app = plan.app.name;
  await audited(base, "copy the files", to.target.bucket, async () => {
    const done = await copyFiles(
      {
        docker,
        store: { ...store, open },
        target: to.target,
        network: to.network,
        // Removed with the dump's volume, like what else of the move a killed run left there.
        label:
          database?.kind === "mysql"
            ? mysqlDumpVolume({ app, service: database.name })
            : moveDumpVolume(app),
        cloud,
      },
      files,
      copied,
      (now) =>
        writeFileAtomic(copiedFile(move), `${JSON.stringify({ startedAt, files: [...now] })}\n`),
    );
    deps.reporter.success(
      `The app's new bucket has its ${files.length} files (${done.copied} copied now), as many and as large as on ${cloud}.`,
    );
  });
}

/**
 * What the app's bucket at the cloud still holds: the files that no copy of this move took, which
 * `--finish` would lose, and whether anything is in it, old versions too.
 */
export async function filesLeft(side: BackSide): Promise<{ uncopied: number; any: boolean }> {
  const store = await filesAt(side);
  if (store === undefined) return { uncopied: 0, any: false };
  const kept = await readValidJson(copiedFile(side), CopiedSchema);
  const copied = new Map(kept?.startedAt === moveOf(side.base).startedAt ? kept.files : []);
  const left = { uncopied: 0, any: false };
  for await (const { current, deletion, id, name } of store.versions()) {
    left.any = true;
    if (current && deletion !== true && copied.get(name) !== id) left.uncopied += 1;
  }
  return left;
}

/** The files that the move copied and that the app's bucket at the cloud no longer has. */
export async function filesGone(side: BackSide): Promise<number> {
  const kept = await readValidJson(copiedFile(side), CopiedSchema);
  if (kept?.startedAt !== moveOf(side.base).startedAt || kept.files.length === 0) return 0;
  const store = await filesAt(side);
  if (store === undefined) return 0;
  const there = new Set((await currentFiles(store)).map(({ name }) => name));
  return kept.files.filter(([name]) => !there.has(name)).length;
}
