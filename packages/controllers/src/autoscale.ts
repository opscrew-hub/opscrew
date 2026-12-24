/**
 * Bounded Autoscaling Policy Evaluator (Feature 058, ADR 0042).
 *
 * Pure policy evaluation library: validates policy bounds, controller state, concurrency lease,
 * metric observations (value + sustained duration), and provider pricing before emitting an
 * idempotent target-state scaling decision.
 */
import type { AuditLog } from "@opscrew/contracts";
import {
  APP_SERVER,
  type AutoscalePolicy,
  type AutoscalePolicyInput,
  AutoscalePolicySchema,
  ServerNameSchema,
} from "@opscrew/plan-schema";
import { z } from "zod";

/** Active concurrency lease preventing two concurrent evaluations from double-scaling (ADR 0042 D6). */
export const AutoscaleLeaseSchema = z.strictObject({
  holder: z.string().min(1),
  expiresAtMs: z.number().finite().nonnegative(),
});
export type AutoscaleLease = z.infer<typeof AutoscaleLeaseSchema>;

/** Runtime controller state validated before every evaluation. */
export const AutoscaleControllerStateSchema = z.strictObject({
  /** Currently active stateless copy server names (subset of `policy.statelessCopies`, never `app`). */
  activeStatelessCopies: z
    .array(ServerNameSchema)
    .refine((copies) => !copies.includes(APP_SERVER), {
      message: `activeStatelessCopies must not include primary "${APP_SERVER}"`,
    })
    .refine((copies) => new Set(copies).size === copies.length, {
      message: "activeStatelessCopies must not contain duplicate server names",
    }),
  /**
   * With servers on demand: the copies that can start now, or whose server can be made now, in the
   * order to take them. Absent: every copy of the policy, in its order.
   */
  available: z.array(ServerNameSchema).optional(),
  /** Epoch ms of last completed scale action (undefined if none yet). */
  lastScaleAtMs: z.number().finite().nonnegative().optional(),
  /** Active lease written to controller state before calling the evaluator (ADR 0042 D6). */
  lease: AutoscaleLeaseSchema.optional(),
});
export type AutoscaleControllerState = z.infer<typeof AutoscaleControllerStateSchema>;

/** Single metric observation: value and how many consecutive seconds it has held. */
export const MetricReadingSchema = z.strictObject({
  value: z.number().finite().nonnegative(),
  sustainedSeconds: z.number().finite().nonnegative(),
});
export type MetricReading = z.infer<typeof MetricReadingSchema>;

/** Live metric snapshot fed into the evaluator. */
export const AutoscaleMetricsSchema = z.strictObject({
  cpu_percent: MetricReadingSchema.optional(),
  memory_percent: MetricReadingSchema.optional(),
});
export type AutoscaleMetrics = z.infer<typeof AutoscaleMetricsSchema>;

const PerCopyPricingSchema = z.strictObject({
  billing: z.literal("per-copy").default("per-copy"),
  /** Cloud provider identifier whose rate was priced (carried into the decision). */
  provider: z.string().min(1),
  /** Server type / size identifier whose rate was priced (carried into the decision). */
  serverType: z.string().min(1),
  /** Positive monthly cost per additional copy server in the policy's currency. */
  unitMonthlyCost: z.number().finite().positive(),
  /** Non-negative fixed monthly baseline spend (non-scaling servers, LB, etc.). */
  fixedMonthlyCost: z.number().finite().nonnegative(),
  currency: z.enum(["EUR", "USD"]),
});

const KeptPoolPricingSchema = z.strictObject({
  billing: z.literal("kept"),
  /** Cloud provider identifier or `"own"` (carried into the decision). */
  provider: z.string().min(1),
  /** Server type / size identifier (carried into the decision). */
  serverType: z.string().min(1),
  /** Constant monthly total of the kept pool (0 allowed for own servers already paid for). */
  monthlyTotal: z.number().finite().nonnegative(),
  currency: z.enum(["EUR", "USD"]),
});

/**
 * Live pricing snapshot required to prove projected spend stays within `monthlyBudgetCap`
 * (ADR 0042 D8 & decided point 3):
 * - `billing: "per-copy"` (default): `fixedMonthlyCost + targetCopies * unitMonthlyCost`, rounded to
 *   cents, refusing zero, negative, or non-finite unit costs. With `poolMode: "on-demand"` the
 *   created copies alone count, as `app`'s own server is in the fixed cost.
 * - `billing: "kept"`: constant `monthlyTotal` for a kept server pool (0 allowed for own servers).
 * Its `billing` must match `policy.billing` from the hashed recipe.
 */
export const AutoscalePricingSchema = z.union([KeptPoolPricingSchema, PerCopyPricingSchema]);
export type AutoscalePricing = z.input<typeof AutoscalePricingSchema>;
export type ParsedAutoscalePricing = z.output<typeof AutoscalePricingSchema>;

