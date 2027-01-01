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
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
  ATLAS_DUAL_USER_A,
  ATLAS_DUAL_USER_B,
  ATLAS_ENV_VARS,
  ATLAS_S3_EXPORT_GB_USD,
  ATLAS_TIERS,
  atlasCopyName,
  atlasCopyTier,
  atlasMonthlyUsd,
  atlasTags,
  fromAtlasTag,
  mongoDbPriceComparison,
  toAtlasTag,
} from "./atlas";
import { createFakeAtlas, type FakeAtlasOptions } from "./atlas.fakes";
import { createAwsConnector } from "./connector";
import { designAwsTarget } from "./design";
import {
  buildEc2DbCopyStartScript,
  buildEc2DbDataTaskScript,
  buildEc2DbPasswordScript,
} from "./ec2-db-copy";
import { MONGO_KERNEL_CHECK_SH } from "./ec2-mongo";
import { renderAwsHcl } from "./hcl";
import { renderEc2DbUserData } from "./hcl/ec2-db";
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
    // Dedicated t4g.small + 50 GiB gp3 + DLM snapshots.
    expect(designed.target.components.database?.monthlyCostUsd).toBe(17.53);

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
    expect(ATLAS_TIERS.M10.monthlyUsd).toBe(56.94);
    expect(ATLAS_TIERS.M10.hourlyUsd).toBe(0.08);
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
    expect(cmp).toMatchObject({
      ec2LowUsd: 17.53,
      ec2HighUsd: 19.4,
      ec2TrapLowUsd: 32.13,
      ec2TrapHighUsd: 41.3,
    });
    // The guide names the same prices.
    const guide = readFileSync(new URL("../../../../docs/guide/aws.md", import.meta.url), "utf8");
    for (const price of ["~$17.53–$19.40/mo", "~$32.13–$41.30/mo", "`$56.94/mo`", "`$71.54/mo`"]) {
      expect(guide).toContain(price);
    }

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

/**
 * L2: SHA-256 digests of what `main` (`5b6fe05b5`) renders, before Wave 4, for RDS PostgreSQL and
 * MySQL, EC2+EBS PostgreSQL/MySQL/MariaDB, Aurora Serverless v2 and SES. They were computed with
 * main's own sources: after a change that is meant, compute them anew and say why in the commit.
 */
const MAIN_NON_MONGODB_DIGESTS: Record<string, Record<string, string>> = {
  "rds-postgres": {
    "providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
    "variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
    "vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
    "iam-oidc.tf": "a278486beb5bd2ad1284bd7f3ed2211d76bebf3cf323dbea117515d0d3dbd506",
    "compute.tf": "94f5dfcb1f562a556ec11092eeda0fd80221272a159d0fd5911a36bb5cc05a11",
    "secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
    "observability.tf": "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
    "outputs.tf": "6b50f05373c45c1c3dc5af3d9dc423c2cbba10e984b011f63139cc822944719f",
    "database.tf": "bf916b167328e7086622f0392d5b296f76e3857498668b595e500e0669087c7f",
    "data-task.tf": "9e32a603bf34a67225d098a679af3e9d13e4da94293961e937cf71673692dea0",
    "data-task.sh": "409b39f7449bed2840cdb1c625f4c3d439f62232a293c244c17b4d9fc1c68d97",
  },
  "rds-mysql": {
    "providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
    "variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
    "vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
    "iam-oidc.tf": "a278486beb5bd2ad1284bd7f3ed2211d76bebf3cf323dbea117515d0d3dbd506",
    "compute.tf": "94f5dfcb1f562a556ec11092eeda0fd80221272a159d0fd5911a36bb5cc05a11",
    "secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
    "observability.tf": "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
    "outputs.tf": "6b50f05373c45c1c3dc5af3d9dc423c2cbba10e984b011f63139cc822944719f",
    "database.tf": "0b408b0b1c73413b2ff58620d637a8da5da80114193ff10547cf2d8ae18de17c",
    "data-task.tf": "c2e87303b4d3593ffd38bea55ad3ddd3ce8d1c27ebe08a9883a2af8d9c8819cd",
    "data-task.sh": "409b39f7449bed2840cdb1c625f4c3d439f62232a293c244c17b4d9fc1c68d97",
  },
  "ec2-ebs-postgres": {
    "providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
    "variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
    "vpc.tf": "94e41b847e3d30750651811f8960a36aa0ce1a5a4a64e4570d230f7b309c6e71",
    "iam-oidc.tf": "2020c61a224a2c55f2cc34739870433b09644aeaee670b35bea35bbb38adc976",
    "compute.tf": "45810180d63f6416b91727d5dc59d076a182cea070eec44aa9cb05873d8e9f38",
    "secrets.tf": "d12b86493c24372db233fcab490090800ac85f1f1d26cbc46f3fd35be959fac8",
    "observability.tf": "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
    "outputs.tf": "b02d9e4a3f10add23b3c9aa449150b1f369c91106924ecacccc7bb1fbdcc6fba",
    "database.tf": "8d3120e592a61e17311184dfaf779892d689ec9dd84b1bb07481dfee72b8d82b",
  },
  "ec2-ebs-mysql": {
    "providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
    "variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
    "vpc.tf": "94e41b847e3d30750651811f8960a36aa0ce1a5a4a64e4570d230f7b309c6e71",
    "iam-oidc.tf": "2020c61a224a2c55f2cc34739870433b09644aeaee670b35bea35bbb38adc976",
    "compute.tf": "45810180d63f6416b91727d5dc59d076a182cea070eec44aa9cb05873d8e9f38",
    "secrets.tf": "d12b86493c24372db233fcab490090800ac85f1f1d26cbc46f3fd35be959fac8",
    "observability.tf": "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
    "outputs.tf": "10ce82c9963a3a44c7e7c294e27109f64224dae1e7a462db7fc243086d62958d",
    "database.tf": "111cf47f562a25ea0912626412fa56b40f9a7a02db96a4ea771a0191247ad107",
  },
  "ec2-ebs-mariadb": {
    "providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
    "variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
    "vpc.tf": "94e41b847e3d30750651811f8960a36aa0ce1a5a4a64e4570d230f7b309c6e71",
    "iam-oidc.tf": "2020c61a224a2c55f2cc34739870433b09644aeaee670b35bea35bbb38adc976",
    "compute.tf": "45810180d63f6416b91727d5dc59d076a182cea070eec44aa9cb05873d8e9f38",
    "secrets.tf": "d12b86493c24372db233fcab490090800ac85f1f1d26cbc46f3fd35be959fac8",
    "observability.tf": "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
    "outputs.tf": "fb7fe785397e2a34a8731e33a6ee3a9efa8d79b26c8ab3a4c47b401d53e5e320",
    "database.tf": "56d20d2517de47b69e7d4a23c1a7153bd4f18d57460e3ce98f27d68ce77988ec",
  },
  "aurora-postgres-serverless-v2": {
    "providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
    "variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
    "vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
    "iam-oidc.tf": "a278486beb5bd2ad1284bd7f3ed2211d76bebf3cf323dbea117515d0d3dbd506",
    "compute.tf": "94f5dfcb1f562a556ec11092eeda0fd80221272a159d0fd5911a36bb5cc05a11",
    "secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
    "observability.tf": "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
    "outputs.tf": "9859c832ec54ef5ce2db4336091b8c224e66f80e7b4bed833628362b3ab709bf",
    "database.tf": "c8f36fd1c6be9b230047334551e1d929f039964f1815d37c364e20f7bd5991f6",
    "data-task.tf": "ef54634b75761354082da726b2d446874a4900c066cd774ea571025d1ce07cae",
    "data-task.sh": "409b39f7449bed2840cdb1c625f4c3d439f62232a293c244c17b4d9fc1c68d97",
  },
  "ses-smtp": {
    "providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
    "variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
    "vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
    "iam-oidc.tf": "a278486beb5bd2ad1284bd7f3ed2211d76bebf3cf323dbea117515d0d3dbd506",
    "compute.tf": "7290155bea59726cc39aff48ab94f6527d40094bfe2d1df4e0afe3a5d19b53b5",
    "secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
    "observability.tf": "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
    "outputs.tf": "846aebdb240b5ba72c06886bbd16ac6a650a662e59941304c706e3cbc5e8464e",
    "acm.tf": "f05d2d025d34ddeadf889ed142bb14f0a5cd5d1ecbc168a88b2fecd81a321908",
    "ses.tf": "72ee573ae3345a902443cb7a22a1eaa51d2b2ae7c4e8135222cbc1e39d6c42fc",
  },
};

