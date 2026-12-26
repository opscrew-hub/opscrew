import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type {
  ApprovalRequest,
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
  findExecutable,
  MemoryApprovalStore,
  MemoryAuditLog,
  OpsCrewError,
  Redactor,
  registerBundledManagedProvider,
  resolveProjectPaths,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DEPLOY_SECRETS, stampMarker } from "@opscrew/iac-templates";
import {
  type Architecture,
  AwsTargetSchema,
  type DeclaredApp,
  DeclaredAppSchema,
  type DeployPlan,
  EnvironmentSchema,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhaseDeps } from "../context";
import { runDestroy } from "../destroy";
import type { DriftReport } from "../drift";
import { environmentPaths } from "../environments";
import { findSavedPlan, runProvision } from "../provision";
import { followingPlans } from "../provision/more-plans";
import { ensureStatePassphrase, readServerAddresses } from "../shared";
import { fakeManagedZone } from "../shared/__fixtures__/cloudflare-zone";
import {
  createProject,
  createTestPhaseDeps,
  FakeFirstBoot,
  FakeGitHub,
  HOST_KEY,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
} from "../testing";
import {
  planAwsRetarget,
  runAwsAdvise,
  runAwsDesign,
  runAwsDestroy,
  runAwsDrift,
  runAwsLogs,
  runAwsProvision,
  runAwsRotateSecrets,
  runAwsSnapshotList,
  runAwsSnapshotTake,
  runAwsStatus,
  runAwsVerify,
} from "./index";
import { loadAwsPlugin } from "./loader";
import { awsSecretNames, unvalidatedNames } from "./provision";

const PLAN_HASH = "a".repeat(64);
const DESTROY_HASH = "b".repeat(64);

/** The infrastructure files a drift report names. */
const driftedFiles = ({ files }: DriftReport) => [...files.changed, ...files.created];

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

/** The plan with `names` as the app's secrets (the AWS design lists none of its own). */
function withSecrets(plan: DeployPlan, names: readonly string[]): DeployPlan {
  return {
    ...plan,
    app: {
      ...plan.app,
      env: names.map((name) => ({ name, secret: true, source: "user" as const })),
    },
  };
}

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

/** Writes the analysis of an app without a database or cache, which Lambda and Lightsail can run. */
async function withoutServices(deps: PhaseDeps): Promise<void> {
  await writeArtifact("architecture", deps.paths.files.architecture, {
    ...sampleArchitecture(),
    facts: { ...sampleFacts(), services: [] },
  });
}

/** Writes the app's analysis with the frameworks `frameworks`. */
async function analyzedAs(deps: PhaseDeps, frameworks: ProjectFacts["frameworks"]): Promise<void> {
  await writeArtifact("architecture", deps.paths.files.architecture, {
    ...sampleArchitecture(),
    facts: { ...sampleFacts(), frameworks },
  });
}

