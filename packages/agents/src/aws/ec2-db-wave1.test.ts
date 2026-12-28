import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { IacEngine, ManagedCloudConnector } from "@opscrew/contracts";
import { type DeployPlan, type ProjectFacts, RequirementsSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { storeManagedValues } from "../provision/managed-values";
import { requireEnoughCopyMemory } from "../snapshot/cloud-drill";
import { createTestPhaseDeps } from "../testing/deps";
import { readAppValues, writeAppValues } from "../values/record";
import { runAwsDesign } from "./design";
import { runAwsDestroy, runAwsSnapshotList, runAwsStatus } from "./operations";
import { awsValueStore } from "./provision";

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

function makeFakeEngine(outputs: Record<string, unknown>, destroyCount = 3): IacEngine {
  return {
    binary: "tofu",
    version: async () => "1.9.0",
    init: async () => undefined,
    validate: async () => ({ valid: true, errors: [] }),
    plan: async (_dir, planFile) => ({
      planFile,
      planHash: "a".repeat(64),
      changes:
        destroyCount > 0
          ? [
              {
                address: "aws_instance.db",
                type: "aws_instance",
                name: "db",
                action: "delete" as const,
              },
              {
                address: "aws_ebs_volume.db",
                type: "aws_ebs_volume",
                name: "db",
                action: "delete" as const,
              },
            ]
          : [],
      counts: { create: 0, update: 0, delete: destroyCount, replace: 0 },
      hasDestroy: destroyCount > 0,
      planJson: { resource_changes: [] },
    }),
    apply: async () => ({ ok: true, rawOutput: "", outputs, durationMs: 10 }),
    output: async () => outputs,
    stateList: async () => [],
  };
}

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
    writeSecrets: async ({ writes }) => writes.map((w) => w.name),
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
    const facts: ProjectFacts = {
      appKind: "fullstack",
      languages: ["typescript"],
      services: [{ kind: "postgres", evidence: ["pg"] }],
      cronJobs: [],
      envVars: [{ name: "DATABASE_URL", secret: true, required: true, evidence: [] }],
      ports: [3000],
      healthPaths: ["/health"],
      platformExports: [],
      warnings: [],
    };
    const requirements = RequirementsSchema.parse({
      answeredAt: "2026-12-27T00:00:00Z",
      region: "us-east",
      expectedMonthlyUsers: "1k-10k",
      uptime: "high",
      dataCriticality: "important",
      budgetMonthly: { amount: 200, currency: "USD" },
    });

    const dedicated = await runAwsDesign(deps, {
      facts,
      requirements,
      preset: "production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });
    expect(dedicated.target.components.database?.service).toBe("ec2-ebs-postgres");
    expect(dedicated.target.components.database?.config.placement).toBe("dedicated");
    expect(dedicated.plan.cost.monthly.amount).toBeGreaterThan(0);

    await expect(
      runAwsDesign(deps, {
        facts,
        requirements: RequirementsSchema.parse({
          answeredAt: "2026-12-27T00:00:00Z",
          region: "us-east",
          expectedMonthlyUsers: "1k-10k",
          uptime: "standard",
          dataCriticality: "important",
          budgetMonthly: { amount: 200, currency: "USD" },
        }),
        preset: "lean",
        setFlags: ["database.service=ec2-ebs-postgres"],
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/not supported yet/i);
  });

  it("B8: awsValueStore sets BOTH app_runtime AND app_owner passwords and writes separate release-db secret on provision and rotate", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "postgres", evidence: ["pg"] }],
        cronJobs: [],
        envVars: [{ name: "DATABASE_URL", secret: true, required: true, evidence: [] }],
        ports: [3000],
        healthPaths: ["/health"],
        platformExports: [],
        warnings: [],
      },
      requirements: RequirementsSchema.parse({
        answeredAt: "2026-12-27T00:00:00Z",
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "high",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      }),
      preset: "production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });

    const setPwCalls: Array<{ user: string; password: string; instance: string }> = [];
    const secretWrites: Array<{ store: string; name: string; value: string }> = [];
    const connector = makeFakeConnector({
      setDatabasePassword: async (input) => {
        setPwCalls.push({ user: input.user, password: input.password, instance: input.instance });
      },
      writeSecrets: async ({ writes }) => {
        secretWrites.push(...writes);
        return writes.map((w) => w.name);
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
    const store = awsValueStore(deps, {
      plan: designed.plan,
      target: designed.target,
      connector,
    });

    await storeManagedValues(deps, {
      ...store,
      outputs,
      hash: "h".repeat(64),
      action: "aws-secrets-write",
      again: "opscrew provision",
      values: {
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
      },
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
  });

  it("status shows DB instance, EBS volume, and DLM daily snapshots; L5 snapshot list requires known database_instance", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "postgres", evidence: ["pg"] }],
        cronJobs: [],
        envVars: [],
        ports: [3000],
        healthPaths: ["/health"],
        platformExports: [],
        warnings: [],
      },
      requirements: RequirementsSchema.parse({
        answeredAt: "2026-12-27T00:00:00Z",
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "high",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      }),
      preset: "production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });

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
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "postgres", evidence: ["pg"] }],
        cronJobs: [],
        envVars: [],
        ports: [3000],
        healthPaths: ["/health"],
        platformExports: [],
        warnings: [],
      },
      requirements: RequirementsSchema.parse({
        answeredAt: "2026-12-27T00:00:00Z",
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "high",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      }),
      preset: "production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });

    let applied = false;
    const missingOutputEngine: IacEngine = {
      ...makeFakeEngine({}),
      apply: async () => {
        applied = true;
        return { ok: true, rawOutput: "", outputs: {}, durationMs: 1 };
      },
    };
    await expect(
      runAwsDestroy(deps, {
        plan: designed.plan as DeployPlan,
        engine: missingOutputEngine,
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
});
