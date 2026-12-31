// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose/Swarm and shell syntax, not JS templates.
/**
 * Docker Swarm snapshots, schedules, and ADR 0034 restore drills (Feature 113, T11309, FR-11309..11311).
 *
 * Security & crash-safety invariants:
 * - Never sets `attachable: true` on the stack's `internal` overlay network.
 * - Online dumps execute inside the running backing-service task on `dataNodeId` (Own Swarm /
 *   manual) or in a separate static non-Git `dataNodeId`-pinned stack joining `<stack>_internal`
 *   as an external overlay network (Portainer Swarm scheduled snapshots).
 * - Database passwords NEVER appear on any command line (uses `PGPASSWORD`, `MYSQL_PWD`,
 *   `REDISCLI_AUTH`, and mode-600 `/tmp/opscrew-mongo.yaml`, matching server snapshots).
 * - Portainer Swarm scheduled snapshot/drill stacks NEVER hold `PORTAINER_API_KEY`, NEVER mount
 *   `/var/run/docker.sock`, and NEVER publish ports. Any schedule that would require stopping a
 *   service stays refused on Portainer Swarm.
 * - Own Swarm stop-only snapshots acquire `.swarm.lock` and `.snapshots/.held`, scale affected
 *   services to `replicas: 0` (never `docker stop`), persist recorded replica counts in the single
 *   canonical `.snapshots/.swarm-scale` format before scaling down, fail closed on unreadable
 *   counts or wait timeouts, verify every service scaled back before clearing the record/hold, and
 *   never overwrite an existing recovery record.
 * - Scheduled ADR 0034 drills actually restore the latest snapshot into an isolated throwaway copy
 *   with no external network, verify database counts / archive integrity, and remove the throwaway
 *   copy on exit.
 */
