/**
 * Bounded Docker Swarm Autoscaling Policy Evaluator (Feature 113, ADR 0042 Swarm amendment).
 *
 * Pure policy evaluation library: validates policy bounds, observed Swarm service replica counts,
 * rolling-update state (`UpdateStatus.State === "updating"`), concurrency lease, cooldown,
 * sustained web CPU/memory triggers, worker queue backlog readings, and kept-cluster budget cap
 * before emitting at most one idempotent target-replica scaling decision per run.
 */
import {
  type SwarmAutoscalePolicy,
  type SwarmAutoscalePolicyInput,
  SwarmAutoscalePolicySchema,
  type SwarmWebAutoscale,
  type SwarmWorkerAutoscale,
} from "@opscrew/plan-schema";
import { z } from "zod";
import {
  type AutoscaleLease,
  AutoscaleLeaseSchema,
  type AutoscaleMetrics,
  AutoscaleMetricsSchema,
  checkCooldownAndLease,
} from "./autoscale";
import { type WorkerReadings, WorkerReadingsSchema } from "./workers";

const EpochMsSchema = z.number().finite().nonnegative();

/** Observed state of one Swarm service (`app` or a named worker). */
export const SwarmServiceStateSchema = z.strictObject({
  /** Observed live `Spec.Mode.Replicated.Replicas` from Docker Swarm. */
  currentCopies: z.number().int().min(0),
  /** True while Swarm reports `UpdateStatus.State === "updating"` on this service. */
  updating: z.boolean().default(false),
  /** Epoch ms of the last scale attempt for this service (written before mutating). */
  lastScaleAtMs: EpochMsSchema.optional(),
  /** Direction of the last scale attempt, used so a sleeping worker wakes without cooldown. */
  lastChange: z.enum(["scale-out", "scale-in"]).optional(),
});
export type SwarmServiceState = z.infer<typeof SwarmServiceStateSchema>;
export type SwarmServiceStateInput = z.input<typeof SwarmServiceStateSchema>;

/** Runtime controller state validated before every Swarm autoscale evaluation. */
export const SwarmAutoscaleStateSchema = z.strictObject({
  lease: AutoscaleLeaseSchema.optional(),
  web: SwarmServiceStateSchema.optional(),
  workers: z.record(z.string(), SwarmServiceStateSchema).optional(),
});
export type SwarmAutoscaleState = z.infer<typeof SwarmAutoscaleStateSchema>;
export type SwarmAutoscaleStateInput = z.input<typeof SwarmAutoscaleStateSchema>;

/** Live metrics and worker backlog observations fed into the Swarm evaluator. */
export const SwarmAutoscaleObservationsSchema = z.strictObject({
  web: AutoscaleMetricsSchema.optional(),
  workers: WorkerReadingsSchema.optional(),
});
export type SwarmAutoscaleObservations = z.infer<typeof SwarmAutoscaleObservationsSchema>;

/** Kept-cluster pricing snapshot checked against `policy.monthlyBudgetCap` (`billing: "kept"`). */
export const SwarmAutoscalePricingSchema = z.strictObject({
  billing: z.literal("kept"),
  /** Constant monthly total of the Swarm cluster (0 allowed for own Swarm already paid for). */
  monthlyTotal: z.number().finite().nonnegative(),
  currency: z.enum(["EUR", "USD"]),
});
export type SwarmAutoscalePricing = z.infer<typeof SwarmAutoscalePricingSchema>;

export type SwarmServiceDecision = {
  /** Swarm service name within the stack (`"app"` for web, or `processes.workers[].name`). */
  service: string;
  kind: "web" | "worker";
  reason: string;
} & (
  | { action: "noop" }
  | { action: "cooldown"; retryAfterMs: number }
  | { action: "refused-state" }
  | { action: "refused-budget"; projectedMonthlyCost?: number }
  | {
      action: "scale-out";
      currentCopies: number;
      targetCopies: number;
      projectedMonthlyCost: number;
      leaseHolder: string;
    }
  | {
      action: "scale-in";
      currentCopies: number;
      targetCopies: number;
      leaseHolder: string;
    }
);

