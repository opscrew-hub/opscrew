import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CloudflareClient } from "@opscrew/connector-cloudflare";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  serializeArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { controlApp, maintainApp } from "../app-control";
import { prepareMove } from "../cloudflare-move";
import { runDestroy } from "../destroy";
import { addEnvironment } from "../environments/add";
import { setEnvironment } from "../environments/set";
import { requireSharedParts } from "../environments/shared-parts";
import { promote } from "../promote/run";
import { previewDeploymentFiles, publishDeploySetup, runProvision } from "../provision";
import { updateWorkflows } from "../provision/workflows-update";
import { runRetarget } from "../retarget";
import { rollback } from "../rollback";
import { rotateMonitoring } from "../rotate/addons-monitoring";
import { rotateSiteAppSecrets } from "../rotate/app-site";
import { rotateAccessToken } from "../rotate/infra";
import { rotateSshKey } from "../rotate/keys";
import { rotateServices } from "../rotate/server";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import {
  drillSnapshot,
  restoreServerSnapshot,
  restoreSnapshot,
  takeServerSnapshot,
  takeSnapshot,
} from "../snapshot";
import {
  createTestPhaseDeps,
  makeRequirements,
  SERVER_IPV4,
  testPlan,
  writeArchitecture,
} from "../testing";
import {
  detectDeployedGameRuntime,
  gameMigrationInProgress,
  hasGameMigration,
  requireNoGameMigration,
  requireNoUnmigratedRuntimeSwitch,
} from "./guard";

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

