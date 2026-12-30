import { describe, expect, it } from "vitest";
import {
  AWS_ATLAS_DEDICATED_TIERS,
  AWS_ATLAS_DEFAULT_CIDR,
  AWS_AURORA_SERVERLESS_DB_SERVICES,
  AWS_EC2_EBS_DB_SERVICES,
  AWS_MONGODB_ATLAS_SERVICE,
  AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN,
  AWS_SES_EMAIL_SERVICES,
  AwsTargetSchema,
  isAuroraZeroAcuVersionSupported,
  isAwsAtlasDedicatedTier,
  isAwsAuroraDatabaseService,
  isAwsEc2EbsDatabaseService,
  isAwsGravitonInstanceType,
  isAwsMongoDbAtlasService,
  isAwsSesEmailService,
} from "./aws";
import { DeployProviderSchema, isManagedCloudProvider } from "./enums";
import { isManagedCloudTarget, targetArch } from "./plan";

function baseAwsTarget(overrides: Record<string, unknown> = {}) {
  return {
    provider: "aws" as const,
    mode: "aws-managed" as const,
    region: "us-east-1",
    preset: "lean" as const,
    compute: "lightsail-containers" as const,
    components: {
      compute: {
        service: "lightsail-containers",
        why: "Flat-rate $7/mo HTTPS container with zero ALB/NAT cost traps.",
        alternatives: [
          {
            service: "ecs-fargate",
            monthlyCostUsd: 30,
            whyNot: "Requires $16.43/mo ALB base fee for a small solo app.",
          },
        ],
        monthlyCostUsd: 7,
        config: { power: "nano", scale: 1 },
      },
      database: {
        service: "rds-postgres",
        why: "Managed PostgreSQL 17 with automated daily backups and zero code changes.",
        alternatives: [],
        monthlyCostUsd: 14,
        config: { instanceClass: "db.t4g.micro", multiAz: false },
      },
      network: {
        service: "vpc-public-strict-sg",
        why: "Avoids $32.85/mo NAT Gateway charge while keeping RDS in private subnets.",
        alternatives: [],
        monthlyCostUsd: 0,
        config: { natGateway: false },
      },
    },
    ...overrides,
  };
}

describe("034 AWS target schema (T3403)", () => {
  it("accepts a valid AWS managed target with default-on guardrails and observability", () => {
    const parsed = AwsTargetSchema.parse(baseAwsTarget());
    expect(parsed.provider).toBe("aws");
    expect(parsed.guardrails).toEqual({
      privateDatabase: true,
      encryptionAtRest: true,
      automatedBackups: true,
      s3BlockPublicAccess: true,
      leastPrivilegeIam: true,
      logRetention: true,
      noPrivateCa: true,
    });
    expect(parsed.observability.logsRetentionDays).toBe(30);
    expect(parsed.observability.alarms).toBe(true);
    expect(isManagedCloudTarget(parsed)).toBe(true);
    expect(isManagedCloudProvider("aws")).toBe(true);
    expect(DeployProviderSchema.options).toContain("aws");
  });

  it("refuses disabling any guardrail silently, and accepts it with an explicit recorded exception", () => {
    const silent = AwsTargetSchema.safeParse(
      baseAwsTarget({
        guardrails: { privateDatabase: false },
      }),
    );
    expect(silent.success).toBe(false);
    if (!silent.success) {
      expect(silent.error.issues[0]?.message).toContain("cannot be disabled silently");
    }

    const recorded = AwsTargetSchema.safeParse(
      baseAwsTarget({
        guardrails: { privateDatabase: false },
        exceptions: [
          {
            guardrail: "privateDatabase",
            reason: "Temporary migration access from a fixed office CIDR, closed after import.",
          },
        ],
      }),
    );
    expect(recorded.success).toBe(true);
  });

  it("refuses Fargate for databases, invalid CloudWatch log retention, and conflicting pins", () => {
    const fargateDb = AwsTargetSchema.safeParse(
      baseAwsTarget({
        components: {
          database: {
            service: "ecs-fargate-postgres",
            why: "wrong",
            monthlyCostUsd: 15,
          },
        },
      }),
    );
    expect(fargateDb.success).toBe(false);
    if (!fargateDb.success) {
      expect(fargateDb.error.issues[0]?.message).toContain("refuses Fargate for databases");
    }

    const badRetention = AwsTargetSchema.safeParse(
      baseAwsTarget({
        observability: { logsRetentionDays: 999 },
      }),
    );
    expect(badRetention.success).toBe(false);

    const badNatPin = AwsTargetSchema.safeParse(
      baseAwsTarget({
        pins: { noNat: true },
        components: {
          network: {
            service: "vpc-nat",
            why: "NAT enabled",
            monthlyCostUsd: 33,
            config: { natGateway: true },
          },
        },
      }),
    );
    expect(badNatPin.success).toBe(false);
    if (!badNatPin.success) {
      expect(badNatPin.error.issues[0]?.message).toContain("conflicts with pins.noNat");
    }
  });
});

