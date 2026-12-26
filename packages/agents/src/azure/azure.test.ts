import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudProviderDefinition,
  ManagedCloudSecretWrite,
  PlanSummary,
} from "@opscrew/contracts";
import {
  ApprovalGate,
  CostLedger,
  MemoryApprovalStore,
  MemoryAuditLog,
  OpsCrewError,
  Redactor,
  resolveProjectPaths,
} from "@opscrew/core";
import {
  type Architecture,
  type AzurePreset,
  type AzureTarget,
  type DeclaredApp,
  DeclaredAppSchema,
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhaseDeps } from "../context";
import { applyCloudChoices } from "../design/cloud-choices";
import type { DriftReport } from "../drift";
import { findSavedPlan } from "../provision";
import { followingPlans } from "../provision/more-plans";
import { fakeManagedZone } from "../shared/__fixtures__/cloudflare-zone";
import { writeManagedState } from "../testing/managed-cloud";
import {
  planAzureRetarget,
  runAzureAdvise,
  runAzureDesign,
  runAzureDestroy,
  runAzureDrift,
  runAzureLogs,
  runAzureProvision,
  runAzureRotateSecrets,
  runAzureSnapshotList,
  runAzureSnapshotTake,
  runAzureStatus,
  runAzureVerify,
} from "./index";

const PLAN_HASH = "c".repeat(64);
const DESTROY_HASH = "d".repeat(64);

/** The infrastructure files a drift report names. */
const driftedFiles = ({ files }: DriftReport) => [...files.changed, ...files.created];

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function sampleFacts(): ProjectFacts {
  return {
    name: "shop-api",
    languages: ["typescript"],
    packageManager: "pnpm",
    frameworks: [{ name: "nextjs", path: "." }],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    port: 3000,
    runtimeVersions: { node: "22" },
    envVars: [
      {
        name: "APP_SECRET",
        files: ["src/auth.ts"],
        clientExposed: false,
        secretLikely: true,
      },
      {
        name: "DATABASE_URL",
        files: ["src/db.ts"],
        clientExposed: false,
        secretLikely: true,
        urlScheme: "postgres",
      },
    ],
    services: [
      { kind: "postgres", evidence: ["DATABASE_URL"], variable: "DATABASE_URL" },
      { kind: "redis", evidence: ["REDIS_URL"], variable: "REDIS_URL" },
    ],
    docker: {},
    healthEndpoint: "/api/health",
    monorepo: false,
    appDir: ".",
    git: { owner: "acme", repo: "shop", defaultBranch: "main" },
  };
}

function sampleArchitecture(): Architecture {
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-27T12:00:00.000Z",
    generator: { tool: "opscrew", version: "0.2.12" },
    facts: sampleFacts(),
    summary: "Next.js fullstack app with Postgres and Redis.",
    risks: [],
    aiEnriched: false,
  };
}

function sampleRequirements(): Requirements {
  return {
    schemaVersion: 1,
    answeredAt: "2026-11-27T12:00:00.000Z",
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 80, currency: "USD" },
    provider: "azure",
    region: "eu-central",
    uptime: "standard",
    dataCriticality: "important",
    keepExternalServices: {},
    domain: "shop.example.com",
    dnsProvider: "cloudflare",
  };
}

async function createTestDeps(options?: {
  approve?: boolean;
  confirmText?: string;
  fetch?: PhaseDeps["fetch"];
}): Promise<{ deps: PhaseDeps; audit: MemoryAuditLog; root: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-azure-agent-"));
  tempDirs.push(root);
  const paths = resolveProjectPaths(root, { homedir: path.join(root, ".home") });
  const audit = new MemoryAuditLog();
  const approvals = new ApprovalGate({
    handler: {
      request: async () => ({
        approved: options?.approve ?? true,
        approver: "tester",
        decidedAt: "2026-11-27T12:00:00.000Z",
        ...(options?.confirmText === undefined ? {} : { confirmation: options.confirmText }),
      }),
    },
    store: new MemoryApprovalStore(),
    audit,
  });
  const deps: PhaseDeps = {
    paths,
    reporter: {
      info: vi.fn(),
      step: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      success: vi.fn(),
    },
    approvals,
    audit,
    state: {} as PhaseDeps["state"],
    costs: new CostLedger(path.join(root, ".opscrew", "costs.jsonl")),
    runner: {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 })),
    },
    fetch:
      options?.fetch ??
      (vi.fn(async () => new Response("ok", { status: 200 })) as unknown as PhaseDeps["fetch"]),
    env: {},
    clock: { now: () => new Date("2026-11-27T12:00:00.000Z") },
    redactor: new Redactor(),
    interactive: false,
    version: "0.2.12",
  };
  await writeArtifact("architecture", paths.files.architecture, sampleArchitecture());
  await writeArtifact("requirements", paths.files.requirements, sampleRequirements());
  return { deps, audit, root };
}

function fakeConnector(overrides?: Partial<ManagedCloudConnector>): ManagedCloudConnector {
  return {
    verifyCredentials: vi.fn(async () => ({
      ok: true,
      accountId: "sub-0000-1111",
      principalArn: "azure:subscription:Dev",
    })),
    readStatus: vi.fn(async () => ({
      healthy: true,
      region: "westeurope",
      accountId: "sub-0000-1111",
      compute: {
        kind: "container-apps",
        status: "Running",
        endpoint: "https://shop.example.com",
      },
      services: [{ name: "postgres", service: "flexible-postgres", status: "Ready" }],
      alarms: [],
    })),
    readLogs: vi.fn(async () => [
      { timestamp: "2026-11-27T12:00:00.000Z", stream: "app", message: "ready on 3000" },
    ]),
    writeSecrets: vi.fn(async ({ secrets }: { secrets: readonly ManagedCloudSecretWrite[] }) => ({
      written: secrets.map((s) => s.name),
    })),
    listSnapshots: vi.fn(async () => [
      {
        id: "bkp-20261127",
        service: "flexible-postgres",
        engine: "postgres",
        createdAt: "2026-11-27T11:00:00.000Z",
        status: "Automatic",
      },
    ]),
    takeSnapshot: vi.fn(async ({ snapshotId, service }) => ({
      id: snapshotId,
      service,
      engine: "postgres",
      createdAt: "2026-11-27T12:00:00.000Z",
      status: "Completed",
    })),
    ...overrides,
  };
}

function fakeEngine(options?: {
  planJson?: unknown;
  planHash?: string;
  hasDestroy?: boolean;
  deleteCount?: number;
  outputs?: Record<string, unknown>;
  applyResult?: IacApplyResult;
}): IacEngine & { applied: boolean; applyCalls: number } {
  const engine = {
    applied: false,
    applyCalls: 0,
    info: { name: "tofu" as const, version: "1.11.0", binary: "/usr/bin/tofu" },
    init: vi.fn(async () => undefined),
    validate: vi.fn(async () => ({ valid: true, diagnostics: [] })),
    plan: vi.fn(async (_dir, planFile, opts): Promise<PlanSummary> => {
      const destroy = opts?.destroy === true || options?.hasDestroy === true;
      const deleteCount = options?.deleteCount ?? (destroy ? 3 : 0);
      return {
        engine: { name: "tofu", version: "1.11.0", binary: "/usr/bin/tofu" },
        dir: _dir,
        planFile,
        planHash: options?.planHash ?? (destroy ? DESTROY_HASH : PLAN_HASH),
        createdAt: "2026-11-27T12:00:00.000Z",
        changes: [
          {
            address: "azurerm_resource_group.app",
            type: "azurerm_resource_group",
            name: "app",
            provider: "registry.opentofu.org/hashicorp/azurerm",
            action: destroy ? "delete" : "create",
          },
        ],
        counts: { create: destroy ? 0 : 1, update: 0, delete: deleteCount, replace: 0 },
        hasDestroy: destroy,
        planJson: options?.planJson ?? {
          resource_changes: [
            {
              address: "azurerm_log_analytics_workspace.app",
              type: "azurerm_log_analytics_workspace",
              change: { actions: ["create"], after: { retention_in_days: 30 } },
            },
          ],
        },
      };
    }),
    apply: vi.fn(async (): Promise<IacApplyResult> => {
      engine.applied = true;
      engine.applyCalls += 1;
      if (options?.applyResult !== undefined) return options.applyResult;
      return { ok: true, outputs: options?.outputs ?? {}, log: "Apply complete!" };
    }),
    output: vi.fn(async () => options?.outputs ?? {}),
    providerSchemas: vi.fn(async () => ({})),
    stateResources: vi.fn(async () => []),
    untaint: vi.fn(async () => undefined),
    stateRemove: vi.fn(async () => undefined),
    importResource: vi.fn(async () => undefined),
  };
  return engine;
}

/** A resource as the infrastructure's state has it. */
const inState = (type: string, name: string, attributes: object) => ({
  mode: "managed",
  type,
  name,
  instances: [{ attributes }],
});

/** The state of an app that `preset` made, with its disk of `gigabytes`. */
function deployedAs(preset: AzurePreset, mysql = false, gigabytes = 32) {
  const ha = preset === "production-ha";
  const lean = preset === "lean";
  const template = {
    min_replicas: ha ? 2 : 1,
    max_replicas: ha ? 10 : 6,
    container: [{ cpu: ha ? 1 : 0.5, memory: ha ? "2Gi" : "1Gi" }],
  };
  return [
    inState("azurerm_virtual_network", "app", { name: "vnet-opscrew-shop-api-prod" }),
    inState("azurerm_subnet", "app", {
      resource_group_name: "rg-opscrew-shop-api-prod",
      virtual_network_name: "vnet-opscrew-shop-api-prod",
    }),
    ...(lean
      ? [
          inState("azurerm_service_plan", "app", { sku_name: "B1" }),
          inState("azurerm_linux_web_app", "app", { name: "opscrew-shop-api-prod-0a1b2c3d" }),
        ]
      : [
          inState("azurerm_container_app_environment", "app", { zone_redundancy_enabled: ha }),
          inState("azurerm_container_app", "app", { template: [template] }),
        ]),
    inState(`azurerm_${mysql ? "mysql" : "postgresql"}_flexible_server`, "app", {
      name: "opscrew-shop-api-prod-0a1b2c3d-db",
      version: mysql ? "8.4" : "16",
      sku_name: lean
        ? "B_Standard_B1ms"
        : mysql
          ? "GP_Standard_D2ads_v5"
          : ha
            ? "GP_Standard_D2ds_v5"
            : "B_Standard_B2s",
      high_availability: ha ? [{ mode: "ZoneRedundant" }] : [],
      backup_retention_days: ha ? 35 : 7,
      geo_redundant_backup_enabled: ha,
      ...(mysql
        ? { public_network_access: "Disabled", storage: [{ size_gb: gigabytes }] }
        : { public_network_access_enabled: false, storage_mb: gigabytes * 1024 }),
    }),
    inState("azapi_resource", "cache", {
      body: {
        value: {
          sku: { name: ha ? "Balanced_B1" : "Balanced_B0" },
          properties: { highAvailability: ha ? "Enabled" : "Disabled" },
        },
        type: ["object", {}],
      },
    }),
    inState("azurerm_storage_account", "app", {
      name: "stshopapiprod0a1b2c3d",
      account_replication_type: ha ? "GRS" : "LRS",
    }),
    inState("azurerm_log_analytics_workspace", "app", { retention_in_days: ha ? 90 : 30 }),
  ];
}

