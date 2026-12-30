/**
 * `status`'s snapshot section (024 US5 #2): the newest data snapshot of the environment, scheduled
 * ones included, with its time and result, and with the schedule on, each server whose last
 * scheduled snapshot, or its copy off the server, failed, read from `.snapshots/scheduled.log`:
 * the snapshot's id once it was taken, then what the off-server copy said. Read-only.
 */
import { swarmScheduleStackName } from "@opscrew/connector-portainer";
import { readOwnSwarmScheduleStatus, swarmRunGoesOn } from "@opscrew/connector-ssh-host";
import { errorText, isUserFacingError, listText, redactOutput } from "@opscrew/core";
import { DRILLS_LOG, SCHEDULED_LOG, scheduledFailed, scheduledLog } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, onOneServer, snapshotScheduleOf } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { isOwnSwarmPlan } from "../own/swarm";
import { connectOwnServer } from "../shared/own-server";
import { dataServers, type ScriptHost, serverHost } from "../snapshot/hosts";
import {
  hostListing,
  KIND_WORDS,
  mergeListings,
  newestFirst,
  type PlaceListing,
  portainerPlaceListing,
} from "../snapshot/list";
import { offsiteText } from "../snapshot/offsite";
import {
  deploysText,
  type PortainerPlace,
  partlyChanged,
  portainerPlace,
  readStopped,
  stackContainers,
} from "../snapshot/portainer";
import { type SnapshotRun, snapshotTarget } from "../snapshot/run";
import { AboutSchema, SERVER_SNAPSHOTS } from "../snapshot/store";
import {
  endCommandText,
  halfRestoredParts,
  leftStopped,
  swarmServicesText,
} from "../snapshot/swarm";
import type { SnapshotEntry, SnapshotServices } from "../snapshot/types";

/** A scheduled snapshot on a server that failed, or whose copy off the server failed. */
export interface ScheduledFailure {
  /** Where it failed, in words: `on the app's server`. */
  where: string;
  /** When its log was last written (ISO). */
  at: string;
  /** The snapshot's id when it was taken and only its off-server copy failed. */
  id?: string;
  /** What it said last, redacted. */
  said: string;
}

/** What `status` read of the snapshots. */
export interface SnapshotStatus {
  /** The newest snapshot; absent when there is none. */
  last?: SnapshotEntry;
  /** The servers whose last scheduled snapshot, or its off-server copy, failed. */
  scheduledFailures: ScheduledFailure[];
  /**
   * Where the copies off the server go, in words and with no secret (`offsiteText`); absent when
   * the copy is off.
   */
  offsite?: string;
  /**
   * In the user's Portainer and on their own Docker Swarm: what a restore left partly changed, and the
   * way back (#571); on the Swarm also what a snapshot that was cut off left stopped.
   */
  partly?: string;
}

/** The lines the probe prints after the listing. */
const AT = "scheduled-at";
const SAID = "scheduled-said";
const RUNNING = "scheduled-running";
const DRILL = "drill-last";

/** The app's start lock, which a snapshot being taken holds (`switch.ts`). */
const START_LOCK = ".start.lock";

/**
 * After the listing, when a scheduled snapshot ran: its log's time and lines, and whether a
 * snapshot is being taken now (a `.partial` folder while the start lock is held; one left by a
 * run that stopped is stale), whose log is not finished yet.
 */
const SCHEDULED_PROBE = [
  `if [ -f ${SCHEDULED_LOG} ]; then`,
  `echo "${AT} $(stat -c %Y ${SCHEDULED_LOG})";`,
  `sed 's/^/${SAID} /' ${SCHEDULED_LOG};`,
  `for d in ${SERVER_SNAPSHOTS}/*.partial; do if [ -d "$d" ]; then flock -n ${START_LOCK} true || echo ${RUNNING}; break; fi; done;`,
  "fi",
].join(" ");

/**
 * After the listing on the app's server, for `status`'s drill lines (029), read in the same
 * connection: the last line of its restore drills' log that ran (not a skip, so a string of skips
 * doesn't hide how long ago a drill last ran), then its last line (a skip's reason).
 */
const DRILL_PROBE = `if [ -f ${DRILLS_LOG} ]; then grep -aE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z (manual|scheduled) (healthy|unhealthy|not-restored|failed) ' ${DRILLS_LOG} | tail -n 1 | sed 's/^/${DRILL} /'; tail -n 1 ${DRILLS_LOG} | sed 's/^/${DRILL} /'; fi`;

