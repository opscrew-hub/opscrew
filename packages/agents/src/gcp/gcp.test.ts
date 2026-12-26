import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhaseDeps } from "../context";
import type { DriftReport } from "../drift";
import { findSavedPlan } from "../provision";
import { followingPlans } from "../provision/more-plans";
import { fakeManagedZone } from "../shared/__fixtures__/cloudflare-zone";
import { requireManagedApplySucceeded } from "../shared/managed-apply";
import { writeManagedState } from "../testing/managed-cloud";
import {
  planGcpRetarget,
  runGcpAdvise,
  runGcpDesign,
  runGcpDestroy,
  runGcpDrift,
  runGcpLogs,
  runGcpProvision,
  runGcpRotateSecrets,
  runGcpSnapshotList,
  runGcpSnapshotTake,
  runGcpStatus,
  runGcpVerify,
} from "./index";

const PLAN_HASH = "e".repeat(64);
const DESTROY_HASH = "f".repeat(64);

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
    generatedAt: "2026-11-28T00:00:00.000Z",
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
    answeredAt: "2026-11-28T00:00:00.000Z",
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 80, currency: "USD" },
    provider: "gcp",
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
  const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-gcp-agent-"));
  tempDirs.push(root);
  const paths = resolveProjectPaths(root, { homedir: path.join(root, ".home") });
  const audit = new MemoryAuditLog();
  const approvals = new ApprovalGate({
    handler: {
      request: async () => ({
        approved: options?.approve ?? true,
        approver: "tester",
        decidedAt: "2026-11-28T00:00:00.000Z",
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
    clock: { now: () => new Date("2026-11-28T00:00:00.000Z") },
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
      accountId: "my-gcp-project-123",
      principalArn: "gcp:project:my-gcp-project-123",
    })),
    readStatus: vi.fn(async () => ({
      healthy: true,
      region: "europe-west1",
      accountId: "my-gcp-project-123",
      compute: {
        kind: "cloud-run",
        status: "Running",
        endpoint: "https://shop.example.com",
      },
      services: [{ name: "postgres", service: "cloud-sql-postgres", status: "RUNNABLE" }],
      alarms: [],
    })),
    readLogs: vi.fn(async () => [
      { timestamp: "2026-11-28T00:00:00.000Z", stream: "app", message: "ready on 3000" },
    ]),
    writeSecrets: vi.fn(async ({ secrets }: { secrets: readonly ManagedCloudSecretWrite[] }) => ({
      written: secrets.map((s) => s.name),
    })),
    listSnapshots: vi.fn(async () => [
      {
        id: "1732752000000",
        service: "cloud-sql-postgres",
        engine: "postgres",
        createdAt: "2026-11-27T23:00:00.000Z",
        status: "SUCCESSFUL",
      },
    ]),
    takeSnapshot: vi.fn(async ({ snapshotId, service }) => ({
      id: snapshotId,
      service,
      engine: "postgres",
      createdAt: "2026-11-28T00:00:00.000Z",
      status: "SUCCESSFUL",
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
        createdAt: "2026-11-28T00:00:00.000Z",
        changes: [
          {
            address: "google_cloud_run_v2_service.app",
            type: "google_cloud_run_v2_service",
            name: "app",
            provider: "registry.opentofu.org/hashicorp/google",
            action: destroy ? "delete" : "create",
          },
        ],
        counts: { create: destroy ? 0 : 1, update: 0, delete: deleteCount, replace: 0 },
        hasDestroy: destroy,
        planJson: options?.planJson ?? {
          resource_changes: [
            {
              address: "google_logging_project_bucket_config.app",
              type: "google_logging_project_bucket_config",
              change: { actions: ["create"], after: { retention_days: 30 } },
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

describe("GCP core phase orchestration (Feature 039 T3906)", () => {
  it("fails closed by default when @opscrew/provider-gcp is not installed", async () => {
    const { deps } = await createTestDeps();
    await expect(runGcpDesign(deps, { optionId: "gcp-lean" })).rejects.toThrow(/not installed yet/);
  });

  it("designs GCP presets, applies --set overrides, and persists validated plan.yaml", async () => {
    const { deps } = await createTestDeps();
    const res = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      setFlags: ["compute=compute-engine"],
      allowWorkspaceFallback: true,
    });
    expect(res.options.map((o) => o.id)).toEqual(["gcp-lean", "gcp-balanced", "gcp-production-ha"]);
    expect(res.target.provider).toBe("gcp");
    expect(res.target.compute).toBe("compute-engine");
    expect(res.appliedOverrides).toHaveLength(1);
    const saved = await readFile(deps.paths.files.plan, "utf8");
    expect(saved).toContain("provider: gcp");
    expect(saved).toContain("compute-engine");
  });

  it("blocks GCP provision when SecOps detects legacy Serverless VPC Access Connector or public Cloud SQL", async () => {
    const { deps, audit } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-lean",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      planJson: {
        planned_values: {
          root_module: {
            resources: [
              {
                address: "google_vpc_access_connector.legacy",
                mode: "managed",
                type: "google_vpc_access_connector",
                values: { name: "legacy-conn" },
              },
            ],
          },
        },
        resource_changes: [
          {
            address: "google_vpc_access_connector.legacy",
            type: "google_vpc_access_connector",
            change: { actions: ["create"], after: { name: "legacy-conn" } },
          },
        ],
      },
    });
    const connector = fakeConnector();

    await expect(
      runGcpProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      }),
    ).rejects.toThrow(/Blocked GCP plan due to/);

    expect(engine.applied).toBe(false);
    expect(audit.entries.some((e) => e.kind === "iac" && e.decision === "refused")).toBe(true);
  });

  it("provisions with hash-bound approval, writes Secret Manager versions out-of-band, and writes the domain's records through an approved Cloudflare plan", async () => {
    const { deps, audit, root } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        acme_validation_records: [
          {
            name: "_acme-challenge.shop.example.com.",
            value: "token.authorize.certificatemanager.goog.",
          },
        ],
        alb_ip: "34.120.0.10",
        app_endpoint: "https://shop-api-abc-ew.a.run.app",
      },
    });
    const connector = fakeConnector();
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runGcpProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      secrets: [{ store: "secret-manager", name: "APP_SECRET", value: "super-secret-gcp-xyz" }],
      cloudflare: cloudflare.managed,
    });

    expect(result.applied).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("versions.tf"))).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("iam.tf"))).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("opscrew-deploy.yml"))).toBe(true);
    expect(result.writtenSecretNames).toEqual(["opscrew_shop-api_prod_APP_SECRET"]);
    // Both kinds of records, DNS only, and nothing else; never the run.app address.
    expect(designed.plan.dns.proxied).toBe(false);
    expect(cloudflare.records()).toEqual([
      "A shop.example.com 34.120.0.10",
      "CNAME _acme-challenge.shop.example.com token.authorize.certificatemanager.goog",
    ]);
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual([
      "repo-write",
      "iac-apply",
      "cloudflare-apply",
    ]);

    expect(JSON.stringify(audit.entries)).not.toContain("super-secret-gcp-xyz");
    const iamTf = await readFile(path.join(root, designed.plan.infra.dir, "iam.tf"), "utf8");
    expect(iamTf).toContain("assertion.repository == 'acme/shop'");
  });

  it("runs status, logs, verify, drift, snapshot list/take/drill, rotate, advise, retarget, and typed destroy", async () => {
    const { deps } = await createTestDeps({ approve: true, confirmText: "shop-api" });
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const connector = fakeConnector();
    const engine = fakeEngine({
      outputs: { artifact_registry_repository: "europe-west1-docker.pkg.dev/shop-project/images" },
    });

    const status = await runGcpStatus(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(status.status.healthy).toBe(true);

    const logs = await runGcpLogs(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(logs.lines[0]?.message).toBe("ready on 3000");

    const verify = await runGcpVerify(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(verify.ok).toBe(true);

    const drift = await runGcpDrift(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).length).toBeGreaterThan(0);

    const snaps = await runGcpSnapshotList(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(snaps).toHaveLength(1);

    // A change reads the project from the outputs of the environment's own state.
    await writeManagedState(deps, designed.plan);
    const taken = await runGcpSnapshotTake(deps, {
      plan: designed.plan,
      engine,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(taken.id).toContain("opscrew-shop-api-prod-db");

    engine.stateResources = async () => ['google_secret_manager_secret.env["JWT_SECRET"]'];
    const rotated = await runGcpRotateSecrets(deps, {
      plan: designed.plan,
      engine,
      connector,
      allowWorkspaceFallback: true,
      secrets: [{ store: "secret-manager", name: "JWT_SECRET", value: "new-secret-value" }],
    });
    expect(rotated.written).toEqual(["opscrew_shop-api_prod_JWT_SECRET"]);

    const advice = await runGcpAdvise(deps, {
      plan: designed.plan,
      allowWorkspaceFallback: true,
    });
    expect(advice.length).toBeGreaterThan(0);

    const retarget = await planGcpRetarget(deps, {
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
    expect(retarget.target.compute).toBe("compute-engine");
    // What runs beside the web process on the app's own server is asked for too.
    const beside = {
      workers: [{ name: "mailer", command: "node m.js", enabled: true }],
      cron: [{ name: "tick", schedule: "0 5 * * *", command: "node t.js", enabled: true }],
    } as unknown as DeployPlan["processes"];
    const asked: Parameters<typeof connector.readStatus>[0][] = [];
    await runGcpStatus(deps, {
      plan: { ...designed.plan, target: retarget.target, processes: beside },
      engine,
      connector: {
        ...connector,
        readStatus: async (input) => {
          asked.push(input);
          return connector.readStatus(input);
        },
      },
      allowWorkspaceFallback: true,
    });
    expect(asked).toMatchObject([{ workers: ["mailer"], jobs: ["tick"] }]);

    const destroyEngine = fakeEngine({ hasDestroy: true, deleteCount: 3 });
    const destroyed = await runGcpDestroy(deps, {
      plan: designed.plan,
      engine: destroyEngine,
      allowWorkspaceFallback: true,
    });
    expect(destroyed.destroyed).toBe(true);
    expect(destroyEngine.applied).toBe(true);

    const { deps: badDeps } = await createTestDeps({ approve: true, confirmText: "wrong" });
    const badEngine = fakeEngine({ hasDestroy: true, deleteCount: 3 });
    await expect(
      runGcpDestroy(badDeps, {
        plan: designed.plan,
        engine: badEngine,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(OpsCrewError);
    expect(badEngine.applied).toBe(false);
  });

  it("asks for and applies a plan without changes when there are secrets to write, and writes them", async () => {
    const { deps } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = unchanged(fakeEngine());
    const connector = fakeConnector();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runGcpProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      secrets: [{ store: "secret-manager", name: "APP_SECRET", value: "changed-value-gcp" }],
    });

    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["repo-write", "iac-apply"]);
    expect(engine.applyCalls).toBe(1);
    expect(result.writtenSecretNames).toEqual(["opscrew_shop-api_prod_APP_SECRET"]);
    expect(connector.writeSecrets).toHaveBeenCalled();
  });

  it("status and verify read the app's address from the outputs", async () => {
    const fetched: string[] = [];
    const { deps, root } = await createTestDeps({
      fetch: (async (url: string) => {
        fetched.push(String(url));
        return new Response("ok", { status: 200 });
      }) as unknown as PhaseDeps["fetch"],
    });
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-lean",
      allowWorkspaceFallback: true,
    });
    const runApp = "https://shop-api-abc-ew.a.run.app";
    const engine = fakeEngine({ outputs: { app_endpoint: runApp } });
    const infraDir = path.join(root, designed.plan.infra.dir);
    await mkdir(infraDir, { recursive: true });
    await writeFile(path.join(infraDir, "terraform.tfstate"), '{"version":4}', "utf8");
    const connector = fakeConnector({
      readStatus: vi.fn(async () => ({
        healthy: true,
        region: "europe-west1",
        compute: { kind: "cloud-run", status: "Running" },
        services: [],
      })),
    });

    const status = await runGcpStatus(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
      engine,
    });
    expect(status.address).toBe(runApp);
    expect(status.lines).toContain(`App address: ${runApp}`);

    const { domain: _domain, ...dns } = designed.plan.dns;
    const verify = await runGcpVerify(deps, {
      plan: { ...designed.plan, dns },
      connector,
      allowWorkspaceFallback: true,
      engine,
    });
    expect(verify.ok).toBe(true);
    expect(fetched).toEqual([`${runApp}${designed.plan.app.healthPath}`]);
  });

  it("stops before planning when the domain is on Cloudflare and there is no zone", async () => {
    const { deps } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine();
    await expect(
      runGcpProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/shop\.example\.com is on Cloudflare, but OpsCrew has no access/);
    expect(engine.plan).not.toHaveBeenCalled();
  });

  it("says plainly that Cloud Run without the load balancer leaves the domain unserved", async () => {
    const { deps } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-lean",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({ outputs: { app_endpoint: "https://shop-api-abc-ew.a.run.app" } });
    const cloudflare = fakeManagedZone();
    await runGcpProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
    });
    expect(cloudflare.writes()).toEqual([]);
    expect(deps.reporter.warn).toHaveBeenCalledWith(
      expect.stringContaining("Cloud Run without the global load balancer"),
    );
  });

  it("rejects malformed GCP plugin missing required render/design hooks", async () => {
    const { deps } = await createTestDeps();
    const incompletePlugin: ManagedCloudProviderDefinition = {
      contractVersion: 1,
      id: "gcp",
      displayName: "Google Cloud",
      packageName: "@opscrew/provider-gcp",
      credentials: { envVars: [], secretPatterns: [], consoleUrl: "", instructions: "" },
      regions: [],
      presets: ["lean"],
      createConnector: () => fakeConnector(),
    };
    await expect(runGcpDesign(deps, { plugin: incompletePlugin })).rejects.toThrow(
      /missing required design\/render hooks/,
    );
  });
});