import {
  listText,
  OpsCrewError,
  SWARM_COMMAND_LOCK,
  SWARM_COMMAND_WAIT_SECONDS,
  SWARM_HOLD_STALE_SECONDS,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import {
  type DeployPlan,
  type PlanService,
  snapshotScheduleOf,
  storageVolumeKey,
  storageVolumesCopied,
  storageVolumesOf,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { enabledServices, serviceImageRef } from "../catalog";
import { DRILL_NO_DATABASE, DRILL_RECORD_PREFIX } from "../drill/record";
import { drillScheduleHours } from "../drill/script";
import { IMAGES } from "../pins";
import {
  type PortainerSnapshotPart,
  portainerSnapshotParts,
  SNAPSHOTS_VOLUME,
} from "../portainer-target/snapshots";
import { portainerServiceEnvironment, portainerStackName } from "../portainer-target/stack";
import { appStopGraceSeconds } from "../python/server";
import { FILES_VOLUME, SQLITE_VOLUME } from "../runtime";
import { COMPANION_FOLDERS_SERVICE, companionFolders } from "../runtime/companion-folders";
import { companionsInOrder, companionsMounting } from "../runtime/companions";
import { composeLiteral, serviceLogging, shellQuote } from "../runtime/services";
import { processServices, processStopSeconds } from "../workflow/shared";
import {
  DATABASES,
  DRAGONFLY_SAVE,
  databaseCount,
  databaseRestore,
  dragonflySave,
  onlineCopy,
  SNAPSHOT_GENERATIONS,
  type SnapshotPart,
  scheduleHours,
  snapshotParts,
} from "../workflow/snapshots";

/** Stack name suffix for Portainer Swarm's static non-Git scheduled snapshot & drill stack. */
export const SWARM_SNAPSHOT_SCHEDULE_SUFFIX = "-snapshots";

/** Stack name suffix for Swarm's isolated ADR 0034 manual restore-drill stack. */
export const SWARM_DRILL_STACK_SUFFIX = "-drill";

/** Canonical marker line identifying an OpsCrew-managed static Portainer Swarm schedule stack. */
export const SWARM_SCHEDULE_MANAGED_MARKER = "# OpsCrew-Managed: swarm-snapshot-schedule";

/**
 * Canonical filename of the crash-safe Swarm scale-to-0 record (B3): shared by BOTH the
 * TypeScript snapshot/restore commands and the Own Swarm scheduled shell script so either side
 * can recover an interrupted run left by the other.
 */
export const SWARM_SCALE_RECORD_FILE = ".swarm-scale";

/** Parsed contents of the canonical `.swarm-scale` recovery file. */
export interface SwarmScaleRecordData {
  version: 1;
  stack: string;
  clusterId: string;
  dataNodeId: string;
  recordedAt: string;
  reason: "snapshot" | "restore";
  /**
   * Lifecycle state (R1): `"scaled"` for a normal in-flight scale-down (safe to scale back on
   * recovery), `"partial-restore"` when a volume was modified and extraction/deletion failed
   * (MUST NEVER be scaled back automatically by a snapshot or timer — only a completed restore
   * may clear it).
   */
  status?: "scaled" | "partial-restore";
  /**
   * Volume/part names left partially modified after a failed restore (S1). Services stay at `0`
   * until EVERY listed volume has been restored cleanly.
   */
  partialVolumes?: string[];
  services: Record<string, number>;
}

const SCALE_SERVICE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SCALE_STACK_RE = /^opscrew-[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Formats a Swarm scale-to-0 record in the single canonical line format shared by TypeScript and
 * POSIX shell (`# key=value` metadata headers followed by `service=N` lines in the order the services
 * start again, a database before what needs it).
 */
export function formatSwarmScaleRecord(record: SwarmScaleRecordData): string {
  const entries = Object.entries(record.services);
  if (entries.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "Swarm scale record must list at least one service.");
  }
  const partials = [...new Set(record.partialVolumes ?? [])].sort();
  for (const vol of partials) {
    if (!SCALE_SERVICE_RE.test(vol)) {
      throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm partial volume name "${vol}".`);
    }
  }
  const lines = [
    "# version=1",
    `# stack=${record.stack}`,
    `# cluster=${record.clusterId}`,
    `# node=${record.dataNodeId}`,
    `# reason=${record.reason}`,
    ...(record.status === "partial-restore" ? ["# status=partial-restore"] : []),
    ...(partials.length > 0 ? [`# partial-volumes=${partials.join(",")}`] : []),
    `# recorded=${record.recordedAt}`,
  ];
  for (const [service, replicas] of entries) {
    if (
      !SCALE_SERVICE_RE.test(service) ||
      !Number.isInteger(replicas) ||
      replicas < 0 ||
      replicas > 50
    ) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Invalid Swarm scale record entry "${service}=${replicas}".`,
      );
    }
    lines.push(`${service}=${replicas}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Parses the canonical `.swarm-scale` format written by either TypeScript or `swarm-snapshot.sh`.
 * Throws `OpsCrewError("PHASE_PRECONDITION")` on malformed or empty records so recovery fails
 * closed instead of guessing counts.
 */
export function parseSwarmScaleRecord(
  text: string,
  fallback?: Partial<Omit<SwarmScaleRecordData, "version" | "services">>,
): SwarmScaleRecordData {
  const meta: Record<string, string> = {};
  const services: Record<string, number> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (line.startsWith("#")) {
      const body = line.slice(1).trim();
      const eq = body.indexOf("=");
      if (eq > 0) meta[body.slice(0, eq).trim()] = body.slice(eq + 1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Swarm scale record contains an invalid line: "${line}".`,
      );
    }
    const service = line.slice(0, eq).trim();
    const rawCount = line.slice(eq + 1).trim();
    if (!SCALE_SERVICE_RE.test(service) || !/^[0-9]+$/.test(rawCount)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Swarm scale record contains an invalid entry: "${line}".`,
      );
    }
    const count = Number.parseInt(rawCount, 10);
    if (!Number.isInteger(count) || count < 0 || count > 50) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Swarm scale record has out-of-range replica count for "${service}": ${rawCount}.`,
      );
    }
    services[service] = count;
  }
  if (Object.keys(services).length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Swarm scale record lists no services; refuse to proceed automatically.",
    );
  }
  const stack = meta.stack ?? fallback?.stack ?? "";
  if (!SCALE_STACK_RE.test(stack)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm scale record has invalid stack "${stack}".`,
    );
  }
  const clusterId = meta.cluster ?? fallback?.clusterId ?? "";
  const dataNodeId = meta.node ?? fallback?.dataNodeId ?? "";
  if (clusterId === "" || dataNodeId === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Swarm scale record is missing cluster or dataNodeId metadata.",
    );
  }
  const rawReason = meta.reason ?? fallback?.reason ?? "snapshot";
  if (rawReason !== "snapshot" && rawReason !== "restore") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm scale record has invalid reason "${rawReason}".`,
    );
  }
  const rawStatus = meta.status;
  if (rawStatus !== undefined && rawStatus !== "scaled" && rawStatus !== "partial-restore") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm scale record has invalid status "${rawStatus}".`,
    );
  }
  const rawPartials = meta["partial-volumes"];
  let partialVolumes: string[] | undefined;
  if (rawPartials !== undefined && rawPartials !== "") {
    partialVolumes = rawPartials
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    for (const vol of partialVolumes) {
      if (!SCALE_SERVICE_RE.test(vol)) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Swarm scale record has invalid partial volume "${vol}".`,
        );
      }
    }
  }
  return {
    version: 1,
    stack,
    clusterId,
    dataNodeId,
    recordedAt: meta.recorded ?? fallback?.recordedAt ?? new Date(0).toISOString(),
    reason: rawReason,
    ...(rawStatus === undefined ? {} : { status: rawStatus }),
    ...(partialVolumes !== undefined && partialVolumes.length > 0 ? { partialVolumes } : {}),
    services,
  };
}

/** Name of Swarm's isolated manual restore-drill stack (`opscrew-<app>-drill`). */
export function swarmDrillStackName(app: string): string {
  return `opscrew-${app}${SWARM_DRILL_STACK_SUFFIX}`;
}

/**
 * Returns the reasons a scheduled snapshot on Portainer Swarm would have to stop a service, or
 * empty when the schedule only needs online database/cache dumps (FR-11311).
 */
export function portainerSwarmScheduleStopReasons(plan: DeployPlan): string[] {
  if (plan.target.provider !== "portainer" || plan.target.swarm !== true) return [];
  if (plan.snapshots?.schedule === undefined) return [];
  const reasons: string[] = [];
  const scheduleStop = plan.snapshots.schedule.stop ?? [];
  if (scheduleStop.length > 0) {
    reasons.push(`snapshots.schedule.stop (${listText(scheduleStop)})`);
  }
  const deployStop = plan.deploy.snapshotStop ?? [];
  if (deployStop.length > 0) {
    reasons.push(`deploy.snapshotStop (${listText(deployStop)})`);
  }
  if (plan.storage?.sqlite !== undefined) {
    reasons.push("SQLite (storage.sqlite)");
  }
  // Without a choice of its own, the kept folder stops the app on a Swarm; `live` stops nothing.
  const files = plan.storage?.files;
  if (files !== undefined && files.snapshot !== "none" && files.snapshot !== "live") {
    reasons.push("local files (storage.files)");
  }
  const stoppedVols = storageVolumesCopied(plan, "stopped").map((v) => v.name);
  if (stoppedVols.length > 0) {
    reasons.push(`stopped volumes (${listText(stoppedVols)})`);
  }
  return reasons;
}

/**
 * Plain-English refusal when a Portainer Swarm plan enables `snapshots.schedule` with any
 * stop-required data (SQLite, files, `snapshotStop`, `snapshots.schedule.stop`, or
 * `storage.volumes[].snapshot: "stopped"`) or with nothing the schedule can copy, or `undefined`
 * when allowed (FR-11311). `fix` is part of a sentence: {@link portainerSwarmScheduleHint} is one.
 */
export function portainerSwarmScheduleRefusal(
  plan: DeployPlan,
): { problem: string; fix: string } | undefined {
  const reasons = portainerSwarmScheduleStopReasons(plan);
  if (reasons.length === 0) {
    const { target, snapshots } = plan;
    if (target.provider !== "portainer" || target.swarm !== true) return undefined;
    if (snapshots?.schedule === undefined || portainerSwarmScheduleParts(plan).length > 0) {
      return undefined;
    }
    return {
      problem:
        "scheduled snapshots (snapshots.schedule) on a Portainer Swarm for this app: no service of it can be copied while it runs, so they would copy nothing",
      fix: "remove snapshots.schedule and back the app's data up yourself on the Swarm's data node (or move the app to your own Docker Swarm over SSH or a Portainer without Swarm, which snapshot it)",
    };
  }
  return {
    problem: `scheduled snapshots (snapshots.schedule) on a Portainer Swarm with ${listText(reasons)}: the scheduled snapshot stack runs without a Docker socket or Portainer API token, so it cannot stop or scale services`,
    fix: "remove snapshots.schedule (or deploy to your own Docker Swarm over SSH or a standalone Portainer if you need stop-only snapshots)",
  };
}

/** What to change for {@link portainerSwarmScheduleRefusal}'s `fix`, as a sentence of its own. */
export function portainerSwarmScheduleHint(refusal: { fix: string }): string {
  return `${upperFirst(refusal.fix)}.`;
}

/**
 * Secret-safe shell command to run an online dump of `part` inside its running backing-service
 * task container on `dataNodeId` writing the dump stream to stdout. Reuses the shared `DATABASES` /
 * `onlineCopy` definitions (R8), including MySQL/MariaDB `CHARACTER_SET` + `--max-allowed-packet`
 * and PostgreSQL feature 047 `logins: separate` (`--role=app`). Passwords NEVER appear on argv (B6).
 */
export function swarmOnlineExecDumpCommand(part: SnapshotPart): string | undefined {
  const shared = onlineCopy(part, "-", "127.0.0.1");
  if (shared !== undefined) {
    if (part.kind === "mongodb") {
      return `umask 077 && trap 'rm -f /tmp/opscrew-mongo.yaml' EXIT && ${shared}`;
    }
    return shared;
  }
  if (part.kind === "dragonfly") {
    const saved = `/data/${DRAGONFLY_SAVE}.rdb`;
    return `${dragonflySave("127.0.0.1")} && cat ${saved} && rm -f ${saved}`;
  }
  return undefined;
}

/**
 * Secret-safe shell command to restore an online dump of `part` from stdin inside its running
 * backing-service task container (or isolated drill container). Reuses the shared `DATABASES` /
 * `databaseRestore` definitions (R8), including feature 047 `logins: separate` and feature 045
 * PostgreSQL extensions. Passwords NEVER appear on argv (B6).
 */
export function swarmOnlineExecRestoreCommand(part: SnapshotPart): string | undefined {
  if (
    part.kind !== "postgres" &&
    part.kind !== "mysql" &&
    part.kind !== "mariadb" &&
    part.kind !== "mongodb"
  ) {
    return undefined;
  }
  const login = DATABASES[part.kind].login;
  const restore = databaseRestore(
    part as SnapshotPart & { kind: "postgres" | "mysql" | "mariadb" | "mongodb" },
    "127.0.0.1",
    "-",
  );
  if (part.kind === "mongodb") {
    return `umask 077 && trap 'rm -f /tmp/opscrew-mongo.yaml' EXIT && ${login} && ${restore}`;
  }
  return `${login} && ${restore}`;
}

/**
 * Secret-safe table/collection count query executed inside a running database container on
 * `127.0.0.1` for ADR 0034 restore-drill verification. Reuses shared `databaseCount` (R8).
 */
export function swarmOnlineExecCountCommand(part: SnapshotPart): string | undefined {
  return databaseCount(part, "127.0.0.1");
}

/**
 * Environment flags passed to an ephemeral `--network none` drill container for `part` (R5).
 * Expects shell variable `$_drill_pw` to hold a random per-drill password.
 */
export function swarmDrillContainerInitEnv(part: SnapshotPart): string | undefined {
  switch (part.kind) {
    case "postgres":
      return '-e POSTGRES_USER=app -e POSTGRES_DB=app -e "POSTGRES_PASSWORD=$_drill_pw"';
    case "mysql":
      return '-e MYSQL_DATABASE=app -e "MYSQL_ROOT_PASSWORD=$_drill_pw"';
    case "mariadb":
      return '-e MARIADB_DATABASE=app -e "MARIADB_ROOT_PASSWORD=$_drill_pw"';
    case "mongodb":
      return '-e MONGO_INITDB_ROOT_USERNAME=app -e "MONGO_INITDB_ROOT_PASSWORD=$_drill_pw"';
    default:
      return undefined;
  }
}

/**
 * Readiness probe executed inside an ephemeral `--network none` drill container before restoring
 * (R5), shared by both `swarm-drill.sh` and manual `opscrew restore --drill` on Own Swarm.
 */
export function swarmDrillReadinessCommand(part: SnapshotPart): string | undefined {
  switch (part.kind) {
    case "postgres":
      return "pg_isready -q -h 127.0.0.1 -U app -d app";
    case "mysql":
      return 'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD" && mysqladmin -h 127.0.0.1 -u root ping >/dev/null';
    case "mariadb":
      return 'export MYSQL_PWD="$MARIADB_ROOT_PASSWORD" && mariadb-admin -h 127.0.0.1 -u root ping >/dev/null';
    case "mongodb":
      return 'mongosh --quiet --eval "db.runCommand({ ping: 1 }).ok" >/dev/null';
    default:
      return undefined;
  }
}

/**
 * Shell snippet to run an isolated, ephemeral local database instance inside the Portainer Swarm
 * `drill-<part>` container (on `/scratch` with `drill_isolated` internal network), restore `$dump`,
 * verify table/collection count, and shut down + clean `/scratch` (B2).
 */
function ephemeralLocalDrillCommand(part: SnapshotPart): string | undefined {
  // The server stops however the drill ends: one left running would keep the next drill's from
  // starting. PostgreSQL's starts and stops by its own command; each other one runs beside the rest.
  const beside = (server: string) =>
    `{ ${server} >/dev/null 2>&1 & } && _pid=$! && trap 'kill "$_pid" 2>/dev/null; wait "$_pid" 2>/dev/null' EXIT`;
  const ready = (ask: string) =>
    `tries=0 && until ${ask} >/dev/null 2>&1; do tries=$((tries+1)); [ "$tries" -lt 40 ] || exit 1; sleep 1; done`;
  switch (part.kind) {
    case "postgres":
      return [
        'count=""',
        "rm -rf /scratch/pgdata && mkdir -p /scratch/pgdata && chown -R postgres:postgres /scratch/pgdata",
        'trap \'su -s /bin/sh postgres -c "pg_ctl -D /scratch/pgdata -m fast stop" >/dev/null 2>&1\' EXIT',
        "su -s /bin/sh postgres -c \"initdb -D /scratch/pgdata --auth=trust >/dev/null && pg_ctl -D /scratch/pgdata -o '-c listen_addresses=127.0.0.1 -k /tmp' -w start >/dev/null\"",
        'su -s /bin/sh postgres -c "createuser -h 127.0.0.1 -s app >/dev/null 2>&1 || true; createdb -h 127.0.0.1 -O app app >/dev/null"',
        'pg_restore -h 127.0.0.1 -U app -d app --no-owner --single-transaction "$dump" >/dev/null',
        "count=\"$(psql -X -q -At -h 127.0.0.1 -U app -d app -c \"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')\")\"",
        'case "$count" in ""|*[!0-9]*) false ;; *) [ "$count" -gt 0 ] ;; esac',
      ].join(" && ");
    case "mysql":
    case "mariadb": {
      const daemon = part.kind === "mysql" ? "mysqld" : "mariadbd";
      const client = part.kind === "mysql" ? "mysql" : "mariadb";
      const admin = part.kind === "mysql" ? "mysqladmin" : "mariadb-admin";
      return [
        'count=""',
        "rm -rf /scratch/db && mkdir -p /scratch/db && chown -R mysql:mysql /scratch/db",
        `{ ${daemon} --initialize-insecure --datadir=/scratch/db --user=mysql >/dev/null 2>&1 || mariadb-install-db --datadir=/scratch/db --user=mysql >/dev/null 2>&1; }`,
        beside(
          `${daemon} --datadir=/scratch/db --user=mysql --bind-address=127.0.0.1 --socket=/tmp/drill.sock --skip-networking=0`,
        ),
        ready(`${admin} --socket=/tmp/drill.sock -u root ping`),
        `${client} --socket=/tmp/drill.sock -u root -e "CREATE DATABASE app" && ${client} --socket=/tmp/drill.sock -u root app < "$dump"`,
        `count="$(${client} --socket=/tmp/drill.sock -u root -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'app'")"`,
        'case "$count" in ""|*[!0-9]*) false ;; *) [ "$count" -gt 0 ] ;; esac',
      ].join(" && ");
    }
    case "mongodb":
      return [
        'count=""',
        "rm -rf /scratch/mongo && mkdir -p /scratch/mongo",
        beside(
          "mongod --dbpath /scratch/mongo --bind_ip 127.0.0.1 --port 27017 --logpath /tmp/mongod.log",
        ),
        ready('mongosh --quiet --eval "db.runCommand({ ping: 1 }).ok"'),
        'mongorestore --host 127.0.0.1 --nsInclude="app.*" --archive="$dump" --gzip >/dev/null',
        'count="$(mongosh --quiet --eval \'print(db.getSiblingDB("app").getCollectionNames().length)\')"',
        'case "$count" in ""|*[!0-9]*) false ;; *) [ "$count" -gt 0 ] ;; esac',
      ].join(" && ");
    default:
      return undefined;
  }
}