function sampleRequirements(): Requirements {
  return {
    schemaVersion: 1,
    answeredAt: "2026-11-27T12:00:00.000Z",
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 80, currency: "USD" },
    provider: "aws",
    region: "us-east",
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
  const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-aws-agent-"));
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
      accountId: "123456789012",
      principalArn: "arn:aws:iam::123456789012:user/tester",
    })),
    readStatus: vi.fn(async () => ({
      healthy: true,
      region: "us-east-1",
      accountId: "123456789012",
      compute: {
        kind: "ecs-fargate",
        status: "ACTIVE",
        desiredCount: 2,
        runningCount: 2,
        endpoint: "https://shop.example.com",
      },
      services: [{ name: "postgres", service: "rds-postgres", status: "available" }],
      alarms: [{ name: "shop-api-5xx", state: "OK" as const }],
    })),
    readLogs: vi.fn(async () => [
      { timestamp: "2026-11-27T12:00:00.000Z", stream: "ecs/web/1", message: "ready on 3000" },
    ]),
    writeSecrets: vi.fn(async ({ secrets }: { secrets: readonly ManagedCloudSecretWrite[] }) => ({
      written: secrets.map((s) => s.name),
    })),
    listSnapshots: vi.fn(async () => [
      {
        id: "shop-api-prod-20261127",
        service: "rds-postgres",
        engine: "postgres",
        createdAt: "2026-11-27T11:00:00.000Z",
        status: "available",
        sizeGb: 20,
      },
    ]),
    takeSnapshot: vi.fn(async ({ snapshotId, service }) => ({
      id: snapshotId,
      service,
      engine: "postgres",
      createdAt: "2026-11-27T12:00:00.000Z",
      status: "creating",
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
        changes: destroy
          ? [
              {
                address: "aws_vpc.main",
                type: "aws_vpc",
                name: "main",
                provider: "registry.opentofu.org/hashicorp/aws",
                action: "delete",
              },
            ]
          : [
              {
                address: "aws_vpc.main",
                type: "aws_vpc",
                name: "main",
                provider: "registry.opentofu.org/hashicorp/aws",
                action: "create",
              },
            ],
        counts: { create: destroy ? 0 : 1, update: 0, delete: deleteCount, replace: 0 },
        hasDestroy: destroy,
        planJson: options?.planJson ?? {
          resource_changes: [
            {
              address: "aws_cloudwatch_log_group.app",
              type: "aws_cloudwatch_log_group",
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
      return {
        ok: true,
        outputs: options?.outputs ?? {},
        log: "Apply complete!",
      };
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

describe("AWS core phase orchestration (Feature 034 T3408 & T3409)", () => {
  it("fails closed by default when @opscrew/provider-aws is not installed (Blocker #3)", async () => {
    const { deps } = await createTestDeps();
    await expect(runAwsDesign(deps, { optionId: "aws-balanced" })).rejects.toThrow(
      /not installed yet/,
    );
  });

  it("designs AWS presets, applies --set overrides, and persists validated plan.yaml", async () => {
    const { deps } = await createTestDeps();
    const res = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    expect(res.options.map((o) => o.id)).toEqual(["aws-lean", "aws-balanced", "aws-production-ha"]);
    expect(res.target.provider).toBe("aws");
    expect(res.target.compute).toBe("ec2-compose");
    expect(res.appliedOverrides).toHaveLength(1);
    expect(res.plan.target.provider).toBe("aws");
    const saved = await readFile(deps.paths.files.plan, "utf8");
    expect(saved).toContain("provider: aws");
    expect(saved).toContain("ec2-compose");
  });

  it("lists the app's detected environment variables in the plan, secrets marked, each for the user to set (#87)", async () => {
    const { deps } = await createTestDeps();
    const facts = sampleFacts();
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...sampleArchitecture(),
      facts: {
        ...facts,
        envVars: [
          ...facts.envVars,
          {
            name: "LOG_LEVEL",
            files: ["src/log.ts"],
            clientExposed: false,
            secretLikely: false,
            hasDefault: true,
          },
          { name: "PORT", files: ["src/server.ts"], clientExposed: false, secretLikely: false },
        ],
      },
    });
    const { plan } = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    // OpsCrew fills the addresses of the database and cache it makes (#540), and the port is the
    // plan's own.
    expect(plan.app.env).toEqual([
      { name: "APP_SECRET", secret: true, source: "user" },
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "LOG_LEVEL", secret: false, source: "user", optional: true },
      { name: "REDIS_URL", secret: true, source: "derived" },
    ]);
    expect(awsSecretNames(plan)).toEqual(["APP_SECRET", "DATABASE_URL", "REDIS_URL"]);
  });

  it("keeps the bucket an earlier OpsCrew planned on a re-design, so no provision deletes it (#540)", async () => {
    const { deps } = await createTestDeps();
    const design = () =>
      runAwsDesign(deps, { optionId: "aws-balanced", allowWorkspaceFallback: true });
    const { plan } = await design();
    expect(plan.target).not.toHaveProperty("components.storage");
    const storage = {
      service: "s3-cloudfront-oac",
      why: "fixture",
      monthlyCostUsd: 0.5,
      config: {},
      alternatives: [],
    };
    const target = plan.target as Extract<DeployPlan["target"], { provider: "aws" }>;
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      target: { ...target, components: { ...target.components, storage } },
    });
    expect((await design()).target.components.storage).toEqual(storage);
  });

  it("keeps the user's app.env on a re-design, and adds only what a later analysis found (#87)", async () => {
    const { deps } = await createTestDeps();
    const first = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    // The user removes DATABASE_URL, turns APP_SECRET into a plain setting (refused below: what
    // detection marks secret stays secret), adds one by hand and makes it a secret.
    await writeArtifact("plan", deps.paths.files.plan, {
      ...first.plan,
      app: {
        ...first.plan.app,
        env: [
          { name: "APP_SECRET", secret: false, source: "user" },
          { name: "SMTP_PASSWORD", secret: true, source: "user" },
        ],
      },
      updatedAt: "2026-11-27T13:00:00.000Z",
    });

    const again = await runAwsDesign(deps, {
      optionId: "aws-production-ha",
      allowWorkspaceFallback: true,
    });
    expect(again.plan.app.env).toEqual([
      { name: "APP_SECRET", secret: true, source: "user" },
      { name: "SMTP_PASSWORD", secret: true, source: "user" },
    ]);

    // `opscrew analyze` ran since: what it finds that the plan lacks is added, a new variable and
    // DATABASE_URL too, which the code still reads (the plan doesn't record what was found before).
    const facts = sampleFacts();
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...sampleArchitecture(),
      generatedAt: "2026-11-27T14:00:00.000Z",
      facts: {
        ...facts,
        envVars: [
          ...facts.envVars,
          { name: "STRIPE_KEY", files: ["src/pay.ts"], clientExposed: false, secretLikely: true },
        ],
      },
    });
    const analyzed = await runAwsDesign(deps, {
      optionId: "aws-production-ha",
      allowWorkspaceFallback: true,
    });
    expect(analyzed.plan.app.env.map((v) => v.name)).toEqual([
      "APP_SECRET",
      "SMTP_PASSWORD",
      "DATABASE_URL",
      "STRIPE_KEY",
      "REDIS_URL",
    ]);
  });

  it("blocks AWS provision when SecOps policy detects an unsafe resource (never asks approval or applies)", async () => {
    const { deps, audit } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      planJson: {
        planned_values: {
          root_module: {
            resources: [
              {
                address: "aws_db_instance.main",
                mode: "managed",
                type: "aws_db_instance",
                values: { publicly_accessible: true, storage_encrypted: false },
              },
            ],
          },
        },
        resource_changes: [
          {
            address: "aws_db_instance.main",
            type: "aws_db_instance",
            change: {
              actions: ["create"],
              after: { publicly_accessible: true, storage_encrypted: false },
            },
          },
        ],
      },
    });
    const connector = fakeConnector();

    await expect(
      runAwsProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      }),
    ).rejects.toThrow(/Blocked AWS plan due to/);

    expect(engine.applied).toBe(false);
    expect(audit.entries.some((e) => e.kind === "iac" && e.decision === "refused")).toBe(true);
  });

  it("provisions with hash-bound approval, writes secrets out-of-band without leaking values, and writes the domain's records through an approved Cloudflare plan", async () => {
    const { deps, audit, root } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        acm_validation_records: [
          { name: "_abc.shop.example.com.", type: "CNAME", value: "_xyz.acm-validations.aws." },
        ],
        app_endpoint: "opscrew-shop-api-prod-123.eu-central-1.elb.amazonaws.com",
      },
    });
    const connector = fakeConnector();
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAwsProvision(deps, {
      plan: withSecrets(designed.plan, ["APP_SECRET"]),
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      secrets: [{ name: "APP_SECRET", value: "super-secret-value-xyz" }],
      cloudflare: cloudflare.managed,
    });

    expect(result.applied).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("providers.tf"))).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("acm.tf"))).toBe(true);
    expect(result.renderedFiles.some((f) => f.endsWith("opscrew-deploy.yml"))).toBe(true);
    expect(result.writtenSecretNames).toEqual(["/opscrew/shop-api/prod/APP_SECRET"]);
    // Both kinds of records, DNS only, and nothing else.
    expect(designed.plan.dns.proxied).toBe(false);
    expect(cloudflare.records()).toEqual([
      "CNAME _abc.shop.example.com _xyz.acm-validations.aws",
      "CNAME shop.example.com opscrew-shop-api-prod-123.eu-central-1.elb.amazonaws.com",
    ]);
    // The deploy workflow write, the infrastructure plan, then the Cloudflare records plan.
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual([
      "repo-write",
      "iac-apply",
      "cloudflare-apply",
    ]);
    expect(request.mock.calls[2]?.[0].planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(request.mock.calls[2]?.[0].planHash).not.toBe(PLAN_HASH);

    // Ensure secret value NEVER appears in audit log or rendered HCL!
    const allAudit = JSON.stringify(audit.entries);
    expect(allAudit).not.toContain("super-secret-value-xyz");
    const secretsTf = await readFile(
      path.join(root, designed.plan.infra.dir, "secrets.tf"),
      "utf8",
    );
    expect(secretsTf).not.toContain("super-secret-value-xyz");
    // Blocker #5 check: OIDC sub must use environment:<env> matching workflow.ts!
    const iamOidcTf = await readFile(
      path.join(root, designed.plan.infra.dir, "iam-oidc.tf"),
      "utf8",
    );
    expect(iamOidcTf).toContain("repo:acme/shop:environment:prod");
  });

  it("writes no record in Cloudflare when the records plan's hash is not approved", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        acm_validation_records: [
          { name: "_abc.shop.example.com.", value: "_xyz.acm-validations.aws." },
        ],
        app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com",
      },
    });
    const cloudflare = fakeManagedZone();
    const original = deps.approvals.request.bind(deps.approvals);
    vi.spyOn(deps.approvals, "request").mockImplementation(async (req) =>
      req.kind === "cloudflare-apply"
        ? {
            id: "refused",
            kind: req.kind,
            title: req.title,
            approved: false,
            approver: "tester",
            decidedAt: "2026-11-27T12:00:00.000Z",
          }
        : original(req),
    );

    await expect(
      runAwsProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: cloudflare.managed,
      }),
    ).rejects.toThrow(/Cloudflare records plan was not approved/);
    expect(engine.applyCalls).toBe(1);
    expect(cloudflare.writes()).toEqual([]);
  });

  it("opscrew provision stops before anything changes when the domain is on Cloudflare and no token is set", async () => {
    const { deps } = await createTestDeps();
    await runAwsDesign(deps, { optionId: "aws-balanced", allowWorkspaceFallback: true });
    const engine = fakeEngine();
    await expect(runProvision(deps, { services: { engine: async () => engine } })).rejects.toThrow(
      /Cloudflare.*Nothing was changed/s,
    );
    expect(engine.plan).not.toHaveBeenCalled();
  });

  it("asks nothing and applies nothing for a plan without changes, and still writes the domain's records", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = unchanged(
      fakeEngine({
        outputs: {
          acm_validation_records: [
            { name: "_abc.shop.example.com.", value: "_xyz.acm-validations.aws." },
          ],
          app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com",
        },
      }),
    );
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAwsProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
    });

    expect(result.applied).toBe(false);
    expect(engine.applyCalls).toBe(0);
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["repo-write", "cloudflare-apply"]);
    expect(cloudflare.records()).toEqual([
      "CNAME _abc.shop.example.com _xyz.acm-validations.aws",
      "CNAME shop.example.com lb-1.eu-central-1.elb.amazonaws.com",
    ]);
  });

  it("asks for and applies a plan without changes when there are secrets to write, and writes them", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = unchanged(fakeEngine());
    const connector = fakeConnector();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAwsProvision(deps, {
      plan: withSecrets(designed.plan, ["APP_SECRET"]),
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      secrets: [{ name: "APP_SECRET", value: "changed-aws" }],
    });

    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["repo-write", "iac-apply"]);
    expect(engine.applyCalls).toBe(1);
    expect(result.writtenSecretNames).toEqual(["/opscrew/shop-api/prod/APP_SECRET"]);
    expect(connector.writeSecrets).toHaveBeenCalled();
  });

  it("writes the app's secrets where its compute reads them, which the rendered files name and never hold (#87)", async () => {
    for (const optionId of ["aws-balanced", "aws-production-ha"] as const) {
      const { deps, root } = await createTestDeps();
      const designed = await runAwsDesign(deps, { optionId, allowWorkspaceFallback: true });
      const plan = withSecrets(designed.plan, ["APP_SECRET", "DATABASE_URL"]);
      const names = awsSecretNames(plan);
      expect(names).toEqual(["APP_SECRET", "DATABASE_URL"]);
      const secrets = names.map((name) => ({ name, value: fakeSecret("stripe-live-key", name) }));
      const connector = fakeConnector();

      const result = await runAwsProvision(deps, {
        plan,
        engine: fakeEngine(),
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
        secrets,
      });

      const writes = vi.mocked(connector.writeSecrets).mock.calls[0]?.[0].secrets ?? [];
      const compute = await readFile(
        path.join(root, designed.plan.infra.dir, "compute.tf"),
        "utf8",
      );
      if (optionId === "aws-balanced") {
        // SSM Parameter Store: a SecureString parameter each, each referenced by the task.
        expect(writes.map((w) => [w.store, w.name])).toEqual(
          names.map((name) => ["ssm-parameter", `/opscrew/shop-api/prod/${name}`]),
        );
        for (const name of names) {
          expect(compute).toContain(
            `valueFrom = "arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter/opscrew/\${var.app_name}/\${var.environment}/${name}"`,
          );
        }
      } else {
        // The Secrets Manager bundle: one JSON secret holding them all, a key each in the task.
        expect(writes.map((w) => [w.store, w.name])).toEqual([
          ["secrets-manager", "opscrew/shop-api/prod/app-env"],
        ]);
        expect(JSON.parse(writes[0]?.value ?? "{}")).toEqual(
          Object.fromEntries(secrets.map((s) => [s.name, s.value])),
        );
        for (const name of names) {
          expect(compute).toContain(
            `valueFrom = "\${aws_secretsmanager_secret.app_env.arn}:${name}::"`,
          );
        }
      }
      // The deploy registers the same references (the workflow carries the names).
      const workflowPath = result.renderedFiles.find((f) => f.startsWith(".github/workflows/"));
      const workflow = await readFile(path.join(root, workflowPath ?? ""), "utf8");
      expect(workflow).toContain('\\"secrets\\":[{\\"name\\":\\"APP_SECRET\\"');
      // No value in any file provision wrote (HCL, first-boot file, workflow).
      expect(result.renderedFiles.length).toBeGreaterThan(5);
      for (const file of result.renderedFiles) {
        const content = await readFile(path.join(root, file), "utf8");
        for (const { value } of secrets) expect(content, file).not.toContain(value);
      }
    }
  });

  it("hands a Lightsail deploy the names of the secrets it reads at run time (#87)", async () => {
    const { deps, root } = await createTestDeps();
    await withoutServices(deps);
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=lightsail-containers"],
      allowWorkspaceFallback: true,
    });
    const result = await runAwsProvision(deps, {
      plan: designed.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const workflowPath = result.renderedFiles.find((f) => f.startsWith(".github/workflows/"));
    const workflow = await readFile(path.join(root, workflowPath ?? ""), "utf8");
    expect(workflow).toContain('SECRET_NAMES: "APP_SECRET DATABASE_URL"');
    expect(workflow).toContain('SSM_PATH: "/opscrew/shop-api/prod"');
  });

  it("rotates keys of the Secrets Manager bundle by changing only them in its current JSON (#87)", async () => {
    const { deps, audit } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-production-ha",
      allowWorkspaceFallback: true,
    });
    const current = {
      APP_SECRET: fakeSecret("stripe-live-key", "old"),
      DATABASE_URL: fakeSecret("stripe-live-key", "db"),
    };
    const rotatedValue = fakeSecret("stripe-live-key", "new");
    const connector = fakeConnector({
      readSecret: vi.fn(async () => JSON.stringify(current)),
    });

    const result = await runAwsRotateSecrets(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
      secrets: [{ name: "APP_SECRET", value: rotatedValue }],
    });

    expect(connector.readSecret).toHaveBeenCalledWith({
      region: (designed.plan.target as { region: string }).region,
      name: "opscrew/shop-api/prod/app-env",
    });
    const writes = vi.mocked(connector.writeSecrets).mock.calls[0]?.[0].secrets ?? [];
    expect(writes.map((w) => [w.store, w.name])).toEqual([
      ["secrets-manager", "opscrew/shop-api/prod/app-env"],
    ]);
    // DATABASE_URL keeps its value; only APP_SECRET changed.
    expect(JSON.parse(writes[0]?.value ?? "{}")).toEqual({ ...current, APP_SECRET: rotatedValue });
    expect(result.written).toEqual(["opscrew/shop-api/prod/app-env"]);
    // The values read back are hidden from anything OpsCrew prints.
    expect(deps.redactor.redact(`x ${current.DATABASE_URL} y`)).not.toContain(current.DATABASE_URL);
    // The approval names what changes, never a value.
    expect(JSON.stringify(audit.entries)).not.toContain(rotatedValue);

    // A bundle that isn't a JSON object of text values is left as it is.
    const broken = fakeConnector({ readSecret: vi.fn(async () => "null") });
    await expect(
      runAwsRotateSecrets(deps, {
        plan: designed.plan,
        connector: broken,
        allowWorkspaceFallback: true,
        secrets: [{ name: "APP_SECRET", value: rotatedValue }],
      }),
    ).rejects.toThrow(/doesn't hold the app's secrets as a JSON object of text values/);
    expect(broken.writeSecrets).not.toHaveBeenCalled();

    // A variable the plan doesn't mark secret is refused before anything is asked.
    await expect(
      runAwsRotateSecrets(deps, {
        plan: designed.plan,
        connector,
        allowWorkspaceFallback: true,
        secrets: [{ name: "NOT_IN_PLAN", value: "x" }],
      }),
    ).rejects.toThrow(/NOT_IN_PLAN is not among the app's secrets/);
  });

  it("reads and writes nothing of the bundle when the rotation isn't approved, or can't be done safely (#87)", async () => {
    const declined = await createTestDeps({ approve: false });
    const designed = await runAwsDesign(declined.deps, {
      optionId: "aws-production-ha",
      allowWorkspaceFallback: true,
    });
    const rotate = (deps: PhaseDeps, connector: ManagedCloudConnector) =>
      runAwsRotateSecrets(deps, {
        plan: designed.plan,
        connector,
        allowWorkspaceFallback: true,
        secrets: [{ name: "APP_SECRET", value: fakeSecret("stripe-live-key", "rotated") }],
      });

    const readSecret = vi.fn(async () => JSON.stringify({ APP_SECRET: "a", DATABASE_URL: "b" }));
    const notAsked = fakeConnector({ readSecret });
    await expect(rotate(declined.deps, notAsked)).rejects.toThrow(/was not approved/);
    expect(readSecret).not.toHaveBeenCalled();
    expect(notAsked.writeSecrets).not.toHaveBeenCalled();

    const { deps } = await createTestDeps();
    // A plugin that can't read the bundle would drop its other keys: refused.
    const cannotRead = fakeConnector();
    expect(cannotRead.readSecret).toBeUndefined();
    await expect(rotate(deps, cannotRead)).rejects.toThrow(/can't read .*Nothing was rotated/);
    expect(cannotRead.writeSecrets).not.toHaveBeenCalled();

    // A bundle with no value yet: provision first, said plainly (no AWS error text).
    const empty = fakeConnector({ readSecret: vi.fn(async () => undefined) });
    const error = await rotate(deps, empty).catch((e: unknown) => e);
    expect(String(error)).toMatch(
      /has no value yet.*Nothing was rotated\. Run `opscrew provision` with all the app's secrets first/,
    );
    expect(String(error)).not.toMatch(/HTTP|ResourceNotFound/);
    expect(empty.writeSecrets).not.toHaveBeenCalled();
  });

  it("refuses secret values the app would never get, before anything changes (#87)", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-production-ha",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine();
    const run = (secrets: { name: string; value: string }[]) =>
      runAwsProvision(deps, {
        plan: withSecrets(designed.plan, ["APP_SECRET", "DATABASE_URL"]),
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
        secrets,
      });

    await expect(run([{ name: "NOT_IN_PLAN", value: "x" }])).rejects.toThrow(
      /NOT_IN_PLAN is not among the app's secrets/,
    );
    // The bundle is written whole, so a set missing one would drop it.
    await expect(run([{ name: "APP_SECRET", value: "x" }])).rejects.toThrow(
      /one Secrets Manager secret, which is written whole, and .*DATABASE_URL/,
    );
    expect(engine.applyCalls).toBe(0);
  });

  it("a change of the domain deletes the records at the one before, right before the apply (#607)", async () => {
    const cloudflare = fakeManagedZone();
    const { fake, zone } = cloudflare;
    fake.addRecord(zone, {
      type: "CNAME",
      name: "_abc.shop.example.com",
      content: "_xyz.acm-validations.aws",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    fake.addRecord(zone, {
      type: "CNAME",
      name: "shop.example.com",
      content: "lb-1.eu-central-1.elb.amazonaws.com",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps } = await createTestDeps({
      confirmText: "shop-api",
      fetch: cloudflare.fake.fetch,
    });
    deps.env.CLOUDFLARE_API_TOKEN = cloudflare.token;
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: {
        acm_validation_records: [
          { name: "_def.store.example.com.", value: "_uvw.acm-validations.aws." },
        ],
        app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com",
      },
    });
    const now = engine.output.bind(engine);
    engine.output = async (...args: Parameters<typeof now>) =>
      engine.applyCalls > 0
        ? now(...args)
        : {
            acm_validation_records: [
              { name: "_abc.shop.example.com.", value: "_xyz.acm-validations.aws." },
            ],
            app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com",
          };
    const request = vi.spyOn(deps.approvals, "request");
    const run = (planOnly: boolean) =>
      runAwsProvision(deps, {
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

  it("--plan-only shows the records plan of the state and returns its hash, changing nothing", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      outputs: { app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com" },
    });
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAwsProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
      planOnly: true,
    });

    expect(result.dnsPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.dnsPlanHash).not.toBe(PLAN_HASH);
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["repo-write"]);
    expect(engine.applyCalls).toBe(0);
    expect(cloudflare.writes()).toEqual([]);
  });

  it("--plan-only says that the records' plan follows when this one makes the address, or may when it changes it", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const follow = async (outputs: Record<string, unknown>, action?: string) => {
      const engine = fakeEngine({
        outputs,
        planJson: {
          resource_changes: [],
          output_changes:
            action === undefined
              ? {}
              : { app_endpoint: { actions: [action], after_unknown: true } },
        },
      });
      const result = await runAwsProvision(deps, {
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
    expect(await follow({ app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com" }, "update")).toEqual(
      [{ plan, certain: false, when: "if its address changes" }],
    );
    expect(await follow({ app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com" })).toEqual([]);
  });

  it("stops before planning when the domain is on Cloudflare and there is no zone", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine();
    await expect(
      runAwsProvision(deps, {
        plan: designed.plan,
        engine,
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/shop\.example\.com is on Cloudflare, but OpsCrew has no access/);
    expect(engine.plan).not.toHaveBeenCalled();
    expect(engine.applied).toBe(false);
  });

  it("status and verify read the app's address from the app_endpoint output", async () => {
    const fetched: string[] = [];
    const { deps, root } = await createTestDeps({
      fetch: (async (url: string) => {
        fetched.push(String(url));
        return new Response("ok", { status: 200 });
      }) as unknown as PhaseDeps["fetch"],
    });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const lb = "opscrew-shop-api-prod-123.eu-central-1.elb.amazonaws.com";
    const engine = fakeEngine({ outputs: { app_endpoint: lb } });
    const infraDir = path.join(root, designed.plan.infra.dir);
    await mkdir(infraDir, { recursive: true });
    await writeFile(path.join(infraDir, "terraform.tfstate"), '{"version":4}', "utf8");

    const status = await runAwsStatus(deps, {
      plan: designed.plan,
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      engine,
    });
    expect(status.address).toBe(lb);
    expect(status.lines).toContain(`App address: ${lb}`);

    const { domain: _domain, ...dns } = designed.plan.dns;
    // The real AWS connector reports no endpoint for ECS.
    const connector = fakeConnector({
      readStatus: vi.fn(async () => ({
        healthy: true,
        region: "eu-central-1",
        compute: { kind: "ecs-fargate", status: "ACTIVE" },
        services: [],
      })),
    });
    const verify = await runAwsVerify(deps, {
      plan: { ...designed.plan, dns },
      connector,
      allowWorkspaceFallback: true,
      engine,
    });
    expect(verify.ok).toBe(true);
    expect(fetched).toEqual([`http://${lb}${designed.plan.app.healthPath}`]);
  });

  it("writes OpsCrew's server first-boot file beside an ec2-compose host's HCL, and none for ECS (#87)", async () => {
    const { deps, root } = await createTestDeps();
    const ec2 = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    const result = await runAwsProvision(deps, {
      plan: ec2.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const infraDir = path.join(root, ec2.plan.infra.dir);
    expect(result.renderedFiles).toContain(`${ec2.plan.infra.dir}/cloud-init.yaml`);
    const cloudInit = await readFile(path.join(infraDir, "cloud-init.yaml"), "utf8");
    expect(cloudInit.startsWith("#cloud-config\n")).toBe(true);
    expect(cloudInit).toContain("  - name: deploy\n");
    expect(cloudInit).toContain("/usr/local/sbin/opscrew-install-docker");
    expect(cloudInit).toContain("  - [ufw, allow, 80/tcp]\n");
    expect(cloudInit).toContain("  - [ufw, allow, 443/tcp]\n");
    expect(cloudInit).toContain("/srv/apps");
    // The deploy key, as on OpsCrew's servers: the server deploy reaches the host over SSH.
    const publicKey = (await readFile(deps.paths.files.deployKeyPub, "utf8")).trim();
    expect(publicKey).toMatch(/^ssh-ed25519 /);
    expect(cloudInit).toContain(`    ssh_authorized_keys:\n      - ${publicKey}\n`);
    const compute = await readFile(path.join(infraDir, "compute.tf"), "utf8");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
    expect(compute).toContain('file("${path.module}/cloud-init.yaml")');
    // SSH from the plan's allowed networks (its default: everywhere, key only).
    expect(compute).toMatch(/from_port\s+= 22\n\s+to_port\s+= 22\n\s+protocol\s+= "tcp"/);
    expect(compute).toContain('cidr_blocks      = ["0.0.0.0/0"]');
    expect(compute).toContain('ipv6_cidr_blocks = ["::/0"]');

    const ecs = await createTestDeps();
    const balanced = await runAwsDesign(ecs.deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const ecsResult = await runAwsProvision(ecs.deps, {
      plan: balanced.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    expect(ecsResult.renderedFiles.some((f) => f.endsWith("cloud-init.yaml"))).toBe(false);
  });

  /** An ec2-compose design, with `existing` at its deploy workflow's path when given. */
  async function ec2ComposeWith(existing?: string) {
    const { deps, root } = await createTestDeps();
    const ec2 = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    const workflowFile = path.join(root, ec2.plan.cicd.workflowPath);
    if (existing !== undefined) {
      await mkdir(path.dirname(workflowFile), { recursive: true });
      await writeFile(workflowFile, existing, "utf8");
    }
    return { deps, root, plan: ec2.plan, workflowFile };
  }

  const provisionEc2 = (deps: PhaseDeps, plan: DeployPlan, engine = fakeEngine()) =>
    runAwsProvision(deps, {
      plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });

  it("writes OpsCrew's server deploy files for ec2-compose: Compose, Caddy and the SSH deploy workflow (#87)", async () => {
    const { deps, root, plan, workflowFile } = await ec2ComposeWith();
    const engine = fakeEngine({
      outputs: {
        app_endpoint: "ec2-3-120-0-10.compute.amazonaws.com",
        instance_public_ip: "3.120.0.10",
      },
    });
    const result = await provisionEc2(deps, plan, engine);

    expect(result.renderedFiles).toEqual(
      expect.arrayContaining([
        "opscrew/runtime/compose.yaml",
        "opscrew/runtime/edge/compose.yaml",
        `opscrew/runtime/edge/sites/${plan.app.name}.caddy`,
        plan.cicd.workflowPath,
      ]),
    );
    const workflow = await readFile(workflowFile, "utf8");
    expect(workflow).toMatch(/^# opscrew: generator=\S+ template=gha-deploy@\d+ /);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the workflow's shell variable, not JavaScript.
    expect(workflow).toContain("deploy@${HOST}");
    expect(workflow).toContain("secrets.OPSCREW_SSH_KNOWN_HOSTS");
    // Built for the host's Graviton CPU.
    expect(workflow).toContain("runs-on: ubuntu-24.04-arm");
    expect(workflow).not.toContain("aws-actions/");
    const compose = await readFile(path.join(root, "opscrew/runtime/compose.yaml"), "utf8");
    expect(compose).toContain("env_file:");
    expect(result.serverHost).toBe("3.120.0.10");
  });

  it("has Caddy trust the visitor's address only from Cloudflare's ranges behind its proxy (#87)", async () => {
    const { deps, root, plan } = await ec2ComposeWith();
    const asked: string[] = [];
    deps.fetch = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: { ipv4_cidrs: ["173.245.48.0/20"], ipv6_cidrs: ["2400:cb00::/32"] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as PhaseDeps["fetch"];
    // The shared edge's Caddy configuration, in its Compose file, holds the trusted ranges.
    const edge = path.join(root, "opscrew/runtime/edge/compose.yaml");
    const compute = path.join(root, plan.infra.dir, "compute.tf");

    // DNS only: no proxy in front, so the site trusts no forwarded address and nothing is read.
    await provisionEc2(deps, plan);
    expect(await readFile(edge, "utf8")).not.toContain("trusted_proxies");
    expect(await readFile(compute, "utf8")).toContain("HTTPS from the internet to Caddy");
    expect(asked).toEqual([]);

    // Behind Cloudflare's proxy: Cloudflare's current ranges, as on OpsCrew's servers. With
    // `httpAllowedFrom: edge` the security group admits only them on the web ports (IPv4: the
    // host has no IPv6 address).
    const proxied: DeployPlan = {
      ...plan,
      dns: { ...plan.dns, proxied: true },
      security: { ...plan.security, httpAllowedFrom: "edge" },
    };
    await provisionEc2(deps, proxied);
    expect(await readFile(edge, "utf8")).toContain(
      "trusted_proxies static 173.245.48.0/20 2400:cb00::/32",
    );
    const hcl = await readFile(compute, "utf8");
    expect(hcl).toContain("HTTPS from the proxy of Cloudflare to Caddy");
    expect(hcl).not.toContain("from the internet to Caddy");
    expect(hcl).toContain('cidr_blocks = ["173.245.48.0/20"]');
    expect(asked).toEqual(["https://api.cloudflare.com/client/v4/ips"]);

    // Drift renders the same security group, so it reports no changed file.
    const drift = await runAwsDrift(deps, {
      plan: proxied,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).filter((f) => f.endsWith(".tf"))).toEqual([]);

    // Proxied, but open to anyone (`httpAllowedFrom: any`): Caddy still trusts Cloudflare,
    // and the web ports stay open.
    await provisionEc2(deps, { ...proxied, security: { ...plan.security } });
    expect(await readFile(compute, "utf8")).toContain("HTTPS from the internet to Caddy");
  });

  it("writes nothing to SSM or Secrets Manager for ec2-compose: the deploy brings the app its settings (#87)", async () => {
    const { deps, plan } = await ec2ComposeWith();
    const withSecret = withSecrets(plan, ["APP_SECRET"]);
    const connector = fakeConnector();
    await runAwsProvision(deps, {
      plan: withSecret,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      secrets: [{ name: "APP_SECRET", value: fakeSecret("stripe-live-key", "ec2") }],
    });
    expect(connector.writeSecrets).not.toHaveBeenCalled();
  });

  /** The AWS deploy workflow an earlier run wrote before markers. */
  const PRE_MARKER_AWS_WORKFLOW =
    "# Generated by OpsCrew (feature 034): keyless GitHub Actions OIDC deploy to AWS (ec2-compose).\nname: old\n";

  /** Asserts the server files' one approval replaced the workflow, with no approval of its own. */
  function expectReplacedInSharedApproval(request: ReturnType<typeof vi.spyOn>, workflow: string) {
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("Write the server deploy files"),
        details: expect.stringContaining(`changed  ${workflow}`),
      }),
    );
    expect(request).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining(`Replace ${workflow}`) }),
    );
  }

  it("asks with typed path confirmation before replacing an unmarked pre-marker AWS deploy workflow (#87)", async () => {
    const { deps, plan, workflowFile } = await ec2ComposeWith(PRE_MARKER_AWS_WORKFLOW);
    const request = vi.spyOn(deps.approvals, "request");
    await provisionEc2(deps, plan);
    expect(deps.reporter.warn).toHaveBeenCalledWith(
      expect.stringContaining("OpsCrew asks before replacing it"),
    );
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `Replace ${plan.cicd.workflowPath} (unknown (no OpsCrew marker))`,
        confirmPhrase: plan.cicd.workflowPath,
      }),
    );
    // Without typing the path, the unmarked file (which may have been edited) stays untouched.
    await expect(readFile(workflowFile, "utf8")).resolves.toBe(PRE_MARKER_AWS_WORKFLOW);
  });

  /** An AWS deploy workflow as OpsCrew writes it since #166, with its marker on the first line. */
  const markedAwsWorkflow = (content: string) =>
    stampMarker(
      {
        path: ".github/workflows/opscrew-deploy.yml",
        content: `# Generated by OpsCrew (feature 034): keyless GitHub Actions OIDC deploy to AWS (ec2-compose).\n${content}`,
        template: { id: "aws-deploy", revision: 1 },
      },
      "0.2.14",
    ).content;

  it("replaces an untouched marked AWS deploy workflow for ec2-compose (#87)", async () => {
    const { deps, plan, workflowFile } = await ec2ComposeWith(markedAwsWorkflow("name: old\n"));
    const request = vi.spyOn(deps.approvals, "request");
    await provisionEc2(deps, plan);
    expectReplacedInSharedApproval(request, plan.cicd.workflowPath);
    expect(await readFile(workflowFile, "utf8")).toContain("template=gha-deploy@");
  });

  it("leaves an untouched AWS deploy workflow on disk when the server files are refused (#87)", async () => {
    const existing = markedAwsWorkflow("name: old\n");
    const { deps, plan, workflowFile } = await ec2ComposeWith(existing);
    vi.spyOn(deps.approvals, "request").mockImplementation(async (req) => ({
      id: "refused",
      kind: req.kind,
      title: req.title,
      approved: false,
      approver: "tester",
      decidedAt: "2026-12-05T12:00:00.000Z",
    }));
    await expect(provisionEc2(deps, plan)).rejects.toThrow("Nothing was written");
    await expect(readFile(workflowFile, "utf8")).resolves.toBe(existing);
  });

  it("asks before replacing a hand-edited marked AWS deploy workflow, and keeps it unless told (#87)", async () => {
    const edited = markedAwsWorkflow("name: old\n").replace("name: old", "name: mine");
    const { deps, plan, workflowFile } = await ec2ComposeWith(edited);
    const request = vi.spyOn(deps.approvals, "request");
    await provisionEc2(deps, plan);
    expect(deps.reporter.warn).toHaveBeenCalledWith(
      expect.stringContaining("OpsCrew asks before replacing it"),
    );
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `Replace ${plan.cicd.workflowPath} (edited by hand)`,
        confirmPhrase: plan.cicd.workflowPath,
      }),
    );
    // The test's approval types no path, so the user's copy stays.
    await expect(readFile(workflowFile, "utf8")).resolves.toBe(edited);
  });

  it("asks before replacing a workflow at the deploy path that OpsCrew's AWS renderer did not write", async () => {
    const { deps, plan, workflowFile } = await ec2ComposeWith("name: mine\n");
    const request = vi.spyOn(deps.approvals, "request");
    await provisionEc2(deps, plan);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `Replace ${plan.cicd.workflowPath} (unknown (no OpsCrew marker))`,
      }),
    );
    await expect(readFile(workflowFile, "utf8")).resolves.toBe("name: mine\n");
  });

  /** A fake engine whose plan also deletes `type.app`. */
  const engineDeleting = (type: string) => {
    const engine = fakeEngine({ deleteCount: 1 });
    const plan = engine.plan;
    engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      const summary = await plan(...args);
      return {
        ...summary,
        changes: [
          ...summary.changes,
          {
            address: `${type}.app`,
            type,
            name: "app",
            provider: "registry.opentofu.org/hashicorp/aws",
            action: "delete" as const,
          },
        ],
      };
    });
    return engine;
  };

  it("tells the user to empty the old ECR repository before an ec2-compose plan deletes it (#87)", async () => {
    const { deps } = await createTestDeps();
    const ec2 = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    await runAwsProvision(deps, {
      plan: ec2.plan,
      engine: engineDeleting("aws_ecr_repository"),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      planOnly: true,
    });
    expect(deps.reporter.warn).toHaveBeenCalledWith(
      expect.stringContaining("aws ecr batch-delete-image"),
    );
  });

  it("tells the user to replace an ec2-compose host created before the server deploy (#87)", async () => {
    const { deps } = await createTestDeps();
    const ec2 = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    const engine = engineDeleting("aws_iam_instance_profile");
    await runAwsProvision(deps, {
      plan: ec2.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      planOnly: true,
    });
    expect(deps.reporter.warn).toHaveBeenCalledWith(
      expect.stringContaining("-replace=aws_instance.app"),
    );
  });

  it("points an ec2-compose host's domain at its public DNS name (app_endpoint), with no missing-address warning", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    const publicDns = "ec2-3-120-0-10.eu-central-1.compute.amazonaws.com";
    const engine = fakeEngine({
      outputs: { app_endpoint: publicDns, instance_public_ip: "3.120.0.10" },
    });
    const cloudflare = fakeManagedZone();

    await runAwsProvision(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
    });

    expect(cloudflare.records()).toEqual([`CNAME shop.example.com ${publicDns}`]);
    expect(deps.reporter.warn).not.toHaveBeenCalledWith(expect.stringContaining("has no address"));
  });

  it("removes the ec2-compose first-boot file once the target moves to ECS, and keeps the user's own files", async () => {
    const { deps, root } = await createTestDeps();
    const ec2 = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    const infraDir = path.join(root, ec2.plan.infra.dir);
    const provision = (plan: typeof ec2.plan) =>
      runAwsProvision(deps, {
        plan,
        engine: fakeEngine(),
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      });
    await provision(ec2.plan);
    await expect(readFile(path.join(infraDir, "cloud-init.yaml"), "utf8")).resolves.toContain(
      "#cloud-config",
    );
    await writeFile(path.join(infraDir, "mine.tf"), "# mine\n", "utf8");

    const balanced = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    await provision(balanced.plan);
    const left = await readdir(infraDir);
    expect(left).not.toContain("cloud-init.yaml");
    expect(left).toContain("mine.tf");
    expect(left).toContain("compute.tf");
  });

  it("renders the plan's port and health route into the HCL and the workflow, and drift sees no change (#87)", async () => {
    for (const [optionId, setFlags] of [
      ["aws-balanced", []],
      ["aws-lean", ["compute.service=lightsail-containers"]],
    ] as const) {
      const { deps, root } = await createTestDeps();
      if (optionId === "aws-lean") await withoutServices(deps);
      const designed = await runAwsDesign(deps, {
        optionId,
        setFlags: [...setFlags],
        allowWorkspaceFallback: true,
      });
      const plan = {
        ...designed.plan,
        app: { ...designed.plan.app, port: 3000, healthPath: "/up" },
      };
      const result = await runAwsProvision(deps, {
        plan,
        engine: fakeEngine(),
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      });
      const compute = await readFile(path.join(root, plan.infra.dir, "compute.tf"), "utf8");
      const workflowPath = result.renderedFiles.find((f) => f.startsWith(".github/workflows/"));
      const workflow = await readFile(path.join(root, workflowPath ?? ""), "utf8");
      if (optionId === "aws-balanced") {
        expect(compute).toContain('path    = "/up"');
        expect(compute).toContain("container_port   = 3000");
        expect(workflow).toContain('"containerPort\\":3000');
      } else {
        expect(compute).toContain('resource "aws_lightsail_container_service" "app"');
        expect(workflow).toContain('APP_PORT: "3000"');
        expect(workflow).toContain('HEALTH_PATH: "/up"');
      }

      const drift = await runAwsDrift(deps, {
        plan,
        engine: fakeEngine(),
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
      });
      expect(driftedFiles(drift), optionId).toEqual([]);
    }
  });

  it("runs status, logs, verify, drift, snapshot list/take/drill, rotate, advise, and retarget", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const connector = fakeConnector();
    const engine = fakeEngine();

    const status = await runAwsStatus(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(status.status?.healthy).toBe(true);
    expect(status.lines.some((l) => l.includes("ecs-fargate"))).toBe(true);

    const logs = await runAwsLogs(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(logs.logGroup).toBe("/opscrew/shop-api/prod/app");
    expect(logs.lines[0]?.message).toBe("ready on 3000");

    const verify = await runAwsVerify(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(verify.ok).toBe(true);

    const drift = await runAwsDrift(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).length).toBeGreaterThan(0);

    const snaps = await runAwsSnapshotList(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(snaps).toHaveLength(1);
    expect(connector.listSnapshots).toHaveBeenCalledWith(
      expect.objectContaining({ identifierPrefix: "opscrew-shop-api-prod" }),
    );

    const taken = await runAwsSnapshotTake(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(taken.id).toContain("opscrew-shop-api-prod");

    const rotated = await runAwsRotateSecrets(deps, {
      plan: designed.plan,
      connector,
      allowWorkspaceFallback: true,
      secrets: [{ name: "APP_SECRET", value: "new-secret-123" }],
    });
    expect(rotated.written).toEqual(["/opscrew/shop-api/prod/APP_SECRET"]);

    const advice = await runAwsAdvise(deps, { plan: designed.plan, allowWorkspaceFallback: true });
    expect(advice.length).toBeGreaterThan(0);

    const retarget = await planAwsRetarget(deps, {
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
    expect(retarget.target.compute).toBe("ec2-compose");
    expect(retarget.steps.length).toBeGreaterThanOrEqual(4);
  });

  it("refuses AWS destroy without matching typed confirmation and succeeds when confirmed", async () => {
    const { deps: badDeps } = await createTestDeps({ approve: true, confirmText: "wrong-name" });
    const designed = await runAwsDesign(badDeps, {
      optionId: "aws-lean",
      allowWorkspaceFallback: true,
    });
    const engine1 = fakeEngine({ hasDestroy: true, deleteCount: 4 });

    await expect(
      runAwsDestroy(badDeps, {
        plan: designed.plan,
        engine: engine1,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(OpsCrewError);
    expect(engine1.applied).toBe(false);

    const { deps: goodDeps } = await createTestDeps({
      approve: true,
      confirmText: designed.plan.app.name,
    });
    const engine2 = fakeEngine({ hasDestroy: true, deleteCount: 4 });
    const destroyed = await runAwsDestroy(goodDeps, {
      plan: designed.plan,
      engine: engine2,
      allowWorkspaceFallback: true,
    });
    expect(destroyed.destroyed).toBe(true);
    expect(engine2.applied).toBe(true);
  });

  it("rejects malformed plugin missing required render/design hooks", async () => {
    const { deps } = await createTestDeps();
    const incompletePlugin: ManagedCloudProviderDefinition = {
      contractVersion: 1,
      id: "aws",
      displayName: "AWS",
      packageName: "@opscrew/provider-aws",
      credentials: { envVars: [], secretPatterns: [], consoleUrl: "", instructions: "" },
      regions: [],
      presets: ["lean"],
      createConnector: () => fakeConnector(),
    };
    await expect(runAwsDesign(deps, { plugin: incompletePlugin })).rejects.toThrow(
      /missing required design\/render hooks/,
    );
  });
});

describe("AWS apply result ok=false fails closed (issue #87)", () => {
  const FAILED_APPLY: IacApplyResult = { ok: false, outputs: {}, log: "synthetic apply failure" };
  const FAKE_SECRET_VALUE = "synthetic-fake-aws-secret";

  async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  it("rejects AWS provision after a failed hash-bound apply and writes no secrets or DNS records", async () => {
    const { deps, audit } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    // Design reports its own success; only the provision's reports count below.
    vi.mocked(deps.reporter.success).mockClear();
    const engine = fakeEngine({ applyResult: FAILED_APPLY });
    const connector = fakeConnector();
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");

    const error = await rejectionOf(
      runAwsProvision(deps, {
        plan: withSecrets(designed.plan, ["APP_SECRET"]),
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        secrets: [{ name: "APP_SECRET", value: FAKE_SECRET_VALUE }],
        cloudflare: cloudflare.managed,
      }),
    );

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("ENGINE_FAILED");
    expect((error as OpsCrewError).message).toMatch(/AWS/);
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
      expect.stringMatching(/Applied AWS plan/),
    );
    expect(audit.entries.some((e) => e.kind === "secret-set")).toBe(false);
    expect((error as OpsCrewError).message).toMatch(/failed part-way/);
    expect(
      audit.entries.some(
        (e) => e.kind === "iac" && e.target === PLAN_HASH && e.decision === "refused",
      ),
    ).toBe(true);
  });

  it("rejects AWS destroy after a failed typed-confirmed, hash-bound apply", async () => {
    const { deps, audit } = await createTestDeps({ approve: true, confirmText: "shop-api" });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      allowWorkspaceFallback: true,
    });
    // Design reports its own success; only the destroy's reports count below.
    vi.mocked(deps.reporter.success).mockClear();
    const engine = fakeEngine({ hasDestroy: true, deleteCount: 4, applyResult: FAILED_APPLY });
    const request = vi.spyOn(deps.approvals, "request");

    const error = await rejectionOf(
      runAwsDestroy(deps, { plan: designed.plan, engine, allowWorkspaceFallback: true }),
    );

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("ENGINE_FAILED");
    expect((error as OpsCrewError).message).toMatch(/AWS/);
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

describe("AWS destroy removes the domain's records (issue #86)", () => {
  const OUTPUTS = {
    acm_validation_records: [
      { name: "_abc.shop.example.com.", type: "CNAME", value: "_xyz.acm-validations.aws." },
    ],
    app_endpoint: "opscrew-shop-api-prod-123.eu-central-1.elb.amazonaws.com",
  };

  /** The zone with the records OpsCrew wrote for the app, and the user's own TXT at the domain. */
  async function setup(options: { approve?: boolean; applyResult?: IacApplyResult } = {}) {
    const cloudflare = fakeManagedZone();
    const { fake, zone } = cloudflare;
    for (const [type, name, content] of [
      ["CNAME", "_abc.shop.example.com", "_xyz.acm-validations.aws"],
      ["CNAME", "shop.example.com", OUTPUTS.app_endpoint],
    ] as const) {
      fake.addRecord(zone, { type, name, content, comment: OPSCREW_MANAGED_COMMENT });
    }
    fake.addRecord(zone, { type: "TXT", name: "shop.example.com", content: '"the user\'s own"' });
    const { deps } = await createTestDeps({
      approve: options.approve ?? true,
      confirmText: "shop-api",
      fetch: fake.fetch,
    });
    deps.env.CLOUDFLARE_API_TOKEN = cloudflare.token;
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine({
      hasDestroy: true,
      deleteCount: 4,
      outputs: OUTPUTS,
      ...(options.applyResult === undefined ? {} : { applyResult: options.applyResult }),
    });
    const request = vi.spyOn(deps.approvals, "request");
    const run = () =>
      runAwsDestroy(deps, { plan: designed.plan, engine, allowWorkspaceFallback: true });
    return { cloudflare, deps, engine, request, run };
  }

  it("deletes exactly OpsCrew's records after the destroy's apply, through their own approved plan", async () => {
    const { cloudflare, engine, request, run } = await setup();

    expect((await run()).destroyed).toBe(true);

    expect(engine.applied).toBe(true);
    expect(request.mock.calls.map(([r]) => r.kind)).toEqual(["iac-apply", "cloudflare-apply"]);
    expect(request.mock.calls[1]?.[0]).toMatchObject({
      allowDestroy: true,
      confirmPhrase: "shop-api",
    });
    expect(cloudflare.records()).toEqual(['TXT shop.example.com "the user\'s own"']);
  });

  it("opscrew destroy names the records left to delete by hand in what remains, when no token is set", async () => {
    const { deps, engine } = await setup();
    delete deps.env.CLOUDFLARE_API_TOKEN;
    // The state passphrase `opscrew provision` left on this computer.
    await ensureStatePassphrase(deps.paths);

    const result = await runDestroy(deps, { services: { engine: async () => engine } });

    expect(engine.applied).toBe(true);
    expect(result.remaining).toEqual([
      expect.stringContaining(
        `CNAME _abc.shop.example.com → _xyz.acm-validations.aws; CNAME shop.example.com → ${OUTPUTS.app_endpoint}`,
      ),
    ]);
    expect(result.remaining[0]).toContain("left dangling");
  });

  it("deletes no record when the destroy is refused", async () => {
    const { cloudflare, engine, run } = await setup({ approve: false });

    await expect(run()).rejects.toThrow(/not approved/);

    expect(engine.applied).toBe(false);
    expect(cloudflare.fake.calls).toEqual([]);
    expect(cloudflare.records()).toHaveLength(3);
  });

  it("deletes no record when the destroy's apply fails", async () => {
    const { cloudflare, run } = await setup({
      applyResult: { ok: false, outputs: {}, log: "synthetic apply failure" },
    });

    await expect(run()).rejects.toThrow(/failed part-way/);

    expect(cloudflare.writes()).toEqual([]);
    expect(cloudflare.records()).toHaveLength(3);
  });
});

// Last in the file: it registers the AWS plugin as bundled, as the CLI does, with a fake connector.
describe("opscrew provision on AWS passes the app's secret values from the environment (#87)", () => {
  it("writes each secret of app.env that has a value, and skips one without, as on Google Cloud", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    // No domain, so no Cloudflare zone is needed.
    const { domain: _domain, ...dns } = designed.plan.dns;
    await writeArtifact("plan", deps.paths.files.plan, {
      ...designed.plan,
      dns: { ...dns, provider: "none" },
    });
    const connector = fakeConnector();
    const plugin = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    registerBundledManagedProvider({ ...plugin, createConnector: () => connector });
    const value = fakeSecret("stripe-live-key", "APP_SECRET");
    const engine = fakeEngine();

    await runProvision(
      { ...deps, env: { APP_SECRET: value } },
      { services: { engine: async () => engine } },
    );

    // The fake apply gives no address, so nothing is written for the database, and it says so.
    expect(vi.mocked(connector.writeSecrets).mock.calls[0]?.[0].secrets).toEqual([
      { store: "ssm-parameter", name: "/opscrew/shop-api/prod/APP_SECRET", value },
    ]);
    expect(deps.reporter.warn).toHaveBeenCalledWith(
      expect.stringContaining("doesn't know the address for DATABASE_URL and REDIS_URL yet"),
    );
    // The value is hidden from anything OpsCrew prints.
    expect(deps.redactor.redact(`token ${value}`)).not.toContain(value);
    expect(engine.applyCalls).toBe(1);
  });
});

describe("AWS runs the app's workers on ECS (#87)", () => {
  /** The app's facts with a Procfile worker and a library one whose command nothing gives. */
  async function withWorkers(deps: PhaseDeps): Promise<void> {
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...sampleArchitecture(),
      facts: {
        ...sampleFacts(),
        workers: [
          {
            name: "worker",
            command: "node dist/worker.js",
            source: "procfile",
            single: false,
            evidence: ["Procfile"],
          },
          { name: "bullmq", source: "library", single: false, evidence: ["package.json"] },
        ],
      },
    });
  }

  it("design puts the workers in the plan and prices a task for each copy; provision renders a service each; drift sees no change", async () => {
    const { deps, root } = await createTestDeps();
    await withWorkers(deps);
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    // The library worker has no command: left out, and design says so.
    expect(designed.plan.processes.workers).toEqual([
      expect.objectContaining({ name: "worker", command: "node dist/worker.js", count: 1 }),
    ]);
    expect(designed.warnings.join("\n")).toMatch(/worker bullmq[\s\S]*no command that starts it/);
    expect(designed.target.components.compute?.config.workerTasks).toBe(1);

    const result = await runAwsProvision(deps, {
      plan: designed.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const compute = await readFile(path.join(root, designed.plan.infra.dir, "compute.tf"), "utf8");
    expect(compute).toContain('resource "aws_ecs_service" "worker"');
    // The plan's 256 MB on Fargate's smallest size (0.25 vCPU, 512 MiB) and its 30 s stop grace.
    expect(compute).toMatch(
      /workers = \{\n\s+worker = \{\n\s+count\s+= 1\n\s+single\s+= false\n\s+cpu\s+= "256"\n\s+memory\s+= "512"\n\s+stop_timeout = 30\n/,
    );
    const workflowPath = result.renderedFiles.find((f) => f.startsWith(".github/workflows/"));
    const workflow = await readFile(path.join(root, workflowPath ?? ""), "utf8");
    expect(workflow).toContain('\\"command\\":[\\"node\\",\\"dist/worker.js\\"]');
    expect(workflow).toContain('\\"stopTimeout\\":30');

    const drift = await runAwsDrift(deps, {
      plan: designed.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift)).toEqual([]);
  });

  it("a re-design keeps the user's copies and turned-off workers, and prices only what runs", async () => {
    const { deps, root } = await createTestDeps();
    await withWorkers(deps);
    const first = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    const [worker] = first.plan.processes.workers;
    if (worker === undefined) throw new Error("no worker designed");
    await writeArtifact("plan", deps.paths.files.plan, {
      ...first.plan,
      processes: {
        ...first.plan.processes,
        workers: [
          { ...worker, count: 3 },
          {
            ...worker,
            name: "mailer",
            command: "node dist/mail.js",
            source: "user",
            enabled: false,
          },
        ],
      },
      updatedAt: "2026-11-27T13:00:00.000Z",
    });

    const again = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(again.plan.processes.workers.map((w) => [w.name, w.count, w.enabled])).toEqual([
      ["worker", 3, true],
      ["mailer", 1, false],
    ]);
    expect(again.target.components.compute?.config.workerTasks).toBe(3);
    expect(again.target.components.compute?.monthlyCostUsd).toBeGreaterThan(
      first.target.components.compute?.monthlyCostUsd ?? Number.POSITIVE_INFINITY,
    );

    await runAwsProvision(deps, {
      plan: again.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const compute = await readFile(path.join(root, again.plan.infra.dir, "compute.tf"), "utf8");
    expect(compute).toMatch(/worker = \{\n\s+count\s+= 3/);
    expect(compute).not.toContain("mailer");
  });

  it("runs the workers of opscrew/declared.yaml like the ones it finds (#540)", async () => {
    const { deps, root } = await createTestDeps();
    await withWorkers(deps);
    const design = (workers: object[], ...setFlags: string[]) =>
      runAwsDesign(deps, {
        optionId: "aws-balanced",
        setFlags,
        declared: DeclaredAppSchema.parse({ schemaVersion: 1, processes: { workers } }),
        allowWorkspaceFallback: true,
      });
    const mailer = { name: "mailer", command: "node dist/mail.js", count: 2, memoryMb: 512 };
    const bullmq = { name: "bullmq", command: "node dist/queue.js" };
    const off = { name: "worker", command: "node dist/worker.js", enabled: false };
    const { plan, target, warnings, lines } = await design([mailer, bullmq, off]);
    const planned = plan.processes.workers.map((one) => [one.name, one.command, one.enabled]);
    expect(planned.sort()).toEqual([
      ["bullmq", "node dist/queue.js", true],
      ["mailer", "node dist/mail.js", true],
      ["worker", "node dist/worker.js", false],
    ]);
    // A task for each copy that runs, at its own size.
    expect(target.components.compute?.config).toMatchObject({ workerTasks: 3 });
    expect(String(target.components.compute?.config.workerMemoryMb).split(",").sort()).toEqual([
      "256",
      "512",
      "512",
    ]);
    // It has a command now.
    expect(warnings.join("\n")).not.toContain("bullmq");
    expect(lines.join("\n")).not.toMatch(/processes.* is not used/);

    await runAwsProvision(deps, {
      plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const compute = await readFile(path.join(root, plan.infra.dir, "compute.tf"), "utf8");
    expect(compute).toMatch(/mailer = \{\n\s+count\s+= 2/);
    expect(compute).not.toMatch(/\bworker = \{/);

    // One that leaves the declared file still runs, as on a server, and design names it.
    const keeps = /Kept from opscrew\/plan\.yaml.*the worker mailer\. To stop one, take it out of/;
    expect(lines.join("\n")).not.toContain("Kept from opscrew/plan.yaml");
    const later = await design([bullmq, off]);
    expect(later.plan.processes.workers.map(({ name }) => name)).toContain("mailer");
    expect(later.lines.join("\n")).toMatch(keeps);
    const workers = later.plan.processes.workers.filter(({ name }) => name !== "mailer");
    await writeArtifact("plan", deps.paths.files.plan, {
      ...later.plan,
      processes: { ...later.plan.processes, workers },
    });
    const stopped = await design([bullmq, off]);
    expect(stopped.plan.processes.workers.map(({ name }) => name)).not.toContain("mailer");
    expect(stopped.lines.join("\n")).not.toContain("Kept from opscrew/plan.yaml");
  });

  it("a declared worker steers lean away from Lambda and Lightsail (#540)", async () => {
    const { deps } = await createTestDeps();
    await withoutServices(deps);
    const declared = DeclaredAppSchema.parse({
      schemaVersion: 1,
      processes: { workers: [{ name: "mailer", command: "node dist/mail.js" }] },
    });
    const options = { optionId: "aws-lean", allowWorkspaceFallback: true };
    const { target, plan } = await runAwsDesign(deps, { ...options, declared });
    expect(target.compute).toBe("ec2-compose");
    expect(plan.processes.workers.map((one) => one.name)).toEqual(["mailer"]);
    // Named, as the ones it finds are, where nothing would run it.
    const setFlags = ["compute.service=lightsail-containers"];
    await expect(runAwsDesign(deps, { ...options, declared, setFlags })).rejects.toMatchObject({
      message: expect.stringMatching(/workers \(mailer\) would never run/),
      hint: expect.stringContaining("opscrew/declared.yaml"),
    });
  });

  it("an app without workers keeps its compute exactly as before", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(designed.plan.processes.workers).toEqual([]);
    expect(designed.target.components.compute?.config).not.toHaveProperty("workerTasks");
  });

  it("on ECS on EC2, design checks the instances hold the workers at their own memory", async () => {
    const { deps } = await createTestDeps();
    await withWorkers(deps);
    const ec2 = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      setFlags: ["compute.service=ecs-ec2", "compute.desiredCount=2"],
      allowWorkspaceFallback: true,
    });
    expect(ec2.target.components.compute?.config).toMatchObject({
      workerTasks: 1,
      workerMemoryMb: 256,
    });
    // Many small workers fit where the web task's size wouldn't: 1 web (512) + 3 × 256 per
    // instance, twice over, is 2560 MB of a t4g.medium's about 3686; at 512 each, 4096.
    const facts = sampleFacts();
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...sampleArchitecture(),
      facts: {
        ...facts,
        workers: [
          {
            name: "worker",
            command: "node dist/worker.js",
            source: "procfile",
            single: false,
            evidence: ["Procfile"],
          },
        ],
      },
    });
    const [worker] = ec2.plan.processes.workers;
    if (worker === undefined) throw new Error("no worker designed");
    await writeArtifact("plan", deps.paths.files.plan, {
      ...ec2.plan,
      processes: { ...ec2.plan.processes, workers: [{ ...worker, count: 6 }] },
      updatedAt: "2026-11-27T13:00:00.000Z",
    });
    const many = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      setFlags: ["compute.service=ecs-ec2", "compute.desiredCount=2"],
      allowWorkspaceFallback: true,
    });
    expect(many.target.components.compute?.config).toMatchObject({
      workerTasks: 6,
      workerMemoryMb: 256,
    });
  });

  it("prices each worker at its own size: Horizon's 768 MB on balanced is a 1 GB Fargate task", async () => {
    const { deps } = await createTestDeps();
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...sampleArchitecture(),
      facts: {
        ...sampleFacts(),
        workers: [
          {
            name: "horizon",
            command: "php artisan horizon",
            source: "procfile",
            single: false,
            evidence: ["Procfile"],
          },
          {
            name: "worker",
            command: "node dist/worker.js",
            source: "procfile",
            single: false,
            evidence: ["Procfile"],
          },
        ],
      },
    });
    const horizon = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(horizon.plan.processes.workers.map((w) => [w.name, w.memoryMb])).toEqual([
      ["horizon", 768],
      ["worker", 256],
    ]);
    expect(horizon.target.components.compute?.config).toMatchObject({
      workerTasks: 2,
      workerMemoryMb: "768,256",
    });

    // The same app with Horizon at 256 MB (a 512 MiB task): Horizon's 1 GB costs half a GB more.
    await writeArtifact("plan", deps.paths.files.plan, {
      ...horizon.plan,
      processes: {
        ...horizon.plan.processes,
        workers: horizon.plan.processes.workers.map((w) => ({ ...w, memoryMb: 256 })),
      },
      updatedAt: "2026-11-27T13:00:00.000Z",
    });
    const small = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(small.target.components.compute?.config.workerMemoryMb).toBe(256);
    const halfGbMonth = 0.5 * 0.0000009889 * 730 * 3600;
    expect(
      (horizon.target.components.compute?.monthlyCostUsd ?? 0) -
        (small.target.components.compute?.monthlyCostUsd ?? 0),
    ).toBeCloseTo(halfGbMonth, 1);
  });

  it("a worker the user added steers lean away from Lambda and Lightsail, and adds no cache", async () => {
    const { deps } = await createTestDeps();
    // Only a job library the analysis finds may add a queue cache.
    const facts = sampleFacts();
    await withoutServices(deps);
    const first = await runAwsDesign(deps, { optionId: "aws-lean", allowWorkspaceFallback: true });
    expect(first.target.components.cache).toBeUndefined();
    expect(["lambda-web", "lightsail-containers"]).toContain(first.target.compute);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...first.plan,
      processes: {
        ...first.plan.processes,
        workers: [
          {
            name: "mailer",
            command: "node dist/mail.js",
            source: "user",
            count: 1,
            single: false,
            stopGraceSeconds: 30,
            memoryMb: 256,
            enabled: true,
          },
        ],
      },
      updatedAt: "2026-11-27T13:00:00.000Z",
    });
    const again = await runAwsDesign(deps, { optionId: "aws-lean", allowWorkspaceFallback: true });
    expect(again.target.compute).toBe("ec2-compose");
    expect(again.plan.processes.workers.map((w) => w.name)).toEqual(["mailer"]);
    expect(again.target.components.cache).toBeUndefined();

    // A job library on Redis that the analysis finds still gets Valkey with noeviction, so no job is dropped.
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...sampleArchitecture(),
      facts: {
        ...facts,
        services: [
          ...facts.services.filter((s) => s.kind !== "redis"),
          { kind: "queue" as const, evidence: ["dependency:bullmq"] },
        ].sort((a, b) => a.kind.localeCompare(b.kind)),
        workers: [{ name: "bullmq", source: "library", single: false, evidence: ["package.json"] }],
      },
    });
    const bullmq = await runAwsDesign(deps, { optionId: "aws-lean", allowWorkspaceFallback: true });
    expect(bullmq.target.components.cache?.service).toBe("elasticache-valkey-node");
    expect(bullmq.target.components.cache?.config.maxmemoryPolicy).toBe("noeviction");
  });

  it("steers an app with workers away from Lambda, and refuses a compute that runs only the web process", async () => {
    const { deps } = await createTestDeps();
    await withWorkers(deps);
    const lean = await runAwsDesign(deps, { optionId: "aws-lean", allowWorkspaceFallback: true });
    expect(lean.target.compute).toBe("ec2-compose");
    const analyzed = await readArtifact("architecture", deps.paths.files.architecture);
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...analyzed,
      facts: { ...analyzed.facts, services: [] },
    });

    for (const service of ["lambda-web", "lightsail-containers"]) {
      await expect(
        runAwsDesign(deps, {
          optionId: "aws-lean",
          setFlags: [`compute.service=${service}`],
          allowWorkspaceFallback: true,
        }),
      ).rejects.toThrow(
        new RegExp(
          // Or, for a worker whose jobs need a queue, that it can't reach the cache.
          `workers \\(worker\\) would never run[\\s\\S]*only the web process on ${service}|An app on ${service} can't reach`,
        ),
      );
    }
  });

  it("drift names a changed setting of ECS autoscaling and of the load balancer (100)", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      setFlags: [
        "compute.minCopies=1",
        "compute.maxCopies=4",
        "compute.cpuTargetPercent=70",
        "pins.budgetCapUsd=200",
      ],
      allowWorkspaceFallback: true,
    });
    const changed = (type: string, name: string, attributes: string[]) => ({
      address: `${type}.${name}`,
      type,
      name,
      provider: "registry.opentofu.org/hashicorp/aws",
      action: "update" as const,
      attributes,
    });
    const found = [
      changed("aws_appautoscaling_target", "app", ["max_capacity"]),
      changed("aws_appautoscaling_policy", "app_cpu", [
        "target_tracking_scaling_policy_configuration",
      ]),
      changed("aws_lb_target_group", "app", ["health_check"]),
    ];
    const engine = fakeEngine();
    const planned = engine.plan;
    engine.plan = async (dir, planFile, options) => ({
      ...(await planned(dir, planFile, options)),
      changes: [],
      drift: found,
    });
    const drift = await runAwsDrift(deps, {
      plan: designed.plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
    });
    expect(drift.drift.map((item) => `${item.address}: ${item.attributes.join(", ")}`)).toEqual([
      "aws_appautoscaling_policy.app_cpu: target_tracking_scaling_policy_configuration",
      "aws_appautoscaling_target.app: max_capacity",
      "aws_lb_target_group.app: health_check",
    ]);
  });

  it("058 ECS autoscaling: refuses over-cap designs, records bounds & who-can-exceed in design/approval, and requires allowDestroy + typed phrase when scale-in is enabled (ADR 0042 D11)", async () => {
    const { deps } = await createTestDeps();
    await expect(
      runAwsDesign(deps, {
        optionId: "aws-balanced",
        setFlags: [
          "compute.minCopies=1",
          "compute.maxCopies=10",
          "compute.cpuTargetPercent=70",
          "pins.budgetCapUsd=60",
        ],
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/exceeds the monthly budget cap of \$60\.00\/mo/);

    // Scale-in disabled (default): approval names bounds + who can exceed, without allowDestroy.
    const noScaleIn = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      setFlags: [
        "compute.minCopies=1",
        "compute.maxCopies=4",
        "compute.cpuTargetPercent=70",
        "compute.requestsPerTarget=500",
        "pins.budgetCapUsd=200",
      ],
      allowWorkspaceFallback: true,
    });
    const autoscaleLines = noScaleIn.lines.filter((l) =>
      l.includes("ECS Application Auto Scaling"),
    );
    expect(autoscaleLines).toHaveLength(1);
    expect(noScaleIn.warnings.some((w) => w.includes("ECS Application Auto Scaling"))).toBe(false);
    expect(autoscaleLines[0]).toContain("opscrew-shop-api-prod");
    expect(autoscaleLines[0]).toContain("Who can exceed these bounds");
    expect(autoscaleLines[0]).toContain("deploy branch");
    expect(autoscaleLines[0]).toContain("fixed prices only");

    const requestNoScaleIn = vi.spyOn(deps.approvals, "request");
    await runAwsProvision(deps, {
      plan: noScaleIn.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const iacReqNoScaleIn = requestNoScaleIn.mock.calls.find(([r]) => r.kind === "iac-apply")?.[0];
    expect(iacReqNoScaleIn?.details).toContain("opscrew-shop-api-prod");
    expect(iacReqNoScaleIn?.details).toContain("1-4 tasks");
    expect(iacReqNoScaleIn?.details).toContain("CPU target 70%");
    expect(iacReqNoScaleIn?.details).toContain("ALB 500 requests/target");
    expect(iacReqNoScaleIn?.details).toContain("fixed prices only");
    expect(iacReqNoScaleIn?.details).toContain("Who can exceed these bounds");
    expect(iacReqNoScaleIn?.details).toContain(
      "anyone who can push to the deploy branch, edit the deploy workflow, or use its GitHub environment",
    );
    expect(iacReqNoScaleIn?.details).toContain(
      "only pulls an elevated count back on a scale-in alarm",
    );
    expect(iacReqNoScaleIn?.details).not.toMatch(/reconcil/i);
    expect(iacReqNoScaleIn?.allowDestroy).toBeUndefined();
    expect(iacReqNoScaleIn?.confirmPhrase).toBeUndefined();

    // Scale-in enabled: requires allowDestroy + typed phrase "<app>-<env>".
    const wrongPhrase = await createTestDeps({ confirmText: "shop-api" });
    const withScaleIn = await runAwsDesign(wrongPhrase.deps, {
      optionId: "aws-balanced",
      setFlags: [
        "compute.minCopies=1",
        "compute.maxCopies=4",
        "compute.cpuTargetPercent=70",
        "compute.allowScaleInRemoval=true",
        "pins.budgetCapUsd=200",
      ],
      allowWorkspaceFallback: true,
    });
    await expect(
      runAwsProvision(wrongPhrase.deps, {
        plan: withScaleIn.plan,
        engine: fakeEngine(),
        githubRepo: "acme/shop",
        connector: fakeConnector(),
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
      }),
    ).rejects.toThrow(/was not approved/);

    const rightPhrase = await createTestDeps({ confirmText: "shop-api-prod" });
    const requestWithScaleIn = vi.spyOn(rightPhrase.deps.approvals, "request");
    const provisioned = await runAwsProvision(rightPhrase.deps, {
      plan: withScaleIn.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    expect(provisioned.applied).toBe(true);
    const iacReqScaleIn = requestWithScaleIn.mock.calls.find(([r]) => r.kind === "iac-apply")?.[0];
    expect(iacReqScaleIn?.allowDestroy).toBe(true);
    expect(iacReqScaleIn?.confirmPhrase).toBe("shop-api-prod");
    expect(iacReqScaleIn?.details).toContain("scale-in enabled");
  });
});

describe("a script approves an AWS plan by the hash --plan-only printed (#86)", () => {
  /** The fake engine, its plans written as real files whose SHA-256 is the plan's hash. */
  function filedEngine() {
    const engine = fakeEngine({ outputs: { app_endpoint: "lb-1.eu-central-1.elb.amazonaws.com" } });
    const plan = engine.plan.bind(engine);
    let count = 0;
    engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      count += 1;
      const bytes = `aws plan ${count}`;
      await mkdir(path.dirname(args[1]), { recursive: true });
      await writeFile(args[1], bytes);
      const planHash = createHash("sha256").update(bytes).digest("hex");
      return { ...(await plan(...args)), planHash };
    });
    return engine;
  }

  async function designed() {
    const { deps } = await createTestDeps();
    const { plan } = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    return { deps, plan };
  }

  const run = (
    deps: PhaseDeps,
    plan: DeployPlan,
    engine: IacEngine,
    extra: { planOnly?: true; approveHashes?: readonly string[] } = {},
  ) =>
    runAwsProvision(deps, {
      plan,
      engine,
      githubRepo: "acme/shop",
      connector: fakeConnector(),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      ...extra,
    });

  it("--plan-only saves the plan under .opscrew/plans, so its hash names it", async () => {
    const { deps, plan } = await designed();
    const engine = filedEngine();
    const result = await run(deps, plan, engine, { planOnly: true });

    const saved = await findSavedPlan(deps.paths.files.plansDir, result.planSummary.planHash);
    expect(saved?.planFile.startsWith(deps.paths.files.plansDir)).toBe(true);
    expect(saved?.planFile.endsWith(".aws.tfplan")).toBe(true);
    expect(saved?.counts.create).toBe(1);
    expect(engine.applyCalls).toBe(0);
  });

  it("--approve with that hash applies the saved plan, without planning again", async () => {
    const { deps, plan } = await designed();
    const engine = filedEngine();
    const first = await run(deps, plan, engine, { planOnly: true });
    const hash = first.planSummary.planHash;
    const request = vi.spyOn(deps.approvals, "request");

    const second = await run(deps, plan, engine, { approveHashes: [hash] });

    expect(engine.plan).toHaveBeenCalledTimes(1);
    expect(second.applied).toBe(true);
    expect(second.planSummary.planHash).toBe(hash);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ planHash: hash }));
    const [, planFile, applyOptions] = vi.mocked(engine.apply).mock.calls[0] ?? [];
    expect(planFile).toBe(first.planSummary.planFile);
    expect(applyOptions).toMatchObject({ approvedPlanHash: hash });
    expect((await findSavedPlan(deps.paths.files.plansDir, hash))?.appliedAt).toBeDefined();
  });

  it("plans again when the hash names a plan already applied, or none at all", async () => {
    const { deps, plan } = await designed();
    const engine = filedEngine();
    const first = await run(deps, plan, engine, { planOnly: true });
    await run(deps, plan, engine, { approveHashes: [first.planSummary.planHash] });

    const again = await run(deps, plan, engine, { approveHashes: [first.planSummary.planHash] });
    expect(engine.plan).toHaveBeenCalledTimes(2);
    expect(again.planSummary.planHash).not.toBe(first.planSummary.planHash);

    await run(deps, plan, engine, { approveHashes: ["b".repeat(64)] });
    expect(engine.plan).toHaveBeenCalledTimes(3);
  });

  it("refuses a saved plan whose file changed after it was reviewed", async () => {
    const { deps, plan } = await designed();
    const engine = filedEngine();
    const first = await run(deps, plan, engine, { planOnly: true });
    await writeFile(first.planSummary.planFile, "tampered");

    await expect(
      run(deps, plan, engine, { approveHashes: [first.planSummary.planHash] }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(engine.applyCalls).toBe(0);
  });

  it("refuses a saved plan made by the other engine", async () => {
    const { deps, plan } = await designed();
    const first = await run(deps, plan, filedEngine(), { planOnly: true });
    const terraform = filedEngine();
    Object.assign(terraform, {
      info: { name: "terraform", version: "1.14.0", binary: "/usr/bin/terraform" },
    });

    await expect(
      run(deps, plan, terraform, { approveHashes: [first.planSummary.planHash] }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(terraform.applyCalls).toBe(0);
  });

  it("plans afresh when the hash names another cloud's saved plan", async () => {
    const { deps, plan } = await designed();
    const engine = filedEngine();
    const first = await run(deps, plan, engine, { planOnly: true });
    // That plan, kept as a Google Cloud run keeps its own.
    const gcp = first.planSummary.planFile.replace(/\.aws\.tfplan$/, ".gcp.tfplan");
    await writeFile(gcp, await readFile(first.planSummary.planFile));
    await writeFile(`${gcp}.json`, await readFile(`${first.planSummary.planFile}.json`));
    await rm(first.planSummary.planFile);
    await rm(`${first.planSummary.planFile}.json`);

    const again = await run(deps, plan, engine, {
      planOnly: true,
      approveHashes: [first.planSummary.planHash],
    });
    expect(engine.plan).toHaveBeenCalledTimes(2);
    expect(again.planSummary.planFile.endsWith(".aws.tfplan")).toBe(true);
    expect(again.planSummary.planHash).not.toBe(first.planSummary.planHash);
  });

  it("says a stale saved plan changed nothing, instead of a failure part-way", async () => {
    const { deps, plan } = await designed();
    const engine = filedEngine();
    const first = await run(deps, plan, engine, { planOnly: true });
    engine.apply = vi.fn(async () => ({
      ok: false,
      outputs: {},
      log: "╷\n│ Error: Saved plan is stale\n│\n│ The given plan file can no longer be applied because the state was changed by another operation after the plan was created.\n╵",
    }));

    const error = await run(deps, plan, engine, {
      approveHashes: [first.planSummary.planHash],
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PLAN_HASH_MISMATCH",
      message:
        "The saved plan is out of date: the infrastructure changed after it was made. Nothing was changed.",
      hint: "Run `opscrew provision --plan-only` again and approve the new hash.",
    });
  });
});

describe("AWS lambda-web plans its function once the app's first image exists (#87)", () => {
  const IMAGE = `123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-api-prod@sha256:${"a".repeat(64)}`;

  async function lambda() {
    const { deps, root } = await createTestDeps();
    await withoutServices(deps);
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=lambda-web"],
      allowWorkspaceFallback: true,
    });
    const region = (designed.plan.target as { region: string }).region;
    return { deps, root, plan: designed.plan, region };
  }

  const provision = (
    deps: PhaseDeps,
    plan: DeployPlan,
    connector: ManagedCloudConnector,
    planOnly = false,
  ) =>
    runAwsProvision(deps, {
      plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
      planOnly,
    });

  it("leaves the function out while the repository has no image, and says what to do next", async () => {
    const { deps, root, plan, region } = await lambda();
    const connector = fakeConnector({ latestImage: vi.fn(async () => undefined) });
    const planned = await provision(deps, plan, connector, true);
    expect(followingPlans(planned)).toContainEqual({
      plan: "the infrastructure plan for the Lambda function",
      certain: true,
    });

    await provision(deps, plan, connector);

    expect(connector.latestImage).toHaveBeenCalledWith({
      region,
      repository: "opscrew-shop-api-prod",
    });
    const compute = await readFile(path.join(root, plan.infra.dir, "compute.tf"), "utf8");
    expect(compute).not.toContain('resource "aws_lambda_function" "app"');
    expect(vi.mocked(deps.reporter.info).mock.calls.flat().join("\n")).toContain(
      "The Lambda function isn't planned yet: Lambda takes an image only from the app's own ECR repository, which is still empty. Push the first deploy's image (merge the deploy setup pull request, or run its workflow), then run `npx opscrew provision` again.",
    );
  });

  it("plans the function once the repository holds the app's image", async () => {
    const { deps, root, plan } = await lambda();
    const connector = fakeConnector({ latestImage: vi.fn(async () => IMAGE) });

    await provision(deps, plan, connector);

    const compute = await readFile(path.join(root, plan.infra.dir, "compute.tf"), "utf8");
    expect(compute).toContain('resource "aws_lambda_function" "app"');
    expect(compute).toContain("image_uri     = data.aws_ecr_image.app.image_uri");
    expect(vi.mocked(deps.reporter.info).mock.calls.flat().join("\n")).not.toContain(
      "isn't planned yet",
    );
  });

  it("drift renders the function as provision did, so it reports no changed file", async () => {
    const { deps, plan } = await lambda();
    const connector = fakeConnector({ latestImage: vi.fn(async () => IMAGE) });
    await provision(deps, plan, connector);

    const drift = await runAwsDrift(deps, {
      plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).filter((f) => f.endsWith(".tf"))).toEqual([]);
  });
});

