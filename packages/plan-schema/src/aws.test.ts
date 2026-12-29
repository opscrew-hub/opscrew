import { describe, expect, it } from "vitest";
import {
  AWS_EC2_EBS_DB_SERVICES,
  AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN,
  AWS_SES_EMAIL_SERVICES,
  AwsTargetSchema,
  isAwsEc2EbsDatabaseService,
  isAwsGravitonInstanceType,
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

  it("exports Wave 1 service IDs and type guard", () => {
    expect(AWS_EC2_EBS_DB_SERVICES).toEqual([
      "ec2-ebs-postgres",
      "ec2-ebs-mysql",
      "ec2-ebs-mariadb",
    ]);
    expect(isAwsEc2EbsDatabaseService("ec2-ebs-postgres")).toBe(true);
    expect(isAwsEc2EbsDatabaseService("ec2-ebs-mysql")).toBe(true);
    expect(isAwsEc2EbsDatabaseService("ec2-ebs-mariadb")).toBe(true);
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
