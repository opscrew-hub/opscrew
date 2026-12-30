import { describe, expect, it } from "vitest";
import { evaluateControllerDecision } from "./decision";
import { evaluateSwarmAutoscaleDecision } from "./swarm-autoscale";

const NOW = 1_760_000_000_000;
const LEASE = { holder: "swarm-tick-1", expiresAtMs: NOW + 60_000 };
const PRICING = { billing: "kept" as const, monthlyTotal: 25, currency: "EUR" as const };

const BASE_POLICY = {
  app: "shop",
  environment: "prod",
  billing: "kept" as const,
  monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
  web: {
    minCopies: 2,
    maxCopies: 5,
    cooldownSeconds: 120,
    triggers: [
      { metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30, sustainedSeconds: 60 },
      {
        metric: "memory_percent" as const,
        scaleOutAbove: 80,
        scaleInBelow: 40,
        sustainedSeconds: 60,
      },
    ],
    allowScaleInRemoval: true,
  },
  workers: [
    {
      worker: "jobs",
      minCopies: 0,
      maxCopies: 4,
      cooldownSeconds: 120,
      backlog: {
        command: "node queue.js",
        unit: "jobs" as const,
        scaleOutAbove: 20,
        scaleInBelow: 2,
        sustainedSeconds: 60,
        timeoutSeconds: 15,
      },
      allowScaleInRemoval: true,
    },
  ],
};

