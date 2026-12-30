// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts and Go templates for Docker CLI on remote host.
/**
 * Own Docker Swarm snapshot, scale-to-0, restore, drill, and systemd schedule adapter over SSH
 * (Feature 113, T11309, FR-11309..11311, ADR 0045 amendment).
 *
 * Key invariants:
 * - Online dumps & restores run via `docker exec` on the pinned `dataNodeId` task container (found
 *   by Swarm labels), never setting `attachable: true` on `internal` and never passing database
 *   passwords on command lines (B6).
 * - Stop-only snapshots & restores acquire `.swarm.lock` and `.snapshots/.held` (B4), write
 *   recorded replica counts in the single canonical `.snapshots/.swarm-scale` format BEFORE
 *   scaling any service to `0` (B3), never overwrite an existing unfinished record, scale via
 *   `docker service scale` (NEVER `docker stop`), wait for zero non-terminal tasks, verify archive
 *   integrity BEFORE emptying any volume, and keep services at `0` with a clear error if archive
 *   extraction fails mid-restore (L1).
 * - Scheduled snapshot and ADR 0034 restore drill systemd units install/remove only through a
 *   SHA-256 hash-bound plan (`SwarmSnapshotSchedulePlan`).
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import {
  canonicalJson,
  isPlanHash,
  OpsCrewError,
  SWARM_COMMAND_LOCK,
  SWARM_HOLD_STALE_SECONDS,
  sha256Hex,
  zodIssues,
} from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";
import {
  COMMAND_RUNS_MARK,
  commandsOverLines,
  holdFreeLines,
  releaseOverLines,
  SwarmCommandBusyError,
  SwarmHoldLostError,
  swarmEndCommandText,
} from "./swarm-hold";

const SWARM_STACK_RE = /^opscrew-[a-z0-9][a-z0-9-]{0,62}$/;
const SWARM_APP_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SWARM_SERVICE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SWARM_NODE_RE = /^[a-z0-9]{25}$/;
const SWARM_UNIT_RE = /^opscrew-swarm-(snapshot|drill)-[a-z0-9][a-z0-9-]{0,62}\.(service|timer)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SNAPSHOT_ID_RE = /^[0-9]{8}T[0-9]{6}Z$/;

/** How long a dump, a copy or a restore of one part may take. */
const COPY_TIMEOUT_MS = 6 * 60 * 60_000;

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
  status: z.enum(["scaled", "partial-restore"]).optional(),
  partialVolumes: z.array(z.string().regex(SWARM_SERVICE_RE)).optional(),
  services: z.record(z.string().regex(SWARM_SERVICE_RE), z.int().min(0).max(50)),
});
export type SwarmScaleRecord = z.output<typeof SwarmScaleRecordSchema>;

/**
 * Error thrown when a Swarm volume was emptied during restore and archive extraction then failed
 * (L1): callers MUST keep affected services at `0` replicas instead of booting half-restored data.
 */
export class SwarmVolumePartialRestoreError extends OpsCrewError {
  readonly keepScaledDown = true as const;
  /** True when what changed the data may still run, so nothing may be put back over it yet. */
  readonly mayRun: boolean;
  /** True when it was ended with its database's container, which Swarm starts again. */
  readonly restarts: boolean;
  constructor(message: string, hint: string, o: { mayRun?: boolean; restarts?: boolean } = {}) {
    super("COMMAND_FAILED", message, { hint });
    this.name = "SwarmVolumePartialRestoreError";
    this.mayRun = o.mayRun === true;
    this.restarts = o.restarts === true;
  }
}

/**
 * Canonical path of the crash-safe replica record on `dataNodeId` (B3): shared by BOTH the
 * TypeScript commands and `swarm-snapshot.sh` so either side recovers an interrupted run of the
 * other.
 */
export function swarmScaleRecordPath(app: string): string {
  if (!SWARM_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${app}".`);
  }
  return `${APPS_DIR}/${app}/.snapshots/.swarm-scale`;
}

/**
 * Formats a {@link SwarmScaleRecord} in the canonical line format shared with `swarm-snapshot.sh`: the
 * services in the record's order, in which they start again, a database before what needs it.
 */
export function serializeSwarmScaleRecord(record: SwarmScaleRecord): string {
  const valid = SwarmScaleRecordSchema.parse(record);
  const entries = Object.entries(valid.services);
  if (entries.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "Swarm scale record must list at least one service.");
  }
  const partials = [...new Set(valid.partialVolumes ?? [])].sort();
  return `${[
    "# version=1",
    `# stack=${valid.stack}`,
    `# cluster=${valid.clusterId}`,
    `# node=${valid.dataNodeId}`,
    `# reason=${valid.reason}`,
    ...(valid.status === "partial-restore" ? ["# status=partial-restore"] : []),
    ...(partials.length > 0 ? [`# partial-volumes=${partials.join(",")}`] : []),
    `# recorded=${valid.recordedAt}`,
    ...entries.map(([service, replicas]) => `${service}=${replicas}`),
  ].join("\n")}\n`;
}

/**
 * Parses the canonical `.snapshots/.swarm-scale` file written by either TypeScript or
 * `swarm-snapshot.sh` (B3).
 */
export function parseSwarmScaleRecordText(
  text: string,
  path: string,
  fallback?: Partial<Pick<SwarmScaleRecord, "stack" | "clusterId" | "dataNodeId" | "reason">>,
): SwarmScaleRecord {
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
        `Swarm scale record at ${path} has an invalid line "${line}"; refuse to proceed automatically.`,
        {
          hint: "Inspect the file on the Swarm manager and scale services back manually if needed.",
        },
      );
    }
    const service = line.slice(0, eq).trim();
    const rawCount = line.slice(eq + 1).trim();
    if (!SWARM_SERVICE_RE.test(service) || !/^[0-9]+$/.test(rawCount)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Swarm scale record at ${path} has an invalid entry "${line}"; refuse to proceed automatically.`,
        {
          hint: "Inspect the file on the Swarm manager and scale services back manually if needed.",
        },
      );
    }
    services[service] = Number.parseInt(rawCount, 10);
  }
  if (Object.keys(services).length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm scale record at ${path} lists no services; refuse to proceed automatically.`,
    );
  }
  const rawPartials = meta["partial-volumes"];
  const partialVolumes =
    rawPartials !== undefined && rawPartials !== ""
      ? rawPartials
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "")
      : undefined;
  const checked = SwarmScaleRecordSchema.safeParse({
    version: 1,
    stack: meta.stack ?? fallback?.stack ?? "",
    clusterId: meta.cluster ?? fallback?.clusterId ?? "",
    dataNodeId: meta.node ?? fallback?.dataNodeId ?? "",
    recordedAt: meta.recorded ?? "1970-01-01T00:00:00.000Z",
    reason: meta.reason ?? fallback?.reason ?? "snapshot",
    ...(meta.status === undefined ? {} : { status: meta.status }),
    ...(partialVolumes !== undefined && partialVolumes.length > 0 ? { partialVolumes } : {}),
    services,
  });
  if (!checked.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm scale record at ${path} is invalid: ${zodIssues(checked.error, 4)}`,
    );
  }
  return checked.data;
}