describe("GCP apply result ok=false fails closed (issue #87)", () => {
  const FAILED_APPLY: IacApplyResult = { ok: false, outputs: {}, log: "synthetic apply failure" };
  const FAKE_SECRET_VALUE = "synthetic-fake-gcp-secret";

  async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  it("rejects GCP provision after a failed hash-bound apply and writes no Secret Manager versions or ACME records", async () => {
    const { deps, audit } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-lean",
      allowWorkspaceFallback: true,
    });
    // Design reports its own success; only the provision's reports count below.
    vi.mocked(deps.reporter.success).mockClear();
    const engine = fakeEngine({ applyResult: FAILED_APPLY });
    const connector = fakeConnector();
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const error = await rejectionOf(
      runGcpProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        secrets: [{ store: "secret-manager", name: "APP_SECRET", value: FAKE_SECRET_VALUE }],
        cloudflare: cloudflare.managed,
      }),
    );

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("ENGINE_FAILED");
    expect((error as OpsCrewError).message).toMatch(/GCP|Google Cloud/);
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
      expect.stringMatching(/Applied GCP plan/),
    );
    expect(audit.entries.some((e) => e.kind === "secret-set")).toBe(false);
    expect((error as OpsCrewError).message).toMatch(/failed part-way/);
    expect(
      audit.entries.some(
        (e) => e.kind === "iac" && e.target === PLAN_HASH && e.decision === "refused",
      ),
    ).toBe(true);
  });

  it("rejects GCP destroy after a failed typed-confirmed, hash-bound apply", async () => {
    const { deps, audit } = await createTestDeps({ approve: true, confirmText: "shop-api" });
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    // Design reports its own success; only the destroy's reports count below.
    vi.mocked(deps.reporter.success).mockClear();
    const engine = fakeEngine({ hasDestroy: true, deleteCount: 3, applyResult: FAILED_APPLY });
    const request = vi.spyOn(deps.approvals, "request");

    const error = await rejectionOf(
      runGcpDestroy(deps, { plan: designed.plan, engine, allowWorkspaceFallback: true }),
    );

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("ENGINE_FAILED");
    expect((error as OpsCrewError).message).toMatch(/GCP|Google Cloud/);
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

describe("a bucket name another customer has (#540)", () => {
  it("says to take the bucket out of the plan", async () => {
    const { deps } = await createTestDeps();
    const failed = (log: string) =>
      requireManagedApplySucceeded(deps, {
        provider: "Google Cloud",
        auditPrefix: "gcp",
        operation: "provision",
        appName: "shop-api",
        planHash: PLAN_HASH,
        result: { ok: false, outputs: {}, log },
      });
    await expect(
      failed("googleapi: Error 409: The requested bucket name is not available. conflict"),
    ).rejects.toMatchObject({ hint: expect.stringContaining("remove `components.storage`") });
    await expect(failed("Error 403: denied")).rejects.toMatchObject({
      hint: expect.not.stringContaining("components.storage"),
    });
  });
});

describe("Google Cloud destroy removes the domain's records (issue #86)", () => {
  it("deletes the A record at the released global IP, and the validation CNAME, after the destroy's apply", async () => {
    const cloudflare = fakeManagedZone();
    const { fake, zone } = cloudflare;
    fake.addRecord(zone, {
      type: "CNAME",
      name: "_acme-challenge.shop.example.com",
      content: "token.authorize.certificatemanager.goog",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    fake.addRecord(zone, {
      type: "A",
      name: "shop.example.com",
      content: "34.120.0.10",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps } = await createTestDeps({ confirmText: "shop-api", fetch: fake.fetch });
    deps.env.CLOUDFLARE_API_TOKEN = cloudflare.token;
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      hasDestroy: true,
      deleteCount: 4,
      outputs: {
        acme_validation_records: [
          {
            name: "_acme-challenge.shop.example.com.",
            value: "token.authorize.certificatemanager.goog.",
          },
        ],
        alb_ip: "34.120.0.10",
      },
    });
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runGcpDestroy(deps, {
      plan: designed.plan,
      engine,
      allowWorkspaceFallback: true,
    });

    expect(result.destroyed).toBe(true);
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["iac-apply", "cloudflare-apply"]);
    expect(cloudflare.records()).toEqual([]);
  });

  it("without a Cloudflare token, completes the destroy and lists the records to delete by hand", async () => {
    const { deps } = await createTestDeps({ confirmText: "shop-api" });
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      hasDestroy: true,
      deleteCount: 4,
      outputs: { alb_ip: "34.120.0.10" },
    });

    const result = await runGcpDestroy(deps, {
      plan: designed.plan,
      engine,
      allowWorkspaceFallback: true,
    });

    expect(result.destroyed).toBe(true);
    expect(result.recordsLeft).toEqual([
      expect.stringContaining("A shop.example.com → 34.120.0.10"),
    ]);

    const warning = vi
      .mocked(deps.reporter.warn)
      .mock.calls.map(([line]) => line)
      .join("\n");
    expect(warning).toContain("CLOUDFLARE_API_TOKEN is not set");
    expect(warning).toContain("A shop.example.com → 34.120.0.10");
    expect(warning).toContain("another customer");
  });
});

