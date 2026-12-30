/**
 * Docker Swarm snapshot, crash-safe scale-to-0, restore, and ADR 0034 restore-drill orchestration
 * for Own Swarm (SSH), plus the explicit Portainer Swarm refusal for manual snapshot/restore/drill
 * commands (Feature 113, T11309, FR-11309..11311).
 *
 * Wired directly into `takeSnapshot`, `restoreSnapshot`, and `drillSnapshot` (B1):
 * - NEVER runs `docker stop` on a Swarm task container (Swarm respawns it immediately).
 * - Uses ONE canonical `.swarm-scale` format shared by TypeScript and `swarm-snapshot.sh` (B3).
 * - Acquires `.swarm.lock` and `.snapshots/.held` BEFORE reading or writing `.swarm-scale` and
 *   scaling down, and releases them only after every service is verified scaled back (B4, R1).
 * - Marks `# status=partial-restore` and keeps services scaled at `0` when restore deletion or
 *   extraction fails mid-volume (`L1`, `R1`); snapshots and timers refuse to start services until
 *   a completed `opscrew restore` clears it.
 * - On Portainer Swarm, scheduled online snapshots & scheduled ADR 0034 drills run in the
 *   `dataNodeId`-pinned static `opscrew-<app>-snapshots` stack; manual `snapshot`, `restore`, and
 *   `restore --drill` are refused honestly (R4) because Portainer's Docker proxy cannot pin
 *   one-off containers to `dataNodeId`, attach them to a non-`attachable` `_internal` network, or
 *   lock out webhook deploys while scaling services to `0`.
 */
