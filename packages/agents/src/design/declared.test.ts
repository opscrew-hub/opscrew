import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exists, OpsCrewError, registerBundledManagedProvider } from "@opscrew/core";
import { materializeFixture } from "@opscrew/core/testing";
import {
  DeployPlanSchema,
  isCloudTarget,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAnalyze } from "../analyze";
import { loadAwsPlugin } from "../aws/loader";
import { loadAzurePlugin } from "../azure/loader";
import { evaluateGameMigrationPlanRefusals } from "../game-migrate";
import { loadGcpPlugin } from "../gcp/loader";
import { sqliteVariableValue } from "../shared";
import { createTestPhaseDeps, euCatalog, makeFacts, makeRequirements } from "../testing";
import { runDesign } from "./run";

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));

async function setupFixture(
  example: string,
  requirements: Requirements = makeRequirements({
    provider: "hetzner",
    region: "eu-central",
    budgetMonthly: { amount: 40, currency: "EUR" },
  }),
) {
  const root = await mkdtemp(join(tmpdir(), `opscrew-design-declared-${example}-`));
  await materializeFixture(join(examples, example), root);
  const deps = await createTestPhaseDeps({ root });
  await runAnalyze(deps, { ai: false });
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  return { root, deps };
}

async function setupFacts(facts: ProjectFacts, requirements: Requirements) {
  const root = await mkdtemp(join(tmpdir(), "opscrew-design-declared-facts-"));
  const deps = await createTestPhaseDeps({ root });
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T12:00:00.000Z",
    generator: { tool: "opscrew", version: "0.2.13" },
    facts,
    summary: "Test app",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  return { root, deps };
}

async function writeDeclared(path: string, yaml: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, yaml, "utf8");
}