describe("the CPU architecture of an AWS target (#87)", () => {
  /** An AWS target with `compute` and its compute `config`. */
  const target = (compute: string, config: Record<string, unknown>) =>
    AwsTargetSchema.parse(
      baseAwsTarget({
        compute,
        components: {
          compute: { service: compute, config, monthlyCostUsd: 12, why: "fixture" },
        },
      }),
    );

  it("names Graviton instance types arm64", () => {
    for (const type of ["t4g.small", "m7gd.large", "c6gn.xlarge", "a1.medium"]) {
      expect(isAwsGravitonInstanceType(type), type).toBe(true);
    }
    for (const type of ["t3.small", "m7i.large", "c5n.xlarge"]) {
      expect(isAwsGravitonInstanceType(type), type).toBe(false);
    }
  });

  it("builds an ec2-compose host's image for its instance type, or its set architecture", () => {
    expect(targetArch(target("ec2-compose", {}))).toBe("arm64");
    expect(targetArch(target("ec2-compose", { instanceType: "t4g.small" }))).toBe("arm64");
    expect(targetArch(target("ec2-compose", { instanceType: "t3.small" }))).toBe("amd64");
    expect(targetArch(target("ec2-compose", { architecture: "x86_64" }))).toBe("amd64");
    expect(targetArch(target("ec2-compose", { architecture: "arm64" }))).toBe("arm64");
  });

  it("builds an ecs-ec2 cluster's image for its instance type, or its set architecture (#409)", () => {
    expect(targetArch(target("ecs-ec2", {}))).toBe("arm64");
    expect(targetArch(target("ecs-ec2", { instanceType: "t4g.medium" }))).toBe("arm64");
    expect(targetArch(target("ecs-ec2", { instanceType: "t3.medium" }))).toBe("amd64");
    expect(targetArch(target("ecs-ec2", { architecture: "x86_64" }))).toBe("amd64");
    expect(targetArch(target("ecs-ec2", { architecture: "arm64" }))).toBe("arm64");
  });

  it.each(["ecs-fargate", "lambda-web", "lambda-event"])(
    "builds a %s image for its set architecture, else arm64 (#409)",
    (compute) => {
      expect(targetArch(target(compute, {}))).toBe("arm64");
      expect(targetArch(target(compute, { architecture: "arm64" }))).toBe("arm64");
      expect(targetArch(target(compute, { architecture: "x86_64" }))).toBe("amd64");
      // An instance type is no setting of theirs, so it decides nothing.
      expect(targetArch(target(compute, { instanceType: "t3.small" }))).toBe("arm64");
    },
  );

  it("builds a lightsail-containers image for amd64, the only architecture it runs (#409)", () => {
    expect(targetArch(target("lightsail-containers", {}))).toBe("amd64");
    expect(targetArch(target("lightsail-containers", { power: "nano", scale: 1 }))).toBe("amd64");
    expect(targetArch(target("lightsail-containers", { architecture: "x86_64" }))).toBe("amd64");
  });

  it("reads an AWS target without a compute component as its compute's default (#409)", () => {
    const bare = (compute: string) =>
      AwsTargetSchema.parse(baseAwsTarget({ compute, components: {} }));
    expect(targetArch(bare("ecs-fargate"))).toBe("arm64");
    expect(targetArch(bare("ecs-ec2"))).toBe("arm64");
    expect(targetArch(bare("ec2-compose"))).toBe("arm64");
    expect(targetArch(bare("lightsail-containers"))).toBe("amd64");
  });
});

describe("an AWS target records the GitHub OIDC provider OpsCrew created (#87)", () => {
  it("leaves it out by default, and keeps true or false when recorded", () => {
    expect(AwsTargetSchema.parse(baseAwsTarget()).createOidcProvider).toBeUndefined();
    for (const value of [true, false]) {
      expect(
        AwsTargetSchema.parse(baseAwsTarget({ createOidcProvider: value })).createOidcProvider,
      ).toBe(value);
    }
    expect(AwsTargetSchema.safeParse(baseAwsTarget({ createOidcProvider: "yes" })).success).toBe(
      false,
    );
  });
});

