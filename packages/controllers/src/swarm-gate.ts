/**
 * Target-enforced Docker Swarm scale-gate runtime (Feature 113, T11321, ADR 0042 Swarm amendment).
 *
 * Enforces every Constitution Principle I & ADR 0042 Swarm invariant on the target itself:
 * 1. Verifies recipe SHA-256 before trusting any bound (tampered recipe -> refused + `actions.log`).
 * 2. Acquires an exclusive lock + writes an on-target concurrency lease before evaluating.
 * 3. Writes `lastScaleAtMs` to persistent state BEFORE mutating Docker Swarm.
 * 4. Inspects `GET /services/<stack>_<svc>`, asserts `com.docker.stack.namespace === "opscrew-<app>"`,
 *    allowlisted service name, `Spec.Mode.Replicated !== null` (never `global`), and
 *    `minCopies <= target <= maxCopies`, then calls `POST /services/{id}/update?version=<Index>`
 *    modifying ONLY `Spec.Mode.Replicated.Replicas` (single HTTP 409 retry after re-inspecting).
 * 5. Runs worker queue backlog commands in a short-lived container with
 *    `--read-only --cap-drop ALL --network <stack>_internal`, timeout `5..30s`, 64-byte stdout cap,
 *    dropping stderr and NEVER logging raw command output.
 *
 * All side effects (Docker Engine API, state/log store, lock, metrics reader, clock) are injected
 * so unit tests verify every security boundary offline.
 */
import { sha256Hex } from "@opscrew/core";
import { type SwarmAutoscalePolicy, SwarmAutoscalePolicySchema } from "@opscrew/plan-schema";
import { z } from "zod";
import type { AutoscaleLease, AutoscaleMetrics, MetricReading } from "./autoscale";
import {
  evaluateSwarmAutoscaleDecision,
  type SwarmAutoscalePricing,
  SwarmAutoscalePricingSchema,
  type SwarmServiceDecision,
  type SwarmServiceState,
} from "./swarm-autoscale";
import type { WorkerReadings } from "./workers";

/** Maximum stdout bytes accepted from a worker backlog probe command (ADR 0042 Swarm amendment). */
export const SWARM_BACKLOG_MAX_STDOUT_BYTES = 64;

/** Default lease duration (ms) for a single scale-gate tick. */
export const SWARM_GATE_LEASE_MS = 60_000;

/** Label key Docker Swarm sets on every service belonging to a stack. */
export const SWARM_STACK_NAMESPACE_LABEL = "com.docker.stack.namespace";

/** On-target recipe JSON schema bound by SHA-256 into the unit drop-in or Swarm config. */
export const SwarmScalerRecipeSchema = z.strictObject({
  app: z.string().min(1),
  environment: z.string().min(1),
  stackName: z.string().regex(/^opscrew-[a-z0-9][a-z0-9-]*$/),
  policy: SwarmAutoscalePolicySchema,
  pricing: SwarmAutoscalePricingSchema,
});
export type SwarmScalerRecipe = z.infer<typeof SwarmScalerRecipeSchema>;

/** Minimal Docker Engine `Service` inspection shape (`GET /services/{name}`). */
export interface SwarmServiceInspect {
  readonly ID: string;
  readonly Version: { readonly Index: number };
  readonly Spec: {
    readonly Name?: string;
    readonly Labels?: Readonly<Record<string, string>>;
    readonly Mode?: {
      readonly Replicated?: { readonly Replicas?: number } | null;
      readonly Global?: Record<string, unknown> | null;
    };
    readonly TaskTemplate?: {
      readonly ContainerSpec?: {
        readonly Image?: string;
        readonly [key: string]: unknown;
      };
      readonly [key: string]: unknown;
    };
    readonly [key: string]: unknown;
  };
  readonly UpdateStatus?: {
    readonly State?: string;
    readonly Message?: string;
  };
}

/** Result of `POST /services/{id}/update?version=<Index>`. */
export type SwarmServiceUpdateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 409; readonly message: string }
  | { readonly ok: false; readonly status: number; readonly message: string };