describe("opscrew provision readies an ec2-compose host for its deploy (#87)", () => {
  it("pins the host's SSH key after the apply, and says plainly when the deploy secrets can't be stored", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    const { domain: _domain, ...dns } = designed.plan.dns;
    await writeArtifact("plan", deps.paths.files.plan, {
      ...designed.plan,
      dns: { ...dns, provider: "none" },
    });
    const plugin = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    registerBundledManagedProvider({ ...plugin, createConnector: () => fakeConnector() });
    const host = new FakeFirstBoot({ setup: "ready" });
    const engine = fakeEngine({
      outputs: {
        app_endpoint: "ec2-3-120-0-10.compute.amazonaws.com",
        instance_public_ip: HOST_IP,
      },
    });
    let clock = 0;

    await runProvision(
      { ...deps, runner: host.runner(), env: { ...deps.env, APP_SECRET: "synthetic" } },
      {
        services: {
          engine: async () => engine,
          tcpConnect: host.tcpConnect,
          remote: host.remote,
          github: null,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
      },
    );

    expect(await readFile(deps.paths.files.knownHosts, "utf8")).toContain(`${HOST_IP} ${HOST_KEY}`);
    expect(deps.reporter.warn).toHaveBeenCalledWith(
      expect.stringContaining("The deploy secrets were not stored in GitHub either"),
    );
  });

  /**
   * A git project with an ec2-compose plan (no domain) and GitHub, provisioned to the end: `answer`
   * decides each approval, `staging` adds a second environment.
   */
  async function provisionWithGitHub(
    options: {
      answer?: (request: ApprovalRequest) => boolean;
      staging?: boolean;
      secrets?: false;
      /**
       * CloudFront in front of the host and the apply's KeyValueStore output, with Route 53 DNS-01
       * unless `keepCloudflareDns`.
       */
      cloudFront?: { kvsArn: string; connector: ManagedCloudConnector; keepCloudflareDns?: true };
    } = {},
  ) {
    const { root } = await createProject();
    tempDirs.push(root);
    await writeFile(
      path.join(root, "production.env"),
      `APP_SECRET=${fakeSecret("generic-password", "ec2 app")}\nDATABASE_URL=postgres://app@db.internal:5432/app\n`,
    );
    const handler = new ScriptedApprovalHandler(options.answer ?? (() => true));
    const deps = await createTestPhaseDeps({
      root,
      env: {
        ...process.env,
        OPSCREW_HOME: path.join(root, ".home-opscrew"),
        OPSCREW_APP_ENV_FILE: "production.env",
      },
      runner: projectRunner(),
      approvalHandler: handler,
    });
    await writeArtifact("architecture", deps.paths.files.architecture, sampleArchitecture());
    await writeArtifact("requirements", deps.paths.files.requirements, sampleRequirements());
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: [
        "compute.service=ec2-compose",
        ...(options.cloudFront === undefined
          ? []
          : [
              "pins.cloudFront=true",
              "edge.httpsListener=true",
              `pins.keepCloudflareDns=${options.cloudFront.keepCloudflareDns === true}`,
            ]),
      ],
      allowWorkspaceFallback: true,
    });
    const { domain: _domain, ...dns } = designed.plan.dns;
    const plan: DeployPlan =
      options.cloudFront === undefined
        ? { ...designed.plan, dns: { ...dns, provider: "none" } }
        : { ...designed.plan, dns: { ...designed.plan.dns, provider: "none" } };
    await writeArtifact("plan", deps.paths.files.plan, plan);
    if (options.staging === true) {
      await writeArtifact("plan", environmentPaths(deps.paths, "staging").files.plan, {
        ...plan,
        environment: EnvironmentSchema.parse({ name: "staging" }),
        app: { ...plan.app, name: `${plan.app.name}-staging` },
        infra: { ...plan.infra, dir: "opscrew/infra/staging" },
        cicd: { ...plan.cicd, workflowPath: ".github/workflows/opscrew-deploy-staging.yml" },
      });
    }
    const plugin = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    const connector = options.cloudFront?.connector ?? fakeConnector();
    registerBundledManagedProvider({ ...plugin, createConnector: () => connector });
    const engine = fakeEngine({
      outputs: {
        app_endpoint: "ec2-3-120-0-10.compute.amazonaws.com",
        instance_public_ip: HOST_IP,
        ...(options.cloudFront === undefined
          ? {}
          : { cloudfront_origin_kvs_arn: options.cloudFront.kvsArn }),
      },
    });
    const github = new FakeGitHub();
    const run = runProvision(deps, {
      ...(options.secrets === false ? { secrets: false } : {}),
      services: {
        engine: async () => engine,
        github,
        tcpConnect: async () => true,
        remote: readyRemote,
        sleep: async () => undefined,
      },
    });
    return { deps, engine, github, handler, run };
  }

  /** A deploy secret's value as stored in GitHub, in the repository or one of its environments. */
  const storedSecretValue = (github: FakeGitHub, name: string) =>
    github.secrets.get(name) ??
    [...github.environments.values()].map((secrets) => secrets.get(name)).find(Boolean);

  /** Every deploy secret stored in GitHub, in the repository and in its environments. */
  const storedSecrets = (github: FakeGitHub) => [
    ...github.secrets.keys(),
    ...[...github.environments.values()].flatMap((secrets) => [...secrets.keys()]),
  ];

  it.skipIf(!findExecutable("git"))(
    "creates the GitHub environment before storing the deploy secrets there, and records the host's address",
    async () => {
      const { deps, github, run } = await provisionWithGitHub({ staging: true });
      await run;

      // Several environments: the secrets live in prod's GitHub environment, created first.
      expect(github.environmentPuts.length).toBeGreaterThan(0);
      const environment = github.environments.get(github.environmentPuts[0]?.name ?? "");
      expect(environment?.get(DEPLOY_SECRETS.host)).toBe(HOST_IP);
      expect(github.secrets.has(DEPLOY_SECRETS.host)).toBe(false);
      expect((await readArtifact("plan", deps.paths.files.plan)).environment?.secrets).toBe(
        "environment",
      );
      // status, logs and verify reach the host at the address provision recorded.
      expect((await readServerAddresses(deps.paths)).deployment?.ipv4).toBe(HOST_IP);
    },
  );

  it.skipIf(!findExecutable("git"))(
    "passes the apply's CloudFront KeyValueStore to the deploy secrets, which seed its origin token",
    async () => {
      const kvsArn = "arn:aws:cloudfront::123456789012:key-value-store/origin-verify-id";
      const getCloudFrontKvsKey = vi.fn(async () => undefined);
      const putCloudFrontKvsKey = vi.fn(async () => ({ etag: "etag-2" }));
      const connector = Object.assign(fakeConnector(), {
        getCloudFrontKvsKey,
        putCloudFrontKvsKey,
      });
      const { github, run } = await provisionWithGitHub({ cloudFront: { kvsArn, connector } });
      await run;

      expect(getCloudFrontKvsKey).toHaveBeenCalledWith({ kvsArn, key: "origin_verify" });
      const token = storedSecretValue(github, DEPLOY_SECRETS.edgeOriginToken);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(putCloudFrontKvsKey).toHaveBeenCalledWith(
        expect.objectContaining({ kvsArn, key: "origin_verify", value: token }),
      );
    },
  );

  it.skipIf(!findExecutable("git"))(
    "refuses before the apply when Caddy's Cloudflare DNS-01 has no zone-scoped token",
    async () => {
      const { engine, run } = await provisionWithGitHub({
        cloudFront: {
          kvsArn: "arn:aws:cloudfront::123456789012:key-value-store/origin-verify-id",
          connector: fakeConnector(),
          keepCloudflareDns: true,
        },
      });
      await expect(run).rejects.toMatchObject({
        code: "CREDENTIALS_MISSING",
        message: expect.stringContaining("OPSCREW_CLOUDFLARE_DNS_TOKEN is required"),
      });
      expect(engine.applyCalls).toBe(0);
    },
  );

  it.skipIf(!findExecutable("git"))(
    "stores no deploy secrets with --no-secrets, and the pull request says they still need storing",
    async () => {
      const { deps, github, handler, run } = await provisionWithGitHub({ secrets: false });
      await run;

      expect(storedSecrets(github)).toEqual([]);
      expect(handler.requests.map((r) => r.kind)).not.toContain("github-secrets");
      expect(deps.reporter.text()).toContain(
        "The deploy secrets are not stored in GitHub Actions for this server yet",
      );
      expect(github.pulls[0]?.body).toContain(
        "OpsCrew has no record of storing the deploy secrets in GitHub Actions",
      );
    },
  );

  it.skipIf(!findExecutable("git"))(
    "stops when the deploy secrets are refused, before any pull request",
    async () => {
      const { github, run } = await provisionWithGitHub({
        answer: (request) => request.kind !== "github-secrets",
      });
      await expect(run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });

      expect(storedSecrets(github)).toEqual([]);
      expect(github.pulls).toEqual([]);
    },
  );
});

