import { writeFile } from "node:fs/promises";
import {
  type DeployPlan,
  type GameMigration,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, euCatalog, makeRequirements, staticSpaFacts } from "../testing";
import { runDesign } from "./run";

const DOCKER_AGENT = {
  enabled: true,
  dataDir: "data",
  appDataPath: "/data",
  console: "linuxgsm" as const,
  allowedActions: ["status" as const, "start" as const, "stop" as const, "restart" as const],
  query: { protocol: "a2s" as const, port: 17777 },
};

const NATIVE_AGENT = {
  enabled: true,
  dataDir: "data",
  appDataPath: "/game-data",
  console: "linuxgsm" as const,
  allowedActions: ["status" as const, "start" as const, "stop" as const, "restart" as const],
  query: { protocol: "a2s" as const, port: 17777 },
};

const ARCHIVE = {
  sha256: "a".repeat(64),
  bytes: 2_097_152,
  files: 37,
};

const DOCKER_TO_NATIVE_STARTED: GameMigration = {
  id: "m-20261218-1a2b3c",
  startedAt: "2026-12-18T14:30:00Z",
  step: "started",
  from: {
    runtime: "docker",
    agent: DOCKER_AGENT,
  },
};

const DOCKER_TO_NATIVE_CUT_OVER: GameMigration = {
  ...DOCKER_TO_NATIVE_STARTED,
  step: "cut-over",
  archive: ARCHIVE,
};

const NATIVE_TO_DOCKER_STARTED: GameMigration = {
  id: "m-20261218-4d5e6f",
  startedAt: "2026-12-18T15:00:00Z",
  step: "started",
  from: {
    runtime: "linuxgsm",
    linuxgsm: { serverScript: "vhserver" },
    agent: NATIVE_AGENT,
  },
};

const NATIVE_TO_DOCKER_CUT_OVER: GameMigration = {
  ...NATIVE_TO_DOCKER_STARTED,
  step: "cut-over",
  archive: ARCHIVE,
};

async function setupProject() {
  const deps = await createTestPhaseDeps();
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-18T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: staticSpaFacts(),
    summary: "A test game server app.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({ provider: "hetzner" }),
  );
  return deps;
}

