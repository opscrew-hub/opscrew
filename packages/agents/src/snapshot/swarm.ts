/**
 * Docker Swarm snapshot, crash-safe scale-to-0, restore, and ADR 0034 restore-drill orchestration
 * for Own Swarm (SSH), plus the explicit Portainer Swarm refusal for manual snapshot/restore/drill
 * commands (Feature 113, T11309, FR-11309..11311).
 *
 * Wired directly into `takeSnapshot`, `restoreSnapshot`, and `drillSnapshot` (B1):
 * - NEVER runs `docker stop` on a Swarm task container (Swarm respawns it immediately).
 * - Uses ONE canonical `.swarm-scale` format shared by TypeScript and `swarm-snapshot.sh` (B3).
 * - A whole snapshot or restore holds the app ({@link underSwarmHold}) before it reads or writes
 *   `.swarm-scale`, and lets go only after every service is scaled back (B4, R1).
 * - A restore marks `# status=partial-restore` before it changes any data and until all of it is back
 *   (`swarm-restore.ts`), so one that is cut off leaves the services at `0` (`L1`, `R1`); snapshots
 *   and timers refuse to start them until a completed `opscrew restore` clears it.
 * - On Portainer Swarm, scheduled online snapshots & scheduled ADR 0034 drills run in the
 *   `dataNodeId`-pinned static `opscrew-<app>-snapshots` stack; manual `snapshot`, `restore`, and
 *   `restore --drill` are refused honestly (R4) because Portainer's Docker proxy cannot pin
 *   one-off containers to `dataNodeId`, attach them to a non-`attachable` `_internal` network, or
 *   lock out webhook deploys while scaling services to `0`.
 */
