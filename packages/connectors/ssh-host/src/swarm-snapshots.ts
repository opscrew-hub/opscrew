// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts and Go templates for Docker CLI on remote host.
/**
 * Own Docker Swarm snapshot, scale-to-0, restore, and systemd schedule/drill adapter over SSH
 * (Feature 113, T11309, FR-11309..11311, ADR 0045 amendment).
 *
 * Key invariants:
 * - Online dumps run via `docker exec` on the pinned `dataNodeId` task container (located by
 *   Swarm labels `com.docker.stack.namespace` + `com.docker.swarm.service.name`), never setting
 *   `attachable: true` on `internal`.
 * - Stop-only snapshots and restores ALWAYS scale services to `replicas: 0` (NEVER `docker stop`),
 *   writing recorded replica counts to disk BEFORE the first scale-down, refusing to overwrite an
 *   existing unfinished record, waiting for all tasks to reach terminal state, and restoring
 *   recorded counts on every exit.
 * - Scheduled snapshot and ADR 0034 restore drill systemd units install/remove only through a
 *   SHA-256 hash-bound plan (`SwarmSnapshotSchedulePlan`).
 */
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, isPlanHash, OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";

const SWARM_STACK_RE = /^opscrew-[a-z0-9][a-z0-9-]{0,62}$/;
const SWARM_APP_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SWARM_SERVICE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SWARM_NODE_RE = /^[a-z0-9]{25}$/;
const SWARM_UNIT_RE = /^opscrew-swarm-(snapshot|drill)-[a-z0-9][a-z0-9-]{0,62}\.(service|timer)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const NON_TERMINAL_TASK_STATE_RE =
  /^(New|Pending|Assigned|Accepted|Ready|Preparing|Starting|Running)(?:\s|$)/i;

const SWARM_GUARD_SCRIPT = (clusterId: string, dataNodeId: string) =>
  [
    "_info=\"$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}')\"",
    `if [ "$_info" != ${shellQuote(`active true ${clusterId} ${dataNodeId}`)} ]; then`,
    '  echo "This server is no longer the pinned manager node for the approved Swarm." >&2',
    "  exit 3",
    "fi",
  ].join("\n");

/** Persisted replica counts written BEFORE scaling any Swarm service to 0 (FR-11310). */
export const SwarmScaleRecordSchema = z.strictObject({
  version: z.literal(1),
  stack: z.string().regex(SWARM_STACK_RE),
  clusterId: z.string().min(1).max(128),
  dataNodeId: z.string().regex(SWARM_NODE_RE),
  recordedAt: z.iso.datetime(),
  reason: z.enum(["snapshot", "restore"]),
  services: z.record(z.string().regex(SWARM_SERVICE_RE), z.int().min(0).max(50)),
});
export type SwarmScaleRecord = z.output<typeof SwarmScaleRecordSchema>;

/** Path of the crash-safe replica record next to the app's `.snapshots/.held` marker. */
export function swarmScaleRecordPath(app: string): string {
  if (!SWARM_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${app}".`);
  }
  return `${APPS_DIR}/${app}/.snapshots/.swarm-scale.json`;
}

