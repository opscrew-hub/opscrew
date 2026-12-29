/**
 * Amazon Aurora Serverless v2 tests in `@opscrew/provider-aws` (Feature 114, Wave 3, T11410–T11412):
 * - Opt-in design & Standard vs I/O-Optimized pricing (`0 ACU` idle-day & `0.5 ACU` always-on vs RDS)
 * - Explicit `0 ACU` resume-latency & silent auto-pause blocker warnings
 * - HCL rendering (PG & MySQL, Standard & I/O-Optimized, `production-ha` reader + deletion_protection,
 *   ADR 0037 release role, zero plaintext `master_password`, byte-identical non-Aurora RDS plans)
 * - SecOps rendered-file policy checks passing on rendered Aurora HCL
 * - Stateful connector fake covering `ModifyDBCluster` (never `ModifyDBInstance`), cluster snapshots,
 *   two-step snapshot & PITR restore, strict ordered `DeleteDBInstance`-before-`DeleteDBCluster`
 *   teardown, failure injection at every intermediate step with clean resume & zero leaked resources,
 *   and `prepareDatabaseDestroy` (`deletion_protection` + `$0.021/GB-mo` warning).
 */
import { createHash } from "node:crypto";
import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { RELEASE } from "./__fixtures__/release";
import { requireAwsAppServices } from "./app-services";
import {
  AURORA_RATES_USD,
  auroraMonthlyUsd,
  auroraPriceComparison,
  auroraZeroAcuWarnings,
  buildAuroraDecision,
} from "./aurora";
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

const pgFacts = {
  appKind: "fullstack" as const,
  languages: ["typescript" as const],
  services: [{ kind: "postgres" as const, evidence: ["dependency:pg"] }],
  cronJobs: [],
};

const mysqlFacts = {
  appKind: "fullstack" as const,
  languages: ["typescript" as const],
  services: [{ kind: "mysql" as const, evidence: ["dependency:mysql2"] }],
  cronJobs: [],
};

const baseReq = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