describe("pins.cloudFront puts CloudFront in front of an AWS app (T3413)", () => {
  const cloudFrontEdge = {
    service: "cloudfront-acm",
    why: "CloudFront in front of the app.",
    alternatives: [],
    monthlyCostUsd: 0,
    config: { cloudFront: true },
  };
  const ecsCompute = {
    service: "ecs-fargate",
    why: "ECS on Fargate behind an ALB.",
    alternatives: [],
    monthlyCostUsd: 30,
    config: { alb: true },
  };

  it("accepts the pin on an ECS app behind its load balancer", () => {
    for (const compute of ["ecs-fargate", "ecs-ec2"] as const) {
      const parsed = AwsTargetSchema.parse(
        baseAwsTarget({
          compute,
          pins: { cloudFront: true },
          components: {
            compute: { ...ecsCompute, service: compute },
            edge: cloudFrontEdge,
          },
        }),
      );
      expect(parsed.pins.cloudFront).toBe(true);
    }
  });

  it("refuses it on Lightsail and Lambda, which have no security group for its prefix list", () => {
    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      const result = AwsTargetSchema.safeParse(
        baseAwsTarget({
          compute,
          pins: { cloudFront: true },
          components: { compute: { ...ecsCompute, service: compute }, edge: cloudFrontEdge },
        }),
      );
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues[0]?.path).toEqual(["pins", "cloudFront"]);
      expect(result.error.issues[0]?.message).toContain("no security group");
    }
  });

  it("accepts the pin on ec2-compose (T3415)", () => {
    const result = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ec2-compose",
        pins: { cloudFront: true },
        components: {
          compute: { ...ecsCompute, service: "ec2-compose" },
          edge: cloudFrontEdge,
        },
      }),
    );
    expect(result.success).toBe(true);
  });

  it("refuses it on an ECS worker app, which has no load balancer for CloudFront to reach", () => {
    const result = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ecs-fargate",
        pins: { cloudFront: true },
        components: { compute: { ...ecsCompute, config: { alb: false } }, edge: cloudFrontEdge },
      }),
    );
    expect(result.success).toBe(false);
  });

  it("refuses a CloudFront edge the pin doesn't ask for, and a pin the edge doesn't follow", () => {
    const unpinned = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ecs-fargate",
        components: { compute: ecsCompute, edge: cloudFrontEdge },
      }),
    );
    expect(unpinned.success).toBe(false);
    if (!unpinned.success) {
      expect(unpinned.error.issues[0]?.path).toEqual(["components", "edge", "service"]);
    }
    const ignored = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ecs-fargate",
        pins: { cloudFront: true },
        components: {
          compute: ecsCompute,
          edge: { ...cloudFrontEdge, service: "cloudflare-dns-acm" },
        },
      }),
    );
    expect(ignored.success).toBe(false);
  });
});