/**
 * Takes the app for the run `holder` under `.swarm.lock` (B4): writes `.snapshots/.held`, which blocks
 * deploys (`applySwarmPlan`) and rotations (`holdSwarmApp`), and shows that the run goes on
 * (`heldSwarmRemote`). A snapshot or a restore that was cut off gives way to it, and the unfinished
 * snapshot it left goes; one that still runs, or of which a command still does, a rotation and a
 * release command that runs don't.
 */
export async function acquireSwarmSnapshotHold(
  remote: RemoteExec,
  input: {
    app: string;
    clusterId: string;
    dataNodeId: string;
    holder: string;
  },
): Promise<void> {
  if (!SWARM_APP_RE.test(input.app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${input.app}".`);
  }
  const appDir = `${APPS_DIR}/${input.app}`;
  const lockFile = `${appDir}/.swarm.lock`;
  const holdFile = `${appDir}/.snapshots/.held`;
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    `mkdir -p ${shellQuote(`${appDir}/.snapshots`)}`,
    `exec 9>${shellQuote(lockFile)}`,
    "flock -w 60 9 || { echo 'Another deploy, rotation, or snapshot holds the Swarm lock.' >&2; exit 6; }",
    ...holdFreeLines(input.app, input.holder),
    ...releaseOverLines(input.app),
    ...commandsOverLines(input.app),
    'touch "$_hold_dir/.held-alive"',
    `printf '%s\\n' ${shellQuote(input.holder)} > ${shellQuote(`${holdFile}.tmp.$$`)}`,
    `mv -f ${shellQuote(`${holdFile}.tmp.$$`)} ${shellQuote(holdFile)}`,
    'rm -rf "$_hold_dir"/[0-9]*T*Z.partial',
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 150_000 });
  if (res.exitCode === 9) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A command of an earlier snapshot or restore of "${input.app}" still runs on your Docker Swarm, though that one lost its connection or was stopped. Nothing was changed.`,
      {
        hint: `Wait until it has ended, then try again: this check then passes. ${swarmEndCommandText(input.app)}`,
      },
    );
  }
  if (res.exitCode === 5) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The release command of a deploy of "${input.app}" still runs on your Docker Swarm, and it may write to the app's data. Nothing was changed.`,
      {
        hint: `Wait until it has ended (\`docker service ps opscrew-${input.app}_release\` on the manager shows it), then try again.`,
      },
    );
  }
  if (res.exitCode === 6 || res.exitCode === 7) {
    const runs = res.stderr.includes(COMMAND_RUNS_MARK)
      ? ` One of its commands runs now, also when its connection was lost. ${swarmEndCommandText(input.app)}`
      : "";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Another deploy, rotation, or snapshot is currently holding "${input.app}" on your Docker Swarm. Nothing was changed.`,
      {
        hint: `Wait for the other operation to finish and try again. A snapshot or restore that was cut off gives way ${SWARM_HOLD_STALE_SECONDS / 60} minutes after it stopped.${runs}`,
      },
    );
  }
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not acquire Swarm lock/hold for "${input.app}" (exit code ${res.exitCode}).`,
    );
  }
}

/** Releases `.snapshots/.held` under `.swarm.lock` ONLY if it still belongs to `holder` (B4). */
export async function releaseSwarmSnapshotHold(
  remote: RemoteExec,
  input: SwarmHoldInput,
): Promise<void> {
  await endHold(remote, input, 'rm -f "$_hold_dir/.held" "$_hold_dir/.held-alive"');
}

/**
 * Ends the run `holder` but leaves the app held: its services could not start again, or a restore
 * left half of the data. Deploys keep waiting, and the next snapshot or restore takes over at once.
 */
export async function leaveSwarmSnapshotHold(
  remote: RemoteExec,
  input: SwarmHoldInput,
): Promise<void> {
  await endHold(remote, input, 'rm -f "$_hold_dir/.held-alive"');
}

/** The run that ends its hold. */
export interface SwarmHoldInput {
  app: string;
  clusterId: string;
  dataNodeId: string;
  holder: string;
}