import { randomBytes } from "node:crypto";
import {
  acquireSwarmSnapshotHold,
  clearSwarmScaleRecord,
  discardOwnSwarmSnapshot,
  finalizeOwnSwarmSnapshot,
  heldSwarmRemote,
  inspectSwarmHost,
  inspectSwarmServiceImages,
  inspectSwarmServiceReplicas,
  leaveSwarmSnapshotHold,
  listOwnSwarmSnapshots,
  readSwarmScaleRecord,
  readSwarmSnapshotRoom,
  readSwarmSnapshotStart,
  releaseSwarmSnapshotHold,
  rewriteSwarmScaleRecord,
  SwarmHoldLostError,
  type SwarmScaleRecord,
  SwarmVolumePartialRestoreError,
  scaleSwarmService,
  swarmEndCommandText,
  swarmOnlineDump,
  swarmRunGoesOn,
  swarmStackName,
  swarmVolumeArchive,
  waitSwarmTasksStopped,
  writeSwarmScaleRecord,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { errorText, listText, OpsCrewError, plural, SWARM_HOLD_STALE_SECONDS } from "@opscrew/core";
import {
  COMPANION_FOLDERS_SERVICE,
  DRILL_NO_DATABASE,
  type DrillRecord,
  type DrillResult,
  IMAGES,
  OWN_SWARM_DRILL_LABEL,
  OWN_SWARM_DRILL_LOCK,
  ownSwarmDrillCleanupShell,
  SNAPSHOT_GENERATIONS,
  type SnapshotPart,
  shellQuote,
  snapshotParts,
  swarmDrillContainerInitEnv,
  swarmDrillReadinessCommand,
  swarmDrillStackName,
  swarmFolderPart,
  swarmFolderServices,
  swarmOnlineExecCountCommand,
  swarmOnlineExecDumpCommand,
  swarmOnlineExecRestoreCommand,
  swarmPartVolumeKey,
  swarmStopWaitSeconds,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { resolveOwnSwarmNode } from "../own/swarm";
import { NOTHING_CHANGED } from "../promote/shared";
import { sizeText } from "../retarget/texts";
import { connectOwnServer } from "../shared/own-server";
import { drillCommandText } from "./drill-core";
import { drillReport } from "./drill-report";
import type { SnapshotRun } from "./run";
import { type About, AboutSchema, snapshotIdAt } from "./store";
import type { DrillReport, DrillRequest, SnapshotService, TakenSnapshot } from "./types";

/** Where an app runs on the user's own Docker Swarm. */
export interface SwarmPlace {
  app: string;
  stackName: string;
  clusterId: string;
  dataNodeId: string;
}

/**
 * Runs `work` as the one snapshot or restore of the app at a time: it holds the app
 * (`.snapshots/.held`) with an id of its own, and each command of the `RemoteExec` that `work` gets
 * shows that the run goes on. A run that was cut off gives way to this one. When services stay
 * stopped at the end (a restore stopped halfway, or they could not start), the app stays held, and
 * the next run takes over at once. What `work` did stands when the app can't be let go after it.
 */
export async function underSwarmHold<T>(
  remote: RemoteExec,
  place: SwarmPlace,
  reporter: Pick<SnapshotRun["deps"]["reporter"], "warn">,
  work: (held: RemoteExec) => Promise<T>,
): Promise<T> {
  const { app, clusterId, dataNodeId } = place;
  const holder = `opscrew-swarm-scale-${app}-${randomBytes(6).toString("hex")}`;
  const hold = { app, clusterId, dataNodeId, holder };
  await acquireSwarmSnapshotHold(remote, hold);
  const held = heldSwarmRemote(remote, hold);
  const end = async () => {
    const record = await readSwarmScaleRecord(held, app, {
      stack: place.stackName,
      clusterId,
      dataNodeId,
    });
    if (record === undefined) await releaseSwarmSnapshotHold(remote, hold);
    else await leaveSwarmSnapshotHold(remote, hold);
  };
  let result: T;
  try {
    result = await work(held);
  } catch (error) {
    // Without a connection it can't let go: the hold then gives way by itself after a while.
    if (!(error instanceof SwarmHoldLostError)) await end().catch(() => undefined);
    throw error;
  }
  await end().catch((error: unknown) =>
    reporter.warn(
      `Everything is done, but OpsCrew could not end its hold of the app on your Docker Swarm: ${errorText(error)} Deploys, rotations and the next snapshot wait until it gives way by itself, ${SWARM_HOLD_STALE_SECONDS / 60} minutes from now.`,
    ),
  );
  return result;
}

/**
 * The parts whose data an earlier restore of `app` left half changed, none when its record names none;
 * undefined without such a restore. One that still runs counts too.
 */
export async function halfRestoredParts(
  remote: RemoteExec,
  app: string,
): Promise<readonly string[] | undefined> {
  const record = await readSwarmScaleRecord(remote, app);
  return record?.status === "partial-restore" ? (record.partialVolumes ?? []) : undefined;
}

/**
 * What a snapshot or a restore of `app` that was cut off left stopped, by the services' names in the
 * stack; undefined while one goes on, or when a restore left data half changed
 * ({@link halfRestoredParts}).
 */
export async function leftStopped(
  remote: RemoteExec,
  app: string,
): Promise<readonly string[] | undefined> {
  const record = await readSwarmScaleRecord(remote, app);
  if (record === undefined || record.status === "partial-restore") return undefined;
  if (await swarmRunGoesOn(remote, app)) return undefined;
  return Object.keys(record.services).reverse();
}

export function parseAboutLine(line: string): About | undefined {
  try {
    const parsed = AboutSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuses manual `opscrew snapshot`, `opscrew restore`, and `opscrew restore --drill` on a
 * Portainer Swarm with a plain-English message (R4).
 *
 * Scheduled online snapshots and scheduled ADR 0034 restore drills ARE supported on Portainer
 * Swarm via the `dataNodeId`-pinned static `opscrew-<app>-snapshots` stack (which joins
 * `<stack>_internal` as an external Swarm overlay network).
 */
export function refusePortainerSwarmManualSnapshot(
  plan: DeployPlan,
  what: "take a snapshot" | "restore a snapshot" | "run a restore drill",
  flags: string,
): void {
  if (plan.target.provider !== "portainer" || plan.target.swarm !== true) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Manual \`opscrew ${what === "take a snapshot" ? "snapshot" : what === "restore a snapshot" ? "restore" : "restore --drill"}${flags}\` is not supported on a Portainer Swarm: Portainer's Docker proxy cannot pin one-off containers to the data node, attach them to the non-attachable internal overlay network, or lock out webhook deploys while services are scaled to 0. ${NOTHING_CHANGED}`,
    {
      hint: "For online database and cache backups (and scheduled restore drills) on Portainer Swarm, enable scheduled snapshots with `opscrew snapshot schedule on` and `opscrew provision`. To restore a scheduled dump on Portainer Swarm by hand, follow https://docs.opscrew.dev/docker-swarm/#restoring-a-scheduled-dump-on-a-portainer-swarm. For manual snapshots, restores, and drills on a Docker Swarm, deploy to your own Docker Swarm over SSH (`target.provider: own, swarm: true`).",
    },
  );
}

/** Transport interface implementing crash-safe scale-to-0 storage and Swarm service scaling. */
export interface SwarmScaleTransport {
  /** Reads the persisted scale record, or `undefined` if none exists. */
  readRecord(): Promise<SwarmScaleRecord | undefined>;
  /** Writes the scale record BEFORE scaling any service down. MUST refuse overwriting an existing record. */
  writeRecord(record: SwarmScaleRecord): Promise<void>;
  /** Replaces the scale record of this run, to say which data a restore left half changed (R1). */
  rewriteRecord(record: SwarmScaleRecord): Promise<void>;
  /** Removes the scale record after every service has been verified scaled back. */
  clearRecord(): Promise<void>;
  /** Reads the current desired replica count for `service`. */
  getReplicas(service: string): Promise<number>;
  /** Scales `service` to `replicas` (via `docker service scale`). */
  setReplicas(service: string, replicas: number): Promise<void>;
  /** Waits until all tasks of `service` have reached a terminal state. */
  waitStopped(service: string): Promise<void>;
}

/**
 * Own Swarm SSH transport for crash-safe scale-to-0 (record stored at `.snapshots/.swarm-scale`
 * on `dataNodeId`, B3), for a run that holds the app ({@link underSwarmHold}).
 */
export function ownSwarmScaleTransport(
  remote: RemoteExec,
  input: SwarmPlace & {
    sleep?: (ms: number) => Promise<void>;
    /** How long each service gets to stop (default: the connector's). */
    stopTimeoutMs?: number;
  },
): SwarmScaleTransport {
  return {
    readRecord: () =>
      readSwarmScaleRecord(remote, input.app, {
        stack: input.stackName,
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
      }),
    writeRecord: (record) => writeSwarmScaleRecord(remote, input.app, record),
    rewriteRecord: (record) => rewriteSwarmScaleRecord(remote, input.app, record),
    clearRecord: () =>
      clearSwarmScaleRecord(remote, input.app, {
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
      }),
    getReplicas: (service) => inspectSwarmServiceReplicas(remote, input.stackName, service),
    setReplicas: (service, replicas) =>
      scaleSwarmService(remote, {
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
        stackName: input.stackName,
        serviceName: service,
        replicas,
      }),
    waitStopped: (service) =>
      waitSwarmTasksStopped(remote, {
        stackName: input.stackName,
        serviceName: service,
        ...(input.stopTimeoutMs === undefined ? {} : { timeoutMs: input.stopTimeoutMs }),
        ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
      }),
  };
}

/** Lifecycle checkpoints emitted for deterministic crash-recovery tests. */
export type SwarmScaleStep =
  | "after-record"
  | `after-scale-down:${string}`
  | `after-wait-stopped:${string}`
  | "after-operation"
  | `after-scale-back:${string}`;

/** What a snapshot is refused with while a volume of the stack holds half-restored data. */
function halfRestored(record: SwarmScaleRecord): OpsCrewError {
  const partials = record.partialVolumes ?? [];
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `A previous Swarm restore of ${record.stack} stopped after modifying a volume${partials.length > 0 ? ` (${listText(partials)})` : ""}, so OpsCrew keeps its services scaled to 0 and refuses to run a snapshot on half-restored data.`,
    {
      hint: "Run `opscrew restore <id>` with a known-good snapshot to finish restoring and bring the services back up.",
    },
  );
}

/** The live replica counts of `services`, in the order they start again: the last stopped first. */
async function startCounts(
  transport: SwarmScaleTransport,
  services: readonly string[],
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const service of [...services].reverse()) {
    counts[service] = await transport.getReplicas(service);
  }
  return counts;
}

/**
 * Scales each of `services` back to its recorded count and clears the record. One that fails keeps
 * none of the others stopped; the record then stays, so the next run tries again.
 * @throws OpsCrewError naming the services that did not start, after what `cause` says.
 */
async function startAgain(
  transport: SwarmScaleTransport,
  record: Pick<SwarmScaleRecord, "stack" | "services">,
  o: { onStep?: RunSwarmScaledInput["onStep"]; cause?: unknown } = {},
): Promise<void> {
  const failed: [service: string, replicas: number][] = [];
  let first: unknown;
  for (const [service, replicas] of Object.entries(record.services)) {
    try {
      await transport.setReplicas(service, replicas);
    } catch (error) {
      if (error instanceof SwarmHoldLostError) throw error;
      failed.push([service, replicas]);
      first ??= error;
      continue;
    }
    await o.onStep?.(`after-scale-back:${service}`);
  }
  if (failed.length === 0) {
    await transport.clearRecord().catch((error: unknown) => {
      // Everything runs, and the next run clears it: what went wrong before is what to say.
      if (o.cause === undefined) throw error;
    });
    return;
  }
  const words = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const them = failed.length === 1 ? "it" : "them";
  throw new OpsCrewError(
    o.cause instanceof OpsCrewError ? o.cause.code : "COMMAND_FAILED",
    `${o.cause === undefined ? "" : `${words(o.cause)} `}OpsCrew could not start ${listText(failed.map(([service]) => service))} again: ${words(first)}`,
    {
      hint: `Run \`opscrew snapshot\` once the Swarm's manager answers: it starts ${them} first. To start ${them} right now, run \`docker service scale ${failed.map(([service, replicas]) => `${record.stack}_${service}=${replicas}`).join(" ")}\` there.`,
      cause: o.cause ?? first,
    },
  );
}

export interface RunSwarmScaledInput {
  stack: string;
  clusterId: string;
  dataNodeId: string;
  reason: "snapshot" | "restore";
  /** What stops, in the order it stops, each once the one before it has. */
  services: readonly string[];
  /** The parts a restore puts back: some of those an earlier restore left half changed, if any. */
  restores?: readonly string[];
  now?: () => string;
  /** Optional hook invoked after each step (used by crash-recovery tests). */
  onStep?: (step: SwarmScaleStep) => void | Promise<void>;
}

/** What the operation of a restore says of the data while it changes it. */
export interface RestoreMarks {
  /** The parts whose data may be half changed: the services stay stopped while there is one. */
  readonly partial: readonly string[];
  /** Records `parts` as those, before the first of them changes and once they are whole again. */
  mark(parts: readonly string[]): Promise<void>;
}

/** The refusal of a restore that leaves every part an earlier one left half changed as it is. */
function requireCovers(record: SwarmScaleRecord, restores: readonly string[] | undefined): void {
  const partial = record.partialVolumes ?? [];
  if (partial.length === 0 || restores === undefined) return;
  if (partial.some((name) => restores.includes(name))) return;
  const one = partial.length === 1;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Volume${one ? "" : "s"} ${listText(partial)} of ${record.stack} ${one ? "is" : "are"} left partially restored, so OpsCrew refuses to restore ${listText(restores)} while ${one ? "it stays" : "they stay"} incomplete. ${NOTHING_CHANGED}`,
    {
      hint: `Restore ${listText(partial)} first with \`opscrew restore <id> --only ${partial[0]}\` (or run a full \`opscrew restore <id>\`).`,
    },
  );
}