describe("114 Wave 1 EC2 + EBS container database schema validation (T11401)", () => {
  const ec2DbComponent = (
    service: "ec2-ebs-postgres" | "ec2-ebs-mysql" | "ec2-ebs-mariadb",
    config: Record<string, string | number | boolean>,
  ) => ({
    service,
    why: "EC2 + EBS container database.",
    alternatives: [],
    monthlyCostUsd: 8.62,
    config,
  });

  it("exports Wave 1 + Wave 4 EC2+EBS service IDs and type guard", () => {
    expect(AWS_EC2_EBS_DB_SERVICES).toEqual([
      "ec2-ebs-postgres",
      "ec2-ebs-mysql",
      "ec2-ebs-mariadb",
      "ec2-ebs-mongodb",
    ]);
    expect(isAwsEc2EbsDatabaseService("ec2-ebs-postgres")).toBe(true);
    expect(isAwsEc2EbsDatabaseService("ec2-ebs-mysql")).toBe(true);
    expect(isAwsEc2EbsDatabaseService("ec2-ebs-mariadb")).toBe(true);
    expect(isAwsEc2EbsDatabaseService("ec2-ebs-mongodb")).toBe(true);
    expect(isAwsEc2EbsDatabaseService("rds-postgres")).toBe(false);
  });

  it("accepts dedicated EC2+EBS database behind an existing NAT Gateway and refuses colocated on ec2-compose until supported", () => {
    const colocated = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ec2-compose",
        components: {
          compute: {
            service: "ec2-compose",
            why: "host",
            monthlyCostUsd: 10,
            config: { instanceType: "t4g.micro" },
          },
          database: ec2DbComponent("ec2-ebs-postgres", {
            placement: "colocated",
            storageGb: 20,
            backupRetentionDays: 7,
          }),
          network: {
            service: "vpc-public-strict-sg",
            why: "no nat",
            monthlyCostUsd: 0,
            config: { natGateway: false },
          },
        },
      }),
    );
    expect(colocated.success).toBe(false);

    const dedicated = AwsTargetSchema.safeParse(
      baseAwsTarget({
        preset: "production-ha",
        compute: "ecs-fargate",
        components: {
          compute: {
            service: "ecs-fargate",
            why: "ecs",
            monthlyCostUsd: 35,
            config: { cpu: 512, memoryMb: 1024 },
          },
          database: ec2DbComponent("ec2-ebs-mariadb", {
            placement: "dedicated",
            instanceType: "t4g.micro",
            storageGb: 30,
            backupRetentionDays: 14,
          }),
          network: {
            service: "vpc-private-nat-endpoints",
            why: "nat",
            monthlyCostUsd: 36.5,
            config: { natGateway: true },
          },
        },
      }),
    );
    expect(dedicated.success).toBe(true);
  });

  it("refuses invalid placement, dedicated without NAT, small disk, zero retention, public IP, SSM endpoints, and Lightsail/Lambda", () => {
    const validDedicatedBase = (dbConfig: Record<string, string | number | boolean>) =>
      baseAwsTarget({
        preset: "production-ha",
        compute: "ecs-fargate",
        components: {
          compute: { service: "ecs-fargate", why: "ecs", monthlyCostUsd: 35, config: {} },
          database: ec2DbComponent("ec2-ebs-postgres", dbConfig),
          network: {
            service: "vpc-private-nat-endpoints",
            why: "nat",
            monthlyCostUsd: 36.5,
            config: { natGateway: true },
          },
        },
      });

    // Dedicated without NAT Gateway
    const noNat = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ecs-fargate",
        components: {
          compute: { service: "ecs-fargate", why: "ecs", monthlyCostUsd: 30, config: {} },
          database: ec2DbComponent("ec2-ebs-postgres", {
            placement: "dedicated",
            instanceType: "t4g.micro",
            storageGb: 20,
            backupRetentionDays: 7,
          }),
          network: {
            service: "vpc-public-strict-sg",
            why: "no nat",
            monthlyCostUsd: 0,
            config: { natGateway: false },
          },
        },
      }),
    );
    expect(noNat.success).toBe(false);

    // Colocated on ecs-fargate
    const badColocated = AwsTargetSchema.safeParse(
      validDedicatedBase({ placement: "colocated", storageGb: 20, backupRetentionDays: 7 }),
    );
    expect(badColocated.success).toBe(false);

    // storageGb < 20
    const smallDisk = AwsTargetSchema.safeParse(
      validDedicatedBase({ placement: "dedicated", storageGb: 10, backupRetentionDays: 7 }),
    );
    expect(smallDisk.success).toBe(false);

    // backupRetentionDays < 1
    const zeroRetention = AwsTargetSchema.safeParse(
      validDedicatedBase({ placement: "dedicated", storageGb: 20, backupRetentionDays: 0 }),
    );
    expect(zeroRetention.success).toBe(false);

    // Public IP on DB machine refused unconditionally
    const publicDb = AwsTargetSchema.safeParse(
      validDedicatedBase({ placement: "dedicated", storageGb: 20, publicIp: true }),
    );
    expect(publicDb.success).toBe(false);

    // SSM Interface Endpoints refused
    const ssmEndpoints = AwsTargetSchema.safeParse(
      validDedicatedBase({
        placement: "dedicated",
        storageGb: 20,
        ssmInterfaceEndpoints: true,
      }),
    );
    expect(ssmEndpoints.success).toBe(false);

    // Lightsail and Lambda refused
    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      const unreachable = AwsTargetSchema.safeParse(
        baseAwsTarget({
          compute,
          components: {
            compute: { service: compute, why: "c", monthlyCostUsd: 7, config: {} },
            database: ec2DbComponent("ec2-ebs-postgres", { storageGb: 20 }),
          },
        }),
      );
      expect(unreachable.success).toBe(false);
    }
  });
});

