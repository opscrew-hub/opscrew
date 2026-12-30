/**
 * AWS managed-services target schema for `opscrew/plan.yaml` (Feature 034, ADR 0040).
 *
 * Records per component: the concrete AWS service choice, plain-English `why`, rejected
 * `alternatives`, itemized `monthlyCostUsd`, user `pins`, default-on `guardrails`, and explicit
 * recorded `exceptions` (never silent).
 */
import { z } from "zod";

/** Graviton (arm64) EC2 instance types: `a1`, or a `g` in the family's suffix (t4g, m7gd, c6gn). */
const GRAVITON_INSTANCE_TYPE = /^(?:a1|[a-z]+\d+[a-z]*g[a-z]*)\./;

/** Whether the EC2 instance type `instanceType` is a Graviton (arm64) one. */
export function isAwsGravitonInstanceType(instanceType: string): boolean {
  return GRAVITON_INSTANCE_TYPE.test(instanceType);
}

/** AWS architecture presets balancing cost, operational simplicity, and high availability. */
export const AwsPresetSchema = z.enum(["lean", "balanced", "production-ha"]);
export type AwsPreset = z.infer<typeof AwsPresetSchema>;

/** AWS compute primitives weighed per use case (App Runner excluded for new designs: closed 2026-04-30). */
export const AwsComputeKindSchema = z.enum([
  "ec2-compose",
  "lightsail-containers",
  "ecs-fargate",
  "ecs-ec2",
  "lambda-web",
  "lambda-event",
]);
export type AwsComputeKind = z.infer<typeof AwsComputeKindSchema>;

/** EC2 + EBS container database service identifiers (Feature 114, Waves 1 and 4). */
export const AWS_EC2_EBS_DB_SERVICES = [
  "ec2-ebs-postgres",
  "ec2-ebs-mysql",
  "ec2-ebs-mariadb",
  "ec2-ebs-mongodb",
] as const;
export type AwsEc2EbsDatabaseService = (typeof AWS_EC2_EBS_DB_SERVICES)[number];

/** Whether `service` is one of OpsCrew's EC2 + EBS container database services. */
export function isAwsEc2EbsDatabaseService(service: string): service is AwsEc2EbsDatabaseService {
  return (AWS_EC2_EBS_DB_SERVICES as readonly string[]).includes(service);
}

/** Valid placement modes for an EC2 + EBS container database (Feature 114, D1). */
export const AwsEc2EbsDatabasePlacementSchema = z.enum(["colocated", "dedicated"]);
export type AwsEc2EbsDatabasePlacement = z.infer<typeof AwsEc2EbsDatabasePlacementSchema>;

/** Wave 2 Amazon SES transactional email service identifiers (Feature 114, D2). */
export const AWS_SES_EMAIL_SERVICES = ["ses-smtp", "ses-api"] as const;
export type AwsSesEmailService = (typeof AWS_SES_EMAIL_SERVICES)[number];

/** Default custom MAIL FROM subdomain label (avoids `mail.<domain>` MX conflicts, D2.2). */
export const AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN = "ses-bounce" as const;

/** Whether `service` is one of OpsCrew's Amazon SES email services. */
export function isAwsSesEmailService(service: string): service is AwsSesEmailService {
  return (AWS_SES_EMAIL_SERVICES as readonly string[]).includes(service);
}

/** Wave 3 Amazon Aurora Serverless v2 database service identifiers (Feature 114, D3). */
export const AWS_AURORA_SERVERLESS_DB_SERVICES = [
  "aurora-postgres-serverless-v2",
  "aurora-mysql-serverless-v2",
] as const;
export type AwsAuroraDatabaseService = (typeof AWS_AURORA_SERVERLESS_DB_SERVICES)[number];

/** Whether `service` is one of OpsCrew's Aurora Serverless v2 database services. */
export function isAwsAuroraDatabaseService(service: string): service is AwsAuroraDatabaseService {
  return (AWS_AURORA_SERVERLESS_DB_SERVICES as readonly string[]).includes(service);
}

/** Wave 4 MongoDB Atlas on AWS service identifier (Feature 114, D4). */
export const AWS_MONGODB_ATLAS_SERVICE = "mongodb-atlas-aws" as const;
export type AwsMongoDbAtlasService = typeof AWS_MONGODB_ATLAS_SERVICE;

/** Whether `service` is OpsCrew's managed MongoDB Atlas on AWS service. */
export function isAwsMongoDbAtlasService(service: string): service is AwsMongoDbAtlasService {
  return service === AWS_MONGODB_ATLAS_SERVICE;
}

/** Valid MongoDB Atlas dedicated cluster tiers supported by OpsCrew (`M10+`, private VPC Peering / PrivateLink + Cloud Backup + PITR). */
export const AWS_ATLAS_DEDICATED_TIERS = [
  "M10",
  "M20",
  "M30",
  "M40",
  "M50",
  "M60",
  "M80",
  "M140",
  "M200",
  "M300",
] as const;
export type AwsAtlasDedicatedTier = (typeof AWS_ATLAS_DEDICATED_TIERS)[number];