const HOST_IP = "3.120.0.10";

describe("a new AWS account without GitHub's OIDC provider (#87)", () => {
  /** A Fargate design, and the provision of it with `connector`. */
  async function fargate() {
    const { deps, root } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ecs-fargate"],
      allowWorkspaceFallback: true,
    });
    await writeArtifact("plan", deps.paths.files.plan, designed.plan);
    const oidcFile = path.join(root, designed.plan.infra.dir, "iam-oidc.tf");
    const provision = (
      connector: ManagedCloudConnector,
      plan: DeployPlan = designed.plan,
      extra: { planOnly?: true; engine?: IacEngine } = {},
    ) =>
      runAwsProvision(deps, {
        plan,
        engine: extra.engine ?? fakeEngine(),
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
        cloudflare: fakeManagedZone().managed,
        ...(extra.planOnly === true ? { planOnly: true } : {}),
      });
    return { deps, plan: designed.plan, oidcFile, provision };
  }

  const recorded = async (deps: PhaseDeps) => {
    const target = (await readArtifact("plan", deps.paths.files.plan)).target;
    return target.provider === "aws" ? target.createOidcProvider : undefined;
  };

  it("creates it with the app, and records that only once the apply succeeded", async () => {
    const { deps, oidcFile, provision } = await fargate();
    const connector = fakeConnector({ githubOidcProviderExists: vi.fn(async () => false) });

    await provision(connector, undefined, { planOnly: true });
    expect(await readFile(oidcFile, "utf8")).toContain(
      'resource "aws_iam_openid_connect_provider" "github"',
    );
    expect(deps.reporter.info).toHaveBeenCalledWith(
      expect.stringContaining("has no GitHub OIDC identity provider yet"),
    );
    // A plan-only run changes nothing in the plan.
    expect(await recorded(deps)).toBeUndefined();

    await provision(connector);
    expect(await recorded(deps)).toBe(true);
  });

  it("uses the account's own provider when it has one, and records nothing", async () => {
    const { deps, oidcFile, provision } = await fargate();
    await provision(fakeConnector({ githubOidcProviderExists: vi.fn(async () => true) }));
    const hcl = await readFile(oidcFile, "utf8");
    expect(hcl).toContain('data "aws_iam_openid_connect_provider" "github"');
    expect(hcl).not.toContain('resource "aws_iam_openid_connect_provider"');
    expect(await recorded(deps)).toBeUndefined();
  });

  it("keeps creating it once recorded, without asking AWS again", async () => {
    const { plan, oidcFile, provision } = await fargate();
    const exists = vi.fn(async () => true);
    const target = plan.target.provider === "aws" ? plan.target : undefined;
    await provision(fakeConnector({ githubOidcProviderExists: exists }), {
      ...plan,
      target: { ...(target as NonNullable<typeof target>), createOidcProvider: true },
    });
    expect(exists).not.toHaveBeenCalled();
    expect(await readFile(oidcFile, "utf8")).toContain(
      'resource "aws_iam_openid_connect_provider" "github"',
    );
  });

  it("stops before anything is planned when AWS refuses the read", async () => {
    const { provision } = await fargate();
    const engine = fakeEngine();
    const connector = fakeConnector({
      githubOidcProviderExists: vi.fn(async () => {
        throw new Error("Allow iam:ListOpenIDConnectProviders for the credentials OpsCrew uses");
      }),
    });
    await expect(provision(connector, undefined, { engine })).rejects.toThrow(
      /iam:ListOpenIDConnectProviders/,
    );
    expect(engine.plan).not.toHaveBeenCalled();
  });

  it("never asks for an ec2-compose host, which deploys over SSH", async () => {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ec2-compose"],
      allowWorkspaceFallback: true,
    });
    const exists = vi.fn(async () => false);
    await runAwsProvision(deps, {
      plan: designed.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector({ githubOidcProviderExists: exists }),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    expect(exists).not.toHaveBeenCalled();
  });

  it("moving to ec2-compose takes it out of the state instead of deleting it in AWS", async () => {
    const { deps, oidcFile, provision } = await fargate();
    const connector = fakeConnector({ githubOidcProviderExists: vi.fn(async () => false) });
    await provision(connector);
    const created = await readArtifact("plan", deps.paths.files.plan);
    if (created.target.provider !== "aws") throw new Error("not an AWS plan");
    const moved: DeployPlan = {
      ...created,
      target: AwsTargetSchema.parse({
        ...created.target,
        compute: "ec2-compose",
        components: {
          ...created.target.components,
          compute: {
            service: "ec2-compose",
            config: {},
            monthlyCostUsd: 12,
            why: "moved",
          },
        },
      }),
    };
    await writeArtifact("plan", deps.paths.files.plan, moved);
    const exists = vi.fn(async () => true);
    const ec2Connector = fakeConnector({ githubOidcProviderExists: exists });

    // A plan-only run shows the forget and records nothing.
    await provision(ec2Connector, moved, { planOnly: true });
    const hcl = await readFile(oidcFile, "utf8");
    expect(hcl).toContain("removed {");
    expect(hcl).toContain("from = aws_iam_openid_connect_provider.github");
    expect(hcl).toContain("destroy = false");
    expect(hcl).not.toContain('resource "aws_iam_openid_connect_provider"');
    expect(deps.reporter.info).toHaveBeenCalledWith(
      expect.stringContaining("takes the one this app created out of its state"),
    );
    const afterPlan = (await readArtifact("plan", deps.paths.files.plan)).target;
    expect(afterPlan.provider === "aws" ? afterPlan.createOidcProvider : undefined).toBe(true);

    // Once applied, the record goes: the provider is no longer in this app's state.
    await provision(ec2Connector, moved);
    const applied = (await readArtifact("plan", deps.paths.files.plan)).target;
    expect(applied.provider === "aws" ? applied.createOidcProvider : "?").toBeUndefined();
    // ec2-compose never asks AWS whether the account has one.
    expect(exists).not.toHaveBeenCalled();
    // The removed block left with the provider, so drift sees the files provision renders now.
    expect(await readFile(oidcFile, "utf8")).not.toContain("removed {");
    const drift = await runAwsDrift(deps, {
      plan: await readArtifact("plan", deps.paths.files.plan),
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: ec2Connector,
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).filter((f) => f.endsWith(".tf"))).toEqual([]);
  });

  it("drift renders the recorded choice, so it reports no changed file", async () => {
    const { deps, provision } = await fargate();
    const connector = fakeConnector({ githubOidcProviderExists: vi.fn(async () => false) });
    await provision(connector);
    const drift = await runAwsDrift(deps, {
      plan: await readArtifact("plan", deps.paths.files.plan),
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).filter((f) => f.endsWith(".tf"))).toEqual([]);
  });
});

