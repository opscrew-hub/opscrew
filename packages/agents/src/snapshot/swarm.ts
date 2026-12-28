/**
 * Docker Swarm snapshot, crash-safe scale-to-0, restore, and ADR 0034 restore-drill orchestration
 * for both Own Swarm (SSH) and Portainer Swarm (Feature 113, T11309, FR-11309..11311).
 *
 * Crash-safety guarantees (FR-11310):
 * - NEVER runs `docker stop` on a Swarm task container (Swarm respawns it immediately).
 * - Before scaling any service down, writes all affected services' live replica counts to disk
 *   (next to `.snapshots/.held` on Own Swarm; in `.opscrew/swarm-scale.json` on Portainer Swarm).
 * - Refuses to overwrite an existing scale record left by a previous interrupted run.
 * - Restores recorded replica counts on EVERY exit (`finally`), then removes the record and hold.
 * - A subsequent run or explicit `--resume` (`resumeSwarmScale`) finishes any interrupted run so
 *   no service is ever stranded at 0 replicas.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createDrillStack,
  type PortainerClient,
  planDrillStack,
  removeDrillStack,
  stackPlanHash,
} from "@opscrew/connector-portainer";
import {
  clearSwarmScaleRecord,
  inspectSwarmServiceReplicas,
  readSwarmScaleRecord,
  type SwarmScaleRecord,
  SwarmScaleRecordSchema,
  scaleSwarmService,
  swarmOnlineDump,
  swarmVolumeArchive,
  waitSwarmTasksStopped,
  writeSwarmScaleRecord,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import {
  IMAGES,
  renderSwarmDrillStack,
  type SnapshotPart,
  swarmOnlineExecDumpCommand,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";

/** Transport interface implementing crash-safe scale-to-0 storage and Swarm service scaling. */
export interface SwarmScaleTransport {
  /** Reads the persisted scale record, or `undefined` if none exists. */
  readRecord(): Promise<SwarmScaleRecord | undefined>;
  /** Writes the scale record BEFORE scaling any service down. MUST refuse overwriting an existing record. */
  writeRecord(record: SwarmScaleRecord): Promise<void>;
  /** Removes the scale record after every service has been restored. */
  clearRecord(): Promise<void>;
  /** Optional deploy/autoscaler lock & hold acquisition. */
  acquireHold?(): Promise<void>;
  /** Optional deploy/autoscaler lock & hold release. */
  releaseHold?(): Promise<void>;
  /** Reads the current desired replica count for `service`. */
  getReplicas(service: string): Promise<number>;
  /** Scales `service` to `replicas` (via `docker service scale` or Docker ServiceUpdate API). */
  setReplicas(service: string, replicas: number): Promise<void>;
  /** Waits until all tasks of `service` have reached a terminal state. */
  waitStopped(service: string): Promise<void>;
}

/** Local scale-record path for Portainer Swarm (`<stateDir>/swarm-scale.json`). */
export function portainerSwarmScaleRecordFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "swarm-scale.json");
}

/** Own Swarm SSH transport for crash-safe scale-to-0 (record stored on `dataNodeId`). */
export function ownSwarmScaleTransport(
  remote: RemoteExec,
  input: {
    app: string;
    stackName: string;
    clusterId: string;
    dataNodeId: string;
    acquireHold?: () => Promise<void>;
    releaseHold?: () => Promise<void>;
    sleep?: (ms: number) => Promise<void>;
  },
): SwarmScaleTransport {
  return {
    readRecord: () => readSwarmScaleRecord(remote, input.app),
    writeRecord: (record) => writeSwarmScaleRecord(remote, input.app, record),
    clearRecord: () =>
      clearSwarmScaleRecord(remote, input.app, {
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
      }),
    ...(input.acquireHold === undefined ? {} : { acquireHold: input.acquireHold }),
    ...(input.releaseHold === undefined ? {} : { releaseHold: input.releaseHold }),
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
        ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
      }),
  };
}

/** Minimal Portainer Swarm service scaling client (wraps Docker ServiceInspect + ServiceUpdate). */
export interface PortainerSwarmScaler {
  getReplicas(service: string): Promise<number>;
  setReplicas(service: string, replicas: number): Promise<void>;
  waitStopped(service: string): Promise<void>;
}