/** The database images main rendered then: a refreshed pin changes nothing else in these files. */
const MAIN_IMAGES: Record<string, string> = {
  postgres:
    "postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb",
  mysql: "mysql:8.4@sha256:76f0358884cb92d9a086d24e5671c38048d3fef40f2588703d73eb55392d6b69",
  mariadb: "mariadb:12.3@sha256:99c125f103f5d081ebbc9ffe064e63daf7f688ac33a5f7f29af2d7260a96debf",
};
const IMAGE = /\b(postgres|mysql|mariadb):[\w.-]+@sha256:[0-9a-f]{64}/g;

/**
 * The one line that MySQL and MariaDB on EC2 have beyond main's: without it their servers, which
 * don't run as root, can't read their own TLS key.
 */
const OWN_CERTIFICATES = /^ *chown -R 999:999 "[^"]+\/tls"\n/gm;

/**
 * Main's daily snapshots took every disk with any one of three tags, other apps' too. Each database
 * on EC2 now has a tag of its own for them.
 */
const OWN_BACKUP_TAG = /^ {4}OpsCrewBackup {3}= .*\n/gm;
const OWN_BACKUP_TARGET =
  /^ {4}# Every volume with any one of these.*\n( {4}target_tags = \{\n).*\n/gm;
const MAIN_BACKUP_TARGET = `$1      OpsCrewApp      = var.app_name
      OpsCrewEnv      = var.environment
      OpsCrewDbVolume = "true"
`;