/** Whether `tier` is an allowed MongoDB Atlas dedicated cluster tier (`M10+`). */
export function isAwsAtlasDedicatedTier(tier: string): tier is AwsAtlasDedicatedTier {
  return (AWS_ATLAS_DEDICATED_TIERS as readonly string[]).includes(tier);
}

/** Default Atlas private network container CIDR block (non-overlapping with OpsCrew's 10.0.0.0/16 VPC). */
export const AWS_ATLAS_DEFAULT_CIDR = "192.168.248.0/21" as const;

const AWS_ATLAS_PUBLIC_TIERS = new Set(["M0", "M2", "M5", "FLEX", "TENANT"]);
const AWS_ATLAS_SUPPORTED_MONGO_MAJORS = new Set(["7.0", "8.0"]);
const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const AWS_ATLAS_PRIVATE_CIDR = new RegExp(
  `^(?:10\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}|172\\.(?:1[6-9]|2\\d|3[01])\\.${IPV4_OCTET}\\.${IPV4_OCTET}|192\\.168\\.${IPV4_OCTET}\\.${IPV4_OCTET})/2[1-4]$`,
);

/** Valid storage modes for Aurora Serverless v2 (`standard` vs I/O-Optimized `aurora-iopt1`). */
export const AwsAuroraStorageTypeSchema = z.enum(["standard", "aurora-iopt1"]);
export type AwsAuroraStorageType = z.infer<typeof AwsAuroraStorageTypeSchema>;

/**
 * Checks whether `engineVersion` meets AWS's minimum Aurora Serverless v2 engine version required
 * for `0 ACU` auto-pause (research R2.1, verified 2026-12-27):
 * - Aurora PostgreSQL: `16.3+`, `15.7+`, `14.12+`, `13.15+`, or `17.x+`
 * - Aurora MySQL: `3.08.0+` (either `3.08.0` or `8.0.mysql_aurora.3.08.0`)
 */
export function isAuroraZeroAcuVersionSupported(
  service: AwsAuroraDatabaseService,
  engineVersion: string,
): boolean {
  const trimmed = engineVersion.trim();
  if (service === "aurora-postgres-serverless-v2") {
    const match = /^(\d+)(?:\.(\d+))?(?:\.\d+)?$/.exec(trimmed);
    if (match === null) return false;
    const major = Number(match[1]);
    const minor = match[2] === undefined ? undefined : Number(match[2]);
    if (major >= 17) return true;
    if (minor === undefined) return false;
    if (major === 16) return minor >= 3;
    if (major === 15) return minor >= 7;
    if (major === 14) return minor >= 12;
    if (major === 13) return minor >= 15;
    return false;
  }
  const mysqlMatch = /^(?:\d+\.\d+\.mysql_aurora\.)?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (mysqlMatch === null) return false;
  const major = Number(mysqlMatch[1]);
  const minor = Number(mysqlMatch[2]);
  // Bare MySQL compatibility major `8.0` without `mysql_aurora.3.xx` cannot confirm 3.08.0+.
  if (!trimmed.includes("mysql_aurora.") && major >= 8) return false;
  if (major > 3) return true;
  if (major === 3) return minor >= 8;
  return false;
}

const AWS_SES_SUBDOMAIN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const AWS_SES_BEHAVIOR_ON_MX_FAILURE = new Set(["USE_DEFAULT_VALUE", "REJECT_MESSAGE"]);
const AWS_SES_DMARC_POLICIES = new Set(["none", "quarantine", "reject", "off"]);
const AWS_SES_PRICING_PLANS = new Set(["essentials", "a-la-carte"]);

const AWS_EC2_INSTANCE_TYPE = /^[a-z][a-z0-9-]*\.[a-z0-9]+$/;

/** Valid CloudWatch Logs retention values in days (explicit retention required — never Never Expire). */
export const AWS_LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288,
  3653,
] as const;

/** A rejected alternative recorded alongside a chosen AWS component. */
export const AwsComponentAlternativeSchema = z.strictObject({
  service: z.string().min(1),
  monthlyCostUsd: z.number().nonnegative(),
  whyNot: z.string().min(1),
});
export type AwsComponentAlternative = z.infer<typeof AwsComponentAlternativeSchema>;

/** One managed-service decision in `target.components`. */
export const AwsComponentDecisionSchema = z.strictObject({
  /** Concrete AWS service (e.g., `ecs-fargate`, `rds-postgres`, `elasticache-valkey`, `s3-cloudfront`). */
  service: z.string().min(1),
  /** Plain-English explanation of why OpsCrew selected this service for the app. */
  why: z.string().min(1),
  /** Alternatives considered and why they were not chosen. */
  alternatives: z.array(AwsComponentAlternativeSchema).default(() => []),
  /** Estimated monthly cost in USD (us-east-1 baseline adjusted for region). */
  monthlyCostUsd: z.number().nonnegative(),
  /** Component-specific typed overrides (e.g., instanceClass, multiAz, minAcu, natGateway). */
  config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default(() => ({})),
});
export type AwsComponentDecision = z.infer<typeof AwsComponentDecisionSchema>;