async function endHold(remote: RemoteExec, input: SwarmHoldInput, end: string): Promise<void> {
  if (!SWARM_APP_RE.test(input.app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${input.app}".`);
  }
  const appDir = `${APPS_DIR}/${input.app}`;
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    `_hold_dir=${shellQuote(`${appDir}/.snapshots`)}`,
    'mkdir -p "$_hold_dir"',
    `exec 9>${shellQuote(`${appDir}/.swarm.lock`)}`,
    "flock -w 60 9 || exit 6",
    `if [ -e "$_hold_dir/.held" ] && [ "$(cat "$_hold_dir/.held")" = ${shellQuote(input.holder)} ]; then`,
    `  ${end}`,
    "fi",
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 90_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not release Swarm hold for "${input.app}" (exit code ${res.exitCode}).`,
    );
  }
}

/** Reads the on-disk `.snapshots/.swarm-scale` record on the manager, or `undefined` when absent. */
export async function readSwarmScaleRecord(
  remote: RemoteExec,
  app: string,
  fallback?: Partial<Pick<SwarmScaleRecord, "stack" | "clusterId" | "dataNodeId" | "reason">>,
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
  return parseSwarmScaleRecordText(text, path, fallback);
}

/**
 * Atomically writes `record` in the canonical `.snapshots/.swarm-scale` format BEFORE scaling any
 * service down. Refuses (exit 8) if an existing scale record is already present so an interrupted
 * run's counts are never overwritten (B3).
 */
export async function writeSwarmScaleRecord(
  remote: RemoteExec,
  app: string,
  record: SwarmScaleRecord,
): Promise<void> {
  const valid = SwarmScaleRecordSchema.parse(record);
  const path = swarmScaleRecordPath(app);
  const dir = path.slice(0, path.lastIndexOf("/"));
  const body = serializeSwarmScaleRecord(valid);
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
  const res = await remote.run(script, { input: body, timeoutMs: 15_000 });
  if (res.exitCode === 8) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `An unfinished Swarm scale-to-0 record already exists at ${path}. OpsCrew will not overwrite it.`,
      {
        hint: "Re-run `opscrew snapshot` (or `opscrew restore <id>` if a restore stopped mid-way) to finish recovery.",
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

/**
 * Atomically replaces the `.snapshots/.swarm-scale` record of this run, whose counts stay as they
 * were recorded: with `status: "partial-restore"` no snapshot or schedule starts its services until
 * a restore has put back all of its `partialVolumes` (R1).
 */
export async function rewriteSwarmScaleRecord(
  remote: RemoteExec,
  app: string,
  record: SwarmScaleRecord,
): Promise<void> {
  const path = swarmScaleRecordPath(app);
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(record.clusterId, record.dataNodeId),
    `mkdir -p ${shellQuote(path.slice(0, path.lastIndexOf("/")))}`,
    `cat > ${shellQuote(`${path}.tmp`)}`,
    `mv -f ${shellQuote(`${path}.tmp`)} ${shellQuote(path)}`,
  ].join("\n");
  const res = await remote.run(script, {
    input: serializeSwarmScaleRecord(record),
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to update the Swarm scale record on the manager (exit code ${res.exitCode}).`,
    );
  }
}

/** Removes `.snapshots/.swarm-scale` once every service is verified back to its recorded count. */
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

/**
 * Removes what a snapshot or a restore left of an app whose stack is gone: its hold, its sign of life
 * and its record of what it stopped. A rotation's hold stays.
 */
export async function forgetSwarmSnapshotRun(remote: RemoteExec, app: string): Promise<void> {
  const record = swarmScaleRecordPath(app);
  const held = `${APPS_DIR}/${app}/.snapshots/.held`;
  const script = [
    "set -eu",
    `rm -f ${shellQuote(record)} ${shellQuote(`${held}-alive`)}`,
    `case "$(cat ${shellQuote(held)} 2>/dev/null || true)" in`,
    `  opscrew-swarm-scale-*|scheduled-snapshot*) rm -f ${shellQuote(held)} ;;`,
    "esac",
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not remove what an earlier snapshot or restore left in ${APPS_DIR}/${app}/.snapshots (exit code ${res.exitCode}).`,
    );
  }
}

/**
 * True while a snapshot or a restore of `app`, by hand or on the schedule, goes on, or a command of
 * one whose connection was lost. Read-only.
 */
export async function swarmRunGoesOn(remote: RemoteExec, app: string): Promise<boolean> {
  if (!SWARM_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${app}".`);
  }
  const script = [
    `cd ${shellQuote(`${APPS_DIR}/${app}`)} || exit 1`,
    // Each lock is only tried, and let go at once.
    '_free() { [ ! -e "$1" ] || ( flock -n 8 ) 8< "$1"; }',
    `_free ${SWARM_COMMAND_LOCK} || { echo running; exit 0; }`,
    'case "$(cat .snapshots/.held 2>/dev/null)" in',
    '  "") ;;',
    "  scheduled-snapshot*) _free .swarm.lock || echo running ;;",
    "  opscrew-swarm-scale-*)",
    '    _seen="$(stat -c %Y .snapshots/.held-alive 2>/dev/null || echo 0)"',
    `    [ "$(($(date +%s) - _seen))" -ge ${SWARM_HOLD_STALE_SECONDS} ] || echo running ;;`,
    "  *) echo running ;;",
    "esac",
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read whether a snapshot or a restore of "${app}" runs (exit code ${res.exitCode}).`,
    );
  }
  return res.stdout.trim() === "running";
}

/** The refusal for a service of the plan that the stack doesn't have (yet). */
function notDeployed(full: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The service ${full} isn't on your Docker Swarm, though the plan has it. Nothing was changed.`,
    { hint: "Run `opscrew provision` first, which deploys it, then try again." },
  );
}