function digestMap(files: readonly { path: string; content: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    out[file.path.replace(/^\.\//, "")] = createHash("sha256")
      .update(file.content, "utf8")
      .digest("hex");
  }
  return out;
}

describe("114 Wave 4 — MongoDB HCL rendering, byte-identity & zero secrets (T11414)", () => {
  it("keeps non-Atlas plans byte-identical (SHA-256 golden digests) with zero mongodbatlas references", () => {
    const mysqlFacts = {
      ...pgFacts,
      services: [{ kind: "mysql" as const, evidence: ["dependency:mysql2"] }],
    };
    const mariadbFacts = {
      ...pgFacts,
      services: [{ kind: "mariadb" as const, evidence: ["dependency:mariadb"] }],
    };
    const emailFacts = {
      appKind: "fullstack" as const,
      languages: ["typescript" as const],
      services: [{ kind: "email" as const, evidence: ["dependency:nodemailer"] }],
      cronJobs: [],
    };
    const haReq = { ...baseReq, uptime: "high" as const };
    const rdsPg = designAwsTarget({ facts: pgFacts, requirements: baseReq, preset: "balanced" });
    const rdsMysql = designAwsTarget({
      facts: mysqlFacts,
      requirements: baseReq,
      preset: "balanced",
    });
    const ec2Pg = designAwsTarget({ facts: pgFacts, requirements: haReq, preset: "production-ha" });
    const ec2Mysql = designAwsTarget({
      facts: mysqlFacts,
      requirements: haReq,
      preset: "production-ha",
    });
    const ec2Mariadb = designAwsTarget({
      facts: mariadbFacts,
      requirements: haReq,
      preset: "production-ha",
    });
    const aurora = applyAwsOverrides(rdsPg.target, [
      "database.service=aurora-postgres-serverless-v2",
    ]).target;
    const ses = designAwsTarget({
      facts: emailFacts,
      requirements: { ...baseReq, domain: "shop.example.com" },
      preset: "balanced",
    });

    const cases: Array<[string, Parameters<typeof renderAwsHcl>[0]]> = [
      [
        "rds-postgres",
        {
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: rdsPg.target,
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          secretNames: ["DATABASE_URL"],
          dataTask: DATA_TASK,
        },
      ],
      [
        "rds-mysql",
        {
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: rdsMysql.target,
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          secretNames: ["DATABASE_URL"],
          dataTask: DATA_TASK,
        },
      ],
      [
        "ec2-ebs-postgres",
        {
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: applyAwsOverrides(ec2Pg.target, ["database.service=ec2-ebs-postgres"]).target,
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          secretNames: ["DATABASE_URL"],
          dataTask: DATA_TASK,
        },
      ],
      [
        "ec2-ebs-mysql",
        {
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: applyAwsOverrides(ec2Mysql.target, ["database.service=ec2-ebs-mysql"]).target,
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          secretNames: ["DATABASE_URL"],
          dataTask: DATA_TASK,
        },
      ],
      [
        "ec2-ebs-mariadb",
        {
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: applyAwsOverrides(ec2Mariadb.target, ["database.service=ec2-ebs-mariadb"]).target,
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          secretNames: ["DATABASE_URL"],
          dataTask: DATA_TASK,
        },
      ],
      [
        "aurora-postgres-serverless-v2",
        {
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: aurora,
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          secretNames: ["DATABASE_URL"],
          dataTask: DATA_TASK,
        },
      ],
      [
        "ses-smtp",
        {
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: ses.target,
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          domain: "shop.example.com",
          secretNames: ["SMTP_PASS"],
        },
      ],
    ];

    for (const [name, input] of cases) {
      const own = /-(?:mysql|mariadb)$/.test(name) && name.startsWith("ec2-");
      const files = renderAwsHcl(input).map((file) => {
        const lines = file.content.match(OWN_CERTIFICATES) ?? [];
        expect(lines).toHaveLength(own && file.path.endsWith("database.tf") ? 1 : 0);
        const tagged = [OWN_BACKUP_TAG, OWN_BACKUP_TARGET].map(
          (one) => file.content.match(one)?.length ?? 0,
        );
        const onEc2 = name.startsWith("ec2-") && file.path.endsWith("database.tf") ? 1 : 0;
        expect(tagged).toEqual([onEc2, onEc2]);
        const content = file.content
          .replace(IMAGE, (ref, name: string) => MAIN_IMAGES[name] ?? ref)
          .replace(OWN_CERTIFICATES, "")
          .replace(OWN_BACKUP_TAG, "")
          .replace(OWN_BACKUP_TARGET, MAIN_BACKUP_TARGET);
        return { ...file, content };
      });
      expect(digestMap(files), `Golden HCL digest mismatch for ${name}`).toEqual(
        MAIN_NON_MONGODB_DIGESTS[name],
      );
      for (const file of files) {
        expect(file.content).not.toContain("mongodbatlas");
        expect(file.content).not.toContain("atlas_org_id");
      }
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
    // L3: coalesce skips a private address that is null or empty. The cluster is read again once the
    // peering is there: as it is made, it has no private address.
    const read = "data.mongodbatlas_advanced_cluster.app.connection_strings";
    expect(outTf).toContain(
      `value = trimprefix(coalesce(${read}.private_srv, ${read}.standard_srv), "mongodb+srv://")`,
    );
    expect(dbTf).toMatch(
      /data "mongodbatlas_advanced_cluster" "app" \{[^}]*depends_on = \[aws_vpc_peering_connection_accepter\.atlas\]/,
    );

    // L4: existing VPC with Atlas VPC Peering warns that route-table entries must be added
    const existingVpcTarget = {
      ...base,
      pins: { ...base.pins, existingVpcId: "vpc-0123456789abcdef0" },
    };
    const existingVpcEst = estimateAwsMonthlyCost(existingVpcTarget);
    expect(
      existingVpcEst.warnings.some((w) => w.includes("Existing VPC") && w.includes("route")),
    ).toBe(true);
    const existingVpcDbTf =
      renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: ".",
        target: existingVpcTarget,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
        containerPort: 3000,
        secretNames: ["MONGODB_URI"],
        dataTask: DATA_TASK,
      }).find((f) => f.path.endsWith("database.tf"))?.content ?? "";
    expect(existingVpcDbTf).toContain("existing VPC");
    expect(dbTf).toContain('resource "aws_route" "atlas_private"');
    expect(existingVpcDbTf).not.toContain('resource "aws_route"');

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
    // Over PrivateLink the standard address reaches nothing, so it never stands in.
    expect(privOutTf).toContain(`try(trimprefix(${read}.private_endpoint[0].srv_connection_string`);
    expect(privOutTf).not.toContain("standard_srv");
    expect(privDbTf).toMatch(
      /data "mongodbatlas_advanced_cluster" "app" \{[^}]*depends_on = \[mongodbatlas_privatelink_endpoint_service\.app\]/,
    );
  });

  describe("Atlas's own rules and orders", () => {
    const { target } = designAwsTarget({
      facts: mongoFacts,
      requirements: baseReq,
      preset: "balanced",
      databaseService: "mongodb-atlas-aws",
    });
    const databaseTf = (one: typeof target) =>
      renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: ".",
        target: one,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
        containerPort: 3000,
        secretNames: ["MONGODB_URI"],
        dataTask: DATA_TASK,
      }).find((file) => file.path.endsWith("database.tf"))?.content ?? "";
    const withSets = (...sets: string[]) => databaseTf(applyAwsOverrides(target, sets).target);
    const resource = (tf: string, name: string) =>
      tf.split(/^(?=resource |data |locals )/m).find((part) => part.startsWith(name)) ?? "";

    it("B-8: names the cluster in 23 characters at most, with a hash of the whole name", () => {
      expect(resource(databaseTf(target), 'resource "mongodbatlas_advanced_cluster"')).toMatch(
        /name += "\$\{trim\(substr\(.+, 0, 14\), "-"\)\}-\$\{substr\(sha256\(.+\), 0, 8\)\}"/,
      );
    });

    it("B-7: makes the network container before the cluster with a peering, whose cluster needs its range", () => {
      const waits = "depends_on = [mongodbatlas_network_container.app]";
      const cluster = 'resource "mongodbatlas_advanced_cluster"';
      expect(resource(databaseTf(target), cluster)).toContain(waits);
      expect(resource(withSets("database.privateLink=true"), cluster)).not.toContain("depends_on");
    });

    /** Makes `tf`'s container and cluster at the fake, as late as their references allow it. */
    const applied = (tf: string) => {
      const atlas = createFakeAtlas();
      const parts = tf.split(/^(?=resource |data |locals )/m).flatMap((body) => {
        const [, type, name] = /^resource "(\w+)" "(\w+)"/.exec(body) ?? [];
        return type === undefined ? [] : [{ id: `${type}.${name}`, body }];
      });
      const made = new Set<string>();
      const make = ({ id, body }: (typeof parts)[number]) => {
        if (made.has(id)) return;
        for (const other of parts) if (other.id !== id && body.includes(other.id)) make(other);
        made.add(id);
        const value = (key: string) => new RegExp(`\\b${key} += "([^"]+)"`).exec(body)?.[1] ?? "";
        if (id === "mongodbatlas_network_container.app") {
          atlas.addContainer(value("region_name"), value("atlas_cidr_block"));
        }
        if (id === "mongodbatlas_advanced_cluster.app") {
          atlas.add({ name: "shop-prod", region: value("region_name") });
        }
      };
      // The engine may take any order among those that don't wait for another: here the worst one.
      for (const part of parts.filter(({ id }) => id.includes("cluster"))) make(part);
      parts.forEach(make);
      return atlas;
    };

    it("B-7: Atlas takes the container's range in the order that the HCL sets", () => {
      const tf = databaseTf(target);
      const range = /atlas_cidr_block += "([^"]+)"/.exec(tf)?.[1];
      expect([...applied(tf).containers.values()]).toEqual([range]);
      // Without it, Atlas gives the cluster's region a range of its own, and refuses the plan's.
      const loose = tf.replace("depends_on = [mongodbatlas_network_container.app]", "");
      expect(() => applied(loose)).toThrow(/has a container already/);
      // A private endpoint needs no range of the plan's.
      expect(applied(withSets("database.privateLink=true")).made).toEqual(["shop-prod"]);
    });

    it("B-10: writes the plan's backup days into Atlas's schedule, the hourly ones no longer than those", () => {
      const schedule = 'resource "mongodbatlas_cloud_backup_schedule"';
      const kept = (tf: string) =>
        [
          ...resource(tf, schedule).matchAll(/(?:retention_value|restore_window_days) += (\d+)/g),
        ].map(([, days]) => Number(days));
      expect(kept(withSets("database.backupRetentionDays=30"))).toEqual([7, 7, 30]);
      expect(kept(withSets("database.backupRetentionDays=3"))).toEqual([3, 3, 3]);
      const off = {
        ...target,
        guardrails: { ...target.guardrails, automatedBackups: false },
      } as typeof target;
      expect(databaseTf(off)).not.toContain("mongodbatlas_cloud_backup_schedule");
    });

    it("L-1: adds no rule beside the app's own, which already lets everything out", () => {
      expect(databaseTf(target)).not.toContain("aws_vpc_security_group_egress_rule");
    });

    it("L-7: opens Atlas to the block of an existing VPC that the app is in, or stops the plan", () => {
      const existing = {
        ...target,
        pins: { ...target.pins, existingVpcId: "vpc-0123456789abcdef0" },
      };
      const tf = databaseTf(existing);
      const peering = resource(tf, 'resource "mongodbatlas_network_peering"');
      expect(peering).toContain("route_table_cidr_block = local.atlas_vpc_blocks[0]");
      expect(peering).toContain("condition     = length(local.atlas_vpc_blocks) == 1");
      expect(peering).toContain("database.privateLink=true");
      expect(resource(tf, 'resource "mongodbatlas_project_ip_access_list"')).toContain(
        "cidr_block = local.atlas_vpc_blocks[0]",
      );
      // The app's subnets, as its containers get them.
      expect(tf).toContain("for id in local.public_subnet_ids");
      const own = databaseTf(target);
      expect(own).toContain("route_table_cidr_block = local.vpc_cidr_blocks[0]");
      expect(own).not.toContain("precondition");
      const linked = databaseTf(applyAwsOverrides(existing, ["database.privateLink=true"]).target);
      expect(linked).not.toContain("atlas_vpc_blocks");
    });

    it("B-11: refuses a disk larger than the tier takes", () => {
      expect(() => withSets("database.tier=M10", "database.storageGb=200")).toThrow(/M10.*128/s);
      expect(withSets("database.tier=M20", "database.storageGb=200")).toContain("= 200");
    });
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
    expect(dbTf).toMatch(/mongo:8\.0(\.\d+)*@sha256:/);
    expect(dbTf).toContain("CN=opscrew-local-admin");
    expect(dbTf).toContain("chmod 600");
    // B2 + L8: no root-user bootstrap env vars or .bootstrap mount; app user gets least privilege via SSM
    expect(dbTf).not.toContain("MONGO_INITDB_ROOT_USERNAME");
    expect(dbTf).not.toContain("MONGO_INITDB_ROOT_PASSWORD");
    expect(dbTf).not.toContain("/run/opscrew-bootstrap");
    // B3: the kernel is looked at before anything of the database is set up.
    expect(dbTf).toContain("/proc/version_signature");
    expect(dbTf.indexOf("/proc/version_signature")).toBeLessThan(dbTf.indexOf("openssl req"));
    expect(dbTf).not.toContain("mongodbatlas");
    // MongoDB's own user has to read its certificates, so this may not fail unseen.
    for (const folder of ["data", "tls"]) {
      expect(dbTf).toMatch(new RegExp(`chown -R 999:999 "[^"]+/${folder}"\\n`));
    }
    // B-4: transactions need a replica set, whose one member proves itself with a file of its own.
    expect(dbTf).toContain("--add-host opscrew-db:127.0.0.1");
    expect(dbTf).toContain("--replSet rs0 --keyFile /etc/opscrew-tls/keyfile");
    expect(dbTf).toMatch(/chmod 400 "[^"]+\/tls\/keyfile"\n.*chown -R 999:999 "[^"]+\/tls"\n/s);
    // EC2 takes 16 KiB of user data, before base64.
    const userData = renderEc2DbUserData({
      service: "ec2-ebs-mongodb",
      volumeIdExpr: '"vol-0123456789abcdef0"',
      requireTls: true,
    });
    expect(Buffer.byteLength(userData)).toBeLessThan(15_000);

    const password = buildEc2DbPasswordScript({
      region: "us-east-1",
      paramName: "/opscrew/shop/prod/database-password",
      user: "opscrew",
      isPostgres: false,
      isMariaDb: false,
      isMongoDb: true,
    });
    // B2: made with exactly these rights; a new password leaves what a restore took away.
    expect(password).toContain(
      'admin.createUser({ user, pwd, roles: [{ role: "readWrite", db: "app" }, { role: "dbAdmin", db: "app" }] })',
    );
    expect(password).toContain("else admin.updateUser(user, { pwd });");
    // B-4: the set comes before the administrator, who can't be made without it.
    const setup = [
      'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "opscrew-db:27017" }] });',
      'createUser: "CN=opscrew-local-admin"',
      "if (made.ok !== 1) throw new Error(made.errmsg);",
    ].map((text) => userData.indexOf(text));
    expect(setup).not.toContain(-1);
    expect(setup).toEqual([...setup].sort((a, b) => a - b));
    // A first start that was cut: the image doesn't run its setup again, so the next start ends it
    // from inside the container, and only where nobody can sign in yet.
    expect(userData).toMatch(/if \(db\.hello\(\)\.setName === undefined\) rs\.initiate/);
    expect(userData).toMatch(
      /else docker start "opscrew-db" [^\n]+\n.*if \(!refused\(\{ getCmdLineOpts: 1 \}\) \|\| refused\(\{ replSetGetStatus: 1 \}\)\) quit\(1\); load\("\/docker-entrypoint-initdb\.d\/01-local-admin\.js"\)/s,
    );
    for (const program of [userData, password]) {
      expect(program).toContain(
        "sudo cloud-init clean --reboot. Then run opscrew provision again.",
      );
    }
    for (const program of [userData, password]) {
      expect(program).toContain('=== "enabled" && db.hello().isWritablePrimary ? 0 : 1)');
    }
    // B-4: a member's disk, opened alone, lacks its last writes unless they are read from its log.
    expect(
      buildEc2DbCopyStartScript({
        service: "ec2-ebs-mongodb",
        containerName: "copy-1",
        mountDir: "/mnt/copy-1",
        marks: {},
      }),
    ).toContain("--setParameter recoverFromOplogAsStandalone=true");
    // The user hears of the kernel here: nobody reads a machine's first-boot log.
    expect(password.startsWith(MONGO_KERNEL_CHECK_SH)).toBe(true);
  });

  /**
   * Runs a data job with a `docker` that answers each command with the first of `answers` whose text
   * is in it, and says in which order it was asked. The real one is in `ec2-db.docker.test.ts`.
   */
  const mongoJob = (
    job: string,
    answers: Readonly<Record<string, string>>,
    copyId?: string,
  ): { status: number | null; said: string; asked: string[] } => {
    const usual: Readonly<Record<string, string>> = {
      "docker ps": "echo copy-1",
      "print(state())": 'echo "- -"',
      "print(reaches())": "echo in",
      "app.stats(1)": "echo 4096",
      countDocuments: 'echo "aaaa 3"; echo "bbbb 9 expiring"',
    };
    const said = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const script = [
      "flock() { :; }",
      "docker() {",
      '  case "docker $*" in',
      ...Object.entries({ ...answers, ...usual, ...answers }).map(
        ([text, does]) => `    *${said(text)}*) echo ${said(`ASKED ${text}`)} >&2; ${does} ;;`,
      ),
      '    *) echo "ASKED ?" >&2 ;;',
      "  esac",
      "}",
      "EC2_DB_LOCK_FILE=/dev/null",
      buildEc2DbDataTaskScript({
        engine: "mongodb",
        isMariaDb: false,
        job,
        dbName: "app",
        run: "restore-1",
        ...(copyId === undefined ? {} : { copyId }),
      }),
    ].join("\n");
    const { status, stdout, stderr } = spawnSync("bash", ["-s"], {
      input: script,
      encoding: "utf8",
    });
    return {
      status,
      said: stdout,
      asked: stderr
        .split("\n")
        .flatMap((line) => (line.startsWith("ASKED ") ? [line.slice(6)] : [])),
    };
  };
  const LOCK = 'open([], "out")';
  const OPEN = 'open([{ role: "readWrite", db: "app" }, { role: "dbAdmin", db: "app" }], "in")';
  const EMPTY = "for (const { name } of app.getCollectionInfos()) if";
  /** Names of what a copy does, for the order it does it in. */
  const STEPS = {
    [LOCK]: ":",
    [OPEN]: ":",
    "kept.replaceOne": ":",
    "kept.updateOne": ":",
    [EMPTY]: ":",
    mongorestore: ":",
    mongodump: ":",
  };

  it("L1: closes the database, empties it, loads, compares and only then opens it again", () => {
    const { status, said, asked } = mongoJob("copy", STEPS, "copy-1");
    expect(status).toBe(0);
    expect(said).toContain("opscrew-data count of=source tables=2 rows=12 bytes=4096");
    expect(said).toContain("opscrew-data done job=copy tables=2 rows=12");
    const order = asked.filter((one) => one in STEPS && one !== "mongodump");
    expect(order).toEqual([LOCK, "kept.replaceOne", EMPTY, "mongorestore", "kept.updateOne", OPEN]);
  });

  it("L1: changes nothing when the app can't be kept out", () => {
    const { status, said, asked } = mongoJob("copy", { ...STEPS, [LOCK]: "return 1" }, "copy-1");
    expect(status).toBe(1);
    expect(said).toContain("failed job=copy step=lock reason=permission app=in");
    for (const change of ["kept.replaceOne", EMPTY, "mongorestore"]) {
      expect(asked).not.toContain(change);
    }
  });

  it("L1: keeps the app out of what is half loaded, and says so", () => {
    for (const [broken, reason] of [
      [{ mongorestore: "return 1" }, "step=load reason=error"],
      [
        { "print(reaches())": "echo out", mongorestore: "return 1" },
        "step=load reason=error app=out",
      ],
      [{ "print(reaches())": "return 1", mongorestore: "return 1" }, "reason=error app=unknown"],
      [
        {
          "docker exec copy-1 mongosh":
            'case "$*" in *countDocuments*) echo "aaaa 4" ;; *state*) echo "- -" ;; *) echo 1 ;; esac',
        },
        "step=compare reason=other-counts",
      ],
    ] as const) {
      const { status, said, asked } = mongoJob("copy", { ...STEPS, ...broken }, "copy-1");
      expect(status).toBe(1);
      expect(said).toContain(reason);
      expect(asked).not.toContain(OPEN);
    }
  });

  it("L1: a run that has loaded all of it only opens the database, even without its copy", () => {
    const { status, said, asked } = mongoJob("copy", {
      ...STEPS,
      "print(state())": 'echo "restore-1 ready"',
    });
    expect(status).toBe(0);
    expect(said).toContain("done job=copy tables=2 rows=12");
    expect(asked).toContain(OPEN);
    for (const change of [LOCK, EMPTY, "mongorestore"]) expect(asked).not.toContain(change);
  });

  it("L1: look and undo say how far a run came, from the database itself", () => {
    const look = (state: string, app: string) =>
      mongoJob("look", { "print(state())": `echo "${state}"`, "print(reaches())": `echo ${app}` })
        .said;
    expect(look("- -", "in")).toContain("run=- at=- app=in back=yes free=yes bytes=4096");
    expect(look("- -", "out")).toContain("run=- at=- app=out back=yes free=yes");
    expect(look("restore-1 emptied", "out")).toContain(
      "run=restore-1 at=part app=out back=no free=yes",
    );
    expect(look("restore-1 ready", "in")).toContain(
      "run=restore-1 at=loaded app=in back=no free=no",
    );
    expect(mongoJob("undo", { "print(state())": 'echo "restore-1 emptied"' }).said).toContain(
      "reason=no-way-back",
    );
    expect(mongoJob("look", { "print(state())": "return 1" }).said).toContain("failed job=look");
  });

  it("B3: refuses Linux kernels 6.19.0–7.0.13 (SERVER-121912) and allows safe kernels", () => {
    const runCheck = (release: string, signature = "") =>
      spawnSync("sh", ["-c", MONGO_KERNEL_CHECK_SH], {
        encoding: "utf8",
        env: {
          ...process.env,
          OPSCREW_KERNEL_RELEASE: release,
          OPSCREW_VERSION_SIGNATURE: signature,
        },
      });

    // Safe LTS / AL2023 / Ubuntu 6.8 / fixed 7.0.14+ kernels pass
    expect(runCheck("6.1.119-129.201.amzn2023.aarch64").status).toBe(0);
    expect(runCheck("6.8.0-49-generic").status).toBe(0);
    expect(runCheck("6.18.9-generic").status).toBe(0);
    expect(runCheck("7.0.14-generic").status).toBe(0);
    expect(runCheck("7.0.0-14-generic", "Ubuntu 7.0.0-14.15-generic 7.0.14").status).toBe(0);
    expect(runCheck("7.1.0-generic").status).toBe(0);

    // Broken 6.19.0–7.0.13 kernels fail closed with SERVER-121912 the way out
    for (const [rel, sig] of [
      ["6.19.0-generic", ""],
      ["6.19.8-generic", ""],
      ["7.0.0-generic", ""],
      ["7.0.13-generic", ""],
      ["7.0.0-12-generic", "Ubuntu 7.0.0-12.13-generic 7.0.13"],
    ] as const) {
      const res = runCheck(rel, sig);
      expect(res.status, `Expected refusal for kernel ${rel} (${sig})`).not.toBe(0);
      expect(res.stderr).toContain(rel);
      expect(res.stderr).toContain("6.19.0");
      expect(res.stderr).toContain("7.0.13");
      // Restarting alone wouldn't run the first-boot program again.
      expect(res.stderr).toContain("cloud-init clean --reboot");
    }
  });
});