/**
 * Starts the services that a snapshot or a restore which was cut off left stopped, for a run that
 * holds the app. Refuses while a restore left data half changed (only a completed `opscrew restore`
 * ends that).
 */
export async function resumeSwarmScale(
  transport: SwarmScaleTransport,
  onStep?: (step: SwarmScaleStep) => void | Promise<void>,
): Promise<Record<string, number> | undefined> {
  const existing = await transport.readRecord();
  if (existing === undefined) return undefined;
  if (existing.status === "partial-restore") throw halfRestored(existing);
  await startAgain(transport, existing, onStep === undefined ? {} : { onStep });
  return existing.services;
}

/**
 * Runs a stop-only Swarm snapshot or restore operation safely (FR-11310, B3, L1, R1), for a run that
 * holds the app:
 * 1. Inspects `.swarm-scale`:
 *    - A `partial-restore` record: `snapshot` refuses, leaving services at `0`; `restore` keeps the
 *      original recorded replica counts (never overwriting them with `0`).
 *    - The record of a run that was cut off: scales those services back and clears it first.
 * 2. Persists live replica counts to `.swarm-scale` BEFORE scaling any service to `0`.
 * 3. Scales each service to `0` in turn (never `docker stop`), waits for its zero non-terminal tasks,
 *    and runs `operation`.
 * 4. Keeps the services at `0` while `operation` has marked data as half changed
 *    ({@link RestoreMarks}). Otherwise scales every service back on EVERY exit, then clears the record.
 */
