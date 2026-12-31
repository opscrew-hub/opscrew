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
import { cloudFacts } from "../clouds/facts";
import type { DataTaskFound } from "../shared/data-task";
import { managedCloudName } from "../shared/managed-cloud";
import { named, priceText, runsItself } from "./cloud-drill";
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
  kind: "postgres" | "mysql" | "mongodb",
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

/**
 * Whether the app answers at its address: undefined when that can't be told, and `"login"` where
 * Cloudflare Access's login page answers there, which tells nothing of the app either. For both a
 * restore ends without giving the app back what it had, and never says that the app answers.
 */
export type CloudAnswer = boolean | "login" | undefined;

export const LOGIN_ANSWERS = "Cloudflare Access's login page answers at its address.";

/** What a run does, by what the database says of an earlier one. */
export type Course =
  /** Loads the snapshot, for an app that has its own data. */
  | "new"
  /** Loads it, for an app whose database an earlier run emptied. */
  | "refill"
  /** All is loaded, and the app's own data is whole: puts it in that one's place. */
  | "swap"
  /** All is loaded, and the app has no database until it is in its place. */
  | "give"
  /** The app's database has the data, and is closed to it. */
  | "open"
  /** The app has the data. */
  | "end"
  /** The database has nothing of it any more; only the throwaway server may be left. */
  | "over";

/** What `live` leaves to do for the run `name`; `past`: that run had loaded its data before. */
export function courseOf(live: DataTaskFound, name: string, past: boolean): Course {
  const mine = live.run === name;
  switch (live.at) {
    case "none":
      return past ? "over" : "new";
    case "part":
      return live.back ? "new" : "refill";
    case "ready":
      if (!mine) return "new";
      return live.back ? "swap" : "give";
    case "loaded":
      return live.app === "in" ? "end" : "open";
  }
}
/** Whether the app has data of its own that the run replaces, so that a way back is taken first. */
export const keepsFirst = (course: Course) => course === "new" || course === "swap";
/** Whether the run needs a throwaway server with the snapshot. */
export const loads = (course: Course) => course === "new" || course === "refill";

/** How long the way back is kept, and what it costs. */
function wayBackLine(
  provider: ManagedCloudProviderId,
  facts: ManagedCloudDatabaseFacts,
  flags: string,
): string {
  const keeps = facts.restoreWindowDays ?? facts.keepsDays;
  const kept = keeps === undefined ? "as long as its schedule says" : plural(keeps, "day");
  const cloud = managedCloudName(provider);
  const { takesNone, wayBackKept } = cloudFacts(provider);
  if (takesNone(facts.size)) {
    return `${cloud} takes no snapshot by hand of a server of this size (${facts.size}). The way back is its point in time right before the change, which OpsCrew names then: \`opscrew restore <that time>${flags}\` brings it back. ${cloud} keeps it for ${kept}, at no extra price.`;
  }
  const first = `Before anything is changed, ${cloud} takes a snapshot of the database as it is then, and OpsCrew waits until it is done and names it: \`opscrew restore <its id>${flags}\` brings that back.`;
  if (facts.snapshotKeepsDays !== undefined) {
    return `${first} It is deleted by itself after ${plural(facts.snapshotKeepsDays, "day")}, or when you delete it with \`opscrew snapshot delete <its id>${flags}\`, and is charged by the GB as backup storage, for which OpsCrew has no price.`;
  }
  const until = `It is kept until you delete it with \`opscrew snapshot delete <its id>${flags}\``;
  return `${first} ${wayBackKept(kept, until)}`;
}

/** How long the app is away, and how long that took the last time. */
function awayLine(
  o: Pick<RestorePlanFacts, "kind" | "facts" | "flags">,
  chosen: { readonly way: RestoreWay; readonly lacks?: number },
  times: RestoreRecord["loads"],
): string {
  const { kind, facts, flags } = o;
  const { way, lacks } = chosen;
  const last = times[way];
  const took =
    last === undefined
      ? "OpsCrew doesn't know how long a load takes here: it hasn't done one yet."
      : `The last load took ${duration(last.seconds)}, with ${gb(last.bytes)} of data.`;
  if (way === "beside") {
    return `The app is away for seconds: the data is loaded beside its own, then both databases change their names at once, which ends every connection. ${took} The app runs on its present data until then.`;
  }
  if (facts.staysOpen === true) {
    return `THE APP KEEPS RUNNING ON A DATABASE THAT IS EMPTIED AND FILLED AGAIN: OpsCrew can't close this one to it. Until the load is done, the app finds no data or a part of it, and what it writes then can be lost or make the restore end with an error. Before you approve this, stop the app in another terminal with \`opscrew stop${flags}\`, and start it again with \`opscrew start${flags}\` once this has ended. ${took} If the load stops, the database stays as it is then until this command, run again, has ended it.`;
  }
  const why =
    lacks === undefined
      ? kind === "postgres"
        ? "the app's own database is already gone"
        : `${kind === "mysql" ? "MySQL" : "MongoDB"} can't change a database's name`
      : `the disk has ${gb(facts.storageGb * GB)}, and ${gb(lacks)} are needed to keep both`;
  return `THE APP IS AWAY FOR AS LONG AS THE LOAD TAKES: ${why}, so its database is emptied first. ${took} If the load stops, the app stays away until this command, run again, has ended it.`;
}