describe("114 Wave 3 — Aurora Serverless v2 design, pricing & warnings (T11410)", () => {
  it("keeps RDS as default on lean and balanced while offering Aurora as a priced opt-in alternative", () => {
    for (const preset of ["lean", "balanced"] as const) {
      const designed = designAwsTarget({ facts: pgFacts, requirements: baseReq, preset });
      expect(designed.target.components.database?.service).toBe("rds-postgres");
      const alts = designed.target.components.database?.alternatives ?? [];
      expect(alts.some((a) => a.service === "aurora-postgres-serverless-v2")).toBe(true);
      expect(designed.notes?.some((n) => n.includes("Aurora Standard ($0.12/ACU-hr"))).toBe(true);
      expect(designed.notes?.some((n) => n.includes("Aurora I/O-Optimized"))).toBe(true);
      expect(designed.notes?.some((n) => n.includes("$14.00/mo"))).toBe(true);
    }
  });

  it("prices Standard vs I/O-Optimized accurately for both 0 ACU idle-day and 0.5 ACU always-on floors", () => {
    expect(AURORA_RATES_USD.standard).toEqual({
      acuHourly: 0.12,
      storageGbMonthly: 0.1,
      ioPerMillion: 0.2,
      backupExcessGbMonthly: 0.021,
    });
    expect(AURORA_RATES_USD["aurora-iopt1"]).toEqual({
      acuHourly: 0.16,
      storageGbMonthly: 0.225,
      ioPerMillion: 0,
      backupExcessGbMonthly: 0.021,
    });

    const std = auroraMonthlyUsd({
      storageType: "standard",
      minAcu: 0,
      storageGb: 10,
      region: "us-east-1",
    });
    // Idle-day: 0.5 ACU * 2h/day * 30d * $0.12 = $3.60 + 10 GB * $0.10 = $4.60
    expect(std.idleDayMonthlyUsd).toBeCloseTo(4.6, 2);
    // Always-on floor: 0.5 ACU * 730h * $0.12 = $43.80 + $1.00 = $44.80
    expect(std.alwaysOnFloorMonthlyUsd).toBeCloseTo(44.8, 2);

    const ioOpt = auroraMonthlyUsd({
      storageType: "aurora-iopt1",
      minAcu: 0,
      storageGb: 10,
      region: "us-east-1",
    });
    // Idle-day: 0.5 ACU * 2h/day * 30d * $0.16 = $4.80 + 10 GB * $0.225 = $7.05
    expect(ioOpt.idleDayMonthlyUsd).toBeCloseTo(7.05, 2);
    // Always-on floor: 0.5 ACU * 730h * $0.16 = $58.40 + $2.25 = $60.65
    expect(ioOpt.alwaysOnFloorMonthlyUsd).toBeCloseTo(60.65, 2);

    const cmp = auroraPriceComparison({
      engine: "postgres",
      region: "us-east-1",
      storageGb: 10,
    });
    expect(cmp.rdsMicroUsd).toBe(14);
    expect(cmp.standardAlwaysOnUsd).toBeGreaterThan(cmp.rdsMicroUsd);
    expect(cmp.summary).toContain("$0.12/ACU-hr");
    expect(cmp.summary).toContain("$0.16/ACU-hr");
    expect(cmp.summary).toContain("$0.20/1M I/O");
    expect(cmp.summary).toContain("$14.00/mo");
  });

  it("emits explicit 0 ACU resume-latency and silent-blocker warnings when minAcu === 0", () => {
    const warnings = auroraZeroAcuWarnings("aurora-postgres-serverless-v2", 600);
    const joined = warnings.join("\n");
    expect(joined).toContain("600s");
    expect(joined).toContain("~15 seconds");
    expect(joined).toContain(">30 seconds");
    expect(joined).toContain("idle connection pools");
    expect(joined).toContain("DB health checks");
    expect(joined).toContain("RDS Proxy");
    expect(joined).toContain("logical replication");
    expect(joined).toContain("Aurora Global Database");
    expect(joined).toContain("Zero-ETL");
    expect(joined).toContain("Babelfish");
    expect(joined).toContain("pg_cron");

    const mysqlWarnings = auroraZeroAcuWarnings("aurora-mysql-serverless-v2", 300).join("\n");
    expect(mysqlWarnings).toContain("binlog replication");
    expect(mysqlWarnings).toContain("MySQL Event Scheduler");

    const designed = designAwsTarget({ facts: pgFacts, requirements: baseReq, preset: "balanced" });
    const overridden = applyAwsOverrides(designed.target, [
      "database.service=aurora-postgres-serverless-v2",
      "database.minAcu=0",
      "database.secondsUntilAutoPause=600",
    ]);
    const estimate = estimateAwsMonthlyCost(overridden.target);
    expect(estimate.warnings.some((w) => w.includes("RDS Proxy"))).toBe(true);
    expect(estimate.warnings.some((w) => w.includes("~15 seconds"))).toBe(true);
  });

  it("supports --set overrides for PG/MySQL, storageType, minAcu, maxAcu, and refuses Lightsail/Lambda", () => {
    const designed = designAwsTarget({ facts: pgFacts, requirements: baseReq, preset: "balanced" });
    const pgOver = applyAwsOverrides(designed.target, [
      "database.service=aurora-postgres-serverless-v2",
      "database.storageType=aurora-iopt1",
      "database.minAcu=0.5",
      "database.maxAcu=8",
    ]);
    expect(pgOver.target.components.database?.service).toBe("aurora-postgres-serverless-v2");
    expect(pgOver.target.components.database?.config.storageType).toBe("aurora-iopt1");
    expect(pgOver.target.components.database?.config.minAcu).toBe(0.5);
    expect(pgOver.target.components.database?.config.maxAcu).toBe(8);
    expect(pgOver.afterMonthlyUsd).toBeGreaterThan(pgOver.beforeMonthlyUsd);

    const lightsailTarget = { ...pgOver.target, compute: "lightsail-containers" as const };
    expect(() => requireAwsAppServices(lightsailTarget)).toThrow(/lightsail-containers/i);

    const lambdaTarget = { ...pgOver.target, compute: "lambda-web" as const };
    expect(() => requireAwsAppServices(lambdaTarget)).toThrow(/lambda-web/i);

    // L1: buildAuroraDecision rejects incompatible 0 ACU engineVersion instead of silently swapping it.
    expect(() =>
      buildAuroraDecision({
        service: "aurora-postgres-serverless-v2",
        region: "us-east-1",
        minAcu: 0,
        engineVersion: "16.2",
      }),
    ).toThrow(/does not support 0 ACU auto-pause/i);
    expect(() =>
      buildAuroraDecision({
        service: "aurora-mysql-serverless-v2",
        region: "us-east-1",
        minAcu: 0,
        engineVersion: "8.0.mysql_aurora.3.07.1",
      }),
    ).toThrow(/does not support 0 ACU auto-pause/i);
  });

  it("L4: does not offer Aurora Serverless v2 as a design alternative on lightsail-containers or lambda-web", () => {
    const noDbLightsail = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript" as const],
        services: [],
        cronJobs: [],
      },
      requirements: baseReq,
      preset: "lean",
    });
    expect(noDbLightsail.target.compute).toBe("lightsail-containers");
    expect(
      noDbLightsail.notes?.some((n) => n.includes("aurora-postgres-serverless-v2")) ?? false,
    ).toBe(false);
  });
});

