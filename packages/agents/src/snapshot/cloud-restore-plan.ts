/**
 * What the approval of `opscrew restore` says at AWS, Azure and Google Cloud (feature 104, plan.md
 * decisions 3 to 5), and how the data gets in: beside the app's own, or in its place.
 */
import type {
  ManagedCloudDatabaseCopy,
  ManagedCloudDatabaseFacts,
  ManagedCloudProviderId,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import { listText, plural } from "@opscrew/core";
import { formatUtc } from "@opscrew/secops";
import type { DataTaskFound } from "../shared/data-task";
import { managedCloudName } from "../shared/managed-cloud";
import { named, priceText } from "./cloud-drill";
import type { RestoreRecord, RestoreWay } from "./cloud-restore-record";

const GB = 1024 ** 3;
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

/** What a load of `bytes` takes of the disk, as the data task works it out. */
const room = (bytes: number) => bytes * 1.25 + 256 * 1024 ** 2;

/** How the data gets in, with the room that `beside` lacks; or what even `in-place` needs. */
export type ChosenWay =
  | { readonly way: RestoreWay; readonly lacks?: number }
  | { readonly way?: undefined; readonly needs: number };

/**
 * Picks the way for `source` bytes on a disk of `disk`. PostgreSQL loads beside the app's data where
 * the disk has room for both, since the app is then away for seconds only; MySQL can't.
 */
export function chooseWay(
  kind: "postgres" | "mysql",
  disk: number,
  live: Pick<DataTaskFound, "bytes" | "others">,
  source: number,
): ChosenWay {
  const others = live.others ?? 0;
  const beside = others + (live.bytes ?? 0) + room(source);
  if (kind === "postgres" && beside <= disk) return { way: "beside" };
  const needs = others + room(source);
  if (needs > disk) return { needs };
  return { way: "in-place", ...(kind === "postgres" ? { lacks: beside } : {}) };
}

/** Whether the cloud takes no snapshot by hand of a server of this size: Azure's burstable ones. */
export const takesNone = (provider: ManagedCloudProviderId, size: string) =>
  provider === "azure" && size.startsWith("B_");

/** How long the way back is kept, and what it costs. */
function wayBackLine(
  provider: ManagedCloudProviderId,
  facts: ManagedCloudDatabaseFacts,
  flags: string,
): string {
  const kept = plural(facts.keepsDays, "day");
  if (takesNone(provider, facts.size)) {
    return `Azure takes no snapshot by hand of a server of this size (${facts.size}). The way back is its point in time right before the change, which OpsCrew names then: \`opscrew restore <that time>${flags}\` brings it back. Azure keeps it for ${kept}, at no extra price.`;
  }
  const cloud = managedCloudName(provider);
  const first = `Before anything is changed, ${cloud} takes a snapshot of the database as it is then, and OpsCrew waits until it is done and names it: \`opscrew restore <its id>${flags}\` brings that back.`;
  const until = `It is kept until you delete it with \`opscrew snapshot delete <its id>${flags}\``;
  switch (provider) {
    case "aws":
      return `${first} ${until}, and counts as backup storage: AWS charges for that by the GB past what is free with your databases, and OpsCrew has no price for it.`;
    case "azure":
      return `${first} Azure keeps it for ${kept}, as its daily ones, then deletes it. Backups up to the size of the server's disk cost nothing extra; Azure charges for more by the GB.`;
    case "gcp":
      return `${first} ${until}, and costs about $0.08 a month for each GB, at most the size of the data.`;
  }
}

/** How long the app is away, and how long that took the last time. */
function awayLine(
  kind: "postgres" | "mysql",
  chosen: { readonly way: RestoreWay; readonly lacks?: number },
  disk: number,
  loads: RestoreRecord["loads"],
): string {
  const { way, lacks } = chosen;
  const last = loads[way];
  const took =
    last === undefined
      ? "OpsCrew doesn't know how long a load takes here: it hasn't done one yet."
      : `The last load took ${duration(last.seconds)}, with ${gb(last.bytes)} of data.`;
  if (way === "beside") {
    return `The app is away for seconds: the data is loaded beside its own, then both databases change their names at once, which ends every connection. ${took} The app runs on its present data until then.`;
  }
  const why =
    lacks === undefined
      ? kind === "mysql"
        ? "MySQL can't change a database's name"
        : "the app's own database is already gone"
      : `the disk has ${gb(disk)}, and ${gb(lacks)} are needed to keep both`;
  return `THE APP IS AWAY FOR AS LONG AS THE LOAD TAKES: ${why}, so its database is emptied first. ${took} If the load stops, the app stays away until this command, run again, has ended it.`;
}

export function duration(seconds: number): string {
  return seconds < 90
    ? plural(Math.max(1, Math.round(seconds)), "second")
    : plural(Math.round(seconds / 60), "minute");
}

/** What the approval's lines are made of. */
export interface RestorePlanFacts {
  readonly provider: ManagedCloudProviderId;
  readonly kind: "postgres" | "mysql";
  readonly environment: string;
  readonly flags: string;
  /** The database's name on its server. */
  readonly database: string;
  readonly instance: string;
  readonly service: string;
  readonly region: string;
  /** The cloud's account, in words. */
  readonly account: string;
  readonly backup: ManagedCloudSnapshotEntry;
  /** The time is a point the cloud can go back to, and no snapshot. */
  readonly point: boolean;
  readonly facts: ManagedCloudDatabaseFacts;
  readonly live: DataTaskFound;
  readonly chosen: { readonly way: RestoreWay; readonly lacks?: number };
  readonly loads: RestoreRecord["loads"];
  /** The throwaway server's name, and whether the one an earlier run made is used. */
  readonly copyId: string;
  readonly reused: boolean;
  /** The servers that go first. */
  readonly leftovers: readonly ManagedCloudDatabaseCopy[];
  /** Whether one of them is this snapshot's, from a run this computer has no record of. */
  readonly unknown: boolean;
  /** What brings back what the app had before an earlier run of this restore, where known. */
  readonly wayBack: string | undefined;
  /** Whether the app's files go back too, stay as they are, or OpsCrew has none of them. */
  readonly files: "too" | "stay" | "none";
  readonly signIn: string;
  readonly canStop: boolean;
}

/** The lines on how an earlier run left the database. */
function goesOn(o: RestorePlanFacts): string[] {
  const { live, provider, flags } = o;
  const cloud = managedCloudName(provider);
  const now = `The app ${live.app === "in" ? "reaches" : "CAN'T REACH"} its database now.`;
  if (live.at === "none") {
    return o.unknown
      ? [
          `An earlier run of this restore left its server ${o.copyId}, and this computer has no record of how far that run came. If the app has the snapshot's data already, don't approve this: \`opscrew restore --undo${flags}\` then only deletes that server and leaves the data as it is.`,
        ]
      : [];
  }
  if (live.at === "part" && live.back) {
    return [`An earlier restore stopped before it was done. ${now} This one starts it again.`];
  }
  if (live.at === "part") {
    return [
      `An earlier restore stopped after it had emptied the app's database. ${now} This one loads it anew and lets the app in. ${o.wayBack === undefined ? `What the app had is in the snapshot that restore took first: \`opscrew snapshot list${flags}\` shows it.` : `What the app had is in ${o.wayBack}.`} No other snapshot is taken now.`,
    ];
  }
  return [
    live.at === "ready"
      ? `An earlier run of this restore loaded the data, and the app doesn't have it yet. ${now} This run gives it to the app.`
      : `The app already has this snapshot's data, from an earlier run of this restore. ${now} This run only ends it: it deletes what the app had before and what is left at ${cloud}, and keeps what the app wrote since. To put the snapshot back once more, run the command again afterwards.`,
  ];
}

/** The approval's lines, but how to give it and its hash. */
export function restoreLines(o: RestorePlanFacts): string[] {
  const { provider, backup, facts, live, flags } = o;
  const taken = formatUtc(backup.createdAt);
  const what = o.point
    ? `as it was at ${taken}`
    : `from the snapshot ${backup.id} (${backup.automatic === true ? "a daily backup" : "taken by hand"}, ${taken})`;
  const whole = live.at === "ready" || live.at === "loaded";
  const again = `opscrew restore ${backup.id}${o.files === "too" ? " --files" : ""}${flags}`;
  return [
    `It puts back the database ${o.database} of ${o.environment} ${what}. The database server ${o.instance} (${o.service}, ${o.region}, in ${o.account}) stays, with its address, its login and its settings.`,
    ...goesOn(o),
    ...(live.at === "loaded"
      ? []
      : [
          `WHAT IS LOST: everything that was written to it after ${taken}, and what is written until the app has the old data.`,
          `Only this database changes. Others on the same server and the app's version stay as they are: if its tables have changed since ${taken}, deploy again afterwards, so that its migrations run.`,
        ]),
    ...(o.files === "too"
      ? [
          "The app's files go back to the same time after it, and have an approval of their own, asked for next. Without both approvals nothing is changed. If the database's restore fails, the files stay as they are.",
        ]
      : o.files === "stay"
        ? [
            `The app's files stay as they are now, so the old data may name files that are gone or have another content. With \`--files\` they go back to the same time too; \`opscrew restore ${backup.id} --only files${flags}\` does that later.`,
          ]
        : []),
    ...(whole || !live.back ? [] : [`The way back: ${wayBackLine(provider, facts, flags)}`]),
    ...(live.at === "loaded" ? [] : [awayLine(o.kind, o.chosen, facts.storageGb * GB, o.loads)]),
    ...(live.at !== "loaded" && o.chosen.way === "beside"
      ? [
          "What the app had stays on the server until the app answers on the old data. If it answered before and doesn't then, OpsCrew puts it back by itself.",
        ]
      : []),
    ...(whole
      ? []
      : [
          o.reused
            ? `It copies the data from the throwaway database server ${o.copyId}, which an earlier run made, and deletes that server at the end.${o.kind === "postgres" ? ` What runs by itself in the database (jobs of pg_cron, a subscription) has gone on in it since. To have it made anew instead, delete it in ${managedCloudName(provider)}'s console and run this command again.` : ""} Price: ${priceText(provider, facts)}`
            : `It makes the throwaway database server ${o.copyId} from ${o.point ? "that time" : "the snapshot"}, as large as the app's own, copies the data from it and deletes it. It has no public address. Price: ${priceText(provider, facts)} Making it often takes 15 to 60 minutes, longer with much data.`,
        ]),
    ...(o.leftovers.length === 0
      ? []
      : whole
        ? [`It deletes the throwaway database server ${listText(o.leftovers.map(named))}.`]
        : [
            `It first deletes ${listText(o.leftovers.map(named))}, which an earlier restore left. If a restore runs now on another computer, this stops it.`,
          ]),
    "Don't deploy until it has ended: OpsCrew looks that no deploy runs, but can't keep one from starting. Workers and scheduled jobs lose their connections as the app does.",
    `It runs from here, so keep this computer on and the terminal or AI app open. ${o.canStop ? "Ctrl-C before the load deletes the throwaway server and changes nothing; during the load, that goes on at the cloud by itself. " : ""}After any stop, \`${again}\` goes on, and \`opscrew restore --undo${flags}\` puts back what the app had where it is still there. Until one of them has ended it, the throwaway server costs money.`,
    o.signIn,
  ];
}
