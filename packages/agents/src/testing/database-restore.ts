/**
 * A cloud with an app's database that a restore can change (feature 104, SC-10401), for
 * {@link managedCloudProject}'s `cloud`: its snapshots, its throwaway servers, and the data task's
 * jobs with the states the real program has, which the container tests hold against real databases.
 * Nothing reaches a cloud.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudDataTaskEnd,
  ManagedCloudDataTaskRun,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import { DATA_TASK_MARK } from "@opscrew/iac-templates";
import { fakeDatabaseServers } from "./managed-cloud";

const GB = 1024 ** 3;

/** Where the fake data task ends without a word, as one that the cloud stopped. */
export type TaskCut =
  | "locked"
  | "loading"
  | "ready"
  | "closed"
  | "emptied"
  | "loaded"
  | "undoing"
  | "undone"
  | "finishing";

/** The app's database as the cloud has it. */
export interface FakeLiveDatabase {
  /** Whose data it has: `own`, or the snapshot's it was loaded from; undefined when emptied. */
  data: string | undefined;
  /** What is beside it: what the app had, until `finish`; or at `ready` what it is about to get. */
  old: string | undefined;
  /** Whether the app reaches it. */
  open: boolean;
  at: "none" | "part" | "ready" | "loaded";
  run: string | undefined;
}