export function duration(seconds: number): string {
  if (seconds < 90) return plural(Math.max(1, Math.round(seconds)), "second");
  if (seconds < 2 * 3600) return plural(Math.round(seconds / 60), "minute");
  if (seconds < 2 * 86_400) return plural(Math.round(seconds / 3600), "hour");
  return plural(Math.round(seconds / 86_400), "day");
}

/** What the approval's lines are made of. */
export interface RestorePlanFacts {
  readonly provider: ManagedCloudProviderId;
  readonly kind: "postgres" | "mysql" | "mongodb";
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
  readonly course: Course;
  readonly now: Date;
  readonly chosen: { readonly way: RestoreWay; readonly lacks?: number };
  readonly loads: RestoreRecord["loads"];
  /** The throwaway server's name, and whether the one an earlier run made is used. */
  readonly copyId: string;
  readonly reused: boolean;
  /** The temporary login that works in the database, in words, where the app's own can't. */
  readonly login: string | undefined;
  /** The servers that go first. */
  readonly leftovers: readonly ManagedCloudDatabaseCopy[];
  /** Whether one of them is this snapshot's, from a run this computer has no record of. */
  readonly unknown: boolean;
  /** An earlier run of this restore here began its load, and nothing of it is in the database. */
  readonly vanished: boolean;
  /** This computer's own run loaded the data, and no `--undo` was begun here since. */
  readonly untouched: boolean;
  /** What brings back what the app had before the run that emptied or replaced it, in words. */
  readonly before: string | undefined;
  /** Whether the app answers at its address now, where the restore only has to end. */
  readonly answers: CloudAnswer;
  /** The snapshots that earlier restores took first, and that are still there. */
  readonly older: readonly ManagedCloudSnapshotEntry[];
  /** Whether the app's files go back too, stay as they are, or OpsCrew has none of them. */
  readonly files: "too" | "stay" | "none";
  readonly signIn: string;
  readonly canStop: boolean;
}