export async function runSwarmScaledOperation<T>(
  transport: SwarmScaleTransport,
  input: RunSwarmScaledInput,
  operation: (marks: RestoreMarks) => Promise<T>,
): Promise<{ recoveredPrevious: boolean; restored: Record<string, number>; result: T }> {
  const existing = await transport.readRecord();
  const continues = existing?.status === "partial-restore";
  let record: SwarmScaleRecord;
  if (existing !== undefined && continues) {
    if (input.reason !== "restore") throw halfRestored(existing);
    requireCovers(existing, input.restores);
    // This one may stop services that the failed one didn't: their counts are recorded too, before
    // they stop, so they start again with the others.
    const more = input.services.filter((service) => !(service in existing.services));
    record = {
      ...existing,
      services: { ...(await startCounts(transport, more)), ...existing.services },
    };
    if (more.length > 0) await transport.rewriteRecord(record);
  } else {
    if (existing !== undefined) await startAgain(transport, existing, input);
    record = {
      version: 1,
      stack: input.stack,
      clusterId: input.clusterId,
      dataNodeId: input.dataNodeId,
      recordedAt: (input.now ?? (() => new Date().toISOString()))(),
      reason: input.reason,
      services: await startCounts(transport, input.services),
    };
    await transport.writeRecord(record);
  }

  let partial: readonly string[] = existing?.partialVolumes ?? [];
  /** Data is half changed, but the record names no part. */
  let nameless = continues && partial.length === 0;
  const { status: _status, partialVolumes: _partial, ...whole } = record;
  const marks: RestoreMarks = {
    get partial() {
      return partial;
    },
    async mark(parts) {
      await transport.rewriteRecord(
        parts.length === 0
          ? whole
          : { ...whole, status: "partial-restore", partialVolumes: [...parts] },
      );
      partial = [...parts];
      nameless = false;
    },
  };
  let result: T;
  try {
    await input.onStep?.("after-record");
    for (const service of input.services) {
      await transport.setReplicas(service, 0);
      await input.onStep?.(`after-scale-down:${service}`);
      await transport.waitStopped(service);
      await input.onStep?.(`after-wait-stopped:${service}`);
    }
    result = await operation(marks);
    await input.onStep?.("after-operation");
  } catch (error) {
    if (error instanceof SwarmHoldLostError) throw error;
    if (error instanceof SwarmVolumePartialRestoreError && partial.length === 0 && !nameless) {
      nameless = true;
      await transport.rewriteRecord({ ...whole, status: "partial-restore" });
    }
    if (partial.length === 0 && !nameless) {
      await startAgain(transport, whole, { ...input, cause: error });
    }
    throw error;
  }
  if (partial.length === 0) await startAgain(transport, whole, input);
  return { recoveredPrevious: existing !== undefined, restored: whole.services, result };
}

/**
 * Executes an online dump on Own Swarm over SSH (`docker exec` inside the running `dataNodeId` task
 * container — never setting `attachable: true` on `internal` and never passing passwords on argv).
 */
export async function takeOwnSwarmOnlinePart(
  remote: RemoteExec,
  input: {
    clusterId: string;
    dataNodeId: string;
    stackName: string;
    part: SnapshotPart;
    targetPath: string;
  },
): Promise<{ size: number }> {
  const dumpCommand = swarmOnlineExecDumpCommand(input.part);
  if (dumpCommand === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Part "${input.part.name}" (${input.part.kind}) is not an online dump kind on Swarm.`,
    );
  }
  return swarmOnlineDump(remote, {
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    stackName: input.stackName,
    serviceName: input.part.name,
    dumpCommand,
    targetPath: input.targetPath,
  });
}

/**
 * Copies the volume `volumeKey` to `archivePath` and returns the copy's size: `live` while what uses
 * it runs, otherwise only when no container does.
 */
export async function archiveSwarmVolume(
  remote: RemoteExec,
  { stackName, clusterId, dataNodeId }: SwarmPlace,
  copy: { volumeKey: string; archivePath: string; live?: boolean },
): Promise<number> {
  const { size } = await swarmVolumeArchive(remote, {
    ...{ stackName, clusterId, dataNodeId },
    ...{ volumeKey: copy.volumeKey, archivePath: copy.archivePath },
    ...(copy.live === true ? { live: true } : {}),
    mode: "backup",
    busyboxImage: IMAGES.busybox.ref,
  });
  return size ?? 0;
}

/** The volume of `part`, which has no copy made while it runs. */
export function requireVolumeKey(part: SnapshotPart): string {
  const volumeKey = swarmPartVolumeKey(part);
  if (volumeKey !== undefined) return volumeKey;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Part "${part.name}" (${part.kind}) has no Swarm volume mapping. ${NOTHING_CHANGED}`,
  );
}

/**
 * How the user ends a command that hangs while it copies or loads one of the parts `names` (all of
 * them without a name); empty when none is a database whose container it works in.
 */
export function endCommandText(plan: DeployPlan, names: readonly string[]): string {
  const [one, ...more] = snapshotParts(plan).filter(
    (part) => dumpsOnline(part) && (names.length === 0 || names.includes(part.name)),
  );
  if (one === undefined) return "";
  return ` ${swarmEndCommandText(plan.app.name, more.length === 0 ? one.name : undefined)}`;
}

/** True for a part copied by its own dump while it runs. */
export function dumpsOnline(part: SnapshotPart): boolean {
  return part.online && swarmOnlineExecDumpCommand(part) !== undefined;
}

/**
 * Stops before anything changes when less than 1 GiB or 10% of the data node's disk would stay free
 * beside a copy of the folders of `parts`; what a database's dump takes isn't known before.
 */
