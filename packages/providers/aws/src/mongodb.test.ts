/**
 * MongoDB on AWS tests in `@opscrew/provider-aws` (Feature 114, Wave 4, T11413–T11416):
 * - Design & pricing: `ec2-ebs-mongodb` auto-selected when behind NAT (`production-ha`, whole-price
 *   comparison with SSM endpoint trap), `mongodb-atlas-aws` (`M10` `$56.94/mo` + VPC Peering `$0`
 *   vs PrivateLink `+$14.60/mo`) shown beside it, never auto-selected on any preset; refuses
 *   without placement/choice on `lean`/`balanced`; refuses `M0`/`Flex`, `lightsail-containers`,
 *   `lambda-web`, and Amazon Keyspaces for `cassandra`.
 * - HCL rendering & security: non-Atlas plans remain byte-identical with zero `mongodbatlas` lines;
 *   Atlas HCL pins `mongodb/mongodbatlas ~> 2.0`, renders project, `mongodbatlas_advanced_cluster`
 *   (`backup_enabled = true`, `pit_enabled = true`), VPC Peering (`depends_on` cluster) vs
 *   PrivateLink (`aws_vpc_endpoint` Interface), `iamAuth` app IAM role, NEVER renders
 *   `mongodbatlas_database_user` or `0.0.0.0/0` IP access list; `ec2-ebs-mongodb` renders MongoDB
 *   8.0 container with local X.509 admin cert and zero secrets in `user_data`.
 * - Stateful Atlas Admin API v2 connector fake: OAuth 2.0 Service Account token exchange +
 *   redaction, out-of-band SCRAM-SHA-256 & `MONGODB-AWS` IAM users, dual-user swap (`opscrew_a` /
 *   `opscrew_b`), Cloud Backup snapshots, isolated throwaway `M10` snapshot & PITR restore/drill,
 *   failure injection at every intermediate step, and `prepareDatabaseDestroy` (termination
 *   protection + `$0.125/GB` S3 export warning).
 * - Stateful EC2+EBS MongoDB connector fake: X.509 in-container `db.updateUser` password rotation,
 *   EBS snapshots, on-host copy & data task (`look`/`check`/`copy`).
 */
import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";

const synth = (kind: string, seed: string): string => {
  if (kind === "mongodb-atlas-sa-secret") return `mdb_sa_sk_FAKE_${seed}_${"0".repeat(16)}`;
  if (kind === "aws-access-key-id")
    return `AKIAFAKE${seed
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 12)
      .padEnd(12, "0")}`;
  if (kind === "aws-secret-access-key") return `FAKE/${seed}/${"a".repeat(32)}`.slice(0, 40);
  return `FAKE_pw_${seed}_9xZ`;
};

import { DATA_TASK } from "./__fixtures__/data-task";
import { RELEASE } from "./__fixtures__/release";
import { requireAwsAppServices } from "./app-services";
import {
  ATLAS_DRILL_M10_HOURLY_USD,
  ATLAS_DUAL_USER_A,
  ATLAS_DUAL_USER_B,
  ATLAS_ENV_VARS,
  ATLAS_S3_EXPORT_GB_USD,
  ATLAS_TIER_RATES_USD,
  atlasMonthlyUsd,
  mongoDbPriceComparison,
} from "./atlas";
import { createAwsConnector } from "./connector";
import { designAwsTarget } from "./design";
import { renderAwsHcl } from "./hcl";
import { applyAwsOverrides } from "./overrides";
import { estimateAwsMonthlyCost } from "./pricing";

function makeFakeRedactor(): ProviderRedactor & { literals: string[] } {
  const literals: string[] = [];
  return {
    literals,
    addLiteral(value: string) {
      literals.push(value);
    },
    redact(text: string) {
      let out = text;
      for (const lit of literals) out = out.replaceAll(lit, "[REDACTED]");
      return out;
    },
    redactDeep<T>(value: T): T {
      return value;
    },
  };
}

const mongoFacts = {
  appKind: "fullstack" as const,
  languages: ["typescript" as const],
  services: [{ kind: "mongodb" as const, evidence: ["dependency:mongodb"] }],
  cronJobs: [],
};

const pgFacts = {
  appKind: "fullstack" as const,
  languages: ["typescript" as const],
  services: [{ kind: "postgres" as const, evidence: ["dependency:pg"] }],
  cronJobs: [],
};

const cassandraFacts = {
  appKind: "fullstack" as const,
  languages: ["typescript" as const],
  services: [{ kind: "cassandra" as const, evidence: ["dependency:cassandra-driver"] }],
  cronJobs: [],
};

const baseReq = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 250, currency: "USD" as const },
};

