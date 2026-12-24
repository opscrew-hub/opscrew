/**
 * Worker scaling evaluator (feature 100, plan decisions 2, 3, 6 and 8).
 *
 * Pure: takes the approved policy, the recorded state, one backlog reading per worker and the
 * dated costs, and says which single change this run may make. A copy is one worker's Compose
 * service on one named server; `app` holds the first and the policy's `copies` the others, in
 * order. Every reading that is missing leaves its worker exactly as it is.
 */
import {
  APP_SERVER,
  type ScaledWorker,
  ServerNameSchema,
  type WorkerAutoscalePolicy,
  type WorkerAutoscalePolicyInput,
  WorkerAutoscalePolicySchema,
} from "@opscrew/plan-schema";
import { z } from "zod";
import {
  type AutoscaleDecision,
  type AutoscaleLease,
  AutoscaleLeaseSchema,
  checkCooldownAndLease,
  type MetricReading,
  MetricReadingSchema,
} from "./autoscale";

/** A server that may hold a worker's copy: `app` (which {@link ServerNameSchema} refuses) or another. */
const CopyServerSchema = z.union([z.literal(APP_SERVER), ServerNameSchema]);

const EpochMsSchema = z.number().finite().nonnegative();

/** What the controller's state file records of one worker. */
export const WorkerStateSchema = z.strictObject({
  worker: z.string().min(1),
  /** Servers whose copy may run now, `app` included. A draining copy is no longer one of them. */
  activeCopies: z
    .array(CopyServerSchema)
    .refine((copies) => new Set(copies).size === copies.length, {
      message: "activeCopies must not contain duplicate server names",
    }),
  /** The copy that got its stop signal and hasn't been seen stopped yet. */
  draining: CopyServerSchema.optional(),
  /**
   * With servers on demand: where a copy can start now, or its server can be made now, in the order
   * to take them, `app` included. Absent: every server of the policy, in its order.
   */
  available: z.array(CopyServerSchema).optional(),
  /** When this worker's last change was started. */
  scaledAtMs: EpochMsSchema.optional(),
  /** What that change was; a start counts as one even when it failed. */
  lastChange: z.enum(["start", "stop"]).optional(),
});
export type WorkerState = z.infer<typeof WorkerStateSchema>;

/** The workers' part of the controller's state: the run's lease and one entry per worker. */
export const WorkersStateSchema = z.strictObject({
  lease: AutoscaleLeaseSchema.optional(),
  workers: z.array(WorkerStateSchema),
});
export type WorkersState = z.infer<typeof WorkersStateSchema>;

/**
 * One reading per worker: its value, and how long it has been on this side of its thresholds. A
 * worker whose command failed, ran too long or printed anything else has no entry.
 */
export const WorkerReadingsSchema = z.record(z.string(), MetricReadingSchema);
export type WorkerReadings = Record<string, MetricReading>;

/** Dated costs of the kept servers, which cost the same whether a copy runs or not. */
export const WorkerCostsSchema = z.strictObject({
  /** The whole environment's monthly total. */
  monthlyTotal: z.number().finite().nonnegative(),
  /** Each worker's own copy servers' monthly total. */
  workers: z.record(z.string(), z.number().finite().nonnegative()),
  currency: z.enum(["EUR", "USD"]),
});
export type WorkerCosts = z.infer<typeof WorkerCostsSchema>;

export type WorkerDecision = { worker: string; reason: string } & (
  | { action: "noop" }
  | { action: "cooldown"; retryAfterMs: number }
  | { action: "refused-state" }
  | { action: "refused-budget"; projectedMonthlyCost?: number }
  | {
      action: "scale-out";
      /** Copies that should run after this step, `app`'s included. */
      targetCopies: number;
      targetActiveCopies: string[];
      /** The one server whose copy to start. */
      ensureCopy: string;
      projectedMonthlyCost: number;
      leaseHolder: string;
    }
  | {
      action: "scale-in";
      targetCopies: number;
      targetActiveCopies: string[];
      /** The one server whose copy to stop. */
      removeCopy: string;
      /** The stop is sent now; a later run sees the worker stopped. Nothing waits in between. */
      steps: readonly ["stop-worker", "verify-stopped"];
      leaseHolder: string;
    }
);

/** The servers of a worker's copies in the order they start: `app`, then the policy's `copies`. */
export function workerCopyOrder(entry: Pick<ScaledWorker, "copies">): string[] {
  return [APP_SERVER, ...entry.copies];
}