/**
 * Portainer Swarm transport for crash-safe scale-to-0: stores the replica record atomically in
 * `.opscrew/swarm-scale.json` on the operator's machine BEFORE the first scale-down and refuses
 * to overwrite an existing unfinished record.
 */
export function portainerSwarmScaleTransport(
  paths: Pick<ProjectPaths, "stateDir">,
  scaler: PortainerSwarmScaler,
): SwarmScaleTransport {
  const file = portainerSwarmScaleRecordFile(paths);
  return {
    async readRecord() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      return SwarmScaleRecordSchema.parse(JSON.parse(text));
    },
    async writeRecord(record) {
      const valid = SwarmScaleRecordSchema.parse(record);
      const existing = await this.readRecord();
      if (existing !== undefined) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `An unfinished Swarm scale-to-0 record already exists at ${file}. OpsCrew will not overwrite it.`,
          {
            hint: "Run with `--resume` (or re-run the snapshot/restore) to restore recorded replica counts first.",
          },
        );
      }
      await mkdir(paths.stateDir, { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify(valid, null, 2)}\n`);
    },
    async clearRecord() {
      await rm(file, { force: true });
    },
    getReplicas: (service) => scaler.getReplicas(service),
    setReplicas: (service, replicas) => scaler.setReplicas(service, replicas),
    waitStopped: (service) => scaler.waitStopped(service),
  };
}

/** Lifecycle checkpoints emitted for deterministic crash-recovery tests. */
export type SwarmScaleStep =
  | "after-record"
  | `after-scale-down:${string}`
  | `after-wait-stopped:${string}`
  | "after-operation"
  | `after-scale-back:${string}`;

export interface RunSwarmScaledInput {
  stack: string;
  clusterId: string;
  dataNodeId: string;
  reason: "snapshot" | "restore";
  services: readonly string[];
  now?: () => string;
  /** Optional hook invoked after each step (used by crash-recovery tests). */
  onStep?: (step: SwarmScaleStep) => void | Promise<void>;
}

/**
 * Restores any services recorded in an unfinished on-disk scale record (`--resume` or start of next
 * run). Returns the restored replica map, or `undefined` if no unfinished record existed.
 */
export async function resumeSwarmScale(
  transport: SwarmScaleTransport,
  onStep?: (step: SwarmScaleStep) => void | Promise<void>,
): Promise<Record<string, number> | undefined> {
  const existing = await transport.readRecord();
  if (existing === undefined) return undefined;
  for (const [service, replicas] of Object.entries(existing.services)) {
    await transport.setReplicas(service, replicas);
    await onStep?.(`after-scale-back:${service}`);
  }
  await transport.clearRecord();
  await transport.releaseHold?.();
  return existing.services;
}

/**
 * Runs a stop-only Swarm snapshot or restore operation safely:
 * 1. If a previous run crashed leaving a scale record on disk, restores those replica counts first
 *    (never overwriting the record).
 * 2. Acquires lock/hold, inspects live replica counts, and persists them to disk BEFORE scaling
 *    any service to 0.
 * 3. Scales each service to 0 (never `docker stop`) and waits for all tasks to reach terminal state.
 * 4. Executes `operation`.
 * 5. In `finally` (on EVERY exit), scales every service back to its recorded count, clears the
 *    record, and releases the hold.
 */
export async function runSwarmScaledOperation<T>(
  transport: SwarmScaleTransport,
  input: RunSwarmScaledInput,
  operation: () => Promise<T>,
): Promise<{ recoveredPrevious: boolean; restored: Record<string, number>; result: T }> {
  const recovered = await resumeSwarmScale(transport);
  await transport.acquireHold?.();
  const recorded: Record<string, number> = {};
  for (const service of input.services) {
    recorded[service] = await transport.getReplicas(service);
  }
  const record: SwarmScaleRecord = {
    version: 1,
    stack: input.stack,
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    recordedAt: (input.now ?? (() => new Date().toISOString()))(),
    reason: input.reason,
    services: recorded,
  };
  await transport.writeRecord(record);

  let result: T;
  try {
    await input.onStep?.("after-record");
    for (const service of input.services) {
      await transport.setReplicas(service, 0);
      await input.onStep?.(`after-scale-down:${service}`);
    }
    for (const service of input.services) {
      await transport.waitStopped(service);
      await input.onStep?.(`after-wait-stopped:${service}`);
    }
    result = await operation();
    await input.onStep?.("after-operation");
  } finally {
    for (const [service, replicas] of Object.entries(recorded)) {
      await transport.setReplicas(service, replicas);
      await input.onStep?.(`after-scale-back:${service}`);
    }
    await transport.clearRecord();
    await transport.releaseHold?.();
  }
  return { recoveredPrevious: recovered !== undefined, restored: recorded, result };
}

/**
 * Executes an online dump on Own Swarm over SSH (`docker exec` inside the running `dataNodeId` task
 * container — never setting `attachable: true` on `internal`).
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
): Promise<void> {
  const dumpCommand = swarmOnlineExecDumpCommand(input.part);
  if (dumpCommand === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Part "${input.part.name}" (${input.part.kind}) is not an online dump kind on Swarm.`,
    );
  }
  await swarmOnlineDump(remote, {
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    stackName: input.stackName,
    serviceName: input.part.name,
    dumpCommand,
    targetPath: input.targetPath,
  });
}