/**
 * What the scheduled snapshots of a Docker Swarm in Portainer copy of `plan`: each service copied
 * while it runs. The app's folders have no service, so none is copied: `design` names those.
 */
export function portainerSwarmScheduleParts(
  plan: DeployPlan,
): (PortainerSnapshotPart & { service: PlanService })[] {
  return portainerSnapshotParts(plan).flatMap(({ service, ...part }) =>
    service === undefined ? [] : [{ ...part, service }],
  );
}

/** Rendered static non-Git Portainer Swarm schedule/drill stack (no Docker socket, no Portainer key). */
export interface RenderedSwarmScheduleStack {
  stackName: string;
  compose: string;
  sha256: string;
  /** Database/cache service names covered by the scheduled stack. */
  parts: string[];
  /** Database service names covered by the scheduled ADR 0034 drill, if enabled. */
  drillParts: string[];
  /**
   * The app stack's volumes its services mount, by Docker's names: provision creates those that
   * don't exist yet as the app stack's, since Docker would make them without its label.
   */
  appVolumes: string[];
}

/**
 * A schedule's loops run no server, so an image's own health check (Dragonfly's) would fail and have
 * the Swarm restart the loop, which copies at each start, every two minutes.
 */
const NO_HEALTHCHECK = { disable: true };

/**
 * How long a scheduled copy that failed waits for its next try: provision installs the schedule
 * before the app's first deploy, whose services it can't reach yet, and a slot may be a week long.
 */
const SCHEDULE_RETRY_SECONDS = 15 * 60;

function pinnedDeploy(dataNodeId: string, memoryMb: number) {
  return {
    replicas: 1,
    placement: { constraints: [`node.id == ${dataNodeId}`] },
    restart_policy: { condition: "on-failure", delay: "10s" },
    resources: { limits: { memory: `${memoryMb}M` } },
    update_config: { parallelism: 1, order: "stop-first" },
  };
}