describe("114 Wave 2 Amazon SES email schema validation (T11405)", () => {
  const emailComp = (service: string, config: Record<string, string | number | boolean> = {}) => ({
    service,
    why: "Amazon SES transactional email (2026 Essentials default)",
    monthlyCostUsd: 1.6,
    config,
  });

  it("identifies ses-smtp and ses-api as Wave 2 SES services", () => {
    expect(AWS_SES_EMAIL_SERVICES).toEqual(["ses-smtp", "ses-api"]);
    expect(AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN).toBe("ses-bounce");
    expect(isAwsSesEmailService("ses-smtp")).toBe(true);
    expect(isAwsSesEmailService("ses-api")).toBe(true);
    expect(isAwsSesEmailService("ses")).toBe(false);
  });

  it("accepts ses-smtp on all AWS computes including lightsail-containers and lambda-web", () => {
    for (const compute of [
      "ec2-compose",
      "ecs-fargate",
      "ecs-ec2",
      "lightsail-containers",
      "lambda-web",
    ] as const) {
      const parsed = AwsTargetSchema.safeParse(
        baseAwsTarget({
          compute,
          components: {
            compute: { service: compute, why: "c", monthlyCostUsd: 7, config: {} },
            email: emailComp("ses-smtp", {
              mailFromSubdomain: "ses-bounce",
              behaviorOnMxFailure: "USE_DEFAULT_VALUE",
              dmarcPolicy: "none",
              pricingPlan: "essentials",
              monthlyEmails: 10000,
            }),
          },
        }),
      );
      expect(parsed.success, compute).toBe(true);
    }
  });

  it("accepts ses-api on ec2-compose, ecs-fargate, ecs-ec2, and lambda-web, and refuses lightsail-containers", () => {
    for (const compute of ["ec2-compose", "ecs-fargate", "ecs-ec2", "lambda-web"] as const) {
      const parsed = AwsTargetSchema.safeParse(
        baseAwsTarget({
          compute,
          components: {
            compute: { service: compute, why: "c", monthlyCostUsd: 7, config: {} },
            email: emailComp("ses-api", { mailFromSubdomain: "bounce" }),
          },
        }),
      );
      expect(parsed.success, compute).toBe(true);
    }

    const lightsailApi = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "lightsail-containers",
        components: {
          compute: { service: "lightsail-containers", why: "c", monthlyCostUsd: 7, config: {} },
          email: emailComp("ses-api"),
        },
      }),
    );
    expect(lightsailApi.success).toBe(false);
    if (!lightsailApi.success) {
      expect(lightsailApi.error.issues[0]?.message).toContain("ses-api");
      expect(lightsailApi.error.issues[0]?.message).toContain("lightsail-containers");
    }
  });

  it("refuses invalid email service names, bad MAIL FROM subdomains, invalid enum fields, and dedicated IP", () => {
    const unknownService = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ecs-fargate",
        components: {
          compute: { service: "ecs-fargate", why: "c", monthlyCostUsd: 25, config: {} },
          email: emailComp("ses"),
        },
      }),
    );
    expect(unknownService.success).toBe(false);

    for (const badSubdomain of ["", "-bad", "bad-", "UPPER", "has space", "a..b"]) {
      const parsed = AwsTargetSchema.safeParse(
        baseAwsTarget({
          compute: "ecs-fargate",
          components: {
            compute: { service: "ecs-fargate", why: "c", monthlyCostUsd: 25, config: {} },
            email: emailComp("ses-smtp", { mailFromSubdomain: badSubdomain }),
          },
        }),
      );
      expect(parsed.success, `subdomain=${badSubdomain}`).toBe(false);
    }

    const badMxFailure = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ecs-fargate",
        components: {
          compute: { service: "ecs-fargate", why: "c", monthlyCostUsd: 25, config: {} },
          email: emailComp("ses-smtp", { behaviorOnMxFailure: "DROP" }),
        },
      }),
    );
    expect(badMxFailure.success).toBe(false);

    const dedicatedIp = AwsTargetSchema.safeParse(
      baseAwsTarget({
        compute: "ecs-fargate",
        components: {
          compute: { service: "ecs-fargate", why: "c", monthlyCostUsd: 25, config: {} },
          email: emailComp("ses-smtp", { dedicatedIp: true }),
        },
      }),
    );
    expect(dedicatedIp.success).toBe(false);
  });
});

