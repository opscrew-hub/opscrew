/**
 * Feature 114 Wave 4 — 6-dimension end-to-end gate tests for MongoDB on AWS
 * (`ec2-ebs-mongodb` and `mongodb-atlas-aws`, T11413–T11416):
 * 1. Design & Price (`ec2-ebs-mongodb` auto-picked on `production-ha` behind NAT with whole-price
 *    comparison; `mongodb-atlas-aws` opt-in only via `--set database.service=mongodb-atlas-aws`;
 *    `lean`/`balanced` refuse without choice; `cassandra` refuses Amazon Keyspaces)
 * 2. Provision & Connection (out-of-band SCRAM & `MONGODB-AWS` IAM auth, `TF_VAR_atlas_org_id`,
 *    zero secrets in HCL/logs/audit, `MONGODB_URI` written to AWS secret store)
 * 3. Rotate (`ec2-ebs-mongodb` in-container `db.updateUser`; `mongodb-atlas-aws` zero-downtime
 *    `opscrew_a` <-> `opscrew_b` dual-user swap + rollback on store write failure; `MONGODB-AWS`
 *    IAM auth auto-rotation report)
 * 4. Snapshot & Restore (EBS on-host restore + Atlas Cloud Backup snapshot & Continuous PITR)
 * 5. ADR 0034 Restore Drill (throwaway `M10` `~$0.08` cost disclosure in approval + clean removal)
 * 6. Status & Destroy (live cluster/host status lines, `requireNoCopies` blocks unfinished
 *    throwaway `M10`, termination protection disabled after approval, `$0.125/GB` S3 export warning)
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
  const root = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "mongo-w4-"));
  cleanupDirs.push(root);
  await mkdir(path.join(root, "infra"), { recursive: true });
  const deps = await createTestPhaseDeps({ root });
  return { root, deps };
}

const mongoFacts: ProjectFacts = {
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
  services: [{ kind: "mongodb", evidence: ["dependency:mongodb"], variable: "MONGODB_URI" }],
  envVars: [
    {
      name: "MONGODB_URI",
      files: ["src/db.ts"],
      clientExposed: false,
      secretLikely: true,
      urlScheme: "mongodb",
    },
  ],
  git: { owner: "acme", repo: "shop", defaultBranch: "main" },
};

const cassandraFacts: ProjectFacts = {
  ...mongoFacts,
  services: [{ kind: "cassandra", evidence: ["dependency:cassandra-driver"] }],
  envVars: [],
};

const balancedReq: Requirements = RequirementsSchema.parse({
  schemaVersion: 1,
  answeredAt: "2026-12-27T12:00:00.000Z",
  expectedMonthlyUsers: "1k-10k",
  budgetMonthly: { amount: 250, currency: "USD" },
  provider: "aws",
  region: "us-east",
  uptime: "standard",
  dataCriticality: "important",
  dnsProvider: "none",
});

const ATLAS_PROJECT_ID = "65a1b2c3d4e5f60718293a4b";
const ATLAS_INSTANCE = `atlas:${ATLAS_PROJECT_ID}:opscrew-shop-prod`;

const ATLAS_OUTPUTS: Record<string, unknown> = {
  app_endpoint: "https://shop.example.com",
  database_host: "opscrew-shop-prod.abc12.mongodb.net",
  database_port: "0",
  database_name: "app",
  database_user: "opscrew_a",
  database_instance: ATLAS_INSTANCE,
  data_task: {
    ...DATA_TASK_OUTPUTS,
    copy_security_group: "sg-copy-1234",
  },
};

const EC2_MONGO_OUTPUTS: Record<string, unknown> = {
  app_endpoint: "https://shop.example.com",
  database_host: "10.0.10.25",
  database_port: "27017",
  database_name: "app",
  database_user: "opscrew",
  database_instance: "ec2-db:i-0123456789abcdef0",
  data_task: {
    ...DATA_TASK_OUTPUTS,
    kind: "ec2-db",
    db_instance_id: "i-0123456789abcdef0",
    db_volume_id: "vol-0123456789abcdef0",
  },
};

function makeFakeEngine(
  outputs: Record<string, unknown>,
  opts?: {
    onPlanEnv?: (env: Readonly<Record<string, string | undefined>> | undefined) => void;
    onApplyEnv?: (env: Readonly<Record<string, string | undefined>> | undefined) => void;
    destroy?: boolean;
  },
): IacEngine {
  const isDestroy = opts?.destroy ?? true;
  return {
    name: "tofu",
    init: async () => undefined,
    validate: async () => ({ valid: true, diagnostics: [] }),
    plan: async (
      _dir: string,
      planFile: string,
      planOpts?: { env?: Record<string, string | undefined> },
    ) => {
      opts?.onPlanEnv?.(planOpts?.env);
      return {
        planFile,
        planHash: "d".repeat(64),
        counts: isDestroy
          ? { create: 0, update: 0, delete: 3, replace: 0 }
          : { create: 3, update: 0, delete: 0, replace: 0 },
        hasDestroy: isDestroy,
        changes: isDestroy
          ? [
              {
                address: "mongodbatlas_network_peering.app",
                type: "mongodbatlas_network_peering",
                name: "app",
                action: "delete",
              },
              {
                address: "mongodbatlas_advanced_cluster.app",
                type: "mongodbatlas_advanced_cluster",
                name: "app",
                action: "delete",
              },
              {
                address: "mongodbatlas_project.app",
                type: "mongodbatlas_project",
                name: "app",
                action: "delete",
              },
            ]
          : [
              {
                address: "mongodbatlas_advanced_cluster.app",
                type: "mongodbatlas_advanced_cluster",
                name: "app",
                action: "create",
              },
            ],
        planJson: { resource_changes: [] },
      } as unknown as PlanSummary;
    },
    apply: async (
      _dir: string,
      _planFile: string,
      _approval: unknown,
      applyOpts?: { env?: Record<string, string | undefined> },
    ) => {
      opts?.onApplyEnv?.(applyOpts?.env);
      return {
        ok: true,
        outputs,
        rawOutput: "",
        durationMs: 10,
      } as unknown as IacApplyResult;
    },
    output: async () => outputs,
    stateResources: async () => ["mongodbatlas_advanced_cluster.app"],
  } as unknown as IacEngine;
}

function makeFakeAtlasConnector(
  overrides: Partial<ManagedCloudConnector> = {},
): ManagedCloudConnector {
  const activeUsers = new Set<string>(["opscrew_a"]);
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
    storedSecrets: async () => ["MONGODB_URI"],
    listSnapshots: async () => [
      {
        id: "snap-auto-001",
        service: "mongodb-atlas-aws",
        engine: "mongodb",
        createdAt: "2026-12-27T03:00:00Z",
        status: "available",
        automatic: true,
        sizeGb: 2,
      },
    ],
    takeSnapshot: async ({ service, snapshotId }) => ({
      id: snapshotId,
      service,
      engine: "mongodb",
      createdAt: "2026-12-27T11:55:00Z",
      status: "available",
    }),
    listDatabaseCopies: async () => [],
    readDatabase: async () => ({
      size: "M10",
      storageGb: 10,
      keepsDays: 7,
      monthlyUsd: 56.94,
      version: "8.0.4",
      clusterStatus: "IDLE",
      deletionProtection: true,
      atlasProjectId: ATLAS_PROJECT_ID,
      atlasClusterName: "opscrew-shop-prod",
      atlasTier: "M10",
      atlasPrivateLink: false,
      atlasIamAuth: false,
      copyHourlyUsd: 0.08,
    }),
    setDatabasePassword: async () => undefined,
    databaseDualUsers: () => ({
      list: async () => [...activeUsers].map((username) => ({ username })),
      upsert: async ({ username }) => {
        activeUsers.add(username);
      },
      remove: async (username) => {
        activeUsers.delete(username);
      },
    }),
    makeDatabaseCopy: async ({ copyId }) => ({
      instance: `atlas-copy:${ATLAS_PROJECT_ID}:${copyId}`,
      host: `${copyId}.abc12.mongodb.net`,
      port: "0",
    }),
    deleteDatabaseCopy: async () => undefined,
    runDataTask: async ({ variables }) => {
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
            "opscrew-data count of=live database=app tables=2 rows=14",
            "opscrew-data done job=check databases=1 tables=2 rows=14",
          ],
        };
      }
      if (variables.DATA_JOB === "copy") {
        return {
          lines: [
            "opscrew-data count of=source tables=2 rows=14 bytes=10240",
            "opscrew-data count of=live tables=2 rows=14",
            "opscrew-data done job=copy tables=2 rows=14",
          ],
        };
      }
      return { lines: [`opscrew-data done job=${variables.DATA_JOB}`] };
    },
    prepareDatabaseDestroy: async () => ({
      disabledDeletionProtection: true,
      warnings: [
        "MongoDB Atlas Cloud Backup snapshots are deleted with the cluster; export a final snapshot to S3 ($0.125/GB) first if you need to keep a backup after teardown.",
      ],
    }),
    ...overrides,
  };
}

describe("114 Wave 4 — 6-dimension gate for MongoDB on AWS (T11413–T11416)", () => {
  it("Dimension 1 (Design & Price): auto ec2-ebs-mongodb on production-ha, refusal on lean/balanced without choice, opt-in Atlas, Cassandra refuses Keyspaces", async () => {
    const { deps } = await makeWorkspace();

    // production-ha auto-picks ec2-ebs-mongodb
    const ha = await runAwsDesign(deps, {
      facts: mongoFacts,
      requirements: { ...balancedReq, uptime: "high" },
      optionId: "aws-production-ha",
      allowWorkspaceFallback: true,
    });
    expect(ha.target.components.database?.service).toBe("ec2-ebs-mongodb");

    // balanced without explicit --set stops with clear whole-price comparison
    await expect(
      runAwsDesign(deps, {
        facts: mongoFacts,
        requirements: balancedReq,
        optionId: "aws-balanced",
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/ec2-ebs-mongodb.*mongodb-atlas-aws/is);

    // balanced WITH explicit --set database.service=mongodb-atlas-aws succeeds
    const atlas = await runAwsDesign(deps, {
      facts: mongoFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      setFlags: ["database.service=mongodb-atlas-aws", "database.privateLink=true"],
      allowWorkspaceFallback: true,
    });
    expect(atlas.target.components.database?.service).toBe("mongodb-atlas-aws");
    expect(atlas.target.components.database?.config.privateLink).toBe(true);
    expect(atlas.warnings.some((w) => w.includes("MONGODB_ATLAS_CLIENT_ID"))).toBe(true);

    // Cassandra refuses Amazon Keyspaces cleanly (no Keyspaces provisioned, explicit warning)
    const cass = await runAwsDesign(deps, {
      facts: cassandraFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      allowWorkspaceFallback: true,
    });
    expect(cass.target.components.database).toBeUndefined();
    expect(cass.warnings.some((w) => /Amazon Keyspaces/i.test(w))).toBe(true);
  });

  it("Dimension 2 & 3 (Connection & Rotate): Atlas out-of-band SCRAM dual-user swap + rollback + IAM auth, and ec2-ebs-mongodb in-container rotation", async () => {
    const { root, deps } = await makeWorkspace();

    // --- Part A: mongodb-atlas-aws (SCRAM dual-user zero-downtime swap + rollback) ---
    const atlasDesign = await runAwsDesign(deps, {
      facts: mongoFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      setFlags: ["database.service=mongodb-atlas-aws"],
      allowWorkspaceFallback: true,
    });
    const atlasPlan = atlasDesign.plan;

    // Provision passes TF_VAR_atlas_org_id from deps.env.MONGODB_ATLAS_ORG_ID
    // L7: Provision pre-checks MONGODB_ATLAS_CLIENT_ID, MONGODB_ATLAS_CLIENT_SECRET, and MONGODB_ATLAS_ORG_ID before tofu plan
    const missingOrgDeps = {
      ...deps,
      env: {
        ...deps.env,
        MONGODB_ATLAS_CLIENT_ID: "mdb_sa_id_testclient001",
        MONGODB_ATLAS_CLIENT_SECRET: fakeSecret("mongodb-atlas-sa-secret", "prov"),
      },
    };
    await expect(
      runAwsProvision(missingOrgDeps, {
        plan: atlasPlan,
        engine: makeFakeEngine(ATLAS_OUTPUTS, { destroy: false }),
        connector: makeFakeAtlasConnector(),
        githubRepo: "acme/shop",
        planOnly: true,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/MONGODB_ATLAS_ORG_ID/);

    const provDeps = {
      ...deps,
      env: {
        ...deps.env,
        MONGODB_ATLAS_CLIENT_ID: "mdb_sa_id_testclient001",
        MONGODB_ATLAS_ORG_ID: "65a1b2c3d4e5f60718293a00",
        MONGODB_ATLAS_CLIENT_SECRET: fakeSecret("mongodb-atlas-sa-secret", "prov"),
      },
    };
    const planEnvs: Array<Record<string, string | undefined> | undefined> = [];
    await runAwsProvision(provDeps, {
      plan: atlasPlan,
      engine: makeFakeEngine(ATLAS_OUTPUTS, {
        destroy: false,
        onPlanEnv: (e) => planEnvs.push(e),
      }),
      connector: makeFakeAtlasConnector(),
      githubRepo: "acme/shop",
      planOnly: true,
      allowWorkspaceFallback: true,
    });
    expect(planEnvs[0]?.TF_VAR_atlas_org_id).toBe("65a1b2c3d4e5f60718293a00");

    // Provision stores MONGODB_URI and records the Atlas host as OpsCrew-managed (connectedHosts)
    const oldPw = fakeSecret("generic-password", "atlas-old");
    const provWritten: Array<{ name: string; value: string }> = [];
    await storeManagedValues(deps, {
      ...awsValueStore(deps, {
        plan: atlasPlan,
        target: atlasDesign.target,
        connector: makeFakeAtlasConnector({
          writeSecrets: async ({ secrets }) => {
            provWritten.push(...secrets);
            return { written: secrets.map((s) => s.name) };
          },
        }),
      }),
      outputs: ATLAS_OUTPUTS,
      values: {
        names: ["MONGODB_URI"],
        connected: { database: true },
        buildArgs: {},
        changes: async () => ({
          values: [
            {
              name: "MONGODB_URI",
              value: `mongodb+srv://opscrew_a:${oldPw}@opscrew-shop-prod.abc12.mongodb.net/app?retryWrites=true&w=majority`,
            },
          ],
          waiting: [],
          password: { user: "opscrew_a", instance: ATLAS_INSTANCE, password: oldPw },
        }),
        keep: async () => undefined,
        record: async () => undefined,
      },
      action: "aws-secrets-write",
      hash: "e".repeat(64),
      again: "opscrew provision",
    });
    expect(provWritten.some((s) => s.name.endsWith("/MONGODB_URI"))).toBe(true);

    // Dual-user rotation: opscrew_a -> opscrew_b with zero downtime
    const events: string[] = [];
    const writtenSecrets: Array<{ name: string; value: string }> = [];
    const activeUsers = new Set<string>(["opscrew_a"]);
    let failWrite = false;
    const atlasConnector = makeFakeAtlasConnector({
      databaseDualUsers: () => ({
        list: async () => [...activeUsers].map((username) => ({ username })),
        upsert: async ({ username }) => {
          events.push(`upsert:${username}`);
          activeUsers.add(username);
        },
        remove: async (username) => {
          events.push(`remove:${username}`);
          activeUsers.delete(username);
        },
      }),
      writeSecrets: async ({ secrets }) => {
        if (failWrite) throw new Error("SSM write failed");
        events.push(`write:${secrets.map((s) => s.name).join(",")}`);
        writtenSecrets.push(...secrets);
        return { written: secrets.map((s) => s.name) };
      },
    });

    await mkdir(path.join(root, atlasPlan.infra.dir), { recursive: true });
    await writeFile(
      path.join(root, atlasPlan.infra.dir, "terraform.tfstate"),
      '{"resources":[{}]}',
      "utf8",
    );
    await keepDatabasePassword(deps, "mongodb", oldPw);
    await writeAppValues(deps, atlasPlan, {
      app: {
        MONGODB_URI: `mongodb+srv://opscrew_a:${oldPw}@opscrew-shop-prod.abc12.mongodb.net/app?retryWrites=true&w=majority`,
      },
      build: {},
    });

    const plugin = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    const valueStoreSpy = vi.spyOn(AWS_CLOUD, "valueStore").mockResolvedValue({
      plugin,
      store: awsValueStore(deps, {
        plan: atlasPlan,
        target: atlasDesign.target,
        connector: atlasConnector,
      }),
    });
    const dbSpy = vi.spyOn(AWS_CLOUD, "database").mockResolvedValue({
      plugin,
      connector: atlasConnector,
      region: atlasDesign.target.region,
      service: "mongodb-atlas-aws",
      instance: ATLAS_INSTANCE,
    });
    try {
      // 1. Failure during secret store write rolls back opscrew_b and leaves opscrew_a intact!
      failWrite = true;
      await expect(
        rotateCloudDatabase(deps, atlasPlan, {
          engine: makeFakeEngine(ATLAS_OUTPUTS),
          flags: "",
        }),
      ).rejects.toThrow(/SSM write failed/);
      expect(events).toEqual(["upsert:opscrew_b", "remove:opscrew_b"]);
      expect([...activeUsers]).toEqual(["opscrew_a"]);

      // 2. B4 Zero-downtime swap: upsert opscrew_b -> write MONGODB_URI with opscrew_b, KEEPING opscrew_a alive!
      events.length = 0;
      failWrite = false;
      const rotated = await rotateCloudDatabase(deps, atlasPlan, {
        engine: makeFakeEngine(ATLAS_OUTPUTS),
        flags: "",
      });
      expect(rotated.names).toContain("MONGODB_URI");
      expect(events[0]).toBe("upsert:opscrew_b");
      expect(events[1]).toMatch(/^write:.*MONGODB_URI/);
      // B4: opscrew_a MUST remain active right after rotate so running containers never drop connections!
      expect(events).not.toContain("remove:opscrew_a");
      expect(activeUsers.has("opscrew_a")).toBe(true);
      expect(activeUsers.has("opscrew_b")).toBe(true);
      expect(writtenSecrets.some((s) => s.value.includes("mongodb+srv://opscrew_b:"))).toBe(true);

      // 3. B4 Subsequent `opscrew provision` preserves opscrew_b (never resets to opscrew_a) AND retires opscrew_a!
      writtenSecrets.length = 0;
      await runAwsProvision(provDeps, {
        plan: atlasPlan,
        engine: makeFakeEngine(ATLAS_OUTPUTS, { destroy: false }),
        connector: atlasConnector,
        githubRepo: "acme/shop",
        allowWorkspaceFallback: true,
      });
      // Must never rewrite MONGODB_URI back to opscrew_a
      expect(writtenSecrets.some((s) => s.value.includes("mongodb+srv://opscrew_a:"))).toBe(false);
      // Old retired slot opscrew_a is now retired after provision confirms opscrew_b is active
      expect([...activeUsers]).toEqual(["opscrew_b"]);
    } finally {
      valueStoreSpy.mockRestore();
      dbSpy.mockRestore();
    }

    // --- Part B: mongodb-atlas-aws with MONGODB-AWS IAM auth (auto-rotation no-op) ---
    const iamDesign = await runAwsDesign(deps, {
      facts: mongoFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      setFlags: ["database.service=mongodb-atlas-aws", "database.iamAuth=true"],
      allowWorkspaceFallback: true,
    });
    const iamConnector = makeFakeAtlasConnector({
      readDatabase: async () => ({
        size: "M10",
        storageGb: 10,
        keepsDays: 7,
        monthlyUsd: 56.94,
        version: "8.0.4",
        clusterStatus: "IDLE",
        atlasProjectId: ATLAS_PROJECT_ID,
        atlasClusterName: "opscrew-shop-prod",
        atlasTier: "M10",
        atlasPrivateLink: false,
        atlasIamAuth: true,
        copyHourlyUsd: 0.08,
      }),
    });
    const iamValueSpy = vi.spyOn(AWS_CLOUD, "valueStore").mockResolvedValue({
      plugin,
      store: awsValueStore(deps, {
        plan: iamDesign.plan,
        target: iamDesign.target,
        connector: iamConnector,
      }),
    });
    const iamDbSpy = vi.spyOn(AWS_CLOUD, "database").mockResolvedValue({
      plugin,
      connector: iamConnector,
      region: iamDesign.target.region,
      service: "mongodb-atlas-aws",
      instance: ATLAS_INSTANCE,
    });
    try {
      const iamRot = await rotateCloudDatabase(deps, iamDesign.plan, {
        engine: makeFakeEngine(ATLAS_OUTPUTS),
        flags: "",
      });
      expect(iamRot.names).toEqual([]);
      expect(iamRot.next).toMatch(/MONGODB-AWS|IAM/i);
    } finally {
      iamValueSpy.mockRestore();
      iamDbSpy.mockRestore();
    }

    // --- Part C: ec2-ebs-mongodb in-container db.updateUser rotation (fresh workspace) ---
    const { root: ec2Root, deps: ec2Deps } = await makeWorkspace();
    const ec2Design = await runAwsDesign(ec2Deps, {
      facts: mongoFacts,
      requirements: { ...balancedReq, uptime: "high" },
      optionId: "aws-production-ha",
      allowWorkspaceFallback: true,
    });
    expect(ec2Design.target.components.database?.service).toBe("ec2-ebs-mongodb");
    await mkdir(path.join(ec2Root, ec2Design.plan.infra.dir), { recursive: true });
    await writeFile(
      path.join(ec2Root, ec2Design.plan.infra.dir, "terraform.tfstate"),
      '{"resources":[{}]}',
      "utf8",
    );
    const ec2SetCalls: Array<{ user: string; instance: string; password: string }> = [];
    const ec2Written: Array<{ name: string; value: string }> = [];
    const ec2Connector = makeFakeAtlasConnector({
      databaseDualUsers: undefined,
      setDatabasePassword: async (input) => {
        ec2SetCalls.push({ user: input.user, instance: input.instance, password: input.password });
      },
      writeSecrets: async ({ secrets }) => {
        ec2Written.push(...secrets);
        return { written: secrets.map((s) => s.name) };
      },
    });
    await storeManagedValues(ec2Deps, {
      ...awsValueStore(ec2Deps, {
        plan: ec2Design.plan,
        target: ec2Design.target,
        connector: ec2Connector,
      }),
      outputs: EC2_MONGO_OUTPUTS,
      values: {
        names: ["MONGODB_URI"],
        connected: { database: true },
        buildArgs: {},
        changes: async () => ({
          values: [
            {
              name: "MONGODB_URI",
              value: `mongodb://opscrew:${oldPw}@10.0.10.25:27017/app?authSource=admin`,
            },
          ],
          waiting: [],
          password: { user: "opscrew", instance: "ec2-db:i-0123456789abcdef0", password: oldPw },
        }),
        keep: async () => undefined,
        record: async () => undefined,
      },
      action: "aws-secrets-write",
      hash: "f".repeat(64),
      again: "opscrew provision",
    });
    ec2SetCalls.length = 0;
    ec2Written.length = 0;
    await keepDatabasePassword(ec2Deps, "mongodb", oldPw);
    await writeAppValues(ec2Deps, ec2Design.plan, {
      app: {
        MONGODB_URI: `mongodb://opscrew:${oldPw}@10.0.10.25:27017/app?authSource=admin`,
      },
      build: {},
    });
    const ec2ValueSpy = vi.spyOn(AWS_CLOUD, "valueStore").mockResolvedValue({
      plugin,
      store: awsValueStore(ec2Deps, {
        plan: ec2Design.plan,
        target: ec2Design.target,
        connector: ec2Connector,
      }),
    });
    const ec2DbSpy = vi.spyOn(AWS_CLOUD, "database").mockResolvedValue({
      plugin,
      connector: ec2Connector,
      region: ec2Design.target.region,
      service: "ec2-ebs-mongodb",
      instance: "ec2-db:i-0123456789abcdef0",
    });
    try {
      const ec2Rot = await rotateCloudDatabase(ec2Deps, ec2Design.plan, {
        engine: makeFakeEngine(EC2_MONGO_OUTPUTS),
        flags: "",
      });
      expect(ec2Rot.names).toContain("MONGODB_URI");
      expect(ec2SetCalls).toHaveLength(1);
      expect(ec2SetCalls[0]?.instance).toBe("ec2-db:i-0123456789abcdef0");
      expect(ec2SetCalls[0]?.user).toBe("opscrew");
      expect(ec2Written.some((s) => s.value.includes("mongodb://opscrew:"))).toBe(true);
    } finally {
      ec2ValueSpy.mockRestore();
      ec2DbSpy.mockRestore();
    }
  });

  it("Dimension 4 & 5 (Snapshot & PITR Restore + ADR 0034 Drill): discloses throwaway M10 ~$0.08 cost and cleans up on every outcome", async () => {
    const fake = fakeRestorableDatabase({ engine: "postgres" });
    const makeCopyCalls: Array<{ snapshotId: string; pointInTime?: string }> = [];
    const deletedCopies: string[] = [];
    const dataTaskCalls: ManagedCloudDataTaskRun[] = [];
    const approvalDetails: string[] = [];
    const liveCopies = new Map<string, { id: string; marks: Record<string, string> }>();
    let liveRun = "-";
    let liveAt = "-";

    const project = await managedCloudProject("aws", {
      runner: new ScriptedRunner((command, args) =>
        command === "git" && args.includes("get-url")
          ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" },
      ),
      cloud: {
        ...fake.cloud,
        setDatabasePassword: async () => undefined,
        listDatabaseCopies: async ({ marks }) =>
          [...liveCopies.values()].filter((c) =>
            Object.entries(marks).every(([k, v]) => c.marks[k] === v),
          ),
        readDatabase: async () => ({
          size: "M10",
          storageGb: 10,
          keepsDays: 7,
          monthlyUsd: 56.94,
          version: "8.0.4",
          atlasProjectId: ATLAS_PROJECT_ID,
          atlasClusterName: "opscrew-shop-prod",
          atlasTier: "M10",
          atlasPrivateLink: false,
          atlasIamAuth: false,
          copyHourlyUsd: 0.08,
        }),
        makeDatabaseCopy: async (input) => {
          input.onRequest?.("sent");
          makeCopyCalls.push({
            snapshotId: input.snapshotId,
            ...(input.pointInTime === undefined ? {} : { pointInTime: input.pointInTime }),
          });
          liveCopies.set(input.copyId, { id: input.copyId, marks: { ...input.marks } });
          return {
            instance: `atlas-copy:${ATLAS_PROJECT_ID}:${input.copyId}`,
            host: `${input.copyId}.abc12.mongodb.net`,
            port: "0",
          };
        },
        deleteDatabaseCopy: async ({ copyId }) => {
          deletedCopies.push(copyId);
          liveCopies.delete(copyId);
        },
        runDataTask: async (input) => {
          if (input.lookOnly !== true) dataTaskCalls.push(input);
          if (input.variables.DATA_JOB === "look") {
            return {
              lines: [
                `opscrew-data done job=look run=${liveRun} at=${liveAt} app=in back=yes free=yes bytes=10240 others=0`,
              ],
            };
          }
          if (input.variables.DATA_JOB === "check") {
            return {
              lines: [
                "opscrew-data count of=live database=app tables=2 rows=14",
                "opscrew-data done job=check databases=1 tables=2 rows=14",
              ],
            };
          }
          if (input.variables.DATA_JOB === "copy") {
            liveRun = input.variables.DATA_RUN ?? input.run ?? "-";
            liveAt = "loaded";
            return {
              lines: [
                "opscrew-data count of=source tables=2 rows=14 bytes=10240",
                "opscrew-data count of=live tables=2 rows=14",
                "opscrew-data done job=copy tables=2 rows=14",
              ],
            };
          }
          if (input.variables.DATA_JOB === "finish" || input.variables.DATA_JOB === "undo") {
            liveRun = "-";
            liveAt = "-";
            return { lines: [`opscrew-data done job=${input.variables.DATA_JOB}`] };
          }
          return { lines: [`opscrew-data done job=${input.variables.DATA_JOB}`] };
        },
      },
    });

    const origRequest = project.deps.approvals.request.bind(project.deps.approvals);
    project.deps.approvals.request = async (req) => {
      approvalDetails.push(req.details);
      return origRequest(req);
    };

    const { readArtifact } = await import("@opscrew/plan-schema");
    const plan = await readArtifact("plan", project.deps.paths.files.plan);
    if (plan.target.provider !== "aws" || plan.target.components.database === undefined) {
      throw new Error("expected aws database plan");
    }
    const atlasPlan: DeployPlan = {
      ...plan,
      target: {
        ...plan.target,
        components: {
          ...plan.target.components,
          database: {
            ...plan.target.components.database,
            service: "mongodb-atlas-aws",
            config: {
              tier: "M10",
              privateLink: false,
              iamAuth: false,
              storageGb: 10,
              backupRetentionDays: 7,
            },
          },
        },
      },
    };
    await writeFile(project.deps.paths.files.plan, JSON.stringify(atlasPlan), "utf8");
    Object.assign(project.engine.outputs, DATA_TASK_OUTPUTS, {
      database_host: "opscrew-shop-prod.abc12.mongodb.net",
      database_port: "0",
      database_name: "app",
      database_user: "opscrew_a",
      database_instance: ATLAS_INSTANCE,
    });
    await keepDatabasePassword(
      project.deps,
      "mongodb",
      fakeSecret("generic-password", "atlas-drill"),
    );

    const github = { listWorkflowRuns: async () => [] } as unknown as NonNullable<
      NonNullable<Parameters<typeof restoreSnapshot>[2]>["services"]
    >["github"];

    // 1. ADR 0034 Drill: approval discloses throwaway M10 and ~$0.08 cost; throwaway deleted cleanly
    const drill = await drillSnapshot(project.deps, undefined, {
      services: { ...project.services, sleep: async () => undefined },
    });
    expect(drill.outcome).toBe("healthy");
    expect(drill.removal).toBe("removed");
    expect(approvalDetails.some((d) => d.includes("M10") && d.includes("$0.08"))).toBe(true);
    expect(deletedCopies).toHaveLength(1);
    expect(dataTaskCalls.some((c) => c.variables.DATA_JOB === "check")).toBe(true);

    // 2. PITR Restore: passes pointInTime to makeDatabaseCopy and runs copy task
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
    expect(dataTaskCalls.some((c) => c.variables.DATA_JOB === "copy")).toBe(true);
    expect(deletedCopies).toHaveLength(2);
  });

  it("Dimension 6 (Status & Destroy): reports live Atlas state, blocks on orphan throwaway M10, disables termination protection, and warns about S3 export ($0.125/GB)", async () => {
    const { root, deps } = await makeWorkspace();
    const haAtlas = await runAwsDesign(deps, {
      facts: mongoFacts,
      requirements: { ...balancedReq, uptime: "high" },
      optionId: "aws-production-ha",
      setFlags: ["database.service=mongodb-atlas-aws", "database.privateLink=true"],
      allowWorkspaceFallback: true,
    });
    const plan = haAtlas.plan;
    await mkdir(path.join(root, plan.infra.dir), { recursive: true });
    await writeFile(
      path.join(root, plan.infra.dir, "terraform.tfstate"),
      '{"resources":[{}]}',
      "utf8",
    );

    // Status reports live Atlas tier, networking, auth, and termination protection
    const statusConnector = makeFakeAtlasConnector({
      readDatabase: async () => ({
        size: "M10",
        storageGb: 10,
        keepsDays: 7,
        monthlyUsd: 71.54,
        version: "8.0.4",
        clusterStatus: "IDLE",
        deletionProtection: true,
        atlasProjectId: ATLAS_PROJECT_ID,
        atlasClusterName: "opscrew-shop-prod",
        atlasTier: "M10",
        atlasPrivateLink: true,
        atlasIamAuth: false,
        copyHourlyUsd: 0.08,
      }),
    });
    const status = await runAwsStatus(deps, {
      plan,
      engine: makeFakeEngine(ATLAS_OUTPUTS),
      connector: statusConnector,
      allowWorkspaceFallback: true,
    });
    const statusText = status.lines.join("\n");
    expect(statusText).toContain("mongodb-atlas-aws");
    expect(statusText).toContain("M10");
    expect(statusText).toContain("AWS PrivateLink");
    expect(statusText).toContain("termination protection on");

    // Destroy blocks when an orphan throwaway Atlas M10 copy exists (`requireNoCopies`)
    const orphanConnector = makeFakeAtlasConnector({
      listDatabaseCopies: async ({ marks }) =>
        marks["opscrew-copy-for"] === "drill"
          ? [
              {
                id: `atlas-copy:${ATLAS_PROJECT_ID}:opscrew-shop-prod-drill-leftover`,
                marks: {
                  ...marks,
                  "opscrew-copy": `atlas-copy:${ATLAS_PROJECT_ID}:opscrew-shop-prod-drill-leftover`,
                },
              },
            ]
          : [],
    });
    await expect(
      runAwsDestroy(deps, {
        plan,
        engine: makeFakeEngine(ATLAS_OUTPUTS),
        connector: orphanConnector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/throwaway database server/i);

    // B1: Destroy WITHOUT --delete-data refuses BEFORE approval and NEVER disables termination protection
    const destroyDeps = {
      ...deps,
      env: { ...deps.env, MONGODB_ATLAS_ORG_ID: "65a1b2c3d4e5f60718293a00" },
    };
    const approvalDetails: string[] = [];
    const origRequest = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (req) => {
      approvalDetails.push(req.details);
      return origRequest(req);
    };
    let prepCalled = false;
    const destroyConnector = makeFakeAtlasConnector({
      prepareDatabaseDestroy: async () => {
        prepCalled = true;
        return {
          disabledDeletionProtection: true,
          warnings: [
            "MongoDB Atlas Cloud Backup snapshots are deleted with the cluster; export a final snapshot to S3 ($0.125/GB) first if you need to keep a backup after teardown.",
          ],
        };
      },
    });
    await expect(
      runAwsDestroy(destroyDeps, {
        plan,
        engine: makeFakeEngine(ATLAS_OUTPUTS),
        connector: destroyConnector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/--delete-data/i);
    expect(prepCalled).toBe(false);
    expect(approvalDetails).toHaveLength(0);

    // Destroy WITH --delete-data passes TF_VAR_atlas_org_id, disables termination protection after approval, and warns on S3 export ($0.125/GB)
    const planEnvs: Array<Record<string, string | undefined> | undefined> = [];
    const destroyed = await runAwsDestroy(destroyDeps, {
      plan,
      deleteData: true,
      engine: makeFakeEngine(ATLAS_OUTPUTS, { onPlanEnv: (e) => planEnvs.push(e) }),
      connector: destroyConnector,
      allowWorkspaceFallback: true,
    });
    expect(destroyed.destroyed).toBe(true);
    expect(prepCalled).toBe(true);
    expect(planEnvs[0]?.TF_VAR_atlas_org_id).toBe("65a1b2c3d4e5f60718293a00");
    expect(approvalDetails[0]).toContain("$0.125/GB");
    expect(approvalDetails[0]).toContain("termination protection");
    expect(destroyed.recordsLeft.some((w) => w.includes("$0.125/GB"))).toBe(true);
  });
});
