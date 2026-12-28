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
  PlanSummary,
} from "@opscrew/contracts";
import {
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  RequirementsSchema,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { storeManagedValues } from "../provision/managed-values";
import { requireEnoughCopyMemory } from "../snapshot/cloud-drill";
import { createTestPhaseDeps } from "../testing";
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

  it("B8: awsValueStore sets BOTH app_runtime AND app_owner passwords and writes separate release-db secret on provision and rotate", async () => {
    const { deps } = await makeWorkspace();
    const designed = await runAwsDesign(deps, {
      facts: baseFacts,
      requirements: haRequirements,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      allowWorkspaceFallback: true,
    });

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
});
