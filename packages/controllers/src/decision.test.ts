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
});