export type AutoscaleDecision =
  | { action: "noop"; reason: string }
  | { action: "cooldown"; reason: string; retryAfterMs: number }
  | { action: "refused-state"; reason: string }
  | { action: "refused-budget"; reason: string; projectedMonthlyCost?: number }
  | {
      action: "scale-out";
      /** Idempotent total web copy target (primary `app` + `targetStatelessCopies.length`). */
      targetCopies: number;
      /** Exact set of stateless copy server names that should exist after this step. */
      targetStatelessCopies: string[];
      /** Specific named copy from `policy.statelessCopies` to add to reach `targetCopies`. */
      ensureCopy: string;
      /** Provider, server type, and billing mode that were priced for this decision. */
      billing: "per-copy" | "kept";
      provider: string;
      serverType: string;
      projectedMonthlyCost: number;
      leaseHolder: string;
      reason: string;
    }
  | {
      action: "scale-in";
      /** Idempotent total web copy target (primary `app` + `targetStatelessCopies.length`). */
      targetCopies: number;
      /** Exact set of stateless copy server names that should remain after this step. */
      targetStatelessCopies: string[];
      /** Specific owned stateless copy server to drain and remove (never `app`). */
      removeCopy: string;
      /** Ordered steps required before removing the copy. */
      steps: readonly ["drain-copy", "verify-drained", "remove-copy"];
      leaseHolder: string;
      reason: string;
    };

/**
 * Checks cooldown and D6 state-recorded lease before a mutating scale action.
 * Returns a blocking decision (`cooldown` or `refused-state`) or the verified `leaseHolder`.
 */
export function checkCooldownAndLease(
  valid: Pick<AutoscalePolicy, "cooldownSeconds">,
  validState: {
    lastScaleAtMs?: number | undefined;
    lease?: AutoscaleLease | undefined;
  },
  nowMs: number,
  lease: AutoscaleLease | undefined,
  actionLabel: "scaling out" | "scaling in",
):
  | { ok: true; leaseHolder: string }
  | {
      ok: false;
      decision: Extract<AutoscaleDecision, { action: "cooldown" | "refused-state" }>;
    } {
  if (validState.lastScaleAtMs !== undefined) {
    const elapsedMs = nowMs - validState.lastScaleAtMs;
    const cooldownMs = valid.cooldownSeconds * 1000;
    if (elapsedMs < cooldownMs) {
      return {
        ok: false,
        decision: {
          action: "cooldown",
          reason: `Cooldown active (${Math.ceil((cooldownMs - elapsedMs) / 1000)}s remaining of ${valid.cooldownSeconds}s).`,
          retryAfterMs: cooldownMs - elapsedMs,
        },
      };
    }
  }

  // ADR 0042 D6: the lease must be written into controller state first, unexpired, and held by the caller.
  if (validState.lease === undefined || validState.lease.expiresAtMs <= nowMs) {
    return {
      ok: false,
      decision: {
        action: "refused-state",
        reason: `An active unexpired concurrency lease recorded in controller state is required before ${actionLabel}.`,
      },
    };
  }
  const parsedLease = lease !== undefined ? AutoscaleLeaseSchema.safeParse(lease) : undefined;
  const activeCallerLease =
    parsedLease?.success && parsedLease.data.expiresAtMs > nowMs ? parsedLease.data : undefined;
  if (activeCallerLease === undefined) {
    return {
      ok: false,
      decision: {
        action: "refused-state",
        reason: `A valid non-expired concurrency lease is required before ${actionLabel}.`,
      },
    };
  }
  if (validState.lease.holder !== activeCallerLease.holder) {
    return {
      ok: false,
      decision: {
        action: "refused-state",
        reason: `Controller state lease is held by "${validState.lease.holder}", not "${activeCallerLease.holder}".`,
      },
    };
  }
  return { ok: true, leaseHolder: activeCallerLease.holder };
}

/** A sum such as 42.36000000000001 is 42.36, or a copy the cap allows would be refused. */
function toCents(amount: number): number {
  return Math.round(amount * 100) / 100;
}

/**
 * Deterministically evaluates one autoscaling cycle against the policy bounds, validated state,
 * state-recorded concurrency lease, cooldown, sustained trigger thresholds, and monthly budget cap.
 */