/** The image each of the stack's `services` runs, by service, without those it doesn't have. */
export async function inspectSwarmServiceImages(
  remote: RemoteExec,
  stackName: string,
  services: readonly string[],
): Promise<Map<string, string>> {
  if (!SWARM_STACK_RE.test(stackName) || !services.every((name) => SWARM_SERVICE_RE.test(name))) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm stack or service name.");
  }
  const script = services.map(
    (name) =>
      `docker service inspect --format 'image ${name} {{.Spec.TaskTemplate.ContainerSpec.Image}}' ${shellQuote(`${stackName}_${name}`)} 2>/dev/null || true`,
  );
  const res = await remote.run(script.join("\n"), { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read the images of the services of ${stackName} (exit code ${res.exitCode}).`,
    );
  }
  return new Map(
    [...res.stdout.matchAll(/^image ([a-z0-9_-]+) (\S+)$/gm)].map((match) => [
      match[1] ?? "",
      match[2] ?? "",
    ]),
  );
}

/** The services of the stack that have a copy running or wanted, by their names in the stack. */
export async function runningSwarmServices(
  remote: RemoteExec,
  stackName: string,
): Promise<string[]> {
  if (!SWARM_STACK_RE.test(stackName)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm stack "${stackName}".`);
  }
  const res = await remote.run(
    `docker service ls --format '{{.Name}} {{.Replicas}}' --filter ${shellQuote(`label=com.docker.stack.namespace=${stackName}`)}`,
    { timeoutMs: 15_000 },
  );
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not list the services of ${stackName} (exit code ${res.exitCode}). Nothing was changed.`,
    );
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([name, copies]) => name?.startsWith(`${stackName}_`) && copies !== "0/0")
    .map(([name]) => (name ?? "").slice(stackName.length + 1));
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
  if (/no such service/i.test(res.stderr)) throw notDeployed(full);
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read replica count of Swarm service ${full} (exit code ${res.exitCode}).`,
    );
  }
  const raw = res.stdout.trim();
  if (!/^[0-9]+$/.test(raw)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Unexpected replica count "${raw}" for Swarm service ${full}.`,
    );
  }
  const count = Number.parseInt(raw, 10);
  if (!Number.isInteger(count) || count < 0 || count > 50) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Unexpected replica count "${raw}" for Swarm service ${full}.`,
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
 * Runs an online dump inside the running backing-service task container on `dataNodeId`, writing
 * atomically via `.tmp` + `mv`, and returns the dump file size in bytes.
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
): Promise<{ size: number }> {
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
    "umask 077",
    `docker exec "$_cid" sh -c ${shellQuote(input.dumpCommand)} > ${shellQuote(`${input.targetPath}.tmp`)}`,
    `[ -s ${shellQuote(`${input.targetPath}.tmp`)} ] || { rm -f ${shellQuote(`${input.targetPath}.tmp`)}; exit 5; }`,
    `mv -f ${shellQuote(`${input.targetPath}.tmp`)} ${shellQuote(input.targetPath)}`,
    `stat -c %s ${shellQuote(input.targetPath)}`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: input.timeoutMs ?? COPY_TIMEOUT_MS });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Online Swarm dump of ${full} failed on dataNodeId (exit code ${res.exitCode}).`,
    );
  }
  const size = Number.parseInt(res.stdout.trim().split(/\r?\n/).at(-1) ?? "0", 10);
  return { size: Number.isFinite(size) && size >= 0 ? size : 0 };
}

/**
 * Restores an online database dump into its running task container on `dataNodeId` over stdin
 * using a secret-safe restore command (no passwords on argv, B1 & B6).
 */
export async function swarmOnlineRestore(
  remote: RemoteExec,
  input: {
    clusterId: string;
    dataNodeId: string;
    stackName: string;
    serviceName: string;
    restoreCommand: string;
    archivePath: string;
    timeoutMs?: number;
  },
): Promise<void> {
  if (!SWARM_STACK_RE.test(input.stackName) || !SWARM_SERVICE_RE.test(input.serviceName)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm stack or service name.");
  }
  const full = `${input.stackName}_${input.serviceName}`;
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    `[ -s ${shellQuote(input.archivePath)} ] || { echo "Snapshot dump file is missing or empty." >&2; exit 5; }`,
    `_cid="$(docker ps -q --filter ${shellQuote(`label=com.docker.stack.namespace=${input.stackName}`)} --filter ${shellQuote(`label=com.docker.swarm.service.name=${full}`)} --filter status=running | head -n 1)"`,
    'if [ -z "$_cid" ]; then',
    `  echo ${shellQuote(`No running container found for ${full} on dataNodeId.`)} >&2`,
    "  exit 4",
    "fi",
    // Its output goes nowhere: written to a lost connection, it would end the client but not the load.
    `docker exec -i "$_cid" sh -c ${shellQuote(input.restoreCommand)} < ${shellQuote(input.archivePath)} >/dev/null 2>&1 || {`,
    "  _failed=$?",
    '  if [ "$_failed" -ne 125 ] && [ "$_failed" -le 128 ]; then exit 11; fi',
    // Docker's own failure, or a client that was killed: the load in the container may go on. It ends
    // with the container, before this script lets the next command go.
    `  docker kill "$_cid" >/dev/null 2>&1 || [ "$(docker inspect --format '{{.State.Running}}' "$_cid" 2>/dev/null)" = false ] || exit ${LOAD_MAY_RUN}`,
    `  exit ${LOAD_KILLED}`,
    "}",
  ].join("\n");
  await runRestore(remote, script, input.timeoutMs, {
    what: full,
    // The guard, no container, or no dump: nothing was restored yet.
    untouched: [3, 4, 5],
    file: input.archivePath,
  });
}

/** Exit status of a restore whose load may still run in the database's container. */
const LOAD_MAY_RUN = 14;
/** Exit status of a restore whose load was ended with the database's container. */
const LOAD_KILLED = 15;

/**
 * Runs the restore `script` of `what`. Unless it says itself that it changed nothing (a status in
 * `untouched`), the data may be half changed: also after a lost connection and a time-out.
 */
async function runRestore(
  remote: RemoteExec,
  script: string,
  timeoutMs: number | undefined,
  o: { what: string; file: string; untouched: readonly number[] },
): Promise<void> {
  const file = o.file.slice(o.file.lastIndexOf("/") + 1);
  const partial = (
    why: string,
    cause?: unknown,
    load: { mayRun?: boolean; restarts?: boolean } = {},
  ) =>
    Object.assign(
      new SwarmVolumePartialRestoreError(
        `Restoring ${o.what} from ${file} failed after touching its data (${why}), so it may be half restored.`,
        "Run `opscrew restore <id>` with a known-good snapshot to finish restoring and start the services again.",
        load,
      ),
      cause === undefined ? {} : { cause },
    );
  let res: CommandResult;
  try {
    res = await remote.run(script, { timeoutMs: timeoutMs ?? COPY_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof SwarmHoldLostError || error instanceof SwarmCommandBusyError) throw error;
    throw partial("the connection to the server was lost", error);
  }
  if (res.timedOut === true) throw partial("it took too long");
  if (res.exitCode === 0) return;
  if (res.exitCode === LOAD_MAY_RUN) {
    const why = "Docker lost sight of the load, and OpsCrew could not end it";
    throw partial(why, undefined, { mayRun: true });
  }
  if (res.exitCode === LOAD_KILLED) {
    const why =
      "Docker lost sight of the load, so OpsCrew ended it by stopping the database's container, which Swarm starts again";
    throw partial(why, undefined, { restarts: true });
  }
  if (!o.untouched.includes(res.exitCode)) throw partial(`exit code ${res.exitCode}`);
  if (res.exitCode === IN_USE) throw stillInUse(o.what, res.stderr);
  if (res.exitCode === NO_VOLUME) throw noVolume(res.stderr);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    res.exitCode === 10
      ? `Snapshot archive ${file} for ${o.what} is missing or failed its integrity check; the live volume was not modified.`
      : `Restoring ${o.what} from ${file} could not start (exit code ${res.exitCode}); its data was not modified.`,
    {
      hint: "Try again with another snapshot (each is a folder in the app's .snapshots on the manager), or check the archive there.",
    },
  );
}

/** Exit status of a script that found a container still using the folder it must have alone. */
const IN_USE = 12;
/** Exit status of a script that found no such volume, which `docker run` would make, empty. */
const NO_VOLUME = 13;

/** Shell lines that go on only when each of `volumes` is on this node (exit {@link NO_VOLUME}). */
function volumeLines(volumes: readonly string[]): string[] {
  return volumes.map(
    (volume) =>
      `docker volume inspect ${shellQuote(volume)} >/dev/null 2>&1 || { echo ${shellQuote(`__OPSCREW_NO_VOLUME__=${volume}`)} >&2; exit ${NO_VOLUME}; }`,
  );
}

/** The refusal of {@link volumeLines}, naming the volume. */
function noVolume(stderr: string): OpsCrewError {
  const volume = /^__OPSCREW_NO_VOLUME__=(.*)$/m.exec(stderr)?.[1] ?? "of one of the app's folders";
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The volume ${volume} isn't on your Docker Swarm's data node, so there is no folder to copy or to put back. Nothing was changed in the app's data.`,
    { hint: "Run `opscrew provision` first, which makes it with the app's stack, then try again." },
  );
}

