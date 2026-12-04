import type { AuditLog } from "@opscrew/contracts";
import { type AutoscalePolicyInput, AutoscalePolicySchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  type AutoscalePricing,
  evaluateAutoscaleDecision,
  recordAutoscaleAudit,
} from "./autoscale";

function basePolicy(overrides: Partial<AutoscalePolicyInput> = {}): AutoscalePolicyInput {
  return {
    app: "shop",
    environment: "prod",
    billing: "per-copy",
    statelessCopies: ["web-2", "web-3"],
    minCopies: 1,
    maxCopies: 3,
    cooldownSeconds: 300,
    triggers: [
      { metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30, sustainedSeconds: 60 },
      { metric: "memory_percent", scaleOutAbove: 80, scaleInBelow: 40, sustainedSeconds: 60 },
    ],
    monthlyBudgetCap: { amount: 60, currency: "EUR" },
    allowScaleInRemoval: true,
    ...overrides,
  };
}

const PRICING: AutoscalePricing = {
  billing: "per-copy",
  provider: "hetzner",
  serverType: "cx22",
  fixedMonthlyCost: 15,
  unitMonthlyCost: 10,
  currency: "EUR",
};

const NOW = 1_000_000;
const LEASE = { holder: "eval-1", expiresAtMs: NOW + 60_000 };