export function evaluateAutoscaleDecision(
  policy: AutoscalePolicyInput,
  state: AutoscaleControllerState,
  metrics: AutoscaleMetrics,
  pricing: AutoscalePricing,
  nowMs: number,
  lease?: AutoscaleLease,
): AutoscaleDecision {
  const valid = AutoscalePolicySchema.parse(policy);

  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    return {
      action: "refused-state",
      reason: "Current timestamp (nowMs) is not a finite non-negative number.",
    };
  }

  const parsedState = AutoscaleControllerStateSchema.safeParse(state);
  if (!parsedState.success) {
    return {
      action: "refused-state",
      reason: `Invalid autoscaler state: ${parsedState.error.issues.map((i) => `${i.path.join(".") || "state"}: ${i.message}`).join("; ")}.`,
    };
  }
  const validState = parsedState.data;

  const allowedCopies = new Set(valid.statelessCopies);
  const unowned = validState.activeStatelessCopies.filter((name) => !allowedCopies.has(name));
  if (unowned.length > 0) {
    return {
      action: "refused-state",
      reason: `Active copies include server(s) outside policy.statelessCopies: ${unowned.join(", ")}.`,
    };
  }

  if (validState.lastScaleAtMs !== undefined) {
    const elapsedMs = nowMs - validState.lastScaleAtMs;
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
      return {
        action: "refused-state",
        reason: "Controller lastScaleAtMs is in the future or non-finite.",
      };
    }
  }

  const parsedMetrics = AutoscaleMetricsSchema.safeParse(metrics);
  if (!parsedMetrics.success) {
    return {
      action: "refused-state",
      reason: `Invalid metric observation: ${parsedMetrics.error.issues.map((i) => `${i.path.join(".") || "metrics"}: ${i.message}`).join("; ")}.`,
    };
  }
  const validMetrics = parsedMetrics.data;

  const currentCopies = 1 + validState.activeStatelessCopies.length;

  /** Stops the copy that started last, for `why`. */
  const scaleIn = (why: string): AutoscaleDecision => {
    const gate = checkCooldownAndLease(valid, validState, nowMs, lease, "scaling in");
    if (!gate.ok) return gate.decision;
    const targetStatelessCopies = validState.activeStatelessCopies.slice(0, -1);
    const removeCopy = validState.activeStatelessCopies.at(-1) as string;
    const targetCopies = 1 + targetStatelessCopies.length;
    return {
      action: "scale-in",
      targetCopies,
      targetStatelessCopies,
      removeCopy,
      steps: ["drain-copy", "verify-drained", "remove-copy"],
      leaseHolder: gate.leaseHolder,
      reason: `${why}; target copies = ${targetCopies} (drain and remove ${removeCopy}).`,
    };
  };

  // Created copies above an approved maximum that was lowered while they ran: the load doesn't matter.
  if (valid.poolMode === "on-demand" && currentCopies > valid.maxCopies) {
    if (valid.allowScaleInRemoval) {
      return scaleIn(`${currentCopies} copies run, above maxCopies (${valid.maxCopies})`);
    }
    return {
      action: "noop",
      reason: `${currentCopies} copies run, above maxCopies (${valid.maxCopies}), but allowScaleInRemoval is false in the policy.`,
    };
  }

  // Scale-out if below minCopies (ADR 0042 D3) OR ANY trigger crosses scaleOutAbove and meets sustainedSeconds.
  const belowMinCopies = currentCopies < valid.minCopies;
  const hotTrigger = valid.triggers.find((t) => {
    const obs = validMetrics[t.metric];
    return (
      obs !== undefined && obs.value > t.scaleOutAbove && obs.sustainedSeconds >= t.sustainedSeconds
    );
  });
  if (belowMinCopies || hotTrigger !== undefined) {
    if (currentCopies >= valid.maxCopies) {
      return {
        action: "noop",
        reason: `Already at maxCopies (${valid.maxCopies}); keeping copy count at ${currentCopies}.`,
      };
    }
    const nextCopy = (validState.available ?? valid.statelessCopies).find(
      (name) => allowedCopies.has(name) && !validState.activeStatelessCopies.includes(name),
    );
    if (nextCopy === undefined) {
      return {
        action: "noop",
        reason:
          validState.available === undefined
            ? "All declared statelessCopies are already active."
            : "No server for another copy can be used or made now.",
      };
    }
    const gate = checkCooldownAndLease(valid, validState, nowMs, lease, "scaling out");
    if (!gate.ok) return gate.decision;

    const parsedPricing = AutoscalePricingSchema.safeParse(pricing);
    if (
      !parsedPricing.success ||
      parsedPricing.data.billing !== valid.billing ||
      parsedPricing.data.currency !== valid.monthlyBudgetCap.currency
    ) {
      return {
        action: "refused-budget",
        reason: `Refusing to scale out: valid "${valid.billing}" pricing in ${valid.monthlyBudgetCap.currency} matching policy.billing is required to check against monthlyBudgetCap (${valid.monthlyBudgetCap.amount} ${valid.monthlyBudgetCap.currency}).`,
      };
    }
    const priced = parsedPricing.data;
    const targetCopies = currentCopies + 1;
    // `app`'s own server isn't one the pool makes: what it costs is in the fixed part.
    const pricedCopies = valid.poolMode === "on-demand" ? targetCopies - 1 : targetCopies;
    const projectedMonthlyCost =
      priced.billing === "kept"
        ? priced.monthlyTotal
        : toCents(priced.fixedMonthlyCost + pricedCopies * priced.unitMonthlyCost);
    if (
      !Number.isFinite(projectedMonthlyCost) ||
      projectedMonthlyCost > valid.monthlyBudgetCap.amount
    ) {
      return {
        action: "refused-budget",
        ...(Number.isFinite(projectedMonthlyCost) ? { projectedMonthlyCost } : {}),
        reason: `Projected monthly spend (${Number.isFinite(projectedMonthlyCost) ? projectedMonthlyCost.toFixed(2) : "non-finite"} ${valid.monthlyBudgetCap.currency}) exceeds monthlyBudgetCap (${valid.monthlyBudgetCap.amount} ${valid.monthlyBudgetCap.currency}).`,
      };
    }
    const triggerDetail = belowMinCopies
      ? `Active copies (${currentCopies}) below minCopies (${valid.minCopies})`
      : `${hotTrigger?.metric} (${hotTrigger ? validMetrics[hotTrigger.metric]?.value : undefined}) exceeded ${hotTrigger?.scaleOutAbove}`;
    const targetStatelessCopies = [...validState.activeStatelessCopies, nextCopy];
    return {
      action: "scale-out",
      targetCopies,
      targetStatelessCopies,
      ensureCopy: nextCopy,
      billing: priced.billing,
      provider: priced.provider,
      serverType: priced.serverType,
      projectedMonthlyCost,
      leaseHolder: gate.leaseHolder,
      reason: `${triggerDetail}; target copies = ${targetCopies} (ensure ${nextCopy} on ${priced.provider} ${priced.serverType}, ${priced.billing}) within budget cap.`,
    };
  }

  // Scale-in ONLY when EVERY configured trigger is reported, below scaleInBelow, and sustained.
  const allCool = valid.triggers.every((t) => {
    const obs = validMetrics[t.metric];
    return (
      obs !== undefined && obs.value < t.scaleInBelow && obs.sustainedSeconds >= t.sustainedSeconds
    );
  });
  if (allCool) {
    if (!valid.allowScaleInRemoval) {
      return {
        action: "noop",
        reason: "Metrics are cool, but allowScaleInRemoval is false in the policy.",
      };
    }
    if (currentCopies <= valid.minCopies || validState.activeStatelessCopies.length === 0) {
      return {
        action: "noop",
        reason: `Already at minCopies (${valid.minCopies}); keeping copy count at ${currentCopies}.`,
      };
    }
    return scaleIn("All configured triggers below scale-in thresholds");
  }

  return {
    action: "noop",
    reason: "Metrics within steady band or not yet sustained across all triggers.",
  };
}