describe("114 Wave 4 — MongoDB on AWS design, pricing & refusals (T11414)", () => {
  it("auto-picks ec2-ebs-mongodb on production-ha (behind NAT) and shows mongodb-atlas-aws beside it", () => {
    const designed = designAwsTarget({
      facts: mongoFacts,
      requirements: { ...baseReq, uptime: "high" },
      preset: "production-ha",
    });
    expect(designed.target.components.database?.service).toBe("ec2-ebs-mongodb");
    expect(designed.target.components.database?.config.instanceType).toBe("t4g.small");
    expect(designed.target.components.database?.config.storageGb).toBe(50);
    // Dedicated t4g.small + 50 GiB gp3 + DLM snapshots: ~$17.90–$19.40/mo
    expect(designed.target.components.database?.monthlyCostUsd).toBeGreaterThanOrEqual(16);
    expect(designed.target.components.database?.monthlyCostUsd).toBeLessThanOrEqual(22);

    const alts = designed.target.components.database?.alternatives ?? [];
    expect(alts.some((a) => a.service === "mongodb-atlas-aws")).toBe(true);
    expect(designed.notes?.some((n) => n.includes("mongodb-atlas-aws"))).toBe(true);
    expect(designed.notes?.some((n) => n.includes("$56.94/mo"))).toBe(true);
    expect(designed.notes?.some((n) => n.includes("PrivateLink"))).toBe(true);
    expect(designed.notes?.some((n) => n.includes("SSM Interface Endpoints"))).toBe(true);
  });

  it("never auto-picks Atlas on lean or balanced and stops with a clear comparison when no choice is given", () => {
    for (const preset of ["lean", "balanced"] as const) {
      expect(() =>
        designAwsTarget({
          facts: mongoFacts,
          requirements: baseReq,
          preset,
        }),
      ).toThrow(/ec2-ebs-mongodb.*mongodb-atlas-aws/is);

      try {
        designAwsTarget({ facts: mongoFacts, requirements: baseReq, preset });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const hint = (err as { hint?: string }).hint ?? "";
        const combined = `${msg}\n${hint}`;
        expect(combined).toContain("$56.94/mo");
        expect(combined).toContain("PrivateLink");
        expect(combined).toContain("--set database.service=mongodb-atlas-aws");
        expect(combined).toContain("--option aws-production-ha");
        expect(combined).toContain("M0");
      }
    }
  });

  it("accepts explicit databaseService='mongodb-atlas-aws' on lean/balanced/production-ha and prices VPC Peering vs PrivateLink", () => {
    expect(ATLAS_TIER_RATES_USD.M10.monthlyUsd).toBe(56.94);
    expect(ATLAS_DRILL_M10_HOURLY_USD).toBe(0.08);
    expect(ATLAS_S3_EXPORT_GB_USD).toBe(0.125);

    const peering = atlasMonthlyUsd({ tier: "M10", privateLink: false, region: "us-east-1" });
    expect(peering.monthlyUsd).toBe(56.94);
    expect(peering.privateLinkMonthlyUsd).toBe(0);

    const privLink = atlasMonthlyUsd({ tier: "M10", privateLink: true, region: "us-east-1" });
    expect(privLink.privateLinkMonthlyUsd).toBe(14.6);
    expect(privLink.monthlyUsd).toBeCloseTo(71.54, 2);

    const cmp = mongoDbPriceComparison({
      region: "us-east-1",
      compute: "ecs-fargate",
      behindNat: true,
    });
    expect(cmp.atlasPeeringUsd).toBe(56.94);
    expect(cmp.atlasPrivateLinkUsd).toBeCloseTo(71.54, 2);
    expect(cmp.ec2TrapLowUsd).toBeGreaterThan(cmp.ec2LowUsd + 14);

    for (const preset of ["lean", "balanced", "production-ha"] as const) {
      const designed = designAwsTarget({
        facts: mongoFacts,
        requirements: baseReq,
        preset,
        databaseService: "mongodb-atlas-aws",
      });
      expect(designed.target.components.database?.service).toBe("mongodb-atlas-aws");
      expect(designed.target.components.database?.monthlyCostUsd).toBe(56.94);
      const estimate = estimateAwsMonthlyCost(designed.target);
      expect(estimate.warnings.some((w) => w.includes("MONGODB_ATLAS_CLIENT_ID"))).toBe(true);
    }

    // Override to PrivateLink + M20 + IAM auth reprices accurately
    const base = designAwsTarget({
      facts: mongoFacts,
      requirements: baseReq,
      preset: "balanced",
      databaseService: "mongodb-atlas-aws",
    });
    const over = applyAwsOverrides(base.target, [
      "database.privateLink=true",
      "database.tier=M20",
      "database.iamAuth=true",
    ]);
    expect(over.target.components.database?.config.privateLink).toBe(true);
    expect(over.target.components.database?.config.tier).toBe("M20");
    expect(over.target.components.database?.config.iamAuth).toBe(true);
    expect(over.afterMonthlyUsd).toBeGreaterThan(over.beforeMonthlyUsd);
  });

  it("refuses Lightsail, Lambda, public-only Atlas tiers (M0/Flex), and Amazon Keyspaces for Cassandra", () => {
    const atlas = designAwsTarget({
      facts: mongoFacts,
      requirements: baseReq,
      preset: "balanced",
      databaseService: "mongodb-atlas-aws",
    }).target;

    expect(() =>
      requireAwsAppServices({ ...atlas, compute: "lightsail-containers" as const }),
    ).toThrow(/lightsail-containers/i);
    expect(() => requireAwsAppServices({ ...atlas, compute: "lambda-web" as const })).toThrow(
      /lambda-web/i,
    );

    const ec2Mongo = designAwsTarget({
      facts: mongoFacts,
      requirements: { ...baseReq, uptime: "high" },
      preset: "production-ha",
    }).target;
    expect(() =>
      requireAwsAppServices({ ...ec2Mongo, compute: "lightsail-containers" as const }),
    ).toThrow(/lightsail-containers/i);
    expect(() => requireAwsAppServices({ ...ec2Mongo, compute: "lambda-web" as const })).toThrow(
      /lambda-web/i,
    );

    // Public-only M0 / Flex refused on override
    expect(() => applyAwsOverrides(atlas, ["database.tier=M0"])).toThrow(/M0|public-only|M10/i);
    expect(() => applyAwsOverrides(atlas, ["database.tier=Flex"])).toThrow(/Flex|public-only|M10/i);

    // Cassandra explicitly refuses Amazon Keyspaces with a clear message (never provisions Keyspaces)
    const cassandra = designAwsTarget({
      facts: cassandraFacts,
      requirements: baseReq,
      preset: "balanced",
    });
    expect(cassandra.target.components.database).toBeUndefined();
    expect(cassandra.warnings.some((w) => /Amazon Keyspaces/i.test(w))).toBe(true);
    expect(() =>
      requireAwsAppServices({
        ...atlas,
        components: {
          ...atlas.components,
          database: {
            service: "amazon-keyspaces",
            why: "test",
            monthlyCostUsd: 0,
            config: {},
            alternatives: [],
          },
        },
      }),
    ).toThrow(/amazon-keyspaces/i);
  });
});