describe("another domain for an app on Google Cloud", () => {
  it("a change of the domain deletes the records at the one before, right before the apply (#607)", async () => {
    const cloudflare = fakeManagedZone();
    const { fake, zone } = cloudflare;
    fake.addRecord(zone, {
      type: "CNAME",
      name: "_acme-challenge.shop.example.com",
      content: "token.authorize.certificatemanager.goog",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    fake.addRecord(zone, {
      type: "A",
      name: "shop.example.com",
      content: "34.120.0.10",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps } = await createTestDeps({
      confirmText: "shop-api",
      fetch: cloudflare.fake.fetch,
    });
    deps.env.CLOUDFLARE_API_TOKEN = cloudflare.token;
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        acme_validation_records: [
          {
            name: "_acme-challenge.store.example.com.",
            value: "other.authorize.certificatemanager.goog.",
          },
        ],
        alb_ip: "34.120.0.10",
      },
    });
    const now = engine.output.bind(engine);
    engine.output = async (...args: Parameters<typeof now>) =>
      engine.applyCalls > 0
        ? now(...args)
        : {
            acme_validation_records: [
              {
                name: "_acme-challenge.shop.example.com.",
                value: "token.authorize.certificatemanager.goog.",
              },
            ],
            alb_ip: "34.120.0.10",
          };
    const request = vi.spyOn(deps.approvals, "request");
    const run = (planOnly: boolean) =>
      runGcpProvision(deps, {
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
      expect(cloudflare.records()).toEqual([]);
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
});

describe("a script approves a Gcp plan by the hash --plan-only printed (#86)", () => {
  /** The fake engine, its plans written as real files whose SHA-256 is the plan's hash. */
  function filedEngine() {
    const engine = fakeEngine();
    const plan = engine.plan.bind(engine);
    let count = 0;
    engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      count += 1;
      const bytes = `gcp plan ${count}`;
      await mkdir(path.dirname(args[1]), { recursive: true });
      await writeFile(args[1], bytes);
      const planHash = createHash("sha256").update(bytes).digest("hex");
      return { ...(await plan(...args)), planHash };
    });
    return engine;
  }

  it("--plan-only says that the records' plan follows when this one makes the address, or may when it changes it", async () => {
    const { deps } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const follow = async (outputs: Record<string, unknown>, action?: string) => {
      const engine = fakeEngine({
        outputs,
        planJson: {
          resource_changes: [],
          output_changes:
            action === undefined ? {} : { alb_ip: { actions: [action], after_unknown: true } },
        },
      });
      const result = await runGcpProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
        planOnly: true,
      });
      return followingPlans(result).filter(({ plan }) => plan.includes("records"));
    };
    const plan = `the plan for ${designed.plan.dns.domain}'s records at Cloudflare`;
    expect(await follow({}, "create")).toEqual([{ plan, certain: true }]);
    expect(await follow({ alb_ip: "34.120.0.10" }, "update")).toEqual([
      { plan, certain: false, when: "if its address changes" },
    ]);
    expect(await follow({ alb_ip: "34.120.0.10" })).toEqual([]);
  });

  it("--plan-only saves the plan, and --approve with its hash applies it without planning again", async () => {
    const { deps } = await createTestDeps();
    const designed = await runGcpDesign(deps, {
      optionId: "gcp-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = filedEngine();
    const run = (extra: { planOnly?: true; approveHashes?: readonly string[] }) =>
      runGcpProvision(deps, {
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
    expect(saved?.planFile.endsWith(".gcp.tfplan")).toBe(true);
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
});