/** User pins that constrain AWS architecture and pricing decisions. */
export const AwsPinsSchema = z.strictObject({
  region: z
    .string()
    .regex(/^[a-z]{2}-[a-z-]+-\d$/, {
      message: "must be an AWS region code such as us-east-1 or eu-central-1",
    })
    .optional(),
  budgetCapUsd: z.number().positive().optional(),
  noNat: z.boolean().optional(),
  existingVpcId: z
    .string()
    .regex(/^vpc-[0-9a-f]{8,17}$/, { message: "must be a VPC id such as vpc-0123456789abcdef0" })
    .optional(),
  existingDb: z.string().min(1).optional(),
  keepCloudflareDns: z.boolean().optional(),
  /**
   * Amazon CloudFront in front of the whole app (`components.edge.service: "cloudfront-acm"`):
   * only on `ecs-*` with its load balancer, which then turns internal and is reached only through
   * CloudFront's VPC origin.
   */
  cloudFront: z.boolean().optional(),
});
export type AwsPins = z.infer<typeof AwsPinsSchema>;

/** Guardrails enabled by default on every AWS deployment (ADR 0040 D6). */
export const AwsGuardrailNameSchema = z.enum([
  "privateDatabase",
  "encryptionAtRest",
  "automatedBackups",
  "s3BlockPublicAccess",
  "leastPrivilegeIam",
  "logRetention",
  "noPrivateCa",
]);
export type AwsGuardrailName = z.infer<typeof AwsGuardrailNameSchema>;

export const AwsGuardrailsSchema = z.strictObject({
  privateDatabase: z.boolean().default(true),
  encryptionAtRest: z.boolean().default(true),
  automatedBackups: z.boolean().default(true),
  s3BlockPublicAccess: z.boolean().default(true),
  leastPrivilegeIam: z.boolean().default(true),
  logRetention: z.boolean().default(true),
  noPrivateCa: z.boolean().default(true),
});
export type AwsGuardrails = z.infer<typeof AwsGuardrailsSchema>;

/** Explicit recorded exception whenever a default AWS guardrail is relaxed. */
export const AwsGuardrailExceptionSchema = z.strictObject({
  guardrail: AwsGuardrailNameSchema,
  reason: z.string().min(8, {
    message: "must explain in plain English why this guardrail is relaxed",
  }),
});
export type AwsGuardrailException = z.infer<typeof AwsGuardrailExceptionSchema>;

/** AWS observability layers (roadmap 034: CloudWatch default, Managed Grafana / OpenSearch / X-Ray opt-in). */
export const AwsObservabilitySchema = z.strictObject({
  logsRetentionDays: z
    .number()
    .int()
    .refine((d) => (AWS_LOG_RETENTION_DAYS as readonly number[]).includes(d), {
      message: "must be a valid CloudWatch Logs retention period in days (e.g., 14, 30, 90)",
    })
    .default(30),
  containerInsights: z.boolean().default(false),
  alarms: z.boolean().default(true),
  managedGrafana: z.boolean().default(false),
  openSearch: z.boolean().default(false),
  tracing: z.enum(["none", "xray", "application-signals"]).default("none"),
  otelCollector: z.boolean().default(false),
});
export type AwsObservability = z.infer<typeof AwsObservabilitySchema>;

/** The `components.edge` service that puts Amazon CloudFront in front of the whole app. */
export const AWS_CLOUDFRONT_EDGE_SERVICE = "cloudfront-acm";

/**
 * What CloudFront would reach on `target`: its load balancer (`ecs-*` serving the web), its EC2
 * host (`ec2-compose`), or nothing on any other compute or on an ECS worker app (no web port).
 */
export function awsCloudFrontOrigin(target: {
  readonly compute: AwsComputeKind;
  readonly components: Readonly<Record<string, Pick<AwsComponentDecision, "config">>>;
}): "load balancer" | "EC2 host" | undefined {
  if (target.compute === "ecs-fargate" || target.compute === "ecs-ec2") {
    return target.components.compute?.config.alb === false ? undefined : "load balancer";
  }
  if (target.compute === "ec2-compose") {
    return "EC2 host";
  }
  return undefined;
}

/**
 * The `components.edge` config key where provision records, space-separated, the names CloudFront
 * serves: the last apply created their certificate, and their validation records resolve in public
 * DNS. Only then may an apply wait on that certificate and move the distribution to it.
 */
export const AWS_CLOUDFRONT_VALIDATED_NAMES = "validatedNames";

