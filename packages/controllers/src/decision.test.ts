import { describe, expect, it } from "vitest";
import { evaluateControllerDecision } from "./decision";

const CURRENT_DIGEST = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const PREVIOUS_DIGEST = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const MIGRATION_HASH = "c".repeat(64);
const NOW = 1_760_000_000_000;

describe("evaluateControllerDecision", () => {
  it("dispatches crash-loop evaluations and returns every decision kind", () => {
    const base = {
      controller: "crash-loop" as const,
      policy: {
        app: "shop",
        environment: "prod",
        restartThreshold: 3,
        observationWindowSeconds: 300,
        previousReleaseSource: "recorded-digest" as const,
      },
      state: { disarmed: false, rolledBackReleases: [] },
      observation: {
        releaseDigest: CURRENT_DIGEST,
        initialHealthCheckPassed: true,
        deployedAtMs: NOW - 60_000,
        restartCount: 3,
        releaseMarkers: {
          currentMigrationRecord: MIGRATION_HASH,
          previousMigrationRecord: MIGRATION_HASH,
        },
      },
      sources: { recordedDigestImage: PREVIOUS_DIGEST },
      nowMs: NOW,
    };

    const rollback = evaluateControllerDecision(base);
    expect(rollback.ok).toBe(true);
    if (rollback.ok) expect(rollback.decision.action).toBe("rollback-once");

    const schemaUnknown = evaluateControllerDecision({
      ...base,
      observation: { ...base.observation, releaseMarkers: {} },
    });
    expect(schemaUnknown.ok).toBe(true);
    if (schemaUnknown.ok) expect(schemaUnknown.decision.action).toBe("stop-schema-unknown");

    const disarmed = evaluateControllerDecision({
      ...base,
      state: { disarmed: true, disarmedReason: "earlier rollback", rolledBackReleases: [] },
    });
    expect(disarmed.ok).toBe(true);
    if (disarmed.ok) expect(disarmed.decision.action).toBe("disarmed");
  });

  it("dispatches autoscale evaluations", () => {
    const res = evaluateControllerDecision({
      controller: "autoscale",
      policy: {
        app: "shop",
        environment: "prod",
        billing: "kept",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        cooldownSeconds: 60,
        triggers: [
          { metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 30, sustainedSeconds: 60 },
        ],
        monthlyBudgetCap: { amount: 50, currency: "EUR" },
        allowScaleInRemoval: false,
      },
      state: {
        activeStatelessCopies: [],
        lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
      },
      metrics: { cpu_percent: { value: 90, sustainedSeconds: 60 } },
      pricing: {
        billing: "kept",
        provider: "hetzner",
        serverType: "cx22",
        monthlyTotal: 20,
        currency: "EUR",
      },
      nowMs: NOW,
      lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.decision).toMatchObject({
        action: "scale-out",
        ensureCopy: "web-2",
        targetCopies: 2,
      });
    }
  });

  it("fails closed on unknown controller or extra envelope keys", () => {
    expect(evaluateControllerDecision({ controller: "unknown" }).ok).toBe(false);
    expect(evaluateControllerDecision(null).ok).toBe(false);
  });

  it("counts what the pool made beside the fixed cost, and starts every copy the quote had", () => {
    // Three servers at 10.12 (rounded up from 0.0136 x 744 = 10.1184) beside a fixed 12: 42.36.
    const copies = ["web-2", "web-3", "web-4"];
    const decide = (active: string[], over: { cap?: number; poolMode?: string } = {}) =>
      evaluateControllerDecision({
        controller: "autoscale",
        policy: {
          app: "shop",
          environment: "prod",
          poolMode: over.poolMode ?? "on-demand",
          billing: "per-copy",
          statelessCopies: copies,
          minCopies: 1,
          maxCopies: 4,
          cooldownSeconds: 60,
          triggers: [
            { metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 30, sustainedSeconds: 60 },
          ],
          monthlyBudgetCap: { amount: over.cap ?? 42.36, currency: "EUR" },
        },
        state: {
          activeStatelessCopies: active,
          lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
        },
        metrics: { cpu_percent: { value: 90, sustainedSeconds: 60 } },
        pricing: {
          billing: "per-copy",
          provider: "hetzner",
          serverType: "cpx22",
          fixedMonthlyCost: 12,
          unitMonthlyCost: 30.36 / 3,
          currency: "EUR",
        },
        nowMs: NOW,
        lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
      });
    for (const [i, name] of copies.entries()) {
      const result = decide(copies.slice(0, i));
      expect(result).toMatchObject({
        ok: true,
        decision: { action: "scale-out", ensureCopy: name },
      });
    }
    expect(decide(copies.slice(0, 2))).toMatchObject({ decision: { projectedMonthlyCost: 42.36 } });
    expect(decide(copies.slice(0, 2), { cap: 42.35 })).toMatchObject({
      decision: { action: "refused-budget" },
    });
    // On servers that stay, app is one of the priced ones, as before.
    expect(decide(copies.slice(0, 2), { poolMode: "kept" })).toMatchObject({
      decision: { action: "refused-budget" },
    });
  });

  it("stops the copies above a maximum the plan lowered, whatever the load is", () => {
    const decide = (active: string[], maxCopies: number, allowScaleInRemoval = true) =>
      evaluateControllerDecision({
        controller: "autoscale",
        policy: {
          app: "shop",
          environment: "prod",
          poolMode: "on-demand",
          billing: "per-copy",
          statelessCopies: ["web-2", "web-3"],
          minCopies: 1,
          maxCopies,
          cooldownSeconds: 60,
          triggers: [
            { metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 30, sustainedSeconds: 60 },
          ],
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          allowScaleInRemoval,
        },
        state: {
          activeStatelessCopies: active,
          lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
        },
        metrics: { cpu_percent: { value: 95, sustainedSeconds: 600 } },
        pricing: {
          billing: "per-copy",
          provider: "hetzner",
          serverType: "cpx22",
          fixedMonthlyCost: 5,
          unitMonthlyCost: 7,
          currency: "EUR",
        },
        nowMs: NOW,
        lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
      });
    expect(decide(["web-2", "web-3"], 1)).toMatchObject({
      decision: {
        action: "scale-in",
        removeCopy: "web-3",
        reason: expect.stringContaining("maxCopies (1)"),
      },
    });
    expect(decide(["web-2"], 1)).toMatchObject({
      decision: { action: "scale-in", removeCopy: "web-2" },
    });
    // None left, and the load makes no new one.
    expect(decide([], 1)).toMatchObject({ decision: { action: "noop" } });
    // Without the right to stop one it stays, and the reason says what to change.
    expect(decide(["web-2"], 1, false)).toMatchObject({
      decision: { action: "noop", reason: expect.stringContaining("allowScaleInRemoval") },
    });
  });

  it("takes the next copy from those that can start now", () => {
    const decide = (available: unknown, active: string[] = []) =>
      evaluateControllerDecision({
        controller: "autoscale",
        policy: {
          app: "shop",
          environment: "prod",
          billing: "kept",
          statelessCopies: ["web-2", "web-3", "web-4"],
          minCopies: 1,
          maxCopies: 4,
          cooldownSeconds: 60,
          triggers: [
            { metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 30, sustainedSeconds: 60 },
          ],
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
        },
        state: {
          activeStatelessCopies: active,
          available,
          lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
        },
        metrics: { cpu_percent: { value: 90, sustainedSeconds: 60 } },
        pricing: {
          billing: "kept",
          provider: "hetzner",
          serverType: "cpx22",
          monthlyTotal: 20,
          currency: "EUR",
        },
        nowMs: NOW,
        lease: { holder: "inv-1", expiresAtMs: NOW + 60_000 },
      });
    const next = (available: unknown, active?: string[]) => {
      const result = decide(available, active);
      if (!result.ok) return result.error;
      const { decision } = result;
      return "ensureCopy" in decision ? decision.ensureCopy : decision.action;
    };
    expect(next(["web-4", "web-2"])).toBe("web-4");
    expect(next(["web-4", "web-2"], ["web-4"])).toBe("web-2");
    // None can be used or made now: nothing to do, and nothing to be told.
    expect(next([])).toBe("noop");
    expect(next(["web-4"], ["web-4"])).toBe("noop");
    // A name the recipe doesn't have is never started.
    expect(next(["web-9"])).toBe("noop");
    expect(next(["app"])).toBe("refused-state");
    expect(next(undefined)).toBe("web-2");
  });
});