/** Shell lines that go on only when no container on this node mounts `volume` (exit {@link IN_USE}). */
function aloneLines(volume: string): string[] {
  // A plain assignment, so that a `docker ps` that fails ends the script.
  const read = `_users="$(docker ps --filter ${shellQuote(`volume=${volume}`)} --format '{{.Names}}')"`;
  return [
    // Docker may take a moment to end the last container of a service that Swarm says has stopped.
    "_tries=10",
    read,
    'while [ -n "$_users" ] && [ "$_tries" -gt 0 ]; do',
    "  _tries=$((_tries - 1))",
    "  sleep 1",
    `  ${read}`,
    "done",
    'if [ -n "$_users" ]; then',
    "  printf '__OPSCREW_IN_USE__=%s\\n' \"$(printf '%s' \"$_users\" | tr '\\n' ' ')\" >&2",
    `  exit ${IN_USE}`,
    "fi",
  ];
}

/** The refusal of {@link aloneLines}, naming what still uses `volume`. */
function stillInUse(volume: string, stderr: string): OpsCrewError {
  const users = (/^__OPSCREW_IN_USE__=(.*)$/m.exec(stderr)?.[1] ?? "").split(" ").filter(Boolean);
  // A task's container is `<service>.<copy>.<task>`.
  const names = [...new Set(users.map((name) => name.replace(/\.\d+\.[a-z0-9]+$/, "")))];
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${names.join(", ")} still ${names.length === 1 ? "uses" : "use"} the volume ${volume} after OpsCrew stopped the services of the plan that mount it, so its files could change meanwhile. OpsCrew did not touch them.`,
    {
      hint: "A service that the plan no longer has goes with the next `opscrew provision`. A container that isn't the stack's must be stopped or end by itself first. Then try again.",
    },
  );
}

/**
 * Tars or restores a Swarm volume `<stackName>_<volumeName>` on `dataNodeId` using a one-shot
 * `--rm --network none` container while its owning service is scaled to 0.
 *
 * Safety invariants (L1):
 * - Backup writes to `<file>.tmp`, verifies archive integrity (`tar -tf` / `tar -tzf`), and
 *   atomically moves into place (`mv -f`).
 * - Restore verifies archive integrity BEFORE emptying `/data`, never hides deletion errors
 *   (`find /data -mindepth 1 -delete` under `set -eu`), and throws
 *   {@link SwarmVolumePartialRestoreError} (`keepScaledDown: true`) if it fails, is cut off or takes
 *   too long after that, so services stay at `0` rather than starting a half-restored volume.
 * - Both refuse while a container still mounts the volume, but for a copy made while everything runs
 *   (`live`).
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
    /** A copy made while the services that use the volume run (`snapshot: "live"`). */
    live?: boolean;
    timeoutMs?: number;
  },
): Promise<{ size?: number }> {
  if (!SWARM_STACK_RE.test(input.stackName) || !SWARM_SERVICE_RE.test(input.volumeKey)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm stack or volume key.");
  }
  const volume = `${input.stackName}_${input.volumeKey}`;
  const dir = input.archivePath.slice(0, input.archivePath.lastIndexOf("/"));
  const file = input.archivePath.slice(input.archivePath.lastIndexOf("/") + 1);
  const gzip = file.endsWith(".gz") || file.endsWith(".tgz");
  const createFlag = gzip ? "-czf" : "-cf";
  const verifyFlag = gzip ? "-tzf" : "-tf";
  const extractFlag = gzip ? "-xzf" : "-xf";

  const inner =
    input.mode === "backup"
      ? [
          "set -eu",
          "umask 077",
          `tar -C /data ${createFlag} ${shellQuote(`/out/${file}.tmp`)} .`,
          `tar ${verifyFlag} ${shellQuote(`/out/${file}.tmp`)} >/dev/null`,
          `mv -f ${shellQuote(`/out/${file}.tmp`)} ${shellQuote(`/out/${file}`)}`,
        ].join(" && ")
      : [
          "set -eu",
          `if ! [ -s ${shellQuote(`/out/${file}`)} ] || ! tar ${verifyFlag} ${shellQuote(`/out/${file}`)} >/dev/null; then echo "Snapshot archive failed integrity check before touching the volume." >&2; exit 10; fi`,
          'if ! find /data -mindepth 1 -delete; then echo "Emptying the volume failed; keeping services scaled to 0." >&2; exit 11; fi',
          `if ! tar -C /data ${extractFlag} ${shellQuote(`/out/${file}`)}; then echo "Extraction failed after emptying the volume; keeping services scaled to 0." >&2; exit 11; fi`,
        ].join("; ");

  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    ...volumeLines([volume]),
    ...(input.live === true ? [] : aloneLines(volume)),
    `mkdir -p ${shellQuote(dir)}`,
    // A restore's output goes nowhere, as a database's load: a lost connection would end the client,
    // but not the container.
    `docker run --rm --network none -v ${shellQuote(`${volume}:/data${input.mode === "backup" ? ":ro" : ""}`)} -v ${shellQuote(`${dir}:/out${input.mode === "restore" ? ":ro" : ""}`)} ${shellQuote(input.busyboxImage)} sh -c ${shellQuote(inner)}${input.mode === "restore" ? " >/dev/null 2>&1" : ""}`,
    ...(input.mode === "backup" ? [`stat -c %s ${shellQuote(input.archivePath)}`] : []),
  ].join("\n");

  if (input.mode === "restore") {
    await runRestore(remote, script, input.timeoutMs, {
      what: volume,
      // The guard, a bad archive, a container that still uses the volume, or no volume.
      untouched: [3, 10, IN_USE, NO_VOLUME],
      file,
    });
    return {};
  }
  const res = await remote.run(script, { timeoutMs: input.timeoutMs ?? COPY_TIMEOUT_MS });
  if (res.exitCode === IN_USE) throw stillInUse(volume, res.stderr);
  if (res.exitCode === NO_VOLUME) throw noVolume(res.stderr);
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Swarm volume backup for ${volume} failed (exit code ${res.exitCode}).`,
    );
  }
  const size = Number.parseInt(res.stdout.trim().split(/\r?\n/).at(-1) ?? "0", 10);
  return { size: Number.isFinite(size) && size >= 0 ? size : 0 };
}