/** The engine's plans change nothing (the infrastructure is as the files say). */
function unchanged<T extends IacEngine>(engine: T): T {
  const plan = engine.plan.bind(engine);
  engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => ({
    ...(await plan(...args)),
    changes: [],
    counts: { create: 0, update: 0, delete: 0, replace: 0 },
    hasDestroy: false,
    planJson: {},
  }));
  return engine;
}

describe("Azure core phase orchestration (Feature 038 T3806)", () => {
  it("fails closed by default when @opscrew/provider-azure is not installed", async () => {
    const { deps } = await createTestDeps();
    await expect(runAzureDesign(deps, { optionId: "azure-lean" })).rejects.toThrow(
      /not installed yet/,
    );
  });

  it("designs Azure presets, applies --set overrides, and persists validated plan.yaml", async () => {
    const { deps } = await createTestDeps();
    const res = await runAzureDesign(deps, {
      optionId: "azure-balanced",
      setFlags: ["compute=app-service"],
      allowWorkspaceFallback: true,
    });
    expect(res.options.map((o) => o.id)).toEqual([
      "azure-lean",
      "azure-balanced",
      "azure-production-ha",
    ]);
    expect(res.target.provider).toBe("azure");
    expect(res.target.compute).toBe("app-service");
    expect(res.appliedOverrides).toHaveLength(1);
    const saved = await readFile(deps.paths.files.plan, "utf8");
    expect(saved).toContain("provider: azure");
    expect(saved).toContain("app-service");
  });

  it("isn't offered to an app that only works in the background, which nothing could ask", async () => {
    const { deps } = await createTestDeps();
    await expect(
      runAzureDesign(deps, {
        optionId: "azure-lean",
        facts: { ...sampleFacts(), appKind: "worker" },
        allowWorkspaceFallback: true,
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("not offered for this app"),
    });
  });

  it("takes PostgreSQL's extensions from the declared file, and says that is all it takes (#540)", async () => {
    const { deps } = await createTestDeps();
    const declared = (extensions: string[], enabled = true) =>
      DeclaredAppSchema.parse({
        schemaVersion: 1,
        services: [{ kind: "postgres", enabled, options: { extensions } }],
      });
    const design = (given: ReturnType<typeof declared>, setFlags: string[] = []) =>
      runAzureDesign(deps, {
        optionId: "azure-lean",
        declared: given,
        setFlags,
        allowWorkspaceFallback: true,
      });
    const extensions = ({ target }: { target: AzureTarget }) =>
      target.components.database?.config.extensions;

    const made = await design(declared(["vector", "pg_trgm"]));
    expect(extensions(made)).toBe("vector,pg_trgm");
    expect(await readFile(deps.paths.files.plan, "utf8")).toContain("extensions: vector,pg_trgm");
    const said = made.lines.join("\n");
    expect(said).toMatch(/CREATE EXTENSION/);
    expect(said).toMatch(
      /services from \S*declared\.yaml, Azure uses only PostgreSQL.s extensions/,
    );
    expect(said).not.toMatch(/services from \S+ is not used on Azure/);

    const off = await design(declared(["vector"], false));
    expect(extensions(off)).toBeUndefined();
    expect(off.lines.join("\n")).toMatch(/services from \S+ is not used on Azure/);
    // The command's own choice goes first.
    const chosen = await design(declared(["vector"]), ["database.extensions=citext"]);
    expect(extensions(chosen)).toBe("citext");
  });

  describe("a later design (#540)", () => {
    const VNET =
      "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/core";
    const FLAGS = [
      `pins.existingVnetId=${VNET}`,
      "network.config.appSubnetCidr=10.42.20.0/23",
      "network.dbSubnetCidr=10.42.22.0/24",
      "database.extensions=vector",
      "database.sku=B_Standard_B2ms",
      "compute.service=app-service",
      "compute.sku=P0v3",
      "observability.logsRetentionDays=60",
      "region=northeurope",
      "pins.region=northeurope",
    ];
    const setUp = async () => {
      const { deps } = await createTestDeps();
      const design = (setFlags: string[] = [], declared?: DeclaredApp) =>
        runAzureDesign(deps, {
          optionId: "azure-lean",
          setFlags,
          allowWorkspaceFallback: true,
          ...(declared === undefined ? {} : { declared }),
        });
      return { deps, design };
    };
    /** Everything the design decides, without who decided it. */
    const decided = ({ target }: { target: AzureTarget }) => {
      const { choices: _choices, ...rest } = target;
      return rest;
    };

    it("keeps everything --set gave, and says so", async () => {
      const { deps, design } = await setUp();
      const first = await design(FLAGS);
      expect(first.target).toMatchObject({
        compute: "app-service",
        region: "northeurope",
        pins: { existingVnetId: VNET, region: "northeurope" },
        observability: { logsRetentionDays: 60 },
      });
      const second = await design();
      expect(decided(second)).toEqual(decided(first));
      expect(second.lines.join("\n")).toMatch(
        /Kept from the earlier design: .*network\.dbSubnetCidr=10\.42\.22\.0\/24.*target\.choices/,
      );
      expect(decided(await design())).toEqual(decided(first));

      // A plan from before OpsCrew wrote the settings down.
      const plan = await readArtifact("plan", deps.paths.files.plan);
      if (plan.target.provider !== "azure") throw new Error("not Azure's plan");
      delete plan.target.choices;
      await writeArtifact("plan", deps.paths.files.plan, plan);
      expect(decided(await design())).toEqual(decided(first));
    });

    it("takes a new value over a kept one, by any name of the setting", async () => {
      const { design } = await setUp();
      await design(FLAGS);
      const changed = await design([
        "network.appSubnetCidr=10.42.40.0/23",
        "compute=container-apps",
      ]);
      expect(changed.target.compute).toBe("container-apps");
      expect(changed.target.components.network?.config).toMatchObject({
        appSubnetCidr: "10.42.40.0/23",
        dbSubnetCidr: "10.42.22.0/24",
      });
      const choices = changed.target.choices ?? [];
      expect(choices.filter((one) => one.includes("appSubnetCidr"))).toEqual([
        "network.appSubnetCidr=10.42.40.0/23",
      ]);
      // The size was the other service's.
      expect(choices.filter((one) => one.startsWith("compute"))).toEqual([
        "compute=container-apps",
      ]);
    });

    it("leaves a deployed app on its compute and its database, and moves one that isn't there", async () => {
      const { deps } = await setUp();
      const design = async (preset: string, ...setFlags: string[]) => {
        const optionId = `azure-${preset}`;
        const done = await runAzureDesign(deps, {
          optionId,
          setFlags,
          allowWorkspaceFallback: true,
        });
        const { compute, choices, components } = done.target;
        const { lines, warnings } = done;
        const moves = warnings.filter((one) => /another address/.test(one));
        return { compute, choices, sku: components.database?.config.sku, lines, moves };
      };
      /** The plan as OpsCrew's own choice was before, listed (`[]`) or from before it was. */
      const before = async (preset: string, choices: string[] | undefined) => {
        const old = ["compute=container-apps"];
        if (preset === "balanced") old.push("database.sku=B_Standard_B2ms");
        await design(preset, ...old);
        const plan = await readArtifact("plan", deps.paths.files.plan);
        if (plan.target.provider !== "azure") throw new Error("not Azure's plan");
        const { choices: _choices, ...target } = plan.target;
        const listed = choices === undefined ? {} : { choices };
        await writeArtifact("plan", deps.paths.files.plan, {
          ...plan,
          target: { ...target, ...listed },
        });
        return plan;
      };
      for (const listed of [undefined, []]) {
        await before("lean", listed);
        expect(await design("lean")).toMatchObject({ compute: "app-service", choices: [] });
        await before("balanced", listed);
        expect(await design("balanced")).toMatchObject({ sku: "B_Standard_B2s", choices: [] });
      }

      await writeManagedState(deps, await before("lean", undefined));
      for (const listed of [undefined, []]) {
        await before("lean", listed);
        const kept = await design("lean");
        // Nobody chose it, so the plan doesn't list it as a choice.
        expect(kept).toMatchObject({ compute: "container-apps", choices: [] });
        expect(kept.lines.join("\n")).toMatch(
          /The app stays on container-apps.*--set compute=app-service.*with its address/,
        );
        expect(await design("lean")).toMatchObject({ compute: "container-apps", choices: [] });
        expect(await design("lean", "compute=app-service")).toMatchObject({
          compute: "app-service",
          choices: ["compute=app-service"],
        });

        await before("balanced", listed);
        const database = await design("balanced");
        expect(database).toMatchObject({ sku: "B_Standard_B2ms", choices: [] });
        expect(database.lines.join("\n")).toMatch(
          /database\.sku=B_Standard_B2ms.*would choose database\.sku=B_Standard_B2s for it now/,
        );
        expect(await design("balanced")).toMatchObject({ sku: "B_Standard_B2ms", choices: [] });
        expect(await design("balanced", "database.sku=B_Standard_B2s")).toMatchObject({
          sku: "B_Standard_B2s",
          choices: ["database.sku=B_Standard_B2s"],
        });
        // Another option is a choice of its own.
        await before("balanced", listed);
        const moved = await design("lean");
        expect(moved).toMatchObject({
          compute: "app-service",
          moves: [
            expect.stringMatching(
              /azure-lean .*from container-apps to app-service.*another address.*down until its next deploy.*from B_Standard_B2ms to B_Standard_B1ms/,
            ),
          ],
        });
        // It is also what the terminal shows.
        expect(deps.reporter.warn).toHaveBeenCalledWith(moved.moves[0]);
        expect([kept, database].flatMap(({ moves }) => moves)).toEqual([]);
      }
    });

    it("moves nothing of a deployed app when OpsCrew picks the option itself", async () => {
      const { deps } = await setUp();
      const options = { allowWorkspaceFallback: true };
      const flags = ["compute.minReplicas=2"];
      const optionId = "azure-production-ha";
      const first = await runAzureDesign(deps, { ...options, optionId, setFlags: flags });
      await writeManagedState(deps, await readArtifact("plan", deps.paths.files.plan));
      const { target, warnings } = await runAzureDesign(deps, options);
      expect(target.preset).not.toBe(first.target.preset);
      expect(target.compute).toBe(first.target.compute);
      expect(target.components.compute?.config).toMatchObject({ minReplicas: 2 });
      expect(target.components.database?.config).toEqual(first.target.components.database?.config);
      expect(warnings.join("\n")).not.toContain("The app is deployed, and");
    });

    describe("of a deployed app, by what is there", () => {
      /** An app that `preset` made, and the later designs of it. */
      const deployed = async (
        preset: AzurePreset,
        mysql = false,
        given: { ownDns?: true; gigabytes?: number; flags?: string[]; more?: object[] } = {},
      ) => {
        const { deps } = await setUp();
        const { files } = deps.paths;
        if (given.ownDns === true) {
          const answers = await readArtifact("requirements", files.requirements);
          await writeArtifact("requirements", files.requirements, {
            ...answers,
            dnsProvider: "none",
          });
        }
        const architecture = await readArtifact("architecture", files.architecture);
        const storage = { kind: "s3" as const, evidence: ["dependency:@aws-sdk/client-s3"] };
        const services = [
          ...architecture.facts.services.map((one) =>
            mysql && one.kind === "postgres" ? { ...one, kind: "mysql" as const } : one,
          ),
          storage,
        ];
        const facts = { ...architecture.facts, services };
        await writeArtifact("architecture", files.architecture, { ...architecture, facts });
        const run = async (
          preview: boolean,
          optionId: string | undefined,
          setFlags: readonly string[],
        ) => {
          const { target, warnings, lines } = await runAzureDesign(deps, {
            ...(optionId === undefined ? {} : { optionId }),
            ...(preview ? { preview: true } : {}),
            setFlags,
            allowWorkspaceFallback: true,
          });
          const loses = warnings.filter((one) => one.startsWith("The app is deployed, and"));
          return { target, lines: lines.join("\n"), loses: loses.join("\n") };
        };
        const design = (optionId?: string, ...setFlags: string[]) => run(false, optionId, setFlags);
        /** The same, and the plan stays as it is. */
        const preview = (optionId?: string, ...setFlags: string[]) => run(true, optionId, setFlags);
        const { target } = await design(`azure-${preset}`, ...(given.flags ?? []));
        const resources = [
          ...deployedAs(preset, mysql, given.gigabytes),
          ...(target.components.edge?.service === "azure-front-door"
            ? [inState("azurerm_cdn_frontdoor_profile", "app", {})]
            : []),
          ...(given.more ?? []),
        ];
        await writeManagedState(deps, await readArtifact("plan", files.plan), { resources });
        expect((await design(`azure-${preset}`)).loses).toBe("");
        return { deps, design, preview, target };
      };

      /** Each thing that `loses` says goes, with the command that it says keeps it. */
      const commandsIn = (loses: string) =>
        [...loses.matchAll(/([^(]*) \((?:`azure-lean` has none: )?`opscrew design ([^`]+)`/g)].map(
          ([, before = "", command = ""]) => ({
            subject: (before.split(". ").at(-1) ?? "").trim().split(" ").slice(0, 4).join(" "),
            option: /--option (\S+)/.exec(command)?.[1],
            flags: [...command.matchAll(/--set (\S+)/g)].map(([, flag = ""]) => flag),
          }),
        );
      const OPTIONS = ["lean", "balanced", "production-ha"] as const;
      const MOVES = OPTIONS.flatMap((from) =>
        OPTIONS.filter((to) => to !== from).flatMap((to) =>
          (["postgres", "mysql"] as const).map((engine) => ({ from, to, engine })),
        ),
      );

      it.each(MOVES)(
        "keeps by each command what it says goes from azure-$from to azure-$to with $engine",
        async ({ from, to, engine }) => {
          const { preview } = await deployed(from, engine === "mysql", { ownDns: true });
          const { loses } = await preview(`azure-${to}`);
          const commands = commandsIn(loses);
          expect(commands.length).toBeGreaterThan(1);
          for (const { subject, option, flags } of commands) {
            // With the option again, and as the command stands.
            for (const again of [option ?? `azure-${to}`, option]) {
              const by = `${subject}: ${again} ${flags.join(" ")}`;
              const kept = (await preview(again, ...flags)).loses;
              expect(kept, by).not.toContain(subject);
              if (subject.startsWith("Its compute")) {
                expect(kept, by).not.toMatch(/Its (Container App|web app|server) is deleted/);
              }
            }
          }
        },
      );

      it.each([
        ["postgres", 64, 128],
        ["mysql", 45, 100],
      ] as const)(
        "keeps the disk of a %s database that has grown, and says where to enlarge it",
        async (engine, gigabytes, other) => {
          const { design, preview, target } = await deployed("balanced", engine === "mysql", {
            gigabytes,
          });
          const later = await design("azure-balanced");
          const { database } = later.target.components;
          expect(database?.config.storageGb).toBe(gigabytes);
          expect(database?.monthlyCostUsd).toBeCloseTo(
            (target.components.database?.monthlyCostUsd ?? 0) + (gigabytes - 32) * 0.115 * 1.08,
            1,
          );
          expect(later.lines).toMatch(
            new RegExp(
              `disk of the app's database has ${gigabytes} GB.*never changes its size.*Compute \\+ storage`,
            ),
          );
          // The size that it has is nobody's choice once the disk grows again.
          const same = await design("azure-balanced", `database.storageGb=${gigabytes}`);
          expect(same.target.choices).toEqual([]);

          // A new server takes the size that is chosen for it, else the one that is there.
          const anew = "database.geoRedundantBackup=true";
          const size = async (...flags: string[]) =>
            (await preview("azure-balanced", anew, ...flags)).target.components.database?.config
              .storageGb;
          expect(await size()).toBe(gigabytes);
          expect(await size(`database.storageGb=${other}`)).toBe(other);
          // A choice that waits for the new server isn't lost.
          await design("azure-balanced", anew, `database.storageGb=${other}`);
          const waiting = await design("azure-balanced");
          expect(waiting.target.components.database?.config.storageGb).toBe(other);
        },
      );

      it("keeps a database open that the user opened, with the reason", async () => {
        const { deps, design, preview } = await deployed("balanced");
        const { plan: file } = deps.paths.files;
        const plan = await readArtifact("plan", file);
        if (plan.target.provider !== "azure") throw new Error("not Azure's plan");
        const open = { ...plan.target.guardrails, privateDatabase: false };
        const reason = "A reporting tool outside Azure reads it.";
        const exceptions = [{ guardrail: "privateDatabase" as const, reason }];
        const opened = { ...plan.target, guardrails: open, exceptions };
        await writeArtifact("plan", file, { ...plan, target: opened });
        const resources = deployedAs("balanced").map((one) =>
          one.type === "azurerm_postgresql_flexible_server"
            ? inState(one.type, one.name, {
                ...one.instances[0]?.attributes,
                public_network_access_enabled: true,
              })
            : one,
        );
        await writeManagedState(deps, plan, { resources });
        for (const _again of [1, 2]) {
          const { target, loses } = await design("azure-balanced");
          expect(target.guardrails.privateDatabase).toBe(false);
          expect(target.exceptions).toEqual(exceptions);
          expect(loses).toBe("");
        }
        // Closing it is still a choice, and the command that undoes it works.
        const closes = await design("azure-balanced", "guardrails.privateDatabase=true");
        const [command] = commandsIn(closes.loses);
        expect(command?.flags).toEqual(["guardrails.privateDatabase=false"]);
        expect((await preview("azure-balanced", ...(command?.flags ?? []))).loses).toBe("");
        // Without a reason in the plan it wouldn't, so the text says what else it takes.
        const closed = await readArtifact("plan", file);
        if (closed.target.provider !== "azure") throw new Error("not Azure's plan");
        await writeArtifact("plan", file, {
          ...closed,
          target: { ...closed.target, exceptions: [] },
        });
        expect((await design("azure-balanced")).loses).toMatch(
          /privateDatabase=false` keeps it, once `target\.exceptions` .* has an entry for `privateDatabase`/,
        );
      });

      it("keeps Azure Front Door when OpsCrew picks the option itself, where it can", async () => {
        const { design } = await deployed("production-ha", false, { ownDns: true });
        const { target, loses, lines } = await design();
        expect(target.preset).toBe("balanced");
        expect(target.components.edge?.service).toBe("azure-front-door");
        expect(loses).toBe("");
        expect(lines).toMatch(/edge\.service=azure-front-door.*would choose.*built-in-tls/);
        expect((await design(undefined, "edge.service=built-in-tls")).loses).toMatch(
          /Front Door is deleted, with its address \(`opscrew design --set edge\.service=azure-front-door`/,
        );

        const other = await deployed("production-ha", false, { ownDns: true });
        const { requirements: file } = other.deps.paths.files;
        const answers = await readArtifact("requirements", file);
        await writeArtifact("requirements", file, { ...answers, uptime: "best-effort" });
        const lean = await other.design();
        expect(lean.target.preset).toBe("lean");
        expect(lean.loses).toMatch(
          /Front Door is deleted, with its address \(`azure-lean` has none: `opscrew design --option azure-balanced --set edge\.service=azure-front-door`/,
        );
        // Somebody who moves the address to Cloudflare drops it.
        const pinned = await deployed("production-ha", false, { ownDns: true });
        const moved = await pinned.design(undefined, "pins.noFrontDoor=true");
        expect(moved.loses).toMatch(/--set pins\.noFrontDoor=false --set edge\.service=/);
      });

      it("says that the address the app goes out from is gone with its NAT gateway", async () => {
        const { design, preview } = await deployed("balanced", false, {
          flags: ["network.natGateway=true"],
          more: [
            inState("azurerm_public_ip", "nat", {}),
            inState("azurerm_nat_gateway", "app", {}),
          ],
        });
        const { loses } = await design("azure-balanced", "network.natGateway=false");
        expect(loses).toMatch(
          /NAT gateway is deleted, with the address the app reaches others from/,
        );
        const [command] = commandsIn(loses);
        expect((await preview("azure-balanced", ...(command?.flags ?? []))).loses).toBe("");
      });

      it("says that a server of 0.2.17 is made anew, and nothing of a later one", async () => {
        const { deps, design } = await deployed("balanced");
        const plan = await readArtifact("plan", deps.paths.files.plan);
        const state = (attributes: object) => [
          inState("azurerm_linux_virtual_machine", "app", {
            size: "Standard_B2ats_v2",
            ...attributes,
          }),
          ...deployedAs("balanced").filter(({ type }) => !type.startsWith("azurerm_container_app")),
        ];
        const flags = ["azure-balanced", "compute=vm-compose"] as const;
        await writeManagedState(deps, plan, { resources: state({ custom_data: null }) });
        expect((await design(...flags)).loses).toBe("");
        await writeManagedState(deps, plan, { resources: state({ custom_data: "I2Nsb3VkCg==" }) });
        expect((await design(...flags)).loses).toMatch(
          /Its server is deleted, with what the app wrote to its disk, and made anew.*until its next deploy/,
        );
      });

      it("warns each time that the database goes with its data", async () => {
        const { design } = await deployed("balanced");
        const lost =
          /database is deleted and made anew without its data.*--set database\.geoRedundantBackup=false.*copy it yourself first.*pg_dump/;
        for (const flags of [["database.geoRedundantBackup=true"], []]) {
          expect((await design("azure-balanced", ...flags)).loses).toMatch(lost);
        }
        const kept = await design("azure-balanced", "database.geoRedundantBackup=false");
        expect(kept.loses).toBe("");

        const other = await deployed("balanced");
        for (const _again of [1, 2]) {
          expect((await other.design("azure-production-ha")).loses).toMatch(lost);
        }
        // An option of OpsCrew's own choice leaves everything as it is.
        expect((await other.design()).loses).toBe("");
      });

      it("keeps the database when only its standby is new", async () => {
        const { design } = await deployed("balanced");
        for (const flags of [["database.zoneRedundant=true"], []]) {
          const { target, loses, lines } = await design("azure-balanced", ...flags);
          expect(target.components.database?.config).toMatchObject({
            zoneRedundant: true,
            geoRedundantBackup: false,
          });
          expect(loses).not.toContain("without its data");
          expect(loses).toMatch(/from B_Standard_B2s to GP_Standard_D2ds_v5 and restarts/);
          expect(lines).toMatch(
            /database\.geoRedundantBackup=false.*would choose database\.geoRedundantBackup=true.*made anew without its data/s,
          );
        }
      });

      it("refuses a standby that Azure gives a MySQL server only when it is made", async () => {
        const { deps, design } = await deployed("balanced", true);
        const taken = await deployed("production-ha", true);
        expect(
          (await taken.design("azure-production-ha", "database.zoneRedundant=false")).loses,
        ).toMatch(/loses its standby in another zone.*OpsCrew can't give it back/);
        const before = await readFile(deps.paths.files.plan, "utf8");
        const refused = {
          code: "INVALID_INPUT",
          message: expect.stringMatching(/MySQL.*standby in another zone only when.*is made/),
          hint: expect.stringMatching(
            /--set database\.zoneRedundant=false.*mysqldump.*--set database\.zoneRedundant=true --set database\.geoRedundantBackup=true.*without its data/s,
          ),
        };
        const standby = "database.zoneRedundant=true";
        await expect(design("azure-balanced", standby)).rejects.toMatchObject(refused);
        // The plan stays as it was, so the next design isn't refused.
        expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
        expect((await design("azure-balanced")).loses).toBe("");
        // Another option that would bring it, with the backups kept as they are.
        const same = "database.geoRedundantBackup=false";
        await expect(design("azure-production-ha", same)).rejects.toMatchObject(refused);

        // A server that is made anyway gets it.
        const anew = await design("azure-balanced", standby, "database.geoRedundantBackup=true");
        expect(anew.loses).toMatch(/made anew without its data.*mysqldump/);
        expect(anew.target.components.database?.config.zoneRedundant).toBe(true);
      });

      it("only warns of that standby when the plan has it already", async () => {
        const { deps, design } = await deployed("balanced", true);
        const plan = await readArtifact("plan", deps.paths.files.plan);
        if (plan.target.provider !== "azure") throw new Error("not Azure's plan");
        // As someone writes it there who turned it on at Azure, which the state doesn't have yet.
        const choices = ["database.zoneRedundant=true"];
        await writeArtifact("plan", deps.paths.files.plan, {
          ...plan,
          target: { ...plan.target, choices },
        });
        const { target } = await design("azure-balanced");
        expect(target.components.database?.config).toMatchObject({
          zoneRedundant: true,
          geoRedundantBackup: false,
        });
        expect(deps.reporter.warn).toHaveBeenCalledWith(
          expect.stringMatching(/standby in another zone only when.*`opscrew provision` stops/s),
        );
      });

      it("warns that zone redundancy makes the app anew", async () => {
        const { design } = await deployed("balanced");
        const anew =
          /Container App is deleted and made anew.*--set compute\.zoneRedundant=false.*another address.*down until its next deploy/;
        for (const _again of [1, 2]) {
          expect((await design("azure-production-ha")).loses).toMatch(anew);
        }
        const without = await design("azure-production-ha", "compute.zoneRedundant=false");
        expect(without.loses).not.toContain("Container App");

        const back = await deployed("production-ha");
        const { loses } = await back.design("azure-balanced");
        expect(loses).toMatch(/Container App is deleted.*--set compute\.zoneRedundant=true/);
      });

      it("moves the app by the option chosen, also when the design runs again", async () => {
        const { design } = await deployed("balanced");
        for (const _again of [1, 2]) {
          const { target, loses } = await design("azure-lean");
          expect(target.compute).toBe("app-service");
          expect(loses).toMatch(/from container-apps to app-service.*--set compute=container-apps/);
        }
        const { target, loses } = await design(undefined, "compute=container-apps");
        expect(target.compute).toBe("container-apps");
        expect(loses).toBe("");
      });

      it("names everything that another option makes smaller", async () => {
        const { design } = await deployed("production-ha");
        const { loses } = await design(
          "azure-balanced",
          "database.geoRedundantBackup=true",
          "compute.zoneRedundant=true",
        );
        for (const said of [
          /compute\.minReplicas 1 instead of 2/,
          /from GP_Standard_D2ds_v5 to B_Standard_B2s and restarts/,
          /loses its standby.*--set database\.zoneRedundant=true/,
          /go back 7 days instead of 35.*--set database\.backupRetentionDays=35.*deletes the older ones, also those you took by hand/,
          /cache goes from Balanced_B1 to Balanced_B0.*--set cache\.sku=Balanced_B1/,
          /cache loses its second copy.*--set cache\.highAvailability=true/,
          /copy in another region.*--set storage\.replication=GRS/,
          /logs are kept for 30 days instead of 90.*--set observability\.logsRetentionDays=90/,
        ]) {
          expect(loses).toMatch(said);
        }
      });

      it("changes nothing when OpsCrew picks the option itself", async () => {
        const { design, deps, target: first } = await deployed("production-ha");
        const { target, loses, lines } = await design();
        expect(target.preset).toBe("balanced");
        expect(loses).toBe("");
        expect(lines).toMatch(/cache\.sku=Balanced_B1.*would choose .*cache\.sku=Balanced_B0/);
        expect(target.components.cache?.config).toMatchObject({
          sku: "Balanced_B1",
          highAvailability: true,
        });
        expect(target.components.storage?.config.replication).toBe("GRS");
        expect(target.components.database?.config).toMatchObject(
          first.components.database?.config ?? {},
        );
        expect(target.observability.logsRetentionDays).toBe(90);
        // Nobody chose them.
        expect(target.choices).toEqual([]);

        // The other way round, too.
        const other = await deployed("balanced");
        const { requirements } = other.deps.paths.files;
        const answers = await readArtifact("requirements", requirements);
        await writeArtifact("requirements", requirements, { ...answers, uptime: "high" });
        const higher = await other.design();
        expect(higher.target.preset).toBe("production-ha");
        expect(higher.loses).toBe("");
        expect(higher.target.components.database?.config).toMatchObject({
          sku: "B_Standard_B2s",
          zoneRedundant: false,
        });
        expect(deps).not.toBe(other.deps);
      });

      it("warns of a database, a cache and files that the app no longer uses", async () => {
        const { deps, design } = await deployed("balanced");
        const { architecture: file } = deps.paths.files;
        const architecture = await readArtifact("architecture", file);
        const facts = { ...architecture.facts, services: [] };
        await writeArtifact("architecture", file, { ...architecture, facts });
        const { loses } = await design("azure-balanced");
        expect(loses).toMatch(/database is deleted with all its data/);
        expect(loses).toMatch(/cache is deleted with everything in it/);
        expect(loses).toMatch(/storage account is deleted with all the files in it/);
      });
    });

    it("warns that another option makes the database anew when its backups change regions", async () => {
      const { deps, design } = await setUp();
      await design();
      await writeManagedState(deps, await readArtifact("plan", deps.paths.files.plan));
      const warned = async (...setFlags: string[]) => {
        const options = { optionId: "azure-production-ha", preview: true as const, setFlags };
        const { warnings } = await runAzureDesign(deps, {
          ...options,
          allowWorkspaceFallback: true,
        });
        return warnings.join("\n");
      };
      expect(await warned()).toMatch(
        /made anew without its data.*--set database\.geoRedundantBackup=false/,
      );
      expect(await warned("database.geoRedundantBackup=false")).not.toContain("made anew");
    });

    it("never leaves out a cache that a deployed app has, whatever doesn't fit", async () => {
      const { deps, design } = await setUp();
      await design(["compute=container-apps"]);
      const plan = await readArtifact("plan", deps.paths.files.plan);
      if (plan.target.provider !== "azure") throw new Error("not Azure's plan");
      expect(plan.target.components.cache).toBeDefined();
      const target = { ...plan.target, choices: [] };
      await writeManagedState(deps, plan);
      const chosen = applyCloudChoices(deps, {
        previous: { ...plan, target },
        target: { ...target, compute: "app-service" },
        setFlags: [],
        presetGiven: true,
        applyOverrides: ({ target: given }) => {
          if ("cache" in (given as AzureTarget).components)
            throw new OpsCrewError("INVALID_INPUT", "No cache here.");
          throw new Error("the cache left the plan");
        },
      });
      await expect(chosen).rejects.toThrow("No cache here.");
    });

    it("says nothing of moving an app that isn't deployed", async () => {
      const { deps, design } = await setUp();
      await design(["compute=container-apps"]);
      const options = { optionId: "azure-balanced", allowWorkspaceFallback: true };
      const { warnings } = await runAzureDesign(deps, options);
      expect(warnings.join("\n")).not.toContain("another address");
    });

    it("names the workers and cron jobs that won't run", async () => {
      const { deps, design } = await setUp();
      const idle = async (declared?: DeclaredApp) =>
        (await design(["compute=app-service"], declared)).warnings.filter((one) =>
          /only the web process/.test(one),
        );
      expect(await idle()).toEqual([]);
      const architecture = await readArtifact("architecture", deps.paths.files.architecture);
      const evidence = ["Procfile"];
      await writeArtifact("architecture", deps.paths.files.architecture, {
        ...architecture,
        facts: {
          ...architecture.facts,
          workers: [
            { name: "worker", command: "node w.js", source: "procfile", single: false, evidence },
            { name: "bullmq", source: "library", single: false, evidence: ["dependency:bullmq"] },
          ],
          cronJobs: [{ schedule: "0 3 * * *", route: "/api/cron/cleanup", source: "vercel.json" }],
        },
      });
      const found = await idle();
      expect(found).toEqual([
        expect.stringMatching(/workers? .*worker.*bullmq.*cron jobs? .*cleanup.*won't run/),
      ]);
      expect(deps.reporter.warn).toHaveBeenCalledWith(found[0]);
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        processes: {
          workers: [
            { name: "worker", command: "node w.js", enabled: false },
            { name: "bullmq", command: "node b.js", enabled: false },
            { name: "mailer", command: "node m.js" },
          ],
          cron: [{ name: "cleanup", schedule: "@daily", command: "node c.js", enabled: false }],
        },
      });
      const [own = "", ...rest] = await idle(declared);
      expect(rest).toEqual([]);
      expect(own).toContain("mailer");
      expect(own).not.toMatch(/bullmq|cleanup|cron/);
    });

    it("takes the declared file's extensions over the kept ones", async () => {
      const { design } = await setUp();
      await design(["database.extensions=vector"]);
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        services: [{ kind: "postgres", options: { extensions: ["pg_trgm"] } }],
      });
      const { target } = await design([], declared);
      expect(target.components.database?.config.extensions).toBe("pg_trgm");
      expect(target.choices).toEqual([]);
    });

    it("leaves out what the app no longer has, and names what is in a new setting's way", async () => {
      const { deps, design } = await setUp();
      await design(["database.extensions=vector", "pins.noNat=true"]);
      await expect(design(["network.natGateway=true"])).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining("noNat"),
        hint: expect.stringMatching(/choices still count: .*pins\.noNat=true/),
      });
      const architecture = await readArtifact("architecture", deps.paths.files.architecture);
      const services = architecture.facts.services.filter(({ kind }) => kind !== "postgres");
      await writeArtifact("architecture", deps.paths.files.architecture, {
        ...architecture,
        facts: { ...architecture.facts, services },
      });
      const without = await design();
      expect(without.target.components).not.toHaveProperty("database");
      expect(without.target).toMatchObject({ choices: [], pins: { noNat: true } });
    });
  });

  it("says what to do when a name at Azure is taken (#540)", async () => {
    const provision = async (log: string) => {
      const { deps } = await createTestDeps();
      const { plan } = await runAzureDesign(deps, {
        optionId: "azure-lean",
        allowWorkspaceFallback: true,
      });
      return runAzureProvision(deps, {
        plan,
        engine: fakeEngine({ applyResult: { ok: false, outputs: {}, log } }),
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      });
    };
    for (const log of [
      'Error: creating Key Vault: unexpected status 409: VaultAlreadyExists: The vault name "kv-1" is already in use.',
      "Error: creating Storage Account: StorageAccountAlreadyTaken: The name is already taken.",
      "Error: creating Flexible Server: ServerNameAlreadyExists: Specified server name is already used.",
      "Error: creating Site: Conflict: Website with given name shop already exists.",
      "Error: creating Registry: AlreadyInUse: The registry DNS name is already in use.",
      "Error: creating Public IP: DnsRecordInUse: DNS record is already used by another public IP.",
    ]) {
      await expect(provision(log), log).rejects.toMatchObject({
        code: "ENGINE_FAILED",
        hint: expect.stringMatching(
          /rg-opscrew-shop-api-prod.*opscrew destroy.*app\.name.*opscrew provision/,
        ),
      });
    }
    await expect(provision("Error: SkuNotAvailable")).rejects.toMatchObject({
      hint: expect.not.stringContaining("app.name"),
    });
  });

  it("names in the approval what the plan deletes, whatever caused it, and how to keep it (#540)", async () => {
    const { deps } = await createTestDeps();
    const { plan } = await runAzureDesign(deps, {
      optionId: "azure-balanced",
      allowWorkspaceFallback: true,
    });
    type Change = readonly [
      type: string,
      name: string,
      actions: readonly string[],
      before?: object,
      after?: object,
    ];
    const ANEW = ["delete", "create"];
    const provision = async (changes: readonly Change[], planOnly = false) => {
      const engine = fakeEngine({
        planJson: {
          resource_changes: changes.map(([type, name, actions, before = null, after = null]) => ({
            address: `${type}.${name}`,
            type,
            name,
            change: { actions, before, after },
          })),
        },
      });
      const make = engine.plan.bind(engine);
      engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => ({
        ...(await make(...args)),
        changes: changes.map(([type, name, actions]) => ({
          address: `${type}.${name}`,
          type,
          name,
          provider: "azurerm",
          action: actions.length === 2 ? ("replace" as const) : (actions[0] as "update" | "delete"),
        })),
      }));
      const request = vi.spyOn(deps.approvals, "request").mockClear();
      await runAzureProvision(deps, {
        planOnly,
        plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      });
      const asked = request.mock.calls.map(([one]) => one);
      return asked.find(({ kind }) => kind === "iac-apply")?.details ?? "";
    };
    const approvalOf = (...changes: Change[]) => provision(changes);
    const server = (geo: boolean, sku = "B_Standard_B2s", days = 35) => ({
      name: "opscrew-shop-api-prod-0a1b2c3d-db",
      sku_name: sku,
      geo_redundant_backup_enabled: geo,
      backup_retention_days: days,
      public_network_access_enabled: false,
    });
    const DATABASE = "azurerm_postgresql_flexible_server";

    const geo = await approvalOf([DATABASE, "app", ANEW, server(false), server(true)]);
    expect(geo).toMatch(
      /database is deleted and made anew without its data.*opscrew design --set database\.geoRedundantBackup=false.*OpsCrew can't copy the data out on Azure yet.*pg_dump/,
    );
    // A script approves the hash of a plan that only this output shows.
    vi.mocked(deps.reporter.warn).mockClear();
    await provision([[DATABASE, "app", ANEW, server(false), server(true)]], true);
    expect(vi.mocked(deps.reporter.warn).mock.calls.flat().join("\n")).toMatch(
      /This plan .*made anew without its data/,
    );
    // Another cause has no setting that avoids it, and is said all the same.
    const other = await approvalOf([DATABASE, "app", ANEW, server(false), server(false)]);
    expect(other).toMatch(/database is deleted and made anew without its data/);
    expect(other).not.toContain("--set");
    // Azure gives a MySQL server its standby only when it makes the server.
    const MYSQL = "azurerm_mysql_flexible_server";
    const standby = { ...server(false), high_availability: [{ mode: "ZoneRedundant" }] };
    for (const planOnly of [false, true]) {
      await expect(
        provision([[MYSQL, "app", ["update"], server(false), standby]], planOnly),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/standby in another zone only when.*Nothing was changed/s),
        hint: expect.stringContaining("--set database.zoneRedundant=false"),
      });
      const asked = vi.mocked(deps.approvals.request).mock.calls.map(([one]) => one.kind);
      expect(asked).not.toContain("iac-apply");
    }
    // Not one that has it, one that is made anew, or PostgreSQL, which takes it at any time.
    await approvalOf([MYSQL, "app", ["update"], standby, { ...standby, sku_name: "GP_x" }]);
    await approvalOf([MYSQL, "app", ANEW, server(false), standby]);
    await approvalOf([DATABASE, "app", ["update"], server(false), standby]);
    const gone = await approvalOf([DATABASE, "app", ["delete"], server(false)]);
    expect(gone).toMatch(/database is deleted with all its data/);
    expect(await approvalOf([DATABASE, "app", ANEW])).toMatch(/without its data/);

    const smaller = await approvalOf([
      DATABASE,
      "app",
      ["update"],
      server(false),
      server(false, "B_Standard_B1ms", 7),
    ]);
    expect(smaller).toMatch(/from B_Standard_B2s to B_Standard_B1ms.*7 days instead of 35/);
    expect(smaller).not.toContain("deleted");

    const rest = await approvalOf(
      [
        "azurerm_container_app_environment",
        "app",
        ANEW,
        { zone_redundancy_enabled: false },
        { zone_redundancy_enabled: true },
      ],
      ["azurerm_container_app", "app", ANEW, {}, {}],
      ["azurerm_managed_redis", "app", ["delete"], { sku_name: "Balanced_B0" }],
      ["azurerm_key_vault", "app", ANEW, {}, {}],
      ["azurerm_container_registry", "app", ANEW, {}, {}],
      ["azurerm_log_analytics_workspace", "app", ANEW, {}, { retention_in_days: 30 }],
    );
    for (const said of [
      /Container App is deleted and made anew.*--set compute\.zoneRedundant=false.*another address/,
      /cache is deleted with everything in it/,
      /Key Vault is deleted and made anew/,
      /container registry is deleted with the images/,
      /workspace is deleted with the app's logs/,
    ]) {
      expect(rest).toMatch(said);
    }
  });

  it("blocks Azure provision when SecOps detects retiring Redis or public DB", async () => {
    const { deps, audit } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      planJson: {
        planned_values: {
          root_module: {
            resources: [
              {
                address: "azurerm_redis_cache.old",
                mode: "managed",
                type: "azurerm_redis_cache",
                values: { name: "old" },
              },
            ],
          },
        },
        resource_changes: [
          {
            address: "azurerm_redis_cache.old",
            type: "azurerm_redis_cache",
            change: { actions: ["create"], after: { name: "old" } },
          },
        ],
      },
    });
    const connector = fakeConnector();

    await expect(
      runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      }),
    ).rejects.toThrow(/Blocked Azure plan due to/);

    expect(engine.applied).toBe(false);
    expect(audit.entries.some((e) => e.kind === "iac" && e.decision === "refused")).toBe(true);
  });

  it("provisions with hash-bound approval, writes Key Vault secrets out-of-band, writes the asuid TXT and the domain's CNAME through an approved Cloudflare plan, then binds the domain", async () => {
    const { deps, audit, root } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [
          { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
      },
    });
    const connector = fakeConnector();
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAzureProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      secrets: [{ store: "key-vault", name: "APP_SECRET", value: "super-secret-azure-xyz" }],
      cloudflare: cloudflare.managed,
    });

    expect(result.applied).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("versions.tf"))).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("iam.tf"))).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("opscrew-deploy.yml"))).toBe(true);
    expect(result.writtenSecretNames).toEqual(["APP_SECRET"]);
    // Both kinds of records, DNS only, and nothing else.
    expect(designed.plan.dns.proxied).toBe(false);
    expect(cloudflare.records()).toEqual([
      "CNAME shop.example.com opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
      'TXT asuid.shop.example.com "VERIFICATION-TOKEN-123"',
    ]);
    // The deploy workflow write, the infrastructure plan, the Cloudflare records plan, then the domain's binding (second round writes nothing).
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual([
      "repo-write",
      "iac-apply",
      "cloudflare-apply",
      "iac-apply",
    ]);
    expect(request.mock.calls[2]?.[0].details).not.toContain("VERIFICATION-TOKEN-123");
    expect(engine.applyCalls).toBe(2);
    expect(result.domainBound).toBe(true);
    const binding = await readFile(
      path.join(root, designed.plan.infra.dir, "custom-domain.tf"),
      "utf8",
    );
    expect(binding).toContain('resource "azurerm_container_app_custom_domain" "app"');
    expect(binding).toContain(
      'resource "azurerm_container_app_environment_managed_certificate" "app"',
    );

    expect(JSON.stringify(audit.entries)).not.toContain("super-secret-azure-xyz");
    const iamTf = await readFile(path.join(root, designed.plan.infra.dir, "iam.tf"), "utf8");
    expect(iamTf).toContain("repo:acme/shop:environment:prod");
  });

  it("holds the domain's record back for a move, and binds nothing until it leads here (feature 104)", async () => {
    const { deps, root } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const fqdn = "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io";
    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [{ name: "asuid.shop.example.com", value: "TOKEN-123" }],
        app_fqdn: fqdn,
      },
    });
    const cloudflare = fakeManagedZone();
    const result = await runAzureProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
      holdAddress: true,
    });
    expect(cloudflare.records()).toEqual(['TXT asuid.shop.example.com "TOKEN-123"']);
    expect(result.heldDnsRecords).toEqual([
      expect.objectContaining({ type: "CNAME", name: "shop.example.com", content: fqdn }),
    ]);
    expect(result.domainBound).toBe(false);
    expect(engine.applyCalls).toBe(1);
    const files = await readdir(path.join(root, designed.plan.infra.dir));
    expect(files).not.toContain("custom-domain.tf");
  });

  it("asks about a hand-edited deploy workflow only once even when custom-domain binding runs two rounds", async () => {
    const { deps, root } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const wfPath = path.join(root, designed.plan.cicd.workflowPath);
    const handEdited = "# my hand-edited azure workflow\nname: custom\n";
    await mkdir(path.dirname(wfPath), { recursive: true });
    await writeFile(wfPath, handEdited, "utf8");

    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [
          { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
      },
    });
    const connector = fakeConnector();
    const cloudflare = fakeManagedZone();
    const kinds: string[] = [];
    const origRequest = deps.approvals.request.bind(deps.approvals);
    vi.spyOn(deps.approvals, "request").mockImplementation(async (req) => {
      kinds.push(req.kind);
      if (req.kind === "repo-write") {
        return {
          id: "declined-wf",
          kind: req.kind,
          title: req.title,
          approver: "test",
          approved: false,
          reason: "keep hand-edited copy",
          decidedAt: "2026-04-17T00:00:00.000Z",
        };
      }
      return origRequest(req);
    });

    const result = await runAzureProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
    });

    expect(result.applied).toBe(true);
    expect(result.domainBound).toBe(true);
    expect(engine.applyCalls).toBe(2);
    // Only ONE repo-write prompt across both rounds, and the hand-edited workflow is untouched.
    expect(kinds).toEqual(["repo-write", "iac-apply", "cloudflare-apply", "iac-apply"]);
    expect(await readFile(wfPath, "utf8")).toBe(handEdited);
  });

  it("runs status, logs, verify, drift, snapshot list/take/drill, rotate, advise, retarget, and typed destroy", async () => {
    const { deps, audit } = await createTestDeps({ approve: true, confirmText: "shop-api" });
    const designed = await runAzureDesign(deps, {
      optionId: "azure-balanced",
      allowWorkspaceFallback: true,
    });
    const connector = fakeConnector();
    const engine = fakeEngine();

    const status = await runAzureStatus(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(status.status.healthy).toBe(true);

    const logs = await runAzureLogs(deps, {
      plan: designed.plan,
      connector,
      workspaceId: "workspace-1",
      allowWorkspaceFallback: true,
    });
    expect(logs.lines[0]?.message).toBe("ready on 3000");

    const verify = await runAzureVerify(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(verify.ok).toBe(true);

    const drift = await runAzureDrift(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).length).toBeGreaterThan(0);

    const snaps = await runAzureSnapshotList(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(snaps).toHaveLength(1);

    const taken = await runAzureSnapshotTake(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(taken.id).toMatch(/^opscrew-shop-api-prod-[0-9a-f]{8}-db-/);

    const rotated = await runAzureRotateSecrets(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
      secrets: [{ store: "key-vault", name: "JWT-SECRET", value: "new-secret-value" }],
    });
    expect(rotated.written).toEqual(["JWT-SECRET"]);

    const advice = await runAzureAdvise(deps, {
      plan: designed.plan,
      allowWorkspaceFallback: true,
    });
    expect(advice.length).toBeGreaterThan(0);

    const retarget = await planAzureRetarget(deps, {
      allowWorkspaceFallback: true,
      currentPlan: {
        ...designed.plan,
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx22",
          image: "ubuntu-24.04",
          backups: true,
          edge: "caddy",
        },
      } as unknown as DeployPlan,
      facts: sampleFacts(),
    });
    expect(retarget.target.compute).toBe("vm-compose");
    // A server's logs stay on it: it is asked itself, and for a part that the app has.
    const onServer = { ...designed.plan, target: retarget.target } as DeployPlan;
    const input = { plan: onServer, workspaceId: "ws", allowWorkspaceFallback: true };
    await expect(runAzureLogs(deps, { ...input, service: "x; reboot" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      hint: "Its parts there: app.",
    });
    // What asks it for its workers and jobs leaves an entry of it, as a log query does.
    const asks = () => audit.entries.filter(({ kind }) => kind === "remote-exec");
    const before = asks().length;
    const known = { ...input, connector, engine };
    await runAzureStatus(deps, known);
    expect(asks()).toHaveLength(before);
    const worker = { name: "mailer", command: "node m.js", source: "user", enabled: true };
    const processes = { workers: [worker], cron: [] } as unknown as DeployPlan["processes"];
    const beside = { ...known, plan: { ...onServer, processes } };
    await runAzureStatus(deps, beside);
    await runAzureVerify(deps, beside);
    expect(asks().slice(before)).toEqual(
      ["mailer", "mailer"].map((detail) =>
        expect.objectContaining({ target: "opscrew-shop-api-prod", decision: "allow", detail }),
      ),
    );

    const destroyEngine = fakeEngine({ hasDestroy: true, deleteCount: 3 });
    const destroyed = await runAzureDestroy(deps, {
      plan: designed.plan,
      engine: destroyEngine,
      allowWorkspaceFallback: true,
    });
    expect(destroyed.destroyed).toBe(true);
    expect(destroyEngine.applied).toBe(true);

    const { deps: badDeps } = await createTestDeps({ approve: true, confirmText: "wrong" });
    const badEngine = fakeEngine({ hasDestroy: true, deleteCount: 3 });
    await expect(
      runAzureDestroy(badDeps, {
        plan: designed.plan,
        engine: badEngine,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(OpsCrewError);
    expect(badEngine.applied).toBe(false);
  });

  it("rejects malformed Azure plugin missing required render/design hooks", async () => {
    const { deps } = await createTestDeps();
    const incompletePlugin: ManagedCloudProviderDefinition = {
      contractVersion: 1,
      id: "azure",
      displayName: "Azure",
      packageName: "@opscrew/provider-azure",
      credentials: { envVars: [], secretPatterns: [], consoleUrl: "", instructions: "" },
      regions: [],
      presets: ["lean"],
      createConnector: () => fakeConnector(),
    };
    await expect(runAzureDesign(deps, { plugin: incompletePlugin })).rejects.toThrow(
      /missing required design\/render hooks/,
    );
  });
});

describe("Azure apply result ok=false fails closed (issue #87)", () => {
  const FAILED_APPLY: IacApplyResult = { ok: false, outputs: {}, log: "synthetic apply failure" };
  const FAKE_SECRET_VALUE = "synthetic-fake-azure-secret";

  async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  it("binds the domain in the first plan when the zone already holds its records, and asks nothing for them", async () => {
    const { deps, root } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const fqdn = "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io";
    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [
          { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: fqdn,
      },
    });
    const cloudflare = fakeManagedZone();
    cloudflare.fake.addRecord(cloudflare.zone, {
      type: "TXT",
      name: "asuid.shop.example.com",
      content: '"VERIFICATION-TOKEN-123"',
      comment: OPSCREW_MANAGED_COMMENT,
    });
    cloudflare.fake.addRecord(cloudflare.zone, {
      type: "CNAME",
      name: "shop.example.com",
      content: fqdn,
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAzureProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
    });

    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["repo-write", "iac-apply"]);
    expect(engine.applyCalls).toBe(1);
    expect(cloudflare.writes()).toEqual([]);
    expect(result.domainBound).toBe(true);
    await expect(
      readFile(path.join(root, designed.plan.infra.dir, "custom-domain.tf"), "utf8"),
    ).resolves.toContain("azurerm_container_app_custom_domain");
  });

  it("a change of the domain deletes the records at the one before, right before the apply (#607)", async () => {
    const cloudflare = fakeManagedZone();
    const { fake, zone } = cloudflare;
    fake.addRecord(zone, {
      type: "TXT",
      name: "asuid.shop.example.com",
      content: '"VERIFICATION-TOKEN-123"',
      comment: OPSCREW_MANAGED_COMMENT,
    });
    fake.addRecord(zone, {
      type: "CNAME",
      name: "shop.example.com",
      content: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps } = await createTestDeps({
      confirmText: "shop-api",
      fetch: cloudflare.fake.fetch,
    });
    deps.env.CLOUDFLARE_API_TOKEN = cloudflare.token;
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [
          { name: "asuid.store.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
      },
    });
    const now = engine.output.bind(engine);
    engine.output = async (...args: Parameters<typeof now>) =>
      engine.applyCalls > 0
        ? now(...args)
        : {
            asuid_validation_records: [
              { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
            ],
            app_fqdn: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
          };
    const request = vi.spyOn(deps.approvals, "request");
    const run = (planOnly: boolean) =>
      runAzureProvision(deps, {
        plan: {
          ...designed.plan,
          dns: { ...designed.plan.dns, domain: "store.example.com" },
        },
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: cloudflare.managed,
        planOnly,
      });

    const planned = await run(true);
    expect(planned.leftDnsPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cloudflare.writes()).toEqual([]);

    request.mockClear();
    const apply = engine.apply.bind(engine);
    engine.apply = async (...args: Parameters<typeof apply>) => {
      // The second one binds the new domain, whose records are there by then.
      if (engine.applyCalls === 0) expect(cloudflare.records()).toEqual([]);
      return apply(...args);
    };
    await run(false);
    const deletion = request.mock.calls.map(([r]) => r).find((r) => r.kind === "cloudflare-apply");
    expect(deletion?.planHash).toBe(planned.leftDnsPlanHash);
    expect(engine.applyCalls).toBeGreaterThan(0);
    expect(cloudflare.records().filter((record) => record.includes("shop.example.com"))).toEqual(
      [],
    );
  });

  it("asks for and applies a plan without changes when there are secrets to write, and writes them", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const engine = unchanged(fakeEngine());
    const connector = fakeConnector();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAzureProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      secrets: [{ store: "key-vault", name: "APP_SECRET", value: "changed-value-azure" }],
    });

    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["repo-write", "iac-apply"]);
    expect(engine.applyCalls).toBe(1);
    expect(result.writtenSecretNames).toEqual(["APP_SECRET"]);
  });

  it("keeps the binding in every later run's first plan on hand-made records with the right content", async () => {
    const { deps, root } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const infraDir = path.join(root, designed.plan.infra.dir);
    const fqdn = "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io";
    const outputs = {
      asuid_validation_records: [
        { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
      ],
      app_fqdn: fqdn,
    };
    const cloudflare = fakeManagedZone();
    // Written by hand, without OpsCrew's comment, with the right content.
    cloudflare.fake.addRecord(cloudflare.zone, {
      type: "TXT",
      name: "asuid.shop.example.com",
      content: '"VERIFICATION-TOKEN-123"',
    });
    cloudflare.fake.addRecord(cloudflare.zone, {
      type: "CNAME",
      name: "shop.example.com",
      content: fqdn,
    });
    /** An engine whose state holds the outputs only once something was applied, as on a first run. */
    const engineFor = (fresh: boolean) => {
      const engine = fakeEngine({ outputs });
      if (fresh) engine.output = vi.fn(async () => (engine.applied ? outputs : {}));
      const bindingAtPlan: boolean[] = [];
      const plan = engine.plan.bind(engine);
      engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
        bindingAtPlan.push((await readdir(infraDir)).includes("custom-domain.tf"));
        return plan(...args);
      });
      return { engine, bindingAtPlan };
    };
    const provision = (engine: IacEngine) =>
      runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: cloudflare.managed,
      });

    // First run: no outputs yet, so the binding follows the records in a second plan.
    const first = engineFor(true);
    await provision(first.engine);
    expect(first.bindingAtPlan).toEqual([false, true]);

    // Later run: the earlier outputs match the zone's records, so the first plan keeps the binding.
    const later = engineFor(false);
    const result = await provision(later.engine);
    expect(later.bindingAtPlan).toEqual([true]);
    expect(later.engine.applyCalls).toBe(1);
    expect(result.domainBound).toBe(true);
    expect(cloudflare.writes()).toEqual([]);
  });

  describe("binding in the first plan only when the zone holds the earlier outputs' values", () => {
    const fqdn = "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io";
    const outputs = {
      asuid_validation_records: [
        { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
      ],
      app_fqdn: fqdn,
      static_ip: "20.50.0.7",
    };

    /** A provision whose earlier outputs exist, noting at each plan whether the binding is rendered. */
    async function provisionWith(
      zoneName: string,
      records: { type: string; name: string; content: string; comment?: string }[],
    ) {
      const { deps, root } = await createTestDeps();
      const designed = await runAzureDesign(deps, {
        optionId: "azure-lean",
        setFlags: ["compute=container-apps"],
        allowWorkspaceFallback: true,
      });
      const infraDir = path.join(root, designed.plan.infra.dir);
      const cloudflare = fakeManagedZone(zoneName);
      for (const record of records) cloudflare.fake.addRecord(cloudflare.zone, record);
      const engine = fakeEngine({ outputs });
      const bindingAtPlan: boolean[] = [];
      const plan = engine.plan.bind(engine);
      engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
        bindingAtPlan.push((await readdir(infraDir)).includes("custom-domain.tf"));
        return plan(...args);
      });
      await runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: cloudflare.managed,
      });
      return { bindingAtPlan, cloudflare, infraDir };
    }

    it("plans the binding second when the asuid TXT holds another value, after updating it", async () => {
      const { bindingAtPlan, cloudflare } = await provisionWith("example.com", [
        {
          type: "TXT",
          name: "asuid.shop.example.com",
          content: '"AN-OLD-TOKEN"',
          comment: OPSCREW_MANAGED_COMMENT,
        },
        { type: "CNAME", name: "shop.example.com", content: fqdn },
      ]);
      expect(bindingAtPlan).toEqual([false, true]);
      expect(cloudflare.records()).toContain('TXT asuid.shop.example.com "VERIFICATION-TOKEN-123"');
    });

    it("plans the binding second when the CNAME points at another host, after updating it", async () => {
      const { bindingAtPlan, cloudflare } = await provisionWith("example.com", [
        { type: "TXT", name: "asuid.shop.example.com", content: '"VERIFICATION-TOKEN-123"' },
        {
          type: "CNAME",
          name: "shop.example.com",
          content: "old-host.example.net",
          comment: OPSCREW_MANAGED_COMMENT,
        },
      ]);
      expect(bindingAtPlan).toEqual([false, true]);
      expect(cloudflare.records()).toContain(`CNAME shop.example.com ${fqdn}`);
    });

    /** A provision of an app that is deployed as `resources`, with its domain at the old app. */
    async function provisionDeployed(
      resources: ReturnType<typeof deployedAs>,
      setFlags: string[],
      elsewhere = false,
    ) {
      const { deps, root } = await createTestDeps();
      const designed = await runAzureDesign(deps, {
        optionId: "azure-balanced",
        setFlags,
        allowWorkspaceFallback: true,
      });
      const { dns } = designed.plan;
      const plan = elsewhere
        ? { ...designed.plan, dns: { ...dns, provider: "none" as const } }
        : designed.plan;
      await writeManagedState(deps, plan, { resources, outputs });
      const cloudflare = fakeManagedZone("example.com");
      for (const [type, name, content] of [
        ["TXT", "asuid.shop.example.com", '"VERIFICATION-TOKEN-123"'],
        ["CNAME", "shop.example.com", fqdn],
      ] as const) {
        cloudflare.fake.addRecord(cloudflare.zone, {
          type,
          name,
          content,
          comment: OPSCREW_MANAGED_COMMENT,
        });
      }
      const moved = { ...outputs, app_fqdn: "the-new-app.example.net" };
      const engine = fakeEngine({ outputs });
      engine.output = vi.fn(async () => (engine.applied ? moved : outputs));
      engine.apply = vi.fn(async () => {
        engine.applied = true;
        return { ok: true, outputs: moved, log: "" };
      });
      engine.stateResources = vi.fn(async () =>
        resources.map(({ type, name }) => `${type}.${name}`),
      );
      const bindingAtPlan: boolean[] = [];
      const make = engine.plan.bind(engine);
      engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
        const files = await readdir(path.join(root, plan.infra.dir));
        bindingAtPlan.push(files.includes("custom-domain.tf"));
        return make(...args);
      });
      const result = await runAzureProvision(deps, {
        plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        ...(elsewhere ? {} : { cloudflare: cloudflare.managed }),
      });
      const warned = vi.mocked(deps.reporter.warn).mock.calls.flat().join("\n");
      return { bindingAtPlan, result, warned, records: cloudflare.records() };
    }

    it("plans the binding second when the app moves to another compute, or is made anew", async () => {
      for (const flags of [["compute=app-service"], ["compute.zoneRedundant=true"]]) {
        for (const chosen of [[], ["compute.customDomain=true"]]) {
          const done = await provisionDeployed(deployedAs("balanced"), [...flags, ...chosen]);
          expect(done.bindingAtPlan, flags[0]).toEqual([false, true]);
          expect(done.records).toContain("CNAME shop.example.com the-new-app.example.net");
          expect(done.result.domainBound).toBe(true);
        }
      }
      // An app that stays keeps its binding in the first plan.
      const stays = await provisionDeployed(deployedAs("balanced"), []);
      expect(stays.bindingAtPlan).toEqual([true]);
    });

    it("binds a moved app's domain in a later run when its DNS is elsewhere", async () => {
      const flags = ["compute=app-service", "compute.customDomain=true"];
      const { bindingAtPlan, result, warned } = await provisionDeployed(
        deployedAs("balanced"),
        flags,
        true,
      );
      expect(bindingAtPlan).toEqual([false]);
      expect(result.domainBound).toBe(false);
      expect(warned).toMatch(/shop\.example\.com.*the-new-app\.example\.net/s);
      expect(warned).toMatch(/shop\.example\.com isn't bound.*opscrew provision.*again/);
    });

    it("keeps the binding in the first plan at a Container App's apex with the A record to static_ip", async () => {
      const { bindingAtPlan, cloudflare } = await provisionWith("shop.example.com", [
        { type: "TXT", name: "asuid.shop.example.com", content: '"VERIFICATION-TOKEN-123"' },
        { type: "A", name: "shop.example.com", content: "20.50.0.7" },
      ]);
      expect(bindingAtPlan).toEqual([true]);
      expect(cloudflare.writes()).toEqual([]);
    });
  });

  it("stops before planning when the earlier outputs can't be read", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine();
    engine.output = vi.fn(async () => {
      throw new Error("state file is locked");
    });
    await expect(
      runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      }),
    ).rejects.toThrow(/could not read the outputs of the earlier apply/);
    expect(engine.plan).not.toHaveBeenCalled();
  });

  it("lists an A record to the environment's IP for a root domain when its DNS is not on Cloudflare", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [
          { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
        static_ip: "20.50.0.7",
      },
    });
    await runAzureProvision(deps, {
      plan: { ...designed.plan, dns: { ...designed.plan.dns, provider: "none" } },
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
    });
    const warned = vi
      .mocked(deps.reporter.warn)
      .mock.calls.map(([m]) => m)
      .join("\n");
    expect(warned).toContain("CNAME shop.example.com → opscrew-shop-api-prod");
    expect(warned).toContain("A shop.example.com → 20.50.0.7");
    expect(warned).toContain("root");
  });

  it("validates the managed certificate over HTTP when the domain is the zone apex", async () => {
    const { deps, root } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [
          { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
        static_ip: "20.50.0.7",
      },
    });
    const cloudflare = fakeManagedZone("shop.example.com");

    await runAzureProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
    });

    // Azure requires an A record to the environment's IP at the apex, not a CNAME.
    expect(cloudflare.records()).toEqual([
      "A shop.example.com 20.50.0.7",
      'TXT asuid.shop.example.com "VERIFICATION-TOKEN-123"',
    ]);

    const binding = await readFile(
      path.join(root, designed.plan.infra.dir, "custom-domain.tf"),
      "utf8",
    );
    expect(binding).toMatch(/domain_control_validation\s+=\s+"HTTP"/);
  });

  it("removes the binding's file once it is no longer rendered, so the next plan drops the binding", async () => {
    const { deps, root } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      setFlags: ["compute=container-apps"],
      allowWorkspaceFallback: true,
    });
    const infraDir = path.join(root, designed.plan.infra.dir);
    const fqdn = "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io";
    const engine = fakeEngine({
      outputs: {
        asuid_validation_records: [
          { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: fqdn,
      },
    });
    await runAzureProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    await expect(readFile(path.join(infraDir, "custom-domain.tf"), "utf8")).resolves.toContain(
      "azurerm_container_app_custom_domain",
    );
    // The user's own file in the same folder stays.
    await writeFile(path.join(infraDir, "extra.tf"), "# mine\n", "utf8");

    const planned: string[][] = [];
    const later = fakeEngine();
    const plan = later.plan.bind(later);
    later.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      planned.push((await readdir(infraDir)).sort());
      return plan(...args);
    });
    const { domain: _domain, ...dns } = designed.plan.dns;
    await runAzureProvision(deps, {
      plan: { ...designed.plan, dns: { ...dns, provider: "none" } },
      engine: later,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
    });

    expect(planned).toHaveLength(1);
    expect(planned[0]).not.toContain("custom-domain.tf");
    expect(planned[0]).toContain("extra.tf");
    expect(planned[0]).toContain("compute.tf");
    expect(deps.reporter.info).toHaveBeenCalledWith(
      expect.stringContaining("Removed custom-domain.tf from"),
    );
  });

  it("stops before planning when the domain is on Cloudflare and there is no zone", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine();
    await expect(
      runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/shop\.example\.com is on Cloudflare, but OpsCrew has no access/);
    expect(engine.plan).not.toHaveBeenCalled();
  });

  it("rejects Azure provision after a failed hash-bound apply and writes no Key Vault secrets or asuid records", async () => {
    const { deps, audit } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    // Design reports its own success; only the provision's reports count below.
    vi.mocked(deps.reporter.success).mockClear();
    const engine = fakeEngine({ applyResult: FAILED_APPLY });
    const connector = fakeConnector();
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const error = await rejectionOf(
      runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        secrets: [{ store: "key-vault", name: "APP_SECRET", value: FAKE_SECRET_VALUE }],
        cloudflare: cloudflare.managed,
      }),
    );

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("ENGINE_FAILED");
    expect((error as OpsCrewError).message).toMatch(/Azure/);
    expect((error as OpsCrewError).message).not.toContain(FAKE_SECRET_VALUE);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ planHash: PLAN_HASH }));
    expect(engine.applyCalls).toBe(1);
    expect(engine.apply).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      { approvedPlanHash: PLAN_HASH },
      expect.anything(),
    );
    expect(connector.writeSecrets).not.toHaveBeenCalled();
    expect(cloudflare.writes()).toEqual([]);
    expect(deps.reporter.success).not.toHaveBeenCalledWith(
      expect.stringMatching(/Applied Azure plan/),
    );
    expect(audit.entries.some((e) => e.kind === "secret-set")).toBe(false);
    expect((error as OpsCrewError).message).toMatch(/failed part-way/);
    expect(
      audit.entries.some(
        (e) => e.kind === "iac" && e.target === PLAN_HASH && e.decision === "refused",
      ),
    ).toBe(true);
  });

  it("rejects Azure destroy after a failed typed-confirmed, hash-bound apply", async () => {
    const { deps, audit } = await createTestDeps({ approve: true, confirmText: "shop-api" });
    const designed = await runAzureDesign(deps, {
      optionId: "azure-balanced",
      allowWorkspaceFallback: true,
    });
    // Design reports its own success; only the destroy's reports count below.
    vi.mocked(deps.reporter.success).mockClear();
    const engine = fakeEngine({ hasDestroy: true, deleteCount: 3, applyResult: FAILED_APPLY });
    const request = vi.spyOn(deps.approvals, "request");

    const error = await rejectionOf(
      runAzureDestroy(deps, { plan: designed.plan, engine, allowWorkspaceFallback: true }),
    );

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("ENGINE_FAILED");
    expect((error as OpsCrewError).message).toMatch(/Azure/);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        planHash: DESTROY_HASH,
        allowDestroy: true,
        confirmPhrase: "shop-api",
      }),
    );
    expect(engine.applyCalls).toBe(1);
    expect(engine.apply).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      { approvedPlanHash: DESTROY_HASH, allowDestroy: true },
      expect.anything(),
    );
    expect(deps.reporter.success).not.toHaveBeenCalled();
    expect((error as OpsCrewError).message).toMatch(/failed part-way/);
    expect(
      audit.entries.some(
        (e) => e.kind === "iac" && e.target === DESTROY_HASH && e.decision === "refused",
      ),
    ).toBe(true);
  });
});

describe("Azure destroy removes the domain's records (issue #86)", () => {
  it("deletes exactly OpsCrew's records after the destroy's apply, through their own approved plan", async () => {
    const cloudflare = fakeManagedZone();
    const { fake, zone } = cloudflare;
    const fqdn = "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io";
    fake.addRecord(zone, {
      type: "TXT",
      name: "asuid.shop.example.com",
      content: '"VERIFICATION-TOKEN-123"',
      comment: OPSCREW_MANAGED_COMMENT,
    });
    fake.addRecord(zone, {
      type: "CNAME",
      name: "shop.example.com",
      content: fqdn,
      comment: OPSCREW_MANAGED_COMMENT,
    });
    // A TXT there that OpsCrew did not write: it stays.
    fake.addRecord(zone, { type: "TXT", name: "asuid.shop.example.com", content: '"other"' });
    const { deps } = await createTestDeps({ confirmText: "shop-api", fetch: fake.fetch });
    deps.env.CLOUDFLARE_API_TOKEN = cloudflare.token;
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      hasDestroy: true,
      deleteCount: 4,
      outputs: {
        asuid_validation_records: [
          { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
        ],
        app_fqdn: fqdn,
      },
    });
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAzureDestroy(deps, {
      plan: designed.plan,
      engine,
      allowWorkspaceFallback: true,
    });

    expect(result.destroyed).toBe(true);
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["iac-apply", "cloudflare-apply"]);
    expect(cloudflare.records()).toEqual(['TXT asuid.shop.example.com "other"']);
  });
});

describe("a script approves a Azure plan by the hash --plan-only printed (#86)", () => {
  /** The fake engine, its plans written as real files whose SHA-256 is the plan's hash. */
  function filedEngine(outputs?: Record<string, unknown>) {
    const engine = fakeEngine(outputs === undefined ? undefined : { outputs });
    const plan = engine.plan.bind(engine);
    let count = 0;
    engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      count += 1;
      const bytes = `azure plan ${count}`;
      await mkdir(path.dirname(args[1]), { recursive: true });
      await writeFile(args[1], bytes);
      const planHash = createHash("sha256").update(bytes).digest("hex");
      return { ...(await plan(...args)), planHash };
    });
    return engine;
  }

  it("--plan-only says that the records' plan follows when this one makes the address, or may when it changes it", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const follow = async (outputs: Record<string, unknown>, action?: string) => {
      const engine = fakeEngine({
        outputs,
        planJson: {
          resource_changes: [],
          output_changes:
            action === undefined ? {} : { app_fqdn: { actions: [action], after_unknown: true } },
        },
      });
      const result = await runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
        planOnly: true,
      });
      const plans = followingPlans(result);
      // The domain is bound to the app only once its records are there.
      expect(plans.at(-1)).toEqual({
        plan: `the infrastructure plan that binds ${designed.plan.dns.domain} to the app`,
        certain: true,
      });
      return plans.slice(0, -1);
    };
    const plan = `the plan for ${designed.plan.dns.domain}'s records at Cloudflare`;
    expect(await follow({}, "create")).toEqual([{ plan, certain: true }]);
    expect(await follow({ app_fqdn: "shop.example.azurecontainerapps.io" }, "update")).toEqual([
      { plan, certain: false, when: "if its address changes" },
    ]);
    expect(await follow({ app_fqdn: "shop.example.azurecontainerapps.io" })).toEqual([]);
  });

  it("--plan-only saves the plan, and --approve with its hash applies it without planning again", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const engine = filedEngine();
    const run = (extra: { planOnly?: true; approveHashes?: readonly string[] }) =>
      runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
        ...extra,
      });

    const first = await run({ planOnly: true });
    const hash = first.planSummary.planHash;
    const saved = await findSavedPlan(deps.paths.files.plansDir, hash);
    expect(saved?.planFile.endsWith(".azure.tfplan")).toBe(true);
    expect(engine.applyCalls).toBe(0);

    const second = await run({ approveHashes: [hash] });
    expect(second.applied).toBe(true);
    const [, planFile, applyOptions] = vi.mocked(engine.apply).mock.calls[0] ?? [];
    expect(planFile).toBe(first.planSummary.planFile);
    expect(applyOptions).toMatchObject({ approvedPlanHash: hash });
    expect(
      vi.mocked(engine.plan).mock.invocationCallOrder[1] ?? Number.POSITIVE_INFINITY,
    ).toBeGreaterThan(vi.mocked(engine.apply).mock.invocationCallOrder[0] ?? 0);
    expect((await findSavedPlan(deps.paths.files.plansDir, hash))?.appliedAt).toBeDefined();
  });

  it("a binding round the script didn't approve gives its saved hash, and --approve with it binds the domain", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAzureDesign(deps, {
      optionId: "azure-lean",
      allowWorkspaceFallback: true,
    });
    const engine = filedEngine({
      asuid_validation_records: [
        { name: "asuid.shop.example.com", value: "VERIFICATION-TOKEN-123" },
      ],
      app_fqdn: "opscrew-shop-api-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
    });
    const cloudflare = fakeManagedZone();
    // The script approves the first plan and the records, as `--approve` with their hashes would;
    // the binding's plan doesn't exist yet when it runs, so its hash is not among them.
    const gate = deps.approvals.request.bind(deps.approvals);
    let infraRequests = 0;
    const request = vi.spyOn(deps.approvals, "request").mockImplementation(async (r) => {
      if (r.kind === "iac-apply" && ++infraRequests === 2) {
        return {
          id: "binding",
          kind: r.kind,
          title: r.title,
          planHash: r.planHash,
          approved: false,
          approver: "--approve flag",
          decidedAt: "2026-11-27T12:00:00.000Z",
          reason: "not among the --approve hashes",
        };
      }
      return gate(r);
    });
    const run = (extra: { approveHashes?: readonly string[] } = {}) =>
      runAzureProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: cloudflare.managed,
        ...extra,
      });

    const first = await run();
    expect(engine.applyCalls).toBe(1);
    expect(first.applied).toBe(true);
    expect(first.domainBound).toBe(false);
    const binding = first.bindingPlanHash as string;
    expect(binding).toMatch(/^[0-9a-f]{64}$/);
    const saved = await findSavedPlan(deps.paths.files.plansDir, binding);
    expect(saved?.planFile.endsWith(".azure.tfplan")).toBe(true);
    expect(saved?.appliedAt).toBeUndefined();
    expect(vi.mocked(deps.reporter.info).mock.calls.flat().join("\n")).toContain(
      `opscrew provision --approve ${binding}`,
    );

    request.mockImplementation(gate);
    const second = await run({ approveHashes: [binding] });
    // The saved binding plan is applied as it was reviewed, without planning it again.
    expect(engine.plan).toHaveBeenCalledTimes(2);
    expect(vi.mocked(engine.apply).mock.calls[1]?.[1]).toBe(saved?.planFile);
    expect(second.domainBound).toBe(true);
    expect(second.bindingPlanHash).toBeUndefined();
  });
});