export function fakeRestorableDatabase(
  o: {
    engine?: "postgres" | "mysql";
    /** The snapshots there at first, `backup-1` by default. */
    snapshots?: readonly string[];
    /** The sizes of the app's data and of a snapshot's, and of the disk, in GB. */
    has?: number;
    holds?: number;
    disk?: number;
    size?: string;
    /** The app's database has a subscription or a logical replication slot. */
    replicates?: boolean;
    /** The cloud names a snapshot itself, as Google Cloud does. */
    ownIds?: boolean;
    /** It doesn't say the name OpsCrew gave either. */
    noNames?: boolean;
  } = {},
) {
  const engine = o.engine ?? "postgres";
  const at = "2026-10-10T03:00:00.000Z";
  const entry = (id: string): ManagedCloudSnapshotEntry => ({
    id,
    service: engine,
    engine,
    createdAt: at,
    status: "available",
  });
  const snapshots = (o.snapshots ?? ["backup-1"]).map(entry);
  /** What each snapshot holds, by its id. */
  const contents = new Map(snapshots.map(({ id }) => [id, id]));
  const live: FakeLiveDatabase = {
    data: "own",
    old: undefined,
    open: true,
    at: "none",
    run: undefined,
  };
  const { servers, cloud } = fakeDatabaseServers();
  /** What each throwaway server holds. */
  const copies = new Map<string, string>();
  const cuts: TaskCut[] = [];
  /** The jobs that ran, and the source each copy read. */
  const jobs: string[] = [];
  const [has, holds, disk] = [o.has ?? 2, o.holds ?? 2, o.disk ?? 20];

  const say = (...lines: string[]): ManagedCloudDataTaskEnd => ({
    lines: lines.map((line) => `${DATA_TASK_MARK} ${line}`),
  });
  const failed = (job: string, reason: string, more = "") =>
    say(
      `failed job=${job} step=x reason=${reason} app=${live.open ? "in" : "out"}${more === "" ? "" : ` ${more}`}`,
    );
  class Cut extends Error {}
  const reach = (point: TaskCut) => {
    if (cuts[0] !== point) return;
    cuts.shift();
    throw new Cut();
  };
  /** Whether the app's own database, or the one it has from a run, is there under its name. */
  const whole = () => live.data !== undefined;
  const back = () =>
    live.at === "none" || (live.at === "loaded" ? live.old !== undefined : whole());
  const free = () => live.at === "none" || live.at === "part" || (live.at === "ready" && whole());

  function copy({ variables: v, run }: ManagedCloudDataTaskRun): ManagedCloudDataTaskEnd {
    const done = () => {
      reach("loaded");
      return say(
        `count of=source tables=3 rows=40 bytes=${holds * GB}`,
        "done job=copy tables=3 rows=40",
      );
    };
    const swap = () => {
      live.open = false;
      if (whole()) reach("closed");
      Object.assign(live, { old: live.data, data: live.old, open: true, at: "loaded" });
      return done();
    };
    if (live.at === "loaded" && live.run === run) {
      live.open = true;
      return done();
    }
    if (live.at === "ready" && live.run === run) return swap();
    if (!free()) return failed("copy", "other-run");
    // Closed or locked by a run that was cut: it is whole, so the app gets it back first.
    if (whole()) live.open = true;
    const source = copies.get(String(v.DATA_SOURCE_HOST).replace(/\.internal$/, ""));
    if (source === undefined) return failed("copy", "unreachable");
    const inPlace = engine === "mysql" || v.DATA_WAY === "in-place";
    const needs = (1 + holds * 1.25 + 0.25 + (inPlace ? 0 : has)) * GB;
    if (needs > Number(v.DATA_DISK_BYTES)) {
      const told = failed("copy", "no-space", `needs=${needs} disk=${v.DATA_DISK_BYTES}`);
      return {
        lines: [
          `${DATA_TASK_MARK} count of=source tables=3 rows=40 bytes=${holds * GB}`,
          ...told.lines,
        ],
      };
    }
    Object.assign(live, { at: "part", old: undefined, run });
    reach("loading");
    if (inPlace && whole()) {
      live.open = false;
      reach("locked");
    }
    if (inPlace) {
      Object.assign(live, { data: undefined, open: false });
      reach("emptied");
    }
    if (engine === "postgres") {
      Object.assign(live, { at: "ready", old: source });
      reach("ready");
      return swap();
    }
    Object.assign(live, { data: source, open: true, at: "loaded" });
    return done();
  }

  const forget = () =>
    Object.assign(live, { old: undefined, open: true, at: "none", run: undefined });
  // Both as the scripts' `job_undo` and `job_finish` decide.
  const undo = (run: string) => {
    const mine = live.run === run;
    if (live.at === "none") return say("done job=undo back=no");
    if (engine === "mysql") {
      if (!mine) return failed("undo", "other-run");
    } else if (!mine) {
      // Another run's goes on from what it has there.
      return live.at !== "loaded" && live.open
        ? say("done job=undo back=no")
        : failed("undo", "other-run");
    }
    if (!back()) return failed("undo", "no-way-back");
    if (live.at === "loaded") {
      live.open = false;
      reach("undoing");
      Object.assign(live, { data: live.old, old: live.data, open: true, at: "ready" });
      reach("undone");
    }
    forget();
    return say("done job=undo back=yes");
  };
  const open = (run: string) => {
    if (live.at !== "ready" || live.run !== run || !whole()) return failed("open", "other-run");
    live.open = true;
    return say("done job=open");
  };
  const finish = (run: string) => {
    const mine = live.run === run;
    if (live.at === "none") return say("done job=finish");
    if (engine === "mysql") {
      if (!mine) return failed("finish", "other-run");
      if (live.at !== "loaded") return failed("finish", "unfinished");
    } else {
      if (live.at === "loaded" && !mine) return failed("finish", "other-run");
      if (!live.open) return failed("finish", mine ? "unfinished" : "other-run");
      if (live.at !== "loaded") {
        return mine ? failed("finish", "unfinished") : say("done job=finish");
      }
    }
    reach("finishing");
    forget();
    return say("done job=finish");
  };

  const restorable = {
    ...cloud,
    listSnapshots: async () => [...snapshots],
    takeSnapshot: async ({ snapshotId }) => {
      const id = o.ownIds === true ? String(1_760_000_000 + snapshots.length) : snapshotId;
      const createdAt = new Date(Date.parse(at) + snapshots.length * 3_600_000).toISOString();
      const name = o.ownIds === true && o.noNames !== true ? { name: snapshotId } : {};
      snapshots.push({ ...entry(id), ...name, createdAt });
      // One of a database that is closed to the app can't be restored from.
      contents.set(id, live.open ? (live.data ?? "nothing") : "a closed database");
      return { ...entry(id), ...name, createdAt, status: "creating" };
    },
    readDatabase: async () => ({
      size: o.size ?? "small",
      storageGb: disk,
      keepsDays: 7,
      monthlyUsd: 14.6,
    }),
    makeDatabaseCopy: async (input) => {
      if (servers.some(({ id }) => id === input.copyId)) throw new Error("The name is taken.");
      const made = await cloud.makeDatabaseCopy(input);
      copies.set(input.copyId, contents.get(input.snapshotId) ?? `as of ${input.takenAt}`);
      return { ...made, host: `${input.copyId}.internal` };
    },
    deleteDatabaseCopy: async (input) => {
      await cloud.deleteDatabaseCopy(input);
      if (!servers.some(({ id }) => id === input.copyId)) copies.delete(input.copyId);
    },
    runDataTask: async (input: ManagedCloudDataTaskRun): Promise<ManagedCloudDataTaskEnd> => {
      if (input.lookOnly === true) return { lines: [] };
      const { DATA_JOB: job = "" } = input.variables;
      jobs.push(job);
      try {
        if (job === "copy") return copy(input);
        if (job === "undo") return undo(input.run);
        if (job === "finish") return finish(input.run);
        if (job === "open" && engine === "postgres") return open(input.run);
        if (job !== "look") return failed(job, "bad-job");
        const locked = engine === "mysql" && !live.open;
        return say(
          `done job=look run=${live.run ?? "-"} at=${live.at === "none" ? "-" : live.at} app=${live.open ? "in" : "out"} back=${back() ? "yes" : "no"} free=${free() ? "yes" : "no"} bytes=${locked ? "-" : has * GB} others=${locked ? "-" : GB}${o.replicates === true ? " replicates=yes" : ""}`,
        );
      } catch (error) {
        if (error instanceof Cut) return { lines: [], stopped: "The host went away" };
        throw error;
      }
    },
  } satisfies Partial<ManagedCloudConnector>;
  return { live, servers, snapshots, contents, jobs, cuts, cloud: restorable };
}