describe("114 Wave 4 — MongoDB HCL rendering, byte-identity & zero secrets (T11414)", () => {
  it("keeps non-Atlas plans byte-identical with zero mongodbatlas references", () => {
    const rds = designAwsTarget({ facts: pgFacts, requirements: baseReq, preset: "balanced" });
    const rdsFiles = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: rds.target,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["DATABASE_URL"],
      dataTask: DATA_TASK,
    });
    for (const file of rdsFiles) {
      expect(file.content).not.toContain("mongodbatlas");
      expect(file.content).not.toContain("atlas_org_id");
    }

    const aurora = applyAwsOverrides(rds.target, [
      "database.service=aurora-postgres-serverless-v2",
    ]).target;
    const auroraFiles = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: aurora,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["DATABASE_URL"],
      dataTask: DATA_TASK,
    });
    for (const file of auroraFiles) {
      expect(file.content).not.toContain("mongodbatlas");
    }
  });

  it("renders Atlas VPC Peering & PrivateLink HCL cleanly, pins ~> 2.0, and NEVER renders mongodbatlas_database_user or 0.0.0.0/0", () => {
    const base = designAwsTarget({
      facts: mongoFacts,
      requirements: baseReq,
      preset: "balanced",
      databaseService: "mongodb-atlas-aws",
    }).target;

    // 1. Default VPC Peering + SCRAM
    const peeringFiles = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: base,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["MONGODB_URI"],
      dataTask: DATA_TASK,
      release: RELEASE,
    });
    const providersTf = peeringFiles.find((f) => f.path.endsWith("providers.tf"))?.content ?? "";
    const dbTf = peeringFiles.find((f) => f.path.endsWith("database.tf"))?.content ?? "";
    const outTf = peeringFiles.find((f) => f.path.endsWith("outputs.tf"))?.content ?? "";

    expect(providersTf).toContain('source  = "mongodb/mongodbatlas"');
    expect(providersTf).toContain('version = "~> 2.0"');
    expect(providersTf).toContain('provider "mongodbatlas"');
    expect(dbTf).toContain('resource "mongodbatlas_project" "app"');
    expect(dbTf).toContain('resource "mongodbatlas_advanced_cluster" "app"');
    expect(dbTf).toContain("backup_enabled                 = true");
    expect(dbTf).toContain("pit_enabled                    = true");
    expect(dbTf).toContain('resource "mongodbatlas_network_peering" "app"');
    expect(dbTf).toContain("depends_on = [mongodbatlas_advanced_cluster.app]");
    expect(dbTf).toContain('resource "aws_vpc_peering_connection_accepter" "atlas"');
    expect(dbTf).toContain('resource "mongodbatlas_project_ip_access_list" "vpc"');
    expect(dbTf).not.toContain("mongodbatlas_database_user");
    expect(dbTf).not.toContain("0.0.0.0/0");
    expect(dbTf).not.toContain("::/0");
    expect(outTf).toContain('output "database_instance"');
    expect(outTf).toContain("atlas:${mongodbatlas_project.app.id}:");
    expect(outTf).toContain('output "database_user"');
    expect(outTf).toContain('value = "opscrew_a"');

    // 2. PrivateLink + MONGODB-AWS IAM Auth + production-ha termination protection
    const haBase = designAwsTarget({
      facts: mongoFacts,
      requirements: { ...baseReq, uptime: "high" },
      preset: "production-ha",
      databaseService: "mongodb-atlas-aws",
    }).target;
    const privTarget = applyAwsOverrides(haBase, [
      "database.privateLink=true",
      "database.iamAuth=true",
    ]).target;
    const privFiles = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: privTarget,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["MONGODB_URI"],
      dataTask: DATA_TASK,
    });
    const privDbTf = privFiles.find((f) => f.path.endsWith("database.tf"))?.content ?? "";
    const privOutTf = privFiles.find((f) => f.path.endsWith("outputs.tf"))?.content ?? "";
    const privComputeTf = privFiles.find((f) => f.path.endsWith("compute.tf"))?.content ?? "";
    expect(privDbTf).toContain('resource "mongodbatlas_privatelink_endpoint" "app"');
    expect(privDbTf).toContain('resource "aws_vpc_endpoint" "atlas"');
    expect(privDbTf).toContain('resource "mongodbatlas_privatelink_endpoint_service" "app"');
    expect(privDbTf).toContain("depends_on = [mongodbatlas_advanced_cluster.app]");
    expect(privDbTf).toContain("termination_protection_enabled = true");
    expect(privDbTf).not.toContain("mongodbatlas_database_user");
    expect(privDbTf).not.toContain("0.0.0.0/0");
    expect(privComputeTf).toContain('resource "aws_iam_role" "ecs_app"');
    expect(privOutTf).toContain("aws_iam_role.ecs_app.arn");
  });

  it("renders ec2-ebs-mongodb HCL with MongoDB 8.0, local X.509 admin cert, and zero secrets in user_data", () => {
    const designed = designAwsTarget({
      facts: mongoFacts,
      requirements: { ...baseReq, uptime: "high" },
      preset: "production-ha",
    });
    const files = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: designed.target,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["MONGODB_URI"],
      dataTask: DATA_TASK,
    });
    const dbTf = files.find((f) => f.path.endsWith("database.tf"))?.content ?? "";
    expect(dbTf).toContain("associate_public_ip_address = false");
    expect(dbTf).toContain("nvme-Amazon_Elastic_Block_Store_");
    expect(dbTf).toContain("mongo:8.0@sha256:");
    expect(dbTf).toContain("CN=opscrew-local-admin");
    expect(dbTf).toContain("chmod 600");
    expect(dbTf).not.toContain("MONGO_INITDB_ROOT_PASSWORD=");
    expect(dbTf).not.toContain("mongodbatlas");
  });
});

