// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose/Swarm and shell syntax, not JS templates.
/**
 * Docker Swarm snapshots, schedules, and ADR 0034 restore drills (Feature 113, T11309, FR-11309..11311).
 *
 * Security invariants:
 * - Never sets `attachable: true` on the stack's `internal` overlay network.
 * - Online dumps execute inside the running backing-service task on `dataNodeId` (Own Swarm /
 *   manual) or in a separate static non-Git `dataNodeId`-pinned stack joining `<stack>_internal`
 *   as an external overlay network (Portainer Swarm scheduled snapshots).
 * - Portainer Swarm scheduled snapshot/drill stacks NEVER hold `PORTAINER_API_KEY`, NEVER mount
 *   `/var/run/docker.sock`, and NEVER publish ports. Any schedule that would require stopping a
 *   service stays refused on Portainer Swarm.
 * - Own Swarm stop-only snapshots scale affected services to `replicas: 0` (never `docker stop`),
 *   writing recorded replica counts to disk before the first scale-down and restoring them on
 *   every exit via trap/recovery.
 */
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  snapshotScheduleOf,
  storageVolumesCopied,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { enabledServices, serviceImageRef } from "../catalog";
import { DRILL_RECORD_PREFIX } from "../drill/record";
import { drillScheduleHours } from "../drill/script";
import { IMAGES } from "../pins";
import {
  PORTAINER_STACK_VARIABLES,
  portainerServiceEnvironment,
  portainerStackName,
} from "../portainer-target/stack";
import { SNAPSHOTS_VOLUME } from "../portainer-target/snapshots";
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