/** Removes the unfinished snapshot `id`, whose copies would only fill the disk. */
export async function discardOwnSwarmSnapshot(
  remote: RemoteExec,
  input: { app: string; id: string },
): Promise<void> {
  if (!SWARM_APP_RE.test(input.app) || !SNAPSHOT_ID_RE.test(input.id)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm app name or snapshot id.");
  }
  const partial = `${APPS_DIR}/${input.app}/.snapshots/${input.id}.partial`;
  const res = await remote.run(`rm -rf ${shellQuote(partial)}`, { timeoutMs: 5 * 60_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError("COMMAND_FAILED", `Could not remove ${partial} on the manager.`);
  }
}

/**
 * The disk that holds the app's snapshots on the data node, and how much the files of the stack's
 * volumes `volumeKeys` take, in KiB, read without changing anything.
 */
export async function readSwarmSnapshotRoom(
  remote: RemoteExec,
  input: { app: string; stackName: string; volumeKeys: readonly string[]; busyboxImage: string },
): Promise<{ totalKb: number; freeKb: number; dataKb: number }> {
  if (
    !SWARM_APP_RE.test(input.app) ||
    !SWARM_STACK_RE.test(input.stackName) ||
    !input.volumeKeys.every((key) => SWARM_SERVICE_RE.test(key))
  ) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm app, stack or volume name.");
  }
  const mounts = input.volumeKeys.map((key) =>
    ["-v", shellQuote(`${input.stackName}_${key}:/size/${key}:ro`)].join(" "),
  );
  const script = [
    "set -eu",
    ...volumeLines(input.volumeKeys.map((key) => `${input.stackName}_${key}`)),
    // The app's folder may not hold a snapshot yet.
    `df -Pk ${shellQuote(`${APPS_DIR}/${input.app}`)} | awk 'NR == 2 { print "disk", $2, $4 }'`,
    ...(mounts.length === 0
      ? []
      : [
          `docker run --rm --network none ${mounts.join(" ")} ${shellQuote(input.busyboxImage)} du -sk /size | awk '{ print "data", $1 }'`,
        ]),
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 10 * 60_000 });
  if (res.exitCode === NO_VOLUME) throw noVolume(res.stderr);
  const disk = /^disk (\d+) (\d+)$/m.exec(res.stdout);
  const data = mounts.length === 0 ? ["", "0"] : /^data (\d+)$/m.exec(res.stdout);
  if (res.exitCode !== 0 || disk === null || data === null) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "Could not read the free disk on your Docker Swarm's data node. Nothing was changed.",
    );
  }
  return { totalKb: Number(disk[1]), freeKb: Number(disk[2]), dataKb: Number(data[1]) };
}