/** The lines on how an earlier run left the database. */
function goesOn(o: RestorePlanFacts): string[] {
  const { live, provider, flags, course } = o;
  const cloud = managedCloudName(provider);
  const now = `The app ${live.app === "in" ? "reaches" : "CAN'T REACH"} its database now.`;
  const before = o.before === undefined ? "" : ` What the app had: ${o.before}.`;
  const age = duration((o.now.getTime() - Date.parse(o.backup.createdAt)) / 1000);
  // An undo that was cut leaves the snapshot's data as the app had it until then.
  const written = o.untouched
    ? ""
    : " If the app had this data for a while and an `--undo` was cut, what it wrote then is in it too.";
  switch (course) {
    case "new":
      if (live.at !== "none") {
        return [
          `An earlier restore stopped before it was done. ${now} This one ${live.app === "in" ? "" : "first lets the app in again, then "}starts it again, and what that one had loaded is deleted.`,
        ];
      }
      if (o.unknown) {
        return [
          `An earlier run of this restore left its server ${o.copyId}, and this computer has no record of how far that run came. If the app has the snapshot's data already, don't approve this: \`opscrew restore --undo${flags}\` then only deletes that server and leaves the data as it is.`,
        ];
      }
      return o.vanished
        ? [
            "An earlier run of this restore began its load, and nothing of it is in the database now: it changed nothing, or another computer ended or undid it. THIS STARTS A NEW RESTORE, over what the app has now. If the app has the snapshot's data already, don't approve it.",
          ]
        : [];
    case "refill":
      return [
        `An earlier restore stopped after it had emptied the app's database. ${now} This one loads it anew${live.app === "in" ? "" : " and lets the app in"}.${before} No other snapshot is taken now.`,
      ];
    case "swap":
      return [
        `An earlier run of this restore loaded the data${live.app === "in" ? `, and the app doesn't have it: it went on with its own. ${now}` : ` and closed the app's database, but stopped before the app had it. ${now} This one first lets the app in again, so that the snapshot it takes then has all that the app wrote.`} THE LOADED DATA IS AS IT WAS ${age.toUpperCase()} AGO. This run puts it in the place of what the app has now, and doesn't load it anew.${written} What the app wrote since is lost, but for the snapshot this run takes first.`,
      ];
    case "give":
      return [
        `An earlier run of this restore loaded the data, and stopped before the app had it. ${now} This run gives it to the app: the data as it was ${age} ago.${written}${before} No other snapshot is taken now.`,
      ];
    case "open":
      return [
        `The app's database has this snapshot's data, and a run that was cut closed it. ${now} This run opens it to the app with that data and ends the restore.${live.back ? ` To give the app back what it had before instead, don't approve this: run \`opscrew restore --undo${flags}\`.` : before}`,
      ];
    case "end":
      return [
        `The app already has this snapshot's data, from an earlier run of this restore. ${now} This run only ends it: it deletes ${live.back ? "what the app had before and " : ""}what is left at ${cloud}, and keeps what the app wrote since. To put the snapshot back once more, run the command again afterwards.`,
        ...(o.answers === false
          ? [
              `THE APP DOESN'T ANSWER at its address now.${live.back ? ` Once this has ended, OpsCrew can't put back what it had before by itself: \`opscrew restore --undo${flags}\` still can now.` : ""}`,
            ]
          : o.answers === "login"
            ? [
                `OpsCrew can't ask the app whether it works with this data: ${LOGIN_ANSWERS} Look at it before you approve this.`,
              ]
            : []),
      ];
    case "over":
      return [
        "An earlier run of this restore loaded the data, and nothing of the restore is in the database any more, so it has ended there. This run only deletes what is left of it at the cloud. The app's database isn't changed. To put the snapshot back once more, run the command again afterwards.",
      ];
  }
}

/** The snapshots that earlier restores took first, which stay until somebody deletes them. */
export function olderText(
  provider: ManagedCloudProviderId,
  older: readonly ManagedCloudSnapshotEntry[],
  flags: string,
): string | undefined {
  if (older.length === 0) return undefined;
  const shown = older.slice(0, 5).map(({ id }) => id);
  const more = older.length > shown.length ? [`${older.length - shown.length} more`] : [];
  const what = `Earlier restores took ${older.length === 1 ? "a snapshot" : "snapshots"} first that ${older.length === 1 ? "is" : "are"} still there: ${listText([...shown, ...more])}.`;
  return cloudFacts(provider).expiresSnapshots
    ? `${what} ${managedCloudName(provider)} deletes ${older.length === 1 ? "it" : "each"} by itself, as its daily ones.`
    : `${what} ${older.length === 1 ? "It costs" : "They cost"} money until you delete ${older.length === 1 ? "it" : "them"}${older.every(({ expiresAt }) => expiresAt !== undefined) ? `, or ${older.length === 1 ? "it ends" : "each ends"} by itself` : ""}: \`opscrew snapshot delete <its id>${flags}\`.`;
}