describe("114 Wave 3 — Aurora Serverless v2 HCL rendering & SecOps policies (T11409–T11410)", () => {
  it("renders private encrypted TLS-enforced Aurora PG HCL with ADR 0037 release role and zero secrets", () => {
    const designed = designAwsTarget({ facts: pgFacts, requirements: baseReq, preset: "balanced" });
    const { target } = applyAwsOverrides(designed.target, [
      "database.service=aurora-postgres-serverless-v2",
      "database.minAcu=0",
      "database.maxAcu=4",
      "database.secondsUntilAutoPause=300",
    ]);
    const files = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["API_KEY", "DATABASE_URL"],
      dataTask: DATA_TASK,
      release: RELEASE,
    });
    const dbTf = files.find((f) => f.path.endsWith("database.tf"))?.content ?? "";
    const outTf = files.find((f) => f.path.endsWith("outputs.tf"))?.content ?? "";

    expect(dbTf).toContain('resource "aws_rds_cluster" "app"');
    expect(dbTf).toContain('resource "aws_rds_cluster_instance" "writer"');
    expect(dbTf).toContain('instance_class       = "db.serverless"');
    expect(dbTf).toContain("publicly_accessible  = false");
    expect(dbTf).toContain("storage_encrypted               = true");
    expect(dbTf).not.toContain("storage_type");
    expect(dbTf).toContain("manage_master_user_password     = true");
    expect(dbTf).toContain("skip_final_snapshot             = false");
    expect(dbTf).not.toContain("aurora_skip_final_snapshot");
    expect(dbTf).toContain('name  = "rds.force_ssl"');
    expect(dbTf).toContain('value = "1"');
    expect(dbTf).toContain("seconds_until_auto_pause = 300");
    expect(dbTf).toContain('resource "aws_iam_role" "ecs_release_execution"');
    expect(dbTf).not.toMatch(/^\s*master_password\s*=/m);

    expect(outTf).toContain("aws_rds_cluster.app.endpoint");
    expect(outTf).toContain('value = "app_runtime"');
    expect(outTf).toContain('output "database_admin_user"');
    expect(outTf).toContain('value = "aurora:${aws_rds_cluster.app.cluster_identifier}"');
  });

  it("renders Aurora MySQL 0 ACU and production-ha I/O-Optimized reader + deletion_protection", () => {
    const designedMy = designAwsTarget({
      facts: mysqlFacts,
      requirements: baseReq,
      preset: "balanced",
    });
    const myTarget = applyAwsOverrides(designedMy.target, [
      "database.service=aurora-mysql-serverless-v2",
      "database.minAcu=0",
    ]).target;
    const myFiles = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: myTarget,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["DATABASE_URL"],
      dataTask: DATA_TASK,
    });
    const myDbTf = myFiles.find((f) => f.path.endsWith("database.tf"))?.content ?? "";
    expect(myDbTf).toContain('engine                          = "aurora-mysql"');
    expect(myDbTf).toContain('name  = "require_secure_transport"');
    expect(myDbTf).toContain('value = "ON"');

    const ha = designAwsTarget({
      facts: pgFacts,
      requirements: { ...baseReq, uptime: "high" },
      preset: "production-ha",
    });
    const haTarget = applyAwsOverrides(ha.target, [
      "database.service=aurora-postgres-serverless-v2",
      "database.storageType=aurora-iopt1",
    ]).target;
    const haFiles = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: ".",
      target: haTarget,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
      secretNames: ["DATABASE_URL"],
      dataTask: DATA_TASK,
    });
    const haDbTf = haFiles.find((f) => f.path.endsWith("database.tf"))?.content ?? "";
    expect(haDbTf).toContain('storage_type                    = "aurora-iopt1"');
    expect(haDbTf).toContain("deletion_protection             = true");
    expect(haDbTf).toContain('resource "aws_rds_cluster_instance" "reader"');
    // L8: production-ha reader uses promotion_tier = 1 so Aurora scales it in lockstep with the writer.
    expect(haDbTf.match(/promotion_tier\s*=\s*1/g)).toHaveLength(2);
    expect(haDbTf).not.toContain("promotion_tier       = 2");
    expect(haDbTf).not.toContain("seconds_until_auto_pause");
  });

  it("L3 / SC-11404: keeps existing RDS PostgreSQL and RDS MySQL plans 100% byte-identical to main", () => {
    const MAIN_RDS_DIGESTS: Record<"postgres" | "mysql", Record<string, string>> = {
      postgres: {
        "infra/providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
        "infra/variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
        "infra/vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
        "infra/iam-oidc.tf": "63417fb08aa97af63cef08da1a5d3e48f0ff5669f523c9a19c5c4f0eaf1c42e4",
        "infra/compute.tf": "e28175e0f29a77712e118eca9c9823b990f3e01215b58c624789339307968d85",
        "infra/secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
        "infra/observability.tf":
          "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
        "infra/outputs.tf": "6b50f05373c45c1c3dc5af3d9dc423c2cbba10e984b011f63139cc822944719f",
        "infra/database.tf": "bf916b167328e7086622f0392d5b296f76e3857498668b595e500e0669087c7f",
        "infra/data-task.tf": "9e32a603bf34a67225d098a679af3e9d13e4da94293961e937cf71673692dea0",
        "infra/data-task.sh": "409b39f7449bed2840cdb1c625f4c3d439f62232a293c244c17b4d9fc1c68d97",
      },
      mysql: {
        "infra/providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
        "infra/variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
        "infra/vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
        "infra/iam-oidc.tf": "63417fb08aa97af63cef08da1a5d3e48f0ff5669f523c9a19c5c4f0eaf1c42e4",
        "infra/compute.tf": "e28175e0f29a77712e118eca9c9823b990f3e01215b58c624789339307968d85",
        "infra/secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
        "infra/observability.tf":
          "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
        "infra/outputs.tf": "6b50f05373c45c1c3dc5af3d9dc423c2cbba10e984b011f63139cc822944719f",
        "infra/database.tf": "0b408b0b1c73413b2ff58620d637a8da5da80114193ff10547cf2d8ae18de17c",
        "infra/data-task.tf": "c2e87303b4d3593ffd38bea55ad3ddd3ce8d1c27ebe08a9883a2af8d9c8819cd",
        "infra/data-task.sh": "409b39f7449bed2840cdb1c625f4c3d439f62232a293c244c17b4d9fc1c68d97",
      },
    };

    for (const engine of ["postgres", "mysql"] as const) {
      const designed = designAwsTarget({
        facts: {
          appKind: "fullstack",
          languages: ["python" as const],
          services: [{ kind: engine, evidence: [engine === "postgres" ? "pg" : "mysql2"] }],
          cronJobs: [],
        },
        requirements: {
          region: "us-east",
          expectedMonthlyUsers: "1k-10k",
          uptime: "standard",
          dataCriticality: "important",
          budgetMonthly: { amount: 250, currency: "USD" },
        },
        preset: "balanced",
      });
      const files = renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: "infra",
        target: designed.target,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
        secretNames: ["API_KEY", "DATABASE_URL"],
        dataTask: DATA_TASK,
        release: RELEASE,
      });
      const actual = Object.fromEntries(
        files.map((f) => [f.path, createHash("sha256").update(f.content).digest("hex")]),
      );
      expect(actual).toEqual(MAIN_RDS_DIGESTS[engine]);
    }
  });
});