/**
 * What a snapshot by hand records of its start: the manager's own time, which the scheduled ones have
 * too, and the generation of each service's values that `generations`, a file in the app's folder,
 * names (`<service> <generation>`, one a line).
 */
export async function readSwarmSnapshotStart(
  remote: RemoteExec,
  input: { app: string; generations: string },
): Promise<{ time: Date; generations: Map<string, number> }> {
  if (!SWARM_APP_RE.test(input.app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${input.app}".`);
  }
  const file = shellQuote(`${APPS_DIR}/${input.app}/${input.generations}`);
  const script = [
    "date -u +'time %Y-%m-%dT%H:%M:%SZ'",
    `if [ -f ${file} ]; then sed 's/^/generation /' ${file}; fi`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 15_000 });
  const time = /^time (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/m.exec(res.stdout)?.[1];
  if (res.exitCode !== 0 || time === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read the time of your Docker Swarm's manager (exit code ${res.exitCode}).`,
    );
  }
  return {
    time: new Date(time),
    generations: new Map(
      [...res.stdout.matchAll(/^generation (\S+) ([1-9]\d*)$/gm)].map(([, service, n]) => [
        service ?? "",
        Number(n),
      ]),
    ),
  };
}

/**
 * Atomically writes `about.json` inside `<app>/.snapshots/<id>.partial` and renames it into place
 * as `<app>/.snapshots/<id>` (B1).
 */