/** Short-lived hardened container spec for running a worker backlog command. */
export interface SwarmBacklogContainerSpec {
  readonly Image: string;
  readonly Cmd: readonly string[];
  readonly AttachStdout: true;
  readonly AttachStderr: false;
  readonly HostConfig: {
    readonly ReadonlyRootfs: true;
    readonly CapDrop: readonly ["ALL"];
    readonly NetworkMode: string;
    readonly AutoRemove: true;
  };
  readonly timeoutSeconds: number;
  readonly maxStdoutBytes: number;
}

/** Result of executing a worker backlog container (stderr is never returned or logged). */
export interface SwarmBacklogExecResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly stdout: string;
}

/** Injected Docker Engine API subset used by the scale-gate. */
export interface SwarmDockerApi {
  inspectService(serviceFullName: string): Promise<SwarmServiceInspect | undefined>;
  updateService(
    serviceId: string,
    versionIndex: number,
    spec: SwarmServiceInspect["Spec"],
  ): Promise<SwarmServiceUpdateResult>;
  runBacklogContainer?(spec: SwarmBacklogContainerSpec): Promise<SwarmBacklogExecResult>;
}

/** Exclusive lock interface (`.swarm.lock` / `flock -n` on Own Swarm; lockfile on Portainer). */
export interface SwarmGateLock {
  tryAcquire(): Promise<(() => Promise<void>) | undefined>;
}

/** Append-only `actions.log` JSON line (ADR 0042 D9). Never holds secrets or raw stdout/stderr. */
export interface SwarmActionLogEntry {
  readonly at: string;
  readonly controller: "swarm-autoscale";
  readonly recipeHash: string;
  readonly service: string;
  readonly action: string;
  readonly reason: string;
  readonly holder: string;
  readonly fromCopies?: number;
  readonly targetCopies?: number;
}

/** Persistent on-target state saved between ticks (lease, per-service `lastScaleAtMs`, samples). */
export interface SwarmGatePersistedState {
  lease?: AutoscaleLease;
  web?: {
    lastScaleAtMs?: number;
    lastChange?: "scale-out" | "scale-in";
  };
  workers?: Record<
    string,
    {
      lastScaleAtMs?: number;
      lastChange?: "scale-out" | "scale-in";
    }
  >;
}

/** Persistent store for recipe, state, and append-only `actions.log`. */
export interface SwarmGateStore {
  readState(): Promise<SwarmGatePersistedState>;
  writeState(state: SwarmGatePersistedState): Promise<void>;
  appendActionLog(entry: SwarmActionLogEntry): Promise<void>;
}

/** Returns the allowlisted Swarm service names and bounds from a verified recipe. */
export function swarmRecipeServiceBounds(
  policy: SwarmAutoscalePolicy,
): Map<string, { minCopies: number; maxCopies: number; kind: "web" | "worker" }> {
  const bounds = new Map<
    string,
    { minCopies: number; maxCopies: number; kind: "web" | "worker" }
  >();
  if (policy.web !== undefined) {
    bounds.set("app", {
      minCopies: policy.web.minCopies,
      maxCopies: policy.web.maxCopies,
      kind: "web",
    });
  }
  for (const w of policy.workers ?? []) {
    bounds.set(w.worker, {
      minCopies: w.minCopies,
      maxCopies: w.maxCopies,
      kind: "worker",
    });
  }
  return bounds;
}

/**
 * Verifies the raw recipe JSON against its expected SHA-256 hex digest and parses it strictly.
 * Fails closed on tampered bytes, invalid JSON, or schema violation.
 */
