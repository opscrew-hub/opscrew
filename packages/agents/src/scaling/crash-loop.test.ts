import type { AuditLog } from "@opscrew/contracts";
import {
  type CrashLoopRollbackPolicyInput,
  CrashLoopRollbackPolicySchema,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  type CrashLoopObservation,
  evaluateCrashLoopRollback,
  recordCrashLoopAudit,
} from "./crash-loop";

const REPO = "ghcr.io/acme/shop";
const PREV_DIGEST = `${REPO}@sha256:${"a".repeat(64)}`;
const BAD_DIGEST = `${REPO}@sha256:${"b".repeat(64)}`;
const THIRD_DIGEST = `${REPO}@sha256:${"c".repeat(64)}`;
const RECORD_A = "1".repeat(64);
const RECORD_B = "2".repeat(64);

function basePolicy(
  overrides: Partial<CrashLoopRollbackPolicyInput> = {},
): CrashLoopRollbackPolicyInput {
  return {
    app: "shop",
    environment: "prod",
    restartThreshold: 3,
    observationWindowSeconds: 300,
    previousReleaseSource: "recorded-digest",
    ...overrides,
  };
}

function baseObservation(overrides: Partial<CrashLoopObservation> = {}): CrashLoopObservation {
  return {
    releaseDigest: BAD_DIGEST,
    initialHealthCheckPassed: true,
    deployedAtMs: 1_000_000,
    restartCount: 3,
    releaseMarkers: {
      currentMigrationRecord: RECORD_A,
      previousMigrationRecord: RECORD_A,
    },
    ...overrides,
  };
}

describe("058 crash-loop auto-rollback policy evaluator (Wave B)", () => {
  it("resolves target from recorded-digest, rejects unpinned/foreign targets, and requires matching migration records", () => {
    const policy = basePolicy();
    const now = 1_120_000;

    // Unpinned floating tag ("attacker/image:latest") -> stop-invalid-target
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObservation(),
        { recordedDigestImage: "attacker/image:latest" },
        now,
      ),
    ).toMatchObject({ action: "stop-invalid-target", alertOwner: true });

    // Cross-repository pinned digest -> stop-invalid-target
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObservation(),
        { recordedDigestImage: `ghcr.io/evil/other@sha256:${"a".repeat(64)}` },
        now,
      ),
    ).toMatchObject({ action: "stop-invalid-target", alertOwner: true });

    // Missing recordedDigestImage -> stop-invalid-target
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObservation(),
        {},
        now,
      ),
    ).toMatchObject({ action: "stop-invalid-target", alertOwner: true });

    // Absent migration records -> stop-schema-unknown (ADR 0042 point 2: no fallback)
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObservation({ releaseMarkers: {} }),
        { recordedDigestImage: PREV_DIGEST },
        now,
      ),
    ).toMatchObject({ action: "stop-schema-unknown", alertOwner: true });

    // Different migration records -> stop-schema-unknown
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObservation({
          releaseMarkers: {
            currentMigrationRecord: RECORD_B,
            previousMigrationRecord: RECORD_A,
          },
        }),
        { recordedDigestImage: PREV_DIGEST },
        now,
      ),
    ).toMatchObject({ action: "stop-schema-unknown", alertOwner: true });

    // Only one release has a migration record -> stop-schema-unknown
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObservation({
          releaseMarkers: { currentMigrationRecord: RECORD_A },
        }),
        { recordedDigestImage: PREV_DIGEST },
        now,
      ),
    ).toMatchObject({ action: "stop-schema-unknown", alertOwner: true });
  });

  it("rolls back once via 019 path, disarms to prevent chaining, and refuses rolling back to a previously rolled-back digest after re-arm", () => {
    const policy = basePolicy();
    const now = 1_120_000;

    const first = evaluateCrashLoopRollback(
      policy,
      { disarmed: false, rolledBackReleases: [] },
      baseObservation(),
      { recordedDigestImage: PREV_DIGEST },
      now,
    );
    expect(first).toMatchObject({
      action: "rollback-once",
      fromDigest: BAD_DIGEST,
      toDigest: PREV_DIGEST,
      resolvedFrom: "recorded-digest",
      rollbackPath: "019-rollback",
      runReleaseCommand: false,
      databaseStep: "keep",
      keepServers: true,
      keepDataVolumes: true,
      deployPause: { reason: "rollback", image: PREV_DIGEST },
      disarmController: true,
      alertOwner: true,
    });
    expect("touchDatabase" in first).toBe(false);
    if (first.action !== "rollback-once") throw new Error("expected rollback-once");

    // Second crash (even on a DIFFERENT release digest) is blocked while disarmed
    expect(
      evaluateCrashLoopRollback(
        policy,
        first.nextState,
        baseObservation({ releaseDigest: PREV_DIGEST }),
        { recordedDigestImage: THIRD_DIGEST },
        now + 10_000,
      ),
    ).toMatchObject({ action: "disarmed", alertOwner: true });

    // After manual re-arm, the same digest BAD_DIGEST cannot roll back a second time
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: first.nextState.rolledBackReleases },
        baseObservation({ releaseDigest: BAD_DIGEST }),
        { recordedDigestImage: PREV_DIGEST },
        now + 20_000,
      ),
    ).toMatchObject({ action: "already-rolled-back", alertOwner: true });

    // After manual re-arm, a new release THIRD_DIGEST will NOT roll back to BAD_DIGEST because
    // BAD_DIGEST is already in rolledBackReleases
    expect(
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: first.nextState.rolledBackReleases },
        baseObservation({ releaseDigest: THIRD_DIGEST }),
        { recordedDigestImage: BAD_DIGEST },
        now + 30_000,
      ),
    ).toMatchObject({ action: "stop-invalid-target", alertOwner: true });
  });

  it("returns noop for NaN timestamps, failed initial health check, outside window, or below threshold, and skips noop audits", async () => {
    const policy = CrashLoopRollbackPolicySchema.parse(basePolicy());
    const state = { disarmed: false, rolledBackReleases: [] };
    const sources = { recordedDigestImage: PREV_DIGEST };

    expect(
      evaluateCrashLoopRollback(
        policy,
        state,
        baseObservation({ deployedAtMs: Number.NaN }),
        sources,
        1_000_000 + 10 * 86_400_000,
      ).action,
    ).toBe("noop");
    expect(
      evaluateCrashLoopRollback(policy, state, baseObservation(), sources, Number.NaN).action,
    ).toBe("noop");
    expect(
      evaluateCrashLoopRollback(policy, state, baseObservation(), sources, 1_500_000).action,
    ).toBe("noop");
    expect(
      evaluateCrashLoopRollback(
        policy,
        state,
        baseObservation({ initialHealthCheckPassed: false }),
        sources,
        1_100_000,
      ).action,
    ).toBe("noop");

    const entries: Array<Parameters<AuditLog["append"]>[0]> = [];
    const audit: AuditLog = {
      append: async (entry) => {
        entries.push(entry);
      },
    };
    await recordCrashLoopAudit(audit, policy, { action: "noop", reason: "below threshold" });
    expect(entries).toHaveLength(0);
    await recordCrashLoopAudit(audit, policy, {
      action: "stop-schema-unknown",
      reason: "no records",
      alertOwner: true,
      alertMessage: "alert",
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe("crash-loop:stop-schema-unknown");
    expect(entries[0]?.decision).toBe("deny");
  });
});