/** One run's outcome: at most one scale action in `decision`; every other service in `others`. */
export interface SwarmAutoscaleRunDecision {
  decision: SwarmServiceDecision;
  others: SwarmServiceDecision[];
}

function problems(error: z.ZodError, root: string): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || root}: ${issue.message}`)
    .join("; ");
}

function scales(decision: { action: string }): boolean {
  return decision.action === "scale-out" || decision.action === "scale-in";
}

function checkBudget(
  policy: SwarmAutoscalePolicy,
  pricing: unknown,
  serviceLabel: string,
):
  | { ok: true; projectedMonthlyCost: number }
  | { ok: false; reason: string; projectedMonthlyCost?: number } {
  const cap = policy.monthlyBudgetCap;
  const parsed = SwarmAutoscalePricingSchema.safeParse(pricing);
  if (!parsed.success || parsed.data.currency !== cap.currency) {
    return {
      ok: false,
      reason: `Refusing to scale out ${serviceLabel}: valid "kept" pricing in ${cap.currency} is required to verify monthlyBudgetCap (${cap.amount} ${cap.currency}).`,
    };
  }
  const { monthlyTotal } = parsed.data;
  if (monthlyTotal > cap.amount) {
    return {
      ok: false,
      projectedMonthlyCost: monthlyTotal,
      reason: `Refusing to scale out ${serviceLabel}: monthly Swarm cost (${monthlyTotal.toFixed(2)} ${cap.currency}) exceeds monthlyBudgetCap (${cap.amount} ${cap.currency}).`,
    };
  }
  return { ok: true, projectedMonthlyCost: monthlyTotal };
}

function evaluateSwarmWeb(
  policy: SwarmAutoscalePolicy,
  webPolicy: SwarmWebAutoscale,
  state: SwarmServiceState | undefined,
  leaseInState: AutoscaleLease | undefined,
  metrics: AutoscaleMetrics | undefined,
  pricing: unknown,
  nowMs: number,
  lease: AutoscaleLease | undefined,
): SwarmServiceDecision {
  const base = { service: "app", kind: "web" as const };
  if (state === undefined) {
    return {
      ...base,
      action: "refused-state",
      reason: 'Controller state is missing observed replica count for web service "app".',
    };
  }
  if (state.lastScaleAtMs !== undefined && state.lastScaleAtMs > nowMs) {
    return {
      ...base,
      action: "refused-state",
      reason: 'Web service "app" has lastScaleAtMs in the future.',
    };
  }
  if (state.updating) {
    return {
      ...base,
      action: "noop",
      reason: 'Web service "app" has a rolling update in progress; waiting until it settles.',
    };
  }

  const { currentCopies } = state;
  const gated = (label: "scaling out" | "scaling in") =>
    checkCooldownAndLease(
      { cooldownSeconds: webPolicy.cooldownSeconds },
      { lastScaleAtMs: state.lastScaleAtMs, lease: leaseInState },
      nowMs,
      lease,
      label,
    );

  // If live replicas exceed an approved maxCopies (e.g. cap lowered in recipe), step down if allowed.
  if (currentCopies > webPolicy.maxCopies) {
    if (!webPolicy.allowScaleInRemoval) {
      return {
        ...base,
        action: "noop",
        reason: `Web service "app" runs ${currentCopies} copies, above maxCopies (${webPolicy.maxCopies}), but allowScaleInRemoval is false in the policy.`,
      };
    }
    const gate = gated("scaling in");
    if (!gate.ok) return { ...base, ...gate.decision };
    // Straight to the bound: the scale gate refuses any target outside the approved range.
    const targetCopies = webPolicy.maxCopies;
    return {
      ...base,
      action: "scale-in",
      currentCopies,
      targetCopies,
      leaseHolder: gate.leaseHolder,
      reason: `Web service "app" runs ${currentCopies} copies, above maxCopies (${webPolicy.maxCopies}); scale in to ${targetCopies}.`,
    };
  }

  if (currentCopies === 0) {
    return {
      ...base,
      action: "noop",
      reason: 'Web service "app" has no copy running: its owner stopped it, so it stays stopped.',
    };
  }

  const obs = metrics ?? {};
  const belowMin = currentCopies < webPolicy.minCopies;
  const hotTrigger = webPolicy.triggers.find((t) => {
    const reading = obs[t.metric];
    return (
      reading !== undefined &&
      reading.value > t.scaleOutAbove &&
      reading.sustainedSeconds >= t.sustainedSeconds
    );
  });

  if (belowMin || hotTrigger !== undefined) {
    if (currentCopies >= webPolicy.maxCopies) {
      return {
        ...base,
        action: "noop",
        reason: `Web service "app" is already at maxCopies (${webPolicy.maxCopies}).`,
      };
    }
    const gate = gated("scaling out");
    if (!gate.ok) return { ...base, ...gate.decision };
    const budget = checkBudget(policy, pricing, 'web service "app"');
    if (!budget.ok) {
      return {
        ...base,
        action: "refused-budget",
        ...(budget.projectedMonthlyCost === undefined
          ? {}
          : { projectedMonthlyCost: budget.projectedMonthlyCost }),
        reason: budget.reason,
      };
    }
    const targetCopies = Math.max(webPolicy.minCopies, currentCopies + 1);
    const triggerDetail = belowMin
      ? `active copies (${currentCopies}) below minCopies (${webPolicy.minCopies})`
      : `${hotTrigger?.metric} (${hotTrigger ? obs[hotTrigger.metric]?.value : undefined}) exceeded ${hotTrigger?.scaleOutAbove}`;
    return {
      ...base,
      action: "scale-out",
      currentCopies,
      targetCopies,
      projectedMonthlyCost: budget.projectedMonthlyCost,
      leaseHolder: gate.leaseHolder,
      reason: `Web service "app": ${triggerDetail}; scale out to ${targetCopies} of ${webPolicy.maxCopies} within budget cap.`,
    };
  }

  const allCool = webPolicy.triggers.every((t) => {
    const reading = obs[t.metric];
    return (
      reading !== undefined &&
      reading.value < t.scaleInBelow &&
      reading.sustainedSeconds >= t.sustainedSeconds
    );
  });
  if (allCool) {
    if (!webPolicy.allowScaleInRemoval) {
      return {
        ...base,
        action: "noop",
        reason: "Web metrics are cool, but allowScaleInRemoval is false in the policy.",
      };
    }
    if (currentCopies <= webPolicy.minCopies) {
      return {
        ...base,
        action: "noop",
        reason: `Web service "app" is already at minCopies (${webPolicy.minCopies}).`,
      };
    }
    const gate = gated("scaling in");
    if (!gate.ok) return { ...base, ...gate.decision };
    const targetCopies = currentCopies - 1;
    return {
      ...base,
      action: "scale-in",
      currentCopies,
      targetCopies,
      leaseHolder: gate.leaseHolder,
      reason: `Web service "app": all configured triggers below scale-in thresholds; scale in to ${targetCopies} of ${webPolicy.maxCopies}.`,
    };
  }

  return {
    ...base,
    action: "noop",
    reason:
      'Web service "app" metrics are within steady band or not yet sustained across all triggers.',
  };
}

function evaluateSwarmWorker(
  policy: SwarmAutoscalePolicy,
  entry: SwarmWorkerAutoscale,
  state: SwarmServiceState | undefined,
  leaseInState: AutoscaleLease | undefined,
  readings: WorkerReadings | undefined,
  pricing: unknown,
  nowMs: number,
  lease: AutoscaleLease | undefined,
): SwarmServiceDecision {
  const { worker } = entry;
  const base = { service: worker, kind: "worker" as const };
  if (state === undefined) {
    return {
      ...base,
      action: "refused-state",
      reason: `Controller state is missing observed replica count for worker "${worker}".`,
    };
  }
  if (state.lastScaleAtMs !== undefined && state.lastScaleAtMs > nowMs) {
    return {
      ...base,
      action: "refused-state",
      reason: `Worker "${worker}" has lastScaleAtMs in the future.`,
    };
  }
  if (state.updating) {
    return {
      ...base,
      action: "noop",
      reason: `Worker "${worker}" has a rolling update in progress; waiting until it settles.`,
    };
  }

  const { currentCopies } = state;
  const { backlog } = entry;

  if (currentCopies > entry.maxCopies) {
    if (!entry.allowScaleInRemoval) {
      return {
        ...base,
        action: "noop",
        reason: `Worker "${worker}" runs ${currentCopies} copies, above maxCopies (${entry.maxCopies}), but allowScaleInRemoval is false in the policy.`,
      };
    }
    const gate = checkCooldownAndLease(
      { cooldownSeconds: entry.cooldownSeconds },
      { lastScaleAtMs: state.lastScaleAtMs, lease: leaseInState },
      nowMs,
      lease,
      "scaling in",
    );
    if (!gate.ok) return { ...base, ...gate.decision };
    const targetCopies = entry.maxCopies;
    return {
      ...base,
      action: "scale-in",
      currentCopies,
      targetCopies,
      leaseHolder: gate.leaseHolder,
      reason: `Worker "${worker}" runs ${currentCopies} copies, above maxCopies (${entry.maxCopies}); scale in to ${targetCopies}.`,
    };
  }

  const reading =
    readings !== undefined && Object.hasOwn(readings, worker) ? readings[worker] : undefined;
  if (reading === undefined) {
    return {
      ...base,
      action: "noop",
      reason: `No valid backlog reading for worker "${worker}"; its copies stay as they are.`,
    };
  }

  const held = reading.sustainedSeconds >= backlog.sustainedSeconds;
  const figure = `${reading.value} ${backlog.unit}`;
  // A worker with no copy was stopped by its owner, or sleeps: only a waiting job starts it.
  const belowMin = currentCopies > 0 && currentCopies < entry.minCopies;
  // With no copy running, any waiting job wakes the first copy without waiting for a prior scale-in cooldown.
  const waking = currentCopies === 0 && reading.value > 0;
  const cooled = waking && state.lastChange === "scale-in";
  const gated = (label: "scaling out" | "scaling in") =>
    checkCooldownAndLease(
      { cooldownSeconds: entry.cooldownSeconds },
      { lastScaleAtMs: cooled ? undefined : state.lastScaleAtMs, lease: leaseInState },
      nowMs,
      lease,
      label,
    );

  if (belowMin || waking || (reading.value > backlog.scaleOutAbove && held)) {
    if (currentCopies >= entry.maxCopies) {
      return {
        ...base,
        action: "noop",
        reason: `Worker "${worker}" is already at maxCopies (${entry.maxCopies}).`,
      };
    }
    const gate = gated("scaling out");
    if (!gate.ok) return { ...base, ...gate.decision };
    const budget = checkBudget(policy, pricing, `worker "${worker}"`);
    if (!budget.ok) {
      return {
        ...base,
        action: "refused-budget",
        ...(budget.projectedMonthlyCost === undefined
          ? {}
          : { projectedMonthlyCost: budget.projectedMonthlyCost }),
        reason: budget.reason,
      };
    }
    const targetCopies = Math.max(entry.minCopies, currentCopies + 1);
    const why = belowMin
      ? `${currentCopies} copies run, below minCopies (${entry.minCopies})`
      : waking
        ? `backlog ${figure} with no copy running`
        : `backlog ${figure} above ${backlog.scaleOutAbove}`;
    return {
      ...base,
      action: "scale-out",
      currentCopies,
      targetCopies,
      projectedMonthlyCost: budget.projectedMonthlyCost,
      leaseHolder: gate.leaseHolder,
      reason: `Worker "${worker}": ${why}; scale out to ${targetCopies} of ${entry.maxCopies} within budget cap.`,
    };
  }

  if (reading.value < backlog.scaleInBelow && held) {
    if (currentCopies <= entry.minCopies) {
      return {
        ...base,
        action: "noop",
        reason: `Worker "${worker}" is already at minCopies (${entry.minCopies}).`,
      };
    }
    if (!entry.allowScaleInRemoval) {
      return {
        ...base,
        action: "noop",
        reason: `Worker "${worker}"'s backlog is low, but allowScaleInRemoval is false in the policy.`,
      };
    }
    // Keep the last copy while jobs still wait, or the next tick would immediately wake it again.
    if (currentCopies === 1 && reading.value > 0) {
      return {
        ...base,
        action: "noop",
        reason: `Worker "${worker}" keeps its last copy while jobs wait (${figure}).`,
      };
    }
    const gate = gated("scaling in");
    if (!gate.ok) return { ...base, ...gate.decision };
    const targetCopies = currentCopies - 1;
    return {
      ...base,
      action: "scale-in",
      currentCopies,
      targetCopies,
      leaseHolder: gate.leaseHolder,
      reason: `Worker "${worker}": backlog ${figure} below ${backlog.scaleInBelow}; scale in to ${targetCopies} of ${entry.maxCopies}.`,
    };
  }

  return {
    ...base,
    action: "noop",
    reason: `Worker "${worker}"'s backlog (${figure}) is between its thresholds, or not past one for long enough yet.`,
  };
}