export async function requireSwarmRoom(
  remote: RemoteExec,
  place: SwarmPlace,
  parts: readonly SnapshotPart[],
  what: string,
): Promise<void> {
  const { totalKb, freeKb, dataKb } = await readSwarmSnapshotRoom(remote, {
    app: place.app,
    stackName: place.stackName,
    volumeKeys: parts.filter((part) => !dumpsOnline(part)).map(requireVolumeKey),
    busyboxImage: IMAGES.busybox.ref,
  });
  const stays = Math.max(1024 * 1024, Math.ceil(totalKb / 10));
  if (freeKb - dataKb >= stays) return;
  const size = (kb: number) => sizeText(kb * 1024);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Your Docker Swarm's data node has ${size(freeKb)} free of ${size(totalKb)}${dataKb === 0 ? "" : `, and the folders to copy hold ${size(dataKb)}`}: ${size(stays)} (1 GiB and 10% of the disk) must stay free beside the copy, so OpsCrew did not ${what}. ${NOTHING_CHANGED}`,
    {
      hint: `Free ${size(stays + dataKb - freeKb)} there, or delete the folders of snapshots you no longer need in /srv/apps/${place.app}/.snapshots, then try again.`,
    },
  );
}

/**
 * Writes a snapshot by hand of `parts`, each copied by `copy` to the path it gets, for a run that
 * holds the app, with the app's version, the image each service runs and the generation of the values
 * that a service's own files hold. With `stopped`, those copied while they run come first, and the
 * rest within it, which stops what uses them. When one fails, nothing of the snapshot stays, also
 * before anything starts again.
 */
export async function writeSwarmSnapshot(
  held: RemoteExec,
  run: Pick<SnapshotRun, "deps">,
  place: SwarmPlace,
  parts: readonly SnapshotPart[],
  copy: (part: SnapshotPart, path: string) => Promise<number>,
  stopped?: (copies: () => Promise<void>) => Promise<void>,
): Promise<{ id: string; services: SnapshotService[] }> {
  const { app, clusterId, dataNodeId } = place;
  const { clock } = run.deps;
  const known = new Set(
    (await listOwnSwarmSnapshots(held, app)).map((line) => parseAboutLine(line)?.id),
  );
  // The manager's time, as the schedule's: a snapshot's id says which one is newer.
  const { time, generations } = await readSwarmSnapshotStart(held, {
    app,
    generations: SNAPSHOT_GENERATIONS,
  });
  const ahead = time.getTime() - clock.now().getTime();
  while (known.has(snapshotIdAt(time))) time.setSeconds(time.getSeconds() + 1);
  const id = snapshotIdAt(time);
  const discard = async (error: unknown) => {
    if (error instanceof SwarmHoldLostError) return;
    await discardOwnSwarmSnapshot(held, { app, id }).catch(() => undefined);
  };
  const services = parts.filter((part) => !swarmFolderPart(part)).map(({ name }) => name);
  const images = await inspectSwarmServiceImages(held, place.stackName, ["app", ...services]);
  // Empty for an image without a digest, which says nothing of the version.
  const version = /@(sha256:[0-9a-f]{64})$/.exec(images.get("app") ?? "")?.[1] ?? "";
  const copied: {
    name: string;
    kind: string;
    file: string;
    size: number;
    image?: string;
    generation?: number;
  }[] = [];
  const copyEach = async (some: readonly SnapshotPart[]) => {
    for (const part of some) {
      const size = await copy(part, `/srv/apps/${app}/.snapshots/${id}.partial/${part.file}`);
      // A folder runs no image of its own, and only a service's own files hold its logins.
      const image = images.get(part.name);
      const generation =
        part.online || swarmFolderPart(part) ? undefined : generations.get(part.name);
      copied.push({
        ...{ name: part.name, kind: part.kind, file: part.file, size },
        ...(image === undefined ? {} : { image }),
        ...(generation === undefined ? {} : { generation }),
      });
    }
  };
  try {
    const still = parts.filter((part) => !part.online);
    if (stopped === undefined || still.length === 0) await copyEach(parts);
    else {
      await copyEach(parts.filter((part) => part.online));
      await stopped(async () => {
        try {
          await copyEach(still);
        } catch (error) {
          // A full disk could keep a database from starting.
          await discard(error);
          throw error;
        }
      });
    }
    const taken = new Date(clock.now().getTime() + ahead).toISOString().replace(/\.\d{3}Z$/, "Z");
    await finalizeOwnSwarmSnapshot(held, {
      ...{ app, clusterId, dataNodeId, id },
      aboutJson: JSON.stringify({ id, kind: "manual", taken, version, services: copied }),
    });
  } catch (error) {
    await discard(error);
    throw error;
  }
  return {
    id,
    services: copied.map(({ name, kind, size }) => ({ name, kind, state: "copied", size })),
  };
}

/** `services` as the user knows them: without OpsCrew's own one that sets the folders' owner. */
export function swarmServicesText(services: readonly string[]): string {
  return listText(services.filter((name) => name !== COMPANION_FOLDERS_SERVICE));
}

/**
 * What stops, once, while those of `parts` that need it are copied, in order: what mounts one of their
 * folders, then each service whose own files are copied.
 */
function stoppedServices(plan: DeployPlan, parts: readonly SnapshotPart[]): string[] {
  const still = parts.filter((part) => !part.online);
  return [
    ...new Set([
      ...swarmFolderServices(plan, still.filter(swarmFolderPart)),
      ...still.filter((part) => !swarmFolderPart(part)).map(({ name }) => name),
    ]),
  ];
}

/** The user's own Swarm of `run`'s app, checked against the one its plan is bound to. */
export async function connectOwnSwarm(
  run: SnapshotRun,
  command: string,
): Promise<{ remote: RemoteExec; place: SwarmPlace }> {
  const { deps, plan, flags, services } = run;
  const { remote: shell } = services;
  const session = await connectOwnServer(deps, {
    ...(shell === undefined
      ? {}
      : { services: { remote: (conn: { host: string }) => shell(conn.host) } }),
  });
  const facts = await inspectSwarmHost(session.remote);
  const { clusterId, dataNodeId } = await resolveOwnSwarmNode(
    deps.paths,
    plan,
    facts,
    `${command}${flags}`,
  );
  const { name: app } = plan.app;
  return {
    remote: session.remote,
    place: { app, stackName: swarmStackName(app), clusterId, dataNodeId },
  };
}