/**
 * Renders the separate static (string-created, non-Git, non-webhook) `dataNodeId`-pinned Portainer
 * Swarm stack `opscrew-<app>-snapshots` for scheduled snapshots and optional ADR 0034 restore
 * drills (FR-11311).
 *
 * Security guarantees:
 * - Holds NO `PORTAINER_API_KEY`, NO Docker socket, and NO published ports.
 * - Joins `<stack>_internal` as an `external: true` overlay network (no `attachable: true` needed).
 * - Scheduled drills start an ephemeral database inside the container on `drill_isolated`
 *   (`internal: true`), restore `<stack>_snapshots:ro`, verify table/collection counts, and clean
 *   `/scratch` on every run (B2).
 */
export function renderPortainerSwarmScheduleStack(
  plan: DeployPlan,
  options: { dataNodeId: string },
): RenderedSwarmScheduleStack {
  const refusal = portainerSwarmScheduleRefusal(plan);
  if (refusal !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", `OpsCrew refuses ${refusal.problem}.`, {
      hint: portainerSwarmScheduleHint(refusal),
    });
  }
  const schedule = snapshotScheduleOf(plan);
  if (schedule === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "snapshots.schedule is not enabled in this plan.",
      { hint: "Enable scheduled snapshots with `opscrew snapshot schedule on`." },
    );
  }
  const stack = portainerStackName(plan);
  const scheduleStack = `${stack}${SWARM_SNAPSHOT_SCHEDULE_SUFFIX}`;
  const everySeconds = scheduleHours(schedule.every) * 3600;
  const copied = portainerSwarmScheduleParts(plan);

  const services: Record<string, unknown> = {};
  const extraVolumes: Record<string, { name?: string; external?: true }> = {};
  const drillParts: string[] = [];

  for (const [index, part] of copied.entries()) {
    const svc = part.service;
    const env = portainerServiceEnvironment(plan, svc);
    // Dragonfly's copy is read from its data volume; the others come over the network.
    const mounts = part.kind === "dragonfly" ? part.mounts : [];
    for (const { volume } of mounts) {
      extraVolumes[volume] = { name: `${stack}_${volume}`, external: true };
    }
    const script = [
      "set -eu",
      `EVERY=${everySeconds}`,
      `KEEP=${schedule.keep}`,
      // What a copy of this part that was cut off left.
      `rm -rf /snapshots/*Z-${part.name}.partial`,
      // This part's copies, the newest first.
      `mine() { for each in $(ls -1d /snapshots/[0-9]*Z 2>/dev/null | sort -r); do if grep -qsF '"name":"${part.name}"' "$each/about.json"; then echo "$each"; fi; done; }`,
      // A restarted loop waits for the rest of the slot, so restarts don't push older copies out.
      'newest="$(mine | head -n 1)"',
      'if [ -n "$newest" ]; then',
      `  taken="$(sed -nE 's/.*"taken":"([0-9-]*)T([0-9:]*)Z".*/\\1 \\2/p' "$newest/about.json")"`,
      '  if [ -n "$taken" ] && taken="$(date -u -d "$taken" +%s 2>/dev/null)"; then',
      "    left=$((taken + EVERY - $(date +%s)))",
      // The clock was wrong when a copy is dated in the future.
      '    [ "$left" -le "$EVERY" ] || left="$EVERY"',
      '    [ "$left" -le 0 ] || sleep "$left"',
      "  fi",
      "fi",
      "while true; do",
      '  now="$(date +%s)"',
      // Each part's copy is a folder of its own, so each part has seconds of its own to name it by.
      ...(copied.length === 1
        ? []
        : [
            `  while [ $((now % ${copied.length})) -ne ${index} ]; do sleep 1; now="$(date +%s)"; done`,
          ]),
      '  id="$(date -u -d "@$now" +%Y%m%dT%H%M%SZ)"',
      `  dir="/snapshots/$id-${part.name}.partial"`,
      `  t="$dir/${part.file}.tmp"`,
      `  if mkdir -p "$dir" && (umask 077 && ${part.copy}) && [ -s "$t" ] && mv "$t" "$dir/${part.file}" &&`,
      `    size="$(stat -c %s "$dir/${part.file}")" &&`,
      `    printf '{"id":"%s","kind":"scheduled","taken":"%s","version":"","services":[{"name":"${part.name}","kind":"${part.kind}","file":"${part.file}","size":%s}]}\\n' "$id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$size" > "$dir/about.json" &&`,
      '    mv "$dir" "/snapshots/$id"; then',
      // Only this part's own copies: another part's aren't its to count or delete. The one just made
      // stays, also beside one whose name is in the future.
      "    kept=1",
      "    for each in $(mine); do",
      '      [ "$each" != "/snapshots/$id" ] || continue',
      "      kept=$((kept + 1))",
      '      [ "$kept" -le "$KEEP" ] || rm -rf "$each" || true',
      "    done",
      "  else",
      '    rm -rf "$dir" || true',
      `    echo ${shellQuote(`OpsCrew: the snapshot of ${part.name} failed; its output is above. Trying again in ${SCHEDULE_RETRY_SECONDS / 60} minutes.`)} >&2`,
      `    sleep ${SCHEDULE_RETRY_SECONDS}`,
      "    continue",
      "  fi",
      '  sleep "$EVERY"',
      "done",
    ].join("\n");

    services[`snapshot-${part.name}`] = {
      image: part.image,
      entrypoint: ["/bin/sh", "-c", composeLiteral(script)],
      ...(Object.keys(env).length > 0 ? { environment: env } : {}),
      volumes: [
        `${SNAPSHOTS_VOLUME}:/snapshots`,
        ...mounts.map(({ volume, target }) => `${volume}:${target}:ro`),
      ],
      networks: ["app_internal"],
      healthcheck: NO_HEALTHCHECK,
      cap_drop: ["ALL"],
      // Dragonfly writes its save for its own user alone; that volume is mounted read-only.
      ...(mounts.length === 0 ? {} : { cap_add: ["DAC_OVERRIDE"] }),
      logging: serviceLogging(),
      deploy: pinnedDeploy(options.dataNodeId, 256),
    };

    const drillSchedule = plan.snapshots?.drills?.schedule;
    const localDrill = ephemeralLocalDrillCommand(part);
    if (
      drillSchedule !== undefined &&
      databaseCount(part) !== undefined &&
      localDrill !== undefined
    ) {
      const drillEverySeconds = drillScheduleHours(drillSchedule) * 3600;
      const scratchVol = `${part.name}_drill`;
      extraVolumes[scratchVol] = {};
      drillParts.push(part.name);
      const drillScript = [
        "set -u",
        `EVERY=${drillEverySeconds}`,
        "while true; do",
        '  latest=""',
        "  for d in /snapshots/[0-9]*Z; do",
        `    if [ -f "$d/about.json" ] && [ -f "$d/${part.file}" ]; then latest="$d"; fi`,
        "  done",
        '  if [ -n "$latest" ]; then',
        `    dump="$latest/${part.file}"`,
        '    start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
        "    rm -rf /scratch/*",
        `    if [ -s "$dump" ] && (${localDrill}); then`,
        `      echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled healthy id=\${latest##*/} start=$start part=${part.name} cleaned=true"`,
        "    else",
        `      echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled failed id=\${latest##*/} start=$start part=${part.name} cleaned=true"`,
        "    fi",
        "    rm -rf /scratch/*",
        "  fi",
        '  sleep "$EVERY"',
        "done",
      ].join("\n");

      services[`drill-${part.name}`] = {
        image: part.image,
        entrypoint: ["/bin/sh", "-c", composeLiteral(drillScript)],
        volumes: [`${SNAPSHOTS_VOLUME}:/snapshots:ro`, `${scratchVol}:/scratch`],
        networks: ["drill_isolated"],
        healthcheck: NO_HEALTHCHECK,
        cap_drop: ["ALL"],
        // R2: ephemeral local DB init needs chown + su inside the isolated drill container. Then
        // root stops the server (KILL) and removes its folder (DAC_OVERRIDE), both the database
        // user's own, or the next drill couldn't start. The snapshots are mounted read-only.
        cap_add: ["CHOWN", "SETUID", "SETGID", "KILL", "DAC_OVERRIDE"],
        logging: serviceLogging(),
        deploy: pinnedDeploy(options.dataNodeId, Math.max(256, svc.memoryMb ?? 256)),
      };
    }
  }

  const volumes: Record<string, { name?: string; external?: true }> = {
    [SNAPSHOTS_VOLUME]: { name: `${stack}_${SNAPSHOTS_VOLUME}`, external: true },
    ...extraVolumes,
  };
  const document = {
    version: "3.8",
    services,
    networks: {
      app_internal: {
        name: `${stack}_internal`,
        external: true,
      },
      ...(drillParts.length > 0 ? { drill_isolated: { driver: "overlay", internal: true } } : {}),
    },
    volumes,
  };

  const header = [
    SWARM_SCHEDULE_MANAGED_MARKER,
    `# Generated by OpsCrew for ${scheduleStack} (Portainer Swarm static scheduled snapshots).`,
    "# Static non-Git stack pinned to dataNodeId; holds no Portainer API token and no Docker socket.",
  ].join("\n");
  const compose = `${header}\n${stringify(document, { lineWidth: 0, aliasDuplicateObjects: false })}`;
  return {
    stackName: scheduleStack,
    compose,
    sha256: sha256Hex(compose),
    parts: copied.map((part) => part.name),
    drillParts,
    appVolumes: Object.values(document.volumes).flatMap(({ name }) =>
      name === undefined ? [] : [name],
    ),
  };
}