/** That the snapshot `id`, which a restore that didn't happen took first, is still there. */
export const wayBackStays = (provider: ManagedCloudProviderId, id: string, flags: string) =>
  `The snapshot ${id}, taken as the way back, stays${cloudFacts(provider).expiresSnapshots ? "" : ` and costs money until \`opscrew snapshot delete ${id}${flags}\``}.`;

/** What Ctrl-C does, for a run that has something of its own to stop. */
const STOPS: Readonly<Record<Course, string>> = {
  new: "Ctrl-C before the load deletes the throwaway server and changes nothing; during the load, that goes on at the cloud by itself. ",
  swap: "Ctrl-C before the change keeps the app's own data and deletes what was loaded; after that, the change goes on at the cloud by itself. ",
  refill: "",
  give: "",
  open: "",
  end: "",
  over: "",
};

/** The approval's lines, but how to give it and its hash. */
export function restoreLines(o: RestorePlanFacts): string[] {
  const { provider, backup, facts, live, flags, course } = o;
  const taken = formatUtc(backup.createdAt);
  const what = o.point
    ? `as it was at ${taken}`
    : `from the snapshot ${backup.id} (${backup.automatic === true ? "a daily backup" : "taken by hand"}, ${taken})`;
  // The app's own data goes, or is gone already and the snapshot's comes.
  const replaces = keepsFirst(course) || course === "refill" || course === "give";
  const again = `opscrew restore ${backup.id}${o.files === "too" ? " --files" : ""}${flags}`;
  const older = keepsFirst(course) ? olderText(provider, o.older, flags) : undefined;
  return [
    course === "over"
      ? `It ends the restore of the database ${o.database} of ${o.environment} ${what}, on ${o.instance} (${o.service}, ${o.region}, in ${o.account}).`
      : `It puts back the database ${o.database} of ${o.environment} ${what}. The database server ${o.instance} (${o.service}, ${o.region}, in ${o.account}) stays, with its address, its login and its settings.`,
    ...goesOn(o),
    ...(replaces
      ? [
          `WHAT IS LOST: everything that was written to it after ${taken}, and what is written until the app has the old data.`,
          `Only this database changes. Others on the same server and the app's version stay as they are: if its tables have changed since ${taken}, deploy again afterwards, so that its migrations run.`,
        ]
      : []),
    ...(o.files === "too"
      ? [
          "The app's files go back to the same time after it, and have an approval of their own, asked for next. Without both approvals nothing is changed. If the database's restore fails, the files stay as they are.",
        ]
      : o.files === "stay" && course !== "over"
        ? [
            `The app's files stay as they are now, so the old data may name files that are gone or have another content. With \`--files\` they go back to the same time too; \`opscrew restore ${backup.id} --only files${flags}\` does that later.`,
          ]
        : []),
    ...(keepsFirst(course) ? [`The way back: ${wayBackLine(provider, facts, flags)}`] : []),
    ...(older === undefined ? [] : [older]),
    ...(replaces && course !== "give" ? [awayLine(o, o.chosen, o.loads)] : []),
    ...((replaces || course === "open") && live.back && o.chosen.way === "beside"
      ? [
          "What the app had stays on the server until the app answers on the old data. If it answered before and doesn't within two minutes then, OpsCrew puts it back by itself, and what was written to the database in those minutes is lost. If it doesn't, and OpsCrew couldn't tell whether it answered before, OpsCrew keeps both and says how to go on. Otherwise, also where OpsCrew can't ask the app at its address, what the app had goes from the server then.",
        ]
      : []),
    ...(loads(course)
      ? [
          o.reused
            ? `It copies the data from the throwaway database server ${o.copyId}, which an earlier run made, and deletes that server at the end.${o.kind === "postgres" ? ` What runs by itself in the database (jobs of pg_cron, a subscription) has gone on in it since. To have it made anew instead, delete it in ${managedCloudName(provider)}'s console and run this command again.` : ""} Price: ${priceText(provider, facts)}`
            : `It makes the throwaway database server ${o.copyId} from ${o.point ? "that time" : "the snapshot"}, ${facts.copy === undefined ? "as large as the app's own" : `a ${facts.copy.size} with a disk as large as the app's own`}, copies the data from it and deletes it. It has no public address. Price: ${priceText(provider, facts)} Making it often takes 15 to 60 minutes, longer with much data.`,
          ...(o.login === undefined
            ? []
            : [
                `It reads the copy and loads the data with ${o.login}. The app's own login isn't changed.`,
              ]),
          runsItself(o.kind),
        ]
      : course !== "over" && o.login !== undefined
        ? [`It works in the database with ${o.login}. The app's own login isn't changed.`]
        : []),
    ...(o.leftovers.length === 0
      ? []
      : loads(course)
        ? [
            `It first deletes ${listText(o.leftovers.map(named))}, which an earlier restore left. If a restore runs now on another computer, this stops it.`,
          ]
        : [
            `It deletes ${listText(o.leftovers.map((one) => (one.kind === "login" ? named(one) : `the throwaway database server ${named(one)}`)))}.`,
          ]),
    ...(course === "over"
      ? []
      : [
          "Don't deploy until it has ended: OpsCrew looks that no deploy runs, but can't keep one from starting. The app's workers and scheduled jobs aren't stopped: as the app itself, they lose their connections when the data changes, and a job that runs at that moment can fail.",
          `It runs from here, so keep this computer on and the terminal or AI app open. ${o.canStop ? STOPS[course] : ""}After any stop, \`${again}\` goes on, and \`opscrew restore --undo${flags}\` puts back what the app had where it is still there. Until one of them has ended it, the throwaway server costs money.`,
        ]),
    o.signIn,
  ];
}