function problems(error: z.ZodError, root: string): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || root}: ${issue.message}`)
    .join("; ");
}

/** Decides for one worker as if nothing else were due in this run. */
function evaluateWorker(
  policy: WorkerAutoscalePolicy,
  entry: ScaledWorker,
  states: WorkersState,
  readings: WorkerReadings,
  costs: unknown,
  nowMs: number,
  lease: AutoscaleLease | undefined,
): WorkerDecision {
  const { worker } = entry;
  const recorded = states.workers.filter((state) => state.worker === worker);
  const state = recorded[0];
  if (state === undefined || recorded.length > 1) {
    return {
      action: "refused-state",
      worker,
      reason: `Controller state has ${recorded.length} entries for worker "${worker}", not one.`,
    };
  }
  const order = workerCopyOrder(entry);
  const strangers = [...state.activeCopies, ...(state.draining ? [state.draining] : [])].filter(
    (name) => !order.includes(name),
  );
  if (strangers.length > 0) {
    return {
      action: "refused-state",
      worker,
      reason: `Worker "${worker}" has copies on server(s) outside the recipe: ${strangers.join(", ")}.`,
    };
  }
  if (state.scaledAtMs !== undefined && state.scaledAtMs > nowMs) {
    return {
      action: "refused-state",
      worker,
      reason: `Worker "${worker}"'s last change is recorded in the future, so nothing changes for it. Check the clock of server ${APP_SERVER} (date -u). If it is right, delete .controllers/autoscale.state.json in the app's folder there: the controller writes a new one.`,
    };
  }
  if (state.draining !== undefined) {
    return {
      action: "noop",
      worker,
      reason: `Worker "${worker}" is finishing its job on ${state.draining}; no other change until it has stopped.`,
    };
  }
  const reading = Object.hasOwn(readings, worker) ? readings[worker] : undefined;
  if (reading === undefined) {
    return {
      action: "noop",
      worker,
      reason: `No valid backlog reading for worker "${worker}"; its copies stay as they are.`,
    };
  }

  const active = order.filter((name) => state.activeCopies.includes(name));
  const { backlog } = entry;
  const held = reading.sustainedSeconds >= backlog.sustainedSeconds;
  const figure = `${reading.value} ${backlog.unit}`;
  const belowMin = active.length < entry.minCopies;
  // With no copy running, any waiting job starts the first one: no worker is there to take it.
  const waking = active.length === 0 && reading.value > 0;
  // A sleeping worker's job waits for one reading, not for the cooldown its stop left. After a
  // failed start it does, or a worker that can't start would be tried in every run.
  const cooled = waking && state.lastChange === "stop";
  const gated = (label: "scaling out" | "scaling in") =>
    checkCooldownAndLease(
      { cooldownSeconds: entry.cooldownSeconds },
      { lastScaleAtMs: cooled ? undefined : state.scaledAtMs, lease: states.lease },
      nowMs,
      lease,
      label,
    );

  if (belowMin || waking || (reading.value > backlog.scaleOutAbove && held)) {
    const ensureCopy = (state.available ?? order).find(
      (name) => order.includes(name) && !active.includes(name),
    );
    if (active.length >= entry.maxCopies || ensureCopy === undefined) {
      return {
        action: "noop",
        worker,
        reason:
          active.length >= entry.maxCopies
            ? `Worker "${worker}" is already at maxCopies (${entry.maxCopies}).`
            : `No server for another copy of worker "${worker}" can be used or made now.`,
      };
    }
    const gate = gated("scaling out");
    if (!gate.ok) return { ...gate.decision, worker };

    const cap = policy.monthlyBudgetCap;
    const parsedCosts = WorkerCostsSchema.safeParse(costs);
    const known = parsedCosts.success ? parsedCosts.data : undefined;
    const share =
      known !== undefined && Object.hasOwn(known.workers, worker)
        ? known.workers[worker]
        : undefined;
    if (known === undefined || share === undefined || known.currency !== cap.currency) {
      return {
        action: "refused-budget",
        worker,
        reason: `Refusing to add a copy of worker "${worker}": its monthly cost in ${cap.currency} is not known.`,
      };
    }
    if (known.monthlyTotal > cap.amount) {
      return {
        action: "refused-budget",
        worker,
        projectedMonthlyCost: known.monthlyTotal,
        reason: `Refusing to add a copy of worker "${worker}": the environment's monthly cost (${known.monthlyTotal.toFixed(2)} ${cap.currency}) exceeds monthlyBudgetCap (${cap.amount} ${cap.currency}).`,
      };
    }
    if (share > entry.monthlyShare.amount) {
      return {
        action: "refused-budget",
        worker,
        projectedMonthlyCost: share,
        reason: `Refusing to add a copy of worker "${worker}": its copies' monthly cost (${share.toFixed(2)} ${cap.currency}) exceeds its monthlyShare (${entry.monthlyShare.amount} ${cap.currency}).`,
      };
    }
    const targetActiveCopies = order.filter((name) => active.includes(name) || name === ensureCopy);
    const why = belowMin
      ? `${active.length} copies run, below minCopies (${entry.minCopies})`
      : waking
        ? `backlog ${figure} with no copy running`
        : `backlog ${figure} above ${backlog.scaleOutAbove}`;
    return {
      action: "scale-out",
      worker,
      targetCopies: targetActiveCopies.length,
      targetActiveCopies,
      ensureCopy,
      projectedMonthlyCost: known.monthlyTotal,
      leaseHolder: gate.leaseHolder,
      reason: `Worker "${worker}": ${why}; start its copy on ${ensureCopy} (${targetActiveCopies.length} of ${entry.maxCopies}).`,
    };
  }

  if (reading.value < backlog.scaleInBelow && held) {
    const removeCopy = active.at(-1);
    if (active.length <= entry.minCopies || removeCopy === undefined) {
      return {
        action: "noop",
        worker,
        reason: `Worker "${worker}" is already at minCopies (${entry.minCopies}).`,
      };
    }
    if (!entry.allowScaleInRemoval) {
      return {
        action: "noop",
        worker,
        reason: `Worker "${worker}"'s backlog is low, but allowScaleInRemoval is false in the policy.`,
      };
    }
    // The last copy stops only on an empty queue, or the next reading would start it again.
    if (active.length === 1 && reading.value > 0) {
      return {
        action: "noop",
        worker,
        reason: `Worker "${worker}" keeps its last copy while jobs wait (${figure}).`,
      };
    }
    const gate = gated("scaling in");
    if (!gate.ok) return { ...gate.decision, worker };
    const targetActiveCopies = active.slice(0, -1);
    return {
      action: "scale-in",
      worker,
      targetCopies: targetActiveCopies.length,
      targetActiveCopies,
      removeCopy,
      steps: ["stop-worker", "verify-stopped"],
      leaseHolder: gate.leaseHolder,
      reason: `Worker "${worker}": backlog ${figure} below ${backlog.scaleInBelow}; stop its copy on ${removeCopy} once its job is done (${targetActiveCopies.length} of ${entry.maxCopies} stay).`,
    };
  }

  return {
    action: "noop",
    worker,
    reason: `Worker "${worker}"'s backlog (${figure}) is between its thresholds, or not past one for long enough yet.`,
  };
}

