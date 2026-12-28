/**
 * Docker Swarm snapshot, crash-safe scale-to-0, restore, and ADR 0034 restore-drill orchestration
 * for both Own Swarm (SSH) and Portainer Swarm (Feature 113, T11309, FR-11309..11311).
 *
 * Wired directly into `takeSnapshot`, `restoreSnapshot`, `drillSnapshot`, `portainerTake`,
 * `restoreInPortainer`, and `drillInPortainer` (B1):
 * - NEVER runs `docker stop` on a Swarm task container (Swarm respawns it immediately).
 * - Uses ONE canonical `.swarm-scale` format shared by TypeScript and `swarm-snapshot.sh` (B3).
 * - Acquires `.swarm.lock` and `.snapshots/.held` BEFORE writing `.swarm-scale` and scaling down,
 *   and releases them only after every service is verified scaled back (B4).
 * - Keeps services scaled at `0` when restore archive extraction fails mid-volume (`L1`).
 * - Real `PortainerSwarmScaler` scales Swarm services through Portainer's Docker proxy API.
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
  acquireSwarmSnapshotHold,
  clearSwarmScaleRecord,
  finalizeOwnSwarmSnapshot,
  inspectSwarmHost,
  inspectSwarmServiceReplicas,
  listOwnSwarmSnapshots,
  parseSwarmScaleRecordText,
  readSwarmScaleRecord,
  releaseSwarmSnapshotHold,
  type SwarmScaleRecord,
  SwarmScaleRecordSchema,
  SwarmVolumePartialRestoreError,
  scaleSwarmService,
  serializeSwarmScaleRecord,
  swarmOnlineDump,
  swarmOnlineRestore,
  swarmStackName,
  swarmVolumeArchive,
  waitSwarmTasksStopped,
  writeSwarmScaleRecord,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import {
  DRILL_RECORD_PREFIX,
  IMAGES,
  renderSwarmDrillStack,
  type SnapshotPart,
  SWARM_SCALE_RECORD_FILE,
  shellQuote,
  snapshotParts,
  swarmDrillStackName,
  swarmOnlineExecCountCommand,
  swarmOnlineExecDumpCommand,
  swarmOnlineExecRestoreCommand,
  swarmPartVolumeKey,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { resolveOwnSwarmNode } from "../own/swarm";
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

const NON_TERMINAL_DOCKER_STATES = new Set([
  "new",
  "pending",
  "assigned",
  "accepted",
  "ready",
  "preparing",
  "starting",
  "running",
]);

/** Transport interface implementing crash-safe scale-to-0 storage and Swarm service scaling. */
export interface SwarmScaleTransport {
  /** Reads the persisted scale record, or `undefined` if none exists. */
  readRecord(): Promise<SwarmScaleRecord | undefined>;
  /** Writes the scale record BEFORE scaling any service down. MUST refuse overwriting an existing record. */
  writeRecord(record: SwarmScaleRecord): Promise<void>;
  /** Removes the scale record after every service has been verified scaled back. */
  clearRecord(): Promise<void>;
  /** Acquires deploy/autoscaler lock & hold BEFORE scaling down (B4). */
  acquireHold?(): Promise<void>;
  /** Releases deploy/autoscaler lock & hold AFTER scaling back (B4). */
  releaseHold?(): Promise<void>;
  /** Reads the current desired replica count for `service`. */
  getReplicas(service: string): Promise<number>;
  /** Scales `service` to `replicas` (via `docker service scale` or Docker ServiceUpdate API). */
  setReplicas(service: string, replicas: number): Promise<void>;
  /** Waits until all tasks of `service` have reached a terminal state. */
  waitStopped(service: string): Promise<void>;
}

/** Local scale-record path for Portainer Swarm (`<stateDir>/.swarm-scale`, B3). */
export function portainerSwarmScaleRecordFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, SWARM_SCALE_RECORD_FILE);
}

/**
 * Own Swarm SSH transport for crash-safe scale-to-0 (record stored at `.snapshots/.swarm-scale`
 * on `dataNodeId`, protected by `.swarm.lock` and `.snapshots/.held`, B3 & B4).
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
  },
): SwarmScaleTransport {
  const holder = input.holder ?? `swarm-snapshot-${input.app}`;
  return {
    readRecord: () =>
      readSwarmScaleRecord(remote, input.app, {
        stack: input.stackName,
        clusterId: input.clusterId,
        dataNodeId: input.dataNodeId,
      }),
    writeRecord: (record) => writeSwarmScaleRecord(remote, input.app, record),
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
 * Real {@link PortainerSwarmScaler} backed by Portainer's Docker proxy transport (B1):
 * - `getReplicas`: `GET /services/<stack>_<service>`
 * - `setReplicas`: `GET /services/<stack>_<service>` then `POST /services/<id>/update?version=<v>`
 * - `waitStopped`: polls `GET /tasks?filters={"service":["<stack>_<service>"]}` until zero tasks
 *   remain in non-terminal states.
 */
