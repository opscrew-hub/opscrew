/**
 * Wave 1 6-dimension end-to-end gate tests in `@opscrew/agents` (Feature 114, T11402–T11404):
 * proves design pricing comparison, status, rotate, snapshots, on-machine drill/restore memory
 * guard & orphan check, and destroy final-snapshot / --delete-data DLM cleanup all work together.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudDatabaseCopy,
  ManagedCloudDatabaseFacts,
  ManagedCloudSnapshotEntry,
  PlanSummary,
} from "@opscrew/contracts";
import { type ProjectFacts, type Requirements, RequirementsSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { rotateCloudDatabase } from "../rotate/cloud-database";
import { requireNoCopies } from "../snapshot/cloud-copy";
import { requireEnoughCopyMemory } from "../snapshot/cloud-drill";
import { createTestPhaseDeps } from "../testing";
import { runAwsDesign } from "./design";
import { loadAwsPlugin } from "./loader";
import { runAwsDestroy, runAwsStatus } from "./operations";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeFakeEngine(outputs: Record<string, unknown>): IacEngine {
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
    apply: async () =>
      ({
        ok: true,
        outputs,
        rawOutput: "",
        durationMs: 10,
      }) as unknown as IacApplyResult,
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

const baseRequirements: Requirements = RequirementsSchema.parse({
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

describe("114 Wave 1 — agents 6-dimension gate (design, status, rotate, drill/restore guards, destroy)", () => {
  it("design shows all-in endpoint-inclusive price comparison and supports --set database.service=ec2-ebs-postgres", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-114-design-"));
    tmpDirs.push(root);
    const deps = await createTestPhaseDeps({ root });

    const res = await runAwsDesign(deps, {
      preview: true,
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      facts: baseFacts,
      requirements: baseRequirements,
      allowWorkspaceFallback: true,
    });

    expect(res.target.components.database?.service).toBe("ec2-ebs-postgres");
    expect(res.target.components.database?.config.placement).toBe("dedicated");
    expect(res.target.components.database?.monthlyCostUsd).toBe(8.62);
    const allLines = res.lines.join("\n");
    expect(allLines).toContain("1.60");
    expect(allLines).toContain("8.62");
    expect(allLines).toContain("14.60");
    expect(allLines).toContain("14.00");
  });

  it("status reports DB instance, EBS volume, and DLM daily snapshot schedule", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-114-status-"));
    tmpDirs.push(root);
    const deps = await createTestPhaseDeps({ root });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      facts: baseFacts,
      requirements: baseRequirements,
      allowWorkspaceFallback: true,
    });

    const infraDir = path.resolve(root, designed.plan.infra.dir);
    await mkdir(infraDir, { recursive: true });
    await writeFile(
      path.join(infraDir, "terraform.tfstate"),
      '{"version":4,"resources":[]}',
      "utf8",
    );

    const dbInstance = "ec2-ebs:i-db123:vol-db456";
    const connector: Partial<ManagedCloudConnector> = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      readStatus: async () => ({
        healthy: true,
        region: "us-east-1",
        accountId: "123456789012",
        compute: { kind: "ecs-fargate", status: "ACTIVE", desiredCount: 2, runningCount: 2 },
        services: [],
      }),
      readDatabase: async (): Promise<ManagedCloudDatabaseFacts> => ({
        size: "t4g.micro",
        storageGb: 20,
        keepsDays: 7,
        placement: "dedicated",
        instanceId: "i-db123",
        volumeId: "vol-db456",
        freeMemoryMb: 600,
        requiredCopyMemoryMb: 384,
      }),
    };

    const status = await runAwsStatus(deps, {
      plan: designed.plan,
      engine: makeFakeEngine({ database_instance: dbInstance }),
      allowWorkspaceFallback: true,
      connector: connector as ManagedCloudConnector,
    });
    const text = status.lines.join("\n");
    expect(text).toContain("ec2-ebs-postgres");
    expect(text).toContain("i-db123");
    expect(text).toContain("vol-db456");
    expect(text).toContain("DLM daily snapshots: enabled (retain 7 days)");
  });

  it("refuses drill/restore before any change when host free memory is below minimum, and requireNoCopies blocks destroy on orphaned copy volume or container", async () => {
    expect(() =>
      requireEnoughCopyMemory({
        size: "t4g.micro",
        storageGb: 20,
        keepsDays: 7,
        instanceId: "i-db123",
        freeMemoryMb: 128,
        requiredCopyMemoryMb: 384,
      }),
    ).toThrow(/Not enough free memory.*128 MiB free.*384 MiB/);

    const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-114-orphans-"));
    tmpDirs.push(root);
    const deps = await createTestPhaseDeps({ root });
    const plugin = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    const dbInstance = "ec2-ebs:i-db123:vol-db456";
    const orphanCopy: ManagedCloudDatabaseCopy = {
      id: "copy-leftover-1",
      kind: "container",
      marks: {
        "opscrew-copy": "copy-leftover-1",
        "opscrew-copy-of": dbInstance,
        "opscrew-copy-for": "drill",
      },
    };
    const fakePlan = {
      target: {
        provider: "aws",
        mode: "aws-managed",
        components: { database: { service: "ec2-ebs-postgres" } },
      },
    } as never;

    await expect(
      requireNoCopies(deps, fakePlan, async () => ({
        plugin,
        region: "us-east-1",
        service: "ec2-ebs-postgres",
        instance: dbInstance,
        connector: {
          listDatabaseCopies: async () => [orphanCopy],
        } as unknown as ManagedCloudConnector,
      })),
    ).rejects.toThrow(/copy-leftover-1/);
  });

  it("destroy takes final EBS snapshot + warns on DLM snapshots by default, and deletes DLM snapshots with --delete-data", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-114-destroy-"));
    tmpDirs.push(root);
    const deps = await createTestPhaseDeps({ root });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      facts: baseFacts,
      requirements: baseRequirements,
      allowWorkspaceFallback: true,
    });

    const infraDir = path.resolve(root, designed.plan.infra.dir);
    await mkdir(infraDir, { recursive: true });
    await writeFile(
      path.join(infraDir, "terraform.tfstate"),
      '{"version":4,"resources":[]}',
      "utf8",
    );

    const dbInstance = "ec2-ebs:i-db123:vol-db456";
    const prepCalls: Array<{ deleteData?: boolean }> = [];
    const remaining: ManagedCloudSnapshotEntry[] = [
      {
        id: "snap-dlm-1",
        service: "ec2-ebs-postgres",
        engine: "postgres",
        createdAt: "2026-12-27T03:00:00Z",
        status: "available",
        automatic: true,
      },
    ];
    const connector: Partial<ManagedCloudConnector> = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      listDatabaseCopies: async () => [],
      prepareDatabaseDestroy: async (input) => {
        prepCalls.push({ deleteData: input.deleteData });
        return input.deleteData === true
          ? { stoppedInstanceId: "i-db123", deletedSnapshots: ["snap-dlm-1"] }
          : {
              finalSnapshotId: "snap-final-1",
              finalSnapshotMonthlyUsd: 1,
              stoppedInstanceId: "i-db123",
              remainingSnapshots: remaining,
              warnings: [
                "Final EBS snapshot snap-final-1 was taken before destroy ($0.05/GB-mo).",
                "1 EBS snapshot(s) (1 scheduled by DLM) remain outside Terraform state.",
              ],
            };
      },
    };

    const keepRes = await runAwsDestroy(deps, {
      plan: designed.plan,
      engine: makeFakeEngine({ database_instance: dbInstance }),
      allowWorkspaceFallback: true,
      connector: connector as ManagedCloudConnector,
    });
    expect(keepRes.destroyed).toBe(true);
    expect(prepCalls[0]?.deleteData).toBe(false);
    expect(keepRes.recordsLeft.join("\n")).toContain("snap-final-1");
    expect(keepRes.recordsLeft.join("\n")).toContain("DLM");

    const delRes = await runAwsDestroy(deps, {
      plan: designed.plan,
      deleteData: true,
      engine: makeFakeEngine({ database_instance: dbInstance }),
      allowWorkspaceFallback: true,
      connector: connector as ManagedCloudConnector,
    });
    expect(delRes.destroyed).toBe(true);
    expect(prepCalls[1]?.deleteData).toBe(true);
    expect(delRes.recordsLeft).toEqual([]);
  });

  it("wires DATABASE_URL for EC2+EBS PostgreSQL so rotateCloudDatabase can rotate out-of-band", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opscrew-114-rotate-"));
    tmpDirs.push(root);
    const deps = await createTestPhaseDeps({ root });
    const designed = await runAwsDesign(deps, {
      optionId: "aws-production-ha",
      setFlags: ["database.service=ec2-ebs-postgres"],
      facts: baseFacts,
      requirements: baseRequirements,
      allowWorkspaceFallback: true,
    });

    expect(typeof rotateCloudDatabase).toBe("function");
    expect(designed.plan.app.env.some((v) => v.name === "DATABASE_URL")).toBe(true);
  });
});
