/**
 * Zero-dependency target-enforced Docker Swarm scale-gate runtime (Feature 113, B1-R2).
 *
 * Uses ONLY Node built-ins (`node:crypto`) and TypeScript types so the bundled ESM script
 * (`SWARM_GATE_SCRIPT`) stays well under Docker Swarm's 500 KB `config` size limit (~15 KB
 * minified instead of 818 KB with zod/@opscrew/plan-schema).
 */
import { createHash } from "node:crypto";
import type {
  SwarmActionLogEntry,
  SwarmBacklogContainerSpec,
  SwarmBacklogExecResult,
  SwarmDockerApi,
  SwarmGateLock,
  SwarmGatePersistedState,
  SwarmGateStore,
  SwarmScalerRecipe,
  SwarmServiceInspect,
} from "./swarm-gate";

type ReplicaOutcome =
  | {
      readonly ok: true;
      readonly service: string;
      readonly fromCopies: number;
      readonly targetCopies: number;
      readonly retriedConflict: boolean;
    }
  | { readonly ok: false; readonly action: string; readonly reason: string };

type TickOutcome =
  | { readonly status: "busy" }
  | { readonly status: "noop" }
  | { readonly status: "refused"; readonly action: string; readonly reason: string }
  | {
      readonly status: "scaled";
      readonly service: string;
      readonly targetCopies: number;
      readonly retriedConflict: boolean;
    };

export const SWARM_BACKLOG_MAX_STDOUT_BYTES = 64;
export const SWARM_GATE_LEASE_MS = 60_000;
export const SWARM_STACK_NAMESPACE_LABEL = "com.docker.stack.namespace";

const STACK_NAME_RE = /^opscrew-[a-z0-9][a-z0-9-]*$/;
const NON_NEGATIVE_NUM_RE = /^\d+(?:\.\d+)?$/;