/** Metadata added when copying a target-originated action from `.controllers/actions.log` (ADR 0042 D9). */
export interface TargetControllerAuditMeta {
  origin: "target";
  /** Original ISO-8601 UTC timestamp recorded on the target. */
  at: string;
  /** Lease holder / invocation id recorded on the target. */
  holder: string;
  /** SHA-256 hex of the installed recipe recorded on the target. */
  recipeHash?: string;
}

/**
 * Appends an autoscaling action or refusal to OpsCrew's audit log.
 * No-op and cooldown ticks are not logged so the audit log stays signal-only (ADR 0042 D9).
 * When `meta` is provided, the entry is marked as target-originated and keeps its target timestamp.
 */
export async function recordAutoscaleAudit(
  audit: AuditLog,
  policy: Pick<AutoscalePolicy, "app" | "environment">,
  decision: AutoscaleDecision | { action: string; reason: string },
  meta?: TargetControllerAuditMeta,
): Promise<void> {
  if (decision.action === "noop" || decision.action === "cooldown") return;
  const allow =
    decision.action === "scale-out" ||
    decision.action === "scale-in" ||
    decision.action === "drained" ||
    decision.action === "resumed" ||
    decision.action === "rearmed";
  const prefix =
    meta === undefined
      ? ""
      : `[target holder=${meta.holder}${meta.recipeHash === undefined ? "" : ` recipe=${meta.recipeHash.slice(0, 12)}`}] `;
  await audit.append({
    ...(meta === undefined ? {} : { at: meta.at }),
    kind: "provider-call",
    actor: "opscrew",
    action: `autoscale:${decision.action}`,
    target: `${policy.app}:${policy.environment}`,
    decision: allow ? "allow" : "deny",
    detail: `${prefix}${decision.reason}`,
  });
}
