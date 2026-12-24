// Feature 100 (T10003): the decision for workers that scale on their backlog.
import type { AuditLog } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { evaluateControllerDecision } from "./decision";
import {
  evaluateWorkersRun,
  recordAutoscaleAudit,
  type WorkerReadings,
  type WorkerState,
  type WorkersState,
} from "./index";

const NOW = 1_800_000_000_000;
const LEASE = { holder: "run-1", expiresAtMs: NOW + 60_000 };

const mailer = {
  worker: "mailer",
  copies: ["w-2", "w-3"],
  minCopies: 1,
  maxCopies: 3,
  cooldownSeconds: 300,
  backlog: {
    command: "node backlog.js",
    unit: "jobs" as const,
    scaleOutAbove: 100,
    scaleInBelow: 5,
    sustainedSeconds: 120,
  },
  monthlyShare: { amount: 20, currency: "EUR" as const },
  allowScaleInRemoval: true,
};
const reports = { ...mailer, worker: "reports", copies: ["w-4"], maxCopies: 2 };

interface RunOptions {
  workers?: Record<string, unknown>[];
  states?: Partial<Record<string, Partial<WorkerState>>>;
  readings?: WorkerReadings;
  costs?: unknown;
  state?: unknown;
  lease?: { holder: string; expiresAtMs: number } | undefined;
}

function run(options: RunOptions = {}) {
  const workers = options.workers ?? [mailer];
  const state: WorkersState = {
    lease: LEASE,
    workers: workers.map((entry) => ({
      worker: entry.worker as string,
      activeCopies: ["app"],
      ...options.states?.[entry.worker as string],
    })),
  };
  return evaluateWorkersRun({
    policy: {
      monthlyBudgetCap: { amount: 60, currency: "EUR" },
      workers: workers as never,
    },
    state: "state" in options ? options.state : state,
    readings: options.readings ?? { mailer: { value: 200, sustainedSeconds: 120 } },
    costs:
      "costs" in options
        ? options.costs
        : { monthlyTotal: 40, workers: { mailer: 12, reports: 6 }, currency: "EUR" },
    nowMs: NOW,
    lease: "lease" in options ? options.lease : LEASE,
  });
}

const idle = { mailer: { value: 0, sustainedSeconds: 600 } };