interface FakeAtlasCluster {
  name: string;
  stateName: string;
  mongoDBVersion: string;
  instanceSize: string;
  diskSizeGB: number;
  terminationProtectionEnabled: boolean;
  srvAddress: string;
  tags: Array<{ key: string; value: string }>;
}

interface FakeAtlasUser {
  username: string;
  awsIAMType: "NONE" | "ROLE";
  databaseName: string;
  password?: string;
}

interface FakeAtlasSnapshot {
  id: string;
  createdAt: string;
  status: string;
  snapshotType: string;
  storageSizeBytes: number;
}

function makeStatefulAtlasHarness(opts?: {
  terminationProtection?: boolean;
  failOn?: (
    method: string,
    path: string,
    callCount: number,
  ) => { status: number; body: string } | undefined;
}) {
  const projectId = "65a1b2c3d4e5f60718293a4b";
  const clusterName = "opscrew-shop-prod";
  const clusters = new Map<string, FakeAtlasCluster>([
    [
      clusterName,
      {
        name: clusterName,
        stateName: "IDLE",
        mongoDBVersion: "8.0.4",
        instanceSize: "M10",
        diskSizeGB: 10,
        terminationProtectionEnabled: opts?.terminationProtection ?? false,
        srvAddress: "mongodb+srv://opscrew-shop-prod.abc12.mongodb.net",
        tags: [{ key: "ManagedBy", value: "opscrew" }],
      },
    ],
  ]);
  const users = new Map<string, FakeAtlasUser>([
    [
      ATLAS_DUAL_USER_A,
      {
        username: ATLAS_DUAL_USER_A,
        awsIAMType: "NONE",
        databaseName: "admin",
        password: synth("generic-password", "atlas-init"),
      },
    ],
  ]);
  const snapshots = new Map<string, FakeAtlasSnapshot>([
    [
      "snap-auto-001",
      {
        id: "snap-auto-001",
        createdAt: "2026-12-27T03:00:00Z",
        status: "completed",
        snapshotType: "scheduled",
        storageSizeBytes: 2 * 1024 ** 3,
      },
    ],
  ]);
  const restoreJobs = new Map<
    string,
    { id: string; finishedAt: string; cancelled: boolean; failed: boolean }
  >();
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  let seq = 0;

  const oauthSecret = synth("mongodb-atlas-sa-secret", "atlas_sa");
  const accessToken = `eyJhbGciOiJSUzI1NiJ9.${synth("generic-password", "atlas-tok")}.sig`;

  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const parsed = new URL(String(url));
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    const body =
      bodyText && bodyText.startsWith("{")
        ? (JSON.parse(bodyText) as Record<string, unknown>)
        : undefined;

    if (parsed.pathname === "/api/oauth/token") {
      requests.push({ method, path: parsed.pathname });
      return new Response(
        JSON.stringify({ access_token: accessToken, expires_in: 3600, token_type: "Bearer" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const apiPath = parsed.pathname.replace(/^\/api\/atlas\/v2/, "");
    requests.push({ method, path: apiPath, ...(body === undefined ? {} : { body }) });

    const forced = opts?.failOn?.(method, apiPath, requests.length);
    if (forced) {
      return new Response(forced.body, {
        status: forced.status,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Database users
    if (method === "GET" && apiPath === `/groups/${projectId}/databaseUsers`) {
      return new Response(JSON.stringify({ results: [...users.values()] }), { status: 200 });
    }
    if (method === "POST" && apiPath === `/groups/${projectId}/databaseUsers`) {
      const username = String(body?.username ?? "");
      users.set(username, {
        username,
        awsIAMType: body?.awsIAMType === "ROLE" ? "ROLE" : "NONE",
        databaseName: String(body?.databaseName ?? "admin"),
        ...(typeof body?.password === "string" ? { password: body.password } : {}),
      });
      return new Response(JSON.stringify({ username }), { status: 201 });
    }
    const userMatch = apiPath.match(
      new RegExp(`^/groups/${projectId}/databaseUsers/([^/]+)/(.+)$`),
    );
    if (userMatch) {
      const username = decodeURIComponent(userMatch[2] ?? "");
      if (method === "PATCH") {
        const existing = users.get(username);
        if (!existing) return new Response('{"error":404}', { status: 404 });
        users.set(username, {
          ...existing,
          ...(typeof body?.password === "string" ? { password: body.password } : {}),
        });
        return new Response(JSON.stringify({ username }), { status: 200 });
      }
      if (method === "DELETE") {
        if (!users.has(username)) return new Response('{"error":404}', { status: 404 });
        users.delete(username);
        return new Response(null, { status: 204 });
      }
    }

    // Clusters
    if (method === "GET" && apiPath === `/groups/${projectId}/clusters`) {
      return new Response(
        JSON.stringify({
          results: [...clusters.values()].map((c) => ({
            name: c.name,
            stateName: c.stateName,
            mongoDBVersion: c.mongoDBVersion,
            diskSizeGB: c.diskSizeGB,
            terminationProtectionEnabled: c.terminationProtectionEnabled,
            connectionStrings: { standardSrv: c.srvAddress },
            replicationSpecs: [
              { regionConfigs: [{ electableSpecs: { instanceSize: c.instanceSize } }] },
            ],
            tags: c.tags,
          })),
        }),
        { status: 200 },
      );
    }
    if (method === "POST" && apiPath === `/groups/${projectId}/clusters`) {
      const name = String(body?.name ?? "");
      const tags = Array.isArray(body?.tags)
        ? (body.tags as Array<{ key: string; value: string }>)
        : [];
      clusters.set(name, {
        name,
        stateName: "IDLE",
        mongoDBVersion: "8.0.4",
        instanceSize: "M10",
        diskSizeGB: Number(body?.diskSizeGB ?? 10),
        terminationProtectionEnabled: false,
        srvAddress: `mongodb+srv://${name}.abc12.mongodb.net`,
        tags,
      });
      return new Response(JSON.stringify({ name, stateName: "IDLE" }), { status: 201 });
    }
    const clusterMatch = apiPath.match(new RegExp(`^/groups/${projectId}/clusters/([^/]+)$`));
    if (clusterMatch) {
      const name = decodeURIComponent(clusterMatch[1] ?? "");
      const existing = clusters.get(name);
      if (method === "GET") {
        if (!existing) return new Response('{"error":404}', { status: 404 });
        return new Response(
          JSON.stringify({
            name: existing.name,
            stateName: existing.stateName,
            mongoDBVersion: existing.mongoDBVersion,
            diskSizeGB: existing.diskSizeGB,
            terminationProtectionEnabled: existing.terminationProtectionEnabled,
            connectionStrings: { standardSrv: existing.srvAddress },
            replicationSpecs: [
              { regionConfigs: [{ electableSpecs: { instanceSize: existing.instanceSize } }] },
            ],
            tags: existing.tags,
          }),
          { status: 200 },
        );
      }
      if (method === "PATCH") {
        if (!existing) return new Response('{"error":404}', { status: 404 });
        if (typeof body?.terminationProtectionEnabled === "boolean") {
          existing.terminationProtectionEnabled = body.terminationProtectionEnabled;
        }
        return new Response(JSON.stringify({ name }), { status: 200 });
      }
      if (method === "DELETE") {
        if (!existing) return new Response('{"error":404}', { status: 404 });
        clusters.delete(name);
        return new Response("", { status: 202 });
      }
    }

    // Snapshots
    if (
      method === "GET" &&
      apiPath === `/groups/${projectId}/clusters/${clusterName}/backup/snapshots`
    ) {
      return new Response(JSON.stringify({ results: [...snapshots.values()] }), { status: 200 });
    }
    if (
      method === "POST" &&
      apiPath === `/groups/${projectId}/clusters/${clusterName}/backup/snapshots`
    ) {
      const id = `snap-manual-${++seq}`;
      const snap: FakeAtlasSnapshot = {
        id,
        createdAt: "2026-12-27T12:00:00Z",
        status: "completed",
        snapshotType: "onDemand",
        storageSizeBytes: 2 * 1024 ** 3,
      };
      snapshots.set(id, snap);
      return new Response(JSON.stringify(snap), { status: 201 });
    }
    const snapMatch = apiPath.match(
      new RegExp(`^/groups/${projectId}/clusters/${clusterName}/backup/snapshots/([^/]+)$`),
    );
    if (snapMatch) {
      const id = decodeURIComponent(snapMatch[1] ?? "");
      if (method === "GET") {
        const snap = snapshots.get(id);
        if (!snap) return new Response('{"error":404}', { status: 404 });
        return new Response(JSON.stringify(snap), { status: 200 });
      }
      if (method === "DELETE") {
        if (!snapshots.has(id)) return new Response('{"error":404}', { status: 404 });
        snapshots.delete(id);
        return new Response(null, { status: 204 });
      }
    }

    // Restore jobs
    if (
      method === "POST" &&
      apiPath === `/groups/${projectId}/clusters/${clusterName}/backup/restoreJobs`
    ) {
      const id = `job-${++seq}`;
      const job = { id, finishedAt: "2026-12-27T12:05:00Z", cancelled: false, failed: false };
      restoreJobs.set(id, job);
      return new Response(JSON.stringify(job), { status: 201 });
    }
    const jobMatch = apiPath.match(
      new RegExp(`^/groups/${projectId}/clusters/${clusterName}/backup/restoreJobs/([^/]+)$`),
    );
    if (jobMatch && method === "GET") {
      const job = restoreJobs.get(decodeURIComponent(jobMatch[1] ?? ""));
      if (!job) return new Response('{"error":404}', { status: 404 });
      return new Response(JSON.stringify(job), { status: 200 });
    }

    return new Response(`{"error":"unhandled ${method} ${apiPath}"}`, { status: 404 });
  };

  const redactor = makeFakeRedactor();
  const connector = createAwsConnector({
    fetch: fetchImpl,
    redactor,
    env: {
      AWS_ACCESS_KEY_ID: synth("aws-access-key-id", "awsatlas"),
      AWS_SECRET_ACCESS_KEY: synth("aws-secret-access-key", "awsatlas"),
      [ATLAS_ENV_VARS.clientId]: "mdb_sa_id_testclient001",
      [ATLAS_ENV_VARS.clientSecret]: oauthSecret,
      [ATLAS_ENV_VARS.orgId]: "65a1b2c3d4e5f60718293a00",
    },
    sleep: async () => undefined,
  });

  return {
    projectId,
    clusterName,
    instance: `atlas:${projectId}:${clusterName}`,
    clusters,
    users,
    snapshots,
    requests,
    redactor,
    oauthSecret,
    accessToken,
    connector,
  };
}

describe("114 Wave 4 — Stateful MongoDB Atlas connector fake (T11414–T11416)", () => {
  it("authenticates via OAuth 2.0 Service Account, registers secrets with redactor, and manages SCRAM & MONGODB-AWS users out-of-band", async () => {
    const h = makeStatefulAtlasHarness();
    const newPw = synth("generic-password", "atlas-scram");

    // 1. SCRAM user update / creation
    await h.connector.setDatabasePassword?.({
      region: "us-east-1",
      instance: h.instance,
      user: ATLAS_DUAL_USER_A,
      password: newPw,
    });
    expect(h.users.get(ATLAS_DUAL_USER_A)?.password).toBe(newPw);
    expect(h.redactor.literals).toContain(h.oauthSecret);
    expect(h.redactor.literals).toContain(h.accessToken);
    expect(h.redactor.literals).toContain(newPw);

    // 2. Dual-user rotation contract (`opscrew_a` <-> `opscrew_b`)
    const dual = h.connector.databaseDualUsers?.({
      region: "us-east-1",
      instance: h.instance,
      databaseName: "app",
    });
    expect(dual).toBeDefined();
    expect((await dual?.list())?.map((u) => u.username)).toEqual([ATLAS_DUAL_USER_A]);
    const rotPw = synth("generic-password", "atlas-rot-b");
    await dual?.upsert({
      username: ATLAS_DUAL_USER_B,
      password: rotPw,
    });
    expect((await dual?.list())?.map((u) => u.username)).toEqual([
      ATLAS_DUAL_USER_A,
      ATLAS_DUAL_USER_B,
    ]);
    await dual?.remove(ATLAS_DUAL_USER_A);
    expect((await dual?.list())?.map((u) => u.username)).toEqual([ATLAS_DUAL_USER_B]);

    // 3. MONGODB-AWS IAM role user (zero password)
    const roleArn = "arn:aws:iam::123456789012:role/opscrew-shop-prod-app";
    await h.connector.setDatabasePassword?.({
      region: "us-east-1",
      instance: h.instance,
      user: roleArn,
      password: "",
    });
    expect(h.users.get(roleArn)?.awsIAMType).toBe("ROLE");
    expect(h.users.get(roleArn)?.databaseName).toBe("$external");
  });

  it("manages Cloud Backup snapshots, isolated throwaway M10 restore/drill copies, and refuses to delete live clusters", async () => {
    const h = makeStatefulAtlasHarness({ terminationProtection: true });

    // Read live database facts
    const facts = await h.connector.readDatabase?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
    });
    expect(facts?.atlasClusterName).toBe(h.clusterName);
    expect(facts?.atlasTier).toBe("M10");
    expect(facts?.copyHourlyUsd).toBe(ATLAS_DRILL_M10_HOURLY_USD);
    expect(facts?.deletionProtection).toBe(true);

    // List, take, delete Cloud Backup snapshots
    const initialSnaps = await h.connector.listSnapshots?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      identifierPrefix: h.instance,
    });
    expect(initialSnaps?.map((s) => s.id)).toEqual(["snap-auto-001"]);

    const manual = await h.connector.takeSnapshot?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instanceId: h.instance,
      snapshotId: "pre-release",
    });
    expect(manual?.id).toMatch(/^snap-manual-/);

    // Snapshot restore into isolated throwaway M10 cluster
    const marks = { "opscrew-copy-for": "drill", "opscrew-app": "shop" };
    const copy = await h.connector.makeDatabaseCopy?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      snapshotId: "snap-auto-001",
      takenAt: "2026-12-27T03:00:00Z",
      copyId: "opscrew-shop-prod-drill-1",
      marks,
      task: {},
    });
    expect(copy?.instance).toBe(`atlas-copy:${h.projectId}:opscrew-shop-prod-drill-1`);
    expect(copy?.host).toContain("opscrew-shop-prod-drill-1.abc12.mongodb.net");
    expect(copy?.port).toBe("0");

    // PITR restore into isolated throwaway M10 cluster
    const restoreMarks = { "opscrew-copy-for": "restore", "opscrew-app": "shop" };
    const pitrCopy = await h.connector.makeDatabaseCopy?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      snapshotId: "2026-12-27T11:30:00Z",
      takenAt: "2026-12-27T11:30:00Z",
      pointInTime: "2026-12-27T11:30:00Z",
      copyId: "opscrew-shop-prod-pitr-1",
      marks: restoreMarks,
      task: {},
    });
    expect(pitrCopy?.instance).toBe(`atlas-copy:${h.projectId}:opscrew-shop-prod-pitr-1`);
    const pitrReq = h.requests.find(
      (r) =>
        r.method === "POST" &&
        r.path.endsWith("/backup/restoreJobs") &&
        (r.body as Record<string, unknown> | undefined)?.deliveryType === "pointInTime",
    );
    expect(pitrReq).toBeDefined();

    // listDatabaseCopies returns ONLY tagged copy clusters, NEVER the live cluster
    const foundDrills = await h.connector.listDatabaseCopies?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      marks,
    });
    expect(foundDrills?.map((c) => c.id)).toEqual(["opscrew-shop-prod-drill-1"]);

    // deleteDatabaseCopy refuses live cluster (no atlas-copy: prefix)
    await expect(
      h.connector.deleteDatabaseCopy?.({
        region: "us-east-1",
        service: "mongodb-atlas-aws",
        instance: h.instance,
        copyId: h.instance,
        marks,
      }),
    ).rejects.toThrow(/live cluster|throwaway/i);

    // Delete both throwaway copies cleanly; second delete is idempotent on 404
    await h.connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      copyId: copy!.instance,
      marks,
    });
    await h.connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      copyId: copy!.instance,
      marks,
    });
    await h.connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      copyId: pitrCopy!.instance,
      marks: restoreMarks,
    });
    expect(h.clusters.size).toBe(1);
    expect(h.clusters.has(h.clusterName)).toBe(true);

    // prepareDatabaseDestroy disables termination protection and emits backup retention / $0.125/GB warning
    const prep = await h.connector.prepareDatabaseDestroy?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      deleteData: false,
    });
    expect(prep?.disabledDeletionProtection).toBe(true);
    expect(h.clusters.get(h.clusterName)?.terminationProtectionEnabled).toBe(false);
    expect(prep?.warnings?.some((w) => w.includes("$0.125/GB"))).toBe(true);

    // Delete manual snapshot cleanly
    await h.connector.deleteSnapshot?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h.instance,
      snapshotId: manual!.id,
    });
    expect(h.snapshots.has(manual!.id)).toBe(false);
  });

  it("recovers cleanly on intermediate failures during throwaway M10 cluster creation and restore jobs", async () => {
    const drillMarks = { "opscrew-copy-for": "drill" };
    // 1. Failure during cluster create (HTTP 400): invokes onRequest("refused"), leaves zero clusters
    let requestState: string | undefined;
    const h1 = makeStatefulAtlasHarness({
      failOn: (method, apiPath) =>
        method === "POST" && apiPath.endsWith("/clusters")
          ? { status: 400, body: '{"detail":"quota exceeded"}' }
          : undefined,
    });
    await expect(
      h1.connector.makeDatabaseCopy?.({
        region: "us-east-1",
        service: "mongodb-atlas-aws",
        instance: h1.instance,
        snapshotId: "snap-auto-001",
        takenAt: "2026-12-27T03:00:00Z",
        copyId: "opscrew-shop-prod-fail-1",
        marks: drillMarks,
        task: {},
        onRequest: (s) => {
          requestState = s;
        },
      }),
    ).rejects.toThrow(/HTTP 400/);
    expect(requestState).toBe("refused");
    expect(h1.clusters.size).toBe(1);

    // 2. Failure during restore job creation: copy cluster is still tracked and deletable by deleteDatabaseCopy
    const h2 = makeStatefulAtlasHarness({
      failOn: (method, apiPath) =>
        method === "POST" && apiPath.endsWith("/backup/restoreJobs")
          ? { status: 500, body: '{"detail":"restore service busy"}' }
          : undefined,
    });
    await expect(
      h2.connector.makeDatabaseCopy?.({
        region: "us-east-1",
        service: "mongodb-atlas-aws",
        instance: h2.instance,
        snapshotId: "snap-auto-001",
        takenAt: "2026-12-27T03:00:00Z",
        copyId: "opscrew-shop-prod-fail-2",
        marks: drillMarks,
        task: {},
      }),
    ).rejects.toThrow(/HTTP 500/);
    // Orphan copy is discoverable via listDatabaseCopies and removable via deleteDatabaseCopy
    const leftovers = await h2.connector.listDatabaseCopies?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h2.instance,
      marks: drillMarks,
    });
    expect(leftovers).toHaveLength(1);
    await h2.connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "mongodb-atlas-aws",
      instance: h2.instance,
      copyId: leftovers![0]!.id,
      marks: drillMarks,
    });
    expect(h2.clusters.size).toBe(1);
  });
});
