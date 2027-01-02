/**
 * What a restore drill tells the user, the same on every target (029 plan.md 19., research R19,
 * R27): the three outcomes told apart in plain words, a skip that is never a failure, what the
 * drill proves where it ran, and one line per step.
 */
import { listText, plural, upperFirst } from "@opscrew/core";
import {
  DRILL_LIMIT_SECONDS,
  DRILLS_LOG,
  type DrillRecord,
  drillName,
} from "@opscrew/iac-templates";
import { sizeText } from "../retarget/texts";
import { drillCommandText } from "./drill-core";
import type { DrillReport } from "./types";

/** Where a drill ran: research R27's rows. */
export type DrillTarget = "server" | "swarm" | "computer" | "portainer" | "hosting" | "cluster";

/** What to do on a server or this computer about a copy that could not be made or started. */
const LOOK_AT_IT = (flags: string, id: string | undefined) =>
  `Run \`${drillCommandText(flags, { ...(id === undefined ? {} : { id }), keep: true })}\` to look at the copy's restore.log in its folder.`;

/** What to do in a Portainer or on a hosting account about a copy that could not be made. */
const FIX_IT = (flags: string, id: string | undefined) =>
  `Fix the cause, then run \`${drillCommandText(flags, id === undefined ? {} : { id })}\` again.`;

/** Where a server's or this computer's drills leave their lines. */
const IN_ITS_LOG = () => `each drill's line is in ${DRILLS_LOG} in the app's folder`;

/** What to do on a server or this computer about a copy that could not be removed. */
const REMOVE_IT = (flags: string) =>
  `its copy could not be removed: run \`${drillCommandText(flags, { remove: true })}\``;

/** What a drill's words say on each target (research R27's rows), read by the report and status. */
export const DRILL_TARGET_WORDS: Record<
  DrillTarget,
  {
    /** What a drill proves there, for the app `app`, using the health record if present. */
    proves: (app: string, health?: DrillRecord["health"]) => string;
    /** Where its scheduled drills' lines are, for the warning that none ran. */
    logged: (flags: string) => string;
    /** That its copy could not be removed, and what to do. */
    notRemoved: (flags: string) => string;
    /** What to do after a copy that could not be made or started: the drill of `id` again. */
    failedHint: (flags: string, id: string | undefined) => string;
    /** Only its databases are restored, and no app starts on them. */
    databasesOnly?: true;
    /** That its copy wasn't cut off from the network, where that isn't OpsCrew's own doing. */
    notCutOff?: string;
  }
> = {
  server: {
    proves: (app, health) =>
      `the snapshot restored into a throwaway ${drillName(app)} Compose project on the server, and the app started on it with no internet and without the production .env${appCheck(health)}; nothing of it had a public route`,
    logged: IN_ITS_LOG,
    notRemoved: REMOVE_IT,
    failedHint: LOOK_AT_IT,
  },
  swarm: {
    proves: () =>
      "each database's dump loads into a throwaway server of its own with no network, and holds its tables; the app itself wasn't started",
    logged: IN_ITS_LOG,
    notRemoved: (flags) =>
      `its copy could not be removed: the next \`${drillCommandText(flags)}\` removes it first`,
    failedHint: FIX_IT,
    databasesOnly: true,
  },
  computer: {
    proves: (app, health) =>
      `the snapshot restored into a throwaway ${drillName(app)} Compose project on this computer, and the app started on it with no internet and without the production .env${appCheck(health)}; nothing of it had a route`,
    logged: IN_ITS_LOG,
    notRemoved: REMOVE_IT,
    failedHint: LOOK_AT_IT,
  },
  portainer: {
    proves: (app, health) =>
      `the snapshot restored into a throwaway opscrew-${drillName(app)} stack in your Portainer, and the app started on it with no internet and without the production values${appCheck(health, "its health read through the Docker proxy")}; nothing of it had a public route`,
    logged: () =>
      "each scheduled one's line is in the log of its drill-<service> container in your Portainer",
    notRemoved: (flags) =>
      `its copy could not be removed: the next \`${drillCommandText(flags)}\` removes it first`,
    failedHint: FIX_IT,
  },
  hosting: {
    proves: () =>
      "the database's dump loaded into the account's drill database and holds its tables; the app itself wasn't started",
    logged: (flags) => `\`opscrew logs${flags}\` shows the agent's lines`,
    notRemoved: () => "the drill database could not be emptied: the next drill empties it first",
    failedHint: FIX_IT,
  },
  cluster: {
    proves: () =>
      "each database's dump loads into a throwaway server in your cluster that could reach nothing, and holds its tables; the app itself wasn't started",
    logged: () => "each scheduled one's line is in the log of its drill-dump Job in your cluster",
    notRemoved: (flags) =>
      `its copy could not be removed: run \`${drillCommandText(flags, { remove: true })}\``,
    failedHint: FIX_IT,
    databasesOnly: true,
    notCutOff:
      "The drill ended before it opened the data: its pod could still reach something on the network after a minute. Your cluster doesn't enforce network policies, or a policy of yours lets that pod out. So the snapshot wasn't tested. Turn the enforcement on (your cluster's network plugin says how), then run the drill again.",
  },
};

