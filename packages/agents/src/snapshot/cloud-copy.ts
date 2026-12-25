/**
 * The throwaway copy of an app's database at AWS, Azure or Google Cloud (feature 104, plan.md
 * decisions 6 and 7): a new database server that a backup is restored into, which only the data task
 * reaches. OpsCrew knows its own copies by what it marked them with, never by their name alone, and
 * deletes nothing else.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudDatabaseCopy,
  ManagedCloudMarks,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import { errorText, realSleep } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import type { DataTaskServer } from "../shared/data-task";
import type { ManagedDatabaseAt } from "../shared/managed-cloud";

/** How often the cloud is asked whether a copy is gone: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The looks in a row without an answer after which the wait ends. */
const SILENT_POLLS = 8;
/** The looks in a row that must not find a copy: a cloud may list a new server only a bit later. */
const ABSENT_POLLS = 2;

/** What a copy is for: one use never deletes another's. */
export type CopyFor = "drill";

/** The marks of every copy of `instance` made for `use`. */
const marksOf = (instance: string, use: CopyFor): ManagedCloudMarks => ({
  "opscrew-copy-of": instance,
  "opscrew-copy-for": use,
});
/** A copy is marked with its own name too: another server that took over its marks isn't one. */
const OWN_NAME = "opscrew-copy";

/** The connector's methods that a copy needs. */
type CopyConnector = Required<
  Pick<
    ManagedCloudConnector,
    | "readDatabase"
    | "listDatabaseCopies"
    | "makeDatabaseCopy"
    | "deleteDatabaseCopy"
    | "setDatabasePassword"
  >
>;

/** Whether the cloud's installed package can make a copy. */
export function makesCopies(
  connector: ManagedCloudConnector,
): connector is ManagedCloudConnector & CopyConnector {
  return (
    connector.readDatabase !== undefined &&
    connector.listDatabaseCopies !== undefined &&
    connector.makeDatabaseCopy !== undefined &&
    connector.deleteDatabaseCopy !== undefined &&
    connector.setDatabasePassword !== undefined
  );
}

/** The app's database, at a cloud whose package can make a copy. */
export type CopyPlace = ManagedDatabaseAt & { readonly connector: CopyConnector };

/** How the names of the copies of `instance` for `use` start: every cloud takes 63 characters. */
export function copyPrefix(instance: string, use: CopyFor): string {
  return `${instance.slice(0, 48).replace(/-+$/, "")}-${use}-`;
}

/** The copies of the app's database that OpsCrew made for `use` and that are still there. */
export async function ownCopies(
  { connector, region, service, instance }: CopyPlace,
  use: CopyFor,
): Promise<ManagedCloudDatabaseCopy[]> {
  const marks = marksOf(instance, use);
  const listed = await connector.listDatabaseCopies({ region, service, instance, marks });
  return listed.filter(({ id, marks: its }) => id !== instance && its[OWN_NAME] === id);
}

/**
 * Restores `backup` into the new copy `copyId` and gives it `password`, the only one that opens it.
 * Called only after an approval that names it; when it throws, the copy may be there.
 */
export async function makeCopy(
  { connector, region, service, instance }: CopyPlace,
  input: {
    readonly use: CopyFor;
    readonly copyId: string;
    readonly backup: ManagedCloudSnapshotEntry;
    /** The infrastructure's output `data_task`. */
    readonly task: unknown;
    /** The app's database user. */
    readonly user: string;
    readonly password: string;
  },
): Promise<DataTaskServer> {
  const { use, copyId, backup, task, user, password } = input;
  const copy = await connector.makeDatabaseCopy({
    region,
    service,
    instance,
    snapshotId: backup.id,
    takenAt: backup.createdAt,
    copyId,
    marks: { ...marksOf(instance, use), [OWN_NAME]: copyId },
    task,
  });
  await connector.setDatabasePassword({ region, instance: copy.instance, user, password });
  return { host: copy.host, port: copy.port };
}

/**
 * Deletes the copy `copyId`, if it is one of OpsCrew's, and waits until the cloud no longer lists
 * it. The cloud refuses that while it still makes the server, so OpsCrew asks again.
 * @returns why it may still be there; `undefined` once it is gone.
 */
export async function removeCopy(
  deps: Pick<PhaseDeps, "redactor">,
  place: CopyPlace,
  use: CopyFor,
  copyId: string,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<string | undefined> {
  const { connector, region, service, instance } = place;
  const marks = { ...marksOf(instance, use), [OWN_NAME]: copyId };
  const said = (error: unknown) => deps.redactor.redact(errorText(error)).replace(/\.$/, "");
  // An answer with a way out, such as a missing right, doesn't change by itself.
  const final = (error: unknown) => typeof (error as { hint?: unknown }).hint === "string";
  let absent = 0;
  let silent = 0;
  let why = "it was still there after two hours";
  for (let poll = 0; poll < POLLS; poll++) {
    if (poll > 0) await sleep(POLL_MS);
    let there: boolean;
    try {
      there = (await ownCopies(place, use)).some(({ id }) => id === copyId);
    } catch (error) {
      if (final(error) || ++silent >= SILENT_POLLS) return said(error);
      continue;
    }
    silent = 0;
    absent = there ? 0 : absent + 1;
    if (absent >= ABSENT_POLLS) return undefined;
    if (!there) continue;
    try {
      await connector.deleteDatabaseCopy({ region, service, instance, copyId, marks });
    } catch (error) {
      if (final(error)) return said(error);
      why = said(error);
    }
  }
  return why;
}