/**
 * Takes or restores a stop-only Swarm volume on Own Swarm using crash-safe scale-to-0 and
 * `--network none` archive container on `dataNodeId`.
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
    mode: "backup" | "restore";
    archivePath: string;
    onStep?: (step: SwarmScaleStep) => void | Promise<void>;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<{ recoveredPrevious: boolean; restored: Record<string, number> }> {
  const transport = ownSwarmScaleTransport(remote, {
    app: input.app,
    stackName: input.stackName,
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  });
  const outcome = await runSwarmScaledOperation(
    transport,
    {
      stack: input.stackName,
      clusterId: input.clusterId,
      dataNodeId: input.dataNodeId,
      reason: input.mode === "backup" ? "snapshot" : "restore",
      services: input.services,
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
  return { recoveredPrevious: outcome.recoveredPrevious, restored: outcome.restored };
}

/**
 * Runs an isolated ADR 0034 restore drill on Portainer Swarm via a static non-Git `dataNodeId`-
 * pinned drill stack (`opscrew-<app>-drill`) with `internal: true` network, zero published ports,
 * no Docker socket, and guaranteed removal on exit.
 */
export async function runPortainerSwarmDrill(
  client: PortainerClient,
  plan: DeployPlan,
  input: {
    environmentId: number;
    swarmId: string;
    dataNodeId: string;
    snapshotId: string;
    env: Readonly<Record<string, string>>;
    verify?: (stackId: number) => Promise<void>;
    wait?: { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> };
  },
): Promise<{ stackId: number; removed: boolean; planHash: string }> {
  const rendered = renderSwarmDrillStack(plan, {
    dataNodeId: input.dataNodeId,
    snapshotId: input.snapshotId,
  });
  const [stacks, volumes] = await Promise.all([
    client.listStacks(input.environmentId),
    client.listVolumes(input.environmentId),
  ]);
  const drillPlan = planDrillStack(
    { stacks, volumes },
    {
      app: plan.app.name,
      environmentId: input.environmentId,
      swarmId: input.swarmId,
      snapshot: input.snapshotId,
      services: rendered.compose,
      withApp: rendered.compose,
      volumes: rendered.volumes,
      external: rendered.external,
    },
  );
  const planHash = stackPlanHash(drillPlan);
  const created = await createDrillStack(client, drillPlan, {
    approvedHash: planHash,
    env: input.env,
    ...(input.wait === undefined ? {} : { wait: input.wait }),
  });
  let removed = false;
  try {
    if (created.failure !== undefined) {
      throw new OpsCrewError("COMMAND_FAILED", `Swarm restore drill failed: ${created.failure}`);
    }
    await input.verify?.(created.stackId);
  } finally {
    const cleanup = await removeDrillStack(client, drillPlan, created.stackId);
    removed = cleanup.removed;
  }
  return { stackId: created.stackId, removed, planHash };
}