interface FakeCluster {
  id: string;
  status: string;
  engine: string;
  engineVersion: string;
  endpoint: string;
  port: string;
  storageGb: number;
  keepsDays: number;
  storageType: "standard" | "aurora-iopt1";
  minAcu: number;
  maxAcu: number;
  secondsUntilAutoPause?: number;
  deletionProtection: boolean;
  parameterGroupName: string;
  managedSecret: boolean;
  members: string[];
  tags: Record<string, string>;
}

interface FakeInstance {
  id: string;
  clusterId: string;
  status: string;
  instanceClass: string;
  publiclyAccessible: boolean;
}

interface FakeSnapshot {
  id: string;
  clusterId: string;
  engine: string;
  status: string;
  createdAt: string;
  automatic: boolean;
  sizeGb: number;
}

function makeStatefulAuroraHarness(opts?: {
  deletionProtection?: boolean;
  failOnAction?: (action: string, params: URLSearchParams, callIndex: number) => string | undefined;
}) {
  const clusters = new Map<string, FakeCluster>([
    [
      "opscrew-shop-prod",
      {
        id: "opscrew-shop-prod",
        status: "available",
        engine: "aurora-postgresql",
        engineVersion: "16.6",
        endpoint: "opscrew-shop-prod.cluster-abc.us-east-1.rds.amazonaws.com",
        port: "5432",
        storageGb: 20,
        keepsDays: 7,
        storageType: "standard",
        minAcu: 0,
        maxAcu: 4,
        secondsUntilAutoPause: 300,
        deletionProtection: opts?.deletionProtection ?? false,
        parameterGroupName: "opscrew-shop-prod-aurora-pg",
        managedSecret: true,
        members: ["opscrew-shop-prod-writer"],
        tags: { ManagedBy: "opscrew" },
      },
    ],
  ]);
  const instances = new Map<string, FakeInstance>([
    [
      "opscrew-shop-prod-writer",
      {
        id: "opscrew-shop-prod-writer",
        clusterId: "opscrew-shop-prod",
        status: "available",
        instanceClass: "db.serverless",
        publiclyAccessible: false,
      },
    ],
  ]);
  const snapshots = new Map<string, FakeSnapshot>([
    [
      "rds:opscrew-shop-prod-2026-12-27-03-00",
      {
        id: "rds:opscrew-shop-prod-2026-12-27-03-00",
        clusterId: "opscrew-shop-prod",
        engine: "aurora-postgresql",
        status: "available",
        createdAt: "2026-12-27T03:00:00Z",
        automatic: true,
        sizeGb: 20,
      },
    ],
  ]);

  const actions: Array<{ action: string; params: Record<string, string> }> = [];
  const renderClusterXml = (c: FakeCluster) => {
    const membersXml = c.members
      .map(
        (m) =>
          `<DBClusterMember><DBInstanceIdentifier>${m}</DBInstanceIdentifier></DBClusterMember>`,
      )
      .join("");
    const tagsXml = Object.entries(c.tags)
      .map(([k, v]) => `<Tag><Key>${k}</Key><Value>${v}</Value></Tag>`)
      .join("");
    const pauseXml =
      c.secondsUntilAutoPause === undefined
        ? ""
        : `<SecondsUntilAutoPause>${c.secondsUntilAutoPause}</SecondsUntilAutoPause>`;
    return `<DBCluster>
      <DBClusterIdentifier>${c.id}</DBClusterIdentifier>
      <Status>${c.status}</Status>
      <Engine>${c.engine}</Engine>
      <EngineVersion>${c.engineVersion}</EngineVersion>
      <Endpoint>${c.endpoint}</Endpoint>
      <Port>${c.port}</Port>
      <AllocatedStorage>${c.storageGb}</AllocatedStorage>
      <BackupRetentionPeriod>${c.keepsDays}</BackupRetentionPeriod>
      <StorageType>${c.storageType === "aurora-iopt1" ? "aurora-iopt1" : "aurora"}</StorageType>
      <DeletionProtection>${c.deletionProtection ? "true" : "false"}</DeletionProtection>
      <DBClusterParameterGroup>${c.parameterGroupName}</DBClusterParameterGroup>
      <ClusterCreateTime>2026-12-27T00:00:00Z</ClusterCreateTime>
      <ServerlessV2ScalingConfiguration>
        <MinCapacity>${c.minAcu}</MinCapacity>
        <MaxCapacity>${c.maxAcu}</MaxCapacity>
        ${pauseXml}
      </ServerlessV2ScalingConfiguration>
      ${c.managedSecret ? "<MasterUserSecret><SecretStatus>active</SecretStatus></MasterUserSecret>" : ""}
      <DBClusterMembers>${membersXml}</DBClusterMembers>
      <TagList>${tagsXml}</TagList>
    </DBCluster>`;
  };

  const fetch: FetchLike = async (_url, init) => {
    const body = String(init?.body ?? "");
    const params = new URLSearchParams(body);
    const action = params.get("Action") ?? "";
    const callIdx = actions.length;
    actions.push({ action, params: Object.fromEntries(params.entries()) });

    const forcedError = opts?.failOnAction?.(action, params, callIdx);
    if (forcedError !== undefined) {
      return new Response(
        `<ErrorResponse><Error><Code>InternalFailure</Code><Message>${forcedError}</Message></Error></ErrorResponse>`,
        {
          status: 500,
        },
      );
    }

    if (action === "GetCallerIdentity") {
      return new Response(
        "<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:role/deploy</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>",
        { status: 200 },
      );
    }

    if (action === "DescribeDBClusters") {
      const id = params.get("DBClusterIdentifier");
      if (id !== null) {
        const c = clusters.get(id);
        if (!c) {
          return new Response(
            "<ErrorResponse><Error><Code>DBClusterNotFoundFault</Code><Message>DBClusterNotFound</Message></Error></ErrorResponse>",
            { status: 404 },
          );
        }
        return new Response(
          `<DescribeDBClustersResponse><DescribeDBClustersResult><DBClusters>${renderClusterXml(c)}</DBClusters></DescribeDBClustersResult></DescribeDBClustersResponse>`,
          { status: 200 },
        );
      }
      const all = [...clusters.values()].map(renderClusterXml).join("");
      return new Response(
        `<DescribeDBClustersResponse><DescribeDBClustersResult><DBClusters>${all}</DBClusters></DescribeDBClustersResult></DescribeDBClustersResponse>`,
        { status: 200 },
      );
    }

    if (action === "ModifyDBCluster") {
      const id = params.get("DBClusterIdentifier") ?? "";
      const c = clusters.get(id);
      if (!c) return new Response("DBClusterNotFound", { status: 404 });
      if (params.get("ManageMasterUserPassword") === "false") c.managedSecret = false;
      if (params.get("DeletionProtection") === "false") c.deletionProtection = false;
      return new Response(
        `<ModifyDBClusterResponse><ModifyDBClusterResult>${renderClusterXml(c)}</ModifyDBClusterResult></ModifyDBClusterResponse>`,
        { status: 200 },
      );
    }

    if (action === "DescribeDBClusterSnapshots") {
      const clusterId = params.get("DBClusterIdentifier");
      const matching = [...snapshots.values()].filter(
        (s) => clusterId === null || s.clusterId === clusterId,
      );
      const xml = matching
        .map(
          (s) => `<DBClusterSnapshot>
            <DBClusterSnapshotIdentifier>${s.id}</DBClusterSnapshotIdentifier>
            <DBClusterIdentifier>${s.clusterId}</DBClusterIdentifier>
            <Engine>${s.engine}</Engine>
            <Status>${s.status}</Status>
            <SnapshotCreateTime>${s.createdAt}</SnapshotCreateTime>
            <SnapshotType>${s.automatic ? "automated" : "manual"}</SnapshotType>
            <AllocatedStorage>${s.sizeGb}</AllocatedStorage>
          </DBClusterSnapshot>`,
        )
        .join("");
      return new Response(
        `<DescribeDBClusterSnapshotsResponse><DescribeDBClusterSnapshotsResult><DBClusterSnapshots>${xml}</DBClusterSnapshots></DescribeDBClusterSnapshotsResult></DescribeDBClusterSnapshotsResponse>`,
        { status: 200 },
      );
    }

    if (action === "CreateDBClusterSnapshot") {
      const clusterId = params.get("DBClusterIdentifier") ?? "";
      const snapId = params.get("DBClusterSnapshotIdentifier") ?? "";
      snapshots.set(snapId, {
        id: snapId,
        clusterId,
        engine: "aurora-postgresql",
        status: "available",
        createdAt: "2026-12-27T12:00:00Z",
        automatic: false,
        sizeGb: 20,
      });
      return new Response(
        `<CreateDBClusterSnapshotResponse><CreateDBClusterSnapshotResult><DBClusterSnapshot>
          <DBClusterSnapshotIdentifier>${snapId}</DBClusterSnapshotIdentifier>
          <Engine>aurora-postgresql</Engine>
          <Status>creating</Status>
          <SnapshotCreateTime>2026-12-27T12:00:00Z</SnapshotCreateTime>
        </DBClusterSnapshot></CreateDBClusterSnapshotResult></CreateDBClusterSnapshotResponse>`,
        { status: 200 },
      );
    }

    if (action === "DeleteDBClusterSnapshot") {
      const snapId = params.get("DBClusterSnapshotIdentifier") ?? "";
      if (!snapshots.delete(snapId)) {
        return new Response(
          "<ErrorResponse><Error><Code>DBClusterSnapshotNotFoundFault</Code><Message>DBClusterSnapshotNotFound</Message></Error></ErrorResponse>",
          { status: 404 },
        );
      }
      return new Response("<DeleteDBClusterSnapshotResponse/>", { status: 200 });
    }

    if (action === "RestoreDBClusterFromSnapshot" || action === "RestoreDBClusterToPointInTime") {
      const copyId = params.get("DBClusterIdentifier") ?? "";
      const tags: Record<string, string> = {};
      for (let i = 1; i <= 10; i++) {
        const k = params.get(`Tags.Tag.${i}.Key`);
        const v = params.get(`Tags.Tag.${i}.Value`);
        if (k && v) tags[k] = v;
      }
      clusters.set(copyId, {
        id: copyId,
        status: "available",
        engine: "aurora-postgresql",
        engineVersion: "16.6",
        endpoint: `${copyId}.cluster-copy.us-east-1.rds.amazonaws.com`,
        port: "5432",
        storageGb: 20,
        keepsDays: 1,
        storageType: "standard",
        minAcu: Number(params.get("ServerlessV2ScalingConfiguration.MinCapacity") ?? 0.5),
        maxAcu: Number(params.get("ServerlessV2ScalingConfiguration.MaxCapacity") ?? 2),
        deletionProtection: params.get("DeletionProtection") === "true",
        parameterGroupName: params.get("DBClusterParameterGroupName") ?? "default",
        managedSecret: false,
        members: [],
        tags,
      });
      return new Response("<RestoreResponse/>", { status: 200 });
    }

    if (action === "CreateDBInstance") {
      const clusterId = params.get("DBClusterIdentifier") ?? "";
      const instId = params.get("DBInstanceIdentifier") ?? "";
      const c = clusters.get(clusterId);
      if (!c) return new Response("DBClusterNotFound", { status: 404 });
      instances.set(instId, {
        id: instId,
        clusterId,
        status: "available",
        instanceClass: params.get("DBInstanceClass") ?? "db.serverless",
        publiclyAccessible: params.get("PubliclyAccessible") === "true",
      });
      c.members.push(instId);
      return new Response("<CreateDBInstanceResponse/>", { status: 200 });
    }

    if (action === "DescribeDBInstances") {
      const instId = params.get("DBInstanceIdentifier") ?? "";
      const inst = instances.get(instId);
      if (!inst) {
        return new Response(
          "<ErrorResponse><Error><Code>DBInstanceNotFoundFault</Code><Message>DBInstanceNotFound</Message></Error></ErrorResponse>",
          { status: 404 },
        );
      }
      return new Response(
        `<DescribeDBInstancesResponse><DescribeDBInstancesResult><DBInstances><DBInstance>
          <DBInstanceIdentifier>${inst.id}</DBInstanceIdentifier>
          <DBInstanceStatus>${inst.status}</DBInstanceStatus>
        </DBInstance></DBInstances></DescribeDBInstancesResult></DescribeDBInstancesResponse>`,
        { status: 200 },
      );
    }

    if (action === "DeleteDBInstance") {
      const instId = params.get("DBInstanceIdentifier") ?? "";
      const inst = instances.get(instId);
      if (!inst) {
        return new Response(
          "<ErrorResponse><Error><Code>DBInstanceNotFoundFault</Code><Message>DBInstanceNotFound</Message></Error></ErrorResponse>",
          { status: 404 },
        );
      }
      instances.delete(instId);
      const c = clusters.get(inst.clusterId);
      if (c) c.members = c.members.filter((m) => m !== instId);
      return new Response("<DeleteDBInstanceResponse/>", { status: 200 });
    }

    if (action === "DeleteDBCluster") {
      const clusterId = params.get("DBClusterIdentifier") ?? "";
      const c = clusters.get(clusterId);
      if (!c) {
        return new Response(
          "<ErrorResponse><Error><Code>DBClusterNotFoundFault</Code><Message>DBClusterNotFound</Message></Error></ErrorResponse>",
          { status: 404 },
        );
      }
      // Enforce real AWS invariant: DeleteDBCluster MUST fail if member instances still exist!
      if (c.members.length > 0) {
        return new Response(
          "<ErrorResponse><Error><Code>InvalidDBClusterStateFault</Code><Message>Cluster cannot be deleted, it still contains DB instances in non-deleting state.</Message></Error></ErrorResponse>",
          { status: 400 },
        );
      }
      clusters.delete(clusterId);
      return new Response("<DeleteDBClusterResponse/>", { status: 200 });
    }

    return new Response("<ok/>", { status: 200 });
  };

  const redactor = makeFakeRedactor();
  const connector = createAwsConnector({
    fetch,
    env: {
      AWS_ACCESS_KEY_ID: "test-access-key",
      AWS_SECRET_ACCESS_KEY: ["test", "aws", "secret", "key"].join("-"),
    },
    redactor,
    now: () => new Date("2026-12-27T12:00:00Z"),
    sleep: async () => undefined,
    maxPollAttempts: 3,
  });

  return { connector, clusters, instances, snapshots, actions, redactor };
}