/** What did not restore on a hosting account, by the agent's fixed word (its tables aside). */
export const HOSTING_NOT_RESTORED: Readonly<Record<string, string>> = {
  dump: "its dump is empty or not a valid gzip file",
  database: "its dump did not load into the drill database",
  files: "its copy of the shared files is not a valid archive",
};

/** Why a drill was skipped, by the script's reason. */
const SKIPPED: Record<string, string> = {
  locked: "a deploy, a snapshot or a restore was running",
  rotation: "a credential rotation holds the app",
  disk: "the disk has less free space than the snapshot's size and 1 GiB and 10% of the disk",
  memory: "the machine has less free memory than the copy's memory limits add up to",
};

/** What the drill's command and flags are, for the hints. */
export interface DrillWords {
  id?: string;
  /** ` [--app <key>] [--env <env>]`. */
  flags: string;
  /** Restored services of the stop-only kinds, which keep production's logins in the copy. */
  ownLogins: readonly string[];
  /** Where it ran: `--keep` is named only where a copy can be kept (a server, this computer). */
  target?: DrillTarget;
  /** The app's image, when the plan doesn't name its registry and OpsCrew worked its address out. */
  guessedImage?: string;
}

/** The app's health in words, from the record's `health`. */
function healthWords(health: DrillRecord["health"]): string {
  if (health === undefined) return "";
  switch (health.state) {
    case "healthy":
      return ` in ${plural(health.seconds, "second")}`;
    case "running":
      return ` (it has no health check: it was still running after ${plural(health.seconds, "second")})`;
    case "stopped":
      return " (it stopped)";
    default:
      return ` (still ${health.state} after ${plural(health.seconds, "second")})`;
  }
}

/** The check observed by a drill, when its record includes one. */
function appCheck(
  health: DrillRecord["health"],
  passed = "checked by its own health check",
): string {
  if (health?.state === "running") return healthWords(health);
  return health?.state === "healthy" ? `, ${passed}` : "";
}