/** Reads the on-disk scale record on the manager, or `undefined` when absent. */
export async function readSwarmScaleRecord(
  remote: RemoteExec,
  app: string,
): Promise<SwarmScaleRecord | undefined> {
  const path = swarmScaleRecordPath(app);
  const res = await remote.run(`if [ -f ${shellQuote(path)} ]; then cat ${shellQuote(path)}; fi`, {
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read Swarm scale record (${path}): exit code ${res.exitCode}.`,
    );
  }
  const text = res.stdout.trim();
  if (text === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm scale record at ${path} is corrupt JSON; refuse to proceed automatically.`,
      { hint: "Inspect the file on the Swarm manager and scale services back manually if needed." },
    );
  }
  const checked = SwarmScaleRecordSchema.safeParse(parsed);
  if (!checked.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm scale record at ${path} is invalid: ${zodIssues(checked.error, 4)}`,
    );
  }
  return checked.data;
}

/**
 * Atomically writes `record` to disk BEFORE scaling any service down. Refuses (exit 8) if an
 * existing scale record is already present so an interrupted run's counts are never overwritten.
 */
export async function writeSwarmScaleRecord(
  remote: RemoteExec,
  app: string,
  record: SwarmScaleRecord,
): Promise<void> {
  const valid = SwarmScaleRecordSchema.parse(record);
  const path = swarmScaleRecordPath(app);
  const dir = path.slice(0, path.lastIndexOf("/"));
  const json = `${JSON.stringify(valid, null, 2)}\n`;
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(valid.clusterId, valid.dataNodeId),
    `mkdir -p ${shellQuote(dir)}`,
    `if [ -e ${shellQuote(path)} ]; then`,
    '  echo "An unfinished Swarm scale record already exists; restore it first." >&2',
    "  exit 8",
    "fi",
    `cat > ${shellQuote(`${path}.tmp`)}`,
    `mv -f ${shellQuote(`${path}.tmp`)} ${shellQuote(path)}`,
  ].join("\n");
  const res = await remote.run(script, { input: json, timeoutMs: 15_000 });
  if (res.exitCode === 8) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `An unfinished Swarm scale-to-0 record already exists at ${path}. OpsCrew will not overwrite it.`,
      {
        hint: "Run with `--resume` (or run the next snapshot/restore) to restore the recorded replica counts first.",
      },
    );
  }
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to write Swarm scale record on the manager (exit code ${res.exitCode}).`,
    );
  }
}

/** Removes the scale record once every service has been scaled back to its recorded count. */
export async function clearSwarmScaleRecord(
  remote: RemoteExec,
  app: string,
  identity: { clusterId: string; dataNodeId: string },
): Promise<void> {
  const path = swarmScaleRecordPath(app);
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(identity.clusterId, identity.dataNodeId),
    `rm -f ${shellQuote(path)}`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to clear Swarm scale record ${path} (exit code ${res.exitCode}).`,
    );
  }
}

/** Reads the current desired replicated replica count of `<stackName>_<serviceName>`. */
export async function inspectSwarmServiceReplicas(
  remote: RemoteExec,
  stackName: string,
  serviceName: string,
): Promise<number> {
  if (!SWARM_STACK_RE.test(stackName) || !SWARM_SERVICE_RE.test(serviceName)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm service "${stackName}_${serviceName}".`);
  }
  const full = `${stackName}_${serviceName}`;
  const res = await remote.run(
    `docker service inspect --format '{{.Spec.Mode.Replicated.Replicas}}' ${shellQuote(full)}`,
    { timeoutMs: 15_000 },
  );
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read replica count of Swarm service ${full} (exit code ${res.exitCode}).`,
    );
  }
  const count = Number.parseInt(res.stdout.trim(), 10);
  if (!Number.isInteger(count) || count < 0 || count > 50) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Unexpected replica count "${res.stdout.trim()}" for Swarm service ${full}.`,
    );
  }
  return count;
}

/**
 * Scales `<stackName>_<serviceName>` to `replicas` using `docker service scale` (NEVER
 * `docker stop`, which Swarm immediately respawns).
 */
export async function scaleSwarmService(
  remote: RemoteExec,
  input: {
    clusterId: string;
    dataNodeId: string;
    stackName: string;
    serviceName: string;
    replicas: number;
  },
): Promise<void> {
  if (!SWARM_STACK_RE.test(input.stackName) || !SWARM_SERVICE_RE.test(input.serviceName)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm stack or service name.");
  }
  if (!Number.isInteger(input.replicas) || input.replicas < 0 || input.replicas > 50) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid target replica count: ${input.replicas}.`);
  }
  const full = `${input.stackName}_${input.serviceName}`;
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    `docker service scale --detach=true ${shellQuote(`${full}=${input.replicas}`)}`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not scale Swarm service ${full} to ${input.replicas} (exit code ${res.exitCode}).`,
    );
  }
}

/**
 * Polls `docker service ps` until every task of `<stackName>_<serviceName>` reaches a terminal
 * state (zero tasks in New/Pending/Assigned/Accepted/Ready/Preparing/Starting/Running).
 */