/** The drills' log lines the probe printed in `stdout`, oldest first; `""` without one. */
function drillLogOf(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .filter((each) => each.startsWith(`${DRILL} `))
    .map((each) => each.slice(DRILL.length + 1))
    .join("\n");
}

/**
 * The failure the probe's lines in `stdout` show on `host`, if its last scheduled run failed: by
 * the scheduled check's reading of the log and rule (`scheduledLog`, `scheduledFailed`), unless a
 * snapshot is being taken.
 */
function failureOn(
  run: SnapshotRun,
  host: ScriptHost,
  stdout: string,
): ScheduledFailure | undefined {
  const lines = stdout.split(/\r?\n/);
  const seconds = Number(lines.find((line) => line.startsWith(`${AT} `))?.slice(AT.length + 1));
  if (!Number.isFinite(seconds) || lines.includes(RUNNING)) return undefined;
  const { id, skipped, after } = scheduledLog(
    lines.filter((line) => line.startsWith(`${SAID} `)).map((line) => line.slice(SAID.length + 1)),
  );
  if (
    !scheduledFailed({
      ...(id === undefined ? {} : { id }),
      ...(skipped ? { skipped } : {}),
      after: after.length,
    })
  ) {
    return undefined;
  }
  // What its copy off the server said after the id, or else the last line.
  const masked = redactOutput(after.join("\n"), run.deps.redactor.redact).split("\n");
  const said = (id === undefined ? masked.slice(-1) : masked).map((line) => line.trim());
  return {
    where: host.where,
    at: new Date(seconds * 1000).toISOString(),
    ...(id === undefined ? {} : { id }),
    said: said.join(" ").slice(0, 300),
  };
}

/**
 * The newest snapshot of `run`'s environment and, with the schedule on, the servers whose last
 * scheduled run failed ({@link SnapshotStatus}): on each server with data through its
 * `snapshot.sh`, or in the user's Portainer (whose scheduled parts that failed are in the snapshot
 * itself). On one server with data on the app's server, also its drills' log's last line that ran
 * and its last line (`drillLog`, `""` without one), so the drill lines open no second connection.
 */