/** The record's outcome in plain words, with what to do next (research R19). */
export function drillSummary(record: DrillRecord, o: DrillWords): string {
  const snapshot = o.id === undefined ? "The snapshot" : `The snapshot ${o.id}`;
  const id = o.id === undefined ? {} : { id: o.id };
  const reason = record.reason ?? "";
  switch (record.result) {
    case "healthy": {
      if (DRILL_TARGET_WORDS[o.target ?? "server"].databasesOnly === true)
        return `${snapshot} restored, and its databases hold their tables.`;
      const state = record.health?.state === "healthy" ? "became healthy" : "started";
      return `${snapshot} restored, and the app ${state} on it${healthWords(record.health)}, with no internet and without your production .env.`;
    }
    case "unhealthy": {
      const logins =
        o.ownLogins.length === 0
          ? ""
          : ` ${listText(o.ownLogins)} ${o.ownLogins.length === 1 ? "keeps" : "keep"} production's logins in the copy, so the copy can't sign in to ${o.ownLogins.length === 1 ? "it" : "them"}.`;
      return `${snapshot} restored, but the app did not become healthy on it${healthWords(record.health)} with no internet and without your production values. The backup itself is fine: add the app's test values to .env.preview, or accept this result.${logins}`;
    }
    case "not-restored": {
      const table = record.tables.find((entry) => entry.service === reason);
      const what =
        table === undefined
          ? `${reason} did not restore`
          : table.count === 0
            ? `${reason} holds no table once restored`
            : `${reason} did not answer once restored`;
      return `${snapshot} did not restore: ${what}. The backup is bad: take a new snapshot now with \`opscrew snapshot${o.flags}\`.`;
    }
    case "skipped":
      return `The drill was skipped: ${SKIPPED[reason] ?? reason}. Nothing was changed; run \`${drillCommandText(o.flags, id)}\` again later.`;
    case "failed":
      switch (reason) {
        case "gone":
          return `That snapshot's version of the app is gone: its image is not on the machine, and its login could not pull it. Run \`${drillCommandText(o.flags, { ...id, allowOtherVersion: true })}\` to drill the snapshot with today's version.${o.guessedImage === undefined ? "" : ` OpsCrew looked for ${o.guessedImage}: if your GitLab's registry has another address, set cicd.registryHost in the plan to it instead, then run the drill again.`}`;
        case "network":
          return (
            DRILL_TARGET_WORDS[o.target ?? "server"].notCutOff ??
            "The copy's network was not cut off from the internet, or one of its ports was published, so OpsCrew removed it at once, before any data went in."
          );
        case "unproved":
          return "The drill ended before it opened the data: nothing could prove that its pod reaches nothing. The pod beside it, which has the network, didn't start on the same node or reached no address either. So the snapshot wasn't tested. Look at whether the cluster has room for one more small pod, then run the drill again.";
        case "timeout":
          return `The drill ran past its ${DRILL_LIMIT_SECONDS / 60}-minute limit, so OpsCrew stopped it and removed the copy.`;
        case "leftovers":
          if (o.target === "swarm") {
            return `OpsCrew could not remove what an earlier drill left, so it started no new one: ${DRILL_TARGET_WORDS.swarm.notRemoved(o.flags)}.`;
          }
          return `OpsCrew could not remove what an earlier drill left, so it started no new one. Run \`${drillCommandText(o.flags, { remove: true })}\`, then the drill again.`;
        case "stopped":
          return "The drill was stopped before it ended, and its copy removed.";
        default:
          if (record.companion !== undefined) {
            return `The companion ${record.companion} did not start or did not get healthy on the restored data, so the app was not started and the drill failed. Check its log and its settings: the copy has no internet and none of your production values, so what it needs goes in .env.preview; a database's folder copied while it runs may not open again (storage.volumes[].snapshot: "stopped" copies it with the database stopped). ${DRILL_TARGET_WORDS[o.target ?? "server"].failedHint(o.flags, o.id)}`;
          }
          return `The copy could not be made or started (${reason}), so the drill proves nothing either way. ${DRILL_TARGET_WORDS[o.target ?? "server"].failedHint(o.flags, o.id)}`;
      }
  }
}

/** One line per step of the drill's record (research R18), for the reporter. */
export function drillSteps(record: DrillRecord, partWords: (name: string) => string): string[] {
  const health = record.health;
  return [
    ...(record.cleaned ? ["Removed what an earlier drill left"] : []),
    ...record.parts.map(
      (part) =>
        `Restored ${partWords(part.name)}, ${sizeText(part.size)}, in ${plural(part.seconds, "second")}`,
    ),
    ...(health === undefined
      ? []
      : [`Started the app on it: ${health.state}${healthWords(health)}`]),
    ...record.tables.map((table) =>
      table.count === undefined
        ? `${upperFirst(table.service)} did not answer`
        : `${upperFirst(table.service)} holds ${plural(table.count, "table")}`,
    ),
  ];
}

/** The report of `record` on `target` ({@link DrillReport}). */
export function drillReport(
  record: DrillRecord,
  o: DrillWords & { where: string; target: DrillTarget; app: string },
): DrillReport {
  return {
    ...(record.id === undefined ? {} : { id: record.id }),
    where: o.where,
    outcome: record.result,
    summary: drillSummary(record, o),
    proves: DRILL_TARGET_WORDS[o.target].proves(o.app, record.health),
    parts: record.parts,
    ...(record.health === undefined ? {} : { health: record.health }),
    tables: record.tables,
    ...(record.removal === undefined ? {} : { removal: record.removal }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.companion === undefined ? {} : { companion: record.companion }),
    ownLogins: [...o.ownLogins],
  };
}