describe("unmigrated Docker -> native LinuxGSM switch guard (issue #632 item 1)", () => {
  function unmigratedNativePlan(version = "0.2.18"): DeployPlan {
    const base = testPlan({ deployed: true });
    const dockerPlan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "docker",
        agent: {
          enabled: true,
          console: "linuxgsm",
          appDataPath: "/data",
          allowedActions: ["status", "restart"],
        },
      },
    });
    const dockerProvisionSha = provisionedPlanSha256(dockerPlan, version);
    return DeployPlanSchema.parse({
      ...dockerPlan,
      deployment: {
        ...dockerPlan.deployment,
        provisionedPlanSha256: dockerProvisionSha,
        provisionedBy: version,
      },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["status", "restart"],
        },
      },
    });
  }

  async function writeDockerRepoFiles(root: string, workflowPath: string): Promise<void> {
    await mkdir(join(root, ".github", "workflows"), { recursive: true });
    await mkdir(join(root, "opscrew", "runtime"), { recursive: true });
    await writeFile(
      join(root, workflowPath),
      "name: Deploy\non: push\njobs:\n  deploy:\n    steps:\n      - run: docker compose up -d\n",
    );
    await writeFile(
      join(root, "opscrew", "runtime", "compose.yaml"),
      "services:\n  app:\n    image: ghcr.io/acme/game:latest\n",
    );
  }

  async function expectUnmigratedRefusal(fn: () => Promise<unknown>) {
    const err = await fn().then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(err).toBeInstanceOf(OpsCrewError);
    expect(err?.code).toBe("PHASE_PRECONDITION");
    expect(err?.message).toContain("Nothing was changed.");
    expect(err?.hint).toContain("opscrew game migrate");
  }

  it("detects deployed runtime without .opscrew state and fails closed when unknown", async () => {
    const plan = unmigratedNativePlan("0.2.18");
    const deps = await createTestPhaseDeps({ version: "0.2.18" });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    // Delete .opscrew local state completely (simulating a second computer with only the repo).
    await rm(deps.paths.stateDir, { recursive: true, force: true });

    // 1. Neither provision record nor deploy files confirm linuxgsm -> unknown (fail closed!)
    expect(await detectDeployedGameRuntime(deps.paths.root, plan)).toBe("unknown");
    await expectUnmigratedRefusal(() =>
      requireNoUnmigratedRuntimeSwitch(deps, plan, "opscrew provision"),
    );

    // 2. Repo has Docker compose/workflow -> docker (refused!)
    await writeDockerRepoFiles(deps.paths.root, plan.cicd.workflowPath);
    expect(await detectDeployedGameRuntime(deps.paths.root, plan)).toBe("docker");
    await expectUnmigratedRefusal(() =>
      requireNoUnmigratedRuntimeSwitch(deps, plan, "opscrew provision"),
    );

    // 3. Provisioned natively (`asLastProvisioned` matches native plan) -> linuxgsm (allowed!)
    const provisionedNative = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: provisionedPlanSha256(plan, "0.2.18"),
        provisionedBy: "0.2.18",
      },
    });
    expect(await detectDeployedGameRuntime(deps.paths.root, provisionedNative)).toBe("linuxgsm");
    await expect(
      requireNoUnmigratedRuntimeSwitch(deps, provisionedNative, "opscrew provision"),
    ).resolves.toBeUndefined();

    // 4. Committed native workflow without Docker compose -> linuxgsm (allowed even after editing plan!)
    await writeFile(
      join(deps.paths.root, plan.cicd.workflowPath),
      `name: Deploy\njobs:\n  deploy:\n    steps:\n      - run: systemctl is-active opscrew-gamesrv-${plan.app.name}.service\n`,
    );
    await writeFile(
      join(deps.paths.root, "opscrew", "runtime", "compose.yaml"),
      "# LinuxGSM runs under systemd. Only separate supporting services belong in this file.\nservices: {}\n",
    );
    expect(await detectDeployedGameRuntime(deps.paths.root, plan)).toBe("linuxgsm");

    // 5. Stale HEAD (still holding an older provisioned native plan & native workflow after a
    //    finished native->Docker move) vs working plan's different provisionedPlanSha256 ->
    //    must fail closed with "unknown" and refuse (issue #632 review finding 3)!
    const staleHeadNative = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: provisionedPlanSha256(plan, "0.2.18"),
        provisionedBy: "0.2.18",
      },
    });
    const workingDifferentSha = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: "b".repeat(64),
        provisionedBy: "0.2.18",
      },
    });
    const staleHeadYaml = serializeArtifact("plan", staleHeadNative);
    const fakeGitRunner = {
      run: async (_cmd: string, args: readonly string[]) => {
        if (args[0] === "show" && args[1]?.endsWith("plan.yaml")) {
          return { exitCode: 0, stdout: staleHeadYaml, stderr: "" };
        }
        return { exitCode: 128, stdout: "", stderr: "not found" };
      },
    };
    expect(
      await detectDeployedGameRuntime(deps.paths.root, workingDifferentSha, fakeGitRunner),
    ).toBe("unknown");
    await expectUnmigratedRefusal(() =>
      requireNoUnmigratedRuntimeSwitch(
        { paths: deps.paths, runner: fakeGitRunner },
        workingDifferentSha,
        "opscrew provision",
      ),
    );
  });

  it("refuses app control, maintenance, snapshots, cloudflare move, rollback (including --resume), and destroy on an unmigrated Docker->native switch (issue #632)", async () => {
    const plan = unmigratedNativePlan("0.2.18");
    const deps = await createTestPhaseDeps({
      version: "0.2.18",
      env: {
        CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token", "cf-a"),
        OPSCREW_NEW_CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token", "cf-b"),
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await writeArchitecture(deps.paths.files.architecture, plan.app.name);
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    await writeDockerRepoFiles(deps.paths.root, plan.cicd.workflowPath);
    await rm(deps.paths.stateDir, { recursive: true, force: true });

    // 1. App control (`start`, `stop`, `restart`)
    for (const verb of ["start", "stop", "restart"] as const) {
      await expectUnmigratedRefusal(() =>
        controlApp(deps, { verb, services: { remote: failIfCalled("app-control remote") } }),
      );
    }

    // 2. Maintenance (`maintenance on`, `maintenance off`)
    for (const verb of ["on", "off"] as const) {
      await expectUnmigratedRefusal(() =>
        maintainApp(deps, { verb, services: { remote: failIfCalled("maintenance remote") } }),
      );
    }

    // 3. Snapshots (`snapshot`, `restore`, `snapshot drill`, `snapshot --server`, `restore --server`)
    await expectUnmigratedRefusal(() =>
      takeSnapshot(deps, { services: { remote: failIfCalled("snapshot remote") } }),
    );
    await expectUnmigratedRefusal(() =>
      restoreSnapshot(deps, "20261218T120000Z", {
        services: { remote: failIfCalled("restore remote") },
      }),
    );
    await expectUnmigratedRefusal(() =>
      drillSnapshot(deps, "20261218T120000Z", {
        services: { remote: failIfCalled("drill remote") },
      }),
    );
    await expectUnmigratedRefusal(() =>
      takeServerSnapshot(deps, { services: { remote: failIfCalled("server snapshot remote") } }),
    );
    await expectUnmigratedRefusal(() =>
      restoreServerSnapshot(deps, "12345", {
        services: { remote: failIfCalled("server restore remote") },
      }),
    );

    // 4. `cloudflare move`
    await expectUnmigratedRefusal(() =>
      prepareMove(deps, {
        services: { cloudflare: (() => failIfCalled("cf")()) as unknown as CloudflareClient },
      }),
    );

    // 5. `rollback` and `rollback --resume`
    await expectUnmigratedRefusal(() =>
      rollback(deps, { services: { remote: failIfCalled("rollback remote") } }),
    );
    await expectUnmigratedRefusal(() =>
      rollback(deps, {
        resume: true,
        services: { remote: failIfCalled("rollback resume remote") },
      }),
    );

    // 6. `destroy`
    await expectUnmigratedRefusal(() =>
      runDestroy(deps, { services: { engine: failIfCalled("destroy engine") } }),
    );

    expect(deps.audit.entries).toEqual([]);
  });

  it("refuses provision (--plan-only too), render, workflows update, publish PR, rotate, retarget, environments, and promote before any change (also without .opscrew)", async () => {
    const plan = unmigratedNativePlan("0.2.18");
    const deps = await createTestPhaseDeps({ version: "0.2.18" });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await writeArchitecture(deps.paths.files.architecture, plan.app.name);
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    await writeDockerRepoFiles(deps.paths.root, plan.cicd.workflowPath);
    // Remove .opscrew state completely to prove the guard does not rely on local state.
    await rm(deps.paths.stateDir, { recursive: true, force: true });

    // 1. provision (both apply and --plan-only!)
    await expectUnmigratedRefusal(() =>
      runProvision(deps, {
        services: { engine: failIfCalled("provision engine"), remote: failIfCalled("remote") },
      }),
    );
    await expectUnmigratedRefusal(() =>
      runProvision(deps, {
        planOnly: true,
        services: { engine: failIfCalled("plan-only engine"), remote: failIfCalled("remote") },
      }),
    );

    // 2. rendered workflow / preview / PR publish
    await expectUnmigratedRefusal(() => previewDeploymentFiles(deps));
    await expectUnmigratedRefusal(() => updateWorkflows(deps));
    await expectUnmigratedRefusal(() =>
      publishDeploySetup(deps, {
        git: { currentBranch: failIfCalled("git") } as never,
        github: { owner: "acme", repo: "game", defaultBranch: "main" } as never,
        plan,
        paths: [plan.cicd.workflowPath],
        push: true,
      }),
    );

    // 3. rotations (services, RCON/site secrets, ssh key, infra token, monitoring)
    await expectUnmigratedRefusal(() => rotateServices(deps, plan, ["db"], {} as never));
    await expectUnmigratedRefusal(() =>
      rotateSiteAppSecrets(deps, plan, ["app:RCON_PASSWORD"], {} as never),
    );
    await expectUnmigratedRefusal(() => rotateSshKey(deps, plan, "deploy-key", {} as never));
    await expectUnmigratedRefusal(() => rotateAccessToken(deps, plan, {} as never));
    await expectUnmigratedRefusal(() => rotateMonitoring(deps, plan, {} as never));

    // 4. retarget
    await expectUnmigratedRefusal(() =>
      runRetarget(deps, { services: { engine: failIfCalled("retarget engine") } }),
    );

    // 5. environments (`env add`, `env set`, `requireSharedParts`) and `promote`
    const stagingDeps = await createTestPhaseDeps({
      root: deps.paths.root,
      environment: "staging",
    });
    await expectUnmigratedRefusal(() => addEnvironment(stagingDeps));
    await expectUnmigratedRefusal(() => setEnvironment(deps, { from: "main" }));

    const stagingPlan = DeployPlanSchema.parse({
      ...testPlan({ deployed: true }),
      app: { ...testPlan().app, name: `${plan.app.name}-staging` },
      environment: {
        name: "staging",
        deploySource: { from: "promote", source: "prod" },
        runner: "github",
      },
    });
    await writeArtifact("plan", stagingDeps.paths.files.plan, stagingPlan);
    await expectUnmigratedRefusal(() => requireSharedParts(stagingDeps.paths, stagingPlan));
    await expectUnmigratedRefusal(() => promote(deps, { target: "staging" }));
    await expectUnmigratedRefusal(() => promote(deps, { target: "prod" }));

    expect(deps.audit.entries).toEqual([]);
  });
});