describe("058 bounded autoscaling policy evaluator (Wave B)", () => {
  it("fails closed on bad/missing/zero/NaN/negative prices and mismatched billing mode", () => {
    const policy = basePolicy({ monthlyBudgetCap: { amount: 60, currency: "EUR" } });
    const state = { activeStatelessCopies: [], lease: LEASE };
    const hot = { cpu_percent: { value: 90, sustainedSeconds: 60 } };

    // Policy billing: "per-copy" refuses kept pricing even at 0 EUR (ADR 0042 point 3)
    expect(
      evaluateAutoscaleDecision(
        basePolicy({ billing: "per-copy", monthlyBudgetCap: { amount: 10, currency: "EUR" } }),
        state,
        hot,
        { billing: "kept", provider: "own", serverType: "own", monthlyTotal: 0, currency: "EUR" },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");

    // NaN / negative fixedMonthlyCost / zero unitMonthlyCost / wrong currency / over cap -> refused-budget
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, fixedMonthlyCost: Number.NaN },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, fixedMonthlyCost: -1000 },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(policy, state, hot, { ...PRICING, unitMonthlyCost: 0 }, NOW, LEASE)
        .action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, unitMonthlyCost: Number.NaN },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(policy, state, hot, { ...PRICING, currency: "USD" }, NOW, LEASE)
        .action,
    ).toBe("refused-budget");
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        hot,
        { ...PRICING, fixedMonthlyCost: 50, unitMonthlyCost: 10 },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");

    // Valid pricing within cap -> idempotent target naming provider, serverType, and exact copy
    const ok = evaluateAutoscaleDecision(policy, state, hot, PRICING, NOW, LEASE);
    expect(ok).toMatchObject({
      action: "scale-out",
      targetCopies: 2,
      targetStatelessCopies: ["web-2"],
      ensureCopy: "web-2",
      billing: "per-copy",
      provider: "hetzner",
      serverType: "cx22",
      projectedMonthlyCost: 35,
      leaseHolder: "eval-1",
    });
  });

  it("supports billing: kept pricing when policy.billing is kept, and refuses per-copy pricing", () => {
    const keptPolicy = basePolicy({ billing: "kept" });
    const state = { activeStatelessCopies: [], lease: LEASE };
    const hot = { cpu_percent: { value: 90, sustainedSeconds: 60 } };

    // Per-copy pricing rejected when policy.billing is "kept"
    expect(evaluateAutoscaleDecision(keptPolicy, state, hot, PRICING, NOW, LEASE).action).toBe(
      "refused-budget",
    );

    // Own server kept pool (monthlyTotal: 0) -> allowed
    const ownOk = evaluateAutoscaleDecision(
      keptPolicy,
      state,
      hot,
      { billing: "kept", provider: "own", serverType: "own", monthlyTotal: 0, currency: "EUR" },
      NOW,
      LEASE,
    );
    expect(ownOk).toMatchObject({
      action: "scale-out",
      targetCopies: 2,
      ensureCopy: "web-2",
      billing: "kept",
      provider: "own",
      serverType: "own",
      projectedMonthlyCost: 0,
    });

    // Cloud kept pool within cap -> constant monthlyTotal regardless of targetCopies
    const keptOk = evaluateAutoscaleDecision(
      keptPolicy,
      { activeStatelessCopies: ["web-2"], lease: LEASE },
      hot,
      {
        billing: "kept",
        provider: "hetzner",
        serverType: "cx22",
        monthlyTotal: 45,
        currency: "EUR",
      },
      NOW,
      LEASE,
    );
    expect(keptOk).toMatchObject({
      action: "scale-out",
      targetCopies: 3,
      ensureCopy: "web-3",
      billing: "kept",
      projectedMonthlyCost: 45,
    });

    // Cloud kept pool over cap -> refused-budget
    expect(
      evaluateAutoscaleDecision(
        keptPolicy,
        state,
        hot,
        {
          billing: "kept",
          provider: "hetzner",
          serverType: "cx22",
          monthlyTotal: 65,
          currency: "EUR",
        },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");
  });

  it("scales out when below minCopies even on steady metrics, still subject to lease and budget", () => {
    const policy = basePolicy({ minCopies: 2, maxCopies: 3 });
    const steady = {
      cpu_percent: { value: 45, sustainedSeconds: 120 },
      memory_percent: { value: 50, sustainedSeconds: 120 },
    };

    // Without state.lease -> refused-state
    expect(
      evaluateAutoscaleDecision(policy, { activeStatelessCopies: [] }, steady, PRICING, NOW, LEASE)
        .action,
    ).toBe("refused-state");

    // Over budget -> refused-budget
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lease: LEASE },
        steady,
        { ...PRICING, fixedMonthlyCost: 50, unitMonthlyCost: 10 },
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-budget");

    // With state lease and valid budget -> scale-out to reach minCopies
    const ok = evaluateAutoscaleDecision(
      policy,
      { activeStatelessCopies: [], lease: LEASE },
      steady,
      PRICING,
      NOW,
      LEASE,
    );
    expect(ok).toMatchObject({
      action: "scale-out",
      targetCopies: 2,
      targetStatelessCopies: ["web-2"],
      ensureCopy: "web-2",
    });
  });

  it("requires state.lease to match caller (D6), checks cooldown only when acting, and rejects bare numbers", () => {
    const policy = basePolicy();
    const hot = { cpu_percent: { value: 88, sustainedSeconds: 60 } };
    const steady = {
      cpu_percent: { value: 50, sustainedSeconds: 120 },
      memory_percent: { value: 50, sustainedSeconds: 120 },
    };

    // Bare number metrics rejected (object form only)
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lease: LEASE },
        { cpu_percent: 90 as unknown as { value: number; sustainedSeconds: number } },
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-state");

    // Steady metrics inside cooldown return noop (never cooldown)
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lastScaleAtMs: NOW - 60_000 },
        steady,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("noop");

    // Hot metrics inside cooldown return cooldown
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lastScaleAtMs: NOW - 60_000, lease: LEASE },
        hot,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("cooldown");

    // No lease written in state -> both callers passing their own leases are refused
    expect(
      evaluateAutoscaleDecision(policy, { activeStatelessCopies: [] }, hot, PRICING, NOW, LEASE)
        .action,
    ).toBe("refused-state");
    expect(
      evaluateAutoscaleDecision(policy, { activeStatelessCopies: [] }, hot, PRICING, NOW, {
        holder: "eval-2",
        expiresAtMs: NOW + 60_000,
      }).action,
    ).toBe("refused-state");

    // State lease held by another caller -> refused-state
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lease: { holder: "other", expiresAtMs: NOW + 30_000 } },
        hot,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-state");

    // Expired state lease -> refused-state
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lease: { holder: "eval-1", expiresAtMs: NOW - 1 } },
        hot,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-state");

    // NaN lastScaleAtMs -> refused-state
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lastScaleAtMs: Number.NaN, lease: LEASE },
        hot,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-state");

    // Unowned copy in state -> refused-state
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: ["rogue-copy"], lease: LEASE },
        hot,
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("refused-state");

    // Brief spike below sustainedSeconds -> noop
    expect(
      evaluateAutoscaleDecision(
        policy,
        { activeStatelessCopies: [], lease: LEASE },
        { cpu_percent: { value: 95, sustainedSeconds: 15 } },
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("noop");
  });

  it("refuses partial-metric scale-in, names exact owned copy to drain, and skips noop/cooldown audits", async () => {
    const policy = AutoscalePolicySchema.parse(basePolicy());
    const state = { activeStatelessCopies: ["web-2", "web-3"], lease: LEASE };

    // Only cpu reported cool (memory missing) -> noop
    expect(
      evaluateAutoscaleDecision(
        policy,
        state,
        { cpu_percent: { value: 10, sustainedSeconds: 120 } },
        PRICING,
        NOW,
        LEASE,
      ).action,
    ).toBe("noop");

    // Both reported cool and sustained -> scale-in naming "web-3"
    const scaleIn = evaluateAutoscaleDecision(
      policy,
      state,
      {
        cpu_percent: { value: 10, sustainedSeconds: 120 },
        memory_percent: { value: 20, sustainedSeconds: 120 },
      },
      PRICING,
      NOW,
      LEASE,
    );
    expect(scaleIn).toMatchObject({
      action: "scale-in",
      targetCopies: 2,
      targetStatelessCopies: ["web-2"],
      removeCopy: "web-3",
      steps: ["drain-copy", "verify-drained", "remove-copy"],
      leaseHolder: "eval-1",
    });

    // Audit log skips noop and cooldown, records scale-in
    const entries: Array<Parameters<AuditLog["append"]>[0]> = [];
    const audit: AuditLog = {
      append: async (entry) => {
        entries.push(entry);
      },
    };
    await recordAutoscaleAudit(audit, policy, { action: "noop", reason: "steady" });
    await recordAutoscaleAudit(audit, policy, {
      action: "cooldown",
      reason: "cooling",
      retryAfterMs: 1000,
    });
    expect(entries).toHaveLength(0);
    await recordAutoscaleAudit(audit, policy, scaleIn);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe("autoscale:scale-in");
    expect(entries[0]?.decision).toBe("allow");
  });
});