export function verifySwarmScalerRecipe(
  rawRecipe: string,
  expectedSha256: string,
):
  | { readonly ok: true; readonly recipe: SwarmScalerRecipe; readonly recipeHash: string }
  | {
      readonly ok: false;
      readonly action: "recipe-changed";
      readonly reason: string;
      readonly recipeHash: string;
    } {
  const actualHash = sha256Hex(rawRecipe);
  if (actualHash !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      action: "recipe-changed",
      recipeHash: actualHash,
      reason: `Recipe SHA-256 mismatch: installed ${actualHash.slice(0, 12)} does not match approved ${expectedSha256.slice(0, 12)}.`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(rawRecipe);
  } catch {
    return {
      ok: false,
      action: "recipe-changed",
      recipeHash: actualHash,
      reason: "Recipe file is not valid JSON.",
    };
  }
  const parsed = SwarmScalerRecipeSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      action: "recipe-changed",
      recipeHash: actualHash,
      reason: `Recipe failed schema validation: ${parsed.error.issues.map((i) => `${i.path.join(".") || "recipe"}: ${i.message}`).join("; ")}.`,
    };
  }
  if (parsed.data.stackName !== `opscrew-${parsed.data.app}`) {
    return {
      ok: false,
      action: "recipe-changed",
      recipeHash: actualHash,
      reason: `Recipe stackName "${parsed.data.stackName}" does not match "opscrew-${parsed.data.app}".`,
    };
  }
  return { ok: true, recipe: parsed.data, recipeHash: actualHash };
}

/**
 * Builds the hardened short-lived container spec for running a worker queue backlog command
 * (`--read-only --cap-drop ALL --network <stack>_internal`, timeout `5..30s`, 64-byte stdout cap).
 */
export function buildSwarmBacklogContainerSpec(options: {
  readonly stackName: string;
  readonly image: string;
  readonly command: string;
  readonly timeoutSeconds: number;
}): SwarmBacklogContainerSpec {
  return {
    Image: options.image,
    Cmd: ["/bin/sh", "-c", options.command],
    AttachStdout: true,
    AttachStderr: false,
    HostConfig: {
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      NetworkMode: `${options.stackName}_internal`,
      AutoRemove: true,
    },
    timeoutSeconds: options.timeoutSeconds,
    maxStdoutBytes: SWARM_BACKLOG_MAX_STDOUT_BYTES,
  };
}

/**
 * Parses a worker backlog command's stdout into a finite non-negative number.
 * Refuses truncated (>64 bytes), timed-out, non-zero exit, or non-numeric output without ever
 * exposing raw stdout/stderr in error messages.
 */
