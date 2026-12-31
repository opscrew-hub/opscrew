/**
 * `status`'s snapshot section (024 US5 #2): the newest data snapshot of the environment, scheduled
 * ones included, with its time and result, and with the schedule on, each server whose last
 * scheduled snapshot, or its copy off the server, failed, read from `.snapshots/scheduled.log`:
 * the snapshot's id once it was taken, then what the off-server copy said. Read-only.
 */
import { swarmScheduleStackName } from "@opscrew/connector-portainer";
import { readOwnSwarmScheduleStatus, swarmRunGoesOn } from "@opscrew/connector-ssh-host";
import {
  errorText,
  isUserFacingError,
  listText,
  plural,
  redactOutput,
  upperFirst,
} from "@opscrew/core";
import {
  DRILLS_LOG,
  portainerSnapshotsVolume,
  portainerSwarmScheduleParts,
  portainerSwarmScheduleRefusal,
  portainerTarget,
  SCHEDULED_LOG,
  scheduledFailed,
  scheduledLog,
  scheduleHours,
} from "@opscrew/iac-templates";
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
import { everyText } from "../snapshot/schedule";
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

/** A service's newest scheduled copy on a Docker Swarm in Portainer, where each has its own. */
export interface ScheduledCopy {
  service: string;
  /** Absent when there is none yet; `age` in words: `5 hours`, absent when it is dated in the future. */
  last?: { id: string; taken: string; age?: string };
  /** What is wrong: that it is late, stopped or dated in the future, with what to look at. */
  warnings?: string[];
}

/** What `status` read of the snapshots. */
export interface SnapshotStatus {
  /** The newest snapshot; absent when there is none. */
  last?: SnapshotEntry;
  /** With the schedule on a Docker Swarm in Portainer: each service it copies, in the plan's order. */
  scheduledCopies?: ScheduledCopy[];
  /** That the schedule's own stack isn't in the user's Portainer, and what puts it there. */
  scheduleMissing?: string;
  /** Why there are none where `opscrew snapshot` can't take one. */
  none?: string;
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
  let swarm: Pick<SnapshotStatus, "scheduledCopies" | "scheduleMissing" | "none"> = {};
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
    if (portainerTarget(run.plan.target).swarm === true) {
      swarm = await portainerSwarmCopies(run, place, mergeListings(places));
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
    ...swarm,
    scheduledFailures,
    ...(offsite === "off" ? {} : { offsite }),
    ...(partly === undefined ? {} : { partly }),
  };
  return { status, ...(drillLog === undefined ? {} : { drillLog }) };
}

/** How far ahead of this computer's clock a copy's date may be: two clocks are never quite the same. */
const CLOCK_TOLERANCE_MS = 5 * 60_000;

/** How long ago in words: `40 minutes`, `5 hours`, `16 days`. */
function ageText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 120) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? plural(hours, "hour") : plural(Math.floor(hours / 24), "day");
}

/**
 * The scheduled copies on a Docker Swarm in Portainer: every service has a loop of its own there, so
 * one that fails shows in no other's snapshot. Each one's newest copy among `entries`, with a warning
 * when it is older than two slots, when there is none one slot after its loop's service was made, and
 * when that service is scaled to 0. A copy dated in the future tells no age, so it stands for no
 * newer one, and has a warning of its own.
 */