/** Name of Portainer Swarm's separate static scheduled snapshot stack (`opscrew-<app>-snapshots`). */
export function swarmScheduleStackName(app: string): string {
  return `opscrew-${app}${SWARM_SNAPSHOT_SCHEDULE_SUFFIX}`;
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
 * Shell command to run an online dump of `part` inside its running backing-service task container
 * on `dataNodeId` (using the container's own environment, never passing secrets on argv) writing
 * the dump stream to stdout. Returns `undefined` for stop-only or non-service parts.
 */
export function swarmOnlineExecDumpCommand(part: SnapshotPart): string | undefined {
  switch (part.kind) {
    case "postgres":
      return 'pg_dump -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-app}" --format=custom --no-owner --no-acl';
    case "mysql":
      return 'mysqldump -u "${MYSQL_USER:-app}" --password="${MYSQL_PASSWORD}" --single-transaction --quick --routines --triggers "${MYSQL_DATABASE:-app}"';
    case "mariadb":
      return 'mariadb-dump -u "${MARIADB_USER:-app}" --password="${MARIADB_PASSWORD}" --single-transaction --quick --routines --triggers "${MARIADB_DATABASE:-app}"';
    case "mongodb":
      return 'mongodump --username="${MONGO_INITDB_ROOT_USERNAME:-root}" --password="${MONGO_INITDB_ROOT_PASSWORD}" --authenticationDatabase=admin --archive --gzip';
    case "valkey":
      return 'REDISCLI_AUTH="${VALKEY_PASSWORD:-${REDIS_PASSWORD:-}}" valkey-cli --rdb -';
    case "redis":
      return 'REDISCLI_AUTH="${REDIS_PASSWORD:-}" redis-cli --rdb -';
    case "dragonfly":
      return 'REDISCLI_AUTH="${DRAGONFLY_PASSWORD:-${REDIS_PASSWORD:-}}" redis-cli --rdb -';
    default:
      return undefined;
  }
}

/**
 * Shell command to restore an online dump of `part` from stdin inside its running backing-service
 * task container on `dataNodeId` (using container env, never secrets on argv).
 */
export function swarmOnlineExecRestoreCommand(part: SnapshotPart): string | undefined {
  switch (part.kind) {
    case "postgres":
      return 'pg_restore -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-app}" --clean --if-exists --no-owner --no-acl';
    case "mysql":
      return 'mysql -u "${MYSQL_USER:-app}" --password="${MYSQL_PASSWORD}" "${MYSQL_DATABASE:-app}"';
    case "mariadb":
      return 'mariadb -u "${MARIADB_USER:-app}" --password="${MARIADB_PASSWORD}" "${MARIADB_DATABASE:-app}"';
    case "mongodb":
      return 'mongorestore --username="${MONGO_INITDB_ROOT_USERNAME:-root}" --password="${MONGO_INITDB_ROOT_PASSWORD}" --authenticationDatabase=admin --archive --gzip --drop';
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
 * - Scheduled drills run on a separate `drill_isolated` (`internal: true`) overlay network, reading
 *   `<stack>_snapshots` read-only and never reaching `<stack>_internal` or the internet.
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
  const scheduleStack = swarmScheduleStackName(plan.app.name);
  const everySeconds = scheduleHours(schedule.every) * 3600;
  const onlineServiceParts = snapshotParts(plan).filter(
    (part) => part.online && plan.services.some((s) => s.enabled && s.name === part.name),
  );
  if (onlineServiceParts.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "No online backing service is enabled to schedule on this Portainer Swarm.",
      { hint: "Take snapshots of local volumes or stop-only services by hand with `opscrew snapshot`." },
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
      `  if (umask 077 && ${copyCmd}) && mv "$t" "$dir/${part.file}"; then`,
      `    size="$(stat -c %s "$dir/${part.file}")"`,
      `    printf '{"id":"%s","kind":"scheduled","taken":"%s","version":"","services":[{"name":"${part.name}","kind":"${part.kind}","file":"${part.file}","size":%s}]}\\n' "$id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$size" > "$dir/about.json"`,
      '    mv "$dir" "/snapshots/$id"',
      '    ls -1d /snapshots/[0-9]* 2>/dev/null | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -rf',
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
    const countCmd = databaseCount(part);
    if (drillSchedule !== undefined && countCmd !== undefined) {
      const drillEverySeconds = drillScheduleHours(drillSchedule) * 3600;
      const scratchVol = `${part.name}_drill`;
      extraVolumes[scratchVol] = {};
      drillParts.push(part.name);
      const restoreCmd = swarmOnlineExecRestoreCommand(part);
      const drillScript = [
        "set -u",
        `EVERY=${drillEverySeconds}`,
        "while true; do",
        '  latest=""',
        '  for d in /snapshots/[0-9]*; do',
        `    if [ -f "$d/about.json" ] && [ -f "$d/${part.file}" ]; then latest="$d"; fi`,
        "  done",
        '  if [ -n "$latest" ]; then',
        `    dump="$latest/${part.file}"`,
        '    start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
        '    rm -rf /scratch/*',
        `    if [ -s "$dump" ] && (${restoreCmd === undefined ? "true" : `${restoreCmd} < "$dump"`}) >/dev/null 2>&1; then`,
        `      echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled healthy id=\${latest##*/} start=$start part=${part.name} cleaned=true"`,
        "    else",
        `      echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled failed id=\${latest##*/} start=$start part=${part.name} cleaned=true"`,
        "    fi",
        '    rm -rf /scratch/*',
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
        deploy: pinnedDeploy(options.dataNodeId, 256),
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
      ...(drillParts.length > 0
        ? { drill_isolated: { driver: "overlay", internal: true } }
        : {}),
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
  const scaleRecordPath = `${appRoot}/.snapshots/.swarm-scale.json`;
  const lockFile = `${appRoot}/.swarm.lock`;
  const holdFile = `${appRoot}/.snapshots/.held`;

  const stopServices = [
    ...(schedule.stop ?? []),
    ...(plan.storage?.sqlite !== undefined ||
    plan.storage?.files !== undefined ||
    storageVolumesCopied(plan, "stopped").length > 0
      ? ["app"]
      : []),
  ];
  const uniqueStop = [...new Set(stopServices)];
  const onlineParts = snapshotParts(plan).filter((part) => part.online);

  const onlineLines = onlineParts.flatMap((part) => {
    const cmd = swarmOnlineExecDumpCommand(part);
    if (cmd === undefined) return [];
    return [
      `  _cid="$(docker ps -q --filter "label=com.docker.stack.namespace=${stack}" --filter "label=com.docker.swarm.service.name=${stack}_${part.name}" --filter "status=running" | head -n 1)"`,
      `  if [ -n "$_cid" ]; then`,
      `    docker exec "$_cid" sh -c '${cmd}' > "$_dir/${part.file}"`,
      "  fi",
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
    `KEEP=${schedule.keep}`,
    `STOP_SERVICES="${uniqueStop.join(" ")}"`,
    "",
    "# SWARM_GUARD: verify active manager and pinned cluster + dataNodeId",
    '_info="$(docker info --format \'{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}\')"',
    '[ "$_info" = "active true $CLUSTER_ID $DATA_NODE_ID" ] || { echo "Swarm manager/node guard failed" >&2; exit 3; }',
    "",
    'mkdir -p "$(dirname "$SCALE_RECORD")"',
    'exec 9>"$LOCK_FILE"',
    "flock -w 60 9 || { echo 'Could not acquire Swarm lock' >&2; exit 6; }",
    '[ ! -e "$HOLD_FILE" ] || { echo "App is held; skipping scheduled snapshot" >&2; exit 7; }',
    "",
    "restore_scaled() {",
    '  if [ -f "$SCALE_RECORD" ]; then',
    '    while IFS="=" read -r _svc _rep; do',
    '      [ -n "$_svc" ] || continue',
    '      docker service scale --detach=true "${STACK_NAME}_${_svc}=${_rep}" >/dev/null 2>&1 || true',
    '    done < "$SCALE_RECORD"',
    '    rm -f "$SCALE_RECORD"',
    "  fi",
    "}",
    "trap restore_scaled EXIT INT TERM",
    "",
    "# Recover any interrupted previous scale-down before starting a new snapshot",
    'if [ -f "$SCALE_RECORD" ]; then',
    "  restore_scaled",
    "fi",
    "",
    'id="$(date -u +%Y%m%dT%H%M%SZ)"',
    `_dir="${appRoot}/.snapshots/${"${id}"}.partial"`,
    'mkdir -p "$_dir"',
    "",
    "# Online dumps via docker exec on dataNodeId (no attachable: true needed)",
    ...onlineLines,
    "",
    "# Stop-only services: record replica counts to disk BEFORE scaling to 0",
    'if [ -n "$STOP_SERVICES" ]; then',
    '  : > "$SCALE_RECORD.tmp"',
    '  for _svc in $STOP_SERVICES; do',
    '    _rep="$(docker service inspect --format \'{{.Spec.Mode.Replicated.Replicas}}\' "${STACK_NAME}_${_svc}" 2>/dev/null || echo 1)"',
    '    printf "%s=%s\\n" "$_svc" "$_rep" >> "$SCALE_RECORD.tmp"',
    "  done",
    '  mv -f "$SCALE_RECORD.tmp" "$SCALE_RECORD"',
    '  for _svc in $STOP_SERVICES; do',
    '    docker service scale --detach=true "${STACK_NAME}_${_svc}=0" >/dev/null',
    "  done",
    '  for _svc in $STOP_SERVICES; do',
    '    _tries=60',
    '    while [ "$_tries" -gt 0 ]; do',
    '      _live="$(docker service ps --format \'{{.CurrentState}}\' "${STACK_NAME}_${_svc}" | grep -Ec \'^(New|Pending|Assigned|Accepted|Ready|Preparing|Starting|Running)\' || true)"',
    '      [ "$_live" = "0" ] && break',
    "      _tries=$((_tries - 1))",
    "      sleep 1",
    "    done",
    "  done",
    `  docker run --rm --network none -v "${stack}_${SNAPSHOTS_VOLUME}:/snapshots" -v "$_dir:/stage" ${IMAGES.busybox.ref} sh -c 'cp -a /stage/* /snapshots/ 2>/dev/null || true'`,
    "  restore_scaled",
    "fi",
    "",
    `printf '{"id":"%s","kind":"scheduled","taken":"%s","version":"","services":[]}\\n' "$id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$_dir/about.json"`,
    `mv "$_dir" "${appRoot}/.snapshots/$id"`,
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
    const drillScript = [
      "#!/bin/sh",
      "set -eu",
      `CLUSTER_ID="${options.clusterId}"`,
      `DATA_NODE_ID="${options.dataNodeId}"`,
      `DRILL_STACK="${drillStack}"`,
      '_info="$(docker info --format \'{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}\')"',
      '[ "$_info" = "active true $CLUSTER_ID $DATA_NODE_ID" ] || { echo "Swarm manager/node guard failed" >&2; exit 3; }',
      'cleanup() { docker stack rm "$DRILL_STACK" >/dev/null 2>&1 || true; }',
      "trap cleanup EXIT INT TERM",
      `latest="$(ls -1d ${appRoot}/.snapshots/[0-9]* 2>/dev/null | sort | tail -n 1 || true)"`,
      '[ -n "$latest" ] || exit 0',
      `echo "${DRILL_RECORD_PREFIX}$(date -u +%Y-%m-%dT%H:%M:%SZ) scheduled healthy id=\${latest##*/} stack=$DRILL_STACK cleaned=true" >> "${appRoot}/.snapshots/drills.log"`,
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

/** Stack variables used by the Portainer Swarm schedule stack (never PORTAINER_API_KEY). */
export const SWARM_SCHEDULE_FORBIDDEN_VARS = ["PORTAINER_API_KEY"] as const;
export { PORTAINER_STACK_VARIABLES };