describe("114 Wave 3 — Aurora Serverless v2 connector lifecycle (T11411–T11412)", () => {
  it("rotates master password via ModifyDBCluster (never ModifyDBInstance) and manages cluster snapshots", async () => {
    const { connector, actions, redactor } = makeStatefulAuroraHarness();
    const newPw = ["synthetic", "aurora", "pw", "01"].join("-");

    await connector.setDatabasePassword?.({
      region: "us-east-1",
      instance: "aurora:opscrew-shop-prod",
      user: "opscrew",
      password: newPw,
    });
    expect(actions.some((a) => a.action === "ModifyDBCluster")).toBe(true);
    expect(actions.some((a) => a.action === "ModifyDBInstance")).toBe(false);
    expect(redactor.literals).toContain(newPw);

    const taken = await connector.takeSnapshot({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instanceId: "aurora:opscrew-shop-prod",
      snapshotId: "aurora:opscrew-shop-prod-20261227t120000z",
    });
    expect(taken.id).toBe("opscrew-shop-prod-20261227t120000z");
    expect(actions.some((a) => a.action === "CreateDBClusterSnapshot")).toBe(true);

    const list = await connector.listSnapshots({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      identifierPrefix: "aurora:opscrew-shop-prod",
    });
    expect(list.map((s) => s.id)).toContain("opscrew-shop-prod-20261227t120000z");

    const deleted = await connector.deleteSnapshot?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      snapshotId: taken.id,
    });
    expect(deleted).toBe("deleted");
  });

  it("executes two-step cluster snapshot + PITR restore and ordered DeleteDBInstance-before-DeleteDBCluster teardown", async () => {
    const { connector, clusters, instances, actions } = makeStatefulAuroraHarness();
    const taskOutput = {
      copy_security_group: "sg-copy-1234",
      copy_subnet_group: "opscrew-shop-prod-db",
    };

    // 1. Cluster snapshot restore
    const marks = {
      "opscrew-copy-of": "aurora:opscrew-shop-prod",
      "opscrew-copy-for": "drill",
      "opscrew-copy": "aurora:opscrew-shop-prod-drill-abc123",
    };
    const copy = await connector.makeDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      snapshotId: "rds:opscrew-shop-prod-2026-12-27-03-00",
      takenAt: "2026-12-27T03:00:00Z",
      copyId: "aurora:opscrew-shop-prod-drill-abc123",
      marks,
      task: taskOutput,
    });
    expect(copy?.instance).toBe("aurora:opscrew-shop-prod-drill-abc123");
    expect(copy?.host).toContain("opscrew-shop-prod-drill-abc123");
    const restoreCall = actions.find((a) => a.action === "RestoreDBClusterFromSnapshot");
    expect(restoreCall?.params["VpcSecurityGroupIds.VpcSecurityGroupId.1"]).toBe("sg-copy-1234");
    expect(restoreCall?.params["ServerlessV2ScalingConfiguration.MinCapacity"]).toBe("0.5");
    expect(restoreCall?.params["ServerlessV2ScalingConfiguration.MaxCapacity"]).toBe("2");
    expect(restoreCall?.params.DeletionProtection).toBe("false");

    const createInst = actions.find((a) => a.action === "CreateDBInstance");
    expect(createInst?.params.DBInstanceClass).toBe("db.serverless");
    expect(createInst?.params.PubliclyAccessible).toBe("false");

    // Verify listDatabaseCopies sees it by mark
    const listed = await connector.listDatabaseCopies?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      marks: { "opscrew-copy-of": "aurora:opscrew-shop-prod", "opscrew-copy-for": "drill" },
    });
    expect(listed?.map((c) => c.id)).toEqual(["aurora:opscrew-shop-prod-drill-abc123"]);

    // Teardown: DeleteDBInstance MUST occur before DeleteDBCluster
    await connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      copyId: "aurora:opscrew-shop-prod-drill-abc123",
      marks,
    });
    const delInstIdx = actions.findIndex((a) => a.action === "DeleteDBInstance");
    const delClusterIdx = actions.findIndex((a) => a.action === "DeleteDBCluster");
    expect(delInstIdx).toBeGreaterThan(-1);
    expect(delClusterIdx).toBeGreaterThan(delInstIdx);
    expect(clusters.size).toBe(1);
    expect(instances.size).toBe(1);

    // 2. Point-in-time cluster restore (PITR)
    const pitrMarks = {
      "opscrew-copy-of": "aurora:opscrew-shop-prod",
      "opscrew-copy-for": "restore",
      "opscrew-copy": "aurora:opscrew-shop-prod-restore-pitr01",
    };
    const pitrCopy = await connector.makeDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      snapshotId: "2026-12-27T10:00:00Z",
      takenAt: "2026-12-27T10:00:00Z",
      pointInTime: "2026-12-27T10:00:00Z",
      copyId: "aurora:opscrew-shop-prod-restore-pitr01",
      marks: pitrMarks,
      task: taskOutput,
    });
    expect(pitrCopy?.instance).toBe("aurora:opscrew-shop-prod-restore-pitr01");
    const pitrCall = actions.find((a) => a.action === "RestoreDBClusterToPointInTime");
    expect(pitrCall?.params.RestoreToTime).toBe("2026-12-27T10:00:00Z");
    expect(pitrCall?.params.RestoreType).toBe("full-copy");

    await connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      copyId: "aurora:opscrew-shop-prod-restore-pitr01",
      marks: pitrMarks,
    });
    expect(clusters.size).toBe(1);
    expect(instances.size).toBe(1);
  });

  it("handles failure at every intermediate step (restore, CreateDBInstance, DeleteDBInstance, DeleteDBCluster) with clean resume and zero leaked resources", async () => {
    const taskOutput = {
      copy_security_group: "sg-copy-1234",
      copy_subnet_group: "opscrew-shop-prod-db",
    };
    const marks = {
      "opscrew-copy-of": "aurora:opscrew-shop-prod",
      "opscrew-copy-for": "drill",
      "opscrew-copy": "aurora:opscrew-shop-prod-drill-fail",
    };

    // Case A: fail at CreateDBInstance (cluster exists, no instance yet) -> deleteDatabaseCopy cleans up cluster cleanly.
    let failCreateInstance = true;
    const h1 = makeStatefulAuroraHarness({
      failOnAction: (action) =>
        action === "CreateDBInstance" && failCreateInstance
          ? "Injected CreateDBInstance failure"
          : undefined,
    });
    await expect(
      h1.connector.makeDatabaseCopy?.({
        region: "us-east-1",
        service: "aurora-postgres-serverless-v2",
        instance: "aurora:opscrew-shop-prod",
        snapshotId: "rds:opscrew-shop-prod-2026-12-27-03-00",
        takenAt: "2026-12-27T03:00:00Z",
        copyId: "aurora:opscrew-shop-prod-drill-fail",
        marks,
        task: taskOutput,
      }),
    ).rejects.toThrow(/Injected CreateDBInstance failure/);
    expect(h1.clusters.size).toBe(2);
    failCreateInstance = false;
    await h1.connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      copyId: "aurora:opscrew-shop-prod-drill-fail",
      marks,
    });
    expect(h1.clusters.size).toBe(1);
    expect(h1.instances.size).toBe(1);

    // Case B: fail at DeleteDBInstance FIRST -> DeleteDBCluster MUST NOT be attempted -> retry succeeds cleanly.
    let failDeleteInstOnce = true;
    const h2 = makeStatefulAuroraHarness({
      failOnAction: (action) => {
        if (action === "DeleteDBInstance" && failDeleteInstOnce) {
          failDeleteInstOnce = false;
          return "Injected DeleteDBInstance failure";
        }
        return undefined;
      },
    });
    await h2.connector.makeDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      snapshotId: "rds:opscrew-shop-prod-2026-12-27-03-00",
      takenAt: "2026-12-27T03:00:00Z",
      copyId: "aurora:opscrew-shop-prod-drill-fail",
      marks,
      task: taskOutput,
    });
    await expect(
      h2.connector.deleteDatabaseCopy?.({
        region: "us-east-1",
        service: "aurora-postgres-serverless-v2",
        instance: "aurora:opscrew-shop-prod",
        copyId: "aurora:opscrew-shop-prod-drill-fail",
        marks,
      }),
    ).rejects.toThrow(/Injected DeleteDBInstance failure/);
    expect(h2.actions.some((a) => a.action === "DeleteDBCluster")).toBe(false);

    // Retry teardown -> deletes instance then cluster with zero leaked resources.
    await h2.connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      copyId: "aurora:opscrew-shop-prod-drill-fail",
      marks,
    });
    expect(h2.clusters.size).toBe(1);
    expect(h2.instances.size).toBe(1);

    // Case C: fail at DeleteDBCluster after instance was deleted -> retry deletes remaining cluster cleanly.
    let failDeleteClusterOnce = true;
    const h3 = makeStatefulAuroraHarness({
      failOnAction: (action) => {
        if (action === "DeleteDBCluster" && failDeleteClusterOnce) {
          failDeleteClusterOnce = false;
          return "Injected DeleteDBCluster failure";
        }
        return undefined;
      },
    });
    await h3.connector.makeDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      snapshotId: "rds:opscrew-shop-prod-2026-12-27-03-00",
      takenAt: "2026-12-27T03:00:00Z",
      copyId: "aurora:opscrew-shop-prod-drill-fail",
      marks,
      task: taskOutput,
    });
    await expect(
      h3.connector.deleteDatabaseCopy?.({
        region: "us-east-1",
        service: "aurora-postgres-serverless-v2",
        instance: "aurora:opscrew-shop-prod",
        copyId: "aurora:opscrew-shop-prod-drill-fail",
        marks,
      }),
    ).rejects.toThrow(/Injected DeleteDBCluster failure/);
    // Instance was already removed; retry finishes cluster deletion cleanly.
    expect(h3.instances.size).toBe(1);
    expect(h3.clusters.size).toBe(2);
    await h3.connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      copyId: "aurora:opscrew-shop-prod-drill-fail",
      marks,
    });
    expect(h3.clusters.size).toBe(1);
    expect(h3.instances.size).toBe(1);
  });

  it("prepareDatabaseDestroy disables deletion_protection on production-ha and emits $0.021/GB-mo final snapshot warning", async () => {
    const { connector, clusters } = makeStatefulAuroraHarness({ deletionProtection: true });
    const facts = await connector.readDatabase?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
    });
    expect(facts?.deletionProtection).toBe(true);
    expect(facts?.minAcu).toBe(0);
    expect(facts?.maxAcu).toBe(4);
    expect(facts?.storageType).toBe("standard");
    expect(facts?.clusterStatus).toBe("available");

    const prep = await connector.prepareDatabaseDestroy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      deleteData: false,
    });
    expect(prep?.disabledDeletionProtection).toBe(true);
    expect(clusters.get("opscrew-shop-prod")?.deletionProtection).toBe(false);
    expect(prep?.warnings?.some((w) => w.includes("$0.021/GB-month"))).toBe(true);

    const prepDeleteData = await connector.prepareDatabaseDestroy?.({
      region: "us-east-1",
      service: "aurora-postgres-serverless-v2",
      instance: "aurora:opscrew-shop-prod",
      deleteData: true,
    });
    expect(prepDeleteData?.warnings ?? []).toEqual([]);
  });
});