describe("opscrew destroy keeps the account's GitHub OIDC provider OpsCrew created (#87)", () => {
  /** A Fargate app provisioned in an account without the provider, so it created it. */
  async function created() {
    const { deps, root } = await createTestDeps({ confirmText: "shop-api" });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ecs-fargate"],
      allowWorkspaceFallback: true,
    });
    await writeArtifact("plan", deps.paths.files.plan, designed.plan);
    await runAwsProvision(deps, {
      plan: designed.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector({ githubOidcProviderExists: vi.fn(async () => false) }),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const oidcFile = path.join(root, plan.infra.dir, "iam-oidc.tf");
    // The app's local OpenTofu state, which the engine below reads.
    await writeFile(path.join(root, plan.infra.dir, "terraform.tfstate"), "{}", "utf8");
    return { deps, plan, oidcFile, before: await readFile(oidcFile, "utf8") };
  }

  /**
   * An engine whose state holds the provider (unless `inState` is false) and whose ordinary plan
   * forgets `forgets` and changes `others` (or answers `planJson`); its destroy as usual.
   */
  function forgetting(
    forgets = "aws_iam_openid_connect_provider.github",
    others: { address: string; actions: string[] }[] = [],
    options: { inState?: boolean; planJson?: unknown } = {},
  ) {
    const engine = fakeEngine();
    engine.stateResources = vi.fn(async () =>
      options.inState === false ? ["aws_vpc.main"] : ["aws_iam_openid_connect_provider.github"],
    );
    const plan = engine.plan;
    engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      const summary = await plan(...args);
      if (args[2]?.destroy === true) return summary;
      if ("planJson" in options) {
        return { ...summary, planHash: "c".repeat(64), planJson: options.planJson };
      }
      return {
        ...summary,
        planHash: "c".repeat(64),
        hasDestroy: true,
        planJson: {
          resource_changes: [
            {
              address: forgets,
              type: "aws_iam_openid_connect_provider",
              change: { actions: ["forget"] },
            },
            ...others.map((o) => ({
              address: o.address,
              type: "x",
              change: { actions: o.actions },
            })),
          ],
        },
      };
    });
    return engine;
  }

  it("forgets it through its own approved plan first, then destroys the rest, and says it stays", async () => {
    const { deps, plan, oidcFile } = await created();
    const engine = forgetting();
    const request = vi.spyOn(deps.approvals, "request");
    const seen: string[] = [];
    engine.plan = vi.fn(
      (
        (inner) =>
        async (...args: Parameters<IacEngine["plan"]>) => {
          seen.push(await readFile(oidcFile, "utf8"));
          return inner(...args);
        }
      )(engine.plan),
    );

    const result = await runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true });

    expect(result.destroyed).toBe(true);
    // The forget plan ran on the removed block, without the resource or the role's dependency.
    expect(seen[0]).toContain("removed {");
    expect(seen[0]).toContain("from = aws_iam_openid_connect_provider.github");
    expect(seen[0]).toContain("destroy = false");
    expect(seen[0]).not.toContain('resource "aws_iam_openid_connect_provider"');
    expect(seen[0]).not.toContain("depends_on = [aws_iam_openid_connect_provider.github]");
    // Its own approval, bound to its hash, before the destroy's.
    const titles = request.mock.calls.map(([r]) => r.title);
    expect(titles[0]).toContain("Keep the GitHub OIDC provider in your AWS account");
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      planHash: "c".repeat(64),
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    });
    expect(titles[1]).toContain("Destroy AWS deployment");
    expect(engine.applyCalls).toBe(2);
    expect(deps.reporter.info).toHaveBeenCalledWith(
      expect.stringContaining("stays in your AWS account"),
    );
    // The plan no longer says this app created it, so a later provision uses the existing one.
    const after = (await readArtifact("plan", deps.paths.files.plan)).target;
    expect(after.provider === "aws" ? after.createOidcProvider : "?").toBeUndefined();
  });

  it("puts the file back and changes nothing when the forget plan is refused", async () => {
    const { deps, plan, oidcFile, before } = await created();
    const engine = forgetting();
    vi.spyOn(deps.approvals, "request").mockImplementation(async (req) => ({
      id: "refused",
      kind: req.kind,
      title: req.title,
      approved: false,
      approver: "tester",
      decidedAt: "2026-12-05T12:00:00.000Z",
    }));
    await expect(
      runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true }),
    ).rejects.toThrow(/Nothing was changed/);
    expect(engine.applyCalls).toBe(0);
    await expect(readFile(oidcFile, "utf8")).resolves.toBe(before);
    const target = (await readArtifact("plan", deps.paths.files.plan)).target;
    expect(target.provider === "aws" ? target.createOidcProvider : undefined).toBe(true);
  });

  it("refuses a forget plan that would change anything else, and puts the file back", async () => {
    const { deps, plan, oidcFile, before } = await created();
    const engine = forgetting("aws_iam_openid_connect_provider.github", [
      { address: "aws_ecs_service.app", actions: ["delete"] },
    ]);
    await expect(
      runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true }),
    ).rejects.toThrow(/aws_ecs_service\.app/);
    expect(engine.applyCalls).toBe(0);
    await expect(readFile(oidcFile, "utf8")).resolves.toBe(before);
  });

  it("destroys as before when the account's provider was there already", async () => {
    const { deps } = await createTestDeps({ confirmText: "shop-api" });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ecs-fargate"],
      allowWorkspaceFallback: true,
    });
    const engine = fakeEngine();
    const result = await runAwsDestroy(deps, {
      plan: designed.plan,
      engine,
      allowWorkspaceFallback: true,
    });
    expect(result.destroyed).toBe(true);
    expect(engine.plan).toHaveBeenCalledTimes(1);
  });

  /** The recorded plan's AWS target. */
  const awsTarget = async (deps: PhaseDeps) => {
    const target = (await readArtifact("plan", deps.paths.files.plan)).target;
    if (target.provider !== "aws") throw new Error("not an AWS plan");
    return target;
  };

  it("keeps it when only the state says this app created it (the plan's record was lost)", async () => {
    const { deps, plan } = await created();
    const target = await awsTarget(deps);
    const { createOidcProvider: _lost, ...unrecorded } = target;
    const lost: DeployPlan = { ...plan, target: unrecorded };
    await writeArtifact("plan", deps.paths.files.plan, lost);
    const engine = forgetting();
    const request = vi.spyOn(deps.approvals, "request");

    await runAwsDestroy(deps, { plan: lost, engine, allowWorkspaceFallback: true });

    expect(request.mock.calls[0]?.[0].title).toContain(
      "Keep the GitHub OIDC provider in your AWS account",
    );
    expect(engine.applyCalls).toBe(2);
  });

  it("asks nothing when the state no longer holds it, and drops the record only once destroyed", async () => {
    const { deps, plan, oidcFile, before } = await created();
    const engine = forgetting(undefined, [], { inState: false });
    const request = vi.spyOn(deps.approvals, "request");
    const filesAtDestroyPlan: string[] = [];
    const destroyPlan = engine.plan;
    engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      filesAtDestroyPlan.push(await readFile(oidcFile, "utf8"));
      return destroyPlan(...args);
    });

    const result = await runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true });

    expect(result.destroyed).toBe(true);
    // Only the destroy plan, and only its approval; no file changed before it.
    expect(engine.plan).toHaveBeenCalledTimes(1);
    expect(filesAtDestroyPlan).toEqual([before]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0].title).toContain("Destroy AWS deployment");
    expect((await awsTarget(deps)).createOidcProvider).toBeUndefined();
    await expect(readFile(oidcFile, "utf8")).resolves.toBe(before);
  });

  it("keeps the record when that destroy is refused", async () => {
    const { deps, plan } = await created();
    const engine = forgetting(undefined, [], { inState: false });
    vi.spyOn(deps.approvals, "request").mockImplementation(async (req) => ({
      id: "refused",
      kind: req.kind,
      title: req.title,
      approved: false,
      approver: "tester",
      decidedAt: "2026-12-05T12:00:00.000Z",
    }));
    await expect(
      runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true }),
    ).rejects.toThrow(/Nothing was deleted/);
    expect((await awsTarget(deps)).createOidcProvider).toBe(true);
  });

  it("with no local state (a remote backend), lets the forget plan decide", async () => {
    // It forgets the provider: the approval to keep it comes first, as with a local state.
    {
      const { deps, plan, oidcFile } = await created();
      await rm(path.join(path.dirname(oidcFile), "terraform.tfstate"));
      const engine = forgetting();
      const request = vi.spyOn(deps.approvals, "request");
      await runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true });
      expect(engine.stateResources).not.toHaveBeenCalled();
      expect(request.mock.calls[0]?.[0].title).toContain(
        "Keep the GitHub OIDC provider in your AWS account",
      );
      expect(engine.applyCalls).toBe(2);
    }
    // It forgets nothing and changes nothing: no approval, the file put back, then the destroy.
    {
      const { deps, plan, oidcFile, before } = await created();
      await rm(path.join(path.dirname(oidcFile), "terraform.tfstate"));
      const engine = forgetting(undefined, [], { planJson: { resource_changes: [] } });
      const request = vi.spyOn(deps.approvals, "request");
      const result = await runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true });
      expect(result.destroyed).toBe(true);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]?.[0].title).toContain("Destroy AWS deployment");
      expect(engine.applyCalls).toBe(1);
      await expect(readFile(oidcFile, "utf8")).resolves.toBe(before);
    }
  });

  it("destroys an app on the account's own provider with one approval, on a remote backend too", async () => {
    const { deps, root } = await createTestDeps({ confirmText: "shop-api" });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-lean",
      setFlags: ["compute.service=ecs-fargate"],
      allowWorkspaceFallback: true,
    });
    await writeArtifact("plan", deps.paths.files.plan, designed.plan);
    await runAwsProvision(deps, {
      plan: designed.plan,
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector: fakeConnector({ githubOidcProviderExists: vi.fn(async () => true) }),
      allowWorkspaceFallback: true,
      cloudflare: fakeManagedZone().managed,
    });
    const oidcFile = path.join(root, designed.plan.infra.dir, "iam-oidc.tf");
    const before = await readFile(oidcFile, "utf8");
    // The account's provider, through the `data` lookup; no local state (a remote backend).
    expect(before).toContain("data.aws_iam_openid_connect_provider.github.arn");
    const engine = fakeEngine();
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAwsDestroy(deps, {
      plan: designed.plan,
      engine,
      allowWorkspaceFallback: true,
    });

    expect(result.destroyed).toBe(true);
    expect(engine.plan).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(readFile(oidcFile, "utf8")).resolves.toBe(before);
  });

  it("refuses a forget plan it can't read, or one that doesn't forget the provider", async () => {
    for (const engine of [
      // No plan JSON at all.
      forgetting(undefined, [], { planJson: undefined }),
      // Changes, but no resource_changes to check them against.
      forgetting(undefined, [], { planJson: {} }),
      // An entry with no actions at all.
      forgetting(undefined, [], {
        planJson: {
          resource_changes: [
            { address: "aws_iam_openid_connect_provider.github", change: { actions: [] } },
          ],
        },
      }),
      // Readable, but the provider isn't forgotten while the state holds it.
      forgetting(undefined, [], { planJson: { resource_changes: [] } }),
    ]) {
      const { deps, plan, oidcFile, before } = await created();
      await expect(
        runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true }),
      ).rejects.toThrow(/did not run it and did not destroy anything/);
      expect(engine.applyCalls).toBe(0);
      await expect(readFile(oidcFile, "utf8")).resolves.toBe(before);
    }
  });

  it("reads an iam-oidc.tf with Windows line endings, and drops the role's dependency too", async () => {
    const { deps, plan, oidcFile, before } = await created();
    await writeFile(oidcFile, before.replace(/\n/g, "\r\n"), "utf8");
    const engine = forgetting();
    const seen: string[] = [];
    engine.plan = vi.fn(
      (
        (inner) =>
        async (...args: Parameters<IacEngine["plan"]>) => {
          seen.push(await readFile(oidcFile, "utf8"));
          return inner(...args);
        }
      )(engine.plan),
    );

    await runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true });

    expect(seen[0]).toContain("removed {");
    expect(seen[0]).not.toContain('resource "aws_iam_openid_connect_provider"');
    expect(seen[0]).not.toContain("depends_on = [aws_iam_openid_connect_provider.github]");
  });

  it("still runs the forget plan on remote state when createOidcProvider is recorded even if the resource block was hand-removed", async () => {
    const { deps, plan, oidcFile, before } = await created();
    await rm(path.join(path.dirname(oidcFile), "terraform.tfstate"));
    // Hand-remove the provider block and its depends_on while plan.yaml still records createOidcProvider: true.
    const edited = before
      .replace(
        /^resource "aws_iam_openid_connect_provider" "github" \{\r?\n[\s\S]*?\r?\n\}\r?\n/m,
        "",
      )
      .replace(/\r?\n\r?\n {2}depends_on = \[aws_iam_openid_connect_provider\.github\]/, "");
    await writeFile(oidcFile, edited, "utf8");
    const seen: string[] = [];
    const engine = forgetting();
    engine.plan = vi.fn(
      (
        (inner) =>
        async (...args: Parameters<IacEngine["plan"]>) => {
          seen.push(await readFile(oidcFile, "utf8"));
          return inner(...args);
        }
      )(engine.plan),
    );
    const request = vi.spyOn(deps.approvals, "request");

    const result = await runAwsDestroy(deps, { plan, engine, allowWorkspaceFallback: true });

    expect(result.destroyed).toBe(true);
    expect(seen[0]).toContain("removed {");
    expect(seen[0]).toContain("from = aws_iam_openid_connect_provider.github");
    expect(request).toHaveBeenCalledTimes(2);
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(
      saved.target.provider === "aws" ? saved.target.createOidcProvider : undefined,
    ).toBeUndefined();
  });
});

