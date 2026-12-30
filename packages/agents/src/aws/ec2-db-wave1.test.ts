/**
 * Wave 1 6-dimension end-to-end gate tests in `@opscrew/agents` (Feature 114, T11402–T11404,
 * plus Round 1 fixes B1, B6, B8, L2, L5, L8).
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
import { dataTask } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  RequirementsSchema,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keepDatabasePassword, storeManagedValues } from "../provision/managed-values";
import { requireEnoughCopyMemory } from "../snapshot/cloud-drill";
import { restoreSnapshot } from "../snapshot/restore";
import {
  createTestPhaseDeps,
  DATA_TASK_OUTPUTS,
  fakeRestorableDatabase,
  managedCloudProject,
  ScriptedRunner,
} from "../testing";
import { readAppValues, writeAppValues } from "../values/record";
import { AWS_CLOUD } from "./cloud";
import { runAwsDesign } from "./design";
import { loadAwsPlugin } from "./loader";
import { runAwsDestroy, runAwsSnapshotList, runAwsStatus } from "./operations";
import { awsValueStore, grownEc2DbVolumeTexts, runAwsProvision } from "./provision";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspace() {
  const root = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "ec2-db-w1-"));
  cleanupDirs.push(root);
  await mkdir(path.join(root, "infra"), { recursive: true });
  const deps = await createTestPhaseDeps({ root });
  return { root, deps };
}

function makeFakeEngine(outputs: Record<string, unknown>, onApply?: () => void): IacEngine {
  return {
    name: "tofu",
    init: async () => undefined,
    validate: async () => ({ valid: true, diagnostics: [] }),
    plan: async (_dir: string, planFile: string) =>
      ({
        planFile,
        planHash: "a".repeat(64),
        counts: { create: 0, update: 0, delete: 3, replace: 0 },
        hasDestroy: true,
        changes: [
          { address: "aws_instance.db", type: "aws_instance", name: "db", action: "delete" },
          { address: "aws_ebs_volume.db", type: "aws_ebs_volume", name: "db", action: "delete" },
          {
            address: "aws_dlm_lifecycle_policy.db",
            type: "aws_dlm_lifecycle_policy",
            name: "db",
            action: "delete",
          },
        ],
        planJson: { resource_changes: [] },
      }) as unknown as PlanSummary,
    apply: async () => {
      onApply?.();
      return {
        ok: true,
        outputs,
        rawOutput: "",
        durationMs: 10,
      } as unknown as IacApplyResult;
    },
    output: async () => outputs,
    stateResources: async () => ["aws_instance.db", "aws_ebs_volume.db"],
  } as unknown as IacEngine;
}

const baseFacts: ProjectFacts = {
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

const haRequirements: Requirements = RequirementsSchema.parse({
  schemaVersion: 1,
  answeredAt: "2026-12-27T12:00:00.000Z",
  expectedMonthlyUsers: "1k-10k",
  budgetMonthly: { amount: 200, currency: "USD" },
  provider: "aws",
  region: "us-east",
  uptime: "high",
  dataCriticality: "important",
  dnsProvider: "none",
});

function makeFakeConnector(overrides: Partial<ManagedCloudConnector> = {}): ManagedCloudConnector {
  return {
    verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
    readStatus: async ({ region, computeKind }) => ({
      region,
      healthy: true,
      compute: { kind: computeKind, status: "ACTIVE", runningCount: 2, desiredCount: 2 },
      services: [],
    }),
    readLogs: async () => [],
    writeSecrets: async ({ secrets }) => ({ written: secrets.map((s) => s.name) }),
    listSnapshots: async () => [],
    takeSnapshot: async ({ service, snapshotId }) => ({
      id: snapshotId,
      service,
      engine: "postgres",
      createdAt: "2026-12-27T00:00:00Z",
      status: "available",
    }),
    listDatabaseCopies: async () => [],
    readDatabase: async ({ instance }) => ({
      size: "t4g.micro",
      storageGb: 20,
      keepsDays: 7,
      monthlyUsd: 8.62,
      placement: "dedicated",
      instanceId: instance.split(":")[1] ?? "i-0db1234",
      volumeId: instance.split(":")[2] ?? "vol-0live1234",
      freeMemoryMb: 512,
      requiredCopyMemoryMb: 384,
    }),
    ...overrides,
  };
}

describe("114 Wave 1 — Agent integration & 6-dimension gate (T11404, B1, B6, B8, L2, L5, L8)", () => {
  it("designs dedicated EC2+EBS behind NAT Gateway, refuses colocated on ec2-compose (B1), and reports all-in price", async () => {
    const { deps } = await makeWorkspace();
    const dedicated = await runAwsDesign(deps, {
      facts: baseFacts,
      requirements: haRequirements,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });
    expect(dedicated.target.components.database?.service).toBe("ec2-ebs-postgres");
    expect(dedicated.target.components.database?.config.placement).toBe("dedicated");
    expect(dedicated.plan.cost.monthly.amount).toBeGreaterThan(0);

    await expect(
      runAwsDesign(deps, {
        facts: baseFacts,
        requirements: RequirementsSchema.parse({
          ...haRequirements,
          uptime: "standard",
        }),
        optionId: "aws-lean",
        setFlags: ["database.service=ec2-ebs-postgres"],
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/not supported yet/i);
  });

  it("B8 + R3: awsValueStore sets app_owner password always, writes release-db secret only when app.releaseCommand is set", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: baseFacts,
      requirements: haRequirements,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });
    const planWithRelease: DeployPlan = {
      ...designed.plan,
      app: { ...designed.plan.app, releaseCommand: "pnpm db:migrate" },
    };
    const planWithoutRelease: DeployPlan = {
      ...designed.plan,
      app: { ...designed.plan.app, releaseCommand: undefined },
    };

    const setPwCalls: Array<{ user: string; password: string; instance: string }> = [];
    const secretWrites: Array<{ store: string; name: string; value: string }> = [];
    const connector = makeFakeConnector({
      setDatabasePassword: async (input) => {
        setPwCalls.push({ user: input.user, password: input.password, instance: input.instance });
      },
      writeSecrets: async ({ secrets }) => {
        secretWrites.push(...secrets);
        return { written: secrets.map((s) => s.name) };
      },
    });

    const outputs = {
      database_host: "10.0.10.5",
      database_port: "5432",
      database_name: "app",
      database_user: "app_runtime",
      database_instance: "ec2-ebs:i-0db1234:vol-0live1234",
    };
    const runtimePw = ["Synthetic", "Runtime", "Pw123"].join("-");
    const valuesInput = {
      names: ["DATABASE_URL"],
      buildArgs: {},
      connected: { database: true },
      changes: async () => ({
        values: [
          {
            name: "DATABASE_URL",
            value: `postgresql://app_runtime:${runtimePw}@10.0.10.5:5432/app?sslmode=require`,
          },
        ],
        waiting: [],
        password: {
          user: "app_runtime",
          instance: "ec2-ebs:i-0db1234:vol-0live1234",
          password: runtimePw,
        },
      }),
      keep: async () => undefined,
      record: async () => undefined,
    };

    // 1. With app.releaseCommand: sets BOTH app_runtime and app_owner AND writes release-db secret.
    await storeManagedValues(deps, {
      ...awsValueStore(deps, {
        plan: planWithRelease,
        target: designed.target,
        connector,
      }),
      outputs,
      hash: "h".repeat(64),
      action: "aws-secrets-write",
      again: "opscrew provision",
      values: valuesInput,
    });

    expect(setPwCalls.map((c) => c.user)).toEqual(["app_runtime", "app_owner"]);
    const ownerPw1 = setPwCalls.find((c) => c.user === "app_owner")?.password ?? "";
    expect(ownerPw1).not.toBe("");
    expect(ownerPw1).not.toBe(runtimePw);

    const releaseWrite = secretWrites.find((w) => w.name.includes("release"));
    expect(releaseWrite).toBeDefined();
    expect(releaseWrite?.value).toContain(`postgresql://app_owner:${ownerPw1}@10.0.10.5:5432/app`);
    const appWrite = secretWrites.find((w) => !w.name.includes("release"));
    expect(appWrite?.value).toContain(`app_runtime:${runtimePw}`);
    expect(appWrite?.value).not.toContain("app_owner");

    // 2. R3: Without app.releaseCommand: still sets app_owner password, writes NO release-db secret.
    setPwCalls.length = 0;
    secretWrites.length = 0;
    const noReleaseStore = awsValueStore(deps, {
      plan: planWithoutRelease,
      target: designed.target,
      connector,
    });
    await storeManagedValues(deps, {
      ...noReleaseStore,
      outputs,
      hash: "h".repeat(64),
      action: "aws-secrets-write",
      again: "opscrew provision",
      values: valuesInput,
    });
    expect(setPwCalls.map((c) => c.user)).toEqual(["app_runtime", "app_owner"]);
    expect(secretWrites.some((w) => w.name.includes("release"))).toBe(false);

    // Rotation without releaseCommand also succeeds without writing a release secret.
    setPwCalls.length = 0;
    secretWrites.length = 0;
    await noReleaseStore.syncOwnerLogin?.({
      instance: "ec2-ebs:i-0db1234:vol-0live1234",
      runtimePassword: runtimePw,
      outputs,
      hash: "h".repeat(64),
      rotate: true,
    });
    expect(setPwCalls.map((c) => c.user)).toEqual(["app_owner"]);
    expect(secretWrites).toEqual([]);
  });

  it("status shows DB instance, EBS volume, and DLM daily snapshots; L5 snapshot list requires known database_instance", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: baseFacts,
      requirements: haRequirements,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });
    const infraDir = path.join(root, designed.plan.infra.dir);
    await mkdir(infraDir, { recursive: true });
    await writeFile(path.join(infraDir, "terraform.tfstate"), "{}", "utf8");

    const outputs = { database_instance: "ec2-ebs:i-0db1234:vol-0live1234" };
    const engine = makeFakeEngine(outputs);
    let capturedPrefix = "";
    const connector = makeFakeConnector({
      listSnapshots: async ({ identifierPrefix }) => {
        capturedPrefix = identifierPrefix;
        return [];
      },
    });

    const status = await runAwsStatus(deps, {
      plan: designed.plan,
      engine,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(status.lines.join("\n")).toMatch(
      /Database \(ec2-ebs-postgres\): instance i-0db1234 \(t4g\.micro\), EBS volume vol-0live1234 \(20 GiB gp3, encrypted\), DLM daily snapshots: enabled \(retain 7 days\)\./,
    );
    // What AWS has, not what the plan says.
    const backups = async (facts: object) => {
      const { lines } = await runAwsStatus(deps, {
        ...{ plan: designed.plan, engine, allowWorkspaceFallback: true },
        connector: makeFakeConnector({
          readDatabase: async () => ({ size: "t4g.micro", storageGb: 20, ...facts }),
        }),
      });
      return lines.find((line) => line.startsWith("Database (")) ?? "";
    };
    expect(await backups({ keepsDays: 30 })).toContain(
      "enabled (retain 30 days; the plan says 7, which `opscrew provision` sets)",
    );
    expect(await backups({ keepsDays: 7, backupsStopped: true })).toContain(
      "stopped at AWS: none is taken, and none is deleted",
    );
    const unread = await backups({ backupsUnread: "no right to dlm:GetLifecyclePolicies" });
    expect(unread).toContain("couldn't be read: no right to dlm:GetLifecyclePolicies");
    expect(unread).not.toMatch(/\d days/);
    const down = await runAwsStatus(deps, {
      ...{ plan: designed.plan, engine, allowWorkspaceFallback: true },
      connector: makeFakeConnector({
        readDatabase: async () => {
          throw new Error("AWS is away.");
        },
      }),
    });
    expect(down.lines.join("\n")).toMatch(/OpsCrew couldn't read it: AWS is away\. The plan asks/);

    await runAwsSnapshotList(deps, {
      plan: designed.plan,
      engine,
      connector,
      allowWorkspaceFallback: true,
    });
    expect(capturedPrefix).toBe("ec2-ebs:i-0db1234:vol-0live1234");

    await runAwsSnapshotList(deps, {
      plan: designed.plan,
      engine: makeFakeEngine({}),
      connector,
      allowWorkspaceFallback: true,
    });
    expect(capturedPrefix).toBe("");
  });

  it("B6 + L8: destroy fails closed if database_instance is missing or final snapshot fails, keeping local DB login intact", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: baseFacts,
      requirements: haRequirements,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });
    const infraDir = path.join(root, designed.plan.infra.dir);
    await mkdir(infraDir, { recursive: true });
    await writeFile(path.join(infraDir, "terraform.tfstate"), "{}", "utf8");

    let applied = false;
    await expect(
      runAwsDestroy(deps, {
        plan: designed.plan as DeployPlan,
        engine: makeFakeEngine({}, () => {
          applied = true;
        }),
        connector: makeFakeConnector(),
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/database_instance/i);
    expect(applied).toBe(false);

    await writeAppValues(deps, designed.plan, {
      app: { DATABASE_URL: "postgresql://app_runtime:keptpw@10.0.10.5:5432/app" },
      build: {},
    });
    const outputs = { database_instance: "ec2-ebs:i-0db1234:vol-0live1234" };
    await expect(
      runAwsDestroy(deps, {
        plan: designed.plan as DeployPlan,
        engine: makeFakeEngine(outputs),
        connector: makeFakeConnector({
          prepareDatabaseDestroy: async () => {
            throw new Error("snapshot failed");
          },
        }),
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/snapshot failed/i);
    const stillRecorded = await readAppValues(deps);
    expect(stillRecorded?.app.DATABASE_URL).toContain("keptpw");
  });

  it("L2: requireEnoughCopyMemory refuses when freeMemoryMb is unreadable OR below threshold", () => {
    expect(() =>
      requireEnoughCopyMemory({
        size: "t4g.micro",
        storageGb: 20,
        keepsDays: 7,
        instanceId: "i-0db1234",
        requiredCopyMemoryMb: 384,
      }),
    ).toThrow(/Could not read free memory/i);

    expect(() =>
      requireEnoughCopyMemory({
        size: "t4g.micro",
        storageGb: 20,
        keepsDays: 7,
        instanceId: "i-0db1234",
        freeMemoryMb: 128,
        requiredCopyMemoryMb: 384,
      }),
    ).toThrow(/Not enough free memory.*128 MiB free.*384 MiB/i);
  });

  it("R2: cloud-restore forwards copy id and instance onto job.source so runDataTask receives DATA_COPY_ID and DATA_COPY_INSTANCE", async () => {
    // Load the real workspace AWS provider plugin before managedCloudProject installs its fake plugin.
    const { deps: freshDeps } = await makeWorkspace();
    const awsPlugin = await loadAwsPlugin(freshDeps, { allowWorkspaceFallback: true });
    const fake = fakeRestorableDatabase({ engine: "postgres" });
    const copyTaskRuns: ManagedCloudDataTaskRun[] = [];
    const programs = new Set<string | undefined>();
    const ec2Task = {
      ...{ mode: "ec2-ebs", instance_id: "i-0db1234", volume_id: "vol-0live1234" },
      ...{ engine: "postgres", service: "ec2-ebs-postgres" },
    };
    const project = await managedCloudProject("aws", {
      runner: new ScriptedRunner((command, args) =>
        command === "git" && args.includes("get-url")
          ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" },
      ),
      cloud: {
        ...fake.cloud,
        runDataTask: async (input) => {
          if (input.lookOnly !== true) programs.add(input.program);
          if (input.variables.DATA_JOB === "copy" && input.lookOnly !== true) {
            copyTaskRuns.push(input);
          }
          const delegate = fake.cloud.runDataTask;
          if (delegate === undefined) throw new Error("missing fake runDataTask");
          return delegate(input);
        },
      },
    });
    Object.assign(project.engine.outputs, DATA_TASK_OUTPUTS, { data_task: ec2Task });
    await keepDatabasePassword(
      project.deps,
      "postgres",
      ["Synthetic", "Restore", "Pw456"].join("-"),
    );

    const github = { listWorkflowRuns: async () => [] } as unknown as NonNullable<
      NonNullable<Parameters<typeof restoreSnapshot>[2]>["services"]
    >["github"];
    const result = await restoreSnapshot(project.deps, "backup-1", {
      services: { ...project.services, sleep: async () => undefined, github },
    });
    expect(result.id).toBe("backup-1");
    expect(copyTaskRuns.length).toBeGreaterThanOrEqual(1);
    const copyVars = copyTaskRuns[0]?.variables;
    expect(copyVars?.DATA_COPY_ID).toMatch(/^opscrew-.*-restore-/);
    expect(copyVars?.DATA_COPY_INSTANCE).toBeTruthy();
    // The database's machine runs the same program as every other cloud's data task.
    expect([...programs]).toEqual([dataTask("postgres", { roles: true }).script]);

    // Feed the exact copy task input produced by cloud-restore into the real AWS provider connector
    // (runEc2DbDataTask) to prove DATA_COPY_ID reaches SSM with `label=opscrew-copy=<id>`.
    const ssmCommands: string[] = [];
    const awsConn = awsPlugin.createConnector({
      env: {
        AWS_ACCESS_KEY_ID: "TESTACCESSKEY0000001",
        AWS_SECRET_ACCESS_KEY: fakeSecret("generic-password", "r2-aws-secret"),
      },
      fetch: async (_url, init) => {
        const target = new Headers(init?.headers).get("x-amz-target") ?? "";
        const body = typeof init?.body === "string" ? init.body : "";
        if (target === "AmazonSSM.SendCommand") {
          const parsed = JSON.parse(body) as { Parameters?: { commands?: string[] } };
          ssmCommands.push(...(parsed.Parameters?.commands ?? []));
          return new Response(JSON.stringify({ Command: { CommandId: "cmd-r2-test" } }), {
            status: 200,
          });
        }
        if (target === "AmazonSSM.GetCommandInvocation") {
          return new Response(
            JSON.stringify({
              Status: "Success",
              ResponseCode: 0,
              StandardOutputContent:
                "opscrew-data count of=source tables=1 rows=3\nopscrew-data done tables=1 rows=3\n",
              StandardErrorContent: "",
            }),
            { status: 200 },
          );
        }
        return new Response(
          `<DescribeVolumesResponse><volumeSet><item><volumeId>vol-0live1234</volumeId><tagSet><item><key>OpsCrewDbEngine</key><value>ec2-ebs-postgres</value></item></tagSet></item></volumeSet></DescribeVolumesResponse>`,
          { status: 200 },
        );
      },
      redactor: freshDeps.redactor,
      maxPollAttempts: 3,
    });
    const copyRun = copyTaskRuns[0];
    expect(copyRun).toBeDefined();
    if (copyRun !== undefined && awsConn.runDataTask !== undefined) {
      const end = await awsConn.runDataTask({
        ...copyRun,
        task: ec2Task,
      });
      expect(end).toEqual({
        lines: [
          "opscrew-data count of=source tables=1 rows=3",
          "opscrew-data done tables=1 rows=3",
        ],
      });
      expect(ssmCommands.join("\n")).toContain(`label=opscrew-copy=${copyVars?.DATA_COPY_ID}`);
    }
  });

  it("R4: AWS_CLOUD.snapshotList and AWS_CLOUD.database resolve database_instance with and without an explicit engine", async () => {
    const { root, deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: baseFacts,
      requirements: haRequirements,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });
    const infraDir = path.join(root, designed.plan.infra.dir);
    await mkdir(infraDir, { recursive: true });
    await writeFile(path.join(infraDir, "terraform.tfstate"), '{"version":4}', "utf8");

    const expectedInstance = "ec2-ebs:i-0db9876:vol-0live9876";
    // 1. With engine explicitly passed through AWS_CLOUD.database:
    const engine = makeFakeEngine({ database_instance: expectedInstance });
    const dbWithEngine = await AWS_CLOUD.database(deps, { plan: designed.plan, engine });
    expect(dbWithEngine.instance).toBe(expectedInstance);

    // 2. Without passing engine (CLI path): readManagedAddress falls back to chooseEngine + tofu output -json.
    const cliDeps = await createTestPhaseDeps({
      root,
      env: { OPSCREW_TOFU_BIN: process.execPath },
      runner: new ScriptedRunner((_cmd, args) => {
        if (args.includes("version")) {
          return { exitCode: 0, stdout: '{"terraform_version":"1.13.1"}\n', stderr: "" };
        }
        if (args.includes("output") && args.includes("-json")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              database_instance: { value: expectedInstance, type: "string", sensitive: false },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    });
    const dbFromCli = await AWS_CLOUD.database(cliDeps, { plan: designed.plan });
    expect(dbFromCli.instance).toBe(expectedInstance);
  });

  it("R5: growing aws_ebs_volume.db warns after apply that reboot or resize2fs is needed to claim the new space", async () => {
    const growPlanSummary: Pick<PlanSummary, "changes" | "planJson"> = {
      changes: [
        {
          address: "aws_ebs_volume.db",
          type: "aws_ebs_volume",
          name: "db",
          provider: "aws",
          action: "update",
        },
      ],
      planJson: {
        resource_changes: [
          {
            address: "aws_ebs_volume.db",
            type: "aws_ebs_volume",
            change: { before: { size: 20 }, after: { size: 40 } },
          },
        ],
      },
    };
    const warnings = grownEc2DbVolumeTexts(growPlanSummary, {
      database_instance: "ec2-ebs:i-0db1234:vol-0abcd1234",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/grew from 20 GiB to 40 GiB/i);
    expect(warnings[0]).toMatch(/Reboot the database server.*resize2fs/i);
    expect(warnings[0]).toContain(
      "sudo resize2fs /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0abcd1234",
    );

    // End-to-end through runAwsProvision: reporter.warn receives the post-apply resize2fs guidance.
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: baseFacts,
      requirements: haRequirements,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });
    const warnSpy = vi.spyOn(deps.reporter, "warn");
    const growEngine: IacEngine = {
      name: "tofu",
      init: async () => undefined,
      validate: async () => ({ valid: true, diagnostics: [] }),
      plan: async (_dir: string, planFile: string) =>
        ({
          planFile,
          planHash: "b".repeat(64),
          counts: { create: 0, update: 1, delete: 0, replace: 0 },
          hasDestroy: false,
          changes: growPlanSummary.changes,
          planJson: {
            planned_values: { root_module: { resources: [] } },
            configuration: { root_module: { resources: [] } },
            resource_changes: (growPlanSummary.planJson as { resource_changes: unknown[] })
              .resource_changes,
          },
        }) as unknown as PlanSummary,
      apply: async () =>
        ({
          ok: true,
          outputs: {
            app_endpoint: "https://shop.example.com",
            database_instance: "ec2-ebs:i-0db1234:vol-0abcd1234",
            database_host: "10.0.10.5",
            database_port: "5432",
            database_name: "app",
            database_user: "app_runtime",
          },
          rawOutput: "",
          durationMs: 10,
        }) as unknown as IacApplyResult,
      output: async () => ({
        database_instance: "ec2-ebs:i-0db1234:vol-0abcd1234",
      }),
      stateResources: async () => ["aws_instance.db", "aws_ebs_volume.db"],
    } as unknown as IacEngine;

    await runAwsProvision(deps, {
      plan: designed.plan,
      engine: growEngine,
      githubRepo: "acme/shop",
      connector: makeFakeConnector({
        setDatabasePassword: async () => undefined,
      }),
      allowWorkspaceFallback: true,
    });
    expect(
      warnSpy.mock.calls.some(
        ([msg]) =>
          typeof msg === "string" &&
          msg.includes("grew from 20 GiB to 40 GiB") &&
          msg.includes("resize2fs /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0abcd1234"),
      ),
    ).toBe(true);
  });
});