describe("114 Wave 3 Aurora Serverless v2 schema validation (T11409)", () => {
  const auroraComp = (
    service: "aurora-postgres-serverless-v2" | "aurora-mysql-serverless-v2",
    config: Record<string, string | number | boolean> = {},
  ) => ({
    service,
    why: "Amazon Aurora Serverless v2",
    monthlyCostUsd: 44.8,
    config,
  });

  const targetWithAurora = (
    service: "aurora-postgres-serverless-v2" | "aurora-mysql-serverless-v2",
    config: Record<string, string | number | boolean> = {},
    compute:
      | "ec2-compose"
      | "ecs-fargate"
      | "ecs-ec2"
      | "lightsail-containers"
      | "lambda-web" = "ecs-fargate",
  ) =>
    baseAwsTarget({
      preset: "balanced",
      compute,
      components: {
        compute: { service: compute, why: "compute", monthlyCostUsd: 30, config: {} },
        database: auroraComp(service, config),
      },
    });

  it("identifies Wave 3 Aurora Serverless v2 service IDs and checks 0 ACU version floors", () => {
    expect(AWS_AURORA_SERVERLESS_DB_SERVICES).toEqual([
      "aurora-postgres-serverless-v2",
      "aurora-mysql-serverless-v2",
    ]);
    expect(isAwsAuroraDatabaseService("aurora-postgres-serverless-v2")).toBe(true);
    expect(isAwsAuroraDatabaseService("aurora-mysql-serverless-v2")).toBe(true);
    expect(isAwsAuroraDatabaseService("rds-postgres")).toBe(false);

    // PostgreSQL 0 ACU floors: 16.3+, 15.7+, 14.12+, 13.15+, 17.x
    for (const ok of ["17", "17.4", "16.6", "16.3", "15.7", "14.12", "13.15"]) {
      expect(isAuroraZeroAcuVersionSupported("aurora-postgres-serverless-v2", ok), ok).toBe(true);
    }
    for (const bad of ["16.2", "16", "15.6", "14.11", "13.14", "12.18"]) {
      expect(isAuroraZeroAcuVersionSupported("aurora-postgres-serverless-v2", bad), bad).toBe(
        false,
      );
    }

    // MySQL 0 ACU floor: 3.08.0+
    for (const ok of [
      "3.08.0",
      "3.08.1",
      "3.09.0",
      "8.0.mysql_aurora.3.08.0",
      "8.0.mysql_aurora.3.08.1",
    ]) {
      expect(isAuroraZeroAcuVersionSupported("aurora-mysql-serverless-v2", ok), ok).toBe(true);
    }
    for (const bad of ["3.07.1", "8.0.mysql_aurora.3.07.1", "2.12.2", "8.0"]) {
      expect(isAuroraZeroAcuVersionSupported("aurora-mysql-serverless-v2", bad), bad).toBe(false);
    }
  });

  it("accepts valid Aurora Serverless v2 configs on private VPC computes", () => {
    for (const compute of ["ec2-compose", "ecs-fargate", "ecs-ec2"] as const) {
      const pg = AwsTargetSchema.safeParse(
        targetWithAurora(
          "aurora-postgres-serverless-v2",
          {
            minAcu: 0,
            maxAcu: 4,
            secondsUntilAutoPause: 300,
            backupRetentionDays: 7,
            storageType: "standard",
            engineVersion: "16.6",
          },
          compute,
        ),
      );
      expect(pg.success, `pg on ${compute}`).toBe(true);

      const mysql = AwsTargetSchema.safeParse(
        targetWithAurora(
          "aurora-mysql-serverless-v2",
          {
            minAcu: 0.5,
            maxAcu: 8,
            secondsUntilAutoPause: 86_400,
            backupRetentionDays: 35,
            storageType: "aurora-iopt1",
            engineVersion: "8.0.mysql_aurora.3.08.1",
          },
          compute,
        ),
      );
      expect(mysql.success, `mysql on ${compute}`).toBe(true);
    }
  });

  it("refuses Aurora Serverless v2 on lightsail-containers and lambda-web", () => {
    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      const parsed = AwsTargetSchema.safeParse(
        targetWithAurora("aurora-postgres-serverless-v2", { minAcu: 0.5, maxAcu: 4 }, compute),
      );
      expect(parsed.success, compute).toBe(false);
    }
  });

  it("rejects invalid ACU bounds, secondsUntilAutoPause, backupRetentionDays=0, bad storageType, and incompatible 0 ACU engine versions", () => {
    const cases: Array<
      [
        string,
        "aurora-postgres-serverless-v2" | "aurora-mysql-serverless-v2",
        Record<string, string | number | boolean>,
      ]
    > = [
      ["minAcu > maxAcu", "aurora-postgres-serverless-v2", { minAcu: 4, maxAcu: 2 }],
      ["minAcu negative", "aurora-postgres-serverless-v2", { minAcu: -0.5, maxAcu: 2 }],
      ["minAcu non-half step", "aurora-postgres-serverless-v2", { minAcu: 0.25, maxAcu: 2 }],
      ["maxAcu < 0.5", "aurora-postgres-serverless-v2", { minAcu: 0, maxAcu: 0 }],
      [
        "secondsUntilAutoPause < 300",
        "aurora-postgres-serverless-v2",
        { minAcu: 0, secondsUntilAutoPause: 299 },
      ],
      [
        "secondsUntilAutoPause > 86400",
        "aurora-postgres-serverless-v2",
        { minAcu: 0, secondsUntilAutoPause: 86_401 },
      ],
      [
        "secondsUntilAutoPause float",
        "aurora-postgres-serverless-v2",
        { minAcu: 0, secondsUntilAutoPause: 300.5 },
      ],
      ["backupRetentionDays = 0", "aurora-postgres-serverless-v2", { backupRetentionDays: 0 }],
      ["backupRetentionDays = 36", "aurora-postgres-serverless-v2", { backupRetentionDays: 36 }],
      ["bad storageType", "aurora-postgres-serverless-v2", { storageType: "gp3" }],
      ["0 ACU PG 16.2", "aurora-postgres-serverless-v2", { minAcu: 0, engineVersion: "16.2" }],
      ["0 ACU PG 15.6", "aurora-postgres-serverless-v2", { minAcu: 0, engineVersion: "15.6" }],
      ["0 ACU PG 14.11", "aurora-postgres-serverless-v2", { minAcu: 0, engineVersion: "14.11" }],
      ["0 ACU PG 13.14", "aurora-postgres-serverless-v2", { minAcu: 0, engineVersion: "13.14" }],
      [
        "0 ACU MySQL 3.07.1",
        "aurora-mysql-serverless-v2",
        { minAcu: 0, engineVersion: "8.0.mysql_aurora.3.07.1" },
      ],
      // L1: omitted minAcu defaults to 0 on lean/balanced, so incompatible versions must also fail.
      [
        "omitted minAcu on balanced PG 16.2",
        "aurora-postgres-serverless-v2",
        { engineVersion: "16.2" },
      ],
      [
        "omitted minAcu on balanced MySQL 3.07.1",
        "aurora-mysql-serverless-v2",
        { engineVersion: "8.0.mysql_aurora.3.07.1" },
      ],
    ];
    for (const [label, service, cfg] of cases) {
      const parsed = AwsTargetSchema.safeParse(targetWithAurora(service, cfg));
      expect(parsed.success, label).toBe(false);
    }

    // Older versions ARE allowed when minAcu >= 0.5 (explicitly, or via production-ha default).
    const olderWithoutAutoPause = AwsTargetSchema.safeParse(
      targetWithAurora("aurora-postgres-serverless-v2", {
        minAcu: 0.5,
        maxAcu: 4,
        engineVersion: "16.2",
      }),
    );
    expect(olderWithoutAutoPause.success).toBe(true);

    const prodHaOmittedMinAcu = AwsTargetSchema.safeParse({
      ...targetWithAurora("aurora-postgres-serverless-v2", { engineVersion: "16.2" }),
      preset: "production-ha",
    });
    expect(prodHaOmittedMinAcu.success).toBe(true);
  });
});