export function sha256HexNode(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyStr(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isIntInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

/** Lightweight runtime validator for on-target recipe JSON (no zod). */
function validateRecipeLite(
  json: unknown,
): { ok: true; recipe: SwarmScalerRecipe } | { ok: false; reason: string } {
  if (!isObj(json)) return { ok: false, reason: "recipe must be an object" };
  const { app, environment, stackName, policy, pricing } = json;
  if (!isNonEmptyStr(app)) return { ok: false, reason: "recipe.app must be non-empty" };
  if (!isNonEmptyStr(environment))
    return { ok: false, reason: "recipe.environment must be non-empty" };
  if (!isNonEmptyStr(stackName) || !STACK_NAME_RE.test(stackName)) {
    return { ok: false, reason: "recipe.stackName is invalid" };
  }
  if (stackName !== `opscrew-${app}`) {
    return {
      ok: false,
      reason: `Recipe stackName "${stackName}" does not match "opscrew-${app}".`,
    };
  }
  if (
    !isObj(pricing) ||
    pricing.billing !== "kept" ||
    !isFiniteNum(pricing.monthlyTotal) ||
    pricing.monthlyTotal < 0
  ) {
    return {
      ok: false,
      reason: "recipe.pricing must have billing: kept and non-negative monthlyTotal",
    };
  }
  if (pricing.currency !== "EUR" && pricing.currency !== "USD") {
    return { ok: false, reason: "recipe.pricing.currency must be EUR or USD" };
  }
  if (!isObj(policy) || policy.billing !== "kept") {
    return { ok: false, reason: "recipe.policy must have billing: kept" };
  }
  const cap = policy.monthlyBudgetCap;
  if (
    !isObj(cap) ||
    !isFiniteNum(cap.amount) ||
    cap.amount < 0 ||
    (cap.currency !== "EUR" && cap.currency !== "USD")
  ) {
    return { ok: false, reason: "recipe.policy.monthlyBudgetCap is invalid" };
  }
  if (policy.web === undefined && (!Array.isArray(policy.workers) || policy.workers.length === 0)) {
    return { ok: false, reason: "recipe.policy must configure web and/or workers" };
  }
  if (policy.web !== undefined) {
    const w = policy.web;
    if (
      !isObj(w) ||
      !isIntInRange(w.minCopies, 1, 50) ||
      !isIntInRange(w.maxCopies, w.minCopies + 1, 50) ||
      !Array.isArray(w.triggers) ||
      w.triggers.length === 0
    ) {
      return { ok: false, reason: "recipe.policy.web bounds or triggers are invalid" };
    }
    for (const t of w.triggers) {
      if (
        !isObj(t) ||
        (t.metric !== "cpu_percent" && t.metric !== "memory_percent") ||
        !isFiniteNum(t.scaleOutAbove) ||
        !isFiniteNum(t.scaleInBelow) ||
        t.scaleOutAbove <= t.scaleInBelow
      ) {
        return { ok: false, reason: "recipe.policy.web.triggers entry is invalid" };
      }
    }
  }
  if (policy.workers !== undefined) {
    if (!Array.isArray(policy.workers))
      return { ok: false, reason: "recipe.policy.workers must be an array" };
    for (const wk of policy.workers) {
      if (
        !isObj(wk) ||
        !isNonEmptyStr(wk.worker) ||
        !isIntInRange(wk.minCopies, 0, 50) ||
        !isIntInRange(wk.maxCopies, wk.minCopies + 1, 50) ||
        !isObj(wk.backlog) ||
        !isNonEmptyStr(wk.backlog.command) ||
        !isFiniteNum(wk.backlog.scaleOutAbove) ||
        !isFiniteNum(wk.backlog.scaleInBelow) ||
        wk.backlog.scaleOutAbove <= wk.backlog.scaleInBelow
      ) {
        return { ok: false, reason: "recipe.policy.workers entry is invalid" };
      }
    }
  }
  return { ok: true, recipe: json as unknown as SwarmScalerRecipe };
}

export function verifySwarmScalerRecipeLite(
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
  const actualHash = sha256HexNode(rawRecipe);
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
  const checked = validateRecipeLite(json);
  if (!checked.ok) {
    return { ok: false, action: "recipe-changed", recipeHash: actualHash, reason: checked.reason };
  }
  return { ok: true, recipe: checked.recipe, recipeHash: actualHash };
}

export function buildSwarmBacklogContainerSpecLite(options: {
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

export function parseSwarmBacklogResultLite(
  result: SwarmBacklogExecResult,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: string } {
  if (result.timedOut) return { ok: false, reason: "Worker backlog command timed out." };
  if (result.exitCode !== 0) {
    return { ok: false, reason: `Worker backlog command exited with status ${result.exitCode}.` };
  }
  if (
    result.truncated ||
    Buffer.byteLength(result.stdout, "utf8") > SWARM_BACKLOG_MAX_STDOUT_BYTES
  ) {
    return {
      ok: false,
      reason: `Worker backlog command output exceeded the ${SWARM_BACKLOG_MAX_STDOUT_BYTES}-byte cap.`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!NON_NEGATIVE_NUM_RE.test(trimmed)) {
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

export async function runSwarmBacklogProbeLite(options: {
  readonly docker: SwarmDockerApi;
  readonly stackName: string;
  readonly image: string;
  readonly command: string;
  readonly timeoutSeconds: number;
}): Promise<
  { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: string }
> {
  if (options.docker.runBacklogContainer === undefined) {
    return { ok: false, reason: "Docker Engine backlog runner is unavailable." };
  }
  const spec = buildSwarmBacklogContainerSpecLite(options);
  const res = await options.docker.runBacklogContainer(spec);
  return parseSwarmBacklogResultLite(res);
}

/**
 * Decodes Docker's multiplexed container log stream directly from raw `Buffer` bytes (L1-R2).
 * Handles multi-frame streams and payloads > 127 bytes without UTF-8 corrupting length headers.
 */
export function decodeDockerLogFrames(raw: Buffer): string {
  if (raw.length === 0) return "";
  // Multiplexed header: [streamType (1|2), 0, 0, 0, sizeBE32]
  if (
    raw.length >= 8 &&
    (raw[0] === 1 || raw[0] === 2) &&
    raw[1] === 0 &&
    raw[2] === 0 &&
    raw[3] === 0
  ) {
    const out: Buffer[] = [];
    let offset = 0;
    while (offset + 8 <= raw.length) {
      const stream = raw[offset];
      if (
        (stream !== 1 && stream !== 2) ||
        raw[offset + 1] !== 0 ||
        raw[offset + 2] !== 0 ||
        raw[offset + 3] !== 0
      ) {
        break;
      }
      const len = raw.readUInt32BE(offset + 4);
      offset += 8;
      const end = Math.min(offset + len, raw.length);
      if (stream === 1) out.push(raw.subarray(offset, end));
      offset = end;
    }
    return Buffer.concat(out).toString("utf8");
  }
  return raw.toString("utf8");
}

function recipeBounds(
  recipe: SwarmScalerRecipe,
): Map<string, { minCopies: number; maxCopies: number; kind: "web" | "worker" }> {
  const m = new Map<string, { minCopies: number; maxCopies: number; kind: "web" | "worker" }>();
  if (recipe.policy.web !== undefined) {
    m.set("app", {
      minCopies: recipe.policy.web.minCopies,
      maxCopies: recipe.policy.web.maxCopies,
      kind: "web",
    });
  }
  for (const w of recipe.policy.workers ?? []) {
    m.set(w.worker, { minCopies: w.minCopies, maxCopies: w.maxCopies, kind: "worker" });
  }
  return m;
}

interface LiteDecision {
  service: string;
  kind: "web" | "worker";
  action: "scale-out" | "scale-in" | "refused-budget";
  currentCopies: number;
  targetCopies: number;
  reason: string;
}

function budgetRefusalReason(recipe: SwarmScalerRecipe): string | undefined {
  if (recipe.pricing.currency !== recipe.policy.monthlyBudgetCap.currency) {
    return `Kept-cluster pricing currency (${recipe.pricing.currency}) does not match monthlyBudgetCap (${recipe.policy.monthlyBudgetCap.currency}).`;
  }
  if (recipe.pricing.monthlyTotal > recipe.policy.monthlyBudgetCap.amount) {
    return `Kept-cluster monthly cost (${recipe.pricing.monthlyTotal} ${recipe.pricing.currency}) exceeds monthlyBudgetCap (${recipe.policy.monthlyBudgetCap.amount} ${recipe.policy.monthlyBudgetCap.currency}).`;
  }
  return undefined;
}

type LiteReading = { readonly value: number; readonly sustainedSeconds: number };

interface LiteServiceState {
  currentCopies: number;
  updating: boolean;
  lastScaleAtMs?: number;
  lastChange?: "scale-out" | "scale-in";
}

function coolingDown(state: LiteServiceState, cooldownSeconds: number, nowMs: number): boolean {
  return state.lastScaleAtMs !== undefined && nowMs - state.lastScaleAtMs < cooldownSeconds * 1000;
}

/**
 * The step that brings a service back inside the recipe's range, when someone (or an older recipe)
 * left it outside: straight to the bound, because the gate refuses any target past one. A service
 * with no copy is left alone: that is how its owner stops the app (`docker service scale …=0`).
 */
function backInRange(
  service: string,
  kind: "web" | "worker",
  bounds: { minCopies: number; maxCopies: number; allowScaleInRemoval?: boolean | undefined },
  currentCopies: number,
): LiteDecision | undefined {
  if (currentCopies > bounds.maxCopies) {
    if (bounds.allowScaleInRemoval !== true) return undefined;
    return {
      service,
      kind,
      action: "scale-in",
      currentCopies,
      targetCopies: bounds.maxCopies,
      reason: `${service} runs ${currentCopies} copies, above maxCopies; scaling to ${bounds.maxCopies}.`,
    };
  }
  if (currentCopies > 0 && currentCopies < bounds.minCopies) {
    return {
      service,
      kind,
      action: "scale-out",
      currentCopies,
      targetCopies: bounds.minCopies,
      reason: `${service} runs ${currentCopies} copies, below minCopies; scaling to ${bounds.minCopies}.`,
    };
  }
  return undefined;
}

function webDecisionLite(
  w: NonNullable<SwarmScalerRecipe["policy"]["web"]>,
  s: LiteServiceState,
  metrics: Record<string, LiteReading> | undefined,
  nowMs: number,
): LiteDecision | undefined {
  if (s.updating || coolingDown(s, w.cooldownSeconds ?? 300, nowMs)) return undefined;
  const { currentCopies } = s;
  const outside = backInRange("app", "web", w, currentCopies);
  if (outside !== undefined) return outside;
  let wantOut = false;
  let allIn = w.triggers.length > 0;
  for (const t of w.triggers) {
    const r = metrics?.[t.metric];
    const sustainedReq = t.sustainedSeconds ?? 60;
    if (r !== undefined && r.value > t.scaleOutAbove && r.sustainedSeconds >= sustainedReq) {
      wantOut = true;
    }
    if (r === undefined || r.value >= t.scaleInBelow || r.sustainedSeconds < sustainedReq) {
      allIn = false;
    }
  }
  // No copy running: its owner stopped the app, so no reading starts it again.
  if (wantOut && currentCopies > 0 && currentCopies < w.maxCopies) {
    const targetCopies = currentCopies + 1;
    return {
      service: "app",
      kind: "web",
      action: "scale-out",
      currentCopies,
      targetCopies,
      reason: `Sustained web trigger exceeded scaleOutAbove; scaling app ${currentCopies} -> ${targetCopies}.`,
    };
  }
  if (allIn && w.allowScaleInRemoval && currentCopies > w.minCopies) {
    const targetCopies = currentCopies - 1;
    return {
      service: "app",
      kind: "web",
      action: "scale-in",
      currentCopies,
      targetCopies,
      reason: `Sustained web metrics below scaleInBelow; scaling app ${currentCopies} -> ${targetCopies}.`,
    };
  }
  return undefined;
}

function workerDecisionLite(
  wk: NonNullable<SwarmScalerRecipe["policy"]["workers"]>[number],
  s: LiteServiceState,
  reading: LiteReading | undefined,
  nowMs: number,
): LiteDecision | undefined {
  if (s.updating) return undefined;
  const service = wk.worker;
  const { currentCopies } = s;
  // B2-R3 (2): wake-from-zero scales from 0 as soon as any job is queued (> 0), without waiting
  // for scaleOutAbove, the sustained window or the cooldown.
  if (currentCopies === 0 && reading !== undefined && reading.value > 0 && wk.maxCopies > 0) {
    const targetCopies = Math.max(1, wk.minCopies);
    return {
      service,
      kind: "worker",
      action: "scale-out",
      currentCopies,
      targetCopies,
      reason: `Worker "${service}": backlog (${reading.value}) woke sleeping worker 0 -> ${targetCopies}.`,
    };
  }
  if (coolingDown(s, wk.cooldownSeconds ?? 300, nowMs)) return undefined;
  const outside = backInRange(service, "worker", wk, currentCopies);
  if (outside !== undefined) return outside;
  if (reading === undefined || reading.sustainedSeconds < (wk.backlog.sustainedSeconds ?? 60)) {
    return undefined;
  }
  if (reading.value > wk.backlog.scaleOutAbove && currentCopies < wk.maxCopies) {
    const targetCopies = currentCopies + 1;
    return {
      service,
      kind: "worker",
      action: "scale-out",
      currentCopies,
      targetCopies,
      reason: `Sustained ${service} backlog (${reading.value}) exceeded ${wk.backlog.scaleOutAbove}; scaling ${currentCopies} -> ${targetCopies}.`,
    };
  }
  if (
    reading.value < wk.backlog.scaleInBelow &&
    wk.allowScaleInRemoval &&
    currentCopies > wk.minCopies &&
    // B2-R3 (2): keep the last copy while jobs still wait (reading.value > 0).
    !(currentCopies === 1 && reading.value > 0)
  ) {
    const targetCopies = currentCopies - 1;
    return {
      service,
      kind: "worker",
      action: "scale-in",
      currentCopies,
      targetCopies,
      reason: `Sustained ${service} backlog (${reading.value}) below ${wk.backlog.scaleInBelow}; scaling ${currentCopies} -> ${targetCopies}.`,
    };
  }
  return undefined;
}

/**
 * The tick's one change. Web and workers take turns: whichever scaled last goes second. A scale-out
 * the budget refuses doesn't end the tick, so another service can still scale in; it is what the
 * tick reports only when nothing else changes.
 */
function evaluateSwarmDecisionLite(input: {
  recipe: SwarmScalerRecipe;
  nowMs: number;
  holder: string;
  state: {
    lease?: { holder: string; expiresAtMs: number };
    web?: LiteServiceState;
    workers?: Record<string, LiteServiceState>;
  };
  webMetrics?: Record<string, LiteReading>;
  workerReadings?: Record<string, LiteReading>;
}): LiteDecision | undefined {
  const { recipe, nowMs, holder, state } = input;
  const lease = state.lease;
  if (lease !== undefined && lease.holder !== holder && lease.expiresAtMs > nowMs) {
    return undefined;
  }
  const web =
    recipe.policy.web === undefined || state.web === undefined
      ? undefined
      : webDecisionLite(recipe.policy.web, state.web, input.webMetrics, nowMs);
  const workers = (recipe.policy.workers ?? []).map((wk) => {
    const s = state.workers?.[wk.worker];
    return s === undefined
      ? undefined
      : workerDecisionLite(wk, s, input.workerReadings?.[wk.worker], nowMs);
  });
  const lastWorkerScale = Math.max(
    -1,
    ...Object.values(state.workers ?? {}).map((s) => s.lastScaleAtMs ?? -1),
  );
  const workersFirst = (state.web?.lastScaleAtMs ?? -1) > lastWorkerScale;
  const wanted = (workersFirst ? [...workers, web] : [web, ...workers]).filter(
    (decision) => decision !== undefined,
  );
  const budgetProblem = budgetRefusalReason(recipe);
  const allowed = wanted.find((d) => d.action === "scale-in" || budgetProblem === undefined);
  if (allowed !== undefined) return allowed;
  const refused = wanted[0];
  return refused === undefined || budgetProblem === undefined
    ? undefined
    : { ...refused, action: "refused-budget", reason: budgetProblem };
}

async function applyReplicaChangeLite(options: {
  docker: SwarmDockerApi;
  recipe: SwarmScalerRecipe;
  recipeHash: string;
  service: string;
  targetCopies: number;
  holder: string;
  nowIso: string;
  log: Pick<SwarmGateStore, "appendActionLog">;
}): Promise<ReplicaOutcome> {
  const { docker, recipe, recipeHash, service, targetCopies, holder, nowIso, log } = options;
  const bounds = recipeBounds(recipe).get(service);
  const recordRefusal = async (
    action:
      | "refused-service"
      | "refused-namespace"
      | "refused-mode"
      | "refused-bounds"
      | "refused-docker",
    reason: string,
    fromCopies?: number,
  ): Promise<ReplicaOutcome> => {
    const entry: SwarmActionLogEntry = {
      at: nowIso,
      controller: "swarm-autoscale",
      service,
      action,
      ...(fromCopies === undefined ? {} : { fromCopies }),
      targetCopies,
      recipeHash,
      holder,
      reason,
    };
    await log.appendActionLog(entry);
    return { ok: false, action, reason };
  };

  if (bounds === undefined) {
    return recordRefusal("refused-service", `Service "${service}" is not allowlisted in recipe.`);
  }
  if (
    !Number.isInteger(targetCopies) ||
    targetCopies < bounds.minCopies ||
    targetCopies > bounds.maxCopies
  ) {
    return recordRefusal(
      "refused-bounds",
      `Target replicas ${targetCopies} for "${service}" is outside [${bounds.minCopies}, ${bounds.maxCopies}].`,
    );
  }
  const fullName = `${recipe.stackName}_${service}`;
  const attempt = async (retry: boolean): Promise<ReplicaOutcome> => {
    const inspected = await docker.inspectService(fullName);
    if (inspected === undefined) {
      return recordRefusal("refused-docker", `Service "${fullName}" not found.`);
    }
    const ns = inspected.Spec.Labels?.[SWARM_STACK_NAMESPACE_LABEL];
    if (ns !== recipe.stackName) {
      return recordRefusal("refused-namespace", `Service "${fullName}" namespace mismatch.`);
    }
    if (inspected.Spec.Mode?.Replicated == null || inspected.Spec.Mode.Global != null) {
      return recordRefusal("refused-mode", `Service "${fullName}" is not replicated.`);
    }
    const fromCopies = inspected.Spec.Mode.Replicated.Replicas ?? 0;
    const nextSpec: SwarmServiceInspect["Spec"] = {
      ...inspected.Spec,
      Mode: {
        ...inspected.Spec.Mode,
        Replicated: { ...inspected.Spec.Mode.Replicated, Replicas: targetCopies },
      },
    };
    const res = await docker.updateService(inspected.ID, inspected.Version.Index, nextSpec);
    if (res.ok) {
      const action = targetCopies > fromCopies ? "scale-out" : "scale-in";
      await log.appendActionLog({
        at: nowIso,
        controller: "swarm-autoscale",
        service,
        action,
        fromCopies,
        targetCopies,
        recipeHash,
        holder,
        reason: `Updated ${fullName} replicas from ${fromCopies} to ${targetCopies}.`,
      });
      return { ok: true, service, fromCopies, targetCopies, retriedConflict: retry };
    }
    if (res.status === 409 && !retry) return attempt(true);
    return recordRefusal("refused-docker", `Docker rejected update: ${res.message}`, fromCopies);
  };
  return attempt(false);
}

export async function runSwarmScaleGateTickLite(options: {
  rawRecipe: string;
  expectedRecipeSha256: string;
  docker: SwarmDockerApi;
  lock: SwarmGateLock;
  store: SwarmGateStore;
  holder: string;
  nowMs: number;
  leaseDurationMs?: number;
  webMetrics?: Record<string, { value: number; sustainedSeconds: number }>;
  readWorkerBacklog?: (
    worker: string,
    image: string,
    command: string,
    timeoutSeconds: number,
  ) => Promise<{ value: number; sustainedSeconds: number } | undefined>;
}): Promise<TickOutcome> {
  const nowIso = new Date(options.nowMs).toISOString();
  const leaseDurationMs = options.leaseDurationMs ?? SWARM_GATE_LEASE_MS;
  const verified = verifySwarmScalerRecipeLite(options.rawRecipe, options.expectedRecipeSha256);
  if (!verified.ok) {
    await options.store.appendActionLog({
      at: nowIso,
      controller: "swarm-autoscale",
      service: "recipe",
      action: "recipe-changed",
      recipeHash: verified.recipeHash,
      holder: options.holder,
      reason: verified.reason,
    });
    return { status: "refused", action: "recipe-changed", reason: verified.reason };
  }

  const release = await options.lock.tryAcquire();
  if (release === undefined) return { status: "busy" };

  try {
    const persisted = await options.store.readState();
    if (
      persisted.lease !== undefined &&
      persisted.lease.holder !== options.holder &&
      persisted.lease.expiresAtMs > options.nowMs
    ) {
      return { status: "busy" };
    }
    const leased: SwarmGatePersistedState = {
      ...persisted,
      lease: { holder: options.holder, expiresAtMs: options.nowMs + leaseDurationMs },
    };
    await options.store.writeState(leased);

    const { recipe, recipeHash } = verified;
    let webState: LiteServiceState | undefined;
    if (recipe.policy.web !== undefined) {
      const svc = await options.docker.inspectService(`${recipe.stackName}_app`);
      if (
        svc !== undefined &&
        svc.Spec.Labels?.[SWARM_STACK_NAMESPACE_LABEL] === recipe.stackName &&
        svc.Spec.Mode?.Replicated != null &&
        svc.Spec.Mode?.Global == null
      ) {
        webState = {
          currentCopies: svc.Spec.Mode.Replicated.Replicas ?? 0,
          updating: svc.UpdateStatus?.State === "updating",
          ...(leased.web?.lastScaleAtMs === undefined
            ? {}
            : { lastScaleAtMs: leased.web.lastScaleAtMs }),
          ...(leased.web?.lastChange === undefined ? {} : { lastChange: leased.web.lastChange }),
        };
      }
    }

    const workerStates: Record<string, LiteServiceState> = {};
    const workerReadings: Record<string, { value: number; sustainedSeconds: number }> = {};
    for (const wk of recipe.policy.workers ?? []) {
      const svc = await options.docker.inspectService(`${recipe.stackName}_${wk.worker}`);
      // B2-R3 (1): enforce stack-namespace and non-Global guard BEFORE launching backlog probe.
      if (
        svc === undefined ||
        svc.Spec.Labels?.[SWARM_STACK_NAMESPACE_LABEL] !== recipe.stackName ||
        svc.Spec.Mode?.Replicated == null ||
        svc.Spec.Mode?.Global != null
      ) {
        continue;
      }
      const prior = leased.workers?.[wk.worker];
      workerStates[wk.worker] = {
        currentCopies: svc.Spec.Mode.Replicated.Replicas ?? 0,
        updating: svc.UpdateStatus?.State === "updating",
        ...(prior?.lastScaleAtMs === undefined ? {} : { lastScaleAtMs: prior.lastScaleAtMs }),
        ...(prior?.lastChange === undefined ? {} : { lastChange: prior.lastChange }),
      };
      const image = svc.Spec.TaskTemplate?.ContainerSpec?.Image;
      if (image && options.readWorkerBacklog !== undefined) {
        const r = await options.readWorkerBacklog(
          wk.worker,
          image,
          wk.backlog.command,
          wk.backlog.timeoutSeconds ?? 15,
        );
        if (r !== undefined) workerReadings[wk.worker] = r;
      }
    }

    const decision = evaluateSwarmDecisionLite({
      recipe,
      nowMs: options.nowMs,
      holder: options.holder,
      state: {
        ...(leased.lease === undefined ? {} : { lease: leased.lease }),
        ...(webState === undefined ? {} : { web: webState }),
        ...(Object.keys(workerStates).length === 0 ? {} : { workers: workerStates }),
      },
      ...(options.webMetrics === undefined ? {} : { webMetrics: options.webMetrics }),
      workerReadings,
    });

    if (decision === undefined) {
      return { status: "noop" };
    }
    if (decision.action === "refused-budget") {
      await options.store.appendActionLog({
        at: nowIso,
        controller: "swarm-autoscale",
        service: decision.service,
        action: "refused-budget",
        recipeHash,
        holder: options.holder,
        reason: decision.reason,
      });
      return { status: "refused", action: "refused-budget", reason: decision.reason };
    }

    // Write lastScaleAtMs BEFORE mutating Docker (ADR 0042)
    const updatedState: SwarmGatePersistedState =
      decision.kind === "web"
        ? { ...leased, web: { lastScaleAtMs: options.nowMs, lastChange: decision.action } }
        : {
            ...leased,
            workers: {
              ...(leased.workers ?? {}),
              [decision.service]: { lastScaleAtMs: options.nowMs, lastChange: decision.action },
            },
          };
    await options.store.writeState(updatedState);

    const outcome = await applyReplicaChangeLite({
      docker: options.docker,
      recipe,
      recipeHash,
      service: decision.service,
      targetCopies: decision.targetCopies,
      holder: options.holder,
      nowIso,
      log: options.store,
    });
    if (!outcome.ok) {
      return { status: "refused", action: outcome.action, reason: outcome.reason };
    }
    return {
      status: "scaled",
      service: decision.service,
      targetCopies: decision.targetCopies,
      retriedConflict: outcome.retriedConflict,
    };
  } finally {
    await release();
  }
}