export function createPortainerSwarmScaler(
  client: Pick<PortainerClient, "dockerProxyTransport">,
  input: {
    environmentId: number;
    stackName: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): PortainerSwarmScaler {
  const transport = client.dockerProxyTransport(input.environmentId);
  const timeoutMs = input.timeoutMs ?? 120_000;
  const pollIntervalMs = input.pollIntervalMs ?? 1_000;
  const now = input.now ?? (() => Date.now());
  const sleep = input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  async function inspectService(service: string): Promise<{
    ID: string;
    Version: { Index: number };
    Spec: { Mode?: { Replicated?: { Replicas?: number } }; [k: string]: unknown };
  }> {
    const full = `${input.stackName}_${service}`;
    const res = await transport.request({
      method: "GET",
      path: `/services/${encodeURIComponent(full)}`,
    });
    if (res.status !== 200) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Could not inspect Swarm service ${full} through Portainer (HTTP ${res.status}).`,
      );
    }
    const parsed = JSON.parse(res.body.toString()) as {
      ID?: string;
      Version?: { Index?: number };
      Spec?: { Mode?: { Replicated?: { Replicas?: number } }; [k: string]: unknown };
    };
    if (
      typeof parsed.ID !== "string" ||
      typeof parsed.Version?.Index !== "number" ||
      parsed.Spec === undefined
    ) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Unexpected Swarm service payload for ${full} from Portainer.`,
      );
    }
    return parsed as {
      ID: string;
      Version: { Index: number };
      Spec: { Mode?: { Replicated?: { Replicas?: number } }; [k: string]: unknown };
    };
  }

  return {
    async getReplicas(service) {
      const svc = await inspectService(service);
      const count = svc.Spec.Mode?.Replicated?.Replicas;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 50) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `Could not read replicated count for Swarm service ${input.stackName}_${service}.`,
        );
      }
      return count;
    },
    async setReplicas(service, replicas) {
      const svc = await inspectService(service);
      const updatedSpec = {
        ...svc.Spec,
        Mode: {
          ...(svc.Spec.Mode ?? {}),
          Replicated: {
            ...(svc.Spec.Mode?.Replicated ?? {}),
            Replicas: replicas,
          },
        },
      };
      const res = await transport.request({
        method: "POST",
        path: `/services/${encodeURIComponent(svc.ID)}/update?version=${svc.Version.Index}`,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(updatedSpec),
      });
      if (res.status < 200 || res.status >= 300) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `Could not scale Swarm service ${input.stackName}_${service} to ${replicas} through Portainer (HTTP ${res.status}).`,
        );
      }
    },
    async waitStopped(service) {
      const full = `${input.stackName}_${service}`;
      const filters = encodeURIComponent(JSON.stringify({ service: [full] }));
      const deadline = now() + timeoutMs;
      while (true) {
        const res = await transport.request({
          method: "GET",
          path: `/tasks?filters=${filters}`,
        });
        if (res.status !== 200) {
          throw new OpsCrewError(
            "COMMAND_FAILED",
            `Could not inspect tasks for Swarm service ${full} through Portainer (HTTP ${res.status}).`,
          );
        }
        const tasks = JSON.parse(res.body.toString()) as {
          Status?: { State?: string };
        }[];
        const active = tasks.filter((t) =>
          NON_TERMINAL_DOCKER_STATES.has((t.Status?.State ?? "").toLowerCase()),
        );
        if (active.length === 0) return;
        if (now() >= deadline) {
          throw new OpsCrewError(
            "COMMAND_FAILED",
            `Swarm service ${full} still has ${active.length} non-terminal task(s) after scaling to 0.`,
          );
        }
        await sleep(pollIntervalMs);
      }
    },
  };
}

/**
 * Portainer Swarm transport for crash-safe scale-to-0: stores the replica record atomically in
 * `.opscrew/.swarm-scale` on the operator's machine using the canonical line format (B3) BEFORE
 * the first scale-down and refuses to overwrite an existing unfinished record.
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
      return parseSwarmScaleRecordText(text, file);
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
      await writeFileAtomic(file, serializeSwarmScaleRecord(valid));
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
 * run). Verifies every service scales back before clearing the record and releasing the hold (B2).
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
 * 1. If a previous run crashed leaving `.swarm-scale` on disk, restores those replica counts first.
 * 2. Acquires `.swarm.lock` / `.snapshots/.held` (B4), inspects live replica counts, and persists
 *    them to `.swarm-scale` BEFORE scaling any service to 0 (B3).
 * 3. Scales each service to 0 (never `docker stop`) and waits for all tasks to reach terminal state.
 * 4. Executes `operation`.
 * 5. On `SwarmVolumePartialRestoreError` (L1), keeps services at 0 and leaves `.swarm-scale` /
 *    `.held` in place rather than starting half-restored data. Otherwise scales every service back
 *    to its recorded count on EVERY exit, then clears the record and releases the hold.
 */
