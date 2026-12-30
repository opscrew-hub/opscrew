import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exists, OpsCrewError } from "@opscrew/core";
import { materializeFixture } from "@opscrew/core/testing";
import { EDGE_MEMORY_MB } from "@opscrew/iac-templates";
import {
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  type HealthCheck,
  type ProjectFacts,
  type Requirements,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAnalyze } from "../analyze";
import { runAwsDesign } from "../aws";
import { runAzureDesign } from "../azure";
import {
  applyDeclared,
  declaredForTarget,
  withDeclaredFacts,
  withoutDeclaredChanges,
} from "../declared";
import { sharedPartsDiffer, withSharedParts } from "../environments/shared-parts";
import { runGcpDesign } from "../gcp";
import { recordOwnServer } from "../shared";
import {
  autoBuild,
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  testPlan,
} from "../testing";
import { deriveCodeChanges } from "./code-changes";
import { keptEdits } from "./kept-edits";
import { buildDesignOptions } from "./options";
import { NO_WEB_RECREATE_NOTE, NO_WEB_TARGET_REASON, optionToPlan } from "./plan";
import { previewDesignOptions, runDesign } from "./run";
import { requireServerlessFit, serverlessTargetsFor } from "./serverless";
import { sizeFor } from "./sizing";

const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const NOW = new Date("2026-10-11T12:00:00.000Z");
const EXPECTED_REASON =
  "the app has no web process, which runs only on a server OpsCrew creates, your own server or your Kubernetes cluster";
const EXPECTED_RECREATE =
  "the app has no web process, so a new version starts once the old one stopped: two copies would both run its work";

function workerFacts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return makeFacts({
    name: "celery-bot",
    languages: ["python"],
    packageManager: "pip",
    frameworks: [{ name: "celery", path: "." }],
    appKind: "worker",
    services: [{ kind: "redis", evidence: ["dependency:celery[redis]"] }],
    ...overrides,
  });
}

async function setupFacts(facts: ProjectFacts, requirements: Requirements) {
  const root = await mkdtemp(join(tmpdir(), "opscrew-design-no-web-"));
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

async function expectRefused(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

function noWebPlan(healthCheck: HealthCheck, overrides: Partial<DeployPlan> = {}): DeployPlan {
  const base = testPlan();
  const { port: _port, healthPath: _healthPath, ...restApp } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    ...overrides,
    app: {
      ...restApp,
      ...(base.app.build === undefined ? {} : { build: { ...base.app.build, probe: "none" } }),
      healthCheck,
      ...overrides.app,
    },
    dns: { provider: "none", proxied: false },
    deploy: { strategy: "recreate", reason: EXPECTED_RECREATE },
  });
}