/** Volume key in the Swarm stack `<stack>_<key>` for a stop-only snapshot part. */
export function swarmPartVolumeKey(part: SnapshotPart): string | undefined {
  if (part.kind === "sqlite") return SQLITE_VOLUME;
  if (part.kind === "files") return FILES_VOLUME;
  if (part.kind === "volume") return part.volumeKey ?? part.name;
  if (!part.online) return `${part.name}_data`;
  return undefined;
}

/** True for one of the app's own folders: SQLite's, the kept one, or one of `storage.volumes`. */
export function swarmFolderPart(part: SnapshotPart): boolean {
  return part.kind === "sqlite" || part.kind === "files" || part.kind === "volume";
}

/**
 * The stack's services that mount the folders of `parts`, in the order they stop, as on a single
 * server: the app, its workers and its cron, then the companions that mount one, each after those
 * that need it. They start again in the opposite order.
 */
export function swarmFolderServices(plan: DeployPlan, parts: readonly SnapshotPart[]): string[] {
  if (parts.length === 0) return [];
  const keys = parts.map(swarmPartVolumeKey);
  const volumes = storageVolumesOf(plan)
    .map((volume) => volume.name)
    .filter((name) => keys.includes(storageVolumeKey(name)));
  return [
    "app",
    ...processServices(plan),
    ...companionsMounting(plan, volumes)
      .map((companion) => companion.name)
      .reverse(),
    // It gives these folders their owner whenever they are empty, for as long as the stack runs.
    ...(companionFolders(plan).some(({ key }) => keys.includes(key))
      ? [COMPANION_FOLDERS_SERVICE]
      : []),
  ];
}

/**
 * What a restore of `parts` stops of the app's side, in order, as on a single server: the app, its
 * workers and its cron, then every companion, also one that mounts no folder, since it may write to a
 * database that goes back; and what gives the companions' folders their owner, for one of those.
 */
export function swarmRestoreServices(plan: DeployPlan, parts: readonly SnapshotPart[]): string[] {
  if (parts.length === 0) return [];
  return [
    ...new Set([
      "app",
      ...processServices(plan),
      ...companionsInOrder(plan)
        .map((companion) => companion.name)
        .reverse(),
      ...swarmFolderServices(plan, parts.filter(swarmFolderPart)),
    ]),
  ];
}

/** How long a companion that writes to a `stopped` folder gets to stop, as on a single server. */
export const SWARM_FOLDER_STOP_SECONDS = 120;

/** How long a snapshot or a restore waits for each service it scaled to 0, in seconds. */
export function swarmStopWaitSeconds(plan: DeployPlan): number {
  return (
    Math.max(SWARM_FOLDER_STOP_SECONDS, appStopGraceSeconds(plan), processStopSeconds(plan)) + 30
  );
}

/**
 * The scheduled script's lines, under the lock, that take the app: from an earlier scheduled snapshot
 * that was cut off (this one has the lock that one would keep), or one by hand, or a restore, that was
 * cut off; never from a rotation or a run that goes on, nor while a release command writes or a
 * command of a run by hand still runs, whose connection was lost. The unfinished snapshot of a run
 * that was cut off goes.
 */
function takeHoldLines(stack: string): string[] {
  return [
    'if [ -e "$HOLD_FILE" ]; then',
    '  _held_by="$(cat "$HOLD_FILE")"',
    '  case "$_held_by" in',
    "    scheduled-snapshot*) ;;",
    "    opscrew-swarm-scale-*)",
    '      _seen="$(stat -c %Y "$HOLD_FILE-alive" 2>/dev/null || echo 0)"',
    `      if [ "$(($(date +%s) - _seen))" -lt ${SWARM_HOLD_STALE_SECONDS} ]; then`,
    '        echo "A snapshot or a restore by hand is running; skipping scheduled snapshot" >&2',
    "        exit 7",
    "      fi ;;",
    '    *) echo "App is held by another operation; skipping scheduled snapshot" >&2; exit 7 ;;',
    "  esac",
    "fi",
    'if [ -f "$SCALE_RECORD" ] && grep -q "^# status=partial-restore$" "$SCALE_RECORD"; then',
    '  echo "A restore left the app\'s data half restored, so the app stays stopped and no snapshot is taken; run opscrew restore to finish it." >&2',
    "  exit 12",
    "fi",
    `_release="$(docker service ls --format '{{.Name}}' --filter "name=${stack}_release")"`,
    `if printf '%s\\n' "$_release" | grep -Fxq "${stack}_release"; then`,
    `  _tasks="$(docker service ps --format '{{.DesiredState}} {{.CurrentState}}' "${stack}_release")"`,
    "  if printf '%s\\n' \"$_tasks\" | grep -Eq '^(Running|Ready|Accepted) (New|Pending|Assigned|Accepted|Ready|Preparing|Starting|Running)( |$)'; then",
    '    echo "The release command of a deploy is running; skipping scheduled snapshot" >&2',
    "    exit 7",
    "  fi",
    "fi",
    `exec 7>"$(dirname "$LOCK_FILE")/${SWARM_COMMAND_LOCK}"`,
    `flock -w ${SWARM_COMMAND_WAIT_SECONDS} 7 || { echo "A command of a snapshot or a restore by hand still runs; skipping scheduled snapshot" >&2; exit 7; }`,
    "exec 7>&-",
    'printf "%s\\n" "$HOLDER" > "$HOLD_FILE.tmp.$$" && mv -f "$HOLD_FILE.tmp.$$" "$HOLD_FILE"',
    'rm -rf "$(dirname "$HOLD_FILE")"/[0-9]*T*Z.partial',
  ];
}

/**
 * The scheduled script's lines that take no snapshot, before anything stops, when less than 1 GiB or
 * 10% of the disk would stay free beside a copy of the folders `volumes`, as on a single server.
 */
function roomLines(volumes: readonly string[]): string[] {
  const mounts = volumes.map((volume) => `-v "${volume}:/size/${volume}:ro"`).join(" ");
  return [
    `set -- $(df -Pk "$(dirname "$HOLD_FILE")" | awk 'NR == 2 { print $2, $4 }')`,
    '[ "$#" -eq 2 ] || { echo "Could not read the free disk space" >&2; exit 13; }',
    "_data_kb=0",
    ...(volumes.length === 0
      ? []
      : [
          `_data_kb="$(docker run --rm --network none ${mounts} ${IMAGES.busybox.ref} du -sk /size | awk '{ print $1 }')"`,
          '[ -n "$_data_kb" ] || { echo "Could not read how much the folders hold" >&2; exit 13; }',
        ]),
    '_need_kb="$(($1 / 10))"',
    '[ "$_need_kb" -ge 1048576 ] || _need_kb=1048576',
    'if [ "$(($2 - _data_kb))" -lt "$_need_kb" ]; then',
    '  echo "Too little free disk space for a snapshot: $2 KiB are free, the folders hold $_data_kb KiB, and $_need_kb KiB (1 GiB and 10% of the disk) must stay free. Nothing was stopped." >&2',
    "  exit 13",
    "fi",
  ];
}

