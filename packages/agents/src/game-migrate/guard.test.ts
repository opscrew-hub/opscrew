import type { CloudflareClient } from "@opscrew/connector-cloudflare";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { controlApp } from "../app-control";
import { prepareMove } from "../cloudflare-move";
import { runDestroy } from "../destroy";
import { runProvision } from "../provision";
import { runRetarget } from "../retarget";
import { rollback } from "../rollback";
import { drillSnapshot, restoreSnapshot, takeSnapshot } from "../snapshot";
import { createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
import { gameMigrationInProgress, hasGameMigration, requireNoGameMigration } from "./guard";

const MIGRATION_ID = "m-20261218-1a2b3c";
const ARCHIVE_SHA = "a".repeat(64);

function migratingGamePlan(
  direction: "docker-to-native" | "native-to-docker" = "docker-to-native",
  step: "started" | "cut-over" = "started",
): DeployPlan {
  const base = testPlan({ deployed: true });
  const archive =
    step === "cut-over" ? { sha256: ARCHIVE_SHA, bytes: 5_242_880_000, files: 1240 } : undefined;
  const migration =
    direction === "docker-to-native"
      ? {
          id: MIGRATION_ID,
          startedAt: "2026-12-18T14:30:00Z",
          step,
          from: {
            runtime: "docker" as const,
            agent: {
              enabled: true,
              console: "linuxgsm" as const,
              appDataPath: "/data",
              allowedActions: ["status" as const, "restart" as const],
            },
          },
          ...(archive === undefined ? {} : { archive }),
        }
      : {
          id: MIGRATION_ID,
          startedAt: "2026-12-18T14:30:00Z",
          step,
          from: {
            runtime: "linuxgsm" as const,
            linuxgsm: { serverScript: "vhserver" },
            agent: {
              enabled: true,
              console: "linuxgsm" as const,
              allowedActions: ["status" as const, "restart" as const],
            },
          },
          ...(archive === undefined ? {} : { archive }),
        };

  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    deployment: { ...base.deployment, firstDeployAt: "2026-12-01T10:00:00.000Z" },
    gameServer:
      direction === "docker-to-native"
        ? {
            runtime: "linuxgsm",
            linuxgsm: { serverScript: "armarserver" },
            agent: {
              enabled: true,
              console: "linuxgsm",
              allowedActions: ["status", "restart"],
            },
            migration,
          }
        : {
            runtime: "docker",
            agent: {
              enabled: true,
              console: "linuxgsm",
              appDataPath: "/data",
              allowedActions: ["status", "restart"],
            },
            migration,
          },
  });
}

function expectMigrationRefusal(error: unknown) {
  expect(error).toBeInstanceOf(OpsCrewError);
  const err = error as OpsCrewError;
  expect(err.code).toBe("PHASE_PRECONDITION");
  expect(err.message).toContain("opscrew game migrate");
  expect(err.message).toContain("--finish");
  expect(err.message).toContain("--abort");
  expect(err.message).toContain("Nothing was changed.");
  expect(err.hint).toContain("opscrew game migrate");
  expect(err.hint).toContain("--finish");
  expect(err.hint).toContain("--abort");
}

function failIfCalled(label: string) {
  return () => {
    throw new Error(`Unexpected side effect during guarded command: ${label}`);
  };
}