/**
 * Deterministically evaluates one Swarm autoscaling cycle for web (`app`) and/or configured
 * workers, returning at most one scaling mutation in `decision` and all other services in `others`.
 */
export function evaluateSwarmAutoscaleDecision(
  policy: SwarmAutoscalePolicyInput,
  state: unknown,
  observations: unknown,
  pricing: unknown,
  nowMs: number,
  lease?: AutoscaleLease,
): SwarmAutoscaleRunDecision {
  const valid = SwarmAutoscalePolicySchema.parse(policy);
  const parsedState = SwarmAutoscaleStateSchema.safeParse(state);
  const parsedObs = SwarmAutoscaleObservationsSchema.safeParse(observations);

  const badInput =
    typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0
      ? "Current timestamp (nowMs) is not a finite non-negative number."
      : !parsedState.success
        ? `Invalid Swarm autoscaler state: ${problems(parsedState.error, "state")}.`
        : !parsedObs.success
          ? `Invalid Swarm observations: ${problems(parsedObs.error, "observations")}.`
          : undefined;

  const webDecision: SwarmServiceDecision | undefined =
    valid.web === undefined
      ? undefined
      : badInput !== undefined || !parsedState.success || !parsedObs.success
        ? {
            service: "app",
            kind: "web",
            action: "refused-state",
            reason: badInput ?? "Invalid input.",
          }
        : evaluateSwarmWeb(
            valid,
            valid.web,
            parsedState.data.web,
            parsedState.data.lease,
            parsedObs.data.web,
            pricing,
            nowMs,
            lease,
          );

  const workerDecisions: SwarmServiceDecision[] = (valid.workers ?? []).map((entry) => {
    if (badInput !== undefined || !parsedState.success || !parsedObs.success) {
      return {
        service: entry.worker,
        kind: "worker",
        action: "refused-state",
        reason: badInput ?? "Invalid input.",
      };
    }
    const workerState =
      parsedState.data.workers !== undefined &&
      Object.hasOwn(parsedState.data.workers, entry.worker)
        ? parsedState.data.workers[entry.worker]
        : undefined;
    return evaluateSwarmWorker(
      valid,
      entry,
      workerState,
      parsedState.data.lease,
      parsedObs.data.workers,
      pricing,
      nowMs,
      lease,
    );
  });

  const lastWebScale = parsedState.success ? (parsedState.data.web?.lastScaleAtMs ?? -1) : -1;
  const lastWorkerScale = parsedState.success
    ? Math.max(
        -1,
        ...(valid.workers ?? []).map(
          (w) => parsedState.data.workers?.[w.worker]?.lastScaleAtMs ?? -1,
        ),
      )
    : -1;
  const workersFirst = lastWebScale > lastWorkerScale;

  const parties: SwarmServiceDecision[] =
    webDecision === undefined
      ? workerDecisions
      : workersFirst
        ? [...workerDecisions, webDecision]
        : [webDecision, ...workerDecisions];

  const chosen = parties.find(scales) ?? (parties[0] as SwarmServiceDecision);
  return {
    decision: chosen,
    others: parties
      .filter((party) => party !== chosen)
      .map((party) =>
        scales(party)
          ? {
              service: party.service,
              kind: party.kind,
              action: "noop" as const,
              reason: `Another change goes first in this run. Next: ${party.reason}`,
            }
          : party,
      ),
  };
}