/** The app's cluster at Atlas, named as Terraform names it, and the connector that OpsCrew gets. */
function atlasHarness(
  options: FakeAtlasOptions & { readonly maxPollAttempts?: number; readonly diskGb?: number } = {},
) {
  const atlas = createFakeAtlas(options);
  const clusterName = "shop-prod-1a2b3c4d";
  atlas.add({
    name: clusterName,
    data: "live-data",
    protected: true,
    ...(options.diskGb === undefined ? {} : { tier: "M40", diskGb: options.diskGb }),
  });
  atlas.schedules.set(clusterName, {
    restoreWindowDays: 7,
    policies: [
      {
        policyItems: [
          {
            frequencyType: "daily",
            frequencyInterval: 1,
            retentionUnit: "days",
            retentionValue: 14,
          },
          {
            frequencyType: "hourly",
            frequencyInterval: 6,
            retentionUnit: "days",
            retentionValue: 7,
          },
        ],
      },
    ],
  });
  const redactor = makeFakeRedactor();
  const connector = createAwsConnector({
    fetch: atlas.fetch as FetchLike,
    redactor,
    env: {
      AWS_ACCESS_KEY_ID: synth("aws-access-key-id", "awsatlas"),
      AWS_SECRET_ACCESS_KEY: synth("aws-secret-access-key", "awsatlas"),
      [ATLAS_ENV_VARS.clientId]: "mdb_sa_id_testclient001",
      [ATLAS_ENV_VARS.clientSecret]: synth("mongodb-atlas-sa-secret", "atlas_sa"),
      [ATLAS_ENV_VARS.orgId]: "65a1b2c3d4e5f60718293a00",
    },
    sleep: async () => undefined,
    ...(options.maxPollAttempts === undefined ? {} : { maxPollAttempts: options.maxPollAttempts }),
  });
  const instance = `atlas:${atlas.projectId}:${clusterName}`;
  const db = { region: "us-east-1", service: "mongodb-atlas-aws", instance } as const;
  const { databaseDualUsers, listDatabaseCopies, makeDatabaseCopy, deleteDatabaseCopy, copyLogin } =
    connector;
  if (!databaseDualUsers || !listDatabaseCopies || !makeDatabaseCopy) throw new Error("no Atlas");
  if (!deleteDatabaseCopy || !copyLogin) throw new Error("no Atlas copies");
  return {
    ...{ atlas, clusterName, instance, db, redactor, connector },
    ...{ databaseDualUsers, listDatabaseCopies, makeDatabaseCopy, deleteDatabaseCopy, copyLogin },
  };
}