describe("CloudFront in front of an AWS app: the domain's records and the switch (T3413)", () => {
  const CLOUDFRONT = ["pins.cloudFront=true", "edge.httpsListener=true"];
  const ROUTE53 = ["pins.keepCloudflareDns=false", ...CLOUDFRONT];
  const DOMAIN = "shop.example.com";
  const BOTH = "shop.example.com www.shop.example.com";
  const validation = {
    domain: DOMAIN,
    name: "_abc.shop.example.com.",
    type: "CNAME",
    value: "_xyz.acm-validations.aws.",
  };
  const wwwValidation = {
    domain: `www.${DOMAIN}`,
    name: "_def.www.shop.example.com.",
    type: "CNAME",
    value: "_uvw.acm-validations.aws.",
  };

  /**
   * Provisions the designed app. `created` lists the CloudFront certificates an earlier apply left
   * in the state (none: no state yet); `records` its `acm_validation_records`.
   */
  async function provision(options: {
    setFlags: string[];
    records?: unknown[];
    www?: boolean;
    dnsProvider?: "cloudflare" | "none";
    created?: string[];
    planJson?: unknown;
    planError?: Error;
    /** The validation records public DNS shows (none by default). */
    dns?: { name: string; value: string }[];
    /** The analysis names the app a WordPress site. */
    wordpress?: boolean;
    /** The user's edits of plan.yaml's `security`. */
    security?: Partial<DeployPlan["security"]>;
  }) {
    const { deps } = await createTestDeps();
    const designed = await runAwsDesign(deps, {
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
      setFlags: options.setFlags,
    });
    if (options.wordpress === true) await analyzedAs(deps, [{ name: "wordpress", path: "." }]);
    const plan = {
      ...designed.plan,
      dns: {
        ...designed.plan.dns,
        www: options.www === true,
        ...(options.dnsProvider === undefined ? {} : { provider: options.dnsProvider }),
      },
      security: { ...designed.plan.security, ...options.security },
    };
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const infra = path.join(deps.paths.root, plan.infra.dir);
    if (options.created !== undefined) {
      await mkdir(infra, { recursive: true });
      await writeFile(path.join(infra, "terraform.tfstate"), "{}", "utf8");
    }
    const engine = fakeEngine({
      outputs: {
        acm_validation_records: options.records ?? [validation],
        app_endpoint: "d111111abcdef8.cloudfront.net",
        ...(options.created === undefined ? {} : { cloudfront_certificate_names: options.created }),
      },
      ...(options.planJson === undefined ? {} : { planJson: options.planJson }),
    });
    const planned = engine.plan.bind(engine);
    engine.plan = vi.fn(async (...args: Parameters<IacEngine["plan"]>) => {
      if (options.planError !== undefined) throw options.planError;
      return planned(...args);
    });
    const cloudflare = fakeManagedZone();
    const request = vi.spyOn(deps.approvals, "request");
    const connector = fakeConnector();
    const lookups: string[] = [];
    const result = runAwsProvision(deps, {
      plan,
      engine,
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
      cloudflare: cloudflare.managed,
      resolveCname: async (name) => {
        lookups.push(name);
        const found = (options.dns ?? []).filter((r) => r.name.replace(/\.$/, "") === name);
        if (found.length === 0)
          throw Object.assign(new Error("queryCname ENODATA"), { code: "ENODATA" });
        return found.map((r) => r.value.replace(/\.$/, ""));
      },
    });
    const file = (name: string) => readFile(path.join(infra, name), "utf8");
    const warned = () => vi.mocked(deps.reporter.warn).mock.calls.flat().join("\n");
    return { deps, engine, connector, cloudflare, request, result, file, warned, lookups };
  }

  /** A plan JSON resource change of `address` from `before` to `after`. */
  const change = (address: string, actions: string[], before: unknown, after: unknown) => ({
    address,
    type: address.split(".")[0] ?? "",
    change: { actions, before, after },
  });

  /** A plan JSON that validates `certificate`'s names (domain, then the others). */
  function validates(certificate: string, names: string[]) {
    return {
      resource_changes: [
        {
          address: `aws_acm_certificate.${certificate}`,
          type: "aws_acm_certificate",
          change: {
            actions: ["no-op"],
            after: { domain_name: names[0], subject_alternative_names: names.slice(1) },
          },
        },
        {
          address: `aws_acm_certificate_validation.${certificate}`,
          type: "aws_acm_certificate_validation",
          change: { actions: ["create"], after: {} },
        },
      ],
    };
  }

  it("writes the validation record the two certificates share once", async () => {
    const { cloudflare, result } = await provision({
      setFlags: CLOUDFRONT,
      created: [DOMAIN],
      records: [validation, { ...validation, name: "_ABC.shop.example.com" }],
    });
    await result;
    expect(cloudflare.records()).toEqual([
      "CNAME _abc.shop.example.com _xyz.acm-validations.aws",
      "CNAME shop.example.com d111111abcdef8.cloudfront.net",
    ]);
  });

  it("stops, writing no record, when the two certificates give different values at one name", async () => {
    const { cloudflare, result } = await provision({
      setFlags: CLOUDFRONT,
      records: [validation, { ...validation, value: "_other.acm-validations.aws." }],
    });
    await expect(result).rejects.toThrow(
      /two different validation values for _abc\.shop\.example\.com/,
    );
    expect(cloudflare.writes()).toEqual([]);
  });

  it("asks for no record in Route 53 mode, where OpenTofu writes them all", async () => {
    const { cloudflare, request, result, warned } = await provision({
      setFlags: ROUTE53,
      dnsProvider: "none",
    });
    const done = await result;
    expect(done.applied).toBe(true);
    expect(done.dnsRecords).toEqual([]);
    expect(cloudflare.writes()).toEqual([]);
    expect(request.mock.calls.map(([r]) => r.kind)).not.toContain("cloudflare-apply");
    expect(warned()).not.toContain("create these records");
    expect(warned()).not.toContain("has no address");
  });

  it("stops before anything when Route 53 mode meets a domain whose DNS is at Cloudflare", async () => {
    const { engine, result } = await provision({ setFlags: ROUTE53, dnsProvider: "cloudflare" });
    await expect(result).rejects.toThrow(
      /records are set to go in Route 53 \(pins\.keepCloudflareDns: false\), but shop\.example\.com's DNS is at Cloudflare/,
    );
    expect(engine.plan).not.toHaveBeenCalled();
  });

  it("names --set edge.route53Zone when the plan can't read the Route 53 zone", async () => {
    const { result } = await provision({
      setFlags: ROUTE53,
      dnsProvider: "none",
      planError: new OpsCrewError(
        "ENGINE_FAILED",
        "OpenTofu plan failed (exit code 1).\nError: no matching Route 53 Hosted Zone found\n  with data.aws_route53_zone.app,",
      ),
    });
    const error = await result.then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(error?.message).toMatch(/couldn't read the Route 53 hosted zone shop\.example\.com/);
    expect(error?.hint).toContain("--set edge.route53Zone=<zone>");
  });

  it("turning CloudFront on with www for a live app first only creates the certificates", async () => {
    const { deps, cloudflare, file, result } = await provision({
      setFlags: CLOUDFRONT,
      www: true,
      created: [],
    });
    await result;
    // The load balancer's own certificate stays, so its listener waits on nothing.
    expect(await file("acm.tf")).not.toContain("subject_alternative_names");
    const cloudfront = await file("cloudfront.tf");
    expect(cloudfront).toContain('resource "aws_acm_certificate" "cloudfront_www"');
    expect(cloudfront).not.toContain("aws_acm_certificate_validation");
    expect(cloudfront).not.toContain("aws_cloudfront_distribution");
    expect(cloudflare.records().some((r) => r.startsWith("CNAME www."))).toBe(false);
    const recorded = (await readArtifact("plan", deps.paths.files.plan)).target;
    expect(recorded.provider === "aws" ? recorded.components.edge?.config : {}).not.toHaveProperty(
      "validatedNames",
    );
  });

  it("stays on the certificates it has while the new names' records don't resolve, and says which", async () => {
    // The last apply created the certificates, but their records never reached public DNS (the
    // records plan declined, or DNS elsewhere not written yet).
    const { deps, engine, file, result, warned } = await provision({
      setFlags: CLOUDFRONT,
      www: true,
      created: [BOTH],
      records: [validation, wwwValidation],
      dns: [validation],
    });
    await result;
    const cloudfront = await file("cloudfront.tf");
    expect(cloudfront).not.toContain("aws_cloudfront_distribution");
    expect(cloudfront).not.toContain("aws_acm_certificate_validation");
    expect(await file("compute.tf")).toContain("internal                   = false");
    expect(engine.apply).toHaveBeenCalled();
    expect(warned()).toContain(
      "CloudFront keeps its current names until ACM can validate www.shop.example.com: these validation records don't resolve in public DNS yet",
    );
    expect(warned()).toContain("CNAME _def.www.shop.example.com → _uvw.acm-validations.aws");
    expect(warned()).toContain("OpsCrew offers them at Cloudflare again after this run's apply");
    const recorded = (await readArtifact("plan", deps.paths.files.plan)).target;
    expect(recorded.provider === "aws" ? recorded.components.edge?.config : {}).not.toHaveProperty(
      "validatedNames",
    );
  });

  it("then switches, once the new names' records resolve, and points www at CloudFront", async () => {
    const { deps, cloudflare, file, result, lookups } = await provision({
      setFlags: CLOUDFRONT,
      www: true,
      created: [BOTH],
      records: [validation, wwwValidation],
      dns: [validation, wwwValidation],
    });
    await result;
    expect(lookups).toEqual(["_abc.shop.example.com", "_def.www.shop.example.com"]);
    const cloudfront = await file("cloudfront.tf");
    expect(cloudfront).toContain('aliases         = ["shop.example.com", "www.shop.example.com"]');
    expect(cloudfront).toContain('resource "aws_lb_listener_certificate" "www"');
    expect([...cloudflare.records()].sort()).toEqual([
      "CNAME _abc.shop.example.com _xyz.acm-validations.aws",
      "CNAME _def.www.shop.example.com _uvw.acm-validations.aws",
      "CNAME shop.example.com d111111abcdef8.cloudfront.net",
      "CNAME www.shop.example.com d111111abcdef8.cloudfront.net",
    ]);
    const recorded = (await readArtifact("plan", deps.paths.files.plan)).target;
    expect(recorded.provider === "aws" ? recorded.components.edge?.config.validatedNames : "").toBe(
      BOTH,
    );
  });

  // T8313: a WordPress site signs in at /wp-login.php and is run from /wp-admin.
  it("design says which probe paths stay blocked for a WordPress site behind CloudFront", async () => {
    const note = "leaves /wp-admin and /wp-login.php open so you can sign in";
    const design = async (frameworks: ProjectFacts["frameworks"], setFlags: string[]) => {
      const { deps } = await createTestDeps();
      await analyzedAs(deps, frameworks);
      const designed = await runAwsDesign(deps, {
        optionId: "aws-balanced",
        allowWorkspaceFallback: true,
        setFlags,
      });
      return designed.lines.join("\n");
    };
    const wordpress = [{ name: "wordpress", path: "." }];
    const site = await design(wordpress, CLOUDFRONT);
    expect(site).toContain(note);
    expect(site).toContain("/.env, /.git, /xmlrpc.php and /phpmyadmin");
    // Not without CloudFront, and not for another app behind it.
    expect(await design(wordpress, [])).not.toContain(note);
    expect(await design(sampleFacts().frameworks, CLOUDFRONT)).not.toContain(note);
  });

  it("design says that security.probeRule changes nothing without CloudFront (#629)", async () => {
    for (const setFlags of [[], CLOUDFRONT]) {
      const { deps } = await createTestDeps();
      const { plan, lines } = await runAwsDesign(deps, {
        optionId: "aws-balanced",
        allowWorkspaceFallback: true,
        setFlags,
        declared: { schemaVersion: 1, security: { probeRule: "root" } },
      });
      expect(plan.security.probeRule).toBe("root");
      const said = lines
        .join("\n")
        .includes("security.probeRule from opscrew/declared.yaml changes nothing yet");
      expect(said).toBe(setFlags.length === 0);
    }
  });

  // T8315: CloudFront follows security.wafCustomRules and security.wordpressXmlrpc, which are the
  // user's in plan.yaml.
  it("design keeps the probe rule's two settings on a re-design, and its note follows them", async () => {
    const { deps } = await createTestDeps();
    await analyzedAs(deps, [{ name: "wordpress", path: "." }]);
    const design = () =>
      runAwsDesign(deps, {
        optionId: "aws-balanced",
        allowWorkspaceFallback: true,
        setFlags: CLOUDFRONT,
      });
    const first = await design();
    expect(first.plan.security.wafCustomRules).toBe(true);
    expect(first.plan.security).not.toHaveProperty("wordpressXmlrpc");
    expect(first.lines.join("\n")).toContain("set security.wordpressXmlrpc: true");

    const edited = (security: Partial<DeployPlan["security"]>) =>
      writeArtifact("plan", deps.paths.files.plan, {
        ...first.plan,
        security: { ...first.plan.security, ...security },
      });
    await edited({ wordpressXmlrpc: true });
    const open = await design();
    expect(open.plan.security).toMatchObject({ wafCustomRules: true, wordpressXmlrpc: true });
    expect(open.lines.join("\n")).toContain(
      "and /xmlrpc.php for Jetpack and the WordPress mobile apps",
    );

    await edited({ wafCustomRules: false });
    const off = await design();
    expect(off.plan.security.wafCustomRules).toBe(false);
    expect(off.plan.security).not.toHaveProperty("wordpressXmlrpc");
    // No rule in front of the site: nothing to say about its paths.
    expect(off.lines.join("\n")).not.toContain("/wp-login.php open");
  });

  it("design's estimate stops counting CloudFront's Function calls with security.wafCustomRules off", async () => {
    const { deps } = await createTestDeps();
    // Enough traffic to pass the Function calls' free tier.
    const requirements = await readArtifact("requirements", deps.paths.files.requirements);
    await writeArtifact("requirements", deps.paths.files.requirements, {
      ...requirements,
      expectedMonthlyUsers: "10k-100k",
    });
    const design = () =>
      runAwsDesign(deps, {
        optionId: "aws-balanced",
        allowWorkspaceFallback: true,
        setFlags: CLOUDFRONT,
      });
    const edgeOf = (plan: DeployPlan) =>
      plan.target.provider === "aws" ? plan.target.components.edge : undefined;
    const line = (plan: DeployPlan) =>
      plan.cost.breakdown.find((item) => item.item.startsWith("edge:"))?.monthly.amount;

    const first = await design();
    expect(first.plan.target.provider === "aws" ? first.plan.target.compute : "").toBe(
      "ecs-fargate",
    );
    const counted = edgeOf(first.plan)?.monthlyCostUsd ?? 0;
    expect(edgeOf(first.plan)?.why).toContain("$0.10 per million Function calls");
    expect(line(first.plan)).toBe(counted);

    await writeArtifact("plan", deps.paths.files.plan, {
      ...first.plan,
      security: { ...first.plan.security, wafCustomRules: false },
    });
    const off = await design();
    // 98 million calls past the free 2 million, at $0.10 a million.
    expect(counted - (edgeOf(off.plan)?.monthlyCostUsd ?? 0)).toBeCloseTo(9.8, 2);
    expect(edgeOf(off.plan)?.why).not.toContain("Function");
    expect(line(off.plan)).toBe(edgeOf(off.plan)?.monthlyCostUsd);
    expect(first.plan.cost.monthly.amount - off.plan.cost.monthly.amount).toBeCloseTo(9.8, 2);
    // The offers are priced the same way, so the plan's cost is the chosen option's.
    expect(off.chosen.cost.monthly.amount).toBe(off.plan.cost.monthly.amount);
  });

  // T8315: found while making CloudFront follow security.wafCustomRules.
  it("design keeps the whole security block of an AWS plan on a re-design, not only the probe settings", async () => {
    const { deps } = await createTestDeps();
    const design = () =>
      runAwsDesign(deps, { optionId: "aws-balanced", allowWorkspaceFallback: true });
    const first = await design();
    expect(first.plan.security.sshAllowedCidrs).toEqual(["0.0.0.0/0", "::/0"]);
    const security = {
      ...first.plan.security,
      sshAllowedCidrs: ["203.0.113.7/32"],
      imageScan: false,
      httpAllowedFrom: "any" as const,
    };
    await writeArtifact("plan", deps.paths.files.plan, { ...first.plan, security });
    const written = (await readArtifact("plan", deps.paths.files.plan)).security;
    expect(written.sshAllowedCidrs).toEqual(["203.0.113.7/32"]);

    const again = await design();
    expect(again.plan.security).toEqual(written);
    expect((await readArtifact("plan", deps.paths.files.plan)).security).toEqual(written);
  });

  // T8315 review L1: an AWS plan's records are DNS only, so an allow-list for the proxy's
  // addresses must not outlive a hand-set `dns.proxied: true` (as `keepPlanSettings` does it).
  describe("a re-design of an AWS plan whose dns.proxied was set by hand", () => {
    const ec2 = { optionId: "aws-lean", setFlags: ["compute.service=ec2-compose"] } as const;
    const edited = async (deps: PhaseDeps) => {
      const first = await runAwsDesign(deps, { ...ec2, allowWorkspaceFallback: true });
      expect(first.plan.dns.proxied).toBe(false);
      await writeArtifact("plan", deps.paths.files.plan, {
        ...first.plan,
        dns: { ...first.plan.dns, proxied: true },
        security: {
          ...first.plan.security,
          httpAllowedFrom: "edge",
          sshAllowedCidrs: ["203.0.113.7/32"],
        },
      });
      const written = await readArtifact("plan", deps.paths.files.plan);
      expect(written.dns.proxied).toBe(true);
      expect(written.security.httpAllowedFrom).toBe("edge");
      return written;
    };

    it.each([
      ["ec2-compose", { ...ec2 }],
      ["ecs-fargate", { optionId: "aws-balanced" }],
    ] as const)(
      "drops security.httpAllowedFrom and keeps the rest (%s)",
      async (compute, options) => {
        const { deps } = await createTestDeps();
        const written = await edited(deps);
        const again = await runAwsDesign(deps, { ...options, allowWorkspaceFallback: true });
        expect(again.target.compute).toBe(compute);
        expect(again.plan.dns.proxied).toBe(false);
        // Re-derived for DNS-only records, not the earlier plan's "edge".
        expect(again.plan.security.httpAllowedFrom).toBe("any");
        const { httpAllowedFrom: _was, ...rest } = written.security;
        const { httpAllowedFrom: _now, ...kept } = again.plan.security;
        expect(kept).toEqual(rest);
        expect((await readArtifact("plan", deps.paths.files.plan)).security).toEqual(
          again.plan.security,
        );
      },
    );

    it("keeps security.httpAllowedFrom while dns.proxied is what design writes", async () => {
      const { deps } = await createTestDeps();
      const first = await runAwsDesign(deps, { ...ec2, allowWorkspaceFallback: true });
      await writeArtifact("plan", deps.paths.files.plan, {
        ...first.plan,
        security: { ...first.plan.security, httpAllowedFrom: "edge" },
      });
      const again = await runAwsDesign(deps, { ...ec2, allowWorkspaceFallback: true });
      expect(again.plan.security.httpAllowedFrom).toBe("edge");
    });
  });

  it("CloudFront leaves a WordPress site's sign-in open, in provision and in drift's render alike", async () => {
    const live = {
      setFlags: CLOUDFRONT,
      created: [DOMAIN],
      dns: [validation],
    };
    const blocked = (cloudfront: string) =>
      JSON.parse(/var BLOCKED = (\[.*\]);/.exec(cloudfront)?.[1] ?? "null") as string[];
    const other = await provision(live);
    await other.result;
    expect(blocked(await other.file("cloudfront.tf"))).toEqual([
      "/.env",
      "/.git/",
      "/wp-admin",
      "/wp-login.php",
      "/xmlrpc.php",
      "/phpmyadmin",
    ]);

    const { deps, connector, file, result } = await provision({ ...live, wordpress: true });
    await result;
    expect(blocked(await file("cloudfront.tf"))).toEqual([
      "/.env",
      "/.git/",
      "/xmlrpc.php",
      "/phpmyadmin",
    ]);
    const drifted = async () =>
      driftedFiles(
        await runAwsDrift(deps, {
          plan: await readArtifact("plan", deps.paths.files.plan),
          engine: fakeEngine(),
          githubRepo: "acme/shop",
          connector,
          allowWorkspaceFallback: true,
        }),
      ).filter((f) => f.endsWith(".tf"));
    expect(await drifted()).toEqual([]);
    // An analysis that no longer names WordPress shows as drift of the file, like any change.
    await analyzedAs(deps, []);
    expect((await drifted()).map((f) => path.basename(f))).toEqual(["cloudfront.tf"]);
  });

  // T8315: the plan's two probe settings reach CloudFront's Function through the real render.
  it("CloudFront follows security.wordpressXmlrpc and security.wafCustomRules, in provision and in drift's render alike", async () => {
    const live = { setFlags: CLOUDFRONT, created: [DOMAIN], dns: [validation] };
    const blocked = (cloudfront: string) =>
      JSON.parse(/var BLOCKED = (\[.*\]);/.exec(cloudfront)?.[1] ?? "null") as string[];
    const driftedOf = async (run: Awaited<ReturnType<typeof provision>>) =>
      driftedFiles(
        await runAwsDrift(run.deps, {
          plan: await readArtifact("plan", run.deps.paths.files.plan),
          engine: fakeEngine(),
          githubRepo: "acme/shop",
          connector: run.connector,
          allowWorkspaceFallback: true,
        }),
      )
        .filter((f) => f.endsWith(".tf"))
        .map((f) => path.basename(f));
    const edit = async (run: Awaited<ReturnType<typeof provision>>, security: object) => {
      const plan = await readArtifact("plan", run.deps.paths.files.plan);
      await writeArtifact("plan", run.deps.paths.files.plan, {
        ...plan,
        security: { ...plan.security, ...security },
      });
    };

    // A WordPress site with the setting: xmlrpc.php leaves the list, and only it.
    const open = await provision({
      ...live,
      wordpress: true,
      security: { wordpressXmlrpc: true },
    });
    await open.result;
    expect(blocked(await open.file("cloudfront.tf"))).toEqual(["/.env", "/.git/", "/phpmyadmin"]);
    expect(await driftedOf(open)).toEqual([]);
    // Turned off in plan.yaml: drift's render blocks it again, so the file shows as changed.
    await edit(open, { wordpressXmlrpc: false });
    expect(await driftedOf(open)).toEqual(["cloudfront.tf"]);

    // Any other app with the setting: every path stays blocked.
    const other = await provision({ ...live, security: { wordpressXmlrpc: true } });
    await other.result;
    expect(blocked(await other.file("cloudfront.tf"))).toContain("/xmlrpc.php");
    expect(blocked(await other.file("cloudfront.tf"))).toHaveLength(6);

    // #629: security.probeRule: root checks only the start of the path.
    const root = await provision({ ...live, security: { probeRule: "root" } });
    await root.result;
    expect(await root.file("cloudfront.tf")).toContain("var ODD");
    expect(await other.file("cloudfront.tf")).not.toContain("var ODD");
    expect(await driftedOf(root)).toEqual([]);
    await edit(root, { probeRule: undefined });
    expect(await driftedOf(root)).toEqual(["cloudfront.tf"]);

    // security.wafCustomRules off: behind the load balancer CloudFront has no Function.
    const off = await provision({ ...live, wordpress: true, security: { wafCustomRules: false } });
    await off.result;
    const cloudfront = await off.file("cloudfront.tf");
    expect(cloudfront).toContain('resource "aws_cloudfront_distribution" "app"');
    expect(cloudfront).not.toContain("aws_cloudfront_function");
    expect(cloudfront).not.toContain("function_association");
    expect(await driftedOf(off)).toEqual([]);
    await edit(off, { wafCustomRules: true });
    expect(await driftedOf(off)).toEqual(["cloudfront.tf"]);
  });

  it("drift renders what provision applied, with www and CloudFront, so no file changed", async () => {
    const { deps, connector, result } = await provision({
      setFlags: CLOUDFRONT,
      www: true,
      created: [BOTH],
      records: [validation, wwwValidation],
      dns: [validation, wwwValidation],
    });
    await result;
    const drift = await runAwsDrift(deps, {
      plan: await readArtifact("plan", deps.paths.files.plan),
      engine: fakeEngine(),
      githubRepo: "acme/shop",
      connector,
      allowWorkspaceFallback: true,
    });
    expect(driftedFiles(drift).filter((f) => f.endsWith(".tf"))).toEqual([]);
  });

  it("stops before the approval when an apply would wait on a record public DNS doesn't show", async () => {
    for (const records of [[validation], [validation, wwwValidation]]) {
      const { engine, request, result } = await provision({
        setFlags: CLOUDFRONT,
        www: true,
        created: [],
        records,
        dns: [validation],
        planJson: validates("cloudfront_www", [DOMAIN, `www.${DOMAIN}`]),
      });
      const error = await result.then(
        () => undefined,
        (e: unknown) => e as OpsCrewError,
      );
      expect(error?.message).toMatch(
        /would wait for AWS Certificate Manager to validate www\.shop\.example\.com, but/,
      );
      if (records.length > 1) {
        // At Cloudflare the records are offered only after an apply, which this run never reaches.
        expect(error?.hint).toContain("only after an apply, and this run stopped before one");
        expect(error?.hint).toContain("--set edge.httpsListener=false");
        expect(error?.hint).not.toContain("after this run's apply");
      }
      expect(request.mock.calls.map(([r]) => r.kind)).not.toContain("iac-apply");
      expect(engine.apply).not.toHaveBeenCalled();
    }
  });

  it("lets an apply wait on names whose records resolve", async () => {
    const { result } = await provision({
      setFlags: CLOUDFRONT,
      www: true,
      created: [BOTH],
      records: [validation, wwwValidation],
      dns: [validation, wwwValidation],
      planJson: validates("cloudfront_www", [DOMAIN, `www.${DOMAIN}`]),
    });
    expect((await result).applied).toBe(true);
  });

  it("reads records listed before they named their domain by their own name", async () => {
    const { domain: _domain, ...older } = validation;
    const lookup = async (name: string) =>
      name === "_abc.shop.example.com" ? ["_xyz.acm-validations.aws."] : [];
    expect(await unvalidatedNames([DOMAIN], [older], lookup)).toEqual({ names: [], records: [] });
    expect(await unvalidatedNames([DOMAIN], [older], async () => [])).toEqual({
      names: [DOMAIN],
      records: [
        { domain: DOMAIN, name: "_abc.shop.example.com", value: "_xyz.acm-validations.aws" },
      ],
    });
  });

  it("says, before the approval, that the switch replaces the load balancer and where the app is unreachable", async () => {
    const { result, warned } = await provision({
      setFlags: CLOUDFRONT,
      created: [DOMAIN],
      planJson: {
        resource_changes: [
          change("aws_lb.app", ["delete", "create"], { internal: false }, { internal: true }),
        ],
      },
    });
    await result;
    expect(warned()).toMatch(
      /replaces the app's internet-facing load balancer with an internal one.*unreachable at the load balancer's old address/s,
    );
  });

  it("warns when turning CloudFront off deletes the distribution, and names the www record left", async () => {
    const { result, warned } = await provision({
      setFlags: [],
      www: true,
      planJson: {
        resource_changes: [
          change("aws_lb.app", ["delete", "create"], { internal: true }, { internal: false }),
          change("aws_cloudfront_distribution.app", ["delete"], { aliases: [DOMAIN] }, null),
        ],
      },
    });
    await result;
    expect(warned()).toMatch(
      /turns CloudFront off: it deletes the distribution and replaces the internal load balancer with an internet-facing one\. From this apply until shop\.example\.com points at the load balancer, the app is unreachable/,
    );
    expect(warned()).toContain("The www.shop.example.com record OpsCrew wrote at Cloudflare stays");
  });

  it("says nothing of CloudFront when an app that never had it replaces its load balancer", async () => {
    const { result, warned } = await provision({
      setFlags: [],
      planJson: {
        resource_changes: [
          change("aws_lb.app", ["delete", "create"], { internal: false }, { internal: false }),
        ],
      },
    });
    await result;
    expect(warned()).not.toContain("CloudFront");
  });

  it("warns when the distribution stops serving www, whose record at Cloudflare stays", async () => {
    const { result, warned } = await provision({
      setFlags: CLOUDFRONT,
      created: [DOMAIN],
      planJson: {
        resource_changes: [
          change(
            "aws_cloudfront_distribution.app",
            ["update"],
            { aliases: [DOMAIN, `www.${DOMAIN}`] },
            { aliases: [DOMAIN] },
          ),
        ],
      },
    });
    await result;
    expect(warned()).toContain(
      "This plan stops serving www.shop.example.com through CloudFront. The www.shop.example.com record OpsCrew wrote at Cloudflare stays: delete it there, or its visitors get CloudFront's 403.",
    );
  });
});

describe("the app's cron jobs on AWS (#540)", () => {
  it("design names the ones that won't run, found and declared, and none that is turned off", async () => {
    const { deps } = await createTestDeps();
    const idle = async (facts: ProjectFacts, declared?: DeclaredApp) => {
      const { warnings } = await runAwsDesign(deps, {
        facts,
        ...(declared === undefined ? {} : { declared }),
        optionId: "aws-lean",
        // Lambda reaches no database of OpsCrew's, and has no container for a command (#575).
        setFlags: ["compute.service=lambda-web"],
        allowWorkspaceFallback: true,
      });
      return warnings.filter((one) => /won't run there|scheduled jobs/.test(one));
    };
    const found: ProjectFacts = {
      ...sampleFacts(),
      services: [],
      cronJobs: [{ schedule: "0 3 * * *", route: "/api/cron/cleanup", source: "vercel.json" }],
    };
    // OpsCrew's function calls the route (#575).
    expect(await idle(found)).toEqual([]);
    const cleanup = { name: "cleanup", schedule: "@daily", command: "node c.js", enabled: false };
    const report = { name: "report", schedule: "@daily", command: "node r.js" };
    const declared = (cron: unknown[]) =>
      DeclaredAppSchema.parse({ schemaVersion: 1, processes: { cron } });
    const [text = "", ...more] = await idle(found, declared([cleanup, report]));
    // One warning: the provider package doesn't say it a second time.
    expect(more).toEqual([]);
    expect(text).toMatch(
      /^On AWS Lambda, .*: the cron job report won't run there\. A server runs it beside the app: .*compute=ec2-compose/,
    );
    expect(deps.reporter.warn).toHaveBeenCalledWith(text);
    expect(await idle(found, declared([cleanup]))).toEqual([]);
  });

  it("design says that a scheduling library's jobs don't run on Lambda, and only there", async () => {
    const { deps } = await createTestDeps();
    const facts: ProjectFacts = {
      ...sampleFacts(),
      envVars: [],
      services: [{ kind: "cron", evidence: ["dependency:node-cron"] }],
    };
    const said = async (compute: string) => {
      const { target, warnings } = await runAwsDesign(deps, {
        facts,
        optionId: "aws-lean",
        setFlags: [`compute.service=${compute}`],
        allowWorkspaceFallback: true,
      });
      expect(target.compute).toBe(compute);
      return warnings.filter((one) => /scheduled jobs/.test(one));
    };
    expect(await said("lambda-web")).toEqual([
      expect.stringMatching(
        /Lambda.*only while it answers a request.*compute\.service=ec2-compose/,
      ),
    ]);
    for (const compute of ["ecs-fargate", "ecs-ec2", "ec2-compose", "lightsail-containers"]) {
      expect(await said(compute)).toEqual([]);
    }
  });
});