describe("scaling a worker out", () => {
  it("starts the first copy that isn't running, one per decision", () => {
    expect(run().decision).toMatchObject({
      action: "scale-out",
      worker: "mailer",
      ensureCopy: "w-2",
      targetCopies: 2,
      targetActiveCopies: ["app", "w-2"],
      projectedMonthlyCost: 40,
      leaseHolder: "run-1",
    });
    expect(run({ states: { mailer: { activeCopies: ["app", "w-2"] } } }).decision).toMatchObject({
      ensureCopy: "w-3",
      targetActiveCopies: ["app", "w-2", "w-3"],
    });
  });

  it("does nothing before the backlog held for its time, or at the threshold itself", () => {
    for (const reading of [
      { value: 200, sustainedSeconds: 119 },
      { value: 100, sustainedSeconds: 600 },
    ]) {
      expect(run({ readings: { mailer: reading } }).decision.action).toBe("noop");
    }
  });

  it("never goes past maxCopies", () => {
    expect(
      run({ states: { mailer: { activeCopies: ["app", "w-2", "w-3"] } } }).decision,
    ).toMatchObject({ action: "noop", reason: expect.stringContaining("maxCopies (3)") });
  });

  it("restores minCopies whatever a valid reading says", () => {
    expect(run({ workers: [{ ...mailer, minCopies: 2 }], readings: idle }).decision).toMatchObject({
      action: "scale-out",
      ensureCopy: "w-2",
    });
  });

  it("starts app's copy first when none runs", () => {
    expect(
      run({
        workers: [{ ...mailer, minCopies: 0 }],
        states: { mailer: { activeCopies: [] } },
        readings: { mailer: { value: 1, sustainedSeconds: 0 } },
      }).decision,
    ).toMatchObject({ action: "scale-out", ensureCopy: "app", targetActiveCopies: ["app"] });
  });

  it("starts the first copy whatever cooldown its stop left, but not after a failed start", () => {
    const waking = (state: Partial<WorkerState>, value = 1) =>
      run({
        workers: [{ ...mailer, minCopies: 0, cooldownSeconds: 3600 }],
        states: { mailer: { activeCopies: [], scaledAtMs: NOW - 60_000, ...state } },
        readings: { mailer: { value, sustainedSeconds: 0 } },
      }).decision;
    expect(waking({ lastChange: "stop" })).toMatchObject({
      action: "scale-out",
      ensureCopy: "app",
      targetCopies: 1,
    });
    expect(waking({ lastChange: "stop" }, 0)).toMatchObject({ action: "noop" });
    expect(waking({ lastChange: "start" })).toMatchObject({
      action: "cooldown",
      retryAfterMs: 3_540_000,
    });
    expect(waking({})).toMatchObject({ action: "cooldown" });
    // A copy still runs: the stop's cooldown holds the next change back.
    expect(waking({ activeCopies: ["app"], lastChange: "stop" }, 200)).not.toMatchObject({
      action: "scale-out",
    });
    // The lease and the budget count as before.
    expect(
      run({
        workers: [{ ...mailer, minCopies: 0 }],
        states: { mailer: { activeCopies: [], lastChange: "stop" } },
        lease: { holder: "run-2", expiresAtMs: NOW + 60_000 },
      }).decision,
    ).toMatchObject({ action: "refused-state" });
  });

  it("takes the next copy from those that can start now", () => {
    const next = (available: string[], activeCopies = ["app"]) => {
      const { decision } = run({ states: { mailer: { activeCopies, available } } });
      return "ensureCopy" in decision ? decision.ensureCopy : decision.action;
    };
    expect(next(["app", "w-3", "w-2"])).toBe("w-3");
    expect(next(["app", "w-3", "w-2"], ["app", "w-3"])).toBe("w-2");
    expect(next(["app", "w-3"], [])).toBe("app");
    expect(next(["app"])).toBe("noop");
    expect(next(["app", "w-9"])).toBe("noop");
  });

  it("waits for the worker's own cooldown", () => {
    expect(run({ states: { mailer: { scaledAtMs: NOW - 299_000 } } }).decision).toMatchObject({
      action: "cooldown",
      worker: "mailer",
      retryAfterMs: 1000,
    });
    expect(run({ states: { mailer: { scaledAtMs: NOW - 300_000 } } }).decision.action).toBe(
      "scale-out",
    );
  });

  it.each([
    ["the environment's cap", { monthlyTotal: 60.01, workers: { mailer: 12 } }, /monthlyBudgetCap/],
    ["the worker's share", { monthlyTotal: 40, workers: { mailer: 20.01 } }, /monthlyShare \(20/],
    ["an unknown price", { monthlyTotal: 40, workers: {} }, /not known/],
    ["a price that isn't a number", { monthlyTotal: 40, workers: { mailer: "12" } }, /not known/],
    [
      "another currency",
      { monthlyTotal: 40, workers: { mailer: 1 }, currency: "USD" },
      /not known/,
    ],
  ])("refuses for %s", (_name, costs, reason) => {
    const { decision } = run({ costs: { currency: "EUR", ...costs } });
    expect(decision).toMatchObject({ action: "refused-budget", worker: "mailer" });
    expect(decision.reason).toMatch(reason);
  });

  it("refuses without costs at all", () => {
    expect(run({ costs: undefined }).decision.action).toBe("refused-budget");
  });
});

describe("scaling a worker in", () => {
  const all = { mailer: { activeCopies: ["app", "w-3", "w-2"] } };

  it("stops the last copy in the recipe's order, and says the run doesn't wait", () => {
    expect(run({ states: all, readings: idle }).decision).toMatchObject({
      action: "scale-in",
      removeCopy: "w-3",
      targetCopies: 2,
      targetActiveCopies: ["app", "w-2"],
      steps: ["stop-worker", "verify-stopped"],
    });
  });

  it("keeps minCopies", () => {
    expect(run({ readings: idle }).decision).toMatchObject({
      action: "noop",
      reason: expect.stringContaining("minCopies (1)"),
    });
  });

  it("needs allowScaleInRemoval", () => {
    expect(
      run({
        workers: [{ ...mailer, allowScaleInRemoval: false }],
        states: all,
        readings: idle,
      }).decision,
    ).toMatchObject({ action: "noop", reason: expect.stringContaining("allowScaleInRemoval") });
  });

  it("doesn't need money, but does need the cooldown", () => {
    expect(run({ states: all, readings: idle, costs: undefined }).decision.action).toBe("scale-in");
    expect(
      run({
        states: { mailer: { activeCopies: ["app", "w-2"], scaledAtMs: NOW - 1000 } },
        readings: idle,
      }).decision.action,
    ).toBe("cooldown");
  });

  it("stops app's copy only with minCopies 0 and an empty queue", () => {
    const workers = [{ ...mailer, minCopies: 0 }];
    expect(run({ workers, readings: idle }).decision).toMatchObject({
      action: "scale-in",
      removeCopy: "app",
      targetActiveCopies: [],
    });
    expect(
      run({ workers, readings: { mailer: { value: 1, sustainedSeconds: 600 } } }).decision,
    ).toMatchObject({ action: "noop", reason: expect.stringContaining("while jobs wait") });
    expect(
      run({ workers, states: { mailer: { activeCopies: [] } }, readings: idle }).decision.action,
    ).toBe("noop");
  });
});

describe("what never scales a worker", () => {
  it("a missing reading, also below minCopies", () => {
    for (const workers of [[mailer], [{ ...mailer, minCopies: 2 }]]) {
      expect(run({ workers, readings: {} }).decision).toMatchObject({
        action: "noop",
        worker: "mailer",
        reason: expect.stringContaining("No valid backlog reading"),
      });
    }
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "200", null])("the reading %s", (value) => {
    expect(
      run({ readings: { mailer: { value: value as number, sustainedSeconds: 600 } } }).decision
        .action,
    ).toBe("refused-state");
  });

  it("a copy that is still finishing its job", () => {
    for (const reading of [
      { value: 900, sustainedSeconds: 600 },
      { value: 0, sustainedSeconds: 600 },
    ]) {
      expect(
        run({
          states: { mailer: { activeCopies: ["app", "w-2"], draining: "w-3" } },
          readings: { mailer: reading },
        }).decision,
      ).toMatchObject({
        action: "noop",
        reason: expect.stringContaining("finishing its job on w-3"),
      });
    }
  });

  it.each<[string, RunOptions]>([
    ["no lease", { lease: undefined }],
    ["another run's lease", { lease: { holder: "run-2", expiresAtMs: NOW + 60_000 } }],
    ["an expired lease", { lease: { holder: "run-1", expiresAtMs: NOW } }],
    ["a copy outside the recipe", { states: { mailer: { activeCopies: ["app", "w-9"] } } }],
    ["a change in the future", { states: { mailer: { scaledAtMs: NOW + 1 } } }],
    ["no state for the worker", { state: { lease: LEASE, workers: [] } }],
    ["unreadable state", { state: { lease: LEASE, workers: [{ worker: "mailer" }] } }],
    ["no state at all", { state: null }],
  ])("%s", (_name, options) => {
    expect(run(options).decision).toMatchObject({ action: "refused-state", worker: "mailer" });
  });
});

it("says what to do about a change recorded in the future", () => {
  expect(run({ states: { mailer: { scaledAtMs: NOW + 1 } } }).decision).toMatchObject({
    reason: expect.stringMatching(
      /in the future.*date -u.*delete .controllers\/autoscale.state.json/,
    ),
  });
});

describe("one change per run", () => {
  const busy = {
    mailer: { value: 200, sustainedSeconds: 600 },
    reports: { value: 200, sustainedSeconds: 600 },
  };
  const webPolicy = {
    app: "shop",
    environment: "prod",
    billing: "kept",
    statelessCopies: ["web-2"],
    minCopies: 1,
    maxCopies: 2,
    triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 20 }],
    monthlyBudgetCap: { amount: 60, currency: "EUR" },
  };
  const request = (over: {
    lastScaleAtMs?: number;
    scaledAtMs?: number;
    cpu?: number;
    total?: number;
  }) => ({
    controller: "autoscale",
    policy: webPolicy,
    state: { activeStatelessCopies: [], lease: LEASE, lastScaleAtMs: over.lastScaleAtMs },
    metrics: { cpu_percent: { value: over.cpu ?? 90, sustainedSeconds: 600 } },
    pricing: {
      billing: "kept",
      provider: "hetzner",
      serverType: "cx22",
      monthlyTotal: over.total ?? 40,
      currency: "EUR",
    },
    workers: {
      policy: { monthlyBudgetCap: { amount: 60, currency: "EUR" }, workers: [mailer] },
      state: {
        lease: LEASE,
        workers: [{ worker: "mailer", activeCopies: ["app"], scaledAtMs: over.scaledAtMs }],
      },
      readings: { mailer: { value: 200, sustainedSeconds: 600 } },
      costs: { monthlyTotal: over.total ?? 40, workers: { mailer: 12 }, currency: "EUR" },
    },
    nowMs: NOW,
    lease: LEASE,
  });
  const decide = (over: Parameters<typeof request>[0]) => {
    const result = evaluateControllerDecision(JSON.parse(JSON.stringify(request(over))));
    if (!result.ok) throw new Error(result.error);
    return result;
  };

  it("takes the workers in the plan's order, and passes over one that can't act", () => {
    const both = { workers: [mailer, reports], readings: busy };
    const first = run(both);
    expect(first.decision).toMatchObject({ action: "scale-out", worker: "mailer" });
    expect(first.others).toEqual([
      {
        action: "noop",
        worker: "reports",
        reason: expect.stringContaining("Another change goes first"),
      },
    ]);
    const second = run({ ...both, states: { mailer: { scaledAtMs: NOW - 60_000 } } });
    expect(second.decision).toMatchObject({ action: "scale-out", worker: "reports" });
    expect(second.others).toEqual([expect.objectContaining({ action: "cooldown" })]);
  });

  it("lets one worker's refusal stop only that worker", () => {
    const result = run({
      workers: [mailer, reports],
      readings: busy,
      states: { mailer: { activeCopies: ["w-9"] } },
    });
    expect(result.decision).toMatchObject({ action: "scale-out", worker: "reports" });
    expect(result.others).toEqual([
      expect.objectContaining({ action: "refused-state", worker: "mailer" }),
    ]);
  });

  it("puts the web copies first when both are due", () => {
    const result = decide({});
    expect(result.decision).toMatchObject({ action: "scale-out", ensureCopy: "web-2" });
    expect(result.decision).not.toHaveProperty("worker");
    expect(result.others).toEqual([expect.objectContaining({ action: "noop", worker: "mailer" })]);
  });

  it("puts the workers first after a web change, then the web again", () => {
    expect(decide({ lastScaleAtMs: NOW - 400_000 }).decision).toMatchObject({ worker: "mailer" });
    expect(
      decide({ lastScaleAtMs: NOW - 400_000, scaledAtMs: NOW - 350_000 }).decision,
    ).toMatchObject({ ensureCopy: "web-2" });
  });

  it("holds both to the same cap", () => {
    const result = decide({ total: 61 });
    expect([result.decision, ...(result.others ?? [])].map((d) => d.action)).toEqual([
      "refused-budget",
      "refused-budget",
    ]);
  });

  it("decides for workers alone, without a web policy", () => {
    const {
      policy: _policy,
      state: _state,
      metrics: _metrics,
      pricing: _pricing,
      ...rest
    } = request({});
    expect(evaluateControllerDecision(rest)).toMatchObject({
      ok: true,
      decision: { action: "scale-out", worker: "mailer" },
      others: [],
    });
    const { workers: _workers, ...nothing } = rest;
    expect(evaluateControllerDecision(nothing)).toMatchObject({ ok: false });
  });

  it("decides for copies on demand as for kept ones, and refuses an unknown field", () => {
    const answer = (extra: object) => {
      const req = request({});
      Object.assign(req.workers.policy, extra);
      return evaluateControllerDecision(req);
    };
    expect(answer({ poolMode: "on-demand" })).toEqual(answer({}));
    expect(answer({ surprise: true })).toMatchObject({ ok: false });
  });

  it("leaves a web request's answer without the workers' fields", () => {
    const { workers: _workers, ...web } = request({});
    const result = evaluateControllerDecision(web);
    expect(result).not.toHaveProperty("others");
    expect(result).toMatchObject({ ok: true, decision: { action: "scale-out" } });
  });
});

it("records a finished drain as an allowed action", async () => {
  const entries: unknown[] = [];
  const audit = {
    append: async (entry: unknown) => void entries.push(entry),
  } as unknown as AuditLog;
  await recordAutoscaleAudit(audit, { app: "shop", environment: "prod" } as never, {
    action: "drained",
    reason: "stopped",
  });
  expect(entries).toEqual([
    expect.objectContaining({ action: "autoscale:drained", decision: "allow" }),
  ]);
});