describe("game-migrate guard (T9213, FR-9270)", () => {
  it("allows plans without gameServer.migration", () => {
    const plain = testPlan({ deployed: true });
    const dockerGame = DeployPlanSchema.parse({
      ...plain,
      deploy: { ...plain.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
    });
    const nativeGame = DeployPlanSchema.parse({
      ...plain,
      deploy: { ...plain.deploy, strategy: "recreate" },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    });

    for (const plan of [plain, dockerGame, nativeGame]) {
      expect(hasGameMigration(plan)).toBe(false);
      expect(gameMigrationInProgress(plan)).toBeUndefined();
      expect(() => requireNoGameMigration(plan, "opscrew provision")).not.toThrow();
    }
  });

  it("refuses both migration directions and steps and never leaks secrets", () => {
    const secret = fakeSecret("generic-password");
    for (const direction of ["docker-to-native", "native-to-docker"] as const) {
      for (const step of ["started", "cut-over"] as const) {
        const plan = migratingGamePlan(direction, step);
        expect(hasGameMigration(plan)).toBe(true);
        const info = gameMigrationInProgress(plan, { flags: " --env staging" });
        expect(info).toBeDefined();
        expect(info?.migration.step).toBe(step);

        let caught: unknown;
        try {
          requireNoGameMigration(plan, "opscrew provision --env staging", {
            flags: " --env staging",
          });
        } catch (err) {
          caught = err;
        }
        expectMigrationRefusal(caught);
        const err = caught as OpsCrewError;
        expect(err.message).toContain("--env staging");
        expect(err.hint).toContain("--env staging");
        expect(err.message).not.toContain(secret);
        expect(err.hint).not.toContain(secret);
      }
    }
  });

  it("1. provision refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("docker-to-native", "started");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);
    let remoteCalled = 0;

    let caught: unknown;
    try {
      await runProvision(deps, {
        services: {
          remote: () => {
            remoteCalled += 1;
            return { host: SERVER_IPV4, run: failIfCalled("provision remote.run") };
          },
          engine: failIfCalled("provision engine"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(remoteCalled).toBe(0);
    expect(deps.audit.entries).toEqual([]);
  });

  it("2. destroy refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("docker-to-native", "cut-over");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await runDestroy(deps, {
        services: {
          engine: failIfCalled("destroy engine"),
          remote: failIfCalled("destroy remote"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("3. rollback refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("native-to-docker", "started");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await rollback(deps, {
        services: {
          remote: failIfCalled("rollback remote"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("4. snapshot refuses before any change while a game migration is recorded (even with no database)", async () => {
    const base = migratingGamePlan("docker-to-native", "started");
    // Remove services so we prove the migration guard fires before "no service that keeps data".
    const plan = DeployPlanSchema.parse({ ...base, services: [] });
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await takeSnapshot(deps, {
        services: {
          remote: failIfCalled("snapshot remote"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("5. restore refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("docker-to-native", "cut-over");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await restoreSnapshot(deps, "20261218000000", {
        services: {
          remote: failIfCalled("restore remote"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("6. snapshot drill refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("native-to-docker", "cut-over");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await drillSnapshot(deps, undefined, {
        services: {
          remote: failIfCalled("drill remote"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("7. start refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("native-to-docker", "started");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await controlApp(deps, {
        verb: "start",
        services: { remote: failIfCalled("start remote") },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("8. stop refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("docker-to-native", "started");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await controlApp(deps, {
        verb: "stop",
        services: { remote: failIfCalled("stop remote") },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("9. restart refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("docker-to-native", "cut-over");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await controlApp(deps, {
        verb: "restart",
        services: { remote: failIfCalled("restart remote") },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("10. retarget refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("docker-to-native", "started");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    try {
      await runRetarget(deps, {
        services: {
          engine: failIfCalled("retarget engine"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });

  it("11. cloudflare move refuses before any change while a game migration is recorded", async () => {
    const plan = migratingGamePlan("native-to-docker", "cut-over");
    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, plan);

    let caught: unknown;
    const forbiddenCloudflare = (label: string) =>
      new Proxy(
        {},
        {
          get() {
            return failIfCalled(label);
          },
        },
      ) as unknown as CloudflareClient;
    try {
      await prepareMove(deps, {
        to: "b".repeat(32),
        services: {
          cloudflare: forbiddenCloudflare("cloudflare-move client A"),
          newCloudflare: forbiddenCloudflare("cloudflare-move client B"),
        },
      });
    } catch (err) {
      caught = err;
    }
    expectMigrationRefusal(caught);
    expect(deps.audit.entries).toEqual([]);
  });
});