describe("runDesign with opscrew/declared.yaml (066 T6604)", () => {
  it("applies every declared field over detection, suppresses health/port code changes, prints overrides, and re-designs idempotently (US1 S1, S3, SC-6601, SC-6603)", async () => {
    const { root, deps } = await setupFixture("express-api");
    // Add a Dockerfile exposing 3000 so detection finds port 3000 and Dockerfile.
    await writeFile(
      join(root, "Dockerfile"),
      'FROM node:22-alpine\nWORKDIR /app\nEXPOSE 3000\nCMD ["node", "index.js"]\n',
      "utf8",
    );
    await writeFile(join(root, ".env.example"), "API_SECRET=changeme\nLOG_LEVEL=info\n", "utf8");
    await runAnalyze(deps, { ai: false });

    await writeDeclared(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "app:",
        "  port: 8080",
        "  healthPath: /healthz",
        "  buildContext: .",
        "  dockerfile: Dockerfile.prod",
        "  releaseCommand: npm run migrate",
        "  memoryMb: 768",
        "  maxBodyMb: 50",
        "  env:",
        "    - name: API_SECRET",
        "      secret: false",
        "    - name: LOG_LEVEL",
        "      secret: true",
        "      optional: false",
        "    - name: PUBLIC_TAG",
        "      optional: true",
        "      buildArg: true",
        "  build:",
        "    builder: railpack",
        "    runtime:",
        "      language: node",
        "      version: '22'",
        "    probe: bash",
        "processes:",
        "  workers:",
        "    - name: mailer",
        "      command: node dist/mailer.js",
        "      memoryMb: 256",
        "  cron:",
        "    - name: cleanup",
        "      schedule: '@daily'",
        "      command: node dist/cleanup.js",
        "services:",
        "  - kind: postgres",
        "    memoryMb: 512",
        "  - kind: valkey",
        "    name: cache",
        "    options:",
        "      mode: cache",
        "storage:",
        "  files:",
        "    dir: uploads",
        "    snapshot: stopped",
        "",
      ].join("\n"),
    );

    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.app.port).toBe(8080);
    expect(first.plan.app.healthPath).toBe("/healthz");
    expect(first.plan.app.buildContext).toBe(".");
    expect(first.plan.app.dockerfile).toBe("Dockerfile.prod");
    expect(first.plan.app.releaseCommand).toBe("npm run migrate");
    expect(first.plan.app.memoryMb).toBe(768);
    expect(first.plan.app.maxBodyMb).toBe(50);
    expect(first.plan.app.build).toMatchObject({
      builder: "railpack",
      chosen: "user",
      runtime: { language: "node", version: "22" },
      probe: "bash",
    });
    expect(first.plan.app.build?.reason).toContain("opscrew/declared.yaml");

    // Secret OR: API_SECRET stays secret even when declared secret: false; LOG_LEVEL raised to secret.
    expect(first.plan.app.env.find((v) => v.name === "API_SECRET")?.secret).toBe(true);
    expect(first.plan.app.env.find((v) => v.name === "LOG_LEVEL")?.secret).toBe(true);
    expect(first.plan.app.env.find((v) => v.name === "PUBLIC_TAG")).toEqual({
      name: "PUBLIC_TAG",
      secret: false,
      source: "user",
      optional: true,
      buildArg: true,
    });

    // Workers, cron, services, storage
    expect(first.plan.processes.workers.find((w) => w.name === "mailer")).toMatchObject({
      name: "mailer",
      command: "node dist/mailer.js",
      memoryMb: 256,
      source: "user",
    });
    expect(first.plan.processes.cron.find((c) => c.name === "cleanup")).toMatchObject({
      name: "cleanup",
      schedule: "@daily",
      command: "node dist/cleanup.js",
    });
    expect(first.plan.services.find((s) => s.kind === "postgres")).toMatchObject({
      name: "db",
      memoryMb: 512,
    });
    expect(first.plan.services.find((s) => s.name === "cache")?.kind).toBe("valkey");
    expect(first.plan.storage?.files).toEqual({ dir: "uploads", snapshot: "stopped" });

    // Declared healthPath and port suppress health-endpoint and port-config code changes.
    expect(first.plan.codeChanges.some((c) => c.kind === "health-endpoint")).toBe(false);
    expect(first.plan.codeChanges.some((c) => c.kind === "port-config")).toBe(false);

    // Override lines reported against raw facts.
    expect(first.lines).toContain(
      "Used app.port 8080 from opscrew/declared.yaml; analyze found 3000.",
    );
    expect(first.lines).toContain(
      "Used app.dockerfile Dockerfile.prod from opscrew/declared.yaml; analyze found Dockerfile.",
    );
    // Component lines describe the merged services, workers, cron jobs and storage.
    const summary = first.lines.join("\n");
    expect(summary).toContain("PostgreSQL");
    expect(summary).toContain("512 MB");
    expect(summary).toContain("Valkey");
    expect(summary).toContain("Worker mailer (256 MB): node dist/mailer.js");
    expect(summary).toContain("Cron job cleanup (@daily, UTC): node dist/cleanup.js");
    expect(summary).toContain("uploads/ on a persistent volume");

    // SC-6601: re-design with the same fragment keeps the exact same plan.
    const planBefore = await readFile(deps.paths.files.plan, "utf8");
    const second = await runDesign(deps, { catalog: euCatalog() });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(planBefore);
    expect(second.plan).toEqual(first.plan);
  });

  it("keeps a field's last value in plan.yaml when removed from declared.yaml (US1 S4)", async () => {
    const { deps } = await setupFixture("express-api");
    await writeDeclared(deps.paths.files.declared, "schemaVersion: 1\napp:\n  port: 8080\n");

    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.app.port).toBe(8080);

    // Remove app.port from declared.yaml and re-design: plan.yaml keeps 8080 as the user's edit.
    await writeDeclared(deps.paths.files.declared, "schemaVersion: 1\n");
    const second = await runDesign(deps, { catalog: euCatalog() });
    expect(second.plan.app.port).toBe(8080);
  });

  it("carries a declared app.capAdd into the plan, follows its changes, and keeps a hand edit when none is declared (#301)", async () => {
    const { deps } = await setupFixture("express-api");
    await writeDeclared(
      deps.paths.files.declared,
      "schemaVersion: 1\napp:\n  capAdd: [CHOWN, SETUID, SETGID]\n",
    );
    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.app.capAdd).toEqual(["CHOWN", "SETUID", "SETGID"]);
    expect((await readArtifact("plan", deps.paths.files.plan)).app.capAdd).toEqual([
      "CHOWN",
      "SETUID",
      "SETGID",
    ]);

    // A changed declared.yaml reaches the plan: it is applied again over plan.yaml's value.
    await writeDeclared(deps.paths.files.declared, "schemaVersion: 1\napp:\n  capAdd: [FOWNER]\n");
    const second = await runDesign(deps, { catalog: euCatalog() });
    expect(second.plan.app.capAdd).toEqual(["FOWNER"]);

    // Removed from declared.yaml, its last value stays in plan.yaml as the user's own.
    await writeDeclared(deps.paths.files.declared, "schemaVersion: 1\n");
    const removed = await runDesign(deps, { catalog: euCatalog() });
    expect(removed.plan.app.capAdd).toEqual(["FOWNER"]);

    // With none declared, a hand edit in plan.yaml is the user's and stays.
    const saved = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...saved,
      app: { ...saved.app, capAdd: ["KILL"] },
    });
    const third = await runDesign(deps, { catalog: euCatalog() });
    expect(third.plan.app.capAdd).toEqual(["KILL"]);
  });

  it("refuses a declared builder that cannot build the app, naming opscrew/declared.yaml", async () => {
    const { deps } = await setupFixture("rust-api");
    await writeDeclared(
      deps.paths.files.declared,
      "schemaVersion: 1\napp:\n  build:\n    builder: buildpacks\n",
    );

    const error = await runDesign(deps, { catalog: euCatalog() }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("opscrew/declared.yaml");
    expect((error as OpsCrewError).message).toContain("app.build.builder");
    expect((error as OpsCrewError).hint).toContain("opscrew/declared.yaml");
    expect(await exists(deps.paths.files.plan)).toBe(false);
  });

  it("mounts a declared SQLite folder on Laravel, keeps DB_DATABASE pointed into it, and refuses a folder holding migrations", async () => {
    const facts = makeFacts({
      languages: ["php"],
      frameworks: [{ name: "laravel", path: "." }],
      runtimeVersions: { php: "^8.3" },
      services: [{ kind: "sqlite", evidence: ["laravel:sqlite"] }],
      sqlite: { paths: ["database/database.sqlite"], dir: "database" },
    });
    const reqs = makeRequirements({
      provider: "hetzner",
      region: "eu-central",
      budgetMonthly: { amount: 40, currency: "EUR" },
    });
    const { root, deps } = await setupFacts(facts, reqs);
    await mkdir(join(root, "database/migrations"), { recursive: true });
    await writeFile(join(root, "database/migrations/0001_init.php"), "<?php\n", "utf8");

    // 1. Declaring `database` (which holds Laravel's migrations) is refused by checkSqliteFolder.
    await writeDeclared(
      deps.paths.files.declared,
      "schemaVersion: 1\nstorage:\n  sqlite:\n    dir: database\n",
    );
    const refused = await runDesign(deps, { catalog: euCatalog() }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(refused).toBeInstanceOf(OpsCrewError);
    expect((refused as OpsCrewError).message).toContain("database/");

    // 2. Declaring a clean folder `var/db` mounts it and keeps DB_DATABASE pointing into it.
    await writeDeclared(
      deps.paths.files.declared,
      "schemaVersion: 1\nstorage:\n  sqlite:\n    dir: var/db\n",
    );
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.storage?.sqlite).toEqual({ dir: "var/db" });
    expect(result.plan.deploy.strategy).toBe("recreate");
    expect(result.plan.app.env.find((v) => v.name === "DB_DATABASE")).toEqual({
      name: "DB_DATABASE",
      secret: false,
      source: "derived",
    });
    expect(sqliteVariableValue("DB_DATABASE", result.plan)).toBe("/app/var/db/database.sqlite");
    expect(result.lines.join("\n")).toContain("var/db/ on a persistent volume");
    expect(result.lines.join("\n")).toContain("DB_DATABASE points Laravel at it.");
    expect(result.lines).toContain(
      "Used storage.sqlite.dir var/db from opscrew/declared.yaml; analyze found database.",
    );
  });

  it("drops detected app.migrations when declared.yaml overrides app.releaseCommand, and keeps hand-written migrations on re-design", async () => {
    const facts = makeFacts({
      build: {
        releaseCommand: "npx knex migrate:latest",
        migrations: {
          tool: "knex",
          status: "npx knex migrate:list",
          down: "npx knex migrate:down",
        },
      },
    });
    const { deps } = await setupFacts(
      facts,
      makeRequirements({
        provider: "hetzner",
        region: "eu-central",
        budgetMonthly: { amount: 40, currency: "EUR" },
      }),
    );
    await writeDeclared(
      deps.paths.files.declared,
      "schemaVersion: 1\napp:\n  releaseCommand: ./scripts/migrate.sh\n",
    );

    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.app.releaseCommand).toBe("./scripts/migrate.sh");
    expect(first.plan.app.migrations).toBeUndefined();

    const second = await runDesign(deps, { catalog: euCatalog() });
    expect(second.plan.app.releaseCommand).toBe("./scripts/migrate.sh");
    expect(second.plan.app.migrations).toBeUndefined();
    expect(second.plan).toEqual(first.plan);

    // User adds hand-written migrations to plan.yaml for their declared releaseCommand — even when
    // they match what detection would propose — and re-design keeps them.
    const handWrittenSameAsDetected = {
      tool: "knex" as const,
      status: "npx knex migrate:list",
      down: "npx knex migrate:down",
    };
    await writeArtifact("plan", deps.paths.files.plan, {
      ...second.plan,
      app: { ...second.plan.app, migrations: handWrittenSameAsDetected },
    });
    const third = await runDesign(deps, { catalog: euCatalog() });
    expect(third.plan.app.releaseCommand).toBe("./scripts/migrate.sh");
    expect(third.plan.app.migrations).toEqual(handWrittenSameAsDetected);

    // Another environment sharing prod's settings keeps prod's hand-written app.migrations on
    // first design (when staging has no previous plan of its own) and on re-design.
    const staging = await createTestPhaseDeps({
      root: deps.paths.root,
      env: deps.env,
      environment: "staging",
    });
    const stagingFirst = await runDesign(staging, { catalog: euCatalog() });
    expect(stagingFirst.plan.app.releaseCommand).toBe("./scripts/migrate.sh");
    expect(stagingFirst.plan.app.migrations).toEqual(handWrittenSameAsDetected);

    const stagingSecond = await runDesign(staging, { catalog: euCatalog() });
    expect(stagingSecond.plan.app.releaseCommand).toBe("./scripts/migrate.sh");
    expect(stagingSecond.plan.app.migrations).toEqual(handWrittenSameAsDetected);
  });

  it("strips port, healthPath, processes, services and storage on static Cloudflare hosting and reports them as not used", async () => {
    const { deps } = await setupFixture(
      "static-vite",
      makeRequirements({
        provider: "cloudflare-workers",
        domain: "site.example.com",
        dnsProvider: "cloudflare",
        budgetMonthly: { amount: 20, currency: "USD" },
      }),
    );
    await writeDeclared(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "app:",
        "  port: 8080",
        "  healthPath: /healthz",
        "  env:",
        "    - name: PUBLIC_SITE_NAME",
        "  releaseCommand: npm run migrate",
        "  capAdd: [CHOWN]",
        "processes:",
        "  workers:",
        "    - name: worker",
        "      command: node worker.js",
        "services:",
        "  - kind: postgres",
        "storage:",
        "  sqlite:",
        "    dir: data",
        "",
      ].join("\n"),
    );

    const result = await runDesign(deps);
    expect(result.plan.target.provider).toBe("cloudflare-workers");
    expect(result.plan.services).toEqual([]);
    expect(result.plan.processes).toEqual({ workers: [], cron: [] });
    expect(result.plan.storage).toBeUndefined();
    expect(result.plan.app.releaseCommand).toBeUndefined();
    expect(result.plan.app.capAdd).toBeUndefined();
    expect(result.lines).toContain(
      "app.capAdd from opscrew/declared.yaml is not used on Cloudflare hosting.",
    );
    expect(result.plan.app.env.some((v) => v.name === "PUBLIC_SITE_NAME")).toBe(true);
    expect(result.lines).toContain(
      "app.port from opscrew/declared.yaml is not used on Cloudflare hosting.",
    );
    expect(result.lines).toContain(
      "app.healthPath from opscrew/declared.yaml is not used on Cloudflare hosting.",
    );
    expect(result.lines.some((line) => line.startsWith("Used app.port "))).toBe(false);
    expect(result.lines.some((line) => line.startsWith("Used app.healthPath "))).toBe(false);
    expect(result.lines).toContain(
      "processes from opscrew/declared.yaml is not used on Cloudflare hosting.",
    );
    expect(result.lines).toContain(
      "services from opscrew/declared.yaml is not used on Cloudflare hosting.",
    );
    expect(result.lines).toContain(
      "storage from opscrew/declared.yaml is not used on Cloudflare hosting.",
    );
    expect(result.lines).toContain(
      "app.releaseCommand from opscrew/declared.yaml is not used on Cloudflare hosting.",
    );
  });

  it.each([
    { provider: "aws" as const, region: "us-east" as const, label: "AWS" },
    { provider: "azure" as const, region: "us-east" as const, label: "Azure" },
    { provider: "gcp" as const, region: "us-east" as const, label: "Google Cloud" },
  ])(
    "applies port, healthPath and env on $label and reports the rest as not used (FR-6607)",
    async ({ provider, region, label }) => {
      const facts = makeFacts({
        port: 3000,
        healthEndpoint: "/health",
        envVars: [
          { name: "API_SECRET", files: ["src/index.ts"], clientExposed: false, secretLikely: true },
        ],
      });
      const { deps } = await setupFacts(
        facts,
        makeRequirements({
          provider,
          region,
          budgetMonthly: { amount: 100, currency: "USD" },
        }),
      );
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  port: 8080",
          "  healthPath: /healthz",
          "  memoryMb: 1024",
          "  capAdd: [CHOWN]",
          "  env:",
          "    - name: API_SECRET",
          "      secret: false",
          "    - name: FEATURE_FLAG",
          "      optional: true",
          "processes:",
          "  cron:",
          "    - name: nightly",
          "      schedule: '@daily'",
          "      command: node nightly.js",
          "services:",
          "  - kind: postgres",
          "storage:",
          "  files:",
          "    dir: uploads",
          "",
        ].join("\n"),
      );

      if (provider === "aws") {
        registerBundledManagedProvider(await loadAwsPlugin(deps, { allowWorkspaceFallback: true }));
      } else if (provider === "azure") {
        registerBundledManagedProvider(
          await loadAzurePlugin(deps, { allowWorkspaceFallback: true }),
        );
      } else {
        registerBundledManagedProvider(await loadGcpPlugin(deps, { allowWorkspaceFallback: true }));
      }

      const result = await runDesign(deps);
      expect(result.plan.target.provider).toBe(provider);
      expect(result.plan.app.port).toBe(8080);
      expect(result.plan.app.healthPath).toBe("/healthz");
      expect(result.plan.app.env.find((v) => v.name === "API_SECRET")?.secret).toBe(true);
      expect(result.plan.app.env.find((v) => v.name === "FEATURE_FLAG")).toEqual({
        name: "FEATURE_FLAG",
        secret: false,
        source: "user",
        optional: true,
      });
      expect(result.plan.services).toEqual([]);
      expect(result.plan.storage).toBeUndefined();
      expect(result.lines).toContain(
        "Used app.port 8080 from opscrew/declared.yaml; analyze found 3000.",
      );
      expect(result.lines).toContain(
        "Used app.healthPath /healthz from opscrew/declared.yaml; analyze found /health.",
      );
      expect(result.lines).toContain(
        `app.memoryMb from opscrew/declared.yaml is not used on ${label}.`,
      );
      expect(result.plan.app.capAdd).toBeUndefined();
      expect(result.lines).toContain(
        `app.capAdd from opscrew/declared.yaml is not used on ${label}.`,
      );
      // Each cloud's design has a compute that runs them (110).
      expect(result.lines.join("\n")).not.toMatch(/processes\S* from .* is not used/);
      expect(result.plan.processes.cron).toHaveLength(1);
      expect(result.lines).toContain(
        `services from opscrew/declared.yaml is not used on ${label}.`,
      );
      expect(result.lines).toContain(`storage from opscrew/declared.yaml is not used on ${label}.`);

      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.app.port).toBe(8080);
      expect(saved.app.healthPath).toBe("/healthz");
    },
  );

  it("wires game.runtime: linuxgsm from opscrew/declared.yaml on a fresh cloud server design", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    await writeDeclared(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm:",
        "    serverScript: valheimserver",
        "    aptPackages: [libpulse0]",
        "    memoryMb: 4096",
        "  console: linuxgsm",
        "",
      ].join("\n"),
    );

    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.gameServer).toEqual({
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "valheimserver",
        aptPackages: ["libpulse0"],
        memoryMb: 4096,
      },
    });
    expect(result.plan.deploy.strategy).toBe("recreate");
    expect(
      result.lines.some((line) => line.includes("Bare-metal LinuxGSM runtime: valheimserver")),
    ).toBe(true);
  });

  it("opts in to a native action agent on first design, then preserves, replaces and disables it", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    const design = async (settings = "") => {
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          settings,
          "",
        ].join("\n"),
      );
      const { plan } = await runDesign(deps, { catalog: euCatalog() });
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.gameServer).toEqual(plan.gameServer);
      expect(saved.deploy.strategy).toBe("recreate");
      return saved.gameServer?.agent;
    };
    const initial = "  agent: { enabled: true, allowedActions: [status], dataDir: island }";
    const first = await design(initial);
    expect(first).toMatchObject({ enabled: true, console: "linuxgsm", allowedActions: ["status"] });
    expect(await design(initial)).toEqual(first);
    expect(await design()).toEqual(first);
    const changed = await design(
      "  console: linuxgsm\n  agent: { enabled: true, allowedActions: [start, stop, restart] }",
    );
    expect(changed).toMatchObject({
      allowedActions: ["start", "stop", "restart"],
      dataDir: "data",
    });
    expect(await design("  agent: { enabled: false }")).toBeUndefined();
    expect(await design()).toBeUndefined();
    expect(await design(initial)).toEqual(first);
  });

  it("keeps a plan's disabled agent and its console choices when neither is declared", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    await writeDeclared(
      deps.paths.files.declared,
      "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: valheimserver }\n",
    );
    const { plan } = await runDesign(deps, { catalog: euCatalog() });
    const agent = {
      enabled: false,
      console: "linuxgsm" as const,
      dataDir: "island",
      appDataPath: "/island",
      allowedActions: ["status" as const],
    };
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      gameServer: { ...plan.gameServer, agent },
    });
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.gameServer?.agent).toEqual(agent);
  });

  it("checks declared native config bounds before overwriting a working plan", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    const game = [
      "schemaVersion: 1",
      "game:",
      "  runtime: linuxgsm",
      "  linuxgsm: { serverScript: valheimserver }",
      "",
    ].join("\n");
    const bounds = (key: string) =>
      writeDeclared(
        deps.paths.files.declared,
        game +
          [
            "  agent:",
            "    enabled: true",
            "    allowedActions: [config-edit]",
            "    writableConfigs:",
            "      - path: server.ini",
            `        allowedKeys: [${key}]`,
            "",
          ].join("\n"),
      );
    await bounds("maxPlayers");
    const { plan } = await runDesign(deps, { catalog: euCatalog() });
    expect(plan.gameServer?.agent?.writableConfigs).toEqual([
      { path: "server.ini", allowedKeys: ["maxPlayers"] },
    ]);
    const before = await readFile(deps.paths.files.plan, "utf8");
    await bounds("max players");
    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(/config key/);
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("keeps a declared app's typed writableConfigs unchanged in the plan (FR-8942)", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    const typed = {
      path: "armarserver_config.json",
      format: "json",
      fields: [
        { pointer: "/game/name", access: "read-write", type: "string", maxLength: 64 },
        { pointer: "/game/maxPlayers", access: "read-write", type: "integer", min: 1, max: 128 },
        { pointer: "/game/visible", access: "read-write", type: "boolean" },
        { pointer: "/bindPort", access: "read", type: "integer", min: 1, max: 65535 },
      ],
      requireStopped: true,
    };
    const legacy = { path: "server.cfg", allowedKeys: ["maxplayers"] };
    await writeDeclared(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm: { serverScript: armarserver }",
        "  agent:",
        "    enabled: true",
        "    allowedActions: [status, config-edit]",
        `    writableConfigs: ${JSON.stringify([typed, legacy])}`,
        "",
      ].join("\n"),
    );
    const { plan } = await runDesign(deps, { catalog: euCatalog() });
    expect(plan.gameServer?.agent?.writableConfigs).toEqual([typed, legacy]);
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.gameServer?.agent?.writableConfigs).toEqual([typed, legacy]);
  });

  describe("game.writableConfigs (#559)", () => {
    const FILE = { path: "server.cfg", allowedKeys: ["motd"] };
    const OTHER = { path: "other.cfg", allowedKeys: ["maxplayers"] };
    /** The agent of a user's own choosing, with bounds the declaration never names. */
    const AGENT = {
      enabled: true,
      console: "linuxgsm" as const,
      dataDir: "island",
      appDataPath: "/island",
      allowedActions: ["status" as const, "restart" as const, "world-backup" as const],
      worldDir: "world",
      backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
      query: { protocol: "a2s" as const, port: 17777 },
    };

    /** Designs a native game with `writableConfigs` declared (or left out), over the last plan. */
    async function nativeDesigns() {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      const design = async (writableConfigs?: unknown[]) => {
        await writeDeclared(
          deps.paths.files.declared,
          JSON.stringify({
            schemaVersion: 1,
            game: {
              runtime: "linuxgsm",
              linuxgsm: { serverScript: "valheimserver" },
              ...(writableConfigs === undefined ? {} : { writableConfigs }),
            },
          }),
        );
        return (await runDesign(deps, { catalog: euCatalog() })).plan;
      };
      const planWith = async (agent: object) => {
        const plan = await design();
        await writeArtifact("plan", deps.paths.files.plan, {
          ...plan,
          gameServer: { ...plan.gameServer, agent } as typeof plan.gameServer,
        });
      };
      return { deps, design, planWith };
    }

    it("creates an agent that allows only status and config-edit in a plan without one", async () => {
      const { deps, design } = await nativeDesigns();
      const first = await design([FILE]);
      expect(first.gameServer?.agent).toEqual({
        enabled: true,
        console: "linuxgsm",
        dataDir: "data",
        appDataPath: "/game-data",
        allowedActions: ["status", "config-edit"],
        writableConfigs: [FILE],
      });
      const written = await readFile(deps.paths.files.plan, "utf8");
      expect(await design([FILE])).toEqual(first);
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(written);
    });

    it("creates nothing from an empty list, in a fresh plan or a later one", async () => {
      const { design } = await nativeDesigns();
      expect((await design([])).gameServer).not.toHaveProperty("agent");
      expect((await design([])).gameServer).not.toHaveProperty("agent");
    });

    it("replaces the plan's list, adds config-edit and keeps every other bound", async () => {
      const { design, planWith } = await nativeDesigns();
      await planWith(AGENT);
      const granted = {
        ...AGENT,
        allowedActions: [...AGENT.allowedActions, "config-edit"],
        writableConfigs: [FILE, OTHER],
      };
      expect((await design([FILE, OTHER])).gameServer?.agent).toEqual(granted);
      expect((await design([FILE, OTHER])).gameServer?.agent).toEqual(granted);
      // A file the template no longer grants is gone.
      const fewer = { ...granted, writableConfigs: [OTHER] };
      expect((await design([OTHER])).gameServer?.agent).toEqual(fewer);
      // Left out, the plan's agent stays as it is.
      expect((await design()).gameServer?.agent).toEqual(fewer);
      // Empty, the list and config-edit are gone.
      expect((await design([])).gameServer?.agent).toEqual(AGENT);
      expect((await design([])).gameServer?.agent).toEqual(AGENT);
    });

    it("keeps status when an empty list takes the agent's only action", async () => {
      const { design, planWith } = await nativeDesigns();
      // The plan's query needs status, so this agent has none.
      const { query: _query, ...quiet } = AGENT;
      await planWith({ ...quiet, allowedActions: ["config-edit"], writableConfigs: [FILE] });
      expect((await design([])).gameServer?.agent).toEqual({
        ...quiet,
        allowedActions: ["status"],
      });
    });

    it("replaces a disabled agent with one that allows only status and config-edit", async () => {
      const { design, planWith } = await nativeDesigns();
      const disabled = { ...AGENT, enabled: false };
      await planWith(disabled);
      expect((await design([])).gameServer?.agent).toEqual(disabled);
      expect((await design([FILE])).gameServer?.agent).toEqual({
        enabled: true,
        console: "linuxgsm",
        dataDir: "data",
        appDataPath: "/game-data",
        allowedActions: ["status", "config-edit"],
        writableConfigs: [FILE],
      });
    });

    it.each([
      ["rcon", { rcon: { port: 25575, passwordVar: "RCON_PASSWORD" } }],
      ["attach", {}],
      [undefined, {}],
    ] as const)(
      "gives an agent that comes from Docker with console %s the native console, without its RCON (FR-8967)",
      async (console, rcon) => {
        const { deps, design } = await nativeDesigns();
        await writeDeclared(deps.paths.files.declared, JSON.stringify({ schemaVersion: 1 }));
        const { plan } = await runDesign(deps, { catalog: euCatalog() });
        const docker = {
          enabled: true,
          dataDir: "island",
          appDataPath: "/island",
          allowedActions: ["status" as const, "console-command" as const],
          ...(console === undefined ? {} : { console }),
          ...rcon,
        };
        await writeArtifact("plan", deps.paths.files.plan, {
          ...plan,
          deploy: { ...plan.deploy, strategy: "recreate" },
          gameServer: { runtime: "docker", agent: docker } as typeof plan.gameServer,
        });
        const moved = await design([FILE]);
        const { rcon: _rcon, ...kept } = docker as typeof docker & { rcon?: unknown };
        expect(moved.gameServer?.agent).toEqual({
          ...kept,
          console: "linuxgsm",
          allowedActions: ["status", "console-command", "config-edit"],
          writableConfigs: [FILE],
        });
        expect(moved.app.env.map(({ name }) => name)).not.toContain("RCON_PASSWORD");
      },
    );

    it("keeps RCON with a dialect, which serves controls natively too (FR-8967)", async () => {
      const { deps, design } = await nativeDesigns();
      await writeDeclared(deps.paths.files.declared, JSON.stringify({ schemaVersion: 1 }));
      const { plan } = await runDesign(deps, { catalog: euCatalog() });
      const rcon = {
        port: 19999,
        passwordVar: "RCON_PASSWORD",
        protocol: "bercon" as const,
        dialect: "arma-reforger" as const,
      };
      await writeArtifact("plan", deps.paths.files.plan, {
        ...plan,
        deploy: { ...plan.deploy, strategy: "recreate" },
        gameServer: {
          runtime: "docker",
          agent: { ...AGENT, console: "attach", rcon },
        } as typeof plan.gameServer,
      });
      // Valheim has no such dialect: the plan's own rule refuses it, naming what to do.
      await expect(design([FILE])).rejects.toThrow(
        /only for linuxgsm\.serverScript: armarserver.*remove rcon/,
      );
      await writeDeclared(
        deps.paths.files.declared,
        JSON.stringify({
          schemaVersion: 1,
          game: {
            runtime: "linuxgsm",
            linuxgsm: { serverScript: "armarserver" },
            writableConfigs: [FILE],
          },
        }),
      );
      const moved = (await runDesign(deps, { catalog: euCatalog() })).plan;
      expect(moved.gameServer?.agent).toMatchObject({ console: "linuxgsm", rcon });
    });

    it("refuses grants the plan or the native agent can't take, leaving plan.yaml as it was", async () => {
      const { deps, design, planWith } = await nativeDesigns();
      await planWith(AGENT);
      const before = await readFile(deps.paths.files.plan, "utf8");
      await expect(design([{ ...FILE, path: "copies/server.cfg" }])).rejects.toThrow(
        /backupLimits\.dir must not overlap writableConfigs\[0\]\.path/,
      );
      await expect(design([{ ...FILE, allowedKeys: ["max players"] }])).rejects.toThrow(
        /config key/,
      );
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    });
  });

  it("refuses game.runtime: linuxgsm in opscrew/declared.yaml on a serverless target", async () => {
    const { deps } = await setupFixture(
      "static-vite",
      makeRequirements({
        provider: "cloudflare-workers",
        domain: "game.example.com",
        dnsProvider: "cloudflare",
        budgetMonthly: { amount: 20, currency: "USD" },
      }),
    );
    await writeDeclared(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm:",
        "    serverScript: valheimserver",
        "",
      ].join("\n"),
    );

    await expect(runDesign(deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining('game.runtime: "linuxgsm"'),
    });
  });

  it("refuses switching an applied non-LinuxGSM Docker deployment to LinuxGSM without migrating it", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    const first = await runDesign(deps, { catalog: euCatalog() });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...first.plan,
      deploy: { ...first.plan.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
      deployment: { ...first.plan.deployment, lastApplyAt: "2026-01-01T00:00:00Z" },
    });
    await writeDeclared(
      deps.paths.files.declared,
      "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm:\n    serverScript: valheimserver\n",
    );
    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(/Docker.*LinuxGSM/);
    expect((await readArtifact("plan", deps.paths.files.plan)).gameServer?.runtime).toBe("docker");
  });

  describe("Docker <-> bare-metal LinuxGSM transitions in design (issue #632 items 1, 2, 6)", () => {
    const CATALOG_DOCKER_AGENT = {
      enabled: true,
      dataDir: "data",
      appDataPath: "/data",
      console: "linuxgsm" as const,
      worldDir: "serverfiles/profile",
      allowedActions: [
        "status" as const,
        "start" as const,
        "stop" as const,
        "restart" as const,
        "console-command" as const,
        "config-edit" as const,
        "world-backup" as const,
        "game-update" as const,
      ],
      writableConfigs: [
        {
          path: "serverfiles/armarserver_config.json",
          format: "json" as const,
          fields: [
            {
              pointer: "/game/maxPlayers",
              type: "integer" as const,
              access: "read-write" as const,
              min: 1,
              max: 128,
            },
          ],
        },
        {
          path: "custom-home.ini",
          format: "ini" as const,
          fields: [
            {
              pointer: "/Server/MaxPlayers",
              type: "integer" as const,
              access: "read-write" as const,
              min: 1,
              max: 128,
            },
          ],
        },
      ],
      backupLimits: { dir: "worlds", maxCount: 7, minFreeDiskMb: 1024 },
      updateLimits: {
        requireBackupFirst: true as const,
        minIntervalSeconds: 300,
        minFreeDiskMb: 1024,
        buildMarkerPath: "serverfiles/version.txt",
      },
      query: { protocol: "a2s" as const, port: 17777 },
    };

    async function setupCatalogDockerGame() {
      const { root, deps } = await setupFixture(
        "express-api",
        makeRequirements({
          provider: "hetzner",
          region: "eu-central",
          domain: undefined,
          dnsProvider: "none",
          budgetMonthly: { amount: 40, currency: "EUR" },
        }),
      );
      await writeFile(join(root, "Dockerfile"), "FROM gameservermanagers/gameserver:armar\n");
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: agent, command: "node agent.mjs", memoryMb: 128, enabled: true }',
          "",
        ].join("\n"),
      );
      const designed = await runDesign(deps, { catalog: euCatalog() });
      const deployedDocker = DeployPlanSchema.parse({
        ...designed.plan,
        deploy: { ...designed.plan.deploy, strategy: "recreate" },
        gameServer: { runtime: "docker", agent: CATALOG_DOCKER_AGENT },
        deployment: { ...designed.plan.deployment, lastApplyAt: "2026-12-01T00:00:00.000Z" },
      });
      await writeArtifact("plan", deps.paths.files.plan, deployedDocker);
      return { root, deps, deployedDocker };
    }

    it("notes a game that LinuxGSM starts with a public password, and leaves the plan as it is", async () => {
      const { root, deps } = await setupCatalogDockerGame();
      const { plan: before } = await runDesign(deps, { catalog: euCatalog() });
      expect(deps.reporter.text()).not.toContain("everybody can look up");
      await writeFile(join(root, "Dockerfile"), "FROM gameservermanagers/gameserver:pz\n");
      const { plan: after } = await runDesign(deps, { catalog: euCatalog() });
      expect(deps.reporter.text()).toContain(
        "a first password (adminpassword) that everybody can look up",
      );
      expect({ ...after, updatedAt: "" }).toEqual({ ...before, updatedAt: "" });
    });

    it("allows a deployed catalog docker-linuxgsm game to switch to native and back, rebasing paths, dropping agent worker, and passing evaluatePlanRefusals in BOTH directions", async () => {
      const { deps, deployedDocker } = await setupCatalogDockerGame();
      expect(deployedDocker.processes.workers.map((w) => w.name)).toEqual(["agent"]);

      // Direction 1: Docker -> native (without hand-editing workers or agent paths!)
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: agent, command: "node agent.mjs", memoryMb: 128, enabled: true }',
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );

      const toNative = await runDesign(deps, { catalog: euCatalog() });
      expect(toNative.plan.gameServer?.runtime).toBe("linuxgsm");
      expect(toNative.plan.gameServer?.linuxgsm?.serverScript).toBe("armarserver");
      // Catalog `agent` worker dropped automatically; plain-English note + game migrate guidance shown.
      expect(toNative.plan.processes.workers).toEqual([]);
      expect(toNative.lines.join("\n")).toContain('Dropped worker "agent"');
      expect(toNative.lines.join("\n")).toContain("opscrew game migrate");
      expect(deps.reporter.text()).toContain("opscrew game migrate");
      // Item 6: agent paths rebased cleanly to native `serverfiles/` / `home` root.
      expect(toNative.plan.gameServer?.agent?.worldDir).toBe("profile");
      expect(toNative.plan.gameServer?.agent?.updateLimits?.buildMarkerPath).toBe("version.txt");
      expect(toNative.plan.gameServer?.agent?.writableConfigs).toEqual([
        expect.objectContaining({ path: "armarserver_config.json" }),
        expect.objectContaining({ path: "custom-home.ini", root: "home" }),
      ]);
      // Passes `evaluatePlanRefusals` with ZERO hand edits!
      expect(
        evaluateGameMigrationPlanRefusals({
          source: deployedDocker,
          destination: toNative.plan,
        }),
      ).toEqual([]);

      // Repeated `opscrew design` with the catalog `agent` worker STILL in `declared.yaml`
      // keeps dropping it and preserves exact `plan.yaml` bytes across 3 runs (re-review finding 2)!
      const beforeRepeat = await readFile(deps.paths.files.plan, "utf8");
      const secondRun = await runDesign(deps, { catalog: euCatalog() });
      expect(secondRun.plan.processes.workers).toEqual([]);
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeRepeat);
      const thirdRun = await runDesign(deps, { catalog: euCatalog() });
      expect(thirdRun.plan.processes.workers).toEqual([]);
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeRepeat);

      // Direction 2: native -> Docker (switching back in declared.yaml)
      const deployedNative = toNative.plan;
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: agent, command: "node agent.mjs", memoryMb: 128, enabled: true }',
          "game:",
          "  runtime: docker",
          "  console: linuxgsm",
          "",
        ].join("\n"),
      );

      const toDocker = await runDesign(deps, { catalog: euCatalog() });
      expect(toDocker.plan.gameServer?.runtime).toBe("docker");
      expect(toDocker.plan.gameServer?.linuxgsm).toBeUndefined();
      // Worker `agent` is back on Docker; paths and appDataPath/console rebased for Docker!
      expect(toDocker.plan.processes.workers.map((w) => w.name)).toEqual(["agent"]);
      expect(toDocker.plan.gameServer?.agent?.appDataPath).toBe("/data");
      expect(toDocker.plan.gameServer?.agent?.console).toBe("linuxgsm");
      expect(toDocker.plan.gameServer?.agent?.worldDir).toBe("serverfiles/profile");
      expect(toDocker.plan.gameServer?.agent?.updateLimits?.buildMarkerPath).toBe(
        "serverfiles/version.txt",
      );
      expect(toDocker.plan.gameServer?.agent?.writableConfigs).toEqual([
        expect.objectContaining({ path: "serverfiles/armarserver_config.json" }),
        expect.objectContaining({ path: "custom-home.ini" }),
      ]);
      expect(toDocker.plan.gameServer?.agent?.writableConfigs?.[1]).not.toHaveProperty("root");
      // Passes `evaluatePlanRefusals` in native -> Docker direction with ZERO hand edits!
      expect(
        evaluateGameMigrationPlanRefusals({
          source: deployedNative,
          destination: toDocker.plan,
          dockerfileExists: true,
        }),
      ).toEqual([]);
    });

    it("designs a deployed Docker game with rcon.commands to native as a move game migrate takes (#666)", async () => {
      const { deps, deployedDocker } = await setupCatalogDockerGame();
      const source = DeployPlanSchema.parse({
        ...deployedDocker,
        app: {
          ...deployedDocker.app,
          env: [
            ...deployedDocker.app.env,
            { name: "RCON_PASSWORD", secret: true, source: "generated" },
          ],
        },
        gameServer: {
          ...deployedDocker.gameServer,
          agent: {
            ...CATALOG_DOCKER_AGENT,
            rcon: { port: 27015, passwordVar: "RCON_PASSWORD", commands: true },
          },
        },
      });
      await writeArtifact("plan", deps.paths.files.plan, source);
      const declared = await readFile(deps.paths.files.declared, "utf8");
      await writeDeclared(
        deps.paths.files.declared,
        `${declared}game:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: armarserver }\n`,
      );

      const { plan } = await runDesign(deps, { catalog: euCatalog() });
      expect(plan.gameServer?.agent).not.toHaveProperty("rcon");
      expect(plan.app.env.map((variable) => variable.name)).not.toContain("RCON_PASSWORD");
      expect(deps.reporter.text()).toContain("Left out gameServer.agent.rcon.commands");
      expect(evaluateGameMigrationPlanRefusals({ source, destination: plan })).toEqual([]);
    });

    it("leaves a disabled agent worker untouched and refuses non-catalog enabled workers on an already-native plan (issue #632 re-review finding 2)", async () => {
      const { deps, deployedDocker } = await setupCatalogDockerGame();
      const baseAgent = deployedDocker.gameServer?.agent;
      if (baseAgent === undefined) throw new Error("expected agent on deployedDocker");

      // 1. Already-native plan with a disabled `agent` worker keeps it and preserves exact bytes!
      const nativeWithDisabledAgent = DeployPlanSchema.parse({
        ...deployedDocker,
        processes: {
          ...deployedDocker.processes,
          workers: [
            {
              name: "agent",
              command: "node custom-agent.mjs",
              source: "user",
              count: 1,
              single: false,
              stopGraceSeconds: 30,
              memoryMb: 128,
              enabled: false,
            },
          ],
        },
        gameServer: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          agent: {
            ...baseAgent,
            appDataPath: "/game-data",
            console: "linuxgsm",
            worldDir: "profile",
            writableConfigs: [
              {
                path: "armarserver_config.json",
                format: "json",
                fields: [
                  {
                    pointer: "/game/maxPlayers",
                    type: "integer",
                    access: "read-write",
                    min: 1,
                    max: 128,
                  },
                ],
              },
            ],
            updateLimits: {
              requireBackupFirst: true,
              minIntervalSeconds: 300,
              minFreeDiskMb: 1024,
              buildMarkerPath: "version.txt",
            },
          },
        },
      });
      await writeArtifact("plan", deps.paths.files.plan, nativeWithDisabledAgent);
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: agent, command: "node custom-agent.mjs", memoryMb: 128, enabled: false }',
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );
      const beforeDisabled = await readFile(deps.paths.files.plan, "utf8");
      const repeatDisabled = await runDesign(deps, { catalog: euCatalog() });
      expect(repeatDisabled.plan.processes.workers).toHaveLength(1);
      expect(repeatDisabled.plan.processes.workers[0]).toMatchObject({
        name: "agent",
        enabled: false,
      });
      expect(repeatDisabled.lines.join("\n")).not.toContain('Dropped worker "agent"');
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeDisabled);

      // 2. Already-native plan where the user adds an enabled non-catalog worker named `agent`
      //    (custom command) or any other worker is REFUSED by name in `design` (plan.yaml unchanged)!
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: agent, command: "node custom-agent.mjs", memoryMb: 128, enabled: true }',
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/worker "agent".*plan\.yaml was not changed/i),
      });
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeDisabled);

      // 3. Another enabled worker (`queue`) on a native plan is also refused by name in `design`.
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: queue, command: "node queue.mjs", memoryMb: 128, enabled: true }',
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/worker "queue".*plan\.yaml was not changed/i),
      });
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeDisabled);

      // 4. Round-3 finding 3: switching a Docker game with a custom `agent` worker (`node custom-agent.mjs`)
      //    to native is refused on the VERY FIRST `opscrew design` (not dropped once and refused later).
      await writeArtifact("plan", deps.paths.files.plan, deployedDocker);
      const beforeCustomSwitch = await readFile(deps.paths.files.plan, "utf8");
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: agent, command: "node custom-agent.mjs", memoryMb: 128, enabled: true }',
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/worker "agent".*plan\.yaml was not changed/i),
      });
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeCustomSwitch);

      // 5. Round-3 finding 2 (#650): switching a Docker game with `app.healthCheck: { kind: linuxgsm }`
      //    to native LinuxGSM switches `app.healthCheck` to `{ kind: process }` and passes refusals!
      const dockerLinuxGsmHealth = DeployPlanSchema.parse({
        ...deployedDocker,
        app: {
          ...deployedDocker.app,
          healthCheck: { kind: "linuxgsm", installSeconds: 2400 },
        },
      });
      await writeArtifact("plan", deps.paths.files.plan, dockerLinuxGsmHealth);
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: linuxgsm, installSeconds: 2400 }",
          "  build: { builder: own-dockerfile }",
          "  dockerfile: Dockerfile",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp, purpose: Game traffic }",
          "    - { port: 17777, protocol: udp, purpose: A2S query }",
          "processes:",
          "  workers:",
          '    - { name: agent, command: "node agent.mjs", memoryMb: 128, enabled: true }',
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );
      const nativeFromLinuxGsmCheck = await runDesign(deps, { catalog: euCatalog() });
      expect(nativeFromLinuxGsmCheck.plan.app.healthCheck).toEqual({ kind: "process" });
      expect(
        evaluateGameMigrationPlanRefusals({
          source: dockerLinuxGsmHealth,
          destination: nativeFromLinuxGsmCheck.plan,
        }),
      ).toEqual([]);
    });

    it("refuses in design when a user-written path has no counterpart on bare-metal LinuxGSM (item 6)", async () => {
      const { deps, deployedDocker } = await setupCatalogDockerGame();
      const unmappable = DeployPlanSchema.parse({
        ...deployedDocker,
        gameServer: {
          runtime: "docker",
          agent: {
            ...CATALOG_DOCKER_AGENT,
            worldDir: "saves/world",
            writableConfigs: [{ path: "server.cfg", allowedKeys: ["motd"] }],
            updateLimits: {
              ...CATALOG_DOCKER_AGENT.updateLimits,
              buildMarkerPath: "version.txt",
            },
          },
        },
      });
      await writeArtifact("plan", deps.paths.files.plan, unmappable);
      const before = await readFile(deps.paths.files.plan, "utf8");
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp }",
          "    - { port: 17777, protocol: udp }",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /gameServer\.agent\.worldDir.*saves\/world.*gameServer\.agent\.writableConfigs.*server\.cfg.*gameServer\.agent\.updateLimits\.buildMarkerPath.*version\.txt/,
        ),
      });
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    });

    it("keeps refusing Docker -> native in design where game migrate cannot do the move (another image, shared server, encryption, denied game)", async () => {
      const { deps, deployedDocker } = await setupCatalogDockerGame();
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp }",
          "    - { port: 17777, protocol: udp }",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
          "",
        ].join("\n"),
      );

      // 1. Another image: appDataPath !== /data
      await writeArtifact("plan", deps.paths.files.plan, {
        ...deployedDocker,
        gameServer: {
          runtime: "docker",
          agent: { ...CATALOG_DOCKER_AGENT, appDataPath: "/game-data" },
        },
      });
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("/game-data"),
      });

      // 2. Another image: console !== linuxgsm
      await writeArtifact("plan", deps.paths.files.plan, {
        ...deployedDocker,
        gameServer: {
          runtime: "docker",
          agent: { ...CATALOG_DOCKER_AGENT, console: "attach" },
        },
      });
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("attach"),
      });

      // 3. Shared server (cloud server with other apps' ports)
      if (!isCloudTarget(deployedDocker.target)) {
        throw new Error("expected cloud target in fixture");
      }
      await writeArtifact("plan", deps.paths.files.plan, {
        ...deployedDocker,
        target: {
          ...deployedDocker.target,
          sharedPorts: [{ app: "blog", port: 3000, protocol: "tcp" as const }],
        },
      });
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("shared server"),
      });

      // 4. Denied game (`hytserver`)
      await writeArtifact("plan", deps.paths.files.plan, deployedDocker);
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "app:",
          "  healthCheck: { kind: process }",
          "  publicPorts:",
          "    - { port: 2001, protocol: udp }",
          "    - { port: 17777, protocol: udp }",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: hytserver }",
          "",
        ].join("\n"),
      );
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("hytserver"),
      });
    });
  });

  it("carries a declared native game.agent's query into the plan unchanged (FR-9004)", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    await writeDeclared(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm: { serverScript: armarserver }",
        "  agent:",
        "    enabled: true",
        "    allowedActions: [status, start, stop, restart]",
        "    query: { protocol: a2s, port: 17777 }",
        "",
      ].join("\n"),
    );
    const { plan } = await runDesign(deps, { catalog: euCatalog() });
    expect(plan.gameServer?.agent?.query).toEqual({ protocol: "a2s", port: 17777 });
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.gameServer?.agent?.query).toEqual({ protocol: "a2s", port: 17777 });
  });

  it("keeps the plan's query under a declared Docker game.console, and adds none of its own (FR-9004)", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.gameServer).toBeUndefined();
    const docker = ["schemaVersion: 1", "game:", "  runtime: docker", "  console: attach", ""];
    await writeDeclared(deps.paths.files.declared, docker.join("\n"));
    const query = { protocol: "a2s" as const, port: 27016 };
    const agent = {
      enabled: true,
      dataDir: "data",
      appDataPath: "/game-data",
      console: "attach" as const,
      allowedActions: ["status" as const],
    };
    const planWith = (
      base: typeof first.plan,
      gameAgent: typeof agent & { query?: typeof query },
    ) =>
      writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: { runtime: "docker", agent: gameAgent },
      });
    // Without a query in the plan, design adds none.
    await planWith(first.plan, agent);
    const without = await runDesign(deps, { catalog: euCatalog() });
    expect(without.plan.gameServer?.agent).toEqual(agent);
    await planWith(without.plan, { ...agent, query });
    const kept = await runDesign(deps, { catalog: euCatalog() });
    expect(kept.plan.gameServer?.agent).toMatchObject({ console: "attach", query });
    expect((await readArtifact("plan", deps.paths.files.plan)).gameServer?.agent?.query).toEqual(
      query,
    );
  });

  it("forces recreate on re-design to linuxgsm and drops linuxgsm when switching back to docker", async () => {
    const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.deploy.strategy).toBe("rolling");

    await writeDeclared(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm:",
        "    serverScript: valheimserver",
        "  console: linuxgsm",
        "",
      ].join("\n"),
    );
    const second = await runDesign(deps, { catalog: euCatalog() });
    expect(second.plan.gameServer?.runtime).toBe("linuxgsm");
    expect(second.plan.gameServer?.linuxgsm?.serverScript).toBe("valheimserver");
    expect(second.plan.deploy.strategy).toBe("recreate");

    await writeDeclared(
      deps.paths.files.declared,
      ["schemaVersion: 1", "game:", "  runtime: docker", "  console: attach", ""].join("\n"),
    );
    const third = await runDesign(deps, { catalog: euCatalog() });
    expect(third.plan.gameServer?.runtime).toBe("docker");
    expect(third.plan.gameServer?.linuxgsm).toBeUndefined();
  });

  describe("game.buildMarkerPath (#635)", () => {
    const UPDATE_AGENT = {
      enabled: true,
      console: "attach" as const,
      dataDir: "island",
      appDataPath: "/island",
      allowedActions: ["status" as const, "game-update" as const],
      worldDir: "world",
      updateLimits: {
        requireBackupFirst: true as const,
        minIntervalSeconds: 600,
        minFreeDiskMb: 2048,
      },
      backupLimits: { dir: "copies", maxCount: 5, minFreeDiskMb: 2048 },
    };

    it("sets buildMarkerPath on a Docker game agent with game-update", async () => {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      const base = (await runDesign(deps, { catalog: euCatalog() })).plan;
      await writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: { runtime: "docker", agent: UPDATE_AGENT },
      });
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: docker",
          "  console: attach",
          "  buildMarkerPath: serverfiles/version.txt",
          "",
        ].join("\n"),
      );

      const first = await runDesign(deps, { catalog: euCatalog() });
      expect(first.plan.gameServer?.agent).toEqual({
        ...UPDATE_AGENT,
        updateLimits: {
          ...UPDATE_AGENT.updateLimits,
          buildMarkerPath: "serverfiles/version.txt",
        },
      });
      expect(first.lines.some((line) => line.includes("game.buildMarkerPath"))).toBe(false);

      // Leaving game.buildMarkerPath out keeps the plan's existing buildMarkerPath and bytes.
      const before = await readFile(deps.paths.files.plan, "utf8");
      await writeDeclared(
        deps.paths.files.declared,
        "schemaVersion: 1\ngame:\n  runtime: docker\n  console: attach\n",
      );
      const second = await runDesign(deps, { catalog: euCatalog() });
      expect(second.plan.gameServer?.agent?.updateLimits?.buildMarkerPath).toBe(
        "serverfiles/version.txt",
      );
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    });

    it("sets buildMarkerPath on a native LinuxGSM game agent with game-update", async () => {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      await writeDeclared(
        deps.paths.files.declared,
        "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: valheimserver }\n",
      );
      const base = (await runDesign(deps, { catalog: euCatalog() })).plan;
      const nativeAgent = { ...UPDATE_AGENT, console: "linuxgsm" as const };
      await writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        gameServer: { ...base.gameServer, agent: nativeAgent },
      });
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: version.txt",
          "",
        ].join("\n"),
      );

      const result = await runDesign(deps, { catalog: euCatalog() });
      expect(result.plan.gameServer?.agent).toEqual({
        ...nativeAgent,
        updateLimits: {
          ...nativeAgent.updateLimits,
          buildMarkerPath: "version.txt",
        },
      });
      expect(result.lines.some((line) => line.includes("game.buildMarkerPath"))).toBe(false);
    });

    it("notes buildMarkerPath is unused when the agent lacks game-update", async () => {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      await writeDeclared(
        deps.paths.files.declared,
        "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: valheimserver }\n",
      );
      const base = (await runDesign(deps, { catalog: euCatalog() })).plan;
      const statusOnly = {
        enabled: true,
        console: "linuxgsm" as const,
        dataDir: "data",
        appDataPath: "/game-data",
        allowedActions: ["status" as const, "restart" as const],
      };
      await writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        gameServer: { ...base.gameServer, agent: statusOnly },
      });
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: version.txt",
          "",
        ].join("\n"),
      );

      const result = await runDesign(deps, { catalog: euCatalog() });
      expect(result.plan.gameServer?.agent).toEqual(statusOnly);
      expect(result.lines).toContain(
        "game.buildMarkerPath from opscrew/declared.yaml is not used: the game-server action agent does not allow game-update. Allow game-update in gameServer.agent of opscrew/plan.yaml to use it.",
      );
    });

    it("notes buildMarkerPath is unused and creates no agent when none exists", async () => {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: version.txt",
          "",
        ].join("\n"),
      );

      const result = await runDesign(deps, { catalog: euCatalog() });
      expect(result.plan.gameServer?.agent).toBeUndefined();
      expect(result.lines).toContain(
        "game.buildMarkerPath from opscrew/declared.yaml is not used: this plan has no enabled game-server action agent. Enable gameServer.agent with game-update in opscrew/plan.yaml to use it.",
      );
    });

    it("refuses serverfiles/ buildMarkerPath on a native plan without runtime", async () => {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      await writeDeclared(
        deps.paths.files.declared,
        "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: valheimserver }\n",
      );
      const base = (await runDesign(deps, { catalog: euCatalog() })).plan;
      const nativeAgent = { ...UPDATE_AGENT, console: "linuxgsm" as const };
      await writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        gameServer: { ...base.gameServer, agent: nativeAgent },
      });
      const before = await readFile(deps.paths.files.plan, "utf8");
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  console: linuxgsm",
          "  buildMarkerPath: serverfiles/version.txt",
          "",
        ].join("\n"),
      );

      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(
        /game\.buildMarkerPath.*write "version\.txt" instead.*plan\.yaml was not changed/,
      );
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    });

    it("rewrites carried-over buildMarkerPath on Docker -> native, then checks it", async () => {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      const base = (await runDesign(deps, { catalog: euCatalog() })).plan;
      const dockerAgent = {
        ...UPDATE_AGENT,
        dataDir: "data",
        appDataPath: "/data",
        console: "linuxgsm" as const,
        worldDir: "serverfiles/world",
        updateLimits: {
          ...UPDATE_AGENT.updateLimits,
          buildMarkerPath: "serverfiles/version.txt",
        },
      };
      await writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: { runtime: "docker", agent: dockerAgent },
        deployment: { ...base.deployment, lastApplyAt: "2026-12-01T00:00:00.000Z" },
      });
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "",
        ].join("\n"),
      );

      // Carried-over Docker path `serverfiles/version.txt` is rewritten to `version.txt` first
      // and passes native root validation.
      const moved = await runDesign(deps, { catalog: euCatalog() });
      expect(moved.plan.gameServer?.runtime).toBe("linuxgsm");
      expect(moved.plan.gameServer?.agent?.updateLimits?.buildMarkerPath).toBe("version.txt");

      // A carried-over path that STILL starts with `serverfiles/` after rewriting is caught after.
      await writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: {
          runtime: "docker",
          agent: {
            ...dockerAgent,
            updateLimits: {
              ...dockerAgent.updateLimits,
              buildMarkerPath: "serverfiles/serverfiles/version.txt",
            },
          },
        },
        deployment: { ...base.deployment, lastApplyAt: "2026-12-01T00:00:00.000Z" },
      });
      const beforeInvalid = await readFile(deps.paths.files.plan, "utf8");
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(
        /buildMarkerPath.*write "version\.txt" instead.*plan\.yaml was not changed/,
      );
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeInvalid);
    });

    it("checks declared game.buildMarkerPath for the new runtime without rewriting", async () => {
      const { deps } = await setupFixture("express-api", makeRequirements({ provider: "hetzner" }));
      const base = (await runDesign(deps, { catalog: euCatalog() })).plan;
      const dockerAgent = {
        ...UPDATE_AGENT,
        dataDir: "data",
        appDataPath: "/data",
        console: "linuxgsm" as const,
        worldDir: "serverfiles/world",
        updateLimits: {
          ...UPDATE_AGENT.updateLimits,
          buildMarkerPath: "serverfiles/version.txt",
        },
      };
      await writeArtifact("plan", deps.paths.files.plan, {
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: { runtime: "docker", agent: dockerAgent },
        deployment: { ...base.deployment, lastApplyAt: "2026-12-01T00:00:00.000Z" },
      });
      const before = await readFile(deps.paths.files.plan, "utf8");
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: serverfiles/version.txt",
          "",
        ].join("\n"),
      );

      // Explicitly declared `game.buildMarkerPath: serverfiles/version.txt` is NOT rewritten for
      // native; nativeGameRootIssue rejects it and leaves plan.yaml unchanged.
      await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(
        /game\.buildMarkerPath: starts with serverfiles\/.*write "version\.txt" instead/,
      );
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);

      // Declaring a valid native path replaces the old Docker buildMarkerPath cleanly.
      await writeDeclared(
        deps.paths.files.declared,
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: custom-version.txt",
          "",
        ].join("\n"),
      );
      const switched = await runDesign(deps, { catalog: euCatalog() });
      expect(switched.plan.gameServer?.runtime).toBe("linuxgsm");
      expect(switched.plan.gameServer?.agent?.updateLimits?.buildMarkerPath).toBe(
        "custom-version.txt",
      );
    });
  });
});
