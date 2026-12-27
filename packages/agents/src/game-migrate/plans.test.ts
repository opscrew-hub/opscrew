import { writeFile } from "node:fs/promises";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import {
  designGamePlanPair,
  FakeMigrationGitHub,
  memoryChangedPlanPair,
} from "./__fixtures__/plans";
import {
  dockerServicesMountingGameData,
  loadMigrationPlans,
  nonRuntimePlanDiff,
  RUNTIME_FIELDS,
  rebaseAgentDataPath,
  rebaseWritableConfigEntry,
} from "./plans";
import { withRconVariable } from "./rcon-commands";

describe("game-migrate plans & RUNTIME_FIELDS (T9209, D1, FR-9210)", () => {
  it("reads the source plan from the deploy branch on fake GitHub and the destination from the working copy", async () => {
    const { docker, native } = await designGamePlanPair("armarserver", {
      direction: "docker-to-native",
    });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, native);

    const github = new FakeMigrationGitHub();
    github.setPlan(native.cicd.branch, "opscrew/plan.yaml", docker);

    const loaded = await loadMigrationPlans(deps, {
      github,
      owner: "acme",
      repo: "reforger-server",
    });

    expect(loaded.source.gameServer?.runtime).toBe("docker");
    expect(loaded.destination.gameServer?.runtime).toBe("linuxgsm");
    expect(loaded.branch).toBe(native.cicd.branch);
    expect(loaded.planRelPath).toBe("opscrew/plan.yaml");
    expect(github.reads).toEqual([
      {
        owner: "acme",
        repo: "reforger-server",
        path: "opscrew/plan.yaml",
        ref: native.cicd.branch,
      },
    ]);
    expect(github.writes).toEqual([]);
  });

  it("refuses clearly when the source plan is missing from the deploy branch", async () => {
    const { native } = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, native);
    const github = new FakeMigrationGitHub();

    await expect(
      loadMigrationPlans(deps, { github, owner: "acme", repo: "reforger-server" }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/opscrew\/plan\.yaml.*deploy branch/i),
      hint: expect.stringMatching(/provision|push|commit/i),
    });
  });

  it("refuses clearly when the source plan on the deploy branch is invalid YAML without leaking raw values", async () => {
    const { native } = await designGamePlanPair("vhserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, native);
    const github = new FakeMigrationGitHub();
    const rawSentinel = "SECRET_YAML_VALUE_9209";
    github.setFile(native.cicd.branch, "opscrew/plan.yaml", `schemaVersion: "${rawSentinel}"\n`);

    await expect(
      loadMigrationPlans(deps, { github, owner: "acme", repo: "valheim-server" }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe("PHASE_PRECONDITION");
      expect(err.message).toMatch(/not a valid OpsCrew plan \(schemaVersion:/i);
      expect(err.message).not.toContain(rawSentinel);
      return true;
    });
  });

  it.each([
    ["armarserver", "docker-to-native"],
    ["armarserver", "native-to-docker"],
    ["vhserver", "docker-to-native"],
    ["vhserver", "native-to-docker"],
  ] as const)(
    "RUNTIME_FIELDS covers every field that changes when design switches runtimes (%s, %s)",
    async (gameId, direction) => {
      const pair = await designGamePlanPair(gameId, { direction });
      const source = direction === "docker-to-native" ? pair.docker : pair.native;
      const destination = direction === "docker-to-native" ? pair.native : pair.docker;

      // Must report zero non-runtime diffs when RUNTIME_FIELDS is complete.
      expect(nonRuntimePlanDiff(source, destination)).toEqual([]);

      // Negative proof: omitting any field that actually changed between the two designed plans
      // causes nonRuntimePlanDiff to fail (report that field).
      const allDiffsWithoutStrip = nonRuntimePlanDiff(source, destination, []);
      expect(allDiffsWithoutStrip.length).toBeGreaterThan(0);

      for (const field of RUNTIME_FIELDS) {
        const actuallyChanged = allDiffsWithoutStrip.some(
          (path) => path === field || path.startsWith(`${field}.`),
        );
        if (!actuallyChanged) continue;
        const withoutField = RUNTIME_FIELDS.filter((f) => f !== field);
        const remaining = nonRuntimePlanDiff(source, destination, withoutField);
        expect(remaining.length).toBeGreaterThan(0);
      }
    },
  );

  it("takes a Docker plan's rcon.commands as part of the move to bare metal, and rebuilds its password variable (#666)", async () => {
    const { docker, native } = await designGamePlanPair("armarserver");
    const variable = { name: "RCON_PASSWORD", secret: true, source: "generated" as const };
    const withRcon = (plan: DeployPlan, rcon: object, env = [...plan.app.env, variable]) =>
      DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, env },
        gameServer: { ...plan.gameServer, agent: { ...plan.gameServer?.agent, rcon } },
      });
    const own = { port: 27015, passwordVar: "RCON_PASSWORD" };
    const source = withRcon(docker, { ...own, commands: true });
    expect(nonRuntimePlanDiff(source, native)).toEqual([]);
    // A native plan that still has the variable is no other change either.
    const kept = DeployPlanSchema.parse({ ...native, app: { ...native.app, env: source.app.env } });
    expect(nonRuntimePlanDiff(source, kept)).toEqual([]);
    expect(withRconVariable(native.app, source.gameServer?.agent).env).toEqual(source.app.env);
    expect(withRconVariable(kept.app, source.gameServer?.agent)).toBe(kept.app);
    expect(withRconVariable(native.app, docker.gameServer?.agent)).toBe(native.app);

    // With a dialect, only commands goes; any other difference is still one.
    const dialect = { ...own, protocol: "bercon", dialect: "arma-reforger" };
    const both = withRcon(docker, { ...dialect, commands: true });
    expect(nonRuntimePlanDiff(both, withRcon(native, dialect))).toEqual([]);
    expect(nonRuntimePlanDiff(both, withRcon(native, { ...dialect, port: 27016 }))).toEqual([
      "gameServer.agent.rcon.port",
    ]);
    expect(nonRuntimePlanDiff(both, native)).toContain("gameServer.agent.rcon");
    // zeroId is Docker's too: a native game's own entry says how it answers.
    const zeroId = withRcon(docker, { ...own, protocol: "source", commands: true, zeroId: true });
    expect(nonRuntimePlanDiff(zeroId, native)).toEqual([]);
    const withoutCommands = {
      ...source,
      gameServer: {
        ...source.gameServer,
        agent: { ...source.gameServer?.agent, rcon: { ...own, zeroId: true } },
      },
    } as DeployPlan;
    expect(nonRuntimePlanDiff(withoutCommands, native)).toContain("gameServer.agent.rcon");
    const nativeRcon = {
      ...kept,
      gameServer: { ...kept.gameServer, agent: { ...kept.gameServer?.agent, rcon: own } },
    } as DeployPlan;
    expect(nonRuntimePlanDiff(withoutCommands, nativeRcon)).toEqual([]);

    // Turning it on isn't part of a move to Docker.
    expect(nonRuntimePlanDiff(native, source)).toContain("gameServer.agent.rcon");
  });

  it("flags memory changes in memoryChangedPlanPair as disallowed non-runtime changes", async () => {
    const { docker, native } = await memoryChangedPlanPair("armarserver");
    expect(nonRuntimePlanDiff(docker, native)).toContain("app.memoryMb");
  });

  it("flags gameServer.agent.allowedActions, query.port, backupLimits, and dataDir changes as disallowed non-runtime changes", async () => {
    const { docker, native } = await designGamePlanPair("armarserver", {
      direction: "docker-to-native",
    });
    const baseAgent = native.gameServer?.agent;
    if (baseAgent === undefined) throw new Error("expected agent in fixture");

    const widened = DeployPlanSchema.parse({
      ...native,
      gameServer: {
        ...native.gameServer,
        agent: {
          ...baseAgent,
          allowedActions: ["status", "start", "stop", "restart", "world-backup", "console-stream"],
        },
      },
    });
    expect(nonRuntimePlanDiff(docker, widened)).toContain("gameServer.agent.allowedActions");

    const changedQuery = DeployPlanSchema.parse({
      ...native,
      gameServer: {
        ...native.gameServer,
        agent: {
          ...baseAgent,
          query: { protocol: "a2s", port: 27015 },
        },
      },
    });
    expect(nonRuntimePlanDiff(docker, changedQuery)).toContain("gameServer.agent.query.port");

    const changedBackupLimits = DeployPlanSchema.parse({
      ...native,
      gameServer: {
        ...native.gameServer,
        agent: {
          ...baseAgent,
          backupLimits: { dir: "world-backups", maxCount: 25, minFreeDiskMb: 1024 },
        },
      },
    });
    expect(nonRuntimePlanDiff(docker, changedBackupLimits)).toContain(
      "gameServer.agent.backupLimits.maxCount",
    );

    const changedDataDir = DeployPlanSchema.parse({
      ...native,
      gameServer: {
        ...native.gameServer,
        agent: {
          ...baseAgent,
          dataDir: "custom-data",
        },
      },
    });
    expect(nonRuntimePlanDiff(docker, changedDataDir)).toContain("gameServer.agent.dataDir");

    // B5: pure `serverfiles/` rebase on worldDir & buildMarkerPath passes; changing them is refused.
    const changedWorldDir = DeployPlanSchema.parse({
      ...native,
      gameServer: {
        ...native.gameServer,
        agent: {
          ...baseAgent,
          worldDir: "other-profile",
        },
      },
    });
    expect(nonRuntimePlanDiff(docker, changedWorldDir)).toContain("gameServer.agent.worldDir");

    const dockerWithUpdate = DeployPlanSchema.parse({
      ...docker,
      gameServer: {
        ...docker.gameServer,
        agent: {
          ...docker.gameServer?.agent,
          enabled: true,
          dataDir: "data",
          appDataPath: "/data",
          console: "linuxgsm",
          allowedActions: ["status", "start", "stop", "restart", "world-backup", "game-update"],
          worldDir: "serverfiles/profile",
          backupLimits: { dir: "world-backups", maxCount: 10, minFreeDiskMb: 1024 },
          updateLimits: {
            minIntervalSeconds: 300,
            requireBackupFirst: true,
            buildMarkerPath: "serverfiles/build.txt",
          },
          query: { protocol: "a2s", port: 17777 },
        },
      },
    });
    const nativeWithRebasedMarker = DeployPlanSchema.parse({
      ...native,
      gameServer: {
        ...native.gameServer,
        agent: {
          ...baseAgent,
          allowedActions: ["status", "start", "stop", "restart", "world-backup", "game-update"],
          worldDir: "profile",
          updateLimits: {
            minIntervalSeconds: 300,
            requireBackupFirst: true,
            buildMarkerPath: "build.txt",
          },
        },
      },
    });
    expect(nonRuntimePlanDiff(dockerWithUpdate, nativeWithRebasedMarker)).toEqual([]);

    const nativeWithChangedMarker = DeployPlanSchema.parse({
      ...nativeWithRebasedMarker,
      gameServer: {
        ...nativeWithRebasedMarker.gameServer,
        agent: {
          ...nativeWithRebasedMarker.gameServer?.agent,
          enabled: true,
          dataDir: "data",
          appDataPath: "/game-data",
          console: "linuxgsm",
          allowedActions: ["status", "start", "stop", "restart", "world-backup", "game-update"],
          worldDir: "profile",
          backupLimits: { dir: "world-backups", maxCount: 10, minFreeDiskMb: 1024 },
          updateLimits: {
            minIntervalSeconds: 300,
            requireBackupFirst: true,
            buildMarkerPath: "other-build.txt",
          },
          query: { protocol: "a2s", port: 17777 },
        },
      },
    });
    expect(nonRuntimePlanDiff(dockerWithUpdate, nativeWithChangedMarker)).toContain(
      "gameServer.agent.updateLimits.buildMarkerPath",
    );
  });

  it("compares a native root: home file with the same file of the Docker game (089, #565)", async () => {
    const { docker, native } = await designGamePlanPair("armarserver");
    const field = { pointer: "/MaxPlayers", type: "integer", min: 1, max: 64 };
    const withFile = (plan: typeof docker, entry: object) =>
      DeployPlanSchema.parse({
        ...plan,
        gameServer: {
          ...plan.gameServer,
          agent: {
            ...plan.gameServer?.agent,
            allowedActions: [...(plan.gameServer?.agent?.allowedActions ?? []), "config-edit"],
            writableConfigs: [{ format: "ini", fields: [field], ...entry }],
          },
        },
      });
    const path = "Zomboid/Server/pz.ini";
    const inDocker = withFile(docker, { path });
    expect(nonRuntimePlanDiff(inDocker, withFile(native, { path, root: "home" }))).toEqual([]);
    // Without root the native path is another file, in serverfiles.
    expect(nonRuntimePlanDiff(inDocker, withFile(native, { path }))).toContain(
      "gameServer.agent.writableConfigs",
    );
  });

  it("lists the Compose services mounting game-data/<dataDir> deterministically", async () => {
    const { docker } = await designGamePlanPair("armarserver");
    expect(dockerServicesMountingGameData(docker)).toEqual(["app", "opscrew-game-agent"]);

    const baseAgent = docker.gameServer?.agent;
    if (baseAgent === undefined) throw new Error("expected agent in fixture");
    const statusOnly = DeployPlanSchema.parse({
      ...docker,
      gameServer: {
        ...docker.gameServer,
        agent: {
          ...baseAgent,
          allowedActions: ["status", "start", "stop", "restart"],
        },
      },
    });
    expect(dockerServicesMountingGameData(statusOnly)).toEqual(["app"]);
  });

  it("reads destination plan directly from working copy without modifying it", async () => {
    const { docker, native } = await designGamePlanPair("vhserver", {
      direction: "native-to-docker",
    });
    const deps = await createTestPhaseDeps();
    await writeFile(
      deps.paths.files.plan,
      await (async () => {
        await writeArtifact("plan", deps.paths.files.plan, docker);
        const { readFile } = await import("node:fs/promises");
        return readFile(deps.paths.files.plan, "utf8");
      })(),
      "utf8",
    );
    const github = new FakeMigrationGitHub();
    github.setPlan(docker.cicd.branch, "opscrew/plan.yaml", native);

    const loaded = await loadMigrationPlans(deps, {
      github,
      owner: "acme",
      repo: "valheim-server",
    });
    expect(loaded.source.gameServer?.runtime).toBe("linuxgsm");
    expect(loaded.destination.gameServer?.runtime).toBe("docker");
  });

  it("allows processes.workers to differ across a runtime migration (issue #632 item 2)", async () => {
    expect(RUNTIME_FIELDS).toContain("processes.workers");
    const { docker, native } = await designGamePlanPair("armarserver");
    const dockerWithAgentWorker = DeployPlanSchema.parse({
      ...docker,
      processes: {
        ...docker.processes,
        workers: [
          {
            name: "agent",
            command: "node agent.mjs",
            source: "user",
            count: 1,
            single: false,
            stopGraceSeconds: 30,
            memoryMb: 128,
            enabled: true,
          },
        ],
      },
    });
    expect(nonRuntimePlanDiff(dockerWithAgentWorker, native)).toEqual([]);
    expect(nonRuntimePlanDiff(native, dockerWithAgentWorker)).toEqual([]);
  });

  it("rebases data paths and writableConfigs identically in both directions and rejects unmappable entries (issue #632 item 6)", () => {
    expect(rebaseAgentDataPath("serverfiles/worlds", "docker", "linuxgsm")).toBe("worlds");
    expect(rebaseAgentDataPath("worlds", "linuxgsm", "docker")).toBe("serverfiles/worlds");
    expect(rebaseAgentDataPath("saves/worlds", "docker", "linuxgsm")).toBeUndefined();
    expect(rebaseAgentDataPath("serverfiles", "docker", "linuxgsm")).toBeUndefined();

    expect(
      rebaseWritableConfigEntry(
        { path: "serverfiles/server.cfg", allowedKeys: ["hostname"] },
        "docker",
        "linuxgsm",
      ),
    ).toEqual({ path: "server.cfg", allowedKeys: ["hostname"] });
    expect(
      rebaseWritableConfigEntry(
        { path: "server.cfg", allowedKeys: ["hostname"] },
        "linuxgsm",
        "docker",
      ),
    ).toEqual({ path: "serverfiles/server.cfg", allowedKeys: ["hostname"] });
    expect(
      rebaseWritableConfigEntry(
        { path: "server.cfg", allowedKeys: ["hostname"] },
        "docker",
        "linuxgsm",
      ),
    ).toBeUndefined();

    const typedHome = {
      path: "custom.ini",
      format: "ini" as const,
      fields: [
        { pointer: "/S/K", type: "string" as const, access: "read-write" as const, maxLength: 64 },
      ],
    };
    const nativeHome = rebaseWritableConfigEntry(typedHome, "docker", "linuxgsm");
    expect(nativeHome).toEqual({ ...typedHome, root: "home" });
    if (nativeHome === undefined) throw new Error("Expected rebased nativeHome entry");
    expect(rebaseWritableConfigEntry(nativeHome, "linuxgsm", "docker")).toEqual(typedHome);
  });
});