/** The id and the marks of a copy as OpsCrew's drills and restores make them. */
const realCopy = (use: "drill" | "restore", at = "20261227t113000z") => {
  const copyId = `opscrew-${use}-shop-prod-${at}`;
  return {
    copyId,
    marks: {
      "opscrew-app": "shop",
      "opscrew-environment": "prod",
      "opscrew-copy": copyId,
      "opscrew-copy-for": use,
      "opscrew-copy-of": `atlas:65a1b2c3d4e5f60718293a4b:shop-prod-1a2b3c4d`,
    },
  };
};

describe("114 Wave 4 — MongoDB Atlas through its Admin API (T11414–T11416)", () => {
  it("makes and swaps the app's logins, which open its own cluster alone, and hides what they use", async () => {
    const { atlas, clusterName, instance, connector, databaseDualUsers, redactor } = atlasHarness();
    const first = synth("generic-password", "atlas-scram");
    await connector.setDatabasePassword?.({
      region: "us-east-1",
      instance,
      user: ATLAS_DUAL_USER_A,
      password: first,
    });
    expect(atlas.users.get(ATLAS_DUAL_USER_A)).toMatchObject({
      password: first,
      databaseName: "admin",
      scopes: [{ name: clusterName, type: "CLUSTER" }],
    });
    expect(redactor.literals).toContain(first);

    const dual = databaseDualUsers({ region: "us-east-1", instance, databaseName: "app" });
    expect(dual?.names).toEqual([ATLAS_DUAL_USER_A, ATLAS_DUAL_USER_B]);
    for (const other of ["ec2-ebs:i-0123456789abcdef0:vol-0123456789abcdef0", "shop-prod"]) {
      expect(databaseDualUsers({ region: "us-east-1", instance: other })).toBeUndefined();
    }
    const second = synth("generic-password", "atlas-rot-b");
    await dual?.upsert({ username: ATLAS_DUAL_USER_B, password: second });
    expect((await dual?.list())?.map((user) => user.username)).toEqual([
      ATLAS_DUAL_USER_A,
      ATLAS_DUAL_USER_B,
    ]);
    // Atlas has carried the change out once the call is over: the app can sign in.
    const { private: host } = atlas.hosts({ name: clusterName });
    expect(atlas.signIn(host, ATLAS_DUAL_USER_B, second)).toMatchObject({ name: clusterName });
    await dual?.remove(ATLAS_DUAL_USER_A);
    expect([...atlas.users.keys()]).toEqual([ATLAS_DUAL_USER_B]);

    const role = "arn:aws:iam::123456789012:role/opscrew-shop-prod-app";
    await connector.setDatabasePassword?.({
      ...{ region: "us-east-1", instance, user: role, password: "" },
    });
    expect(atlas.users.get(role)).toMatchObject({ awsIAMType: "ROLE", databaseName: "$external" });
    expect(atlas.users.get(role)?.password).toBeUndefined();
  });

  it("reads what the cluster has: its backup schedule, protection, disk and what a copy costs", async () => {
    const { connector, db } = atlasHarness();
    expect(await connector.readDatabase?.(db)).toMatchObject({
      size: "M10",
      storageGb: 10,
      // From the schedule at Atlas, not from the plan.
      keepsDays: 14,
      restoreWindowDays: 7,
      snapshotKeepsDays: 365,
      deletionProtection: true,
      // No command closes it to the app, which a restore's approval has to say.
      staysOpen: true,
      copy: { size: "M10", storageGb: 10, hourlyUsd: ATLAS_TIERS.M10.hourlyUsd, includedGb: 10 },
    });
    const without = atlasHarness();
    without.atlas.schedules.clear();
    expect(await without.connector.readDatabase?.(without.db)).toMatchObject({
      ...{ keepsDays: 0, restoreWindowDays: 0 },
    });
  });

  it("B-9: keeps a snapshot taken by hand for a year, and says until when", async () => {
    const now = new Date("2026-12-27T12:00:00Z");
    const { atlas, connector, db, instance, clusterName } = atlasHarness({ now: () => now });
    atlas.addSnapshot(clusterName, { createdAt: "2026-12-27T03:00:00Z", keepsDays: 14 });
    expect(connector.snapshotKeepsDays?.("mongodb-atlas-aws")).toBe(365);
    expect(connector.snapshotKeepsDays?.("rds-postgres")).toBeUndefined();
    const taken = await connector.takeSnapshot?.({
      ...{ region: "us-east-1", service: db.service, instanceId: instance, snapshotId: "before" },
    });
    expect(taken).toMatchObject({ expiresAt: "2027-12-27T12:00:00.000Z" });
    const all = await connector.listSnapshots?.({
      ...{ region: "us-east-1", service: db.service, identifierPrefix: instance },
    });
    expect(all?.map((one) => [one.name, one.automatic, one.expiresAt])).toEqual([
      ["before", undefined, "2027-12-27T12:00:00.000Z"],
      [undefined, true, "2027-01-10T03:00:00.000Z"],
    ]);
    await connector.deleteSnapshot?.({ ...db, snapshotId: taken?.id ?? "" });
    expect(atlas.snapshots.get(clusterName)).toHaveLength(1);
  });

  it.each(["drill", "restore"] as const)(
    "B-1, B-2: finds and removes the copy of a %s by its real id, and leaves the app's login alone",
    async (use) => {
      const h = atlasHarness({ network: "peering" });
      const { atlas, clusterName, db } = h;
      const own = synth("generic-password", "atlas-live");
      await h.connector.setDatabasePassword?.({
        ...{ region: db.region, instance: db.instance, user: ATLAS_DUAL_USER_A, password: own },
      });
      const live = { ...atlas.users.get(ATLAS_DUAL_USER_A) };
      const { id: snapshotId } = atlas.addSnapshot(clusterName);
      const { copyId, marks } = realCopy(use);
      const copy = await h.makeDatabaseCopy({
        ...{ ...db, snapshotId, takenAt: "2026-12-27T03:00:00Z", copyId, marks, task: {} },
      });
      const [, name = ""] = atlas.made;
      expect(name).toMatch(/^opscrew-copy-[0-9a-f]{10}$/);
      expect(name.length).toBeLessThanOrEqual(23);
      expect(copy).toEqual({
        instance: `atlas-copy:${atlas.projectId}:${name}`,
        host: `${name}-pri.abc12.mongodb.net`,
        port: "0",
      });

      const login = h.copyLogin({ ...db, copyId, marks });
      const temporary = synth("generic-password", "atlas-copy");
      await login?.open({ password: temporary, opens: ["copy"] });
      expect(login?.serverName).toBe(name);
      const user = login?.username ?? "";
      const { private: liveHost } = atlas.hosts({ name: clusterName });
      expect(atlas.signIn(copy.host, user, temporary)).toMatchObject({ data: "live-data" });
      expect(atlas.signIn(liveHost, user, temporary)).toBe("login");
      expect(atlas.users.get(user)?.deleteAfterDate).toBeDefined();
      // The app's own login is what it was, and doesn't open the copy.
      expect(atlas.users.get(ATLAS_DUAL_USER_A)).toEqual(live);
      expect(atlas.signIn(liveHost, ATLAS_DUAL_USER_A, own)).toMatchObject({ name: clusterName });
      expect(atlas.signIn(copy.host, ATLAS_DUAL_USER_A, own)).toBe("login");

      // Its id comes back from the tags, whose characters are fewer than the marks'.
      expect(await h.listDatabaseCopies({ ...db, marks })).toEqual([
        { id: copyId, name, marks, kind: "server", state: "IDLE", namedAsCopy: true },
      ]);
      await h.deleteDatabaseCopy({ ...db, copyId, marks });
      await h.deleteDatabaseCopy({ ...db, copyId, marks });
      expect([...atlas.users.keys()]).toEqual([ATLAS_DUAL_USER_A]);
      await h.listDatabaseCopies({ ...db, marks });
      await h.listDatabaseCopies({ ...db, marks });
      expect(await h.listDatabaseCopies({ ...db, marks })).toEqual([]);
      expect([...atlas.clusters.keys()]).toEqual([clusterName]);
    },
  );

  it("B-1: finds the login of a copy whose cluster is gone, and never sets a password for a copy", async () => {
    const { atlas, db, connector, copyLogin, listDatabaseCopies, deleteDatabaseCopy } =
      atlasHarness();
    const { copyId, marks } = realCopy("drill");
    const password = synth("generic-password", "atlas-left");
    const name = atlasCopyName(copyId);
    atlas.add({ name, tags: atlasTags(marks) });
    await copyLogin({ ...db, copyId, marks })?.open({ password, opens: ["copy"] });
    atlas.clusters.delete(name);
    expect(await listDatabaseCopies({ ...db, marks })).toMatchObject([
      { id: copyId, kind: "login", marks },
    ]);
    await deleteDatabaseCopy({ ...db, copyId, marks });
    expect(atlas.users.size).toBe(0);
    await expect(
      connector.setDatabasePassword?.({
        region: "us-east-1",
        instance: `atlas-copy:${atlas.projectId}:opscrew-copy-0123456789`,
        user: ATLAS_DUAL_USER_A,
        password,
      }),
    ).rejects.toThrow("no users of its own");
    expect(atlas.users.size).toBe(0);
  });

  it("never deletes a cluster that isn't the copy it is asked for", async () => {
    const { atlas, clusterName, db, instance, deleteDatabaseCopy, listDatabaseCopies } =
      atlasHarness();
    const { copyId, marks } = realCopy("drill");
    await expect(deleteDatabaseCopy({ ...db, copyId: instance, marks })).rejects.toThrow(
      "live MongoDB Atlas cluster",
    );
    const other = realCopy("drill", "20261228t113000z");
    atlas.add({ name: atlasCopyName(copyId), tags: atlasTags(other.marks) });
    await expect(deleteDatabaseCopy({ ...db, copyId, marks })).rejects.toThrow(
      "does not carry OpsCrew's throwaway copy tags",
    );
    // The tags of a copy on a cluster of somebody's own don't make it that copy.
    atlas.add({ name: "somebodys-own", tags: atlasTags(marks) });
    const found = await listDatabaseCopies({ ...db, marks });
    expect(found.map(({ id }) => id)).not.toContain(copyId);
    expect([...atlas.clusters.keys()]).toContain(clusterName);
    expect(atlas.clusters.size).toBe(3);
  });

  it("B-11: gives the copy of a large disk the smallest tier that holds it", async () => {
    const h = atlasHarness({ diskGb: 600 });
    const { id: snapshotId } = h.atlas.addSnapshot(h.clusterName);
    expect((await h.connector.readDatabase?.(h.db))?.copy).toEqual({
      size: "M40",
      storageGb: 600,
      hourlyUsd: ATLAS_TIERS.M40.hourlyUsd,
      includedGb: ATLAS_TIERS.M40.defaultStorageGb,
    });
    const { copyId, marks } = realCopy("drill");
    await h.makeDatabaseCopy({
      ...{ ...h.db, snapshotId, takenAt: "2026-12-27T03:00:00Z", copyId, marks, task: {} },
    });
    expect(h.atlas.clusters.get(atlasCopyName(copyId))).toMatchObject({ tier: "M40", diskGb: 600 });
    expect([10, 128, 129, 255, 256, 512, 1024, 1025, 4096, 4097].map(atlasCopyTier)).toEqual([
      ...["M10", "M10", "M20", "M20", "M30", "M30", "M40", "M50", "M50", undefined],
    ]);
  });

  it("L-8: waits for the copy's address in the app's network, and never takes the public one", async () => {
    const { copyId, marks } = realCopy("drill");
    const h = atlasHarness({ network: "privatelink" });
    const { id: snapshotId } = h.atlas.addSnapshot(h.clusterName);
    const input = { snapshotId, takenAt: "2026-12-27T03:00:00Z", copyId, marks, task: {} };
    const copy = await h.makeDatabaseCopy({ ...h.db, ...input });
    expect(copy.host).toBe(`${atlasCopyName(copyId)}-pl-0.abc12.mongodb.net`);

    const none = atlasHarness({
      ...{ network: "privatelink", noPrivateAddress: true, maxPollAttempts: 6 },
    });
    const snapshot = none.atlas.addSnapshot(none.clusterName).id;
    await expect(
      none.makeDatabaseCopy({ ...none.db, ...input, snapshotId: snapshot }),
    ).rejects.toThrow("no private address");
    expect(await none.listDatabaseCopies({ ...none.db, marks })).toHaveLength(1);
  });

  it("leaves a copy that a failure stopped where the next run finds it", async () => {
    const { copyId, marks } = realCopy("drill");
    const input = { takenAt: "2026-12-27T03:00:00Z", copyId, marks, task: {} };
    const at = (path: string, status: number): FakeAtlasOptions => ({
      failOn: (request) =>
        request.method === "POST" && request.path.endsWith(path)
          ? { status, body: '{"detail":"forced"}' }
          : undefined,
    });
    // Atlas made nothing.
    const refused = atlasHarness(at("/clusters", 400));
    const said: string[] = [];
    const first = refused.atlas.addSnapshot(refused.clusterName).id;
    await expect(
      refused.makeDatabaseCopy({
        ...{ ...refused.db, ...input, snapshotId: first, onRequest: (what) => said.push(what) },
      }),
    ).rejects.toThrow("HTTP 400");
    expect(said).toEqual(["sent", "refused"]);
    expect(refused.atlas.clusters.size).toBe(1);

    const cases: [FakeAtlasOptions & { maxPollAttempts?: number }, string][] = [
      [at("/backup/restoreJobs", 500), "HTTP 500"],
      [{ restoreNeverFinishes: true, maxPollAttempts: 6 }, "did not finish within"],
    ];
    for (const [options, message] of cases) {
      const h = atlasHarness(options);
      const { id: snapshotId } = h.atlas.addSnapshot(h.clusterName);
      await expect(h.makeDatabaseCopy({ ...h.db, ...input, snapshotId })).rejects.toThrow(message);
      expect(await h.listDatabaseCopies({ ...h.db, marks })).toMatchObject([{ id: copyId }]);
      await h.deleteDatabaseCopy({ ...h.db, copyId, marks });
      expect(h.atlas.clusters.get(atlasCopyName(copyId))?.deleting).toBeDefined();
    }
  });

  it("restores to a time only within the window that Atlas keeps", async () => {
    const now = new Date("2026-12-27T12:00:00Z");
    const h = atlasHarness({ now: () => now });
    const { copyId, marks } = realCopy("restore");
    const pointInTime = "2026-12-27T11:30:00Z";
    await h.makeDatabaseCopy({
      ...{ ...h.db, snapshotId: pointInTime, takenAt: pointInTime, pointInTime },
      ...{ copyId, marks, task: {} },
    });
    const asked = h.atlas.requests.find((one) => one.path.endsWith("/backup/restoreJobs"));
    expect(asked?.body).toMatchObject({
      deliveryType: "pointInTime",
      pointInTimeUTCSeconds: Date.parse(pointInTime) / 1000,
    });
  });

  it("L-5: turns termination protection off for a destroy with --delete-data only, and on again", async () => {
    const { atlas, clusterName, connector, db } = atlasHarness();
    const live = atlas.clusters.get(clusterName);
    await expect(connector.prepareDatabaseDestroy?.({ ...db, deleteData: false })).rejects.toThrow(
      "--delete-data",
    );
    expect(live?.protected).toBe(true);
    const ready = await connector.prepareDatabaseDestroy?.({ ...db, deleteData: true });
    expect(ready?.disabledDeletionProtection).toBe(true);
    expect(ready?.warnings?.join(" ")).toContain("$0.125/GB");
    expect(live?.protected).toBe(false);
    await ready?.restoreProtection?.();
    expect(live?.protected).toBe(true);
    // A cluster that the destroy did delete has nothing left to protect.
    if (live !== undefined) live.deleting = 5;
    if (live !== undefined) live.protected = false;
    await ready?.restoreProtection?.();
    expect(live?.protected).toBe(false);
  });

  it("writes any mark in the characters that Atlas takes, and reads it back", () => {
    const text = "atlas:65a1:shop/prod=ü+1 a_b";
    expect(toAtlasTag(text)).toMatch(/^[A-Za-z0-9 ;@_.+-]+$/);
    expect(fromAtlasTag(toAtlasTag(text))).toBe(text);
  });
});
