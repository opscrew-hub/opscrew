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
    const destroyErr = caught as OpsCrewError;
    expect(destroyErr.hint).toMatch(/no longer exists|cannot be reached/i);
    expect(destroyErr.hint).toContain("gameServer.migration");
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

    // 5. Re-review finding 1: all three always-native rows WITH and WITHOUT `deployment.gameRuntime`,
    //    plus stale HEAD after `--finish` (both directions)!
    //    Clear disk deploy files first so the table proves HEAD / deployment.gameRuntime alone.
    await rm(join(deps.paths.root, plan.cicd.workflowPath), { force: true });
    await rm(join(deps.paths.root, "opscrew", "runtime", "compose.yaml"), { force: true });
    const nativeV1 = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: provisionedPlanSha256(plan, "0.2.17"),
        provisionedBy: "0.2.17",
      },
    });
    const nativeV1Yaml = serializeArtifact("plan", nativeV1);
    const nativeWorkflowText = `name: Deploy\njobs:\n  deploy:\n    steps:\n      - run: systemctl is-active opscrew-gamesrv-${plan.app.name}.service\n`;
    const nativeComposeText =
      "# LinuxGSM runs under systemd. Only separate supporting services belong in this file.\nservices: {}\n";
    const makeHeadRunner = (planYaml: string, workflow?: string, compose?: string) => ({
      run: async (_cmd: string, args: readonly string[]) => {
        if (args[0] !== "show") return { exitCode: 128, stdout: "", stderr: "not found" };
        if (args[1]?.endsWith("plan.yaml")) return { exitCode: 0, stdout: planYaml, stderr: "" };
        if (workflow !== undefined && args[1]?.endsWith(plan.cicd.workflowPath)) {
          return { exitCode: 0, stdout: workflow, stderr: "" };
        }
        if (compose !== undefined && args[1]?.endsWith("compose.yaml")) {
          return { exitCode: 0, stdout: compose, stderr: "" };
        }
        return { exitCode: 128, stdout: "", stderr: "not found" };
      },
    });
    const nativeHeadRunner = makeHeadRunner(nativeV1Yaml, nativeWorkflowText, nativeComposeText);
    const planOnlyRunner = makeHeadRunner(nativeV1Yaml);

    // Table rows for an always-native game (WITHOUT deployment.gameRuntime — 0.2.17 legacy — AND WITH it):
    for (const withGameRuntime of [false, true]) {
      const runtimeField = withGameRuntime ? { gameRuntime: "linuxgsm" as const } : {};
      // Row 1: committed, then edited (e.g. memory raised) -> allowed!
      const row1Edited = DeployPlanSchema.parse({
        ...nativeV1,
        app: { ...nativeV1.app, memoryMb: nativeV1.app.memoryMb + 512 },
        deployment: { ...nativeV1.deployment, ...runtimeField },
      });
      expect(await detectDeployedGameRuntime(deps.paths.root, row1Edited, planOnlyRunner)).toBe(
        "linuxgsm",
      );

      // Row 2: provisioned again by newer OpsCrew (only record changed, uncommitted), then edited -> allowed!
      const row2ReprovisionedThenEdited = DeployPlanSchema.parse({
        ...nativeV1,
        app: { ...nativeV1.app, memoryMb: nativeV1.app.memoryMb + 1024 },
        deployment: {
          ...nativeV1.deployment,
          provisionedPlanSha256: provisionedPlanSha256(nativeV1, "0.2.18"),
          provisionedBy: "0.2.18",
          ...runtimeField,
        },
      });
      expect(
        await detectDeployedGameRuntime(
          deps.paths.root,
          row2ReprovisionedThenEdited,
          planOnlyRunner,
        ),
      ).toBe("linuxgsm");

      // Row 3: provisioned on branch, back on main before PR merged (no workflow/compose on HEAD yet,
      // different provisionedPlanSha256), then edited -> allowed!
      const row3UnmergedPrThenEdited = DeployPlanSchema.parse({
        ...nativeV1,
        app: { ...nativeV1.app, memoryMb: nativeV1.app.memoryMb + 2048 },
        deployment: {
          ...nativeV1.deployment,
          provisionedPlanSha256: "b".repeat(64),
          provisionedBy: "0.2.18",
          ...runtimeField,
        },
      });
      expect(
        await detectDeployedGameRuntime(deps.paths.root, row3UnmergedPrThenEdited, planOnlyRunner),
      ).toBe("linuxgsm");
    }

    // Row 4 (round-3 finding 1): unmigrated switch committed to HEAD without `deployment.gameRuntime`
    // and without deploy files (HEAD's own `provisionedPlanSha256` does not match HEAD) ->
    // returns `"unknown"` and refuses with a hint to pull the merged deploy setup!
    const committedSwitchPlan = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: "a".repeat(64),
        provisionedBy: "0.2.17",
      },
    });
    const committedSwitchRunner = makeHeadRunner(serializeArtifact("plan", committedSwitchPlan));
    expect(
      await detectDeployedGameRuntime(deps.paths.root, committedSwitchPlan, committedSwitchRunner),
    ).toBe("unknown");
    let committedSwitchErr: unknown;
    try {
      await requireNoUnmigratedRuntimeSwitch(
        { paths: deps.paths, runner: committedSwitchRunner },
        committedSwitchPlan,
        "opscrew provision",
      );
    } catch (err) {
      committedSwitchErr = err;
    }
    expect(committedSwitchErr).toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringMatching(/git pull.*merged deploy setup/i),
    });

    // Stale HEAD after native -> Docker `--finish` (`deployment.gameRuntime: "docker"` recorded):
    // guard trusts `deployment.gameRuntime` alone and ignores stale native HEAD -> refuses!
    const workingAfterNativeToDockerFinish = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        gameRuntime: "docker",
      },
    });
    expect(
      await detectDeployedGameRuntime(
        deps.paths.root,
        workingAfterNativeToDockerFinish,
        nativeHeadRunner,
      ),
    ).toBe("docker");
    let dockerSwitchErr: unknown;
    try {
      await requireNoUnmigratedRuntimeSwitch(
        { paths: deps.paths, runner: nativeHeadRunner },
        workingAfterNativeToDockerFinish,
        "opscrew provision",
      );
    } catch (err) {
      dockerSwitchErr = err;
    }
    expect(dockerSwitchErr).toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringMatching(/opscrew game migrate.*commit opscrew\/plan\.yaml|git pull/i),
    });

    // Stale HEAD after Docker -> native `--finish` (`deployment.gameRuntime: "linuxgsm"` recorded
    // before committing `plan.yaml`): guard trusts `deployment.gameRuntime` alone -> allows!
    const dockerHeadRunner = makeHeadRunner(
      serializeArtifact(
        "plan",
        DeployPlanSchema.parse({ ...plan, gameServer: { runtime: "docker" } }),
      ),
      "name: Deploy\njobs:\n  deploy:\n    steps:\n      - run: docker compose up -d app\n",
      "services:\n  app:\n    image: example:latest\n",
    );
    const workingAfterDockerToNativeFinish = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, memoryMb: plan.app.memoryMb + 512 },
      deployment: {
        ...plan.deployment,
        gameRuntime: "linuxgsm",
      },
    });
    expect(
      await detectDeployedGameRuntime(
        deps.paths.root,
        workingAfterDockerToNativeFinish,
        dockerHeadRunner,
      ),
    ).toBe("linuxgsm");

    // Unknown runtime refusal hint names committing plan.yaml or git pull.
    await rm(join(deps.paths.root, plan.cicd.workflowPath), { force: true });
    await rm(join(deps.paths.root, "opscrew", "runtime", "compose.yaml"), { force: true });
    let unknownErr: unknown;
    try {
      await requireNoUnmigratedRuntimeSwitch(deps, plan, "opscrew provision");
    } catch (err) {
      unknownErr = err;
    }
    expect(unknownErr).toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringMatching(/commit opscrew\/plan\.yaml.*git pull/i),
    });
  });

  it("refuses app control, maintenance, snapshots, cloudflare move, and rollback (including --resume) on an unmigrated Docker->native switch, while allowing destroy (issue #632)", async () => {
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

    // 6. `destroy` is NOT blocked by an unmigrated switch (removing a deployment cannot start a
    //    second game; re-review finding 4). It skips the switch guard and reaches destroy's own
    //    preconditions (missing tfstate here) rather than refusing with game migrate.
    await expect(
      runDestroy(deps, { services: { engine: failIfCalled("destroy engine") } }),
    ).rejects.toThrow(/infrastructure state.*is not on this computer/i);

    // 7. `destroy` STILL refuses a recorded migration, with a hint explaining what to do when
    //    the server no longer exists or cannot be reached (re-review finding 4).
    const withRecorded = DeployPlanSchema.parse({
      ...plan,
      gameServer: {
        ...plan.gameServer,
        migration: {
          id: "m-20261226-abcd12",
          startedAt: "2026-12-26T00:00:00.000Z",
          step: "cut-over",
          from: { runtime: "docker", workers: [] },
        },
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, withRecorded);
    let destroyMigrationErr: unknown;
    try {
      await runDestroy(deps, {
        services: { engine: failIfCalled("destroy engine with migration") },
      });
    } catch (err) {
      destroyMigrationErr = err;
    }
    expect(destroyMigrationErr).toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringMatching(
        /server no longer exists.*remove `gameServer\.migration` from opscrew\/plan\.yaml/i,
      ),
    });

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

  it("refuses unmigrated native->Docker switches (with and without gameRuntime, merged and unmerged), gives the way-out when committed in HEAD, and keeps always-Docker and non-game apps passing (#632)", async () => {
    const base = testPlan({ deployed: true });
    const nativePlan = (gameRuntime?: "linuxgsm" | "docker") =>
      DeployPlanSchema.parse({
        ...unmigratedNativePlan("0.2.18"),
        deployment: {
          ...unmigratedNativePlan("0.2.18").deployment,
          ...(gameRuntime !== undefined ? { gameRuntime } : {}),
        },
      });
    const dockerGamePlan = (gameRuntime?: "linuxgsm" | "docker") =>
      DeployPlanSchema.parse({
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: {
          runtime: "docker",
          agent: {
            enabled: true,
            appDataPath: "/data",
            console: "linuxgsm",
            allowedActions: ["status", "restart"],
          },
        },
        deployment: {
          ...base.deployment,
          ...(gameRuntime !== undefined ? { gameRuntime } : {}),
        },
      });
    const makeHeadRunner = (planYaml: string, workflow?: string, compose?: string) => ({
      run: async (_cmd: string, args: readonly string[]) => {
        if (args[0] !== "show") return { exitCode: 128, stdout: "", stderr: "not found" };
        if (args[1]?.endsWith("plan.yaml")) return { exitCode: 0, stdout: planYaml, stderr: "" };
        if (workflow !== undefined && args[1]?.endsWith(base.cicd.workflowPath)) {
          return { exitCode: 0, stdout: workflow, stderr: "" };
        }
        if (compose !== undefined && args[1]?.endsWith("compose.yaml")) {
          return { exitCode: 0, stdout: compose, stderr: "" };
        }
        return { exitCode: 128, stdout: "", stderr: "not found" };
      },
    });
    const nativeWorkflowText = `name: Deploy\njobs:\n  deploy:\n    steps:\n      - run: systemctl is-active opscrew-gamesrv-${base.app.name}.service\n`;
    const nativeComposeText =
      "# LinuxGSM runs under systemd. Only separate supporting services belong in this file.\nservices: {}\n";
    const dockerWorkflowText =
      "name: Deploy\njobs:\n  deploy:\n    steps:\n      - run: docker compose up -d app\n";
    const dockerComposeText = "services:\n  app:\n    image: ghcr.io/acme/game:latest\n";

    const deps = await createTestPhaseDeps({ version: "0.2.18" });
    await rm(deps.paths.stateDir, { recursive: true, force: true });

    // 1. Non-game app passes unchanged (even if arbitrary files exist on disk).
    const nonGamePlan = DeployPlanSchema.parse({
      ...base,
      gameServer: undefined,
      deployment: { ...base.deployment, gameRuntime: undefined },
    });
    await expect(
      requireNoUnmigratedRuntimeSwitch(deps, nonGamePlan, "opscrew provision"),
    ).resolves.toBeUndefined();

    // 2. Always-Docker game passes unchanged:
    //    (a) WITH deployment.gameRuntime: "docker" (even with stale native HEAD)
    const alwaysDockerWithField = dockerGamePlan("docker");
    const staleNativeHeadRunner = makeHeadRunner(
      serializeArtifact("plan", nativePlan("linuxgsm")),
      nativeWorkflowText,
      nativeComposeText,
    );
    expect(
      await detectDeployedGameRuntime(
        deps.paths.root,
        alwaysDockerWithField,
        staleNativeHeadRunner,
      ),
    ).toBe("docker");
    await expect(
      requireNoUnmigratedRuntimeSwitch(
        { paths: deps.paths, runner: staleNativeHeadRunner },
        alwaysDockerWithField,
        "opscrew provision",
      ),
    ).resolves.toBeUndefined();

    //    (b) WITHOUT deployment.gameRuntime (0.2.17): asLastProvisioned, Docker HEAD, Docker files,
    //        AND edited plan with no files / no git at all (no false positive!).
    const alwaysDockerLegacy = dockerGamePlan();
    const provisionedDockerLegacy = DeployPlanSchema.parse({
      ...alwaysDockerLegacy,
      deployment: {
        ...alwaysDockerLegacy.deployment,
        provisionedPlanSha256: provisionedPlanSha256(alwaysDockerLegacy, "0.2.17"),
        provisionedBy: "0.2.17",
      },
    });
    expect(await detectDeployedGameRuntime(deps.paths.root, provisionedDockerLegacy)).toBe(
      "docker",
    );
    await expect(
      requireNoUnmigratedRuntimeSwitch(deps, provisionedDockerLegacy, "opscrew provision"),
    ).resolves.toBeUndefined();

    const editedDockerLegacy = DeployPlanSchema.parse({
      ...alwaysDockerLegacy,
      app: { ...alwaysDockerLegacy.app, memoryMb: alwaysDockerLegacy.app.memoryMb + 512 },
    });
    // No files, no git runner -> detectDeployedGameRuntime is "unknown", guard STILL passes!
    expect(await detectDeployedGameRuntime(deps.paths.root, editedDockerLegacy)).toBe("unknown");
    await expect(
      requireNoUnmigratedRuntimeSwitch(deps, editedDockerLegacy, "opscrew provision"),
    ).resolves.toBeUndefined();

    // 3. Native -> Docker WITH deployment.gameRuntime: "linuxgsm":
    //    (a) Unmerged (HEAD still native): refuses with normal `opscrew game migrate` hint.
    const switchedToDockerWithField = dockerGamePlan("linuxgsm");
    const nativeHeadRunner = makeHeadRunner(
      serializeArtifact("plan", nativePlan("linuxgsm")),
      nativeWorkflowText,
      nativeComposeText,
    );
    expect(
      await detectDeployedGameRuntime(deps.paths.root, switchedToDockerWithField, nativeHeadRunner),
    ).toBe("linuxgsm");
    const unmergedToDockerErr = await requireNoUnmigratedRuntimeSwitch(
      { paths: deps.paths, runner: nativeHeadRunner },
      switchedToDockerWithField,
      "opscrew provision",
    ).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(unmergedToDockerErr).toBeInstanceOf(OpsCrewError);
    expect(unmergedToDockerErr?.code).toBe("PHASE_PRECONDITION");
    expect(unmergedToDockerErr?.message).toMatch(
      /bare-metal LinuxGSM to Docker.*Nothing was changed/i,
    );
    expect(unmergedToDockerErr?.hint).toMatch(/Run `opscrew game migrate`/);
    expect(unmergedToDockerErr?.hint).not.toMatch(/already committed/i);

    //    (b) Merged (HEAD already switched to Docker): refuses with the way-out hint!
    const mergedToDockerHeadRunner = makeHeadRunner(
      serializeArtifact("plan", switchedToDockerWithField),
      nativeWorkflowText,
      nativeComposeText,
    );
    const mergedToDockerErr = await requireNoUnmigratedRuntimeSwitch(
      { paths: deps.paths, runner: mergedToDockerHeadRunner },
      switchedToDockerWithField,
      "opscrew provision",
    ).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(mergedToDockerErr).toBeInstanceOf(OpsCrewError);
    expect(mergedToDockerErr?.code).toBe("PHASE_PRECONDITION");
    expect(mergedToDockerErr?.hint).toMatch(
      /already committed.*game\.runtime:\s*linuxgsm.*opscrew design.*merge.*docker.*opscrew game migrate.*before merging/i,
    );

    //    (c) Also refused through `runProvision` itself (zero engine calls)!
    await writeArtifact("plan", deps.paths.files.plan, switchedToDockerWithField);
    await writeArchitecture(deps.paths.files.architecture, switchedToDockerWithField.app.name);
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    const provisionMergedErr = await runProvision(
      { ...deps, runner: mergedToDockerHeadRunner as never },
      { services: { engine: failIfCalled("provision engine"), remote: failIfCalled("remote") } },
    ).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(provisionMergedErr).toBeInstanceOf(OpsCrewError);
    expect(provisionMergedErr?.code).toBe("PHASE_PRECONDITION");
    expect(provisionMergedErr?.hint).toMatch(
      /game\.runtime:\s*linuxgsm.*opscrew design.*merge.*opscrew game migrate.*before merging/i,
    );

    // 4. Native -> Docker WITHOUT deployment.gameRuntime (0.2.17):
    //    (a) Unmerged: HEAD is a provisioned native plan (`asLastProvisioned` holds) -> refuses!
    const provisionedNativeLegacy = (() => {
      const p = nativePlan();
      return DeployPlanSchema.parse({
        ...p,
        deployment: {
          ...p.deployment,
          provisionedPlanSha256: provisionedPlanSha256(p, "0.2.17"),
          provisionedBy: "0.2.17",
        },
      });
    })();
    const legacyNativeHeadRunner = makeHeadRunner(
      serializeArtifact("plan", provisionedNativeLegacy),
    );
    expect(
      await detectDeployedGameRuntime(deps.paths.root, alwaysDockerLegacy, legacyNativeHeadRunner),
    ).toBe("linuxgsm");
    await expectUnmigratedRefusal(() =>
      requireNoUnmigratedRuntimeSwitch(
        { paths: deps.paths, runner: legacyNativeHeadRunner },
        alwaysDockerLegacy,
        "opscrew provision",
      ),
    );

    //    (b) Reverting a 0.2.17 Docker game whose merged switch to native was never provisioned
    //        (unprovisioned native HEAD + Docker Compose/workflow files) -> passes!
    const unprovisionedNativeHeadWithDockerFiles = makeHeadRunner(
      serializeArtifact("plan", nativePlan()),
      dockerWorkflowText,
      dockerComposeText,
    );
    expect(
      await detectDeployedGameRuntime(
        deps.paths.root,
        alwaysDockerLegacy,
        unprovisionedNativeHeadWithDockerFiles,
      ),
    ).toBe("docker");
    await expect(
      requireNoUnmigratedRuntimeSwitch(
        { paths: deps.paths, runner: unprovisionedNativeHeadWithDockerFiles },
        alwaysDockerLegacy,
        "opscrew provision",
      ),
    ).resolves.toBeUndefined();

    //    (c) Merged: HEAD is Docker (not asLastProvisioned), committed native workflow/compose -> refuses with way-out!
    const legacyMergedToDockerRunner = makeHeadRunner(
      serializeArtifact("plan", alwaysDockerLegacy),
      nativeWorkflowText,
      nativeComposeText,
    );
    expect(
      await detectDeployedGameRuntime(
        deps.paths.root,
        alwaysDockerLegacy,
        legacyMergedToDockerRunner,
      ),
    ).toBe("linuxgsm");
    const legacyMergedToDockerErr = await requireNoUnmigratedRuntimeSwitch(
      { paths: deps.paths, runner: legacyMergedToDockerRunner },
      alwaysDockerLegacy,
      "opscrew provision",
    ).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(legacyMergedToDockerErr).toBeInstanceOf(OpsCrewError);
    expect(legacyMergedToDockerErr?.hint).toMatch(
      /already committed.*game\.runtime:\s*linuxgsm.*opscrew design.*merge.*docker.*opscrew game migrate.*before merging/i,
    );

    // 5. Docker -> native merged (both WITH and WITHOUT deployment.gameRuntime) gives the way-out hint!
    const switchedToNativeWithField = nativePlan("docker");
    const mergedToNativeWithFieldRunner = makeHeadRunner(
      serializeArtifact("plan", switchedToNativeWithField),
      dockerWorkflowText,
      dockerComposeText,
    );
    const mergedToNativeErr = await requireNoUnmigratedRuntimeSwitch(
      { paths: deps.paths, runner: mergedToNativeWithFieldRunner },
      switchedToNativeWithField,
      "opscrew provision",
    ).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(mergedToNativeErr).toBeInstanceOf(OpsCrewError);
    expect(mergedToNativeErr?.hint).toMatch(
      /already committed.*game\.runtime:\s*docker.*opscrew design.*merge.*linuxgsm.*opscrew game migrate.*before merging/i,
    );

    const switchedToNativeLegacy = nativePlan();
    const mergedToNativeLegacyRunner = makeHeadRunner(
      serializeArtifact("plan", switchedToNativeLegacy),
      dockerWorkflowText,
      dockerComposeText,
    );
    const mergedToNativeLegacyErr = await requireNoUnmigratedRuntimeSwitch(
      { paths: deps.paths, runner: mergedToNativeLegacyRunner },
      switchedToNativeLegacy,
      "opscrew provision",
    ).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(mergedToNativeLegacyErr).toBeInstanceOf(OpsCrewError);
    expect(mergedToNativeLegacyErr?.hint).toMatch(
      /already committed.*game\.runtime:\s*docker.*opscrew design.*merge.*linuxgsm.*opscrew game migrate.*before merging/i,
    );

    // 6. Removing the entire `gameServer` block from a native game's plan passes (both WITH
    //    `deployment.gameRuntime: "linuxgsm"` and WITHOUT it) so `provision` can remove the game.
    for (const runtimeField of [{ gameRuntime: "linuxgsm" as const }, { gameRuntime: undefined }]) {
      const removedGameServerPlan = DeployPlanSchema.parse({
        ...base,
        gameServer: undefined,
        deployment: { ...base.deployment, ...runtimeField },
      });
      await expect(
        requireNoUnmigratedRuntimeSwitch(
          { paths: deps.paths, runner: nativeHeadRunner },
          removedGameServerPlan,
          "opscrew provision",
        ),
      ).resolves.toBeUndefined();
    }
  });
});