/**
 * End-to-end Own Swarm `opscrew snapshot` implementation (B1), wired directly from `takeSnapshot`:
 * under one hold, what a run that was cut off left stopped starts first, also when this snapshot
 * stops nothing itself.
 */
export async function takeOnOwnSwarm(
  run: SnapshotRun,
  parts: readonly SnapshotPart[],
  approveStop: () => Promise<boolean>,
): Promise<TakenSnapshot> {
  const { deps, plan } = run;
  const { remote, place } = await connectOwnSwarm(run, "opscrew snapshot");
  await requireSwarmRoom(remote, place, parts, "take the snapshot");
  const approved = await approveStop();
  const { stackName, clusterId, dataNodeId } = place;
  const stops = stoppedServices(plan, parts);
  const { id, services } = await underSwarmHold(remote, place, deps.reporter, async (held) => {
    await resumeSwarmScale(ownSwarmScaleTransport(held, place));
    return writeSwarmSnapshot(
      held,
      run,
      place,
      parts,
      async (part, archivePath) => {
        if (dumpsOnline(part)) {
          deps.reporter.step(`Copying ${part.name} on your Docker Swarm (online)`);
          const dump = { ...place, part, targetPath: archivePath };
          return (await takeOwnSwarmOnlinePart(held, dump)).size;
        }
        const copy = { volumeKey: requireVolumeKey(part), archivePath };
        if (part.online) {
          deps.reporter.step(`Copying ${part.name} on your Docker Swarm while the app runs`);
          return archiveSwarmVolume(held, place, { ...copy, live: true });
        }
        deps.reporter.step(`Archiving ${part.name} on your Docker Swarm`);
        return archiveSwarmVolume(held, place, copy);
      },
      async (copies) => {
        deps.reporter.step(`Scaling ${swarmServicesText(stops)} to 0 on your Docker Swarm`);
        await runSwarmScaledOperation(
          ownSwarmScaleTransport(held, {
            ...place,
            stopTimeoutMs: swarmStopWaitSeconds(plan) * 1000,
          }),
          { stack: stackName, clusterId, dataNodeId, reason: "snapshot", services: stops },
          copies,
        );
      },
    );
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `take Own Swarm snapshot ${id} (${services.map((s) => s.name).join(", ")}${approved ? ", stopped" : ""})`,
    target: "own server",
    decision: "allow",
  });
  return { id, where: `on your Docker Swarm (node ${place.dataNodeId})`, services };
}

/**
 * End-to-end Own Swarm `opscrew restore --drill` implementation (B1, ADR 0034), wired directly
 * from `drillSnapshot`. Restores the snapshot into isolated `--network none` throwaway containers
 * on `dataNodeId`, verifies table/collection counts or archive integrity, removes every throwaway
 * container on exit, and appends a real record to `.snapshots/drills.log`.
 */