/** The names CloudFront serves for `domain`: the domain, and `www.<domain>` with `www`. */
export function awsCloudFrontNames(domain: string, www: boolean): string[] {
  return www ? [domain, `www.${domain}`] : [domain];
}

/**
 * The names CloudFront's distribution serves on `target`: the recorded validated names once the
 * load balancer serves HTTPS (`edge.httpsListener`) — or directly on `ec2-compose`, where Caddy
 * serves HTTPS on the host — or `undefined` while there is no distribution.
 */
export function awsCloudFrontLiveNames(target: {
  readonly compute?: AwsComputeKind;
  readonly components: Readonly<Record<string, Pick<AwsComponentDecision, "config">>>;
}): string[] | undefined {
  const config = target.components.edge?.config;
  const names = config?.[AWS_CLOUDFRONT_VALIDATED_NAMES];
  const originReady = target.compute === "ec2-compose" || config?.httpsListener === true;
  if (!originReady || typeof names !== "string" || names.trim() === "") {
    return undefined;
  }
  return names.trim().split(/\s+/);
}

/** AWS managed-services target (`plan.target` when `provider: "aws"`). */
export const AwsTargetSchema = z
  .strictObject({
    provider: z.literal("aws"),
    mode: z.literal("aws-managed"),
    /** AWS region code, e.g. `us-east-1`, `eu-central-1`. */
    region: z.string().regex(/^[a-z]{2}-[a-z-]+-\d$/, {
      message: "must be an AWS region code such as us-east-1 or eu-central-1",
    }),
    /** Architecture preset (`lean`, `balanced`, `production-ha`). */
    preset: AwsPresetSchema,
    /** Primary compute choice selected for the app's workload. */
    compute: AwsComputeKindSchema,
    /**
     * Per-component managed-service decisions (`compute`, `database`, `cache`, `storage`, `edge`,
     * `secrets`, `email`, `queues`, `cron`, `network`, `observability`).
     */
    components: z.record(z.string().min(1), AwsComponentDecisionSchema),
    /** User constraints pinned across design reruns. */
    pins: AwsPinsSchema.default(() => ({})),
    /** Security and cost guardrails, all on by default. */
    guardrails: AwsGuardrailsSchema.default(() => ({
      privateDatabase: true,
      encryptionAtRest: true,
      automatedBackups: true,
      s3BlockPublicAccess: true,
      leastPrivilegeIam: true,
      logRetention: true,
      noPrivateCa: true,
    })),
    /** Explicit exceptions required whenever any guardrail in `guardrails` is set to `false`. */
    exceptions: z.array(AwsGuardrailExceptionSchema).default(() => []),
    /**
     * What `opscrew design --set` chose beside `pins`, as `<path>=<value>`; each later design gives
     * it again. Absent: nothing.
     */
    choices: z.array(z.string().regex(/^[^=\s]+=.+$/)).optional(),
    /**
     * OpsCrew created the account's GitHub Actions OIDC identity provider with this app (the
     * account had none), recorded once that apply succeeded. Absent: the deploy role uses the
     * account's existing provider. `opscrew destroy` keeps the provider in the account.
     */
    createOidcProvider: z.boolean().optional(),
    /** Observability layers and retention settings. */
    observability: AwsObservabilitySchema.default(() => ({
      logsRetentionDays: 30,
      containerInsights: false,
      alarms: true,
      managedGrafana: false,
      openSearch: false,
      tracing: "none" as const,
      otelCollector: false,
    })),
  })
  .superRefine((target, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });

    // Every relaxed guardrail must have an explicit recorded exception with a reason.
    const exceptionSet = new Set(target.exceptions.map((e) => e.guardrail));
    for (const name of AwsGuardrailNameSchema.options) {
      if (target.guardrails[name] === false && !exceptionSet.has(name)) {
        issue(
          ["guardrails", name],
          `cannot be disabled silently: add an entry for "${name}" with a reason under target.exceptions`,
        );
      }
    }

    // Fargate is never used for databases (roadmap 034 / ADR 0040 D8).
    const dbComponent = target.components.database;
    if (dbComponent !== undefined && /fargate/i.test(dbComponent.service)) {
      issue(
        ["components", "database", "service"],
        "refuses Fargate for databases: use RDS, Aurora Serverless v2, a compatible managed database, or EC2 + EBS instead",
      );
    }

    // Wave 1 EC2 + EBS container database validation (Feature 114, D1).
    if (dbComponent !== undefined && isAwsEc2EbsDatabaseService(dbComponent.service)) {
      const cfg = dbComponent.config;
      if (target.compute === "lightsail-containers" || target.compute === "lambda-web") {
        issue(
          ["components", "database", "service"],
          `refuses ${dbComponent.service} on ${target.compute}: an EC2 + EBS database is private in the app's VPC and reachable only from ecs-fargate or ecs-ec2 behind a NAT Gateway`,
        );
      } else if (target.compute === "ec2-compose") {
        issue(
          ["components", "database", "service"],
          `refuses ${dbComponent.service} on ec2-compose: co-located EC2 + EBS container databases on ec2-compose are not supported yet; use RDS (rds-postgres / rds-mysql) on ec2-compose, or a dedicated EC2 + EBS database on ecs-fargate / ecs-ec2 behind a NAT Gateway`,
        );
      }
      if (cfg.placement !== undefined) {
        const placement = AwsEc2EbsDatabasePlacementSchema.safeParse(cfg.placement);
        if (!placement.success) {
          issue(
            ["components", "database", "config", "placement"],
            `must be "dedicated" (got ${JSON.stringify(cfg.placement)})`,
          );
        } else if (placement.data === "colocated") {
          issue(
            ["components", "database", "config", "placement"],
            'placement "colocated" is not supported yet; use RDS on ec2-compose or placement "dedicated" on ecs-fargate / ecs-ec2 behind a NAT Gateway',
          );
        } else if (placement.data === "dedicated") {
          if (target.compute !== "ecs-fargate" && target.compute !== "ecs-ec2") {
            issue(
              ["components", "database", "config", "placement"],
              `placement "dedicated" requires compute "ecs-fargate" or "ecs-ec2" behind a NAT Gateway (got "${target.compute}")`,
            );
          } else if (
            target.pins.noNat === true ||
            target.components.network?.config.natGateway !== true
          ) {
            issue(
              ["components", "database", "config", "placement"],
              'placement "dedicated" requires an existing NAT Gateway (network.natGateway: true and pins.noNat not true): OpsCrew never gives a database machine a public address or adds SSM Interface Endpoints',
            );
          }
        }
      }
      if (cfg.instanceType !== undefined) {
        if (typeof cfg.instanceType !== "string" || !AWS_EC2_INSTANCE_TYPE.test(cfg.instanceType)) {
          issue(
            ["components", "database", "config", "instanceType"],
            `must be a valid EC2 instance type such as t4g.micro or t4g.small (got ${JSON.stringify(cfg.instanceType)})`,
          );
        }
      }
      if (cfg.storageGb !== undefined) {
        if (
          typeof cfg.storageGb !== "number" ||
          !Number.isInteger(cfg.storageGb) ||
          cfg.storageGb < 20 ||
          cfg.storageGb > 16_384
        ) {
          issue(
            ["components", "database", "config", "storageGb"],
            `must be a whole number from 20 to 16384 GB (got ${JSON.stringify(cfg.storageGb)})`,
          );
        }
      }
      if (cfg.backupRetentionDays !== undefined) {
        if (
          typeof cfg.backupRetentionDays !== "number" ||
          !Number.isInteger(cfg.backupRetentionDays) ||
          cfg.backupRetentionDays < 1 ||
          cfg.backupRetentionDays > 1000
        ) {
          issue(
            ["components", "database", "config", "backupRetentionDays"],
            `must be a whole number from 1 to 1000 days (got ${JSON.stringify(cfg.backupRetentionDays)})`,
          );
        }
      }
      if (
        cfg.publicIp === true ||
        cfg.associatePublicIpAddress === true ||
        cfg.publicSubnet === true
      ) {
        issue(
          ["components", "database", "config"],
          "a database machine must never have a public address or stand in a public subnet",
        );
      }
      if (cfg.ssmInterfaceEndpoints === true) {
        issue(
          ["components", "database", "config", "ssmInterfaceEndpoints"],
          "SSM Interface Endpoints ($14.60-$21.90/mo) are never enabled for EC2 + EBS databases: use a co-located disk on ec2-compose, a dedicated host behind an existing NAT Gateway, or RDS ($14.00/mo)",
        );
      }
    }

    // Wave 3 Aurora Serverless v2 validation (Feature 114, D3, FR-11415–FR-11417).
    if (dbComponent !== undefined && isAwsAuroraDatabaseService(dbComponent.service)) {
      const cfg = dbComponent.config;
      if (target.compute === "lightsail-containers" || target.compute === "lambda-web") {
        issue(
          ["components", "database", "service"],
          `refuses ${dbComponent.service} on ${target.compute}: Aurora Serverless v2 runs privately in the app's VPC and is reachable only from ec2-compose, ecs-fargate, or ecs-ec2`,
        );
      }
      const isHalfStep = (n: number) => Number.isFinite(n) && Math.round(n * 2) === n * 2;
      if (cfg.minAcu !== undefined) {
        if (
          typeof cfg.minAcu !== "number" ||
          !isHalfStep(cfg.minAcu) ||
          (cfg.minAcu !== 0 && cfg.minAcu < 0.5) ||
          cfg.minAcu > 256
        ) {
          issue(
            ["components", "database", "config", "minAcu"],
            `must be 0 (auto-pause) or a 0.5-ACU step from 0.5 to 256 (got ${JSON.stringify(cfg.minAcu)})`,
          );
        }
      }
      if (cfg.maxAcu !== undefined) {
        if (
          typeof cfg.maxAcu !== "number" ||
          !isHalfStep(cfg.maxAcu) ||
          cfg.maxAcu < 0.5 ||
          cfg.maxAcu > 256
        ) {
          issue(
            ["components", "database", "config", "maxAcu"],
            `must be a 0.5-ACU step from 0.5 to 256 (got ${JSON.stringify(cfg.maxAcu)})`,
          );
        }
      }
      if (
        typeof cfg.minAcu === "number" &&
        typeof cfg.maxAcu === "number" &&
        cfg.minAcu > cfg.maxAcu
      ) {
        issue(
          ["components", "database", "config", "minAcu"],
          `minAcu (${cfg.minAcu}) must be less than or equal to maxAcu (${cfg.maxAcu})`,
        );
      }
      if (cfg.secondsUntilAutoPause !== undefined) {
        if (
          typeof cfg.secondsUntilAutoPause !== "number" ||
          !Number.isInteger(cfg.secondsUntilAutoPause) ||
          cfg.secondsUntilAutoPause < 300 ||
          cfg.secondsUntilAutoPause > 86_400
        ) {
          issue(
            ["components", "database", "config", "secondsUntilAutoPause"],
            `must be a whole number of seconds from 300 (5 min) to 86400 (24 h) (got ${JSON.stringify(cfg.secondsUntilAutoPause)})`,
          );
        }
      }
      if (cfg.backupRetentionDays !== undefined) {
        if (
          typeof cfg.backupRetentionDays !== "number" ||
          !Number.isInteger(cfg.backupRetentionDays) ||
          cfg.backupRetentionDays < 1 ||
          cfg.backupRetentionDays > 35
        ) {
          issue(
            ["components", "database", "config", "backupRetentionDays"],
            `Aurora requires backupRetentionDays to be a whole number from 1 to 35 days and forbids 0 (got ${JSON.stringify(cfg.backupRetentionDays)})`,
          );
        }
      }
      if (cfg.storageType !== undefined) {
        const storage = AwsAuroraStorageTypeSchema.safeParse(cfg.storageType);
        if (!storage.success) {
          issue(
            ["components", "database", "config", "storageType"],
            `must be "standard" or "aurora-iopt1" (got ${JSON.stringify(cfg.storageType)})`,
          );
        }
      }
      if (cfg.engineVersion !== undefined) {
        // L1: validate 0 ACU engine floors both when minAcu === 0 is explicit AND when minAcu is
        // omitted on non-production-ha presets (where Aurora defaults to minAcu = 0).
        const effectiveMinAcu =
          typeof cfg.minAcu === "number" ? cfg.minAcu : target.preset === "production-ha" ? 0.5 : 0;
        if (typeof cfg.engineVersion !== "string" || cfg.engineVersion.trim() === "") {
          issue(
            ["components", "database", "config", "engineVersion"],
            `must be a non-empty Aurora engine version string (got ${JSON.stringify(cfg.engineVersion)})`,
          );
        } else if (
          effectiveMinAcu === 0 &&
          !isAuroraZeroAcuVersionSupported(dbComponent.service, cfg.engineVersion)
        ) {
          const floor =
            dbComponent.service === "aurora-postgres-serverless-v2"
              ? "16.3+, 15.7+, 14.12+, 13.15+, or 17.x"
              : "3.08.0+ (e.g. 8.0.mysql_aurora.3.08.1)";
          issue(
            ["components", "database", "config", "engineVersion"],
            `engineVersion "${cfg.engineVersion}" does not support 0 ACU auto-pause on ${dbComponent.service} (requires ${floor}); use a supported engine version or set minAcu >= 0.5`,
          );
        }
      }
    }

    // Wave 4 MongoDB Atlas on AWS validation (Feature 114, D4, FR-11419–FR-11422).
    if (dbComponent !== undefined && isAwsMongoDbAtlasService(dbComponent.service)) {
      const cfg = dbComponent.config;
      if (target.compute === "lightsail-containers" || target.compute === "lambda-web") {
        issue(
          ["components", "database", "service"],
          `refuses ${dbComponent.service} on ${target.compute}: MongoDB Atlas on AWS connects over private AWS VPC Peering or AWS PrivateLink and requires a VPC-attached compute (ec2-compose, ecs-fargate, or ecs-ec2)`,
        );
      }
      if (cfg.tier !== undefined) {
        if (typeof cfg.tier !== "string" || cfg.tier.trim() === "") {
          issue(
            ["components", "database", "config", "tier"],
            `must be a dedicated MongoDB Atlas tier (${AWS_ATLAS_DEDICATED_TIERS.join(", ")}; got ${JSON.stringify(cfg.tier)})`,
          );
        } else {
          const normalized = cfg.tier.trim().toUpperCase();
          if (AWS_ATLAS_PUBLIC_TIERS.has(normalized)) {
            issue(
              ["components", "database", "config", "tier"],
              target.guardrails.privateDatabase
                ? `refuses MongoDB Atlas tier "${cfg.tier}" when guardrails.privateDatabase is true: M0 and Flex are public-internet-only and lack private VPC Peering/PrivateLink, Continuous Cloud Backup, and PITR; use M10 or larger (from $56.94/mo) or ec2-ebs-mongodb`
                : `refuses MongoDB Atlas tier "${cfg.tier}": OpsCrew only provisions dedicated M10+ clusters with private networking and automated Cloud Backup + PITR; use M10 or larger or ec2-ebs-mongodb`,
            );
          } else if (!isAwsAtlasDedicatedTier(normalized)) {
            issue(
              ["components", "database", "config", "tier"],
              `unsupported MongoDB Atlas tier "${cfg.tier}": use a dedicated tier (${AWS_ATLAS_DEDICATED_TIERS.join(", ")})`,
            );
          }
        }
      }
      if (cfg.privateLink !== undefined && typeof cfg.privateLink !== "boolean") {
        issue(
          ["components", "database", "config", "privateLink"],
          `must be a boolean (true for AWS PrivateLink +$14.60/mo, false for AWS VPC Peering $0 Atlas fee; got ${JSON.stringify(cfg.privateLink)})`,
        );
      }
      if (cfg.iamAuth !== undefined && typeof cfg.iamAuth !== "boolean") {
        issue(
          ["components", "database", "config", "iamAuth"],
          `must be a boolean (true for MONGODB-AWS IAM role auth, false for SCRAM-SHA-256; got ${JSON.stringify(cfg.iamAuth)})`,
        );
      }
      if (cfg.storageGb !== undefined) {
        if (
          typeof cfg.storageGb !== "number" ||
          !Number.isInteger(cfg.storageGb) ||
          cfg.storageGb < 10 ||
          cfg.storageGb > 4096
        ) {
          issue(
            ["components", "database", "config", "storageGb"],
            `must be a whole number from 10 to 4096 GB (got ${JSON.stringify(cfg.storageGb)})`,
          );
        }
      }
      if (cfg.backupRetentionDays !== undefined) {
        if (
          typeof cfg.backupRetentionDays !== "number" ||
          !Number.isInteger(cfg.backupRetentionDays) ||
          cfg.backupRetentionDays < 1 ||
          cfg.backupRetentionDays > 365
        ) {
          issue(
            ["components", "database", "config", "backupRetentionDays"],
            `must be a whole number from 1 to 365 days (got ${JSON.stringify(cfg.backupRetentionDays)})`,
          );
        }
      }
      if (cfg.atlasCidrBlock !== undefined) {
        if (
          typeof cfg.atlasCidrBlock !== "string" ||
          !AWS_ATLAS_PRIVATE_CIDR.test(cfg.atlasCidrBlock)
        ) {
          issue(
            ["components", "database", "config", "atlasCidrBlock"],
            `must be a private RFC 1918 CIDR block with prefix /21 to /24 (MongoDB Atlas network container requirement; e.g. "${AWS_ATLAS_DEFAULT_CIDR}"; got ${JSON.stringify(cfg.atlasCidrBlock)})`,
          );
        }
      }
      if (cfg.mongoDbMajorVersion !== undefined) {
        if (
          typeof cfg.mongoDbMajorVersion !== "string" ||
          !AWS_ATLAS_SUPPORTED_MONGO_MAJORS.has(cfg.mongoDbMajorVersion.trim())
        ) {
          issue(
            ["components", "database", "config", "mongoDbMajorVersion"],
            `unsupported MongoDB major version ${JSON.stringify(cfg.mongoDbMajorVersion)}: use "8.0" (default) or "7.0"`,
          );
        }
      }
      if (
        target.guardrails.privateDatabase &&
        (cfg.publicAccess === true ||
          cfg.ipAccessList === "0.0.0.0/0" ||
          cfg.ipAccessList === "::/0")
      ) {
        issue(
          ["components", "database", "config"],
          "refuses public IP access (0.0.0.0/0 or ::/0) on MongoDB Atlas when guardrails.privateDatabase is true: use private AWS VPC Peering or AWS PrivateLink",
        );
      }
    }

    // Wave 2 Amazon SES transactional email validation (Feature 114, D2).
    const emailComponent = target.components.email;
    if (emailComponent !== undefined) {
      if (!isAwsSesEmailService(emailComponent.service)) {
        issue(
          ["components", "email", "service"],
          `unsupported AWS email service "${emailComponent.service}": use "ses-smtp" (default, works on all AWS computes) or "ses-api" (IAM role, zero static keys)`,
        );
      } else {
        const cfg = emailComponent.config;
        if (emailComponent.service === "ses-api" && target.compute === "lightsail-containers") {
          issue(
            ["components", "email", "service"],
            'refuses "ses-api" on lightsail-containers: Lightsail container services have no app IAM role. Use "ses-smtp" (--set email.service=ses-smtp) or switch compute to ec2-compose, ecs-fargate, ecs-ec2, or lambda-web',
          );
        }
        if (cfg.mailFromSubdomain !== undefined) {
          if (
            typeof cfg.mailFromSubdomain !== "string" ||
            cfg.mailFromSubdomain.length === 0 ||
            cfg.mailFromSubdomain.length > 63 ||
            !AWS_SES_SUBDOMAIN.test(cfg.mailFromSubdomain)
          ) {
            issue(
              ["components", "email", "config", "mailFromSubdomain"],
              `must be a valid lowercase DNS subdomain label such as "${AWS_SES_DEFAULT_MAIL_FROM_SUBDOMAIN}" (got ${JSON.stringify(cfg.mailFromSubdomain)})`,
            );
          }
        }
        if (
          cfg.behaviorOnMxFailure !== undefined &&
          (typeof cfg.behaviorOnMxFailure !== "string" ||
            !AWS_SES_BEHAVIOR_ON_MX_FAILURE.has(cfg.behaviorOnMxFailure))
        ) {
          issue(
            ["components", "email", "config", "behaviorOnMxFailure"],
            `must be "USE_DEFAULT_VALUE" or "REJECT_MESSAGE" (got ${JSON.stringify(cfg.behaviorOnMxFailure)})`,
          );
        }
        if (
          cfg.dmarcPolicy !== undefined &&
          (typeof cfg.dmarcPolicy !== "string" || !AWS_SES_DMARC_POLICIES.has(cfg.dmarcPolicy))
        ) {
          issue(
            ["components", "email", "config", "dmarcPolicy"],
            `must be "none", "quarantine", "reject", or "off" (got ${JSON.stringify(cfg.dmarcPolicy)})`,
          );
        }
        if (
          cfg.pricingPlan !== undefined &&
          (typeof cfg.pricingPlan !== "string" || !AWS_SES_PRICING_PLANS.has(cfg.pricingPlan))
        ) {
          issue(
            ["components", "email", "config", "pricingPlan"],
            `must be "essentials" or "a-la-carte" (got ${JSON.stringify(cfg.pricingPlan)})`,
          );
        }
        if (cfg.monthlyEmails !== undefined) {
          if (
            typeof cfg.monthlyEmails !== "number" ||
            !Number.isInteger(cfg.monthlyEmails) ||
            cfg.monthlyEmails < 0
          ) {
            issue(
              ["components", "email", "config", "monthlyEmails"],
              `must be a non-negative whole number (got ${JSON.stringify(cfg.monthlyEmails)})`,
            );
          }
        }
        if (cfg.dedicatedIp === true) {
          issue(
            ["components", "email", "config", "dedicatedIp"],
            "SES dedicated IPs ($24.95/IP/mo) are not provisioned by OpsCrew: the free shared IP pool is used for transactional email",
          );
        }
      }
    }

    // Pin consistency: if pins.region is set, target.region must match it.
    if (target.pins.region !== undefined && target.pins.region !== target.region) {
      issue(
        ["region"],
        `must match pins.region ("${target.pins.region}"): update pins.region or target.region`,
      );
    }

    // Pin consistency: if pins.noNat is true, network component must not enable natGateway.
    if (target.pins.noNat === true && target.components.network?.config.natGateway === true) {
      issue(
        ["components", "network", "config", "natGateway"],
        "conflicts with pins.noNat: remove pins.noNat or disable natGateway to avoid NAT Gateway charges",
      );
    }

    // CloudFront in front of the app on ECS behind its load balancer or on ec2-compose (R8, T3415).
    const cloudFrontEdge = target.components.edge?.service === AWS_CLOUDFRONT_EDGE_SERVICE;
    if (target.pins.cloudFront === true && awsCloudFrontOrigin(target) === undefined) {
      issue(
        ["pins", "cloudFront"],
        `refuses CloudFront on ${target.compute}${target.compute.startsWith("ecs-") ? " without a load balancer (a worker app has no web port)" : ": it has no security group to hold CloudFront's prefix list, so the app could still be reached without CloudFront"}. Use ecs-fargate, ecs-ec2, or ec2-compose for a web app, or remove pins.cloudFront`,
      );
    } else if (target.pins.cloudFront === true && !cloudFrontEdge) {
      issue(
        ["components", "edge", "service"],
        `must be "${AWS_CLOUDFRONT_EDGE_SERVICE}" with pins.cloudFront: run opscrew design again, or remove pins.cloudFront`,
      );
    } else if (target.pins.cloudFront !== true && cloudFrontEdge) {
      issue(
        ["components", "edge", "service"],
        `"${AWS_CLOUDFRONT_EDGE_SERVICE}" needs pins.cloudFront: true (opscrew design --set pins.cloudFront=true)`,
      );
    }
  });

export type AwsTarget = z.output<typeof AwsTargetSchema>;