/**
 * The scheduled script's lines that take no snapshot when one of `volumes` isn't there: `docker run`
 * would make it, and its empty copy would count as the folder's.
 */
function volumeLines(volumes: readonly string[]): string[] {
  return volumes.map(
    (volume) =>
      `docker volume inspect "${volume}" >/dev/null 2>&1 || { echo "The volume ${volume} isn't on this node; run opscrew provision, which makes it. Nothing was stopped." >&2; exit 15; }`,
  );
}

/** The scheduled script's lines that fail when a container still mounts one of `volumes`. */
function aloneLines(volumes: readonly string[]): string[] {
  if (volumes.length === 0) return [];
  return [
    "  # Nothing outside the plan's list may write meanwhile: a service the plan no longer has, say.",
    `  for _vol in ${volumes.join(" ")}; do`,
    "    _tries=10",
    `    _users="$(docker ps --filter "volume=$_vol" --format '{{.Names}}')"`,
    '    while [ -n "$_users" ] && [ "$_tries" -gt 0 ]; do',
    "      _tries=$((_tries - 1))",
    "      sleep 1",
    `      _users="$(docker ps --filter "volume=$_vol" --format '{{.Names}}')"`,
    "    done",
    '    if [ -n "$_users" ]; then',
    '      echo "Still using $_vol after the plan\'s services stopped:" $_users "- not copied." >&2',
    "      exit 14",
    "    fi",
    "  done",
  ];
}

/** Rendered systemd units + runner scripts for Own Swarm scheduled snapshots & drills. */
export interface RenderedOwnSwarmSnapshotUnits {
  serviceName: string;
  timerName: string;
  scriptPath: string;
  script: string;
  serviceUnit: string;
  timerUnit: string;
  drill?: {
    serviceName: string;
    timerName: string;
    scriptPath: string;
    script: string;
    serviceUnit: string;
    timerUnit: string;
  };
}

function systemdOnCalendar(every: string): string {
  if (every === "daily") return "daily";
  if (every === "weekly") return "weekly";
  const hours = scheduleHours(every);
  return `*-*-* 00/${hours}:00:00`;
}

/**
 * Renders the hash-approved systemd service, timer, and runner script installed on `dataNodeId`
 * (manager) for Own Swarm scheduled snapshots and optional ADR 0034 restore drills (FR-11311).
 */