export async function finalizeOwnSwarmSnapshot(
  remote: RemoteExec,
  input: {
    app: string;
    clusterId: string;
    dataNodeId: string;
    id: string;
    aboutJson: string;
  },
): Promise<void> {
  if (!SWARM_APP_RE.test(input.app) || !SNAPSHOT_ID_RE.test(input.id)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm app name or snapshot id.");
  }
  const partial = `${APPS_DIR}/${input.app}/.snapshots/${input.id}.partial`;
  const finalDir = `${APPS_DIR}/${input.app}/.snapshots/${input.id}`;
  const script = [
    "set -eu",
    SWARM_GUARD_SCRIPT(input.clusterId, input.dataNodeId),
    `mkdir -p ${shellQuote(partial)}`,
    `cat > ${shellQuote(`${partial}/about.json.tmp`)}`,
    `mv -f ${shellQuote(`${partial}/about.json.tmp`)} ${shellQuote(`${partial}/about.json`)}`,
    `mv ${shellQuote(partial)} ${shellQuote(finalDir)}`,
  ].join("\n");
  const res = await remote.run(script, { input: `${input.aboutJson}\n`, timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not finalize Own Swarm snapshot ${input.id} (exit code ${res.exitCode}).`,
    );
  }
}

/** Reads all complete `about.json` files from `/srv/apps/<app>/.snapshots` on the manager (B1). */
export async function listOwnSwarmSnapshots(remote: RemoteExec, app: string): Promise<string[]> {
  if (!SWARM_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${app}".`);
  }
  const dir = `${APPS_DIR}/${app}/.snapshots`;
  const script = [
    `if [ -d ${shellQuote(dir)} ]; then`,
    `  for d in ${shellQuote(dir)}/[0-9]*; do`,
    '    if [ -f "$d/about.json" ]; then cat "$d/about.json"; printf "\\n"; fi',
    "  done",
    "fi",
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 20_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not list Own Swarm snapshots in ${dir} (exit code ${res.exitCode}).`,
    );
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"));
}

/**
 * Read-only check on the Own Swarm manager for whether snapshot or drill systemd units/scripts
 * currently exist on disk (R3), so provision/destroy remove stale schedules even after
 * `snapshots.schedule` is removed from `plan.yaml`.
 */
export async function inspectOwnSwarmSnapshotSchedule(
  remote: RemoteExec,
  app: string,
): Promise<{ hasSnapshot: boolean; hasDrill: boolean }> {
  if (!SWARM_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${app}".`);
  }
  const snapTimer = `/etc/systemd/system/opscrew-swarm-snapshot-${app}.timer`;
  const snapService = `/etc/systemd/system/opscrew-swarm-snapshot-${app}.service`;
  const snapScript = `${APPS_DIR}/${app}/swarm-snapshot.sh`;
  const drillTimer = `/etc/systemd/system/opscrew-swarm-drill-${app}.timer`;
  const drillService = `/etc/systemd/system/opscrew-swarm-drill-${app}.service`;
  const drillScript = `${APPS_DIR}/${app}/swarm-drill.sh`;
  const script = [
    `if [ -e ${shellQuote(snapTimer)} ] || [ -e ${shellQuote(snapService)} ] || [ -e ${shellQuote(snapScript)} ]; then echo "HAS_SNAPSHOT=1"; else echo "HAS_SNAPSHOT=0"; fi`,
    `if [ -e ${shellQuote(drillTimer)} ] || [ -e ${shellQuote(drillService)} ] || [ -e ${shellQuote(drillScript)} ]; then echo "HAS_DRILL=1"; else echo "HAS_DRILL=0"; fi`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not inspect Own Swarm snapshot schedule files for "${app}" (exit code ${res.exitCode}).`,
    );
  }
  return {
    hasSnapshot: res.stdout.includes("HAS_SNAPSHOT=1"),
    hasDrill: res.stdout.includes("HAS_DRILL=1"),
  };
}

/** Read-only schedule & drill log probe for `opscrew status` on Own Swarm (B1, R7). */
export async function readOwnSwarmScheduleStatus(
  remote: RemoteExec,
  app: string,
): Promise<{
  timerActive: boolean;
  drillTimerActive: boolean;
  serviceResult: string;
  drillServiceResult: string;
  drillLog: string;
  snapshots: string[];
}> {
  if (!SWARM_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm app name "${app}".`);
  }
  const dir = `${APPS_DIR}/${app}/.snapshots`;
  const timer = `opscrew-swarm-snapshot-${app}.timer`;
  const service = `opscrew-swarm-snapshot-${app}.service`;
  const drillTimer = `opscrew-swarm-drill-${app}.timer`;
  const drillService = `opscrew-swarm-drill-${app}.service`;
  const script = [
    `echo "---TIMER---"`,
    `systemctl is-active ${shellQuote(timer)} 2>/dev/null || true`,
    `echo "---SERVICE_RESULT---"`,
    `systemctl show -p Result --value ${shellQuote(service)} 2>/dev/null || true`,
    `echo "---DRILL_TIMER---"`,
    `systemctl is-active ${shellQuote(drillTimer)} 2>/dev/null || true`,
    `echo "---DRILL_SERVICE_RESULT---"`,
    `systemctl show -p Result --value ${shellQuote(drillService)} 2>/dev/null || true`,
    `echo "---DRILL_LOG---"`,
    `if [ -f ${shellQuote(`${dir}/drills.log`)} ]; then tail -n 5 ${shellQuote(`${dir}/drills.log`)}; fi`,
    `echo "---SNAPSHOTS---"`,
    `if [ -d ${shellQuote(dir)} ]; then for d in ${shellQuote(dir)}/[0-9]*; do if [ -f "$d/about.json" ]; then cat "$d/about.json"; printf "\\n"; fi; done; fi`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 20_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read Own Swarm snapshot status for "${app}" (exit code ${res.exitCode}).`,
    );
  }
  const section = (name: string) => {
    const marker = `---${name}---`;
    const idx = res.stdout.indexOf(marker);
    if (idx < 0) return "";
    const rest = res.stdout.slice(idx + marker.length);
    const next = rest.indexOf("\n---");
    return (next < 0 ? rest : rest.slice(0, next)).trim();
  };
  return {
    timerActive: section("TIMER") === "active",
    drillTimerActive: section("DRILL_TIMER") === "active",
    serviceResult: section("SERVICE_RESULT"),
    drillServiceResult: section("DRILL_SERVICE_RESULT"),
    drillLog: section("DRILL_LOG"),
    snapshots: section("SNAPSHOTS")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("{")),
  };
}

// --- Hash-approved systemd schedule & ADR 0034 drill plan ---------------------------------------

export const SWARM_SNAPSHOT_SCHEDULE_PLAN_VERSION = 1;

const DrillUnitsPlanSchema = z.strictObject({
  serviceName: z.string().regex(SWARM_UNIT_RE),
  timerName: z.string().regex(SWARM_UNIT_RE),
  scriptPath: z.string().min(1),
  scriptSha256: z.string().regex(SHA256_RE).optional(),
  serviceUnitSha256: z.string().regex(SHA256_RE).optional(),
  timerUnitSha256: z.string().regex(SHA256_RE).optional(),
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
  /** Optional stale drill timer/unit/script to remove when installing snapshot-only schedule (R3). */
  removeDrill: z
    .strictObject({
      serviceName: z.string().regex(SWARM_UNIT_RE),
      timerName: z.string().regex(SWARM_UNIT_RE),
      scriptPath: z.string().min(1),
    })
    .optional(),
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
  removeDrillMeta?: { serviceName: string; timerName: string; scriptPath: string };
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
    ...(input.drillMeta !== undefined &&
    (input.action === "remove" || input.files?.drill !== undefined)
      ? {
          drill: {
            serviceName: input.drillMeta.serviceName,
            timerName: input.drillMeta.timerName,
            scriptPath: input.drillMeta.scriptPath,
            ...(input.files?.drill === undefined
              ? {}
              : {
                  scriptSha256: sha256Hex(input.files.drill.script),
                  serviceUnitSha256: sha256Hex(input.files.drill.serviceUnit),
                  timerUnitSha256: sha256Hex(input.files.drill.timerUnit),
                }),
          },
        }
      : {}),
    ...(input.removeDrillMeta === undefined ? {} : { removeDrill: input.removeDrillMeta }),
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
    ...(valid.removeDrill === undefined
      ? []
      : [
          `systemctl disable --now ${shellQuote(valid.removeDrill.timerName)} >/dev/null 2>&1 || true`,
          `rm -f ${shellQuote(`/etc/systemd/system/${valid.removeDrill.timerName}`)} ${shellQuote(`/etc/systemd/system/${valid.removeDrill.serviceName}`)} ${shellQuote(valid.removeDrill.scriptPath)}`,
        ]),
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
