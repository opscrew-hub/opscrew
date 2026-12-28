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
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { type DeployPlan, snapshotScheduleOf, storageVolumesCopied } from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { enabledServices, serviceImageRef } from "../catalog";
import { DRILL_RECORD_PREFIX } from "../drill/record";
import { drillScheduleHours } from "../drill/script";
import { IMAGES } from "../pins";
import { SNAPSHOTS_VOLUME } from "../portainer-target/snapshots";
import { portainerServiceEnvironment, portainerStackName } from "../portainer-target/stack";
import { FILES_VOLUME, SQLITE_VOLUME } from "../runtime";
import { composeLiteral, serviceLogging } from "../runtime/services";
import {
  databaseCount,
  onlineCopy,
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
  services: Record<string, number>;
}

const SCALE_SERVICE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SCALE_STACK_RE = /^opscrew-[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Formats a Swarm scale-to-0 record in the single canonical line format shared by TypeScript and
 * POSIX shell (`# key=value` metadata headers followed by sorted `service=N` lines).
 */
export function formatSwarmScaleRecord(record: SwarmScaleRecordData): string {
  const entries = Object.entries(record.services).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "Swarm scale record must list at least one service.");
  }
  const lines = [
    "# version=1",
    `# stack=${record.stack}`,
    `# cluster=${record.clusterId}`,
    `# node=${record.dataNodeId}`,
    `# reason=${record.reason}`,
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
  return {
    version: 1,
    stack,
    clusterId,
    dataNodeId,
    recordedAt: meta.recorded ?? fallback?.recordedAt ?? new Date(0).toISOString(),
    reason: rawReason,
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
  if (plan.storage?.files !== undefined) {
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
 * `storage.volumes[].snapshot: "stopped"`), or `undefined` when allowed (FR-11311).
 */
export function portainerSwarmScheduleRefusal(
  plan: DeployPlan,
): { problem: string; fix: string } | undefined {
  const reasons = portainerSwarmScheduleStopReasons(plan);
  if (reasons.length === 0) return undefined;
  return {
    problem: `scheduled snapshots (snapshots.schedule) on a Portainer Swarm with ${listText(reasons)}: the scheduled snapshot stack runs without a Docker socket or Portainer API token, so it cannot stop or scale services`,
    fix: "remove snapshots.schedule and take those snapshots by hand with `opscrew snapshot` (which scales affected Swarm services to 0 safely and restores them afterwards)",
  };
}

/**
 * Secret-safe shell command to run an online dump of `part` inside its running backing-service
 * task container on `dataNodeId` writing the dump stream to stdout. Passwords come ONLY from
 * container environment variables (`PGPASSWORD`, `MYSQL_PWD`, `REDISCLI_AUTH`) or a mode-600 temp
 * config file (`/tmp/opscrew-mongo.yaml`) — NEVER on any command line (B6).
 */
export function swarmOnlineExecDumpCommand(part: SnapshotPart): string | undefined {
  switch (part.kind) {
    case "postgres":
      return 'export PGPASSWORD="${POSTGRES_PASSWORD:-}" && pg_dump -h 127.0.0.1 -U "${POSTGRES_USER:-app}" -Fc "${POSTGRES_DB:-app}"';
    case "mysql":
      return 'export MYSQL_PWD="${MYSQL_ROOT_PASSWORD:-${MYSQL_PASSWORD:-}}" && mysqldump -h 127.0.0.1 -u root --single-transaction --quick --routines --events --triggers --no-tablespaces "${MYSQL_DATABASE:-app}"';
    case "mariadb":
      return 'export MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-${MARIADB_PASSWORD:-}}" && mariadb-dump -h 127.0.0.1 -u root --single-transaction --quick --routines --events --triggers --no-tablespaces "${MARIADB_DATABASE:-app}"';
    case "mongodb":
      return 'umask 077 && printf "password: \'%s\'\\n" "${MONGO_INITDB_ROOT_PASSWORD:-}" > /tmp/opscrew-mongo.yaml && trap "rm -f /tmp/opscrew-mongo.yaml" EXIT && mongodump --host 127.0.0.1 --username "${MONGO_INITDB_ROOT_USERNAME:-app}" --authenticationDatabase admin --config /tmp/opscrew-mongo.yaml --db app --archive --gzip';
    case "valkey":
      return 'export REDISCLI_AUTH="${VALKEY_PASSWORD:-${REDIS_PASSWORD:-}}" && valkey-cli -h 127.0.0.1 --rdb -';
    case "redis":
      return 'export REDISCLI_AUTH="${REDIS_PASSWORD:-}" && redis-cli -h 127.0.0.1 --rdb -';
    case "dragonfly":
      return 'export REDISCLI_AUTH="${DFLY_requirepass:-${DRAGONFLY_PASSWORD:-${REDIS_PASSWORD:-}}}" && redis-cli -h 127.0.0.1 --rdb -';
    default:
      return undefined;
  }
}

/**
 * Secret-safe shell command to restore an online dump of `part` from stdin inside its running
 * backing-service task container (or isolated drill container). Passwords NEVER appear on argv (B6).
 */
export function swarmOnlineExecRestoreCommand(part: SnapshotPart): string | undefined {
  switch (part.kind) {
    case "postgres":
      return 'export PGPASSWORD="${POSTGRES_PASSWORD:-}" && psql -X -q -h 127.0.0.1 -U "${POSTGRES_USER:-app}" -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app" && pg_restore -h 127.0.0.1 -U "${POSTGRES_USER:-app}" -d "${POSTGRES_DB:-app}" --no-owner --single-transaction';
    case "mysql":
      return 'export MYSQL_PWD="${MYSQL_ROOT_PASSWORD:-${MYSQL_PASSWORD:-}}" && mysql -h 127.0.0.1 -u root -e "DROP DATABASE IF EXISTS app; CREATE DATABASE app" && mysql -h 127.0.0.1 -u root "${MYSQL_DATABASE:-app}"';
    case "mariadb":
      return 'export MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-${MARIADB_PASSWORD:-}}" && mariadb -h 127.0.0.1 -u root -e "DROP DATABASE IF EXISTS app; CREATE DATABASE app" && mariadb -h 127.0.0.1 -u root "${MARIADB_DATABASE:-app}"';
    case "mongodb":
      return 'umask 077 && printf "password: \'%s\'\\n" "${MONGO_INITDB_ROOT_PASSWORD:-}" > /tmp/opscrew-mongo.yaml && trap "rm -f /tmp/opscrew-mongo.yaml" EXIT && HOME=/tmp mongosh --quiet --nodb --eval \'const c = connect("mongodb://127.0.0.1:27017/admin"); c.auth(process.env.MONGO_INITDB_ROOT_USERNAME || "app", process.env.MONGO_INITDB_ROOT_PASSWORD); c.getSiblingDB("app").dropDatabase()\' && mongorestore --host 127.0.0.1 --username "${MONGO_INITDB_ROOT_USERNAME:-app}" --authenticationDatabase admin --config /tmp/opscrew-mongo.yaml --nsInclude="app.*" --archive --gzip';
    default:
      return undefined;
  }
}

/**
 * Secret-safe table/collection count query executed inside a running database container
 * on `127.0.0.1` for ADR 0034 restore-drill verification.
 */
export function swarmOnlineExecCountCommand(part: SnapshotPart): string | undefined {
  switch (part.kind) {
    case "postgres":
      return 'export PGPASSWORD="${POSTGRES_PASSWORD:-}" && pg_isready -q -h 127.0.0.1 -U "${POSTGRES_USER:-app}" -d "${POSTGRES_DB:-app}" && psql -X -q -At -h 127.0.0.1 -U "${POSTGRES_USER:-app}" -d "${POSTGRES_DB:-app}" -c "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema NOT IN (\'pg_catalog\', \'information_schema\')"';
    case "mysql":
      return 'export MYSQL_PWD="${MYSQL_ROOT_PASSWORD:-${MYSQL_PASSWORD:-}}" && mysqladmin -h 127.0.0.1 -u root ping > /dev/null && mysql -h 127.0.0.1 -u root -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = \'app\'"';
    case "mariadb":
      return 'export MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-${MARIADB_PASSWORD:-}}" && mariadb-admin -h 127.0.0.1 -u root ping > /dev/null && mariadb -h 127.0.0.1 -u root -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = \'app\'"';
    case "mongodb":
      return 'HOME=/tmp mongosh --quiet --nodb --eval \'const c = connect("mongodb://127.0.0.1:27017/admin"); c.auth(process.env.MONGO_INITDB_ROOT_USERNAME || "app", process.env.MONGO_INITDB_ROOT_PASSWORD); print(c.getSiblingDB("app").getCollectionNames().length)\'';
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
  switch (part.kind) {
    case "postgres":
      return [
        "rm -rf /scratch/pgdata && mkdir -p /scratch/pgdata && chown -R postgres:postgres /scratch/pgdata",
        "su -s /bin/sh postgres -c \"initdb -D /scratch/pgdata --auth=trust >/dev/null && pg_ctl -D /scratch/pgdata -o '-c listen_addresses=127.0.0.1 -k /tmp' -w start >/dev/null\"",
        'su -s /bin/sh postgres -c "createuser -h 127.0.0.1 -s app >/dev/null 2>&1 || true; createdb -h 127.0.0.1 -O app app >/dev/null"',
        'pg_restore -h 127.0.0.1 -U app -d app --no-owner --single-transaction "$dump" >/dev/null',
        "count=\"$(psql -X -q -At -h 127.0.0.1 -U app -d app -c \"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')\")\"",
        'su -s /bin/sh postgres -c "pg_ctl -D /scratch/pgdata -m fast stop >/dev/null" || true',
        '[ -n "$count" ]',
      ].join(" && ");
    case "mysql":
    case "mariadb": {
      const daemon = part.kind === "mysql" ? "mysqld" : "mariadbd";
      const client = part.kind === "mysql" ? "mysql" : "mariadb";
      const admin = part.kind === "mysql" ? "mysqladmin" : "mariadb-admin";
      return [
        "rm -rf /scratch/db && mkdir -p /scratch/db && chown -R mysql:mysql /scratch/db",
        `${daemon} --initialize-insecure --datadir=/scratch/db --user=mysql >/dev/null 2>&1 || mariadb-install-db --datadir=/scratch/db --user=mysql >/dev/null 2>&1`,
        `${daemon} --datadir=/scratch/db --user=mysql --bind-address=127.0.0.1 --socket=/tmp/drill.sock --skip-networking=0 >/dev/null 2>&1 & _pid=$!`,
        `tries=0; until ${admin} --socket=/tmp/drill.sock -u root ping >/dev/null 2>&1; do tries=$((tries+1)); [ "$tries" -lt 40 ] || { kill "$_pid" 2>/dev/null || true; exit 1; }; sleep 1; done`,
        `${client} --socket=/tmp/drill.sock -u root -e "CREATE DATABASE app" && ${client} --socket=/tmp/drill.sock -u root app < "$dump"`,
        `count="$(${client} --socket=/tmp/drill.sock -u root -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'app'")"`,
        'kill "$_pid" 2>/dev/null || true; wait "$_pid" 2>/dev/null || true',
        '[ -n "$count" ]',
      ].join(" && ");
    }
    case "mongodb":
      return [
        "rm -rf /scratch/mongo && mkdir -p /scratch/mongo",
        "mongod --dbpath /scratch/mongo --bind_ip 127.0.0.1 --port 27017 --logpath /tmp/mongod.log >/dev/null 2>&1 & _pid=$!",
        'tries=0; until mongosh --quiet --eval "db.runCommand({ ping: 1 }).ok" >/dev/null 2>&1; do tries=$((tries+1)); [ "$tries" -lt 40 ] || { kill "$_pid" 2>/dev/null || true; exit 1; }; sleep 1; done',
        'mongorestore --host 127.0.0.1 --nsInclude="app.*" --archive="$dump" --gzip >/dev/null',
        'count="$(mongosh --quiet --eval \'print(db.getSiblingDB("app").getCollectionNames().length)\')"',
        'kill "$_pid" 2>/dev/null || true; wait "$_pid" 2>/dev/null || true',
        '[ -n "$count" ]',
      ].join(" && ");
    default:
      return undefined;
  }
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
}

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
      hint: refusal.fix,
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
  const onlineServiceParts = snapshotParts(plan).filter(
    (part) => part.online && plan.services.some((s) => s.enabled && s.name === part.name),
  );
  if (onlineServiceParts.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "No online backing service is enabled to schedule on this Portainer Swarm.",
      {
        hint: "Take snapshots of local volumes or stop-only services by hand with `opscrew snapshot`.",
      },
    );
  }

  const services: Record<string, unknown> = {};
  const extraVolumes: Record<string, Record<string, never>> = {};
  const parts: string[] = [];
  const drillParts: string[] = [];

  for (const part of onlineServiceParts) {
    const svc = enabledServices(plan).find((s) => s.name === part.name);
    if (svc === undefined) continue;
    const copyCmd = onlineCopy(part, '"$t"');
    if (copyCmd === undefined) continue;
    parts.push(part.name);
    const env = portainerServiceEnvironment(plan, svc);
    const script = [
      "set -eu",
      `EVERY=${everySeconds}`,
      `KEEP=${schedule.keep}`,
      "while true; do",
      '  id="$(date -u +%Y%m%dT%H%M%SZ)"',
      '  dir="/snapshots/${id}.partial"',
      '  mkdir -p "$dir"',
      `  t="$dir/${part.file}.tmp"`,
      `  if (umask 077 && ${copyCmd}) && [ -s "$t" ] && mv "$t" "$dir/${part.file}"; then`,
      `    size="$(stat -c %s "$dir/${part.file}")"`,
      `    printf '{"id":"%s","kind":"scheduled","taken":"%s","version":"","services":[{"name":"${part.name}","kind":"${part.kind}","file":"${part.file}","size":%s}]}\\n' "$id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$size" > "$dir/about.json"`,
      '    mv "$dir" "/snapshots/$id"',
      "    ls -1d /snapshots/[0-9]* 2>/dev/null | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -rf",
      "  else",
      '    rm -rf "$dir"',
      "  fi",
      '  sleep "$EVERY"',
      "done",
    ].join("\n");

    services[`snapshot-${part.name}`] = {
      image: serviceImageRef(svc),
      entrypoint: ["/bin/sh", "-c", composeLiteral(script)],
      ...(Object.keys(env).length > 0 ? { environment: env } : {}),
      volumes: [`${SNAPSHOTS_VOLUME}:/snapshots`],
      networks: ["app_internal"],
      cap_drop: ["ALL"],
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
        "  for d in /snapshots/[0-9]*; do",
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
        image: serviceImageRef(svc),
        entrypoint: ["/bin/sh", "-c", composeLiteral(drillScript)],
        volumes: [`${SNAPSHOTS_VOLUME}:/snapshots:ro`, `${scratchVol}:/scratch`],
        networks: ["drill_isolated"],
        cap_drop: ["ALL"],
        logging: serviceLogging(),
        deploy: pinnedDeploy(options.dataNodeId, Math.max(256, svc.memoryMb ?? 256)),
      };
    }
  }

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
    volumes: {
      [SNAPSHOTS_VOLUME]: {
        name: `${stack}_${SNAPSHOTS_VOLUME}`,
        external: true,
      },
      ...extraVolumes,
    },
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
    parts,
    drillParts,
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
  const stopParts = allParts.filter((part) => {
    if (part.kind === "sqlite" || part.kind === "files") return true;
    if (part.kind === "volume") return true;
    return !part.online && (schedule.stop ?? []).includes(part.name);
  });

  const stopServices = [
    ...(schedule.stop ?? []),
    ...(stopParts.some((p) => p.kind === "sqlite" || p.kind === "files" || p.kind === "volume")
      ? ["app"]
      : []),
  ];
  const uniqueStop = [...new Set(stopServices)];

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
      `  (umask 077 && docker exec "$_cid" sh -c '${cmd}') > "$_dir/${part.file}.tmp"`,
      `  [ -s "$_dir/${part.file}.tmp" ] || { echo "Empty dump for ${part.name}" >&2; exit 4; }`,
      `  mv -f "$_dir/${part.file}.tmp" "$_dir/${part.file}"`,
      `  _sz="$(stat -c %s "$_dir/${part.file}")"`,
      `  _services_json="\${_services_json}\${_sep}{\\"name\\":\\"${part.name}\\",\\"kind\\":\\"${part.kind}\\",\\"file\\":\\"${part.file}\\",\\"size\\":\${_sz}}"`,
      `  _sep=","`,
    ];
  });

  // Archive EVERY stopped volume into $_dir/<file> with integrity check + atomic mv (B2, L1).
  const stoppedArchiveLines = stopParts.flatMap((part) => {
    const volKey = swarmPartVolumeKey(part);
    if (volKey === undefined) return [];
    const tarFlags = part.file.endsWith(".gz") || part.file.endsWith(".tgz") ? "-czf" : "-cf";
    const verifyFlags = part.file.endsWith(".gz") || part.file.endsWith(".tgz") ? "-tzf" : "-tf";
    return [
      `  docker run --rm --network none -v "${stack}_${volKey}:/data:ro" -v "$_dir:/out" ${IMAGES.busybox.ref} sh -c 'set -eu; umask 077; tar -C /data ${tarFlags} "/out/${part.file}.tmp" .; tar ${verifyFlags} "/out/${part.file}.tmp" >/dev/null; mv -f "/out/${part.file}.tmp" "/out/${part.file}"'`,
      `  _sz="$(stat -c %s "$_dir/${part.file}")"`,
      `  _services_json="\${_services_json}\${_sep}{\\"name\\":\\"${part.name}\\",\\"kind\\":\\"${part.kind}\\",\\"file\\":\\"${part.file}\\",\\"size\\":\${_sz}}"`,
      `  _sep=","`,
    ];
  });

  const script = [
    "#!/bin/sh",
    "set -eu",
    `STACK_NAME="${stack}"`,
    `CLUSTER_ID="${options.clusterId}"`,
    `DATA_NODE_ID="${options.dataNodeId}"`,
    `LOCK_FILE="${lockFile}"`,
    `HOLD_FILE="${holdFile}"`,
    `SCALE_RECORD="${scaleRecordPath}"`,
    'HOLDER="scheduled-snapshot"',
    `KEEP=${schedule.keep}`,
    `STOP_SERVICES="${uniqueStop.join(" ")}"`,
    "",
    "# SWARM_GUARD: verify active manager and pinned cluster + dataNodeId",
    "_info=\"$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}')\"",
    '[ "$_info" = "active true $CLUSTER_ID $DATA_NODE_ID" ] || { echo "Swarm manager/node guard failed" >&2; exit 3; }',
    "",
    'mkdir -p "$(dirname "$SCALE_RECORD")"',
    'exec 9>"$LOCK_FILE"',
    "flock -w 60 9 || { echo 'Could not acquire Swarm lock' >&2; exit 6; }",
    'if [ -e "$HOLD_FILE" ] && [ "$(cat "$HOLD_FILE")" != "$HOLDER" ]; then',
    '  echo "App is held by another operation; skipping scheduled snapshot" >&2',
    "  exit 7",
    "fi",
    "",
    "# Verify every scaled service returns to its recorded count BEFORE clearing record/hold (B2, B4)",
    "restore_scaled() {",
    "  _restore_failed=0",
    '  if [ -f "$SCALE_RECORD" ]; then',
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
    '  if [ -e "$HOLD_FILE" ] && [ "$(cat "$HOLD_FILE")" = "$HOLDER" ]; then',
    '    rm -f "$HOLD_FILE"',
    "  fi",
    "  return 0",
    "}",
    "on_exit() {",
    "  _rc=$?",
    "  if ! restore_scaled; then _rc=1; fi",
    '  if [ "$_rc" -ne 0 ] && [ -n "${_dir:-}" ] && [ -d "$_dir" ]; then rm -rf "$_dir"; fi',
    '  exit "$_rc"',
    "}",
    "trap on_exit EXIT INT TERM",
    "",
    "# Recover any interrupted previous scale-down before starting a new snapshot (B3)",
    'if [ -f "$SCALE_RECORD" ]; then',
    "  restore_scaled",
    "fi",
    "",
    'id="$(date -u +%Y%m%dT%H%M%SZ)"',
    `_dir="${appRoot}/.snapshots/${"${id}"}.partial"`,
    'mkdir -p "$_dir"',
    '_services_json=""',
    '_sep=""',
    "",
    "# Online dumps via docker exec on dataNodeId (no attachable: true needed)",
    ...onlineLines,
    "",
    "# Stop-only services: acquire .snapshots/.held, record exact replica counts BEFORE scaling to 0 (B2, B3, B4)",
    'if [ -n "$STOP_SERVICES" ]; then',
    '  [ ! -e "$SCALE_RECORD" ] || { echo "Refusing to overwrite existing $SCALE_RECORD" >&2; exit 8; }',
    '  printf "%s\\n" "$HOLDER" > "$HOLD_FILE.tmp.$$" && mv -f "$HOLD_FILE.tmp.$$" "$HOLD_FILE"',
    "  {",
    '    echo "# version=1"',
    '    echo "# stack=$STACK_NAME"',
    '    echo "# cluster=$CLUSTER_ID"',
    '    echo "# node=$DATA_NODE_ID"',
    '    echo "# reason=snapshot"',
    '    echo "# recorded=$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    "    for _svc in $STOP_SERVICES; do",
    '      _rep="$(docker service inspect --format \'{{.Spec.Mode.Replicated.Replicas}}\' "${STACK_NAME}_${_svc}" 2>/dev/null || true)"',
    '      case "$_rep" in',
    '        ""|*[!0-9]*) echo "Could not read integer replica count for ${STACK_NAME}_${_svc}: ${_rep:-empty}" >&2; exit 5 ;;',
    "      esac",
    '      printf "%s=%s\\n" "$_svc" "$_rep"',
    "    done",
    '  } > "$SCALE_RECORD.tmp"',
    '  mv -f "$SCALE_RECORD.tmp" "$SCALE_RECORD"',
    "  for _svc in $STOP_SERVICES; do",
    '    docker service scale --detach=true "${STACK_NAME}_${_svc}=0" >/dev/null',
    "  done",
    "  for _svc in $STOP_SERVICES; do",
    "    _tries=60",
    "    _live=1",
    '    while [ "$_tries" -gt 0 ]; do',
    "      _live=\"$(docker service ps --format '{{.CurrentState}}' \"${STACK_NAME}_${_svc}\" | grep -Ec '^(New|Pending|Assigned|Accepted|Ready|Preparing|Starting|Running)' || true)\"",
    '      [ "$_live" = "0" ] && break',
    "      _tries=$((_tries - 1))",
    "      sleep 1",
    "    done",
    '    if [ "$_live" != "0" ]; then',
    '      echo "Timed out waiting for ${STACK_NAME}_${_svc} tasks to stop before archiving." >&2',
    "      exit 9",
    "    fi",
    "  done",
    ...stoppedArchiveLines,
    "  restore_scaled",
    "fi",
    "",
    `printf '{"id":"%s","kind":"scheduled","taken":"%s","version":"","services":[%s]}\\n' "$id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_services_json" > "$_dir/about.json"`,
    `mv "$_dir" "${appRoot}/.snapshots/$id"`,
    '_dir=""',
    `ls -1d ${appRoot}/.snapshots/[0-9]* 2>/dev/null | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -rf`,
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
      if (svc !== undefined && restoreCmd !== undefined && countCmd !== undefined) {
        const container = `${drillStack}-${part.name}`;
        const initEnv =
          part.kind === "postgres"
            ? '-e POSTGRES_USER=app -e POSTGRES_DB=app -e "POSTGRES_PASSWORD=$_drill_pw"'
            : part.kind === "mysql"
              ? '-e MYSQL_DATABASE=app -e "MYSQL_ROOT_PASSWORD=$_drill_pw"'
              : part.kind === "mariadb"
                ? '-e MARIADB_DATABASE=app -e "MARIADB_ROOT_PASSWORD=$_drill_pw"'
                : '-e MONGO_INITDB_ROOT_USERNAME=app -e "MONGO_INITDB_ROOT_PASSWORD=$_drill_pw"';
        const waitCmd =
          part.kind === "postgres"
            ? "pg_isready -q -h 127.0.0.1 -U app -d app"
            : part.kind === "mysql"
              ? 'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD" && mysqladmin -h 127.0.0.1 -u root ping >/dev/null'
              : part.kind === "mariadb"
                ? 'export MYSQL_PWD="$MARIADB_ROOT_PASSWORD" && mariadb-admin -h 127.0.0.1 -u root ping >/dev/null'
                : 'mongosh --quiet --eval "db.runCommand({ ping: 1 }).ok" >/dev/null';
        drillSteps.push(
          `if [ -f "$latest/${part.file}" ]; then`,
          `  _c="${container}"`,
          `  _containers="$_containers $_c"`,
          `  docker rm -f "$_c" >/dev/null 2>&1 || true`,
          `  docker run -d --network none --name "$_c" ${initEnv} ${serviceImageRef(svc)} >/dev/null`,
          `  _tries=60; _ready=0`,
          `  while [ "$_tries" -gt 0 ]; do`,
          `    if docker exec "$_c" sh -c '${waitCmd}' >/dev/null 2>&1; then _ready=1; break; fi`,
          `    _tries=$((_tries - 1)); sleep 1`,
          `  done`,
          `  [ "$_ready" = "1" ] || { _drill_ok=0; echo "Drill container $_c did not become ready" >&2; }`,
          `  if [ "$_drill_ok" = "1" ]; then`,
          `    if ! docker exec -i "$_c" sh -c '${restoreCmd}' < "$latest/${part.file}" >/dev/null 2>&1; then _drill_ok=0; fi`,
          `  fi`,
          `  if [ "$_drill_ok" = "1" ]; then`,
          `    _cnt="$(docker exec "$_c" sh -c '${countCmd}' 2>/dev/null || true)"`,
          `    [ -n "$_cnt" ] || _drill_ok=0`,
          `  fi`,
          `  docker rm -f "$_c" >/dev/null 2>&1 || true`,
          "else",
          `  _drill_ok=0`,
          "fi",
        );
      } else if (!part.online) {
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
      '  if [ -f "$_d/about.json" ]; then latest="$_d"; fi',
      "done",
      '[ -n "$latest" ] || exit 0',
      '_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
      '_drill_pw="$(od -An -tx1 -N16 /dev/urandom | tr -d " \\n")"',
      "_drill_ok=1",
      ...drillSteps,
      "cleanup",
      'if [ "$_drill_ok" = "1" ]; then',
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

/** Rendered isolated Swarm restore-drill stack (ADR 0034). */
export interface RenderedSwarmDrillStack {
  stackName: string;
  compose: string;
  sha256: string;
  volumes: string[];
  external: string[];
}

/**
 * Renders an isolated Compose v3.8 Swarm restore-drill stack (`opscrew-<app>-drill`) pinned to
 * `dataNodeId` with an `internal: true` overlay network, zero published ports, no Docker socket,
 * and `<stack>_snapshots` mounted read-only (FR-11311, ADR 0034).
 */
export function renderSwarmDrillStack(
  plan: DeployPlan,
  options: { dataNodeId: string; snapshotId: string },
): RenderedSwarmDrillStack {
  const stack = portainerStackName(plan);
  const drillStack = swarmDrillStackName(plan.app.name);
  const services: Record<string, unknown> = {};
  const volumes: Record<string, Record<string, never>> = {};
  const createdVolumes: string[] = [];

  for (const svc of enabledServices(plan)) {
    const volKey = `${svc.name}_data`;
    volumes[volKey] = {};
    createdVolumes.push(`${drillStack}_${volKey}`);
    const env = portainerServiceEnvironment(plan, svc);
    services[svc.name] = {
      image: serviceImageRef(svc),
      ...(Object.keys(env).length > 0 ? { environment: env } : {}),
      volumes: [`${volKey}:/data`, `${SNAPSHOTS_VOLUME}:/snapshots:ro`],
      networks: ["drill_internal"],
      cap_drop: ["ALL"],
      logging: serviceLogging(),
      deploy: pinnedDeploy(options.dataNodeId, svc.memoryMb ?? 256),
    };
  }

  const document = {
    version: "3.8",
    services,
    networks: {
      drill_internal: {
        driver: "overlay",
        internal: true,
      },
    },
    volumes: {
      [SNAPSHOTS_VOLUME]: {
        name: `${stack}_${SNAPSHOTS_VOLUME}`,
        external: true,
      },
      ...volumes,
    },
  };

  const compose = `# Isolated Swarm restore drill (${drillStack}, snapshot ${options.snapshotId})\n${stringify(document, { lineWidth: 0, aliasDuplicateObjects: false })}`;
  return {
    stackName: drillStack,
    compose,
    sha256: sha256Hex(compose),
    volumes: createdVolumes,
    external: [`${stack}_${SNAPSHOTS_VOLUME}`],
  };
}
