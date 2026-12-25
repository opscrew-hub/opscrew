/**
 * Puts the files of an app's bucket back to a moment (feature 104, plan.md decision 9), or counts what
 * that would do: one pass over the bucket's versions, a file at a time, so a bucket of any size takes
 * the same memory. Every write is on the condition that the file is still what the listing showed.
 *
 * Azure's storage is reached only from the app's network, where the program of the files task
 * (`packages/providers/azure/src/files-program.ts`) does the same: a rule that changes here changes
 * there.
 */
import type {
  ManagedCloudFileCounts,
  ManagedCloudFileStore,
  ManagedCloudFilesAsk,
  ManagedCloudFilesResult,
  ManagedCloudFileVersion,
} from "@opscrew/contracts";
import { errorText } from "@opscrew/core";

/** The files written at once. */
const AT_ONCE = 16;
/** The files that a plan and a result name. */
export const FILES_NAMED = 10;
/** The files in a row that fail before the run ends: then it isn't about one file. */
const FAILED_IN_A_ROW = 20;
/** The versions between two words on how far it is. */
const SAY_EVERY = 50_000;

type What = keyof ManagedCloudFileCounts;

/** A file with its version at the moment and the one it has now, each absent for no file. */
interface FileThenAndNow {
  readonly name: string;
  old?: ManagedCloudFileVersion;
  now?: ManagedCloudFileVersion;
  /** When it was last written or deleted, as far as the cloud says. */
  touched: number;
}

const real = (version: ManagedCloudFileVersion | undefined) =>
  version?.deletion === true ? undefined : version;

/** Each file, from its versions. */
async function* filesOf(
  versions: AsyncIterable<ManagedCloudFileVersion>,
  moment: number,
  looked: (count: number) => void,
): AsyncGenerator<FileThenAndNow> {
  let file: FileThenAndNow | undefined;
  let count = 0;
  for await (const version of versions) {
    if (++count % SAY_EVERY === 0) looked(count);
    if (file?.name !== version.name) {
      if (file !== undefined) yield file;
      file = { name: version.name, touched: 0 };
    }
    const at = Date.parse(version.at);
    const until = version.until === undefined ? undefined : Date.parse(version.until);
    file.touched = Math.max(file.touched, at, until ?? 0);
    if (version.current) file.now = version;
    if (at > moment || (until !== undefined && until <= moment)) continue;
    // Of two from the same second, the one listed first is S3's newer one.
    if (file.old === undefined || at > Date.parse(file.old.at)) file.old = version;
  }
  if (file !== undefined) yield file;
}

/** A file's name, or an error, for a person: nothing in it moves the cursor or hides a part. */
export function shownName(name: string, most = 200): string {
  return name.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu, "?").slice(0, most);
}

/**
 * Counts, or with `ask.write` puts back, the files of `store`. One that fails is counted, and the
 * others go on; `stopped` says why it ended early.
 * @throws what the listing threw, when it only counts: half a count is none.
 */
export async function walkFiles(
  store: ManagedCloudFileStore,
  ask: ManagedCloudFilesAsk,
  o: {
    readonly redact: (text: string) => string;
    /** Told now and then how far it is. */
    readonly progress?: (text: string) => void;
  },
): Promise<ManagedCloudFilesResult> {
  const moment = Date.parse(ask.moment);
  const through = Date.parse(ask.through);
  const none = (): Record<What, number> => ({ change: 0, back: 0, remove: 0 });
  const found = none();
  const done = none();
  const first: { name: string; what: What }[] = [];
  const firstFailed: { name: string; why: string }[] = [];
  let [same, unknown, bytes, newer, failed, inARow] = [0, 0, 0, 0, 0, 0];
  let stopped: string | undefined;

  async function act(name: string, write: () => Promise<"done" | "changed">, what: What) {
    try {
      if ((await write()) === "done") done[what]++;
      else newer++;
      inARow = 0;
    } catch (error) {
      inARow++;
      failed++;
      if (firstFailed.length < FILES_NAMED) {
        firstFailed.push({
          name: shownName(name),
          why: shownName(o.redact(errorText(error)), 400),
        });
      }
    }
  }

  const running = new Set<Promise<void>>();
  try {
    const looked = (count: number) =>
      o.progress?.(
        `Looked at ${count} versions of files${ask.write ? ` and wrote ${done.change + done.back + done.remove} files` : ""} so far`,
      );
    for await (const file of filesOf(store.versions(), moment, looked)) {
      const old = real(file.old);
      const now = real(file.now);
      if (old === undefined && now === undefined) continue;
      if (
        old !== undefined &&
        now !== undefined &&
        (old.id === now.id || (old.bytes === now.bytes && old.checksum === now.checksum))
      ) {
        same++;
        continue;
      }
      if (file.touched > through) {
        newer++;
        continue;
      }
      // A deletion's mark from before the moment says that the file wasn't there.
      if (old === undefined && file.old === undefined && !ask.complete) {
        unknown++;
        continue;
      }
      const what: What = old === undefined ? "remove" : now === undefined ? "back" : "change";
      found[what]++;
      bytes += old?.bytes ?? 0;
      if (first.length < FILES_NAMED) first.push({ name: shownName(file.name), what });
      if (!ask.write) continue;
      if (inARow >= FAILED_IN_A_ROW) {
        stopped = `${FAILED_IN_A_ROW} files in a row failed`;
        break;
      }
      const write = () =>
        old !== undefined ? store.putBack(old, now) : store.remove(now as ManagedCloudFileVersion);
      const work: Promise<void> = act(file.name, write, what).finally(() => running.delete(work));
      running.add(work);
      if (running.size >= AT_ONCE) await Promise.race(running);
    }
  } catch (error) {
    if (!ask.write) throw error;
    stopped = shownName(o.redact(errorText(error)), 400);
  }
  await Promise.all(running);
  return {
    found,
    same,
    unknown,
    bytes,
    first,
    done,
    newer,
    failed,
    firstFailed,
    ...(stopped === undefined ? {} : { stopped }),
  };
}
