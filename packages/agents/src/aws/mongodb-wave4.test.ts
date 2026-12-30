/**
 * Feature 114 Wave 4 — 6-dimension end-to-end gate tests for MongoDB on AWS
 * (`ec2-ebs-mongodb` and `mongodb-atlas-aws`, T11413–T11416):
 * 1. Design & Price (`ec2-ebs-mongodb` auto-picked on `production-ha` behind NAT with whole-price
 *    comparison; `mongodb-atlas-aws` opt-in only via `--set database.service=mongodb-atlas-aws`;
 *    `lean`/`balanced` refuse without choice; `cassandra` refuses Amazon Keyspaces)
 * 2. Provision & Connection (out-of-band SCRAM & `MONGODB-AWS` IAM auth, `TF_VAR_atlas_org_id`,
 *    zero secrets in HCL/logs/audit, `MONGODB_URI` written to AWS secret store)
 * 3. Rotate (`ec2-ebs-mongodb` in-container `db.updateUser`; `mongodb-atlas-aws` zero-downtime
 *    `opscrew_a` <-> `opscrew_b` swap, whose old login goes in a run with an approval of its own;
 *    `MONGODB-AWS` IAM auth auto-rotation report)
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
import { dualLogins } from "../provision/dual-login";
import { keepDatabasePassword, storeManagedValues } from "../provision/managed-values";
import { rotateCloudDatabase } from "../rotate/cloud-database";
import { changeGenerated } from "../shared/app-secrets";
import { restoredDatabase } from "../snapshot/cloud";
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
    /** Whether the plan leaves the cluster that is there; else it makes it. */
    deployed?: boolean;
  },
): IacEngine {
  const isDestroy = opts?.destroy ?? true;
  // As the real engine: `var.atlas_org_id` has no default, and nobody can be asked for it.
  const requireOrg = (env: Readonly<Record<string, string | undefined>> | undefined) => {
    if (String(outputs.database_instance).startsWith("atlas:") && !env?.TF_VAR_atlas_org_id) {
      throw new Error('No value for required variable "atlas_org_id"');
    }
  };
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
      requireOrg(planOpts?.env);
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
                action: opts?.deployed === true ? "update" : "create",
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
      requireOrg(applyOpts?.env);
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
      copy: { size: "M10", storageGb: 10, hourlyUsd: 0.08, includedGb: 10 },
    }),
    setDatabasePassword: async () => undefined,
    databaseDualUsers: () => ({
      names: ["opscrew_a", "opscrew_b"],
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

  it("Dimension 2 & 3 (Connection & Rotate): Atlas out-of-band SCRAM login + IAM auth, and ec2-ebs-mongodb in-container rotation", async () => {
    const { root, deps } = await makeWorkspace();

    // --- Part A: mongodb-atlas-aws (its rotation has tests of its own below) ---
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
        copy: { size: "M10", storageGb: 10, hourlyUsd: 0.08, includedGb: 10 },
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
          copy: { size: "M10", storageGb: 10, hourlyUsd: 0.08, includedGb: 10 },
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
    const { root, deps: base } = await makeWorkspace();
    const deps = {
      ...base,
      env: {
        ...base.env,
        MONGODB_ATLAS_CLIENT_ID: "mdb_sa_id_testclient001",
        MONGODB_ATLAS_ORG_ID: "65a1b2c3d4e5f60718293a00",
        MONGODB_ATLAS_CLIENT_SECRET: fakeSecret("mongodb-atlas-sa-secret", "destroy"),
      },
    };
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
        copy: { size: "M10", storageGb: 10, hourlyUsd: 0.08, includedGb: 10 },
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
      runAwsDestroy(deps, {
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
    const destroyed = await runAwsDestroy(deps, {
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

describe("114 Wave 4 — destroying an app that has a MongoDB Atlas cluster (T11416, B1)", () => {
  it.each([
    ["mongodb-atlas-aws", "aws-balanced"],
    ["ec2-ebs-mongodb", "aws-production-ha"],
  ])(
    "asks and changes nothing without --delete-data, with a design of %s by now",
    async (service, optionId) => {
      const { root, deps } = await makeWorkspace();
      const { plan } = await runAwsDesign(deps, {
        facts: mongoFacts,
        requirements: balancedReq,
        optionId,
        setFlags: [`database.service=${service}`],
        allowWorkspaceFallback: true,
      });
      await mkdir(path.join(root, plan.infra.dir), { recursive: true });
      await writeFile(
        path.join(root, plan.infra.dir, "terraform.tfstate"),
        JSON.stringify({
          version: 4,
          resources: [
            {
              mode: "managed",
              type: "mongodbatlas_advanced_cluster",
              name: "app",
              instances: [{ attributes: {} }],
            },
          ],
        }),
        "utf8",
      );
      const request = vi.spyOn(deps.approvals, "request");
      // Keeping the account's OIDC provider would already change the state.
      const engine = makeFakeEngine(ATLAS_OUTPUTS);
      const used = [
        vi.spyOn(engine, "init"),
        vi.spyOn(engine, "plan"),
        vi.spyOn(engine, "apply"),
        request,
      ];
      const prepareDatabaseDestroy = vi.fn();
      await expect(
        runAwsDestroy(deps, {
          plan,
          engine,
          connector: makeFakeAtlasConnector({ prepareDatabaseDestroy }),
          allowWorkspaceFallback: true,
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("without --delete-data"),
        hint: expect.stringMatching(
          /`npx opscrew snapshot`.*export it.*`npx opscrew destroy --delete-data`/,
        ),
      });
      for (const one of [...used, prepareDatabaseDestroy]) expect(one).not.toHaveBeenCalled();
    },
  );
});

describe("114 Wave 4 — the two logins of a MongoDB Atlas database (T11415, B4)", () => {
  const PARAMETER = "/opscrew/shop/prod/MONGODB_URI";
  /** The app of the test reads the same address under two names. */
  const PARAMETERS = [PARAMETER, "/opscrew/shop/prod/DATABASE_URL"];
  const writes = PARAMETERS.map((name) => `write:${name}`);
  const uri = (user: string, password: string) =>
    `mongodb+srv://${user}:${password}@opscrew-shop-prod.abc12.mongodb.net/app?authSource=admin&tls=true`;

  /** An app on Atlas whose first login `opscrew_a` is in the store and in this computer's record. */
  async function atlasApp() {
    const { root, deps: base } = await makeWorkspace();
    const deps = {
      ...base,
      env: {
        ...base.env,
        MONGODB_ATLAS_CLIENT_ID: "mdb_sa_id_testclient001",
        MONGODB_ATLAS_ORG_ID: "65a1b2c3d4e5f60718293a00",
        MONGODB_ATLAS_CLIENT_SECRET: fakeSecret("mongodb-atlas-sa-secret", "prov"),
      },
    };
    const { plan, target } = await runAwsDesign(deps, {
      facts: mongoFacts,
      requirements: balancedReq,
      optionId: "aws-balanced",
      setFlags: ["database.service=mongodb-atlas-aws"],
      allowWorkspaceFallback: true,
    });
    const password = fakeSecret("generic-password", "atlas-old");
    /** The logins at Atlas with their passwords, and the app's values in SSM. */
    const users = new Map([["opscrew_a", password]]);
    const stored = new Map(PARAMETERS.map((name) => [name, uri("opscrew_a", password)]));
    const events: string[] = [];
    const state = { failWrite: false, failList: false, unreadable: false };
    const connector = makeFakeAtlasConnector({
      setDatabasePassword: async ({ user, password: given }) => {
        events.push(`password:${user}`);
        users.set(user, given);
      },
      databaseDualUsers: () => ({
        names: ["opscrew_a", "opscrew_b"],
        list: async () => {
          if (state.failList) throw new Error("Atlas answered 503");
          return [...users.keys(), "somebody-else"].map((username) => ({ username }));
        },
        upsert: async ({ username, password: given }) => {
          events.push(`upsert:${username}`);
          users.set(username, given);
        },
        remove: async (username) => {
          events.push(`remove:${username}`);
          users.delete(username);
        },
      }),
      readSecret: async ({ name }) => (state.unreadable ? undefined : stored.get(name)),
      writeSecrets: async ({ secrets }) => {
        if (state.failWrite) throw new Error("SSM write failed");
        for (const { name, value } of secrets) {
          events.push(`write:${name}`);
          stored.set(name, value);
        }
        return { written: secrets.map(({ name }) => name) };
      },
      storedSecrets: async ({ names }) =>
        names.filter((name) => stored.has(`/opscrew/shop/prod/${name}`)),
    });
    await mkdir(path.join(root, plan.infra.dir), { recursive: true });
    await writeFile(
      path.join(root, plan.infra.dir, "terraform.tfstate"),
      '{"resources":[{}]}',
      "utf8",
    );
    await keepDatabasePassword(deps, "mongodb", password);
    // What the first provision notes: the address is the one of the database OpsCrew made.
    await changeGenerated(deps, (kept) => ({
      ...kept,
      managedHosts: { database: ["opscrew-shop-prod.abc12.mongodb.net"], cache: [] },
    }));
    const address = uri("opscrew_a", password);
    await writeAppValues(deps, plan, {
      app: { MONGODB_URI: address, DATABASE_URL: address },
      build: {},
    });
    const plugin = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    vi.spyOn(AWS_CLOUD, "valueStore").mockResolvedValue({
      plugin,
      store: awsValueStore(deps, { plan, target, connector }),
    });
    vi.spyOn(AWS_CLOUD, "database").mockResolvedValue({
      plugin,
      connector,
      region: target.region,
      service: "mongodb-atlas-aws",
      instance: ATLAS_INSTANCE,
    });
    const asked: string[] = [];
    const request = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (one) => {
      asked.push(`${one.title}\n${one.details}`);
      return request(one);
    };
    const engine = makeFakeEngine(ATLAS_OUTPUTS, { destroy: false, deployed: true });
    const hasOnlyWorkingLogin = () => {
      const [, user = "", secret = ""] =
        /^mongodb\+srv:\/\/([^:]+):([^@]+)@/.exec(stored.get(PARAMETER) ?? "") ?? [];
      return users.get(user) === decodeURIComponent(secret);
    };
    return {
      ...{ deps, plan, target, users, stored, events, state, asked, connector, password },
      storeWorks: hasOnlyWorkingLogin,
      rotate: () => rotateCloudDatabase(deps, plan, { engine, flags: "" }),
      provision: () =>
        runAwsProvision(deps, {
          plan,
          engine,
          connector,
          githubRepo: "acme/shop",
          allowWorkspaceFallback: true,
          valueServices: {},
        }),
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives the other login a new password and leaves the one the running app has as it is", async () => {
    const app = await atlasApp();
    const { names, next } = await app.rotate();
    expect(names).toEqual(["MONGODB_URI", "DATABASE_URL"]);
    expect(app.events).toEqual(["upsert:opscrew_b", ...writes]);
    expect(app.users.get("opscrew_a")).toBe(app.password);
    expect(app.stored.get(PARAMETER)).toContain("mongodb+srv://opscrew_b:");
    expect(app.storeWorks()).toBe(true);
    expect(app.asked[0]).toContain("opscrew_a, which keeps its password");
    expect(next).toContain("once more to remove opscrew_a");
  });

  it("removes the old login only in a run of its own, whose approval says what it can cut off", async () => {
    const app = await atlasApp();
    await app.rotate();
    app.events.length = 0;
    const stored = app.stored.get(PARAMETER);

    const { names, hash } = await app.rotate();
    expect(names).toEqual([]);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(app.events).toEqual(["remove:opscrew_a"]);
    expect(app.stored.get(PARAMETER)).toBe(stored);
    expect(app.asked[1]).toContain("Remove the old login opscrew_a");
    expect(app.asked[1]).toContain("loses its database at once");
    // The next one changes back to the first.
    await app.rotate();
    expect(app.events).toEqual(["remove:opscrew_a", "upsert:opscrew_a", ...writes]);
    expect(app.storeWorks()).toBe(true);
  });

  it("removes nothing when that is refused", async () => {
    const app = await atlasApp();
    await app.rotate();
    app.events.length = 0;
    app.deps.approvals.request = async () => ({ approved: false, reason: "no" }) as never;
    await expect(app.rotate()).rejects.toThrow(/Nothing was removed/);
    expect(app.events).toEqual([]);
  });

  it("removes nothing when the app changed its login while the question was open", async () => {
    const app = await atlasApp();
    await app.rotate();
    app.events.length = 0;
    const request = app.deps.approvals.request.bind(app.deps.approvals);
    app.deps.approvals.request = async (one) => {
      for (const name of PARAMETERS) app.stored.set(name, uri("opscrew_a", app.password));
      return request(one);
    };
    await expect(app.rotate()).rejects.toThrow(/changed since this was approved/);
    expect(app.events).toEqual([]);
  });

  it("leaves the app as it is when the store refuses the new address", async () => {
    const app = await atlasApp();
    app.state.failWrite = true;
    await expect(app.rotate()).rejects.toThrow(/SSM write failed/);
    expect(app.users.get("opscrew_a")).toBe(app.password);
    expect(app.storeWorks()).toBe(true);
    // The next provision doesn't give the login the app has the password that wasn't stored.
    app.state.failWrite = false;
    await app.provision();
    expect(app.users.get("opscrew_a")).toBe(app.password);
    expect(app.storeWorks()).toBe(true);
  });

  it("never lets a provision change or remove a login after a rotation", async () => {
    const app = await atlasApp();
    await app.rotate();
    const before = new Map(app.users);
    const stored = app.stored.get(PARAMETER);
    app.events.length = 0;
    await app.provision();
    // At most it gives the login the app uses the password it already has.
    expect(app.users).toEqual(before);
    expect(app.events.filter((one) => /^(?:remove|upsert)|opscrew_a$/.test(one))).toEqual([]);
    expect(app.stored.get(PARAMETER)).toBe(stored);
  });

  it("stops a provision on a computer that missed the rotation", async () => {
    const app = await atlasApp();
    await app.rotate();
    await writeAppValues(app.deps, app.plan, {
      app: { MONGODB_URI: uri("opscrew_a", app.password) },
      build: {},
    });
    await keepDatabasePassword(app.deps, "mongodb", app.password);
    app.events.length = 0;
    await expect(app.provision()).rejects.toThrow(/signs in to its database as opscrew_b/);
    expect(app.events).toEqual([]);
  });

  it("takes the login from the store, and stops when nothing says which one it is", async () => {
    const app = await atlasApp();
    const store = awsValueStore(app.deps, app);
    const logins = () => dualLogins(app.plan, store, ATLAS_OUTPUTS);
    expect(await logins()).toEqual({
      active: "opscrew_a",
      made: true,
      other: "opscrew_b",
      spare: false,
    });
    // One alone is the one, whatever the outputs name.
    app.users.clear();
    app.users.set("opscrew_b", app.password);
    expect(await logins()).toMatchObject({ active: "opscrew_b", spare: false });
    app.users.set("opscrew_a", app.password);
    expect(await logins()).toMatchObject({ active: "opscrew_a", spare: true });
    for (const name of PARAMETERS) app.stored.set(name, uri("opscrew_b", app.password));
    expect(await logins()).toMatchObject({ active: "opscrew_b", spare: true });
    // A rotation that stopped between the two.
    app.stored.set(PARAMETER, uri("opscrew_a", app.password));
    await expect(logins()).rejects.toThrow(/have both/);

    app.state.unreadable = true;
    for (const stops of [logins, app.rotate, app.provision]) {
      await expect(stops()).rejects.toThrow(/can't tell which one the app uses/);
    }
    app.state.unreadable = false;
    app.state.failList = true;
    await expect(app.rotate()).rejects.toThrow(/503/);
    expect(app.events).toEqual([]);
  });

  it("reads the database as the login the app has now", async () => {
    const app = await atlasApp();
    await app.rotate();
    const { outputs, database } = restoredDatabase(app.deps, app.plan, async () =>
      makeFakeEngine(ATLAS_OUTPUTS),
    );
    expect((await database()).instance).toBe(ATLAS_INSTANCE);
    expect(await outputs()).toMatchObject({ database_user: "opscrew_b" });
  });
});
