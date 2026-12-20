import { writeFile } from "node:fs/promises";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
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
} from "./plans";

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

  it("refuses clearly when the source plan on the deploy branch is invalid YAML", async () => {
    const { native } = await designGamePlanPair("vhserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, native);
    const github = new FakeMigrationGitHub();
    github.setFile(native.cicd.branch, "opscrew/plan.yaml", "schemaVersion: 999\n");

    await expect(
      loadMigrationPlans(deps, { github, owner: "acme", repo: "valheim-server" }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/not a valid OpsCrew plan/i),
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

  it("flags memory changes in memoryChangedPlanPair as disallowed non-runtime changes", async () => {
    const { docker, native } = await memoryChangedPlanPair("armarserver");
    expect(nonRuntimePlanDiff(docker, native)).toContain("app.memoryMb");
  });

  it("flags gameServer.agent.allowedActions changes as disallowed non-runtime changes", async () => {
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
});
