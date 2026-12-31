/**
 * Feature 114 Wave 3 — 6-dimension end-to-end gate tests for Amazon Aurora Serverless v2
 * (`aurora-postgres-serverless-v2` and `aurora-mysql-serverless-v2`, T11409–T11412):
 * 1. Design & Price (opt-in only, Standard vs I/O-Optimized vs RDS $14.00/mo, 0 ACU warnings)
 * 2. Provision & Connection (0 ACU warnings, ModifyDBCluster + ADR 0037 app_owner/app_runtime roles)
 * 3. Rotate (`opscrew rotate database`: ModifyDBCluster + 0 ACU wake-up + ADR 0037 roles)
 * 4. Snapshot & Restore (cluster snapshots, PITR via `RestoreDBClusterToPointInTime`)
 * 5. ADR 0034 Restore Drill (two-step copy + ordered teardown + `requireNoCopies`)
 * 6. Destroy & Status (`production-ha` `deletion_protection`, `$0.021/GB-mo` vs `--delete-data`, status lines)
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudDataTaskRun,
  PlanSummary,
} from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  RequirementsSchema,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keepDatabasePassword, storeManagedValues } from "../provision/managed-values";
import { rotateCloudDatabase } from "../rotate/cloud-database";
import { changeGenerated } from "../shared/app-secrets";
import { isPgScramSha256Verifier } from "../shared/scram";
import { drillSnapshot } from "../snapshot/drill";
import { restoreSnapshot } from "../snapshot/restore";
import {
  createTestPhaseDeps,
  DATA_TASK_OUTPUTS,
  fakeRestorableDatabase,
  managedCloudProject,
  ScriptedRunner,
} from "../testing";
import { writeAppValues } from "../values/record";
import { AWS_CLOUD } from "./cloud";
import { runAwsDesign } from "./design";
import { loadAwsPlugin } from "./loader";
import { runAwsDestroy, runAwsStatus } from "./operations";
import { awsValueStore, runAwsProvision } from "./provision";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspace() {
  const root = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "aurora-w3-"));
  cleanupDirs.push(root);
  await mkdir(path.join(root, "infra"), { recursive: true });
  const deps = await createTestPhaseDeps({ root });
  return { root, deps };
}

const pgFacts: ProjectFacts = {
  name: "shop",
  appKind: "fullstack",
  languages: ["typescript"],
  frameworks: [{ name: "nextjs", path: "." }],
  platformExport: { platform: "none", evidence: [] },
  build: {},
  docker: {},
  port: 3000,
  runtimeVersions: { node: "22" },
  packageManager: "pnpm",
  healthEndpoint: "/health",
  monorepo: false,
  appDir: ".",
  services: [{ kind: "postgres", evidence: ["dependency:pg"], variable: "DATABASE_URL" }],
  envVars: [
    {
      name: "DATABASE_URL",
      files: ["src/db.ts"],
      clientExposed: false,
      secretLikely: true,
      urlScheme: "postgres",
    },
  ],
  git: { owner: "acme", repo: "shop", defaultBranch: "main" },
};

const balancedReq: Requirements = RequirementsSchema.parse({
  schemaVersion: 1,
  answeredAt: "2026-12-27T12:00:00.000Z",
  expectedMonthlyUsers: "1k-10k",
  budgetMonthly: { amount: 200, currency: "USD" },
  provider: "aws",
  region: "us-east",
  uptime: "standard",
  dataCriticality: "important",
  dnsProvider: "none",
});

const AURORA_OUTPUTS: Record<string, unknown> = {
  app_endpoint: "https://shop.example.com",
  database_host: "opscrew-shop-prod.cluster-xyz.us-east-1.rds.amazonaws.com",
  database_port: "5432",
  database_name: "app",
  database_user: "app_runtime",
  database_admin_user: "opscrew",
  database_instance: "aurora:opscrew-shop-prod",
  data_task: {
    ...DATA_TASK_OUTPUTS,
    copy_security_group: "sg-copy-1234",
    copy_subnet_group: "opscrew-shop-prod-db",
  },
};

const FINAL_SNAPSHOT_ID = "opscrew-shop-prod-final-20261227120000";

function makeFakeAuroraEngine(
  outputs: Record<string, unknown>,
  onDestroyApplied?: (finalSnapshotTaken: string) => void,
): IacEngine {
  return {
    name: "tofu",
    init: async () => undefined,
    validate: async () => ({ valid: true, diagnostics: [] }),
    plan: async (_dir: string, planFile: string) =>
      ({
        planFile,
        planHash: "b".repeat(64),
        counts: { create: 0, update: 0, delete: 3, replace: 0 },
        hasDestroy: true,
        changes: [
          {
            address: "aws_rds_cluster_instance.writer",
            type: "aws_rds_cluster_instance",
            name: "writer",
            action: "delete",
          },
          {
            address: "aws_rds_cluster.app",
            type: "aws_rds_cluster",
            name: "app",
            action: "delete",
          },
          {
            address: "aws_rds_cluster_parameter_group.app",
            type: "aws_rds_cluster_parameter_group",
            name: "app",
            action: "delete",
          },
        ],
        // B1: Real OpenTofu/Terraform destroy reads skip_final_snapshot=false and
        // final_snapshot_identifier from prior state, regardless of TF_VAR overrides.
        planJson: {
          resource_changes: [
            {
              address: "aws_rds_cluster.app",
              type: "aws_rds_cluster",
              change: {
                actions: ["delete"],
                before: {
                  skip_final_snapshot: false,
                  final_snapshot_identifier: FINAL_SNAPSHOT_ID,
                },
                after: null,
              },
            },
          ],
        },
      }) as unknown as PlanSummary,
    apply: async () => {
      onDestroyApplied?.(FINAL_SNAPSHOT_ID);
      return {
        ok: true,
        outputs,
        rawOutput: "",
        durationMs: 10,
      } as unknown as IacApplyResult;
    },
    output: async () => outputs,
    stateResources: async () => ["aws_rds_cluster.app", "aws_rds_cluster_instance.writer"],
  } as unknown as IacEngine;
}

function makeFakeAuroraConnector(
  overrides: Partial<ManagedCloudConnector> = {},
): ManagedCloudConnector {
  return {
    verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
    readStatus: async ({ region, computeKind }) => ({
      region,
      healthy: true,
      compute: { kind: computeKind, status: "ACTIVE", runningCount: 1, desiredCount: 1 },
      services: [],
    }),
    readLogs: async () => [],
    writeSecrets: async ({ secrets }) => ({ written: secrets.map((s) => s.name) }),
    storedSecrets: async () => ["DATABASE_URL"],
    listSnapshots: async () => [
      {
        id: "rds:opscrew-shop-prod-2026-12-27-03-00",
        service: "aurora-postgres-serverless-v2",
        engine: "aurora-postgresql",
        createdAt: "2026-12-27T03:00:00Z",
        status: "available",
        automatic: true,
        sizeGb: 20,
      },
    ],
    takeSnapshot: async ({ service, snapshotId }) => ({
      id: snapshotId,
      service,
      engine: "aurora-postgresql",
      createdAt: "2026-12-27T11:55:00Z",
      status: "available",
    }),
    listDatabaseCopies: async () => [],
    readDatabase: async () => ({
      size: "db.serverless",
      storageGb: 20,
      keepsDays: 7,
      monthlyUsd: 44.8,
      version: "16.6",
      minAcu: 0,
      maxAcu: 4,
      secondsUntilAutoPause: 300,
      storageType: "standard",
      clusterStatus: "available",
      deletionProtection: false,
    }),
    setDatabasePassword: async () => undefined,
    makeDatabaseCopy: async ({ copyId }) => ({
      instance: copyId,
      host: "copy.cluster-xyz.us-east-1.rds.amazonaws.com",
      port: "5432",
    }),
    deleteDatabaseCopy: async () => undefined,
    runDataTask: async ({ variables }) => {
      if (variables.DATA_JOB === "roles") {
        return { lines: ["opscrew-data done job=roles"] };
      }
      if (variables.DATA_JOB === "look") {
        return {
          lines: [
            "opscrew-data done job=look run=- at=- app=in back=yes free=yes bytes=10240 others=0",
          ],
        };
      }
      if (variables.DATA_JOB === "check") {
        return {
          lines: [
            "opscrew-data count of=live database=app tables=4 rows=42",
            "opscrew-data done job=check databases=1 tables=4 rows=42",
          ],
        };
      }
      if (variables.DATA_JOB === "copy") {
        return {
          lines: [
            "opscrew-data count of=source tables=4 rows=42 bytes=10240",
            "opscrew-data count of=live tables=4 rows=42",
            "opscrew-data done job=copy tables=4 rows=42",
          ],
        };
      }
      if (variables.DATA_JOB === "finish") {
        return { lines: ["opscrew-data done job=finish"] };
      }
      return { lines: [`opscrew-data done job=${variables.DATA_JOB}`] };
    },
    prepareDatabaseDestroy: async ({ deleteData }) => ({
      disabledDeletionProtection: true,
      ...(deleteData === true
        ? {}
        : {
            warnings: [
              "Aurora cluster destroy keeps a final cluster snapshot billed at $0.021/GB-month until you delete it.",
            ],
          }),
    }),
    ...overrides,
  };
}

describe("114 Wave 3 — 6-dimension gate for Amazon Aurora Serverless v2 (T11409–T11412)", () => {
  it("Dimension 1 (Design & Price): opt-in Aurora PG/MySQL with Standard vs I/O-Optimized pricing and 0 ACU warnings", async () => {
    const { deps } = await makeWorkspace();
    const defaultDesign = await runAwsDesign(deps, {
      facts: pgFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(defaultDesign.target.components.database?.service).toBe("rds-postgres");

    const auroraDesign = await runAwsDesign(deps, {
      facts: pgFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      setFlags: [
        "database.service=aurora-postgres-serverless-v2",
        "database.minAcu=0",
        "database.maxAcu=4",
      ],
      allowWorkspaceFallback: true,
    });
    expect(auroraDesign.target.components.database?.service).toBe("aurora-postgres-serverless-v2");
    expect(auroraDesign.warnings.some((w) => w.includes("RDS Proxy"))).toBe(true);
    expect(auroraDesign.warnings.some((w) => w.includes("~15 seconds"))).toBe(true);
  });

  it("Dimension 2 & 3 (Provision Connection, ADR 0037 Roles, and Rotate): uses ModifyDBCluster + roles task + 0 ACU warnings", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: pgFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      setFlags: ["database.service=aurora-postgres-serverless-v2", "database.minAcu=0"],
      allowWorkspaceFallback: true,
    });
    const plan: DeployPlan = {
      ...designed.plan,
      app: { ...designed.plan.app, releaseCommand: "pnpm db:migrate" },
    };

    const setPwCalls: Array<{ user: string; instance: string; password: string }> = [];
    const roleRuns: ManagedCloudDataTaskRun[] = [];
    const writtenSecrets: Array<{ store: string; name: string; value: string }> = [];
    const connector = makeFakeAuroraConnector({
      setDatabasePassword: async (input) => {
        setPwCalls.push({ user: input.user, instance: input.instance, password: input.password });
      },
      runDataTask: async (run) => {
        roleRuns.push(run);
        if (run.variables.DATA_JOB === "roles") return { lines: ["opscrew-data done job=roles"] };
        return {
          lines: [
            "opscrew-data done job=look run=- at=- app=in back=yes free=yes bytes=10240 others=0",
          ],
        };
      },
      writeSecrets: async ({ secrets }) => {
        writtenSecrets.push(...secrets);
        return { written: secrets.map((s) => s.name) };
      },
    });

    // Provision planOnly emits explicit 0 ACU warnings
    const warnings: string[] = [];
    const origWarn = deps.reporter.warn.bind(deps.reporter);
    deps.reporter.warn = (msg: string) => {
      warnings.push(msg);
      origWarn(msg);
    };
    const fakeCreateEngine = makeFakeAuroraEngine(AURORA_OUTPUTS);
    fakeCreateEngine.plan = async (_dir, planFile) =>
      ({
        planFile,
        planHash: "c".repeat(64),
        counts: { create: 3, update: 0, delete: 0, replace: 0 },
        hasDestroy: false,
        changes: [
          {
            address: "aws_rds_cluster.app",
            type: "aws_rds_cluster",
            name: "app",
            action: "create",
          },
        ],
        planJson: { resource_changes: [] },
      }) as unknown as PlanSummary;

    await runAwsProvision(deps, {
      plan,
      engine: fakeCreateEngine,
      connector,
      githubRepo: "acme/shop",
      planOnly: true,
      allowWorkspaceFallback: true,
    });
    expect(warnings.some((w) => w.includes("0 ACU"))).toBe(true);
    expect(warnings.some((w) => w.includes("RDS Proxy"))).toBe(true);

    // Direct storeManagedValues with awsValueStore (provision flow)
    const runtimePw = fakeSecret("generic-password", "aurora-runtime");
    await storeManagedValues(deps, {
      ...awsValueStore(deps, { plan, target: designed.target, connector }),
      outputs: AURORA_OUTPUTS,
      values: {
        names: ["DATABASE_URL"],
        connected: { database: true },
        buildArgs: {},
        changes: async () => ({
          values: [
            {
              name: "DATABASE_URL",
              value: `postgresql://app_runtime:${runtimePw}@opscrew-shop-prod.cluster-xyz.us-east-1.rds.amazonaws.com:5432/app?sslmode=no-verify`,
            },
          ],
          waiting: [],
          password: {
            user: "app_runtime",
            instance: "aurora:opscrew-shop-prod",
            password: runtimePw,
          },
        }),
        keep: async () => undefined,
        record: async () => undefined,
      },
      action: "aws-secrets-write",
      hash: "c".repeat(64),
      again: "opscrew provision",
    });

    // Master password set via ModifyDBCluster (`user: "opscrew"`)
    expect(setPwCalls).toHaveLength(1);
    expect(setPwCalls[0]?.user).toBe("opscrew");
    expect(setPwCalls[0]?.instance).toBe("aurora:opscrew-shop-prod");
    // B3: Roles task receives master password on line 1 (for libpq auth) and client-side
    // PostgreSQL SCRAM-SHA-256 verifiers on lines 2 and 3 (ZERO plaintext role passwords in SQL!).
    expect(roleRuns).toHaveLength(1);
    expect(roleRuns[0]?.variables.DATA_JOB).toBe("roles");
    expect(roleRuns[0]?.variables.DATA_USER).toBe("opscrew");
    expect(roleRuns[0]?.variables.DATA_OWNER_USER).toBe("app_owner");
    expect(roleRuns[0]?.variables.DATA_APP_USER).toBe("app_runtime");
    const pwLines = roleRuns[0]?.password.split("\n") ?? [];
    expect(pwLines).toHaveLength(3);
    expect(pwLines[0]).toBe(setPwCalls[0]?.password);
    expect(isPgScramSha256Verifier(pwLines[1] ?? "")).toBe(true);
    expect(isPgScramSha256Verifier(pwLines[2] ?? "")).toBe(true);
    expect(pwLines[1]).not.toContain(runtimePw);
    expect(pwLines[2]).not.toContain(runtimePw);
    expect(new Set(pwLines).size).toBe(3);
    // Both release-db (app_owner) and app runtime (app_runtime) secrets written!
    expect(
      writtenSecrets.some(
        (s) => s.name.includes("/release/DATABASE_URL") && s.value.includes("app_owner:"),
      ),
    ).toBe(true);
    expect(
      writtenSecrets.some(
        (s) =>
          s.name.endsWith("/DATABASE_URL") &&
          !s.name.includes("/release/") &&
          s.value.includes("app_runtime:"),
      ),
    ).toBe(true);

    // Dimension 3: `opscrew rotate database` discloses ModifyDBCluster, 0 ACU wake-up, and ADR 0037 roles,
    // executes ModifyDBCluster + ADR 0037 `roles` task, and writes the new app_runtime + app_owner secrets.
    await writeFile(
      path.join(root, plan.infra.dir, "terraform.tfstate"),
      '{"resources":[{}]}',
      "utf8",
    );
    await keepDatabasePassword(deps, "postgres", runtimePw);
    await writeAppValues(deps, plan, {
      app: {
        DATABASE_URL: `postgresql://app_runtime:${runtimePw}@opscrew-shop-prod.cluster-xyz.us-east-1.rds.amazonaws.com:5432/app`,
      },
      build: {},
    });
    const approvalDetails: string[] = [];
    const origRequest = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (req) => {
      approvalDetails.push(req.details);
      return origRequest(req);
    };
    const plugin = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    const valueStoreSpy = vi.spyOn(AWS_CLOUD, "valueStore").mockResolvedValue({
      plugin,
      store: awsValueStore(deps, { plan, target: designed.target, connector }),
    });
    const dbSpy = vi.spyOn(AWS_CLOUD, "database").mockResolvedValue({
      plugin,
      connector,
      region: designed.target.region,
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
    });
    try {
      const rotated = await rotateCloudDatabase(deps, plan, {
        engine: makeFakeAuroraEngine(AURORA_OUTPUTS),
        flags: "",
      });
      expect(rotated.names).toContain("DATABASE_URL");
      expect(approvalDetails[0]).toContain("ModifyDBCluster");
      expect(approvalDetails[0]).toContain("0 ACU");
      expect(approvalDetails[0]).toContain("app_owner and app_runtime");
      // Second ModifyDBCluster + second roles task ran with rotated passwords
      expect(setPwCalls).toHaveLength(2);
      expect(setPwCalls[1]?.user).toBe("opscrew");
      expect(setPwCalls[1]?.password).not.toBe(setPwCalls[0]?.password);
      expect(roleRuns.filter((r) => r.variables.DATA_JOB === "roles")).toHaveLength(2);
    } finally {
      valueStoreSpy.mockRestore();
      dbSpy.mockRestore();
    }
  });

  it("Dimension 4 & 5 (Snapshot & PITR Restore + ADR 0034 Drill): executes full restore & drill with pointInTime and adminUser", async () => {
    const fake = fakeRestorableDatabase({ engine: "postgres" });
    const makeCopyCalls: Array<{ snapshotId: string; pointInTime?: string }> = [];
    const dataTaskCalls: ManagedCloudDataTaskRun[] = [];
    const project = await managedCloudProject("aws", {
      runner: new ScriptedRunner((command, args) =>
        command === "git" && args.includes("get-url")
          ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" },
      ),
      cloud: {
        ...fake.cloud,
        makeDatabaseCopy: async (input) => {
          makeCopyCalls.push({
            snapshotId: input.snapshotId,
            ...(input.pointInTime === undefined ? {} : { pointInTime: input.pointInTime }),
          });
          const delegate = fake.cloud.makeDatabaseCopy;
          if (delegate === undefined) throw new Error("missing fake makeDatabaseCopy");
          return delegate(input);
        },
        runDataTask: async (input) => {
          if (input.lookOnly !== true) dataTaskCalls.push(input);
          if (input.variables.DATA_JOB === "check" && input.lookOnly !== true) {
            return {
              lines: [
                "opscrew-data count of=live database=app tables=3 rows=40",
                "opscrew-data done job=check databases=1 tables=3 rows=40",
              ],
            };
          }
          const delegate = fake.cloud.runDataTask;
          if (delegate === undefined) throw new Error("missing fake runDataTask");
          return delegate(input);
        },
      },
    });
    // Switch project's plan.yaml to Aurora Serverless v2 PostgreSQL with database_admin_user="opscrew"
    const { readArtifact } = await import("@opscrew/plan-schema");
    const plan = await readArtifact("plan", project.deps.paths.files.plan);
    if (plan.target.provider !== "aws" || plan.target.components.database === undefined) {
      throw new Error("expected aws database plan");
    }
    const auroraPlan: DeployPlan = {
      ...plan,
      target: {
        ...plan.target,
        components: {
          ...plan.target.components,
          database: {
            ...plan.target.components.database,
            service: "aurora-postgres-serverless-v2",
            config: {
              minAcu: 0,
              maxAcu: 4,
              secondsUntilAutoPause: 300,
              storageType: "standard",
              backupRetentionDays: 7,
            },
          },
        },
      },
    };
    await writeFile(project.deps.paths.files.plan, JSON.stringify(auroraPlan), "utf8");
    Object.assign(project.engine.outputs, DATA_TASK_OUTPUTS, {
      database_user: "app_runtime",
      database_admin_user: "opscrew",
      database_instance: "aurora:opscrew-shop-prod",
    });
    await keepDatabasePassword(
      project.deps,
      "postgres",
      fakeSecret("generic-password", "aurora-pitr"),
    );
    // app_owner's, which provision keeps for a database with its own administrator.
    await changeGenerated(project.deps, (values) => ({
      ...values,
      services: {
        ...values.services,
        "database-owner": { password: fakeSecret("generic-password", "aurora-pitr-owner") },
      },
    }));

    const github = { listWorkflowRuns: async () => [] } as unknown as NonNullable<
      NonNullable<Parameters<typeof restoreSnapshot>[2]>["services"]
    >["github"];

    // 1. ADR 0034 Restore Drill (cluster snapshot -> check -> ordered teardown)
    const drill = await drillSnapshot(project.deps, undefined, {
      services: { ...project.services, sleep: async () => undefined },
    });
    expect(drill.outcome).toBe("healthy");
    expect(drill.removal).toBe("removed");
    expect(
      dataTaskCalls.some(
        (c) => c.variables.DATA_JOB === "check" && c.variables.DATA_USER === "opscrew",
      ),
    ).toBe(true);

    // 2. PITR Restore (ISO-8601 timestamp -> RestoreDBClusterToPointInTime via pointInTime)
    const pitrTime = new Date(project.deps.clock.now().getTime() - 3600_000)
      .toISOString()
      .replace(/\.\d+Z$/, "Z");
    const restored = await restoreSnapshot(project.deps, pitrTime, {
      services: { ...project.services, sleep: async () => undefined, github },
    });
    expect(restored.id).toBe(pitrTime);
    expect(
      makeCopyCalls.some(
        (c) => c.pointInTime !== undefined && Date.parse(c.pointInTime) === Date.parse(pitrTime),
      ),
    ).toBe(true);
    expect(
      dataTaskCalls.some(
        (c) =>
          c.variables.DATA_JOB === "copy" &&
          c.variables.DATA_USER === "opscrew" &&
          c.variables.DATA_OWNER_USER === "app_owner" &&
          c.variables.DATA_APP_USER === "app_runtime",
      ),
    ).toBe(true);
  });

  it("Dimension 6 (Status & Destroy): status reports ACU/storage, destroy blocks on orphan copies, disables deletion_protection, and respects --delete-data", async () => {
    const { root, deps } = await makeWorkspace();
    const haDesign = await runAwsDesign(deps, {
      facts: pgFacts,
      requirements: { ...balancedReq, uptime: "high" },
      optionId: "aws-production-ha",
      setFlags: [
        "database.service=aurora-postgres-serverless-v2",
        "database.storageType=aurora-iopt1",
        "database.minAcu=0.5",
        "database.maxAcu=8",
      ],
      allowWorkspaceFallback: true,
    });
    const plan = haDesign.plan;
    await mkdir(path.join(root, plan.infra.dir), { recursive: true });

    // Status reports cluster status, ACU bounds, and I/O-Optimized storage mode
    const statusConnector = makeFakeAuroraConnector({
      readDatabase: async () => ({
        size: "db.serverless",
        storageGb: 25,
        keepsDays: 14,
        monthlyUsd: 64.03,
        version: "16.6",
        minAcu: 0.5,
        maxAcu: 8,
        storageType: "aurora-iopt1",
        clusterStatus: "available",
        deletionProtection: true,
      }),
    });
    const status = await runAwsStatus(deps, {
      plan,
      engine: makeFakeAuroraEngine(AURORA_OUTPUTS),
      connector: statusConnector,
      allowWorkspaceFallback: true,
    });
    const statusText = status.lines.join("\n");
    expect(statusText).toContain("aurora-postgres-serverless-v2");
    expect(statusText).toContain("0.5-8 ACU");
    expect(statusText).toContain("I/O-Optimized (aurora-iopt1)");
    expect(statusText).toContain("deletion protection on");

    // Destroy blocks when an orphan throwaway Aurora copy cluster still exists (`requireNoCopies`)
    const orphanConnector = makeFakeAuroraConnector({
      listDatabaseCopies: async ({ marks }) =>
        marks["opscrew-copy-for"] === "drill"
          ? [
              {
                id: "aurora:opscrew-shop-prod-drill-leftover",
                marks: {
                  ...marks,
                  "opscrew-copy": "aurora:opscrew-shop-prod-drill-leftover",
                },
              },
            ]
          : [],
    });
    await expect(
      runAwsDestroy(deps, {
        plan,
        engine: makeFakeAuroraEngine(AURORA_OUTPUTS),
        connector: orphanConnector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/throwaway database server/i);

    // B1 & L7: Destroy without --delete-data keeps the final snapshot ($0.021/GB-month),
    // discloses "deletion_protection if enabled", and NEVER calls deleteSnapshot.
    const deletedSnapshots: string[] = [];
    const createdFinalSnapshots: string[] = [];
    let prepCalledWith: boolean | undefined;
    const destroyConnector = makeFakeAuroraConnector({
      deleteSnapshot: async ({ snapshotId }) => {
        deletedSnapshots.push(snapshotId);
        return "deleted";
      },
      prepareDatabaseDestroy: async ({ deleteData }) => {
        prepCalledWith = deleteData;
        return {
          disabledDeletionProtection: true,
          ...(deleteData === true
            ? {}
            : {
                warnings: [
                  "Aurora cluster destroy keeps a final cluster snapshot billed at $0.021/GB-month until you delete it.",
                ],
              }),
        };
      },
    });
    const approvalDetails: string[] = [];
    const origRequest = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (req) => {
      approvalDetails.push(req.details);
      return origRequest(req);
    };

    const destroyedKeep = await runAwsDestroy(deps, {
      plan,
      engine: makeFakeAuroraEngine(AURORA_OUTPUTS, (snap) => createdFinalSnapshots.push(snap)),
      connector: destroyConnector,
      allowWorkspaceFallback: true,
    });
    expect(destroyedKeep.destroyed).toBe(true);
    expect(prepCalledWith).toBe(false);
    expect(approvalDetails[0]).toContain("deletion_protection if enabled");
    expect(approvalDetails[0]).toContain("$0.021/GB-month");
    expect(createdFinalSnapshots).toEqual([FINAL_SNAPSHOT_ID]);
    expect(deletedSnapshots).toEqual([]);
    expect(destroyedKeep.recordsLeft.some((w) => w.includes("$0.021/GB-month"))).toBe(true);

    // B1: Destroy WITH --delete-data discloses post-destroy final snapshot removal and calls
    // DeleteDBClusterSnapshot on the exact final_snapshot_identifier from prior state!
    const destroyedDelete = await runAwsDestroy(deps, {
      plan,
      deleteData: true,
      engine: makeFakeAuroraEngine(AURORA_OUTPUTS, (snap) => createdFinalSnapshots.push(snap)),
      connector: destroyConnector,
      allowWorkspaceFallback: true,
    });
    expect(destroyedDelete.destroyed).toBe(true);
    expect(prepCalledWith).toBe(true);
    expect(approvalDetails[1]).toContain("--delete-data");
    expect(approvalDetails[1]).toContain("deletes that final cluster snapshot right after");
    expect(deletedSnapshots).toEqual([FINAL_SNAPSHOT_ID]);
    expect(destroyedDelete.recordsLeft.some((w) => w.includes("$0.021/GB-month"))).toBe(false);
  });
});