describe("feature 068 T6806: design without a web process", () => {
  it("exports the exact reason and recreate constants", () => {
    expect(NO_WEB_TARGET_REASON).toBe(EXPECTED_REASON);
    expect(NO_WEB_RECREATE_NOTE).toBe(EXPECTED_RECREATE);
  });

  describe("optionToPlan", () => {
    it.each([
      { label: "process", check: { kind: "process" as const } },
      {
        label: "command",
        check: { kind: "command" as const, command: "python -m bot.health" },
      },
    ])("writes a valid no-web plan for $label check", async ({ check }) => {
      const facts = workerFacts();
      const requirements = makeRequirements({
        provider: "hetzner",
        region: "eu-central",
        domain: "ignored.example.com",
        dnsProvider: "cloudflare",
      });
      const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
      if (!option) throw new Error("no option");
      const plan = optionToPlan(option, {
        facts,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(facts),
        noWeb: check,
      });

      expect(DeployPlanSchema.safeParse(plan).success).toBe(true);
      expect(plan.app.port).toBeUndefined();
      expect(plan.app.healthPath).toBeUndefined();
      expect(plan.app.healthCheck).toEqual(check);
      expect(plan.app.build?.probe).toBe("none");
      expect(plan.dns).toEqual({ provider: "none", proxied: false, www: false });
      expect(plan.deploy).toMatchObject({
        strategy: "recreate",
        reason: EXPECTED_RECREATE,
      });
    });
  });

  describe("deriveCodeChanges and sizing", () => {
    it("omits health-endpoint, port-config and trusted-proxy when noWeb is set or facts say worker", () => {
      const expressFacts = makeFacts({
        frameworks: [{ name: "express", path: "." }],
        port: 3000,
        envVars: [
          { name: "BOT_TOKEN", files: ["src/bot.ts"], clientExposed: false, secretLikely: true },
        ],
      });
      const signals = {
        hardcodedPortFiles: ["src/index.ts"],
        serverEntry: "src/index.ts",
      };
      const webChanges = deriveCodeChanges(
        expressFacts,
        "generated-dockerfile",
        undefined,
        signals,
        "hetzner",
      );
      expect(webChanges.map((c) => c.kind)).toContain("health-endpoint");
      expect(webChanges.map((c) => c.kind)).toContain("port-config");

      const noWebChanges = deriveCodeChanges(
        expressFacts,
        "generated-dockerfile",
        undefined,
        signals,
        "hetzner",
        true,
      );
      expect(noWebChanges.map((c) => c.kind)).not.toContain("health-endpoint");
      expect(noWebChanges.map((c) => c.kind)).not.toContain("port-config");
      expect(noWebChanges.map((c) => c.kind)).toContain("dockerfile");
      expect(noWebChanges.map((c) => c.kind)).toContain("env-example");

      const workerChanges = deriveCodeChanges(
        workerFacts(),
        "generated-dockerfile",
        undefined,
        signals,
        "hetzner",
      );
      expect(workerChanges.map((c) => c.kind)).not.toContain("health-endpoint");
      expect(workerChanges.map((c) => c.kind)).not.toContain("port-config");
    });

    it("sizes without the edge and kamal-proxy when noWeb is set or facts say worker", () => {
      const webSizing = sizeFor(makeFacts(), makeRequirements());
      expect(webSizing.edgeMb).toBe(EDGE_MEMORY_MB);

      const noWebSizing = sizeFor(
        makeFacts(),
        makeRequirements(),
        undefined,
        "caddy",
        undefined,
        true,
      );
      expect(noWebSizing.edgeMb).toBe(0);

      const workerSizing = sizeFor(workerFacts(), makeRequirements());
      expect(workerSizing.edgeMb).toBe(0);
    });
  });

  describe("declared helpers", () => {
    it("declaredForTarget never strips healthCheck and never reports it as not used", () => {
      const fragment: DeclaredApp = {
        schemaVersion: 1,
        app: {
          healthCheck: { kind: "command", command: "python -m bot.health" },
          memoryMb: 1024,
        },
      };
      for (const [kind, label] of [
        ["managed-cloud", "AWS"],
        ["serverless", "Cloudflare hosting"],
        ["serverless-static", "GitHub Pages"],
        ["hosting", "a hosting account"],
      ] as const) {
        const result = declaredForTarget(fragment, kind, label, "opscrew/declared.yaml");
        expect(result.declared?.app?.healthCheck).toEqual({
          kind: "command",
          command: "python -m bot.health",
        });
        expect(result.notUsed.join("\n")).not.toContain("healthCheck");
      }
    });

    it("withDeclaredFacts drops detected port and healthEndpoint when healthCheck is declared", () => {
      const facts = makeFacts({ port: 3000, healthEndpoint: "/health" });
      const merged = withDeclaredFacts(facts, {
        schemaVersion: 1,
        app: { healthCheck: { kind: "process" } },
      });
      expect(merged.port).toBeUndefined();
      expect(merged.healthEndpoint).toBeUndefined();
    });

    it("withoutDeclaredChanges drops health-endpoint and port-config when healthCheck is declared", () => {
      const facts = makeFacts({ frameworks: [{ name: "express", path: "." }], port: 3000 });
      const changes = deriveCodeChanges(facts, "generated-dockerfile", undefined, {
        hardcodedPortFiles: ["src/server.ts"],
        serverEntry: "src/server.ts",
      });
      const filtered = withoutDeclaredChanges(changes, {
        schemaVersion: 1,
        app: { healthCheck: { kind: "process" } },
      });
      expect(filtered.map((c) => c.kind)).not.toContain("health-endpoint");
      expect(filtered.map((c) => c.kind)).not.toContain("port-config");
    });

    it("applyDeclared reports the exact override line when healthCheck turns off a detected port", () => {
      const base = noWebPlan({ kind: "process" });
      const { plan, lines } = applyDeclared(
        base,
        { schemaVersion: 1, app: { healthCheck: { kind: "process" } } },
        makeFacts({ port: 3000 }),
      );
      expect(plan.app.healthCheck).toEqual({ kind: "process" });
      expect(lines).toEqual([
        "Used app.healthCheck from opscrew/declared.yaml; analyze found port 3000.",
      ]);

      // No override line when analyze found no port.
      expect(
        applyDeclared(
          base,
          { schemaVersion: 1, app: { healthCheck: { kind: "process" } } },
          makeFacts(),
        ).lines,
      ).toEqual([]);
    });
  });

  describe("keptEdits and shared-parts", () => {
    it("keeps a previous plan's healthCheck when it differs from fresh, and shares across environments", () => {
      const processFresh = noWebPlan({ kind: "process" });
      const commandShared = noWebPlan({ kind: "command", command: "python -m bot.health" });
      const kept = keptEdits(processFresh, undefined, commandShared);
      expect(kept.plan.app.healthCheck).toEqual({
        kind: "command",
        command: "python -m bot.health",
      });
      expect(kept.lines[0]).toContain("Kept app.healthCheck");

      // Multi-environment sharing: staging follows prod's healthCheck.
      const stagingPrev = noWebPlan({ kind: "process" });
      const synced = keptEdits(commandShared, stagingPrev, commandShared);
      expect(synced.plan.app.healthCheck).toEqual({
        kind: "command",
        command: "python -m bot.health",
      });
      expect(synced.lines.join("\n")).toContain("Set app.healthCheck");

      // #300: same command with a custom startPeriodSeconds is kept on later designs.
      const withStartPeriod = noWebPlan({
        kind: "command",
        command: "python -m bot.health",
        startPeriodSeconds: 300,
      });
      const keptStart = keptEdits(commandShared, undefined, withStartPeriod);
      expect(keptStart.plan.app.healthCheck).toEqual({
        kind: "command",
        command: "python -m bot.health",
        startPeriodSeconds: 300,
      });
      expect(keptStart.lines[0]).toContain("Kept app.healthCheck");
      expect(keptStart.lines[0]).toContain("start period 300s");
    });

    it("compares and copies app.healthCheck in shared-parts beside app.port", () => {
      const a = noWebPlan({ kind: "process" });
      const b = noWebPlan({ kind: "command", command: "python -m bot.health" });
      const c = noWebPlan({
        kind: "command",
        command: "python -m bot.health",
        startPeriodSeconds: 300,
      });
      expect(sharedPartsDiffer(a, a)).toEqual([]);
      expect(sharedPartsDiffer(a, b)).toEqual(["app.healthCheck"]);
      expect(sharedPartsDiffer(b, c)).toEqual(["app.healthCheck"]);

      const copied = withSharedParts(a, b);
      expect(copied.app.healthCheck).toEqual({ kind: "command", command: "python -m bot.health" });
      expect(copied.app.port).toBeUndefined();
      expect(copied.app.healthPath).toBeUndefined();
      expect(sharedPartsDiffer(b, copied)).toEqual([]);

      const copiedStart = withSharedParts(b, c);
      expect(copiedStart.app.healthCheck).toEqual({
        kind: "command",
        command: "python -m bot.health",
        startPeriodSeconds: 300,
      });
      expect(sharedPartsDiffer(c, copiedStart)).toEqual([]);

      // Web plan stays unchanged.
      const web = testPlan();
      expect(sharedPartsDiffer(web, web)).toEqual([]);
      const copiedWeb = withSharedParts(web, web);
      expect(copiedWeb.app.port).toBe(web.app.port);
      expect(copiedWeb.app.healthPath).toBe(web.app.healthPath);
      expect(copiedWeb.app.healthCheck).toBeUndefined();
    });

    it("compares and copies app.dependsOn with the companions it names (#617)", () => {
      const plain = noWebPlan({ kind: "process" });
      const image = { repository: "postgres", tag: "17", digest: `sha256:${"a".repeat(64)}` };
      const companions = [{ name: "pg", image, memoryMb: 256 }];
      const source = DeployPlanSchema.parse({
        ...plain,
        app: { ...plain.app, dependsOn: ["pg"] },
        companions,
      });
      expect(sharedPartsDiffer(source, DeployPlanSchema.parse({ ...plain, companions }))).toEqual([
        "app.dependsOn",
      ]);
      expect(withSharedParts(plain, source).app.dependsOn).toEqual(["pg"]);
      expect(withSharedParts(source, plain).app).not.toHaveProperty("dependsOn");
    });
  });

  describe("runDesign on the three fixtures (FR-6813)", () => {
    it.each([
      {
        label: "process",
        yaml: "schemaVersion: 1\napp:\n  healthCheck:\n    kind: process\n",
        expected: { kind: "process" } as HealthCheck,
      },
      {
        label: "command",
        yaml: "schemaVersion: 1\napp:\n  healthCheck:\n    kind: command\n    command: python -m bot.health\n",
        expected: { kind: "command", command: "python -m bot.health" } as HealthCheck,
      },
    ])(
      "fixture 1: declared fragment with $label check overrides detected port 3000",
      async ({ yaml, expected }) => {
        const root = await mkdtemp(join(tmpdir(), "opscrew-design-noweb-frag-"));
        await materializeFixture(join(EXAMPLES, "express-api"), root);
        const deps = await createTestPhaseDeps({ root });
        await runAnalyze(deps, { ai: false });
        await writeArtifact(
          "requirements",
          deps.paths.files.requirements,
          makeRequirements({
            provider: "hetzner",
            region: "eu-central",
            budgetMonthly: { amount: 40, currency: "EUR" },
          }),
        );
        await writeDeclared(deps.paths.files.declared, yaml);

        const first = await runDesign(deps, { catalog: euCatalog() });
        expect(first.plan.app.port).toBeUndefined();
        expect(first.plan.app.healthPath).toBeUndefined();
        expect(first.plan.app.healthCheck).toEqual(expected);
        expect(first.plan.app.build?.probe).toBe("none");
        expect(first.plan.dns).toEqual({ provider: "none", proxied: false, www: false });
        expect(first.plan.deploy).toMatchObject({
          strategy: "recreate",
          reason: EXPECTED_RECREATE,
        });
        expect(first.plan.codeChanges.some((c) => c.kind === "health-endpoint")).toBe(false);
        expect(first.plan.codeChanges.some((c) => c.kind === "port-config")).toBe(false);
        expect(first.lines).toContain(
          "Used app.healthCheck from opscrew/declared.yaml; analyze found port 3000.",
        );

        // Idempotent re-design.
        const before = await readFile(deps.paths.files.plan, "utf8");
        const second = await runDesign(deps, { catalog: euCatalog() });
        expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
        expect(second.plan).toEqual(first.plan);
      },
    );

    it("fixture 2: keeps app.healthCheck from a previous plan across re-design", async () => {
      const { deps } = await setupFacts(
        makeFacts({ port: 3000 }),
        makeRequirements({
          provider: "hetzner",
          region: "eu-central",
          budgetMonthly: { amount: 40, currency: "EUR" },
        }),
      );
      await writeDeclared(
        deps.paths.files.declared,
        "schemaVersion: 1\napp:\n  healthCheck:\n    kind: command\n    command: node check.js\n",
      );
      const first = await runDesign(deps, { catalog: euCatalog() });
      expect(first.plan.app.healthCheck).toEqual({ kind: "command", command: "node check.js" });

      // Remove healthCheck from declared.yaml; previous plan's healthCheck is kept.
      await writeDeclared(deps.paths.files.declared, "schemaVersion: 1\n");
      const second = await runDesign(deps, { catalog: euCatalog() });
      expect(second.plan.app.healthCheck).toEqual({ kind: "command", command: "node check.js" });
      expect(second.plan.app.port).toBeUndefined();
      expect(second.plan.deploy.strategy).toBe("recreate");
    });

    it("keeps app.healthCheck.startPeriodSeconds across re-design (#300)", async () => {
      const { deps } = await setupFacts(
        makeFacts({ port: 3000 }),
        makeRequirements({
          provider: "hetzner",
          region: "eu-central",
          budgetMonthly: { amount: 40, currency: "EUR" },
        }),
      );
      await writeDeclared(
        deps.paths.files.declared,
        "schemaVersion: 1\napp:\n  healthCheck:\n    kind: command\n    command: node check.js\n    startPeriodSeconds: 300\n",
      );
      const first = await runDesign(deps, { catalog: euCatalog() });
      expect(first.plan.app.healthCheck).toEqual({
        kind: "command",
        command: "node check.js",
        startPeriodSeconds: 300,
      });

      // Remove healthCheck from declared.yaml; previous plan's startPeriodSeconds is kept.
      await writeDeclared(deps.paths.files.declared, "schemaVersion: 1\n");
      const second = await runDesign(deps, { catalog: euCatalog() });
      expect(second.plan.app.healthCheck).toEqual({
        kind: "command",
        command: "node check.js",
        startPeriodSeconds: 300,
      });
    });

    it("fixture 3: proposes healthCheck process for a repository whose facts say appKind: worker", async () => {
      const { deps } = await setupFacts(
        workerFacts(),
        makeRequirements({
          provider: "hetzner",
          region: "eu-central",
          budgetMonthly: { amount: 40, currency: "EUR" },
        }),
      );
      const result = await runDesign(deps, { catalog: euCatalog() });
      expect(result.plan.app.port).toBeUndefined();
      expect(result.plan.app.healthPath).toBeUndefined();
      expect(result.plan.app.healthCheck).toEqual({ kind: "process" });
      expect(result.plan.app.build?.probe).toBe("none");
      expect(result.plan.dns).toEqual({ provider: "none", proxied: false, www: false });
      expect(result.plan.deploy).toMatchObject({
        strategy: "recreate",
        reason: EXPECTED_RECREATE,
      });
      expect(result.plan.codeChanges.some((c) => c.kind === "health-endpoint")).toBe(false);
      expect(result.plan.codeChanges.some((c) => c.kind === "port-config")).toBe(false);
    });

    it("supports an own server with access: public and no home", async () => {
      const { deps } = await setupFacts(
        workerFacts(),
        makeRequirements({
          provider: "own",
          region: undefined,
          budgetMonthly: { amount: 10, currency: "EUR" },
        }),
      );
      await recordOwnServer(deps.paths, {
        host: "203.0.113.10",
        port: 22,
        user: "root",
        agent: true,
        reachable: true,
        serve: "dns-only",
      });
      const result = await runDesign(deps, {
        ownServer: {
          facts: {
            vcpus: 2,
            memoryGb: 4,
            diskFreeGb: 40,
            arch: "amd64",
            os: "Ubuntu 24.04",
          },
        },
      });
      expect(result.plan.target).toMatchObject({ provider: "own", access: "public" });
      expect(result.plan.app.healthCheck).toEqual({ kind: "process" });
      expect(result.plan.app.port).toBeUndefined();
    });

    it("transitions cleanly from web to no-web and back to web via declared.yaml", async () => {
      const { deps } = await setupFacts(
        makeFacts({ port: 3000 }),
        makeRequirements({
          provider: "hetzner",
          region: "eu-central",
          domain: "app.example.com",
          dnsProvider: "cloudflare",
          budgetMonthly: { amount: 40, currency: "EUR" },
        }),
      );
      const webFirst = await runDesign(deps, { catalog: euCatalog() });
      expect(webFirst.plan.app.port).toBe(3000);
      expect(webFirst.plan.deploy.strategy).toBe("rolling");
      expect(webFirst.plan.dns.provider).toBe("cloudflare");

      // Switch to no-web via declared.yaml: deploy switches to recreate, dns to none.
      await writeDeclared(
        deps.paths.files.declared,
        "schemaVersion: 1\napp:\n  healthCheck:\n    kind: process\n",
      );
      const noWebNext = await runDesign(deps, { catalog: euCatalog() });
      expect(noWebNext.plan.app.port).toBeUndefined();
      expect(noWebNext.plan.app.healthCheck).toEqual({ kind: "process" });
      expect(noWebNext.plan.deploy.strategy).toBe("recreate");
      expect(noWebNext.plan.dns).toEqual({ provider: "none", proxied: false, www: false });

      // Switch back to web via declared.yaml: port 8080 restored, deploy back to rolling.
      await writeDeclared(deps.paths.files.declared, "schemaVersion: 1\napp:\n  port: 8080\n");
      const webAgain = await runDesign(deps, { catalog: euCatalog() });
      expect(webAgain.plan.app.port).toBe(8080);
      expect(webAgain.plan.app.healthCheck).toBeUndefined();
      expect(webAgain.plan.deploy.strategy).toBe("rolling");
      expect(webAgain.plan.dns).toMatchObject({
        provider: "cloudflare",
        domain: "app.example.com",
      });
    });

    it("leaves a web repository's design unchanged", async () => {
      const root = await mkdtemp(join(tmpdir(), "opscrew-design-web-unchanged-"));
      await materializeFixture(join(EXAMPLES, "express-api"), root);
      const deps = await createTestPhaseDeps({ root });
      await runAnalyze(deps, { ai: false });
      await writeArtifact(
        "requirements",
        deps.paths.files.requirements,
        makeRequirements({
          provider: "hetzner",
          region: "eu-central",
          domain: "api.example.com",
          dnsProvider: "cloudflare",
          budgetMonthly: { amount: 40, currency: "EUR" },
        }),
      );
      const result = await runDesign(deps, { catalog: euCatalog() });
      expect(result.plan.app.port).toBe(3000);
      expect(result.plan.app.healthPath).toBe("/health");
      expect(result.plan.app.healthCheck).toBeUndefined();
      expect(result.plan.deploy.strategy).toBe("rolling");
      expect(result.plan.dns).toMatchObject({ provider: "cloudflare", domain: "api.example.com" });
    });
  });

  describe("refused targets (FR-6803)", () => {
    it.each([
      { provider: "portainer" as const },
      { provider: "localhost" as const },
      { provider: "hosting" as const },
      { provider: "cloudflare-workers" as const },
      { provider: "github-pages" as const },
      { provider: "aws" as const },
      { provider: "azure" as const },
      { provider: "gcp" as const },
    ])(
      "stops design for a fragment with healthCheck on $provider with the exact reason (never 'not used')",
      async ({ provider }) => {
        const root = await mkdtemp(join(tmpdir(), `opscrew-design-refused-${provider}-`));
        await materializeFixture(join(EXAMPLES, "static-vite"), root);
        const deps = await createTestPhaseDeps({ root });
        await runAnalyze(deps, { ai: false });
        await writeArtifact(
          "requirements",
          deps.paths.files.requirements,
          makeRequirements({
            provider,
            ...(provider === "aws" || provider === "azure" || provider === "gcp"
              ? { region: "us-east" }
              : { region: undefined }),
            domain: "site.example.com",
            dnsProvider: "cloudflare",
            budgetMonthly: { amount: 100, currency: "USD" },
          }),
        );
        await writeDeclared(
          deps.paths.files.declared,
          "schemaVersion: 1\napp:\n  healthCheck:\n    kind: process\n",
        );

        const error = await expectRefused(runDesign(deps));
        expect(error.code).toBe("PHASE_PRECONDITION");
        expect(error.message).toContain(EXPECTED_REASON);
        expect(error.message).not.toContain("not used");
        expect(deps.reporter.text()).not.toContain("not used");
        expect(await exists(deps.paths.files.plan)).toBe(false);
      },
    );

    it("refuses a worker repository directly in managed-cloud and server-less designs", async () => {
      const facts = workerFacts();
      const awsReqs = makeRequirements({
        provider: "aws",
        region: "us-east",
        budgetMonthly: { amount: 100, currency: "USD" },
      });
      const { deps: awsDeps } = await setupFacts(facts, awsReqs);
      expect((await expectRefused(runAwsDesign(awsDeps))).message).toContain(EXPECTED_REASON);

      const { deps: azureDeps } = await setupFacts(
        facts,
        makeRequirements({
          provider: "azure",
          region: "us-east",
          budgetMonthly: { amount: 100, currency: "USD" },
        }),
      );
      expect((await expectRefused(runAzureDesign(azureDeps))).message).toContain(EXPECTED_REASON);

      const { deps: gcpDeps } = await setupFacts(
        facts,
        makeRequirements({
          provider: "gcp",
          region: "us-east",
          budgetMonthly: { amount: 100, currency: "USD" },
        }),
      );
      expect((await expectRefused(runGcpDesign(gcpDeps))).message).toContain(EXPECTED_REASON);

      expect(() =>
        requireServerlessFit("cloudflare-workers", facts, undefined, awsReqs, undefined),
      ).toThrow(EXPECTED_REASON);
      expect(() =>
        requireServerlessFit("github-pages", makeFacts(), undefined, awsReqs, undefined, true),
      ).toThrow(EXPECTED_REASON);
      expect(await serverlessTargetsFor(awsDeps.paths.root, facts, {})).toEqual([]);
      expect(await serverlessTargetsFor(awsDeps.paths.root, makeFacts(), {}, true)).toEqual([]);
    });

    it("refuses an own server behind a tunnel or at home", async () => {
      const { deps: tunnelDeps } = await setupFacts(
        workerFacts(),
        makeRequirements({ provider: "own", region: undefined }),
      );
      await recordOwnServer(tunnelDeps.paths, {
        host: "192.168.1.50",
        port: 22,
        user: "root",
        agent: true,
        reachable: false,
        serve: "tunnel",
      });
      const tunnelErr = await expectRefused(
        runDesign(tunnelDeps, {
          ownServer: {
            facts: { vcpus: 2, memoryGb: 4, diskFreeGb: 40, arch: "amd64", os: "Ubuntu 24.04" },
          },
        }),
      );
      expect(tunnelErr.code).toBe("PHASE_PRECONDITION");
      expect(tunnelErr.message).toContain("A server the internet cannot reach");
      expect(tunnelErr.message).toContain(EXPECTED_REASON);
      expect(await exists(tunnelDeps.paths.files.plan)).toBe(false);

      const { deps: homeDeps } = await setupFacts(
        workerFacts(),
        makeRequirements({ provider: "own", region: undefined }),
      );
      await recordOwnServer(homeDeps.paths, {
        host: "192.168.1.50",
        port: 22,
        user: "root",
        agent: true,
        home: {},
        serve: "dns-only",
      });
      const homeErr = await expectRefused(
        runDesign(homeDeps, {
          ownServer: {
            facts: { vcpus: 2, memoryGb: 4, diskFreeGb: 40, arch: "amd64", os: "Ubuntu 24.04" },
          },
        }),
      );
      expect(homeErr.code).toBe("PHASE_PRECONDITION");
      expect(homeErr.message).toContain(EXPECTED_REASON);
      expect(await exists(homeDeps.paths.files.plan)).toBe(false);
    });

    it("refuses previewDesignOptions on a refused target for a no-web app", async () => {
      const { deps } = await setupFacts(
        workerFacts(),
        makeRequirements({ provider: "portainer", region: undefined }),
      );
      const err = await expectRefused(previewDesignOptions(deps));
      expect(err.code).toBe("PHASE_PRECONDITION");
      expect(err.message).toContain(EXPECTED_REASON);
      expect(err.hint).toContain("app.port in opscrew/declared.yaml");
    });

    it("refuses an HTTP-route cron job on a no-web plan with PHASE_PRECONDITION", async () => {
      const facts = workerFacts({
        cronJobs: [{ schedule: "0 5 * * *", route: "/api/cron/cleanup", source: "vercel.json" }],
      });
      const requirements = makeRequirements({
        provider: "hetzner",
        region: "eu-central",
        budgetMonthly: { amount: 40, currency: "EUR" },
      });
      const { deps } = await setupFacts(facts, requirements);

      const err = await expectRefused(runDesign(deps, { catalog: euCatalog() }));
      expect(err.code).toBe("PHASE_PRECONDITION");
      expect(err.message).toContain("/api/cron/cleanup");
      expect(err.message).toContain("no web process");
      expect(err.hint).toContain("command");
      expect(err.hint).toContain("app.port");
      expect(await exists(deps.paths.files.plan)).toBe(false);

      const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
      if (!option) throw new Error("no option");
      expect(() =>
        optionToPlan(option, {
          facts,
          requirements,
          now: NOW,
          codeChanges: [],
          build: autoBuild(facts),
          noWeb: { kind: "process" },
        }),
      ).toThrow(OpsCrewError);
    });

    it("honors explicit noWeb: false over appKind: worker in requireServerlessFit", () => {
      const facts = workerFacts({ services: [] });
      const reqs = makeRequirements({
        provider: "cloudflare-workers",
        domain: "site.example.com",
        dnsProvider: "cloudflare",
      });
      const site = {
        dir: ".",
        render: "static" as const,
        tool: "node" as const,
        packageManager: "npm" as const,
        command: "npm run build",
        outputDir: "dist",
        serverNeeds: [],
        spa: true,
      };
      expect(() =>
        requireServerlessFit("cloudflare-workers", facts, site, reqs, undefined),
      ).toThrow(EXPECTED_REASON);
      expect(() =>
        requireServerlessFit("cloudflare-workers", facts, site, reqs, undefined, false),
      ).not.toThrow();
    });
  });
});