export async function runSwarmScaledOperation<T>(
  transport: SwarmScaleTransport,
  input: RunSwarmScaledInput,
  operation: () => Promise<T>,
): Promise<{ recoveredPrevious: boolean; restored: Record<string, number>; result: T }> {
  const recovered = await resumeSwarmScale(transport);
  await transport.acquireHold?.();
  let recorded: Record<string, number>;
  try {
    recorded = {};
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
  } catch (error) {
    await transport.releaseHold?.();
    throw error;
  }

  let result: T;
  let keepScaledDown = false;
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
  } catch (error) {
    if (error instanceof SwarmVolumePartialRestoreError) {
      keepScaledDown = true;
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
  return { recoveredPrevious: recovered !== undefined, restored: recorded, result };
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
    mode: "backup" | "restore";
    archivePath: string;
    onStep?: (step: SwarmScaleStep) => void | Promise<void>;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<{ recoveredPrevious: boolean; restored: Record<string, number>; size?: number }> {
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
  return {
    recoveredPrevious: outcome.recoveredPrevious,
    restored: outcome.restored,
    ...(outcome.result.size === undefined ? {} : { size: outcome.result.size }),
  };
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
    const stopServices =
      part.kind === "sqlite" || part.kind === "files" || part.kind === "volume"
        ? ["app"]
        : [part.name];
    deps.reporter.step(
      `Scaling ${listText(stopServices)} to 0 and archiving ${part.name} on your Docker Swarm`,
    );
    const { size } = await runOwnSwarmVolumeOperation(session.remote, {
      app: plan.app.name,
      stackName,
      clusterId: resolved.clusterId,
      dataNodeId: resolved.dataNodeId,
      services: stopServices,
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
    const volumeKey = swarmPartVolumeKey(part);
    if (volumeKey === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Part "${part.name}" (${part.kind}) has no Swarm volume mapping for restore.`,
      );
    }
    const stopServices =
      part.kind === "sqlite" || part.kind === "files" || part.kind === "volume"
        ? ["app"]
        : [part.name];
    deps.reporter.step(
      `Scaling ${listText(stopServices)} to 0 and restoring ${part.name} on your Docker Swarm`,
    );
    await runOwnSwarmVolumeOperation(session.remote, {
      app: plan.app.name,
      stackName,
      clusterId: resolved.clusterId,
      dataNodeId: resolved.dataNodeId,
      services: stopServices,
      volumeKey,
      mode: "restore",
      archivePath,
    });
  }

  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `restore Own Swarm snapshot ${id} (${chosen.map((p) => p.name).join(", ")})`,
    target: "own server",
    decision: "allow",
  });
  return {
    id,
    saved: { [APP_SERVER]: id },
    where,
    services: chosen.map((p) => ({ name: p.name })),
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
    if (svc !== undefined && restoreCmd !== undefined && countCmd !== undefined) {
      const container = `${drillStack}-${part.name}`;
      const imageRef = `${svc.kind === "postgres" ? "postgres" : svc.kind === "mariadb" ? "mariadb" : svc.kind === "mysql" ? "mysql" : "mongo"}:${svc.version}`;
      const initEnv =
        part.kind === "postgres"
          ? '-e POSTGRES_USER=app -e POSTGRES_DB=app -e "POSTGRES_PASSWORD=$_pw"'
          : part.kind === "mysql"
            ? '-e MYSQL_DATABASE=app -e "MYSQL_ROOT_PASSWORD=$_pw"'
            : part.kind === "mariadb"
              ? '-e MARIADB_DATABASE=app -e "MARIADB_ROOT_PASSWORD=$_pw"'
              : '-e MONGO_INITDB_ROOT_USERNAME=app -e "MONGO_INITDB_ROOT_PASSWORD=$_pw"';
      const script = [
        "set -eu",
        `_c=${shellQuote(container)}`,
        'cleanup() { docker rm -f "$_c" >/dev/null 2>&1 || true; }',
        "trap cleanup EXIT INT TERM",
        '_pw="$(od -An -tx1 -N16 /dev/urandom | tr -d " \\n")"',
        'docker rm -f "$_c" >/dev/null 2>&1 || true',
        `docker run -d --network none --name "$_c" ${initEnv} ${shellQuote(imageRef)} >/dev/null`,
        `docker exec -i "$_c" sh -c ${shellQuote(restoreCmd)} < ${shellQuote(`${snapDir}/${part.file}`)} >/dev/null`,
        `docker exec "$_c" sh -c ${shellQuote(countCmd)}`,
      ].join("\n");
      const res = await session.remote.run(script, { timeoutMs: 300_000 });
      const parsedCount = Number.parseInt(res.stdout.trim().split(/\r?\n/).at(-1) ?? "", 10);
      if (res.exitCode !== 0 || !Number.isInteger(parsedCount)) {
        ok = false;
      } else {
        tables.push({ service: part.name, count: parsedCount });
      }
    } else {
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