describe("evaluateSwarmAutoscaleDecision", () => {
  it("scales web out on sustained CPU/memory breach and respects cooldown, lease, and maxCopies", () => {
    const res = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 2 } },
      { web: { cpu_percent: { value: 85, sustainedSeconds: 60 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(res.decision).toMatchObject({
      service: "app",
      kind: "web",
      action: "scale-out",
      currentCopies: 2,
      targetCopies: 3,
      projectedMonthlyCost: 25,
      leaseHolder: LEASE.holder,
    });
    expect(res.others).toEqual([]);

    // Unsustained spike stays noop
    const unsustained = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 2 } },
      { web: { cpu_percent: { value: 90, sustainedSeconds: 30 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(unsustained.decision.action).toBe("noop");

    // Active cooldown blocks scale-out
    const cooling = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 2, lastScaleAtMs: NOW - 30_000 } },
      { web: { cpu_percent: { value: 90, sustainedSeconds: 60 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(cooling.decision).toMatchObject({ action: "cooldown", retryAfterMs: 90_000 });

    // Missing or mismatched lease refuses
    const noLease = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 2 } },
      { web: { cpu_percent: { value: 90, sustainedSeconds: 60 } } },
      PRICING,
      NOW,
      { holder: "other-holder", expiresAtMs: NOW + 60_000 },
    );
    expect(noLease.decision.action).toBe("refused-state");

    // Already at maxCopies stays noop
    const atMax = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 5 } },
      { web: { cpu_percent: { value: 95, sustainedSeconds: 120 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(atMax.decision.action).toBe("noop");
  });

  it("scales web in only when every trigger is reported, cool, sustained, and allowScaleInRemoval is true", () => {
    // Only one trigger reported -> noop
    const partial = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 4 } },
      { web: { cpu_percent: { value: 10, sustainedSeconds: 120 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(partial.decision.action).toBe("noop");

    // Both triggers cool and sustained -> scale-in
    const cool = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 4 } },
      {
        web: {
          cpu_percent: { value: 10, sustainedSeconds: 120 },
          memory_percent: { value: 20, sustainedSeconds: 120 },
        },
      },
      PRICING,
      NOW,
      LEASE,
    );
    expect(cool.decision).toMatchObject({
      service: "app",
      action: "scale-in",
      currentCopies: 4,
      targetCopies: 3,
      leaseHolder: LEASE.holder,
    });

    // allowScaleInRemoval: false blocks scale-in
    const disallowed = evaluateSwarmAutoscaleDecision(
      {
        ...BASE_POLICY,
        workers: undefined,
        web: { ...BASE_POLICY.web, allowScaleInRemoval: false },
      },
      { lease: LEASE, web: { currentCopies: 4 } },
      {
        web: {
          cpu_percent: { value: 10, sustainedSeconds: 120 },
          memory_percent: { value: 20, sustainedSeconds: 120 },
        },
      },
      PRICING,
      NOW,
      LEASE,
    );
    expect(disallowed.decision.action).toBe("noop");
  });

  it("yields while UpdateStatus.State is updating and refuses over-budget scale-out", () => {
    const updating = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 2, updating: true } },
      { web: { cpu_percent: { value: 95, sustainedSeconds: 120 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(updating.decision).toMatchObject({
      action: "noop",
      reason: expect.stringContaining("rolling update"),
    });

    const overBudget = evaluateSwarmAutoscaleDecision(
      { ...BASE_POLICY, workers: undefined },
      { lease: LEASE, web: { currentCopies: 2 } },
      { web: { cpu_percent: { value: 95, sustainedSeconds: 120 } } },
      { billing: "kept", monthlyTotal: 75, currency: "EUR" },
      NOW,
      LEASE,
    );
    expect(overBudget.decision).toMatchObject({
      action: "refused-budget",
      projectedMonthlyCost: 75,
    });
  });

  it("handles worker queue backlog, zero-to-one wake-up without scale-in cooldown, and keeps last copy while jobs wait", () => {
    const workerOnly = { ...BASE_POLICY, web: undefined };

    // Sleeping worker (0 copies) wakes immediately on backlog > 0 even within scale-in cooldown
    const wake = evaluateSwarmAutoscaleDecision(
      workerOnly,
      {
        lease: LEASE,
        workers: {
          jobs: { currentCopies: 0, lastScaleAtMs: NOW - 10_000, lastChange: "scale-in" },
        },
      },
      { workers: { jobs: { value: 3, sustainedSeconds: 0 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(wake.decision).toMatchObject({
      service: "jobs",
      kind: "worker",
      action: "scale-out",
      currentCopies: 0,
      targetCopies: 1,
    });

    // Keeps last copy while jobs > 0 even though value < scaleInBelow (2)
    const keepLast = evaluateSwarmAutoscaleDecision(
      workerOnly,
      { lease: LEASE, workers: { jobs: { currentCopies: 1 } } },
      { workers: { jobs: { value: 1, sustainedSeconds: 120 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(keepLast.decision.action).toBe("noop");

    // Scales down to 0 when queue is completely empty and sustained
    const toZero = evaluateSwarmAutoscaleDecision(
      workerOnly,
      { lease: LEASE, workers: { jobs: { currentCopies: 1 } } },
      { workers: { jobs: { value: 0, sustainedSeconds: 120 } } },
      PRICING,
      NOW,
      LEASE,
    );
    expect(toZero.decision).toMatchObject({
      service: "jobs",
      action: "scale-in",
      currentCopies: 1,
      targetCopies: 0,
    });

    // Missing backlog reading leaves worker unchanged
    const missing = evaluateSwarmAutoscaleDecision(
      workerOnly,
      { lease: LEASE, workers: { jobs: { currentCopies: 2 } } },
      { workers: {} },
      PRICING,
      NOW,
      LEASE,
    );
    expect(missing.decision.action).toBe("noop");
  });

  it("emits at most one scaling action per run and alternates priority so web cannot starve workers", () => {
    const bothHotObs = {
      web: { cpu_percent: { value: 90, sustainedSeconds: 60 } },
      workers: { jobs: { value: 50, sustainedSeconds: 60 } },
    };

    // Web scaled less recently -> web goes first, worker downgraded to noop in others
    const webFirst = evaluateSwarmAutoscaleDecision(
      BASE_POLICY,
      {
        lease: LEASE,
        web: { currentCopies: 2, lastScaleAtMs: NOW - 300_000 },
        workers: { jobs: { currentCopies: 1, lastScaleAtMs: NOW - 200_000 } },
      },
      bothHotObs,
      PRICING,
      NOW,
      LEASE,
    );
    expect(webFirst.decision).toMatchObject({ service: "app", action: "scale-out" });
    expect(webFirst.others).toHaveLength(1);
    expect(webFirst.others[0]).toMatchObject({ service: "jobs", action: "noop" });

    // Web scaled more recently -> worker goes first
    const workerFirst = evaluateSwarmAutoscaleDecision(
      BASE_POLICY,
      {
        lease: LEASE,
        web: { currentCopies: 2, lastScaleAtMs: NOW - 150_000 },
        workers: { jobs: { currentCopies: 1, lastScaleAtMs: NOW - 300_000 } },
      },
      bothHotObs,
      PRICING,
      NOW,
      LEASE,
    );
    expect(workerFirst.decision).toMatchObject({ service: "jobs", action: "scale-out" });
    expect(workerFirst.others).toHaveLength(1);
    expect(workerFirst.others[0]).toMatchObject({ service: "app", action: "noop" });
  });

  it("goes straight to the bound from outside the range and leaves stopped web copies alone", () => {
    const decide = (copies: { web?: number; jobs?: number }, value: number) =>
      evaluateSwarmAutoscaleDecision(
        BASE_POLICY,
        {
          lease: LEASE,
          web: { currentCopies: copies.web ?? 3 },
          workers: { jobs: { currentCopies: copies.jobs ?? 1 } },
        },
        {
          web: {
            cpu_percent: { value, sustainedSeconds: 120 },
            memory_percent: { value: 60, sustainedSeconds: 120 },
          },
          workers: { jobs: { value: 5, sustainedSeconds: 120 } },
        },
        PRICING,
        NOW,
        LEASE,
      ).decision;
    expect(decide({ web: 9 }, 50)).toMatchObject({ action: "scale-in", targetCopies: 5 });
    expect(decide({ web: 1 }, 50)).toMatchObject({ action: "scale-out", targetCopies: 2 });
    expect(decide({ web: 0 }, 90).action).toBe("noop");
    expect(decide({ jobs: 9 }, 50)).toMatchObject({ action: "scale-in", targetCopies: 4 });
  });

  it("dispatches through evaluateControllerDecision with controller: 'swarm-autoscale'", () => {
    const res = evaluateControllerDecision({
      controller: "swarm-autoscale",
      policy: { ...BASE_POLICY, workers: undefined },
      state: { lease: LEASE, web: { currentCopies: 2 } },
      observations: { web: { cpu_percent: { value: 90, sustainedSeconds: 60 } } },
      pricing: PRICING,
      nowMs: NOW,
      lease: LEASE,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.decision).toMatchObject({
        service: "app",
        action: "scale-out",
        targetCopies: 3,
      });
    }
  });
});