async function readSnapshotStatus(
  run: SnapshotRun,
): Promise<{ status: SnapshotStatus; drillLog?: string }> {
  const places: PlaceListing[] = [];
  const scheduledFailures: ScheduledFailure[] = [];
  let drillLog: string | undefined;
  let partly: string | undefined;
  if (isOwnSwarmPlan(run.plan)) {
    const remoteFn = run.services.remote;
    const session = await connectOwnServer(run.deps, {
      ...(remoteFn === undefined
        ? {}
        : { services: { remote: (conn: { host: string }) => remoteFn(conn.host) } }),
    });
    const read = await readOwnSwarmScheduleStatus(session.remote, run.plan.app.name);
    const entries: SnapshotEntry[] = read.snapshots
      .map((line) => {
        try {
          const parsed = AboutSchema.safeParse(JSON.parse(line));
          return parsed.success ? parsed.data : undefined;
        } catch {
          return undefined;
        }
      })
      .filter((a) => a !== undefined)
      .map((about) => ({
        id: about.id,
        kind: about.kind,
        taken: about.taken,
        version: about.version,
        where: "on your Docker Swarm",
        offsite: false,
        services: about.services.map((svc) => ({
          name: svc.name,
          kind: svc.kind,
          state:
            "failed" in svc
              ? ("failed" as const)
              : "skipped" in svc
                ? ("skipped" as const)
                : ("copied" as const),
          ...("size" in svc ? { size: svc.size } : {}),
        })),
      }))
      .sort(newestFirst);
    const [last] = entries;
    const offsite = offsiteText(run.plan);
    const nowIso = run.deps.clock.now().toISOString();
    if (snapshotScheduleOf(run.plan) !== undefined) {
      if (!read.timerActive) {
        scheduledFailures.push({
          where: "on your Docker Swarm (systemd timer inactive)",
          at: nowIso,
          said: `opscrew-swarm-snapshot-${run.plan.app.name}.timer is not active`,
        });
      }
      if (read.serviceResult !== "" && read.serviceResult !== "success") {
        scheduledFailures.push({
          where: "on your Docker Swarm (scheduled snapshot service failed)",
          at: nowIso,
          said: `opscrew-swarm-snapshot-${run.plan.app.name}.service last run result: ${read.serviceResult}`,
        });
      }
    }
    if (run.plan.snapshots?.drills?.schedule !== undefined) {
      if (!read.drillTimerActive) {
        scheduledFailures.push({
          where: "on your Docker Swarm (restore drill timer inactive)",
          at: nowIso,
          said: `opscrew-swarm-drill-${run.plan.app.name}.timer is not active`,
        });
      }
      if (read.drillServiceResult !== "" && read.drillServiceResult !== "success") {
        scheduledFailures.push({
          where: "on your Docker Swarm (scheduled restore drill service failed)",
          at: nowIso,
          said: `opscrew-swarm-drill-${run.plan.app.name}.service last run result: ${read.drillServiceResult}`,
        });
      }
    }
    const half = await halfRestoredParts(session.remote, run.plan.app.name);
    const stopped = await leftStopped(session.remote, run.plan.app.name);
    partly =
      half !== undefined
        ? swarmPartlyText(
            run,
            half,
            entries,
            await swarmRunGoesOn(session.remote, run.plan.app.name),
          )
        : stopped !== undefined
          ? swarmStoppedText(stopped, run.flags)
          : undefined;
    const status: SnapshotStatus = {
      ...(last === undefined ? {} : { last }),
      scheduledFailures,
      ...(offsite === "off" ? {} : { offsite }),
      ...(partly === undefined ? {} : { partly }),
    };
    return { status, drillLog: read.drillLog };
  }
  if (snapshotTarget(run) === "portainer") {
    const place = await portainerPlace(run);
    places.push(await portainerPlaceListing(place));
    partly = await partlyText(run, place);
    if (
      run.plan.target.provider === "portainer" &&
      run.plan.target.swarm === true &&
      snapshotScheduleOf(run.plan) !== undefined &&
      place.client !== undefined
    ) {
      const stacks = await place.client
        .listStacks(place.environmentId ?? run.plan.target.environmentId)
        .catch(() => []);
      const schedName = swarmScheduleStackName(run.plan.app.name);
      if (!stacks.some((s) => s.name.toLowerCase() === schedName)) {
        scheduledFailures.push({
          where: `in your Portainer (schedule stack ${schedName} is not deployed)`,
          at: run.deps.clock.now().toISOString(),
          said: `Run \`opscrew provision${run.flags}\` to deploy ${schedName}.`,
        });
      }
    }
  } else {
    const scheduled = snapshotScheduleOf(run.plan) !== undefined;
    for (const server of dataServers(run.plan)) {
      const host = await serverHost(run, server);
      const drills = server === APP_SERVER && onOneServer(run.plan.target.provider);
      const probes = [...(scheduled ? [SCHEDULED_PROBE] : []), ...(drills ? [DRILL_PROBE] : [])];
      const place = await hostListing(run, host, {
        ...(probes.length === 0 ? {} : { probe: probes.join("; ") }),
        what: "read the snapshots",
      });
      places.push(place);
      const failure = scheduled ? failureOn(run, host, place.stdout) : undefined;
      if (failure !== undefined) scheduledFailures.push(failure);
      if (drills) drillLog = drillLogOf(place.stdout);
    }
  }
  const [last] = mergeListings(places).sort(newestFirst);
  const offsite = offsiteText(run.plan);
  const status = {
    ...(last === undefined ? {} : { last }),
    scheduledFailures,
    ...(offsite === "off" ? {} : { offsite }),
    ...(partly === undefined ? {} : { partly }),
  };
  return { status, ...(drillLog === undefined ? {} : { drillLog }) };
}

/**
 * What an unfinished restore on the user's own Docker Swarm left half changed (`half`, none when its
 * record names no part), and the restore that finishes it: with the newest of `entries` that holds a
 * copy of all of it. While that restore or a command of it still `runs`, how to end one that hangs.
 */
function swarmPartlyText(
  { plan, flags }: SnapshotRun,
  half: readonly string[],
  entries: readonly SnapshotEntry[],
  runs: boolean,
): string {
  const whole = entries.find(({ services }) =>
    half.every((name) =>
      services.some((service) => service.name === name && service.state === "copied"),
    ),
  );
  const what = half.length === 0 ? "the app's data" : listText(half);
  const finish = `run \`opscrew restore ${whole?.id ?? "<id>"}${flags}\` to finish it; the app starts again then.`;
  const unfinished = `A restore of ${what} hasn't finished, so that data may be half changed: the app stays stopped, and no deploy or snapshot starts it.`;
  return runs
    ? `${unfinished} The restore, or a command of it whose connection was lost, still runs, so wait until it has ended.${endCommandText(plan, half)} If \`opscrew status${flags}\` then still says that the restore hasn't finished, ${finish}`
    : `${unfinished} No restore runs now, so ${finish}`;
}