import {
  acquireSwarmSnapshotHold,
  clearSwarmScaleRecord,
  finalizeOwnSwarmSnapshot,
  inspectSwarmHost,
  inspectSwarmServiceReplicas,
  listOwnSwarmSnapshots,
  markSwarmScalePartialRestore,
  readSwarmScaleRecord,
  releaseSwarmSnapshotHold,
  type SwarmScaleRecord,
  SwarmVolumePartialRestoreError,
  scaleSwarmService,
  swarmOnlineDump,
  swarmOnlineRestore,
  swarmStackName,
  swarmVolumeArchive,
  waitSwarmTasksStopped,
  writeSwarmScaleRecord,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  DRILL_RECORD_PREFIX,
  IMAGES,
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
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { resolveOwnSwarmNode } from "../own/swarm";
import { NOTHING_CHANGED } from "../promote/shared";
import { connectOwnServer } from "../shared/own-server";
import { drillReport } from "./drill-report";
import {
  approveRestore,
  type RestoredSnapshot,
  type RestoreSnapshotOptions,
} from "./restore-checks";
import type { SnapshotRun } from "./run";
import { type About, AboutSchema, snapshotIdAt } from "./store";
import type { DrillReport, DrillRequest, SnapshotService, TakenSnapshot } from "./types";

function parseAboutLine(line: string): About | undefined {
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
  /**
   * Marks the persisted scale record with `# status=partial-restore` (R1) so snapshots and
   * scheduled timers refuse to scale services back up on a partially modified volume.
   */
  markPartialRestore?(record: SwarmScaleRecord): Promise<void>;
  /** Removes the scale record after every service has been verified scaled back. */
  clearRecord(): Promise<void>;
  /** Acquires deploy/autoscaler lock & hold BEFORE inspecting `.swarm-scale` or scaling down (B4, R1). */
  acquireHold?(): Promise<void>;
  /** Releases deploy/autoscaler lock & hold AFTER scaling back (B4). */
  releaseHold?(): Promise<void>;
  /** Reads the current desired replica count for `service`. */
  getReplicas(service: string): Promise<number>;
  /** Scales `service` to `replicas` (via `docker service scale`). */
  setReplicas(service: string, replicas: number): Promise<void>;
  /** Waits until all tasks of `service` have reached a terminal state. */
  waitStopped(service: string): Promise<void>;
}

/**
 * Own Swarm SSH transport for crash-safe scale-to-0 (record stored at `.snapshots/.swarm-scale`
 * on `dataNodeId`, protected by `.swarm.lock` and `.snapshots/.held`, B3, B4, R1).
 */
export function ownSwarmScaleTransport(
  remote: RemoteExec,
  input: {
    app: string;
    stackName: string;
    clusterId: string;
    dataNodeId: string;
    holder?: string;
    acquireHold?: () => Promise<void>;
    releaseHold?: () => Promise<void>;
    sleep?: (ms: number) => Promise<void>;
    /** How long each service gets to stop (default: the connector's). */
    stopTimeoutMs?: number;
  },
): SwarmScaleTransport {
  const holder = input.holder ?? `opscrew-swarm-scale-${input.app}`;
  return {
    readRecord: () =>
      readSwarmScaleRecord(remote, input.app, {
        stack: input.stackName,
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
      }),
    writeRecord: (record) => writeSwarmScaleRecord(remote, input.app, record),
    markPartialRestore: (record) => markSwarmScalePartialRestore(remote, input.app, record),
    clearRecord: () =>
      clearSwarmScaleRecord(remote, input.app, {
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
      }),
    acquireHold:
      input.acquireHold ??
      (() =>
        acquireSwarmSnapshotHold(remote, {
          app: input.app,
          clusterId: input.clusterId,
          dataNodeId: input.dataNodeId,
          holder,
        })),
    releaseHold:
      input.releaseHold ??
      (() =>
        releaseSwarmSnapshotHold(remote, {
          app: input.app,
          clusterId: input.clusterId,
          dataNodeId: input.dataNodeId,
          holder,
        })),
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

export interface RunSwarmScaledInput {
  stack: string;
  clusterId: string;
  dataNodeId: string;
  reason: "snapshot" | "restore";
  /** What stops, in the order it stops, each once the one before it has. */
  services: readonly string[];
  /** Volume/part name being restored or snapshotted (recorded in `# partial-volumes` on failure, S1). */
  volumeName?: string;
  /**
   * Set when this volume is one step of a multi-part restore whose overall selection includes at
   * least one of the currently partial volumes (so earlier non-partial parts do not abort the
   * multi-part restore before it reaches the partial volume, while still keeping services at 0).
   */
  allowUnrelatedPartial?: boolean;
  now?: () => string;
  /** Optional hook invoked after each step (used by crash-recovery tests). */
  onStep?: (step: SwarmScaleStep) => void | Promise<void>;
}

/**
 * Restores any services recorded in an unfinished on-disk scale record after acquiring `.swarm.lock`
 * / `.snapshots/.held` (R1). Refuses to start services if the record is marked `partial-restore`
 * (only a completed `opscrew restore` may clear a `partial-restore` record).
 */
export async function resumeSwarmScale(
  transport: SwarmScaleTransport,
  onStep?: (step: SwarmScaleStep) => void | Promise<void>,
): Promise<Record<string, number> | undefined> {
  await transport.acquireHold?.();
  let existing: SwarmScaleRecord | undefined;
  try {
    existing = await transport.readRecord();
  } catch (error) {
    await transport.releaseHold?.();
    throw error;
  }
  if (existing === undefined) {
    await transport.releaseHold?.();
    return undefined;
  }
  if (existing.status === "partial-restore") {
    const partialList =
      existing.partialVolumes !== undefined && existing.partialVolumes.length > 0
        ? ` (${listText(existing.partialVolumes)})`
        : "";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A previous Swarm restore of ${existing.stack} stopped after modifying a volume${partialList}, so OpsCrew keeps its services scaled to 0 instead of starting half-restored data.`,
      {
        hint: "Run `opscrew restore <id>` with a known-good snapshot to finish restoring and bring the services back up.",
      },
    );
  }
  for (const [service, replicas] of Object.entries(existing.services)) {
    await transport.setReplicas(service, replicas);
    await onStep?.(`after-scale-back:${service}`);
  }
  await transport.clearRecord();
  await transport.releaseHold?.();
  return existing.services;
}

/**
 * Runs a stop-only Swarm snapshot or restore operation safely (FR-11310, B3, B4, L1, R1):
 * 1. Acquires `.swarm.lock` / `.snapshots/.held` FIRST — before reading or modifying `.swarm-scale`.
 * 2. Inspects `.swarm-scale` while holding the lock:
 *    - If a `partial-restore` record is present:
 *      - `snapshot` refuses immediately, leaving services at `0`, `.swarm-scale`, and `.held` intact.
 *      - `restore` preserves the original recorded replica counts (never overwriting with `0`) and
 *        only scales back and clears the record/hold once the new restore completes cleanly.
 *    - If a normal crashed scale-down record is present: scales those services back and clears it
 *      first before recording fresh counts.
 * 3. Persists live replica counts to `.swarm-scale` BEFORE scaling any service to `0`.
 * 4. Scales each service to `0` in turn (never `docker stop`), waits for its zero non-terminal tasks,
 *    and runs `operation`.
 * 5. On `SwarmVolumePartialRestoreError`, marks `# status=partial-restore`, keeps services at `0`,
 *    and leaves `.swarm-scale` and `.held` intact. Otherwise scales every service back on EVERY
 *    exit, then clears the record and releases the hold.
 */
export async function runSwarmScaledOperation<T>(
  transport: SwarmScaleTransport,
  input: RunSwarmScaledInput,
  operation: () => Promise<T>,
): Promise<{ recoveredPrevious: boolean; restored: Record<string, number>; result: T }> {
  // R1: acquire lock & hold FIRST, before inspecting `.swarm-scale`.
  await transport.acquireHold?.();

  let recoveredPrevious = false;
  let continuingPartialRestore = false;
  let record: SwarmScaleRecord;
  let recorded: Record<string, number>;
  let keepHoldOnSetupError = false;

  try {
    const existing = await transport.readRecord();
    if (existing !== undefined) {
      if (existing.status === "partial-restore") {
        const existingPartials = existing.partialVolumes ?? [];
        if (input.reason !== "restore") {
          keepHoldOnSetupError = true;
          throw halfRestored(existing);
        }
        // S1: refuse restoring an unrelated volume while partial volume(s) remain un-restored.
        if (
          existingPartials.length > 0 &&
          input.volumeName !== undefined &&
          !existingPartials.includes(input.volumeName) &&
          input.allowUnrelatedPartial !== true
        ) {
          keepHoldOnSetupError = true;
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `Volume${existingPartials.length === 1 ? "" : "s"} ${listText(existingPartials)} of ${existing.stack} ${existingPartials.length === 1 ? "is" : "are"} left partially restored, so OpsCrew refuses to restore "${input.volumeName}" alone while ${existingPartials.length === 1 ? "it stays" : "they stay"} incomplete. Nothing was changed.`,
            {
              hint: `Restore ${listText(existingPartials)} first with \`opscrew restore <id> --only ${existingPartials[0]}\` (or run a full \`opscrew restore <id>\`).`,
            },
          );
        }
        // Completing a previously failed restore: preserve the original replica counts on disk
        // (never overwrite them with the current 0 replicas!).
        continuingPartialRestore = true;
        recoveredPrevious = true;
        // This volume may stop services that the failed one didn't: their counts are recorded too,
        // before they stop, so they start again with the others.
        const more = input.services.filter((service) => !(service in existing.services));
        recorded = { ...(await startCounts(transport, more)), ...existing.services };
        record = { ...existing, services: recorded };
        if (more.length > 0) await transport.markPartialRestore?.(record);
      } else {
        for (const [service, replicas] of Object.entries(existing.services)) {
          await transport.setReplicas(service, replicas);
          await input.onStep?.(`after-scale-back:${service}`);
        }
        await transport.clearRecord();
        recoveredPrevious = true;
        recorded = await startCounts(transport, input.services);
        record = {
          version: 1,
          stack: input.stack,
          clusterId: input.clusterId,
          dataNodeId: input.dataNodeId,
          recordedAt: (input.now ?? (() => new Date().toISOString()))(),
          reason: input.reason,
          services: recorded,
        };
        await transport.writeRecord(record);
      }
    } else {
      recorded = await startCounts(transport, input.services);
      record = {
        version: 1,
        stack: input.stack,
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
        recordedAt: (input.now ?? (() => new Date().toISOString()))(),
        reason: input.reason,
        services: recorded,
      };
      await transport.writeRecord(record);
    }
  } catch (error) {
    if (!keepHoldOnSetupError) {
      await transport.releaseHold?.();
    }
    throw error;
  }

  let result: T;
  let keepScaledDown = false;
  try {
    await input.onStep?.("after-record");
    for (const service of input.services) {
      await transport.setReplicas(service, 0);
      await input.onStep?.(`after-scale-down:${service}`);
      await transport.waitStopped(service);
      await input.onStep?.(`after-wait-stopped:${service}`);
    }
    result = await operation();
    await input.onStep?.("after-operation");
    // S1: when completing a partial restore, remove ONLY this volume from `partialVolumes`.
    // Keep services scaled to 0 until EVERY partial volume has been restored cleanly!
    if (continuingPartialRestore) {
      const remainingPartials =
        input.volumeName === undefined
          ? []
          : (record.partialVolumes ?? []).filter((v) => v !== input.volumeName);
      if (remainingPartials.length > 0) {
        keepScaledDown = true;
        await transport.markPartialRestore?.({
          ...record,
          status: "partial-restore",
          partialVolumes: remainingPartials,
        });
      }
    }
  } catch (error) {
    if (error instanceof SwarmVolumePartialRestoreError || continuingPartialRestore) {
      keepScaledDown = true;
      const nextPartials =
        error instanceof SwarmVolumePartialRestoreError && input.volumeName !== undefined
          ? [...new Set([...(record.partialVolumes ?? []), input.volumeName])].sort()
          : [...(record.partialVolumes ?? [])].sort();
      await transport.markPartialRestore?.({
        ...record,
        status: "partial-restore",
        ...(nextPartials.length > 0 ? { partialVolumes: nextPartials } : {}),
      });
    }
    throw error;
  } finally {
    if (!keepScaledDown) {
      for (const [service, replicas] of Object.entries(recorded)) {
        await transport.setReplicas(service, replicas);
        await input.onStep?.(`after-scale-back:${service}`);
      }
      await transport.clearRecord();
      await transport.releaseHold?.();
    }
  }
  return { recoveredPrevious, restored: recorded, result };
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
 * Takes or restores a stop-only Swarm volume on Own Swarm using `.swarm.lock` / `.snapshots/.held`,
 * crash-safe scale-to-0, and `--network none` archive container with integrity checks on `dataNodeId`.
 */
export async function runOwnSwarmVolumeOperation(
  remote: RemoteExec,
  input: {
    app: string;
    stackName: string;
    clusterId: string;
    dataNodeId: string;
    services: readonly string[];
    volumeKey: string;
    /** Logical part name tracked in `# partial-volumes` (defaults to `volumeKey`, S1). */
    volumeName?: string;
    allowUnrelatedPartial?: boolean;
    mode: "backup" | "restore";
    archivePath: string;
    onStep?: (step: SwarmScaleStep) => void | Promise<void>;
    sleep?: (ms: number) => Promise<void>;
    stopTimeoutMs?: number;
  },
): Promise<{ recoveredPrevious: boolean; restored: Record<string, number>; size?: number }> {
  const transport = ownSwarmScaleTransport(remote, {
    app: input.app,
    stackName: input.stackName,
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
    ...(input.stopTimeoutMs === undefined ? {} : { stopTimeoutMs: input.stopTimeoutMs }),
  });
  const outcome = await runSwarmScaledOperation(
    transport,
    {
      stack: input.stackName,
      clusterId: input.clusterId,
      dataNodeId: input.dataNodeId,
      reason: input.mode === "backup" ? "snapshot" : "restore",
      services: input.services,
      volumeName: input.volumeName ?? input.volumeKey,
      ...(input.allowUnrelatedPartial === true ? { allowUnrelatedPartial: true } : {}),
      ...(input.onStep === undefined ? {} : { onStep: input.onStep }),
    },
    () =>
      swarmVolumeArchive(remote, {
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
        stackName: input.stackName,
        volumeKey: input.volumeKey,
        mode: input.mode,
        archivePath: input.archivePath,
        busyboxImage: IMAGES.busybox.ref,
      }),
  );
  return {
    recoveredPrevious: outcome.recoveredPrevious,
    restored: outcome.restored,
    ...(outcome.result.size === undefined ? {} : { size: outcome.result.size }),
  };
}

/** What stops while `part` is copied stopped, or restored, in order: what mounts a folder, or itself. */
function stoppedServices(plan: DeployPlan, part: SnapshotPart): string[] {
  return swarmFolderPart(part) ? swarmFolderServices(plan, [part]) : [part.name];
}

/** Copies the folder `volumeKey` while everything runs (`snapshot: "live"`), never half-restored. */
async function copyLiveFolder(
  remote: RemoteExec,
  app: string,
  place: { stackName: string; clusterId: string; dataNodeId: string },
  copy: { volumeKey: string; archivePath: string },
): Promise<{ size?: number }> {
  const record = await readSwarmScaleRecord(remote, app, {
    stack: place.stackName,
    clusterId: place.clusterId,
    dataNodeId: place.dataNodeId,
  });
  if (record?.status === "partial-restore") throw halfRestored(record);
  return swarmVolumeArchive(remote, {
    ...place,
    ...copy,
    mode: "backup",
    busyboxImage: IMAGES.busybox.ref,
  });
}

/**
 * End-to-end Own Swarm `opscrew snapshot` implementation (B1), wired directly from `takeSnapshot`.
 */
export async function takeOnOwnSwarm(
  run: SnapshotRun,
  parts: readonly SnapshotPart[],
  approveStop: () => Promise<boolean>,
): Promise<TakenSnapshot> {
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
  const resolved = await resolveOwnSwarmNode(deps.paths, plan, facts, `opscrew snapshot${flags}`);
  const stackName = swarmStackName(plan.app.name);
  const approved = await approveStop();
  const id = snapshotIdAt(deps.clock.now());
  const snapDir = `/srv/apps/${plan.app.name}/.snapshots/${id}.partial`;
  const recordedServices: SnapshotService[] = [];
  const aboutServices: { name: string; kind: string; file: string; size: number }[] = [];

  for (const part of parts) {
    const targetPath = `${snapDir}/${part.file}`;
    if (part.online && swarmOnlineExecDumpCommand(part) !== undefined) {
      deps.reporter.step(`Copying ${part.name} on your Docker Swarm (online)`);
      const { size } = await takeOwnSwarmOnlinePart(session.remote, {
        clusterId: resolved.clusterId,
        dataNodeId: resolved.dataNodeId,
        stackName,
        part,
        targetPath,
      });
      aboutServices.push({ name: part.name, kind: part.kind, file: part.file, size });
      recordedServices.push({ name: part.name, kind: part.kind, state: "copied", size });
      continue;
    }
    const volumeKey = swarmPartVolumeKey(part);
    if (volumeKey === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Part "${part.name}" (${part.kind}) has no Swarm volume mapping for stop-only snapshots.`,
      );
    }
    if (part.online) {
      deps.reporter.step(`Copying ${part.name} on your Docker Swarm while the app runs`);
      const { size } = await copyLiveFolder(
        session.remote,
        plan.app.name,
        { stackName, clusterId: resolved.clusterId, dataNodeId: resolved.dataNodeId },
        { volumeKey, archivePath: targetPath },
      );
      aboutServices.push({ name: part.name, kind: part.kind, file: part.file, size: size ?? 0 });
      recordedServices.push({
        name: part.name,
        kind: part.kind,
        state: "copied",
        size: size ?? 0,
      });
      continue;
    }
    const stopServices = stoppedServices(plan, part);
    deps.reporter.step(
      `Scaling ${listText(stopServices)} to 0 and archiving ${part.name} on your Docker Swarm`,
    );
    const { size } = await runOwnSwarmVolumeOperation(session.remote, {
      app: plan.app.name,
      stackName,
      clusterId: resolved.clusterId,
      dataNodeId: resolved.dataNodeId,
      services: stopServices,
      stopTimeoutMs: swarmStopWaitSeconds(plan) * 1000,
      volumeKey,
      mode: "backup",
      archivePath: targetPath,
    });
    aboutServices.push({ name: part.name, kind: part.kind, file: part.file, size: size ?? 0 });
    recordedServices.push({
      name: part.name,
      kind: part.kind,
      state: "copied",
      size: size ?? 0,
    });
  }

  const about = {
    id,
    kind: "manual",
    taken: deps.clock
      .now()
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z"),
    version: "",
    services: aboutServices,
  };
  await finalizeOwnSwarmSnapshot(session.remote, {
    app: plan.app.name,
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
    id,
    aboutJson: JSON.stringify(about),
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `take Own Swarm snapshot ${id} (${recordedServices.map((s) => s.name).join(", ")}${approved ? ", stopped" : ""})`,
    target: "own server",
    decision: "allow",
  });
  return {
    id,
    where: `on your Docker Swarm (node ${resolved.dataNodeId})`,
    services: recordedServices,
  };
}

/**
 * End-to-end Own Swarm `opscrew restore <id>` implementation (B1), wired directly from `restoreSnapshot`.
 */
export async function restoreOnOwnSwarm(
  run: SnapshotRun,
  id: string,
  options: RestoreSnapshotOptions = {},
): Promise<RestoredSnapshot> {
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
    `opscrew restore ${id}${flags}`,
  );
  const stackName = swarmStackName(plan.app.name);
  const rawAbouts = await listOwnSwarmSnapshots(session.remote, plan.app.name);
  const parsedAbouts = rawAbouts
    .map((text) => ({ text, about: parseAboutLine(text) }))
    .filter((entry): entry is { text: string; about: About } => entry.about !== undefined);
  const found = parsedAbouts.find((entry) => entry.about.id === id);
  if (found === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `No snapshot ${id} was found on your Docker Swarm (node ${resolved.dataNodeId}). Nothing was changed.`,
      { hint: `Run \`opscrew snapshot list${flags}\` to see available snapshots.` },
    );
  }
  const { about: targetAbout, text: targetAboutText } = found;
  const allParts = snapshotParts(plan);
  const chosen =
    options.only === undefined
      ? allParts.filter((part) => targetAbout.services.some((s) => s.name === part.name))
      : allParts.filter((part) => part.name === options.only);
  if (chosen.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      options.only === undefined
        ? `Snapshot ${id} holds none of this plan's data parts. Nothing was changed.`
        : `Snapshot ${id} has no part named "${options.only}". Nothing was changed.`,
    );
  }
  // A queue's .rdb can't be put back on a Swarm yet: a full restore leaves the queue as it is, and
  // asking for that part alone is refused before anything is approved or touched.
  const unsupported = chosen.find(
    (part) =>
      (part.kind === "valkey" || part.kind === "redis" || part.kind === "dragonfly") &&
      part.mode !== "cache" &&
      (part.online ? swarmOnlineExecRestoreCommand(part) : undefined) === undefined,
  );
  if (unsupported !== undefined && options.only !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Restoring ${unsupported.kind} queue service "${unsupported.name}" from an .rdb dump is not supported on Own Swarm yet. Nothing was changed.`,
      { hint: `Pass \`--only <part>\` to restore another part from snapshot ${id}.` },
    );
  }
  // S1: if an earlier restore left specific volume(s) partial, refuse any restore whose selected
  // parts do NOT include at least one of those partial volumes — before asking or touching data!
  const existingScale = await readSwarmScaleRecord(session.remote, plan.app.name, {
    stack: stackName,
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
  });
  const partialVolumes =
    existingScale?.status === "partial-restore" ? (existingScale.partialVolumes ?? []) : [];
  const chosenNames = new Set(chosen.map((p) => p.name));
  if (partialVolumes.length > 0 && !partialVolumes.some((v) => chosenNames.has(v))) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Volume${partialVolumes.length === 1 ? "" : "s"} ${listText(partialVolumes)} of ${stackName} ${partialVolumes.length === 1 ? "was" : "were"} left partially restored by an earlier run, so OpsCrew refuses to restore ${listText(chosen.map((p) => p.name))} while ${partialVolumes.length === 1 ? "it stays" : "they stay"} incomplete. Nothing was changed.`,
      {
        hint: `Restore ${listText(partialVolumes)} first with \`opscrew restore ${id}${flags} --only ${partialVolumes[0]}\` (or run a full \`opscrew restore ${id}${flags}\`).`,
      },
    );
  }
  const coversPartial = partialVolumes.some((v) => chosenNames.has(v));
  const where = `on your Docker Swarm (node ${resolved.dataNodeId})`;
  await approveRestore(run, {
    id,
    holders: [
      {
        server: APP_SERVER,
        name: `your Docker Swarm (node ${resolved.dataNodeId})`,
        about: targetAbout,
        text: targetAboutText,
        images: new Map(),
        planParts: allParts,
        parts: chosen,
      },
    ],
    where,
    options,
    approvalFile: false,
  });

  const snapDir = `/srv/apps/${plan.app.name}/.snapshots/${id}`;
  const skipped = new Set<string>();
  for (const part of chosen) {
    const archivePath = `${snapDir}/${part.file}`;
    const restoreCmd = part.online ? swarmOnlineExecRestoreCommand(part) : undefined;
    if (restoreCmd !== undefined) {
      deps.reporter.step(`Restoring ${part.name} on your Docker Swarm (online)`);
      await swarmOnlineRestore(session.remote, {
        clusterId: resolved.clusterId,
        dataNodeId: resolved.dataNodeId,
        stackName,
        serviceName: part.name,
        restoreCommand: restoreCmd,
        archivePath,
      });
      continue;
    }
    if (part.kind === "valkey" || part.kind === "redis" || part.kind === "dragonfly") {
      skipped.add(part.name);
      if (part.mode === "cache") {
        deps.reporter.info(
          `Skipping ephemeral cache part "${part.name}" during restore; it rebuilds from live traffic.`,
        );
      } else {
        deps.reporter.warn(
          `Left the queue "${part.name}" as it is: OpsCrew can't restore a ${part.kind} queue on Own Swarm yet.`,
        );
      }
      continue;
    }
    const volumeKey = swarmPartVolumeKey(part);
    if (volumeKey === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Part "${part.name}" (${part.kind}) has no Swarm volume mapping for restore.`,
      );
    }
    const stopServices = stoppedServices(plan, part);
    deps.reporter.step(
      `Scaling ${listText(stopServices)} to 0 and restoring ${part.name} on your Docker Swarm`,
    );
    await runOwnSwarmVolumeOperation(session.remote, {
      app: plan.app.name,
      stackName,
      clusterId: resolved.clusterId,
      dataNodeId: resolved.dataNodeId,
      services: stopServices,
      stopTimeoutMs: swarmStopWaitSeconds(plan) * 1000,
      volumeKey,
      volumeName: part.name,
      ...(coversPartial ? { allowUnrelatedPartial: true } : {}),
      mode: "restore",
      archivePath,
    });
  }

  const restored = chosen.filter((p) => !skipped.has(p.name));
  const stillPartial = partialVolumes.filter((v) => !chosenNames.has(v));
  if (stillPartial.length > 0) {
    deps.reporter.warn(
      `The app stays stopped, because an earlier restore stopped partway through ${listText(stillPartial)}. Run \`opscrew restore ${id}${flags} --only ${stillPartial[0]}\` to finish and start it again.`,
    );
  }

  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `restore Own Swarm snapshot ${id} (${restored.map((p) => p.name).join(", ")})`,
    target: "own server",
    decision: "allow",
  });
  return {
    id,
    saved: { [APP_SERVER]: id },
    where,
    services: restored.map((p) => ({ name: p.name })),
  };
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
  const confirmPhrase = `${plan.app.name}-drill`;
  const decision = await deps.approvals.request({
    kind: "remote-exec",
    title: `Run isolated ADR 0034 restore drill of snapshot ${targetAbout.id} on your Docker Swarm`,
    details: [
      `Snapshot: ${targetAbout.id}`,
      `Parts verified: ${parts.map((p) => p.name).join(", ")}`,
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
  let ok = true;

  for (const part of parts) {
    const svc = plan.services.find((s) => s.enabled && s.name === part.name);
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
        `_c=${shellQuote(container)}`,
        'cleanup() { docker rm -f "$_c" >/dev/null 2>&1 || true; }',
        "trap cleanup EXIT INT TERM",
        '_drill_pw="$(od -An -tx1 -N16 /dev/urandom | tr -d " \\n")"',
        'docker rm -f "$_c" >/dev/null 2>&1 || true',
        `docker run -d --network none --name "$_c" ${initEnv} ${shellQuote(imageRef)} >/dev/null`,
        "_tries=60; _ready=0",
        'while [ "$_tries" -gt 0 ]; do',
        `  if docker exec "$_c" sh -c ${shellQuote(waitCmd)} >/dev/null 2>&1; then _ready=1; break; fi`,
        "  _tries=$((_tries - 1)); sleep 1",
        "done",
        '[ "$_ready" = "1" ] || { echo "Drill container $_c did not become ready" >&2; exit 1; }',
        `docker exec -i "$_c" sh -c ${shellQuote(restoreCmd)} < ${shellQuote(`${snapDir}/${part.file}`)} >/dev/null`,
        `docker exec "$_c" sh -c ${shellQuote(countCmd)}`,
      ].join("\n");
      const res = await session.remote.run(script, { timeoutMs: 300_000 });
      // S2: a drill passes ONLY on a strictly positive integer count (> 0), never 0, empty, or non-numeric.
      const lastLine = res.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
      const parsedCount = /^[1-9][0-9]*$/.test(lastLine)
        ? Number.parseInt(lastLine, 10)
        : Number.NaN;
      if (res.exitCode !== 0 || !Number.isInteger(parsedCount) || parsedCount <= 0) {
        ok = false;
      } else {
        tables.push({ service: part.name, count: parsedCount });
      }
    } else if (
      !part.online ||
      part.kind === "sqlite" ||
      part.kind === "files" ||
      part.kind === "volume"
    ) {
      // R5: only archive parts (.tar/.tar.gz) go to tar -tf; cache .rdb parts are skipped.
      const verifyFlags = part.file.endsWith(".gz") || part.file.endsWith(".tgz") ? "-tzf" : "-tf";
      const res = await session.remote.run(
        `docker run --rm --network none -v ${shellQuote(`${snapDir}:/snap:ro`)} ${shellQuote(IMAGES.busybox.ref)} tar ${verifyFlags} ${shellQuote(`/snap/${part.file}`)} >/dev/null`,
        { timeoutMs: 120_000 },
      );
      if (res.exitCode !== 0) ok = false;
    }
  }

  const endIso = deps.clock
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const resultWord = ok ? "healthy" : "failed";
  const recordLine = `${DRILL_RECORD_PREFIX}${endIso} manual ${resultWord} id=${targetAbout.id} start=${startIso} stack=${drillStack} cleaned=true`;
  await session.remote.run(
    `mkdir -p ${shellQuote(`/srv/apps/${plan.app.name}/.snapshots`)} && printf '%s\\n' ${shellQuote(recordLine)} >> ${shellQuote(drillsLog)}`,
    { timeoutMs: 15_000 },
  );
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `restore drill on Own Swarm snapshot ${targetAbout.id}: ${resultWord}`,
    target: "own server",
    decision: "allow",
  });

  const record = {
    end: endIso,
    kind: "manual" as const,
    result: ok ? ("healthy" as const) : ("failed" as const),
    id: targetAbout.id,
    start: startIso,
    parts: parts.map((part) => {
      const entry = targetAbout.services.find((s) => s.name === part.name);
      return {
        name: part.name,
        size: entry !== undefined && "size" in entry ? entry.size : 0,
        seconds: 0,
      };
    }),
    tables,
    removal: "removed" as const,
    cleaned: true,
  };
  return drillReport(record, {
    id: targetAbout.id,
    flags,
    ownLogins: [],
    where: `on your Docker Swarm (node ${resolved.dataNodeId})`,
    target: "server",
    app: plan.app.name,
  });
}