async function portainerSwarmCopies(
  { plan, deps, flags }: SnapshotRun,
  { client }: PortainerPlace,
  entries: readonly SnapshotEntry[],
): Promise<Pick<SnapshotStatus, "scheduledCopies" | "scheduleMissing" | "none">> {
  const parts = portainerSwarmScheduleParts(plan);
  if (parts.length === 0 || portainerSwarmScheduleRefusal(scheduled(plan)) !== undefined) {
    return {
      none: "OpsCrew can't copy this app's data on a Docker Swarm in Portainer, so back it up yourself.",
    };
  }
  const schedule = snapshotScheduleOf(plan);
  if (schedule === undefined) {
    return { none: `\`opscrew snapshot schedule on${flags}\` schedules them.` };
  }
  const { environmentId } = portainerTarget(plan.target);
  const stack = swarmScheduleStackName(plan.app.name);
  // What Portainer doesn't tell is no reason to warn.
  const [stacks, services] = await Promise.all([
    client?.listStacks(environmentId).catch(() => undefined),
    client?.listSwarmServices(environmentId).catch(() => undefined),
  ]);
  const missing = stacks !== undefined && !stacks.some(({ name }) => name.toLowerCase() === stack);
  const now = deps.clock.now().getTime();
  const slot = scheduleHours(schedule.every) * 3_600_000;
  const every = everyText(schedule.every);
  const scheduledCopies = parts.map((part): ScheduledCopy => {
    const copies = entries
      .filter(({ services: copied }) =>
        copied.some(({ name, state }) => name === part.name && state === "copied"),
      )
      .sort(newestFirst);
    const ahead = ({ taken }: SnapshotEntry) => Date.parse(taken) > now + CLOCK_TOLERANCE_MS;
    const future = copies.find(ahead);
    const dated = copies.find((copy) => !ahead(copy));
    const last = dated ?? future;
    const age = dated === undefined ? undefined : now - Date.parse(dated.taken);
    const loop = `${stack}_snapshot-${part.name}`;
    const service = services?.find(({ name }) => name === loop);
    const created = service?.createdAt;
    const look = `The log of the service ${loop} in your Portainer says why.`;
    const warnings: string[] = [];
    if (missing) {
      // Said once, for all of them.
    } else if (services !== undefined && service === undefined) {
      warnings.push(
        `nothing copies ${part.name} yet: run \`opscrew provision${flags}\` to add it to the scheduled snapshots.`,
      );
    } else if (service?.replicas === 0) {
      warnings.push(
        `nothing copies ${part.name} now: its scheduled snapshots are stopped (the service ${loop} is scaled to 0), as while a copy is restored by hand. Once that is done, \`docker service scale ${loop}=1\` on the Swarm's manager starts them again.`,
      );
    } else if (age !== undefined && age > 2 * slot) {
      warnings.push(
        `the newest copy of ${part.name} is ${ageText(age)} old, though the schedule is ${every}. ${look}`,
      );
    } else if (last === undefined && created !== undefined && now - Date.parse(created) > slot) {
      warnings.push(
        `there is no copy of ${part.name}, though its scheduled copies (${every}) started on ${formatUtc(created)}. ${look}`,
      );
    }
    if (future !== undefined) {
      warnings.push(
        `the copy ${future.id} of ${part.name} is dated in the future (${formatUtc(future.taken)}), so the data node's clock was wrong when it was made, or this computer's is now. Check both clocks. Once ${part.name} has a copy with the right date, delete the folder ${future.id} from the volume ${portainerSnapshotsVolume(plan)} on that node.`,
      );
    }
    return {
      service: part.name,
      ...(last === undefined
        ? {}
        : {
            last: {
              id: last.id,
              taken: last.taken,
              ...(age === undefined ? {} : { age: ageText(age) }),
            },
          }),
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  });
  return {
    scheduledCopies,
    ...(missing
      ? {
          scheduleMissing: `the scheduled snapshots' stack ${stack} isn't in your Portainer, so nothing is copied: run \`opscrew provision${flags}\` to deploy it.`,
        }
      : {}),
  };
}

/** `plan` with scheduled snapshots on, as `opscrew snapshot schedule on` checks it. */
function scheduled(plan: DeployPlan): DeployPlan {
  return { ...plan, snapshots: { schedule: {}, ...plan.snapshots } };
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
  const { last, scheduledCopies: copies = [] } = status;
  return [
    ...copies.map(({ service, last: copy }) =>
      copy === undefined
        ? `Last copy of ${service}: none yet.`
        : `Last copy of ${service}: ${copy.id}, ${formatUtc(copy.taken)}${copy.age === undefined ? "" : `, ${copy.age} old`}, in your Portainer.`,
    ),
    ...(copies.length > 0
      ? []
      : last !== undefined
        ? [
            `Last snapshot: ${last.id}, ${KIND_WORDS[last.kind]}, ${formatUtc(last.taken)}, ${resultText(last)}, ${last.where}${last.offsite ? ", copied off the server" : ""}.`,
          ]
        : [
            status.none === undefined
              ? `Snapshots: none yet; \`opscrew snapshot${flags}\` takes one.`
              : `Snapshots: none. ${upperFirst(status.none)}`,
          ]),
    ...[status.scheduleMissing, ...copies.flatMap(({ warnings = [] }) => warnings)]
      .filter((warning) => warning !== undefined)
      .map((warning) => `Warning: ${warning}`),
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