export async function waitSwarmTasksStopped(
  remote: RemoteExec,
  input: {
    stackName: string;
    serviceName: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): Promise<void> {
  if (!SWARM_STACK_RE.test(input.stackName) || !SWARM_SERVICE_RE.test(input.serviceName)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm stack or service name.");
  }
  const full = `${input.stackName}_${input.serviceName}`;
  const timeoutMs = input.timeoutMs ?? 120_000;
  const pollIntervalMs = input.pollIntervalMs ?? 1_000;
  const now = input.now ?? (() => Date.now());
  const sleep = input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;

  while (true) {
    const res = await remote.run(
      `docker service ps --format '{{.CurrentState}}' ${shellQuote(full)}`,
      { timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Could not inspect tasks for Swarm service ${full} (exit code ${res.exitCode}).`,
      );
    }
    const states = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const active = states.filter((state) => NON_TERMINAL_TASK_STATE_RE.test(state));
    if (active.length === 0) return;
    if (now() >= deadline) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Swarm service ${full} still has ${active.length} non-terminal task(s) after scaling to 0.`,
      );
    }
    await sleep(pollIntervalMs);
  }
}

/**
 * Runs an online dump inside the running backing-service task container on `dataNodeId` (found by
 * Swarm labels `com.docker.stack.namespace` and `com.docker.swarm.service.name`), streaming the
 * dump into `targetPath` without ever setting `attachable: true` on `internal`.
 */
export async function swarmOnlineDump(
  remote: RemoteExec,
  input: {
    clusterId: string;
    dataNodeId: string;
    stackName: string;
    serviceName: string;
    dumpCommand: string;
    targetPath: string;
    timeoutMs?: number;
  },
): Promise<void> {
  if (!SWARM_STACK_RE.test(input.stackName) || !SWARM_SERVICE_RE.test(input.serviceName)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm stack or service name.");
  }
  const full = `${input.stackName}_${input.serviceName}`;
  const dir = input.targetPath.slice(0, input.targetPath.lastIndexOf("/"));
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    `_cid="$(docker ps -q --filter ${shellQuote(`label=com.docker.stack.namespace=${input.stackName}`)} --filter ${shellQuote(`label=com.docker.swarm.service.name=${full}`)} --filter status=running | head -n 1)"`,
    'if [ -z "$_cid" ]; then',
    `  echo ${shellQuote(`No running container found for ${full} on dataNodeId.`)} >&2`,
    "  exit 4",
    "fi",
    `mkdir -p ${shellQuote(dir)}`,
    `umask 077`,
    `docker exec "$_cid" sh -c ${shellQuote(input.dumpCommand)} > ${shellQuote(`${input.targetPath}.tmp`)}`,
    `mv -f ${shellQuote(`${input.targetPath}.tmp`)} ${shellQuote(input.targetPath)}`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: input.timeoutMs ?? 600_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Online Swarm dump of ${full} failed on dataNodeId (exit code ${res.exitCode}).`,
    );
  }
}

/**
 * Tars or restores a Swarm volume `<stackName>_<volumeName>` on `dataNodeId` using a one-shot
 * `--rm --network none` container while its owning service is scaled to 0.
 */
export async function swarmVolumeArchive(
  remote: RemoteExec,
  input: {
    clusterId: string;
    dataNodeId: string;
    stackName: string;
    volumeKey: string;
    mode: "backup" | "restore";
    archivePath: string;
    busyboxImage: string;
    timeoutMs?: number;
  },
): Promise<void> {
  if (!SWARM_STACK_RE.test(input.stackName) || !SWARM_SERVICE_RE.test(input.volumeKey)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm stack or volume key.");
  }
  const volume = `${input.stackName}_${input.volumeKey}`;
  const dir = input.archivePath.slice(0, input.archivePath.lastIndexOf("/"));
  const file = input.archivePath.slice(input.archivePath.lastIndexOf("/") + 1);
  const inner =
    input.mode === "backup"
      ? `umask 077 && tar -C /data -cf ${shellQuote(`/out/${file}`)} .`
      : `rm -rf /data/* /data/.[!.]* /data/..?* 2>/dev/null || true && tar -C /data -xf ${shellQuote(`/out/${file}`)}`;
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    `mkdir -p ${shellQuote(dir)}`,
    `docker run --rm --network none -v ${shellQuote(`${volume}:/data${input.mode === "backup" ? ":ro" : ""}`)} -v ${shellQuote(`${dir}:/out`)} ${shellQuote(input.busyboxImage)} sh -c ${shellQuote(inner)}`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: input.timeoutMs ?? 600_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Swarm volume ${input.mode} for ${volume} failed (exit code ${res.exitCode}).`,
    );
  }
}

// --- Hash-approved systemd schedule & ADR 0034 drill plan ---------------------------------------

export const SWARM_SNAPSHOT_SCHEDULE_PLAN_VERSION = 1;

const DrillUnitsPlanSchema = z.strictObject({
  serviceName: z.string().regex(SWARM_UNIT_RE),
  timerName: z.string().regex(SWARM_UNIT_RE),
  scriptPath: z.string().min(1),
  scriptSha256: z.string().regex(SHA256_RE),
  serviceUnitSha256: z.string().regex(SHA256_RE),
  timerUnitSha256: z.string().regex(SHA256_RE),
});

export const SwarmSnapshotSchedulePlanSchema = z.strictObject({
  schemaVersion: z.literal(SWARM_SNAPSHOT_SCHEDULE_PLAN_VERSION),
  action: z.enum(["install", "remove"]),
  app: z.string().regex(SWARM_APP_RE),
  stackName: z.string().regex(SWARM_STACK_RE),
  clusterId: z.string().min(1).max(128),
  dataNodeId: z.string().regex(SWARM_NODE_RE),
  serviceName: z.string().regex(SWARM_UNIT_RE),
  timerName: z.string().regex(SWARM_UNIT_RE),
  scriptPath: z.string().min(1),
  scriptSha256: z.string().regex(SHA256_RE).optional(),
  serviceUnitSha256: z.string().regex(SHA256_RE).optional(),
  timerUnitSha256: z.string().regex(SHA256_RE).optional(),
  drill: DrillUnitsPlanSchema.optional(),
});
export type SwarmSnapshotSchedulePlan = z.output<typeof SwarmSnapshotSchedulePlanSchema>;

export interface SwarmSnapshotScheduleFiles {
  script: string;
  serviceUnit: string;
  timerUnit: string;
  drill?: {
    script: string;
    serviceUnit: string;
    timerUnit: string;
  };
}

/** Builds a hash-bound plan to install or remove Own Swarm snapshot & drill systemd timers. */
export function planSwarmSnapshotSchedule(input: {
  action: "install" | "remove";
  app: string;
  clusterId: string;
  dataNodeId: string;
  serviceName: string;
  timerName: string;
  scriptPath: string;
  files?: SwarmSnapshotScheduleFiles;
  drillMeta?: { serviceName: string; timerName: string; scriptPath: string };
}): SwarmSnapshotSchedulePlan {
  const stackName = `opscrew-${input.app}`;
  return SwarmSnapshotSchedulePlanSchema.parse({
    schemaVersion: SWARM_SNAPSHOT_SCHEDULE_PLAN_VERSION,
    action: input.action,
    app: input.app,
    stackName,
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    serviceName: input.serviceName,
    timerName: input.timerName,
    scriptPath: input.scriptPath,
    ...(input.files === undefined
      ? {}
      : {
          scriptSha256: sha256Hex(input.files.script),
          serviceUnitSha256: sha256Hex(input.files.serviceUnit),
          timerUnitSha256: sha256Hex(input.files.timerUnit),
        }),
    ...(input.drillMeta !== undefined && input.files?.drill !== undefined
      ? {
          drill: {
            serviceName: input.drillMeta.serviceName,
            timerName: input.drillMeta.timerName,
            scriptPath: input.drillMeta.scriptPath,
            scriptSha256: sha256Hex(input.files.drill.script),
            serviceUnitSha256: sha256Hex(input.files.drill.serviceUnit),
            timerUnitSha256: sha256Hex(input.files.drill.timerUnit),
          },
        }
      : {}),
  });
}

/** SHA-256 hash of a {@link SwarmSnapshotSchedulePlan} bound by human approval (Constitution I). */
export function swarmSnapshotScheduleHash(plan: SwarmSnapshotSchedulePlan): string {
  return sha256Hex(canonicalJson(SwarmSnapshotSchedulePlanSchema.parse(plan)));
}

/**
 * Applies a hash-approved {@link SwarmSnapshotSchedulePlan} on `dataNodeId`.
 * Verifies the approval hash, file SHA-256 digests, and `SWARM_GUARD` before mutating.
 */
export async function applySwarmSnapshotSchedule(
  remote: RemoteExec,
  plan: SwarmSnapshotSchedulePlan,
  options: {
    approvedHash: string;
    files?: SwarmSnapshotScheduleFiles;
    allowDestroy?: boolean;
    confirmStackName?: string;
  },
): Promise<void> {
  const valid = SwarmSnapshotSchedulePlanSchema.parse(plan);
  const expected = swarmSnapshotScheduleHash(valid);
  if (!isPlanHash(options.approvedHash) || options.approvedHash !== expected) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Swarm snapshot schedule plan does not match the approved hash. Nothing was changed.",
    );
  }
  if (valid.action === "remove") {
    if (options.allowDestroy !== true || options.confirmStackName !== valid.stackName) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Removing Swarm snapshot schedule for ${valid.stackName} requires allowDestroy and typed confirmation.`,
      );
    }
    const script = [
      "set -eu",
      SWARM_GUARD_SCRIPT(valid.clusterId, valid.dataNodeId),
      `systemctl disable --now ${shellQuote(valid.timerName)} >/dev/null 2>&1 || true`,
      `rm -f ${shellQuote(`/etc/systemd/system/${valid.timerName}`)} ${shellQuote(`/etc/systemd/system/${valid.serviceName}`)} ${shellQuote(valid.scriptPath)}`,
      ...(valid.drill === undefined
        ? []
        : [
            `systemctl disable --now ${shellQuote(valid.drill.timerName)} >/dev/null 2>&1 || true`,
            `rm -f ${shellQuote(`/etc/systemd/system/${valid.drill.timerName}`)} ${shellQuote(`/etc/systemd/system/${valid.drill.serviceName}`)} ${shellQuote(valid.drill.scriptPath)}`,
          ]),
      "systemctl daemon-reload",
    ].join("\n");
    const res = await remote.run(script, { timeoutMs: 30_000 });
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Failed to remove Swarm snapshot schedule systemd units (exit code ${res.exitCode}).`,
      );
    }
    return;
  }

  const files = options.files;
  if (
    files === undefined ||
    sha256Hex(files.script) !== valid.scriptSha256 ||
    sha256Hex(files.serviceUnit) !== valid.serviceUnitSha256 ||
    sha256Hex(files.timerUnit) !== valid.timerUnitSha256
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "Swarm snapshot schedule files do not match the approved plan digests. Nothing was changed.",
    );
  }
  if (valid.drill !== undefined) {
    if (
      files.drill === undefined ||
      sha256Hex(files.drill.script) !== valid.drill.scriptSha256 ||
      sha256Hex(files.drill.serviceUnit) !== valid.drill.serviceUnitSha256 ||
      sha256Hex(files.drill.timerUnit) !== valid.drill.timerUnitSha256
    ) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        "Swarm restore drill files do not match the approved plan digests. Nothing was changed.",
      );
    }
  }

  const writeB64 = (target: string, content: string, mode: string) => [
    `mkdir -p ${shellQuote(target.slice(0, target.lastIndexOf("/")))}`,
    `printf '%s' ${shellQuote(Buffer.from(content, "utf8").toString("base64"))} | base64 -d > ${shellQuote(`${target}.tmp`)}`,
    `chmod ${mode} ${shellQuote(`${target}.tmp`)}`,
    `mv -f ${shellQuote(`${target}.tmp`)} ${shellQuote(target)}`,
  ];

  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(valid.clusterId, valid.dataNodeId),
    ...writeB64(valid.scriptPath, files.script, "0755"),
    ...writeB64(`/etc/systemd/system/${valid.serviceName}`, files.serviceUnit, "0644"),
    ...writeB64(`/etc/systemd/system/${valid.timerName}`, files.timerUnit, "0644"),
    ...(valid.drill !== undefined && files.drill !== undefined
      ? [
          ...writeB64(valid.drill.scriptPath, files.drill.script, "0755"),
          ...writeB64(
            `/etc/systemd/system/${valid.drill.serviceName}`,
            files.drill.serviceUnit,
            "0644",
          ),
          ...writeB64(
            `/etc/systemd/system/${valid.drill.timerName}`,
            files.drill.timerUnit,
            "0644",
          ),
        ]
      : []),
    "systemctl daemon-reload",
    `systemctl enable --now ${shellQuote(valid.timerName)}`,
    ...(valid.drill === undefined
      ? []
      : [`systemctl enable --now ${shellQuote(valid.drill.timerName)}`]),
  ].join("\n");

  const res = await remote.run(script, { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to install Swarm snapshot schedule systemd units (exit code ${res.exitCode}).`,
    );
  }
}