export function renderOwnSwarmSnapshotUnits(
  plan: DeployPlan,
  options: { clusterId: string; dataNodeId: string },
): RenderedOwnSwarmSnapshotUnits {
  const schedule = snapshotScheduleOf(plan);
  if (schedule === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "snapshots.schedule is not enabled in this plan.",
      { hint: "Enable scheduled snapshots with `opscrew snapshot schedule on`." },
    );
  }
  const app = plan.app.name;
  const stack = `opscrew-${app}`;
  const appRoot = `/srv/apps/${app}`;
  const serviceName = `opscrew-swarm-snapshot-${app}.service`;
  const timerName = `opscrew-swarm-snapshot-${app}.timer`;
  const scriptPath = `${appRoot}/swarm-snapshot.sh`;
  const scaleRecordPath = `${appRoot}/.snapshots/${SWARM_SCALE_RECORD_FILE}`;
  const lockFile = `${appRoot}/.swarm.lock`;
  const holdFile = `${appRoot}/.snapshots/.held`;

  const allParts = snapshotParts(plan);
  const onlineParts = allParts.filter(
    (part) => part.online && swarmOnlineExecDumpCommand(part) !== undefined,
  );
  const stop = schedule.stop ?? [];
  const folders = allParts.filter(swarmFolderPart);
  const liveParts = folders.filter((part) => part.online);
  const stopParts = allParts.filter(
    (part) => !part.online && (swarmFolderPart(part) || stop.includes(part.name)),
  );
  const stopOnlyParts = stopParts.filter((part) => !swarmFolderPart(part));
  const volumeOf = (part: SnapshotPart) => `${stack}_${swarmPartVolumeKey(part)}`;
  // The app's side first, then what it uses.
  const uniqueStop = [
    ...new Set([
      ...swarmFolderServices(
        plan,
        folders.filter((part) => !part.online),
      ),
      ...stop,
    ]),
  ];

  // A copy's image tells a restore whether its files fit the version that runs then.
  const imageLines = (part: SnapshotPart) =>
    swarmFolderPart(part)
      ? ['  _image=""']
      : [
          `  _image=",\\"image\\":\\"$(docker service inspect --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' "${stack}_${part.name}")\\""`,
          // Only a service's own files hold its logins, of the rotation this file names (T2514).
          ...(part.online
            ? []
            : [
                `  _image="$_image$(awk -v s="${part.name}" '$1 == s && $2 ~ /^[1-9][0-9]*$/ { g = $2 } END { if (g != "") print ",\\"generation\\":" g }' "${appRoot}/${SNAPSHOT_GENERATIONS}" 2>/dev/null || true)"`,
              ]),
        ];

  // Fail closed when any expected online container is absent (B2).
  const onlineLines = onlineParts.flatMap((part) => {
    const cmd = swarmOnlineExecDumpCommand(part);
    if (cmd === undefined) return [];
    return [
      `  _cid="$(docker ps -q --filter "label=com.docker.stack.namespace=${stack}" --filter "label=com.docker.swarm.service.name=${stack}_${part.name}" --filter "status=running" | head -n 1)"`,
      `  if [ -z "$_cid" ]; then`,
      `    echo "Expected running container for ${stack}_${part.name} was not found on dataNodeId." >&2`,
      `    exit 4`,
      `  fi`,
      `  docker exec "$_cid" sh -c ${shellQuote(cmd)} > "$_dir/${part.file}.tmp"`,
      `  [ -s "$_dir/${part.file}.tmp" ] || { echo "Empty dump for ${part.name}" >&2; exit 4; }`,
      `  mv -f "$_dir/${part.file}.tmp" "$_dir/${part.file}"`,
      `  _sz="$(stat -c %s "$_dir/${part.file}")"`,
      ...imageLines(part),
      `  _services_json="\${_services_json}\${_sep}{\\"name\\":\\"${part.name}\\",\\"kind\\":\\"${part.kind}\\",\\"file\\":\\"${part.file}\\",\\"size\\":\${_sz}\${_image}}"`,
      `  _sep=","`,
    ];
  });

  // Archive EVERY volume into $_dir/<file> with integrity check + atomic mv (B2, L1).
  const archiveLines = (part: SnapshotPart): string[] => {
    const volKey = swarmPartVolumeKey(part);
    if (volKey === undefined) return [];
    const tarFlags = part.file.endsWith(".gz") || part.file.endsWith(".tgz") ? "-czf" : "-cf";
    const verifyFlags = part.file.endsWith(".gz") || part.file.endsWith(".tgz") ? "-tzf" : "-tf";
    return [
      `  docker run --rm --network none -v "${stack}_${volKey}:/data:ro" -v "$_dir:/out" ${IMAGES.busybox.ref} sh -c 'set -eu; umask 077; tar -C /data ${tarFlags} "/out/${part.file}.tmp" .; tar ${verifyFlags} "/out/${part.file}.tmp" >/dev/null; mv -f "/out/${part.file}.tmp" "/out/${part.file}"'`,
      `  _sz="$(stat -c %s "$_dir/${part.file}")"`,
      ...imageLines(part),
      `  _services_json="\${_services_json}\${_sep}{\\"name\\":\\"${part.name}\\",\\"kind\\":\\"${part.kind}\\",\\"file\\":\\"${part.file}\\",\\"size\\":\${_sz}\${_image}}"`,
      `  _sep=","`,
    ];
  };

  const script = [
    "#!/bin/sh",
    "set -eu",
    "# Dumps hold the app's data: root's alone, those of an earlier version of this script too",
    "umask 077",
    `STACK_NAME="${stack}"`,
    `CLUSTER_ID="${options.clusterId}"`,
    `DATA_NODE_ID="${options.dataNodeId}"`,
    `LOCK_FILE="${lockFile}"`,
    `HOLD_FILE="${holdFile}"`,
    `SCALE_RECORD="${scaleRecordPath}"`,
    'HOLDER="scheduled-snapshot-$(date +%s)-$$"',
    `KEEP=${schedule.keep}`,
    `STOP_SERVICES="${uniqueStop.join(" ")}"`,
    `START_SERVICES="${[...uniqueStop].reverse().join(" ")}"`,
    "",
    "# SWARM_GUARD: verify active manager and pinned cluster + dataNodeId",
    "_info=\"$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}')\"",
    '[ "$_info" = "active true $CLUSTER_ID $DATA_NODE_ID" ] || { echo "Swarm manager/node guard failed" >&2; exit 3; }',
    "",
    'mkdir -p "$(dirname "$SCALE_RECORD")"',
    'exec 9>"$LOCK_FILE"',
    "flock -w 60 9 || { echo 'Could not acquire Swarm lock' >&2; exit 6; }",
    "# This script keeps the lock for as long as it runs",
    ...takeHoldLines(stack),
    `find ${appRoot}/.snapshots -mindepth 1 -maxdepth 1 -name '[0-9]*' -exec chmod -R go-rwx {} +`,
    "",
    "# Verify every scaled service returns to its recorded count BEFORE clearing record/hold (B2, B4, R1)",
    "restore_scaled() {",
    "  _restore_failed=0",
    '  if [ -f "$SCALE_RECORD" ]; then',
    '    if grep -q "^# status=partial-restore$" "$SCALE_RECORD"; then',
    '      echo "Refusing to start services on a partially restored volume; run opscrew restore to complete recovery." >&2',
    "      return 12",
    "    fi",
    "    while IFS= read -r _line; do",
    '      case "$_line" in ""|"#"*) continue ;; esac',
    '      _svc="${_line%%=*}"',
    '      _rep="${_line#*=}"',
    '      [ -n "$_svc" ] || continue',
    '      if ! docker service scale --detach=true "${STACK_NAME}_${_svc}=${_rep}" >/dev/null 2>&1; then',
    '        echo "Failed to scale ${STACK_NAME}_${_svc} back to ${_rep}" >&2',
    "        _restore_failed=1",
    "        continue",
    "      fi",
    '      _actual="$(docker service inspect --format \'{{.Spec.Mode.Replicated.Replicas}}\' "${STACK_NAME}_${_svc}" 2>/dev/null || true)"',
    '      if [ "$_actual" != "$_rep" ]; then',
    '        echo "Service ${STACK_NAME}_${_svc} desired replicas is ${_actual:-unknown}, expected ${_rep}" >&2',
    "        _restore_failed=1",
    "      fi",
    '    done < "$SCALE_RECORD"',
    '    if [ "$_restore_failed" = "0" ]; then',
    '      rm -f "$SCALE_RECORD"',
    "    else",
    '      echo "Keeping $SCALE_RECORD because one or more services did not scale back." >&2',
    "      return 1",
    "    fi",
    "  fi",
    "  return 0",
    "}",
    "# The unfinished copy goes first: a full disk could keep a database from starting.",
    "on_exit() {",
    "  _rc=$?",
    '  if [ -n "${_dir:-}" ] && [ -d "$_dir" ]; then rm -rf "$_dir" || true; fi',
    '  if restore_scaled; then rm -f "$HOLD_FILE" "$HOLD_FILE-alive"; else _rc=1; fi',
    '  exit "$_rc"',
    "}",
    "trap on_exit EXIT INT TERM",
    "",
    "# Recover any interrupted previous scale-down before starting a new snapshot (B3)",
    'if [ -f "$SCALE_RECORD" ]; then',
    "  restore_scaled",
    "fi",
    "",
    ...volumeLines(folders.concat(stopOnlyParts).map(volumeOf)),
    ...roomLines(folders.concat(stopOnlyParts).map(volumeOf)),
    "",
    'id="$(date -u +%Y%m%dT%H%M%SZ)"',
    `_dir="${appRoot}/.snapshots/${"${id}"}.partial"`,
    `mkdir -p "$_dir${folders.some((part) => part.kind === "volume") ? "/volumes" : ""}"`,
    '_services_json=""',
    '_sep=""',
    "",
    "# Online dumps via docker exec on dataNodeId (no attachable: true needed)",
    ...onlineLines,
    "",
    ...(liveParts.length === 0
      ? []
      : [
          "# Folders copied while everything runs (snapshot: live)",
          ...liveParts.flatMap(archiveLines),
          "",
        ]),
    "# Stop-only services: record exact replica counts BEFORE scaling to 0 (B2, B3, B4)",
    'if [ -n "$STOP_SERVICES" ]; then',
    '  [ ! -e "$SCALE_RECORD" ] || { echo "Refusing to overwrite existing $SCALE_RECORD" >&2; exit 8; }',
    "  {",
    '    echo "# version=1"',
    '    echo "# stack=$STACK_NAME"',
    '    echo "# cluster=$CLUSTER_ID"',
    '    echo "# node=$DATA_NODE_ID"',
    '    echo "# reason=snapshot"',
    '    echo "# recorded=$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    "    # In the order restore_scaled starts them again: a companion before what needs it.",
    "    for _svc in $START_SERVICES; do",
    '      _rep="$(docker service inspect --format \'{{.Spec.Mode.Replicated.Replicas}}\' "${STACK_NAME}_${_svc}" 2>/dev/null || true)"',
    '      case "$_rep" in',
    '        ""|*[!0-9]*) echo "Could not read integer replica count for ${STACK_NAME}_${_svc}: ${_rep:-empty}. If the plan has it since the last deploy, run opscrew provision first." >&2; exit 5 ;;',
    "      esac",
    '      printf "%s=%s\\n" "$_svc" "$_rep"',
    "    done",
    '  } > "$SCALE_RECORD.tmp"',
    '  mv -f "$SCALE_RECORD.tmp" "$SCALE_RECORD"',
    "  for _svc in $STOP_SERVICES; do",
    '    docker service scale --detach=true "${STACK_NAME}_${_svc}=0" >/dev/null',
    `    _tries=${swarmStopWaitSeconds(plan)}`,
    "    _live=1",
    '    while [ "$_tries" -gt 0 ]; do',
    "      # A read that fails says nothing about what runs, so it ends the snapshot.",
    '      _tasks="$(docker service ps --format \'{{.CurrentState}}\' "${STACK_NAME}_${_svc}")"',
    "      _live=\"$(printf '%s\\n' \"$_tasks\" | grep -Ec '^(New|Pending|Assigned|Accepted|Ready|Preparing|Starting|Running)' || true)\"",
    '      [ "$_live" = "0" ] && break',
    "      _tries=$((_tries - 1))",
    "      sleep 1",
    "    done",
    '    if [ "$_live" != "0" ]; then',
    '      echo "Timed out waiting for ${STACK_NAME}_${_svc} tasks to stop before archiving." >&2',
    "      exit 9",
    "    fi",
    "  done",
    ...aloneLines(stopParts.map(volumeOf)),
    ...stopParts.flatMap(archiveLines),
    "  restore_scaled",
    "fi",
    "",
    "# The app's version, by its image's digest; empty for an image without one",
    `_version="$(docker service inspect --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' "${stack}_app" | sed -n 's/^.*@\\(sha256:[0-9a-f]\\{64\\}\\)$/\\1/p')"`,
    `printf '{"id":"%s","kind":"scheduled","taken":"%s","version":"%s","services":[%s]}\\n' "$id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_version" "$_services_json" > "$_dir/about.json"`,
    `mv "$_dir" "${appRoot}/.snapshots/$id"`,
    '_dir=""',
    "# Only the schedule's own snapshots are its to delete: one taken by hand stays",
    "_kept=0",
    `for _each in $(ls -1d ${appRoot}/.snapshots/[0-9]* 2>/dev/null | sort -r); do`,
    '  grep -qsF \'"kind":"scheduled"\' "$_each/about.json" || continue',
    "  _kept=$((_kept + 1))",
    '  [ "$_kept" -le "$KEEP" ] || rm -rf "$_each"',
    "done",
    "",
  ].join("\n");

  const serviceUnit = [
    "[Unit]",
    `Description=OpsCrew scheduled Docker Swarm snapshot for ${app}`,
    "After=docker.service",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=/bin/sh ${scriptPath}`,
    "",
  ].join("\n");

  const timerUnit = [
    "[Unit]",
    `Description=OpsCrew scheduled Docker Swarm snapshot timer for ${app}`,
    "",
    "[Timer]",
    `OnCalendar=${systemdOnCalendar(schedule.every)}`,
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");

  const drillSchedule = plan.snapshots?.drills?.schedule;
  let drill: RenderedOwnSwarmSnapshotUnits["drill"];
  if (drillSchedule !== undefined) {
    const drillServiceName = `opscrew-swarm-drill-${app}.service`;
    const drillTimerName = `opscrew-swarm-drill-${app}.timer`;
    const drillScriptPath = `${appRoot}/swarm-drill.sh`;
    const drillStack = swarmDrillStackName(app);

    // Real ADR 0034 restore verification per part inside isolated --network none containers (B2).
    const drillSteps: string[] = [];
    for (const part of allParts) {
      const svc = enabledServices(plan).find((s) => s.name === part.name);
      const restoreCmd = swarmOnlineExecRestoreCommand(part);
      const countCmd = swarmOnlineExecCountCommand(part);
      const initEnv = swarmDrillContainerInitEnv(part);
      const waitCmd = swarmDrillReadinessCommand(part);
      if (
        svc !== undefined &&
        restoreCmd !== undefined &&
        countCmd !== undefined &&
        initEnv !== undefined &&
        waitCmd !== undefined
      ) {
        const container = `${drillStack}-${part.name}`;
        drillSteps.push(
          `if [ -f "$latest/${part.file}" ]; then`,
          `  _c="${container}"`,
          `  _containers="$_containers $_c"`,
          `  docker rm -f "$_c" >/dev/null 2>&1 || true`,
          `  docker run -d --network none --name "$_c" ${initEnv} ${serviceImageRef(svc)} >/dev/null`,
          `  _tries=60; _ready=0`,
          `  while [ "$_tries" -gt 0 ]; do`,
          `    if docker exec "$_c" sh -c ${shellQuote(waitCmd)} >/dev/null 2>&1; then _ready=1; break; fi`,
          `    _tries=$((_tries - 1)); sleep 1`,
          `  done`,
          `  [ "$_ready" = "1" ] || { _drill_ok=0; echo "Drill container $_c did not become ready" >&2; }`,
          `  if [ "$_drill_ok" = "1" ]; then`,
          `    if ! docker exec -i "$_c" sh -c ${shellQuote(restoreCmd)} < "$latest/${part.file}" >/dev/null 2>&1; then _drill_ok=0; fi`,
          `  fi`,
          `  if [ "$_drill_ok" = "1" ]; then`,
          `    _cnt="$(docker exec "$_c" sh -c ${shellQuote(countCmd)} 2>/dev/null || true)"`,
          `    case "$_cnt" in ""|*[!0-9]*) _drill_ok=0 ;; *) if [ "$_cnt" -gt 0 ]; then _restored=1; else _drill_ok=0; fi ;; esac`,
          `  fi`,
          `  docker rm -f "$_c" >/dev/null 2>&1 || true`,
          "else",
          `  _drill_ok=0`,
          "fi",
        );
      } else if (!part.online || swarmFolderPart(part)) {
        const verifyFlags =
          part.file.endsWith(".gz") || part.file.endsWith(".tgz") ? "-tzf" : "-tf";
        drillSteps.push(
          `if [ -f "$latest/${part.file}" ]; then`,
          `  if ! docker run --rm --network none -v "$latest:/snap:ro" ${IMAGES.busybox.ref} tar ${verifyFlags} "/snap/${part.file}" >/dev/null 2>&1; then _drill_ok=0; fi`,
          "fi",
        );
      }
    }

    const drillScript = [
      "#!/bin/sh",
      "set -eu",
      `CLUSTER_ID="${options.clusterId}"`,
      `DATA_NODE_ID="${options.dataNodeId}"`,
      `DRILL_STACK="${drillStack}"`,
      '_containers=""',
      "_info=\"$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}')\"",
      '[ "$_info" = "active true $CLUSTER_ID $DATA_NODE_ID" ] || { echo "Swarm manager/node guard failed" >&2; exit 3; }',
      "cleanup() {",
      '  for _c in $_containers; do docker rm -f "$_c" >/dev/null 2>&1 || true; done',
      '  docker stack rm "$DRILL_STACK" >/dev/null 2>&1 || true',
      "}",
      "trap cleanup EXIT INT TERM",
      `latest=""`,
      `for _d in ${appRoot}/.snapshots/[0-9]*; do`,
      '  if grep -qsF \'"kind":"scheduled"\' "$_d/about.json"; then latest="$_d"; fi',
      "done",
      '[ -n "$latest" ] || exit 0',
      '_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
      '_drill_pw="$(od -An -tx1 -N16 /dev/urandom | tr -d " \\n")"',
      "_drill_ok=1",
      "_restored=0",
      ...drillSteps,
      "cleanup",
      "# Nothing failed, but only a database that was restored makes the drill healthy",
      'if [ "$_drill_ok$_restored" = "10" ]; then',
      `  echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled skipped id=\${latest##*/} start=$_start stack=$DRILL_STACK cleaned=true reason=${DRILL_NO_DATABASE}" >> "${appRoot}/.snapshots/drills.log"`,
      'elif [ "$_drill_ok" = "1" ]; then',
      `  echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled healthy id=\${latest##*/} start=$_start stack=$DRILL_STACK cleaned=true" >> "${appRoot}/.snapshots/drills.log"`,
      "else",
      `  echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled failed id=\${latest##*/} start=$_start stack=$DRILL_STACK cleaned=true" >> "${appRoot}/.snapshots/drills.log"`,
      "  exit 1",
      "fi",
      "",
    ].join("\n");
    drill = {
      serviceName: drillServiceName,
      timerName: drillTimerName,
      scriptPath: drillScriptPath,
      script: drillScript,
      serviceUnit: [
        "[Unit]",
        `Description=OpsCrew scheduled Docker Swarm restore drill for ${app} (ADR 0034)`,
        "After=docker.service",
        "",
        "[Service]",
        "Type=oneshot",
        `ExecStart=/bin/sh ${drillScriptPath}`,
        "",
      ].join("\n"),
      timerUnit: [
        "[Unit]",
        `Description=OpsCrew scheduled Docker Swarm restore drill timer for ${app} (ADR 0034)`,
        "",
        "[Timer]",
        `OnCalendar=${systemdOnCalendar(drillSchedule)}`,
        "RandomizedDelaySec=10800",
        "Persistent=true",
        "",
        "[Install]",
        "WantedBy=timers.target",
        "",
      ].join("\n"),
    };
  }

  return {
    serviceName,
    timerName,
    scriptPath,
    script,
    serviceUnit,
    timerUnit,
    ...(drill === undefined ? {} : { drill }),
  };
}