describe("design with gameServer.migration (feature 092, FR-9202)", () => {
  it("never writes gameServer.migration on a fresh design (native or Docker)", async () => {
    const nativeDeps = await setupProject();
    await writeFile(
      nativeDeps.paths.files.declared,
      [
        "schemaVersion: 1",
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm: { serverScript: armarserver }",
        "  console: linuxgsm",
        "  agent:",
        "    enabled: true",
        "    allowedActions: [status, start, stop, restart]",
        "    query: { protocol: a2s, port: 17777 }",
        "",
      ].join("\n"),
      "utf8",
    );
    const nativeResult = await runDesign(nativeDeps, { catalog: euCatalog() });
    expect(nativeResult.plan.gameServer?.migration).toBeUndefined();
    const nativeSaved = await readArtifact("plan", nativeDeps.paths.files.plan);
    expect(nativeSaved.gameServer?.migration).toBeUndefined();

    const dockerDeps = await setupProject();
    const dockerFirst = await runDesign(dockerDeps, { catalog: euCatalog() });
    expect(dockerFirst.plan.gameServer?.migration).toBeUndefined();
    await writeArtifact("plan", dockerDeps.paths.files.plan, {
      ...dockerFirst.plan,
      deploy: { ...dockerFirst.plan.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker", agent: DOCKER_AGENT },
    });
    const dockerSecond = await runDesign(dockerDeps, { catalog: euCatalog() });
    expect(dockerSecond.plan.gameServer?.migration).toBeUndefined();
    const dockerSaved = await readArtifact("plan", dockerDeps.paths.files.plan);
    expect(dockerSaved.gameServer?.migration).toBeUndefined();
  });

  it.each([
    [
      "docker -> linuxgsm at started",
      {
        runtime: "linuxgsm" as const,
        linuxgsm: { serverScript: "armarserver" },
        agent: NATIVE_AGENT,
        migration: DOCKER_TO_NATIVE_STARTED,
      },
    ],
    [
      "docker -> linuxgsm at cut-over with archive",
      {
        runtime: "linuxgsm" as const,
        linuxgsm: { serverScript: "armarserver" },
        agent: NATIVE_AGENT,
        migration: DOCKER_TO_NATIVE_CUT_OVER,
      },
    ],
    [
      "linuxgsm -> docker at started",
      {
        runtime: "docker" as const,
        agent: DOCKER_AGENT,
        migration: NATIVE_TO_DOCKER_STARTED,
      },
    ],
    [
      "linuxgsm -> docker at cut-over with archive",
      {
        runtime: "docker" as const,
        agent: DOCKER_AGENT,
        migration: NATIVE_TO_DOCKER_CUT_OVER,
      },
    ],
  ])(
    "keeps an existing migration as it is without declared.yaml (%s)",
    async (_label, gameServer) => {
      const deps = await setupProject();
      const first = await runDesign(deps, { catalog: euCatalog() });
      const withMigration: DeployPlan = {
        ...first.plan,
        deploy: { ...first.plan.deploy, strategy: "recreate" },
        gameServer,
      };
      await writeArtifact("plan", deps.paths.files.plan, withMigration);

      const again = await runDesign(deps, { catalog: euCatalog() });
      expect(again.plan.gameServer?.migration).toEqual(gameServer.migration);
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.gameServer?.migration).toEqual(gameServer.migration);
    },
  );

  it.each([
    [
      "docker -> linuxgsm with declared.yaml game section",
      [
        "schemaVersion: 1",
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm: { serverScript: armarserver }",
        "  console: linuxgsm",
        "",
      ].join("\n"),
      {
        runtime: "linuxgsm" as const,
        linuxgsm: { serverScript: "armarserver" },
        agent: NATIVE_AGENT,
        migration: DOCKER_TO_NATIVE_CUT_OVER,
      },
    ],
    [
      "linuxgsm -> docker with declared.yaml game section",
      ["schemaVersion: 1", "game:", "  runtime: docker", "  console: linuxgsm", ""].join("\n"),
      {
        runtime: "docker" as const,
        agent: DOCKER_AGENT,
        migration: NATIVE_TO_DOCKER_STARTED,
      },
    ],
  ])(
    "keeps an existing migration as it is when declared.yaml declares game (%s)",
    async (_label, declaredYaml, gameServer) => {
      const deps = await setupProject();
      const first = await runDesign(deps, { catalog: euCatalog() });
      await writeArtifact("plan", deps.paths.files.plan, {
        ...first.plan,
        deploy: { ...first.plan.deploy, strategy: "recreate" },
        gameServer,
      });
      await writeFile(deps.paths.files.declared, declaredYaml, "utf8");

      const again = await runDesign(deps, { catalog: euCatalog() });
      expect(again.plan.gameServer?.migration).toEqual(gameServer.migration);
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.gameServer?.migration).toEqual(gameServer.migration);
    },
  );

  it("refuses a declared runtime switch back to migration.from.runtime without changing plan.yaml", async () => {
    const deps = await setupProject();
    const first = await runDesign(deps, { catalog: euCatalog() });
    const withMigration: DeployPlan = {
      ...first.plan,
      deploy: { ...first.plan.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: NATIVE_AGENT,
        migration: DOCKER_TO_NATIVE_STARTED,
      },
    };
    await writeArtifact("plan", deps.paths.files.plan, withMigration);
    await writeFile(
      deps.paths.files.declared,
      ["schemaVersion: 1", "game:", "  runtime: docker", "  console: linuxgsm", ""].join("\n"),
      "utf8",
    );

    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(
        /gameServer\.migration\.from\.runtime.*plan\.yaml was not changed/,
      ),
    });
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.gameServer?.runtime).toBe("linuxgsm");
    expect(saved.gameServer?.migration).toEqual(DOCKER_TO_NATIVE_STARTED);
  });
});