export function parseSwarmBacklogResult(
  result: SwarmBacklogExecResult,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: string } {
  if (result.timedOut) {
    return { ok: false, reason: "Worker backlog command timed out." };
  }
  if (result.exitCode !== 0) {
    return { ok: false, reason: `Worker backlog command exited with status ${result.exitCode}.` };
  }
  if (
    result.truncated ||
    Buffer.byteLength(result.stdout, "utf8") > SWARM_BACKLOG_MAX_STDOUT_BYTES
  ) {
    return {
      ok: false,
      reason: `Worker backlog command output exceeded ${SWARM_BACKLOG_MAX_STDOUT_BYTES} bytes.`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return {
      ok: false,
      reason: "Worker backlog command did not print a plain non-negative number.",
    };
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    return { ok: false, reason: "Worker backlog command printed a non-finite number." };
  }
  return { ok: true, value };
}

/**
 * Executes a worker backlog probe against the worker's currently running image digest inside
 * `--read-only --cap-drop ALL --network <stack>_internal` with timeout and 64-byte cap.
 * Never logs or returns raw stdout/stderr.
 */
export async function runSwarmBacklogProbe(options: {
  readonly docker: SwarmDockerApi;
  readonly stackName: string;
  readonly image: string;
  readonly command: string;
  readonly timeoutSeconds: number;
}): Promise<
  { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: string }
> {
  if (options.docker.runBacklogContainer === undefined) {
    return { ok: false, reason: "Docker backlog runner is unavailable." };
  }
  const spec = buildSwarmBacklogContainerSpec({
    stackName: options.stackName,
    image: options.image,
    command: options.command,
    timeoutSeconds: options.timeoutSeconds,
  });
  const execResult = await options.docker.runBacklogContainer(spec);
  return parseSwarmBacklogResult(execResult);
}

/** Result of the target-enforced scale-gate replica mutation. */
export type SwarmScaleGateMutationResult =
  | {
      readonly ok: true;
      readonly service: string;
      readonly fromCopies: number;
      readonly targetCopies: number;
      readonly retriedConflict: boolean;
    }
  | {
      readonly ok: false;
      readonly action:
        | "refused-service"
        | "refused-namespace"
        | "refused-mode"
        | "refused-bounds"
        | "refused-docker";
      readonly reason: string;
    };

/**
 * Target-enforced scale-gate mutation (`GET /services/<stack>_<svc>` -> assert namespace,
 * allowlist, `Replicated !== null`, `min <= target <= max` -> `POST /services/{id}/update?version=<Index>`
 * changing ONLY `Spec.Mode.Replicated.Replicas`, with a single HTTP 409 retry after re-inspecting).
 *
 * Every refusal is recorded to `actions.log` when `log` is provided.
 */
export async function applySwarmReplicaChange(options: {
  readonly docker: SwarmDockerApi;
  readonly recipe: SwarmScalerRecipe;
  readonly recipeHash: string;
  readonly service: string;
  readonly targetCopies: number;
  readonly holder: string;
  readonly nowIso: string;
  readonly log?: Pick<SwarmGateStore, "appendActionLog">;
}): Promise<SwarmScaleGateMutationResult> {
  const { docker, recipe, recipeHash, service, targetCopies, holder, nowIso, log } = options;
  const recordRefusal = async (
    action: Extract<SwarmScaleGateMutationResult, { ok: false }>["action"],
    reason: string,
  ): Promise<SwarmScaleGateMutationResult> => {
    if (log !== undefined) {
      await log.appendActionLog({
        at: nowIso,
        controller: "swarm-autoscale",
        recipeHash,
        service,
        action,
        reason,
        holder,
        targetCopies,
      });
    }
    return { ok: false, action, reason };
  };

  // 1. Service allowlist check
  const boundsMap = swarmRecipeServiceBounds(recipe.policy);
  const bounds = boundsMap.get(service);
  if (bounds === undefined) {
    return recordRefusal(
      "refused-service",
      `Service "${service}" is not in the approved Swarm autoscaler allowlist for stack "${recipe.stackName}".`,
    );
  }

  // 2. Integer & [minCopies, maxCopies] bounds check
  if (
    !Number.isInteger(targetCopies) ||
    targetCopies < bounds.minCopies ||
    targetCopies > bounds.maxCopies
  ) {
    return recordRefusal(
      "refused-bounds",
      `Target replicas (${targetCopies}) for service "${service}" is outside approved bounds [${bounds.minCopies}, ${bounds.maxCopies}].`,
    );
  }

  const fullName = `${recipe.stackName}_${service}`;
  const expectedNamespace = `opscrew-${recipe.app}`;

  const attemptUpdate = async (allowRetry: boolean): Promise<SwarmScaleGateMutationResult> => {
    const inspected = await docker.inspectService(fullName);
    if (inspected === undefined) {
      return recordRefusal(
        "refused-service",
        `Swarm service "${fullName}" was not found on the manager.`,
      );
    }

    // 3. Stack namespace assertion
    const actualNamespace = inspected.Spec.Labels?.[SWARM_STACK_NAMESPACE_LABEL];
    if (actualNamespace !== expectedNamespace) {
      return recordRefusal(
        "refused-namespace",
        `Swarm service "${fullName}" has stack namespace "${actualNamespace ?? "none"}", not "${expectedNamespace}".`,
      );
    }

    // 4. Replicated-only assertion (refuses global or one-shot services)
    const replicated = inspected.Spec.Mode?.Replicated;
    if (replicated === null || replicated === undefined || inspected.Spec.Mode?.Global != null) {
      return recordRefusal(
        "refused-mode",
        `Swarm service "${fullName}" is not a replicated service (global services cannot be scaled).`,
      );
    }

    const fromCopies = replicated.Replicas ?? 0;

    // 5. Deep-clone Spec and mutate ONLY Spec.Mode.Replicated.Replicas
    const updatedSpec = structuredClone(inspected.Spec) as Record<string, unknown>;
    const updatedMode = (updatedSpec.Mode ?? {}) as Record<string, unknown>;
    const updatedReplicated = (updatedMode.Replicated ?? {}) as Record<string, unknown>;
    updatedReplicated.Replicas = targetCopies;
    updatedMode.Replicated = updatedReplicated;
    updatedSpec.Mode = updatedMode;

    const res = await docker.updateService(
      inspected.ID,
      inspected.Version.Index,
      updatedSpec as SwarmServiceInspect["Spec"],
    );
    if (res.ok) {
      return {
        ok: true,
        service,
        fromCopies,
        targetCopies,
        retriedConflict: !allowRetry,
      };
    }
    if (res.status === 409 && allowRetry) {
      return attemptUpdate(false);
    }
    return recordRefusal(
      "refused-docker",
      `Docker Swarm service update for "${fullName}" failed (HTTP ${res.status}): ${res.message}`,
    );
  };

  return attemptUpdate(true);
}

/** Outcome of one complete scale-gate tick. */
export type SwarmScaleGateTickResult =
  | { readonly status: "busy" }
  | { readonly status: "refused"; readonly action: string; readonly reason: string }
  | { readonly status: "noop"; readonly decision: SwarmServiceDecision }
  | {
      readonly status: "scaled";
      readonly decision: Extract<SwarmServiceDecision, { action: "scale-out" | "scale-in" }>;
      readonly retriedConflict: boolean;
    };

/**
 * Runs one complete target-enforced Swarm autoscaler tick:
 * lock -> verify recipe SHA-256 -> write lease -> inspect services -> evaluate decision ->
 * write `lastScaleAtMs` BEFORE mutating -> apply strict replicas-only update -> append `actions.log`.
 */
export async function runSwarmScaleGateTick(options: {
  readonly rawRecipe: string;
  readonly expectedRecipeSha256: string;
  readonly docker: SwarmDockerApi;
  readonly lock: SwarmGateLock;
  readonly store: SwarmGateStore;
  readonly holder: string;
  readonly nowMs: number;
  readonly webMetrics?: AutoscaleMetrics;
  readonly workerReadings?: WorkerReadings;
  readonly readWorkerBacklog?: (
    worker: string,
    image: string,
    command: string,
    timeoutSeconds: number,
  ) => Promise<MetricReading | undefined>;
}): Promise<SwarmScaleGateTickResult> {
  const release = await options.lock.tryAcquire();
  if (release === undefined) {
    return { status: "busy" };
  }

  const nowIso = new Date(options.nowMs).toISOString();
  try {
    // 1. Verify recipe SHA-256 first
    const verified = verifySwarmScalerRecipe(options.rawRecipe, options.expectedRecipeSha256);
    if (!verified.ok) {
      await options.store.appendActionLog({
        at: nowIso,
        controller: "swarm-autoscale",
        recipeHash: verified.recipeHash,
        service: "recipe",
        action: verified.action,
        reason: verified.reason,
        holder: options.holder,
      });
      return { status: "refused", action: verified.action, reason: verified.reason };
    }

    const { recipe, recipeHash } = verified;
    const state = await options.store.readState();
    const lease: AutoscaleLease = {
      holder: options.holder,
      expiresAtMs: options.nowMs + SWARM_GATE_LEASE_MS,
    };

    // 2. Write lease to persistent state under lock before evaluating
    const nextState: SwarmGatePersistedState = {
      ...state,
      lease,
      ...(state.web === undefined ? {} : { web: { ...state.web } }),
      ...(state.workers === undefined ? {} : { workers: { ...state.workers } }),
    };
    await options.store.writeState(nextState);

    // 3. Inspect allowlisted services
    const webState: SwarmServiceState | undefined = await (async () => {
      if (recipe.policy.web === undefined) return undefined;
      const inspected = await options.docker.inspectService(`${recipe.stackName}_app`);
      if (
        inspected === undefined ||
        inspected.Spec.Labels?.[SWARM_STACK_NAMESPACE_LABEL] !== `opscrew-${recipe.app}` ||
        inspected.Spec.Mode?.Replicated == null
      ) {
        return undefined;
      }
      return {
        currentCopies: inspected.Spec.Mode.Replicated.Replicas ?? 0,
        updating: inspected.UpdateStatus?.State === "updating",
        ...(state.web?.lastScaleAtMs === undefined
          ? {}
          : { lastScaleAtMs: state.web.lastScaleAtMs }),
        ...(state.web?.lastChange === undefined ? {} : { lastChange: state.web.lastChange }),
      };
    })();

    const workerStates: Record<string, SwarmServiceState> = {};
    const workerReadings: WorkerReadings = { ...(options.workerReadings ?? {}) };
    for (const w of recipe.policy.workers ?? []) {
      const inspected = await options.docker.inspectService(`${recipe.stackName}_${w.worker}`);
      if (
        inspected === undefined ||
        inspected.Spec.Labels?.[SWARM_STACK_NAMESPACE_LABEL] !== `opscrew-${recipe.app}` ||
        inspected.Spec.Mode?.Replicated == null
      ) {
        continue;
      }
      const prev = state.workers?.[w.worker];
      workerStates[w.worker] = {
        currentCopies: inspected.Spec.Mode.Replicated.Replicas ?? 0,
        updating: inspected.UpdateStatus?.State === "updating",
        ...(prev?.lastScaleAtMs === undefined ? {} : { lastScaleAtMs: prev.lastScaleAtMs }),
        ...(prev?.lastChange === undefined ? {} : { lastChange: prev.lastChange }),
      };
      if (
        workerReadings[w.worker] === undefined &&
        options.readWorkerBacklog !== undefined &&
        inspected.Spec.TaskTemplate?.ContainerSpec?.Image !== undefined
      ) {
        const reading = await options.readWorkerBacklog(
          w.worker,
          inspected.Spec.TaskTemplate.ContainerSpec.Image,
          w.backlog.command,
          w.backlog.timeoutSeconds,
        );
        if (reading !== undefined) {
          workerReadings[w.worker] = reading;
        }
      }
    }

    // 4. Evaluate pure decision
    const evaluated = evaluateSwarmAutoscaleDecision(
      recipe.policy,
      {
        lease,
        ...(webState === undefined ? {} : { web: webState }),
        ...(recipe.policy.workers === undefined ? {} : { workers: workerStates }),
      },
      {
        ...(options.webMetrics === undefined ? {} : { web: options.webMetrics }),
        ...(recipe.policy.workers === undefined ? {} : { workers: workerReadings }),
      },
      recipe.pricing as SwarmAutoscalePricing,
      options.nowMs,
      lease,
    );

    const { decision } = evaluated;
    if (decision.action === "noop" || decision.action === "cooldown") {
      return { status: "noop", decision };
    }
    if (decision.action === "refused-state" || decision.action === "refused-budget") {
      await options.store.appendActionLog({
        at: nowIso,
        controller: "swarm-autoscale",
        recipeHash,
        service: decision.service,
        action: decision.action,
        reason: decision.reason,
        holder: options.holder,
      });
      return { status: "refused", action: decision.action, reason: decision.reason };
    }

    // 5. ADR 0042 D6: write lastScaleAtMs BEFORE mutating Docker Swarm
    const preMutateState: SwarmGatePersistedState = {
      ...nextState,
      ...(decision.kind === "web"
        ? { web: { lastScaleAtMs: options.nowMs, lastChange: decision.action } }
        : {
            workers: {
              ...(nextState.workers ?? {}),
              [decision.service]: { lastScaleAtMs: options.nowMs, lastChange: decision.action },
            },
          }),
    };
    await options.store.writeState(preMutateState);

    // 6. Apply strict replicas-only update
    const mutation = await applySwarmReplicaChange({
      docker: options.docker,
      recipe,
      recipeHash,
      service: decision.service,
      targetCopies: decision.targetCopies,
      holder: options.holder,
      nowIso,
      log: options.store,
    });
    if (!mutation.ok) {
      return { status: "refused", action: mutation.action, reason: mutation.reason };
    }

    await options.store.appendActionLog({
      at: nowIso,
      controller: "swarm-autoscale",
      recipeHash,
      service: decision.service,
      action: decision.action,
      reason: decision.reason,
      holder: options.holder,
      fromCopies: mutation.fromCopies,
      targetCopies: mutation.targetCopies,
    });

    return { status: "scaled", decision, retriedConflict: mutation.retriedConflict };
  } finally {
    await release();
  }
}