describe("114 Wave 4 MongoDB on AWS schema validation (T11413)", () => {
  const atlasTarget = (
    config: Record<string, string | number | boolean> = {},
    compute:
      | "ec2-compose"
      | "ecs-fargate"
      | "ecs-ec2"
      | "lightsail-containers"
      | "lambda-web" = "ecs-fargate",
    extra: Record<string, unknown> = {},
  ) =>
    baseAwsTarget({
      preset: "balanced",
      compute,
      components: {
        compute: { service: compute, why: "compute", monthlyCostUsd: 30, config: {} },
        database: {
          service: "mongodb-atlas-aws",
          why: "MongoDB Atlas on AWS (M10 dedicated cluster with private peering + PITR)",
          monthlyCostUsd: 56.94,
          config,
        },
      },
      ...extra,
    });

  it("identifies mongodb-atlas-aws and validates dedicated M10+ tiers", () => {
    expect(AWS_MONGODB_ATLAS_SERVICE).toBe("mongodb-atlas-aws");
    expect(AWS_ATLAS_DEFAULT_CIDR).toBe("192.168.248.0/21");
    expect(isAwsMongoDbAtlasService("mongodb-atlas-aws")).toBe(true);
    expect(isAwsMongoDbAtlasService("ec2-ebs-mongodb")).toBe(false);
    expect(AWS_ATLAS_DEDICATED_TIERS).toContain("M10");
    expect(isAwsAtlasDedicatedTier("M10")).toBe(true);
    expect(isAwsAtlasDedicatedTier("M20")).toBe(true);
    expect(isAwsAtlasDedicatedTier("M0")).toBe(false);
    expect(isAwsAtlasDedicatedTier("FLEX")).toBe(false);
  });

  it("accepts valid ec2-ebs-mongodb (dedicated behind NAT) and mongodb-atlas-aws (M10+, VPC Peering or PrivateLink, SCRAM or IAM auth)", () => {
    const ec2Mongo = AwsTargetSchema.safeParse(
      baseAwsTarget({
        preset: "production-ha",
        compute: "ecs-fargate",
        components: {
          compute: { service: "ecs-fargate", why: "ecs", monthlyCostUsd: 35, config: {} },
          database: {
            service: "ec2-ebs-mongodb",
            why: "MongoDB 8.0 on private EC2 + EBS.",
            monthlyCostUsd: 19.4,
            config: {
              placement: "dedicated",
              instanceType: "t4g.small",
              storageGb: 50,
              backupRetentionDays: 14,
            },
          },
          network: {
            service: "vpc-private-nat-endpoints",
            why: "nat",
            monthlyCostUsd: 36.5,
            config: { natGateway: true },
          },
        },
      }),
    );
    expect(ec2Mongo.success).toBe(true);

    for (const compute of ["ec2-compose", "ecs-fargate", "ecs-ec2"] as const) {
      const parsed = AwsTargetSchema.safeParse(
        atlasTarget(
          {
            tier: "M10",
            privateLink: false,
            iamAuth: false,
            storageGb: 10,
            backupRetentionDays: 7,
            atlasCidrBlock: "192.168.248.0/21",
          },
          compute,
        ),
      );
      expect(parsed.success, `atlas vpc-peering on ${compute}`).toBe(true);
    }

    const privateLinkIam = AwsTargetSchema.safeParse(
      atlasTarget({
        tier: "M20",
        privateLink: true,
        iamAuth: true,
        storageGb: 50,
        backupRetentionDays: 35,
        atlasCidrBlock: "192.168.250.0/24",
        mongoDbMajorVersion: "7.0",
      }),
    );
    expect(privateLinkIam.success).toBe(true);
  });

  it("refuses M0, M2, M5, Flex tiers, lightsail-containers/lambda-web, bad CIDR, and public IP access", () => {
    for (const badTier of ["M0", "m0", "M2", "M5", "Flex", "FLEX", "TENANT", "M99"]) {
      const parsed = AwsTargetSchema.safeParse(atlasTarget({ tier: badTier }));
      expect(parsed.success, `tier=${badTier}`).toBe(false);
    }

    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      const parsed = AwsTargetSchema.safeParse(atlasTarget({ tier: "M10" }, compute));
      expect(parsed.success, `atlas on ${compute}`).toBe(false);
    }

    for (const [label, cfg] of [
      ["non-bool privateLink", { tier: "M10", privateLink: "yes" }],
      ["non-bool iamAuth", { tier: "M10", iamAuth: "true" }],
      ["storageGb too small", { tier: "M10", storageGb: 5 }],
      ["backupRetentionDays = 0", { tier: "M10", backupRetentionDays: 0 }],
      ["public CIDR", { tier: "M10", atlasCidrBlock: "8.8.8.0/24" }],
      ["CIDR prefix too wide (/16)", { tier: "M10", atlasCidrBlock: "192.168.0.0/16" }],
      ["CIDR prefix too wide (/20)", { tier: "M10", atlasCidrBlock: "192.168.240.0/20" }],
      ["CIDR octet > 255", { tier: "M10", atlasCidrBlock: "192.168.999.0/21" }],
      ["unsupported mongoDbMajorVersion", { tier: "M10", mongoDbMajorVersion: "6.0" }],
      ["open IP access list", { tier: "M10", ipAccessList: "0.0.0.0/0" }],
      ["publicAccess=true", { tier: "M10", publicAccess: true }],
    ] as const) {
      const parsed = AwsTargetSchema.safeParse(atlasTarget(cfg));
      expect(parsed.success, label).toBe(false);
    }
  });
});