/** One run's outcome: at most one scale action, in `decision`; every other party's in `others`. */
export interface ScalingRunDecision {
  decision: AutoscaleDecision | WorkerDecision;
  others: (AutoscaleDecision | WorkerDecision)[];
}

function scales(decision: { action: string }): boolean {
  return decision.action === "scale-out" || decision.action === "scale-in";
}

/**
 * Decides one run for the web copies (when they scale too) and every worker: the web first, then
 * the workers in the plan's order, and one change at most. After a web change the workers go
 * first, so a busy site can't starve them (plan decision 2). A refusal of one never stops the
 * others.
 */
export function evaluateWorkersRun(input: {
  policy: WorkerAutoscalePolicyInput;
  state: unknown;
  readings: unknown;
  costs: unknown;
  nowMs: number;
  lease?: AutoscaleLease | undefined;
  /** The web copies' decision of this run, and when their last change was; absent without them. */
  web?: { decision: AutoscaleDecision; lastScaleAtMs?: number | undefined } | undefined;
}): ScalingRunDecision {
  const policy = WorkerAutoscalePolicySchema.parse(input.policy);
  const { nowMs, web } = input;
  const state = WorkersStateSchema.safeParse(input.state);
  const readings = WorkerReadingsSchema.safeParse(input.readings);
  const badInput = !Number.isFinite(nowMs)
    ? "Current timestamp (nowMs) is not a finite non-negative number."
    : !state.success
      ? `Invalid worker state: ${problems(state.error, "state")}.`
      : !readings.success
        ? `Invalid backlog reading: ${problems(readings.error, "readings")}.`
        : undefined;
  const workers = policy.workers.map((entry): WorkerDecision => {
    if (badInput !== undefined || !state.success || !readings.success) {
      return {
        action: "refused-state",
        worker: entry.worker,
        reason: badInput ?? "Invalid input.",
      };
    }
    return evaluateWorker(
      policy,
      entry,
      state.data,
      readings.data,
      input.costs,
      nowMs,
      input.lease,
    );
  });

  const lastWorkerChange = state.success
    ? Math.max(-1, ...state.data.workers.map((w) => w.scaledAtMs ?? -1))
    : -1;
  const workersFirst = (web?.lastScaleAtMs ?? -1) > lastWorkerChange;
  const parties: (AutoscaleDecision | WorkerDecision)[] =
    web === undefined
      ? workers
      : workersFirst
        ? [...workers, web.decision]
        : [web.decision, ...workers];
  const chosen = parties.find(scales) ?? (parties[0] as AutoscaleDecision | WorkerDecision);
  return {
    decision: chosen,
    others: parties
      .filter((party) => party !== chosen)
      .map((party) =>
        scales(party)
          ? {
              ...("worker" in party ? { worker: party.worker } : {}),
              action: "noop" as const,
              reason: `Another change goes first in this run. Next: ${party.reason}`,
            }
          : party,
      ),
  };
}