/** What a run on the user's own Docker Swarm that was cut off left stopped, and what starts it. */
function swarmStoppedText(services: readonly string[], flags: string): string {
  const one = services.length === 1;
  return `A snapshot or a restore was cut off, so ${swarmServicesText(services)} ${one ? "is" : "are"} still stopped, with ${one ? "its" : "their"} data whole. Run \`opscrew snapshot${flags}\`: it starts ${one ? "it" : "them"} again first, then takes a snapshot.`;
}

/**
 * What a restore in the user's Portainer left partly changed, with the commands that put it back;
 * or, after a cut, that only the mark on the data still says so.
 */
async function partlyText(run: SnapshotRun, place: PortainerPlace): Promise<string | undefined> {
  const { parts, services, marked } = await readStopped(place, await stackContainers(place));
  if (parts.size > 0) {
    const { what, commands, older, keep } = partlyChanged(run, parts, services);
    return `${what}. Run ${commands} to put that data back. ${older} ${keep} ${await deploysText(place)}`;
  }
  return marked
    ? `The app's data is no longer partly changed, but its mark still keeps the next deploy from starting. \`opscrew restart${run.flags}\` removes the mark.`
    : undefined;
}

/** A snapshot's result: every part copied, or which failed or were left out. */
function resultText(entry: SnapshotEntry): string {
  const named = (state: string) =>
    entry.services.filter((service) => service.state === state).map((service) => service.name);
  const failed = named("failed");
  const skipped = named("skipped");
  const parts = [
    ...(failed.length === 0 ? [] : [`the copy of ${listText(failed)} failed`]),
    ...(skipped.length === 0 ? [] : [`${listText(skipped)} left out`]),
  ];
  return parts.length === 0 ? "every part copied" : parts.join(", ");
}

/** `text` ending with a full stop. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** The section's lines of `status`, redacted by the caller. */
export function snapshotStatusLines(status: SnapshotStatus, flags: string): string[] {
  const { last } = status;
  return [
    last === undefined
      ? `Snapshots: none yet; \`opscrew snapshot${flags}\` takes one.`
      : `Last snapshot: ${last.id}, ${KIND_WORDS[last.kind]}, ${formatUtc(last.taken)}, ${resultText(last)}, ${last.where}${last.offsite ? ", copied off the server" : ""}.`,
    ...(status.partly === undefined ? [] : [status.partly]),
    ...(status.offsite === undefined ? [] : [`Copies off the server: ${status.offsite}.`]),
    ...status.scheduledFailures.map((failure) => {
      const what =
        failure.id === undefined
          ? `The last scheduled snapshot ${failure.where}`
          : `The off-server copy of the scheduled snapshot ${failure.id} ${failure.where}`;
      const said = failure.said === "" ? "." : `: ${sentence(failure.said)}`;
      return `${what} failed at ${formatUtc(failure.at)}${said} Its output is in ${SCHEDULED_LOG} in the app's folder there.`;
    }),
  ];
}

/**
 * {@link readSnapshotStatus}'s lines with data to snapshot on a server or in Portainer, and a note
 * instead when they cannot be read; none otherwise (this computer among them, which takes no
 * scheduled snapshot: `opscrew snapshot list` lists its snapshots there). `drillLog` holds the app's
 * server's drills' log's last line that ran and its last line, when they were read.
 */
export async function snapshotStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: SnapshotServices,
): Promise<{ lines: string[]; snapshot?: SnapshotStatus; drillLog?: string }> {
  if (plan.target.provider === "localhost" || dataServers(plan).length === 0) return { lines: [] };
  const environment = deps.paths.environment;
  const flags = await commandFlags(deps.paths.root, environment, deps.paths.app);
  const run: SnapshotRun = { deps, plan, environment, flags, services };
  try {
    const { status: snapshot, drillLog } = await readSnapshotStatus(run);
    return {
      lines: snapshotStatusLines(snapshot, flags).map((line) => deps.redactor.redact(line)),
      snapshot,
      ...(drillLog === undefined ? {} : { drillLog }),
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { lines: [deps.redactor.redact(`Snapshots: ${errorText(error)}`)] };
  }
}