export async function drillOnOwnSwarm(
  run: SnapshotRun,
  request: DrillRequest,
): Promise<DrillReport> {
  const { deps, plan, flags, services } = run;
  const session = await connectOwnServer(deps, {
    ...(services.remote === undefined
      ? {}
      : {
          services: {
            remote: (conn: { host: string }) => {
              const fn = services.remote;
              if (fn === undefined) throw new OpsCrewError("INTERNAL", "Missing remote service.");
              return fn(conn.host);
            },
          },
        }),
  });
  const facts = await inspectSwarmHost(session.remote);
  const resolved = await resolveOwnSwarmNode(
    deps.paths,
    plan,
    facts,
    `opscrew restore --drill${flags}`,
  );
  const rawAbouts = await listOwnSwarmSnapshots(session.remote, plan.app.name);
  const abouts = rawAbouts
    .map((line) => parseAboutLine(line))
    .filter((a): a is About => a !== undefined)
    .sort((a, b) => a.id.localeCompare(b.id));
  const targetAbout =
    request.id === undefined ? abouts.at(-1) : abouts.find((a) => a.id === request.id);
  if (targetAbout === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      request.id === undefined
        ? `No snapshot was found on your Docker Swarm to drill. Nothing was changed.`
        : `No snapshot ${request.id} was found on your Docker Swarm. Nothing was changed.`,
      { hint: `Take a snapshot first with \`opscrew snapshot${flags}\`.` },
    );
  }
  const drillStack = swarmDrillStackName(plan.app.name);
  const parts = snapshotParts(plan).filter((part) => {
    if (request.only !== undefined && part.name !== request.only) return false;
    return targetAbout.services.some((s) => s.name === part.name);
  });
  if (parts.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Snapshot ${targetAbout.id} has no matching parts to drill on your Docker Swarm.`,
    );
  }
  const databases = parts.filter(
    (part) =>
      swarmOnlineExecRestoreCommand(part) !== undefined &&
      swarmDrillContainerInitEnv(part) !== undefined,
  );
  // Only an archive (.tar, .tar.gz) can be read without its service; a cache's `.rdb` can't.
  const archives = parts.filter(
    (part) => !databases.includes(part) && (!part.online || swarmFolderPart(part)),
  );
  const untested = parts.filter((part) => !databases.includes(part) && !archives.includes(part));
  if (databases.length === 0 && archives.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A restore drill of snapshot ${targetAbout.id} would test nothing: on a Docker Swarm it restores databases only, and this would drill ${listText(parts.map(({ name }) => name))}. ${NOTHING_CHANGED}`,
    );
  }
  const confirmPhrase = `${plan.app.name}-drill`;
  const decision = await deps.approvals.request({
    kind: "remote-exec",
    title: `Run isolated ADR 0034 restore drill of snapshot ${targetAbout.id} on your Docker Swarm`,
    details: [
      `Snapshot: ${targetAbout.id}`,
      ...(databases.length === 0
        ? ["Restores: nothing, since there is no database to restore"]
        : [`Restores: ${databases.map(({ name }) => name).join(", ")}`]),
      ...(archives.length === 0
        ? []
        : [`Reads as archives: ${archives.map(({ name }) => name).join(", ")}`]),
      ...(untested.length === 0
        ? []
        : [`Doesn't test: ${untested.map(({ name }) => name).join(", ")}`]),
      `Isolation: --network none throwaway containers on node ${resolved.dataNodeId}; production stack and volumes are never touched.`,
    ].join("\n"),
    allowDestroy: true,
    confirmPhrase,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `Restore drill on your Docker Swarm was not approved. Nothing was changed.`,
    );
  }

  const snapDir = `/srv/apps/${plan.app.name}/.snapshots/${targetAbout.id}`;
  const drillsLog = `/srv/apps/${plan.app.name}/.snapshots/drills.log`;
  const startIso = deps.clock
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const tables: { service: string; count?: number }[] = [];
  const drilled: { name: string; size: number; seconds: number }[] = [];
  // The copies that did not restore or could not be read, and those whose container did not start.
  const broken: string[] = [];
  const unstarted: string[] = [];
  /** Why the drill ended before it was through. */
  let ended: { result: "failed" | "skipped"; reason: string } | undefined;
  let removal: "removed" | "failed" = "removed";
  let cleaned = false;
  const snapshotsDir = `/srv/apps/${plan.app.name}/.snapshots`;
  const databaseParts = snapshotParts(plan)
    .filter((part) => swarmDrillContainerInitEnv(part) !== undefined)
    .map((part) => part.name);

  /** What was wrong with the copy of `name`. */
  const wrong = (name: string) => {
    if (archives.some((part) => part.name === name)) return `${name} can't be read as an archive`;
    const table = tables.find(({ service }) => service === name);
    return table === undefined
      ? `${name} did not restore`
      : table.count === 0
        ? `${name} holds no table once restored`
        : `${name} did not answer once restored`;
  };

  /**
   * Runs `script` for `part`. Without an answer the drill says nothing about the snapshot, beyond
   * the parts it found bad before.
   */
  const runPart = async (part: SnapshotPart, script: string, timeoutMs: number) => {
    const res = await session.remote.run(script, { timeoutMs });
    if (res.exitCode !== 255 && res.timedOut !== true) return res;
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `restore drill on Own Swarm snapshot ${targetAbout.id}: did not end`,
      target: "own server",
      decision: "allow",
    });
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${res.timedOut === true ? `The drill of ${part.name} did not end within ${plural(timeoutMs / 60_000, "minute")}` : `Your server stopped answering over SSH during the drill of ${part.name}`}, so the drill did not run to its end${broken.length === 0 ? ` and says nothing about the snapshot ${targetAbout.id}` : `. What it found before that: the snapshot ${targetAbout.id} is bad, since ${broken.map(wrong).join("; ")}`}.`,
      {
        hint: `${broken.length === 0 ? "" : `Take a new snapshot with \`opscrew snapshot${flags}\`. `}Check that the server is on and reachable (\`opscrew status${flags}\`), then run \`${drillCommandText(flags, { id: targetAbout.id })}\` again: it first removes what this one left.`,
      },
    );
  };

  for (const part of [...databases, ...archives]) {
    const svc = plan.services.find((s) => s.enabled && s.name === part.name);
    const restoreCmd = swarmOnlineExecRestoreCommand(part);
    const countCmd = swarmOnlineExecCountCommand(part);
    const initEnv = swarmDrillContainerInitEnv(part);
    const waitCmd = swarmDrillReadinessCommand(part);
    const began = deps.clock.now().getTime();
    if (
      svc !== undefined &&
      restoreCmd !== undefined &&
      countCmd !== undefined &&
      initEnv !== undefined &&
      waitCmd !== undefined
    ) {
      const container = `${drillStack}-${part.name}`;
      // R5: always use the pinned catalog image ref from snapshotParts (`serviceImageRef`).
      const imageRef = part.image;
      if (imageRef === undefined) {
        throw new OpsCrewError(
          "INTERNAL",
          `Snapshot part "${part.name}" has no pinned image reference for restore drill.`,
        );
      }
      const script = [
        "set -eu",
        ...ownSwarmDrillCleanupShell(plan.app.name, databaseParts),
        `mkdir -p ${shellQuote(snapshotsDir)}`,
        `exec 8>${shellQuote(`${snapshotsDir}/${OWN_SWARM_DRILL_LOCK}`)}`,
        "flock -w 240 8 || exit 75",
        "remove_drill_copies || exit 76",
        '[ "$_drill_found" = 0 ] || echo drill-cleaned',
        "trap 'remove_drill_copies >/dev/null 2>&1 || echo drill-kept >&2' EXIT",
        "trap 'exit 129' HUP",
        "trap 'exit 130' INT",
        "trap 'exit 143' TERM",
        `_c=${shellQuote(container)}`,
        '_drill_pw="$(od -An -tx1 -N16 /dev/urandom | tr -d " \\n")"',
        `docker run -d --network none --label ${OWN_SWARM_DRILL_LABEL}=${drillStack} --name "$_c" ${initEnv} ${shellQuote(imageRef)} >/dev/null || exit 77`,
        'note_drill_volumes "$_c"',
        "_tries=60; _ready=0",
        'while [ "$_tries" -gt 0 ]; do',
        `  if docker exec "$_c" sh -c ${shellQuote(waitCmd)} >/dev/null 2>&1; then _ready=1; break; fi`,
        "  _tries=$((_tries - 1)); sleep 1",
        "done",
        '[ "$_ready" = "1" ] || { echo "Drill container $_c did not become ready" >&2; exit 77; }',
        `docker exec -i "$_c" sh -c ${shellQuote(restoreCmd)} < ${shellQuote(`${snapDir}/${part.file}`)} >/dev/null || exit 1`,
        `docker exec "$_c" sh -c ${shellQuote(countCmd)} || exit 1`,
      ].join("\n");
      const res = await runPart(part, script, 600_000);
      const lines = res.stdout.trim().split(/\r?\n/);
      if (lines.some((line) => line.trim() === "drill-cleaned")) cleaned = true;
      if (res.exitCode === 76 || res.stderr.includes("drill-kept")) removal = "failed";
      if (res.exitCode === 75) {
        ended = { result: "skipped", reason: "locked" };
        break;
      }
      if (res.exitCode === 76) {
        ended = { result: "failed", reason: "leftovers" };
        break;
      }
      if (res.exitCode === 77) unstarted.push(part.name);
      else if (res.exitCode !== 0) broken.push(part.name);
      else {
        // S2: a drill passes ONLY on a strictly positive integer count (> 0).
        const last = lines.at(-1)?.trim() ?? "";
        const count = /^[0-9]+$/.test(last) ? Number.parseInt(last, 10) : undefined;
        tables.push({ service: part.name, ...(count === undefined ? {} : { count }) });
        if (count === undefined || count === 0) broken.push(part.name);
      }
      const entry = targetAbout.services.find((s) => s.name === part.name);
      drilled.push({
        name: part.name,
        size: entry !== undefined && "size" in entry ? entry.size : 0,
        seconds: Math.max(0, Math.round((deps.clock.now().getTime() - began) / 1000)),
      });
    } else {
      const verifyFlags = part.file.endsWith(".gz") || part.file.endsWith(".tgz") ? "-tzf" : "-tf";
      const res = await runPart(
        part,
        `docker run --rm --network none -v ${shellQuote(`${snapDir}:/snap:ro`)} ${shellQuote(IMAGES.busybox.ref)} tar ${verifyFlags} ${shellQuote(`/snap/${part.file}`)} >/dev/null`,
        120_000,
      );
      // 125: Docker did not start the container.
      if (res.exitCode === 125) unstarted.push(part.name);
      else if (res.exitCode !== 0) broken.push(part.name);
    }
  }

  const endIso = deps.clock
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  // Only a database that was restored makes a drill healthy.
  const failure: { result: DrillResult; reason: string } | undefined =
    broken[0] !== undefined
      ? { result: "not-restored", reason: broken[0] }
      : (ended ??
        (unstarted.length > 0
          ? { result: "failed", reason: "start" }
          : databases.length === 0
            ? { result: "skipped", reason: DRILL_NO_DATABASE }
            : undefined));
  const record: DrillRecord = {
    end: endIso,
    kind: "manual",
    result: failure?.result ?? "healthy",
    id: targetAbout.id,
    start: startIso,
    parts: drilled,
    tables,
    removal,
    cleaned,
    ...(failure === undefined ? {} : { reason: failure.reason }),
  };
  const resultWord = record.result;
  // The line `drillRecord` reads, as the scheduled drill writes it.
  const recordLine = [
    `${endIso} manual ${resultWord} id=${targetAbout.id} start=${startIso}`,
    `parts=${drilled.map((p) => `${p.name}:${p.size}:${p.seconds}`).join(",") || "-"}`,
    `tables=${tables.map((t) => `${t.service}:${t.count ?? "failed"}`).join(",") || "-"}`,
    `removal=${removal} cleaned=${cleaned ? "yes" : "no"} reason=${failure?.reason ?? "-"}`,
  ].join(" ");
  await session.remote.run(
    `mkdir -p ${shellQuote(snapshotsDir)} && printf '%s\\n' ${shellQuote(recordLine)} >> ${shellQuote(drillsLog)}`,
    { timeoutMs: 15_000 },
  );
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `restore drill on Own Swarm snapshot ${targetAbout.id}: ${resultWord}`,
    target: "own server",
    decision: "allow",
  });

  const id = targetAbout.id;
  const names = (of: readonly SnapshotPart[]) => listText(of.map(({ name }) => name));
  const failed = new Set([...broken, ...unstarted]);
  const read = ended === undefined ? archives.filter(({ name }) => !failed.has(name)) : [];
  const restored = tables
    .filter(({ count = 0 }) => count > 0)
    .map(({ service, count = 0 }) => `${service} with ${plural(count, "table")}`)
    .join(", ");
  const rest = [
    ...(resultWord === "healthy" || restored === "" ? [] : [`Restored: ${restored}.`]),
    ...(broken.length === 0 || unstarted.length === 0
      ? []
      : [`Not tested, since the drill's container did not start: ${listText(unstarted)}.`]),
    ...(read.length === 0
      ? []
      : [
          `The ${read.length === 1 ? "copy" : "copies"} of ${names(read)} can be read as ${read.length === 1 ? "an archive" : "archives"}; the drill restored none of ${read.length === 1 ? "it" : "them"}.`,
        ]),
    ...(untested.length === 0 ? [] : [`Not tested: ${names(untested)}.`]),
  ];
  const of = drillReport(record, {
    id,
    flags,
    ownLogins: [],
    where: `on your Docker Swarm (node ${resolved.dataNodeId})`,
    target: "swarm",
    app: plan.app.name,
  });
  const first =
    resultWord === "healthy"
      ? `The snapshot ${id}'s ${databases.length === 1 ? "database" : "databases"} restored: ${restored}.`
      : failure?.reason === DRILL_NO_DATABASE
        ? `The drill of the snapshot ${id} restored nothing: it had no database to restore.`
        : broken.length > 0
          ? `The snapshot ${id} did not pass: ${broken.map(wrong).join("; ")}. The backup is bad: take a new snapshot now with \`opscrew snapshot${flags}\`, then drill that.`
          : of.summary;
  // One that did not start tested nothing.
  const summary = ended !== undefined && broken.length === 0 ? first : [first, ...rest].join(" ");
  const report: DrillReport = { ...of, summary };
  if (resultWord === "healthy") {
    deps.reporter.success(report.summary);
    deps.reporter.info(`What it proves: ${report.proves}.`);
  } else {
    deps.reporter.warn(report.summary);
  }
  return report;
}
