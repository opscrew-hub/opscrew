/**
 * Wave 4 MongoDB Atlas on AWS pricing, configuration, and typed OAuth 2.0 Service Account
 * Admin API v2 client (Feature 114, D4, FR-11419–FR-11422).
 *
 * Non-negotiable invariants (Constitution I & IV):
 * - Dedicated M10+ clusters only (`M0`, `M2`, `M5`, `Flex` are public-only and refused).
 * - Private networking only (AWS VPC Peering `$0` Atlas fee by default, or AWS PrivateLink
 *   `+$14.60/mo` 2-AZ AWS Interface Endpoints); `0.0.0.0/0` IP access list is never opened.
 * - Zero database passwords in Terraform HCL or `.tfstate` (`mongodbatlas_database_user` is never
 *   rendered in HCL); SCRAM-SHA-256 users (`opscrew_a` / `opscrew_b`) and `MONGODB-AWS` IAM role
 *   users are managed strictly out-of-band via Atlas Admin API v2 using OAuth 2.0 Service Accounts.
 * - All OAuth client secrets, bearer tokens, and DB passwords are registered with `deps.redactor`
 *   before any network call or error handling.
 */
import { createHash } from "node:crypto";
import type { ManagedCloudConnectorDeps, ManagedCloudMarks } from "@opscrew/contracts";
import {
  AWS_ATLAS_DEDICATED_TIERS,
  AWS_ATLAS_DEFAULT_CIDR,
  type AwsAtlasDedicatedTier,
  type AwsComponentAlternative,
  type AwsComponentDecision,
  type AwsComputeKind,
  type AwsPreset,
  type AwsTarget,
  isAwsAtlasDedicatedTier,
  isAwsMongoDbAtlasService,
} from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";
import {
  AWS_INTERFACE_ENDPOINT_MONTHLY_USD,
  EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_MONGODB_DEFAULT_STORAGE_GB,
  ec2DbMonthlyUsd,
} from "./ec2-db";
import { regionalUsd, roundUsd } from "./pricing";

/** Date the Wave 4 MongoDB Atlas on AWS baseline prices were verified (`research.md` R4.1). */
export const ATLAS_PRICES_AS_OF = "2026-12-27" as const;

/** Pinned official MongoDB Atlas Terraform/OpenTofu provider version constraint (`research.md` R4.5). */
export const ATLAS_PROVIDER_VERSION = "~> 2.0" as const;

/** Default MongoDB Atlas dedicated tier (`M10`, 3-node Multi-AZ replica set, 2 GB RAM, 10 GB disk). */
export const ATLAS_DEFAULT_TIER: AwsAtlasDedicatedTier = "M10";

/** Default MongoDB Atlas cluster storage size (GiB) for `M10`. */
export const ATLAS_DEFAULT_STORAGE_GB = 10 as const;

/** Default MongoDB Atlas Cloud Backup snapshot retention (days). */
export const ATLAS_DEFAULT_RETENTION_DAYS = 7 as const;

/**
 * How long Atlas keeps a snapshot taken by hand (days), which it deletes by itself then. Atlas asks
 * for a number from 1 on and documents no largest one, so this is a year, as long as its own default
 * policy keeps the monthly ones (https://www.mongodb.com/docs/atlas/backup/cloud-backup/scheduling/
 * and the Admin API's `takeSnapshots`, read 2026-12-30).
 */
export const ATLAS_SNAPSHOT_KEEPS_DAYS = 365 as const;

/** The most days back that Atlas can restore to any time here: how long it keeps its hourly ones. */
export const ATLAS_RESTORE_WINDOW_DAYS = 7 as const;

/** After how many hours Atlas deletes the login of a restore or a drill by itself: a week at most. */
export const ATLAS_COPY_LOGIN_HOURS = 24 as const;

/** Default MongoDB major version for new Atlas clusters. */
export const ATLAS_DEFAULT_MONGO_MAJOR_VERSION = "8.0" as const;

/** Instance identifier prefix for MongoDB Atlas clusters in `database_instance` output. */
export const ATLAS_INSTANCE_PREFIX = "atlas:" as const;

/** Instance identifier prefix for an isolated throwaway Atlas `M10` restore/drill copy cluster. */
export const ATLAS_COPY_INSTANCE_PREFIX = "atlas-copy:" as const;

/** Dual-user rotation slots for zero-downtime SCRAM-SHA-256 rotation on Atlas (T11415). */
export const ATLAS_DUAL_USER_A = "opscrew_a" as const;
export const ATLAS_DUAL_USER_B = "opscrew_b" as const;

/** MongoDB Atlas OAuth 2.0 Service Account environment variable names (names only — never values). */
export const ATLAS_ENV_VARS = {
  clientId: "MONGODB_ATLAS_CLIENT_ID",
  clientSecret: "MONGODB_ATLAS_CLIENT_SECRET",
  orgId: "MONGODB_ATLAS_ORG_ID",
} as const;

/** Atlas Admin API v2 OAuth token endpoint and base URL. */
export const ATLAS_OAUTH_TOKEN_URL = "https://cloud.mongodb.com/api/oauth/token" as const;
export const ATLAS_API_BASE_URL = "https://cloud.mongodb.com/api/atlas/v2" as const;
export const ATLAS_API_ACCEPT_HEADER = "application/vnd.atlas.2025-03-12+json" as const;

/** Atlas S3 backup export rate (`$0.125/GB`, verified `2026-12-27`, `research.md` R4.1). */
export const ATLAS_S3_EXPORT_GB_USD = 0.125 as const;

/** What a dedicated tier of MongoDB Atlas on AWS costs and holds. */
export interface AtlasTier {
  readonly hourlyUsd: number;
  readonly monthlyUsd: number;
  /** The disk in GB that the price has in it, which a cluster gets without another choice. */
  readonly defaultStorageGb: number;
  /** The largest disk in GB. */
  readonly largestStorageGb: number;
}

/**
 * The dedicated tiers, smallest first. The one place for what differs between them.
 * - Prices: `us-east-1`, 730 hours a month, verified 2026-12-27 (`specs/114-aws-services/research.md`
 *   R4.1). Atlas publishes both figures and rounds the hourly one.
 * - Disks: "Default Storage" and "Storage Range" at
 *   https://www.mongodb.com/docs/atlas/reference/amazon-aws/, read 2026-12-30.
 */
export const ATLAS_TIERS: Readonly<Record<AwsAtlasDedicatedTier, AtlasTier>> = {
  M10: { hourlyUsd: 0.08, monthlyUsd: 56.94, defaultStorageGb: 10, largestStorageGb: 128 },
  M20: { hourlyUsd: 0.201, monthlyUsd: 146.72, defaultStorageGb: 20, largestStorageGb: 255 },
  M30: { hourlyUsd: 0.54, monthlyUsd: 394.2, defaultStorageGb: 40, largestStorageGb: 512 },
  M40: { hourlyUsd: 1.04, monthlyUsd: 759.2, defaultStorageGb: 80, largestStorageGb: 1024 },
  M50: { hourlyUsd: 2.0, monthlyUsd: 1460.0, defaultStorageGb: 160, largestStorageGb: 4096 },
  M60: { hourlyUsd: 3.95, monthlyUsd: 2883.5, defaultStorageGb: 320, largestStorageGb: 4096 },
  M80: { hourlyUsd: 7.3, monthlyUsd: 5329.0, defaultStorageGb: 750, largestStorageGb: 4096 },
  M140: { hourlyUsd: 11.4, monthlyUsd: 8322.0, defaultStorageGb: 1000, largestStorageGb: 4096 },
  M200: { hourlyUsd: 14.5, monthlyUsd: 10585.0, defaultStorageGb: 1500, largestStorageGb: 4096 },
  M300: { hourlyUsd: 21.8, monthlyUsd: 15914.0, defaultStorageGb: 2000, largestStorageGb: 4096 },
};

/**
 * The smallest tier that takes a disk of `diskGb`, for a throwaway copy: Atlas restores only into a
 * cluster with a disk as large as the snapshot's. `undefined` for one that no tier takes.
 */
export function atlasCopyTier(diskGb: number): AwsAtlasDedicatedTier | undefined {
  return AWS_ATLAS_DEDICATED_TIERS.find((tier) => diskGb <= ATLAS_TIERS[tier].largestStorageGb);
}

/** The hash that tells `text` from others in a name that Atlas keeps short. */
const shortHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 10);

const COPY_NAME = "opscrew-copy-";
const COPY_LOGIN = "opscrew_copy_";

/**
 * The name in Atlas of the throwaway cluster `copyId`. Atlas tells clusters of a project apart by the
 * first 23 characters, and a peered project takes no longer names; this has 23
 * (https://www.mongodb.com/docs/atlas/reference/atlas-limits/, read 2026-12-30).
 */
export const atlasCopyName = (copyId: string): string => `${COPY_NAME}${shortHash(copyId)}`;

/** The login of the throwaway cluster `copyId`. */
export const atlasCopyLogin = (copyId: string): string => `${COPY_LOGIN}${shortHash(copyId)}`;

/** Whether a cluster or a login is named as OpsCrew names those of its copies. */
export const isAtlasCopyName = (name: string): boolean =>
  /^opscrew[-_]copy[-_][0-9a-f]{10}$/.test(name);

/**
 * `text` in the characters that a tag of Atlas takes: letters, numbers, spaces and `; @ _ - . +`
 * (https://www.mongodb.com/docs/atlas/tags/, read 2026-12-30). Any other, and `+` itself, becomes
 * `+` with its code, so that {@link fromAtlasTag} gives the text back.
 */
export const toAtlasTag = (text: string): string =>
  [...Buffer.from(text, "utf8")]
    .map((byte) => {
      const one = String.fromCharCode(byte);
      return /[A-Za-z0-9 ;@_.-]/.test(one)
        ? one
        : `+${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");

/** The text that {@link toAtlasTag} wrote. */
export const fromAtlasTag = (tag: string): string =>
  Buffer.from(
    tag.replace(/\+([0-9A-F]{2})/g, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    ),
    "latin1",
  ).toString("utf8");

/** `marks` as tags or labels at Atlas. */
export const atlasTags = (marks: ManagedCloudMarks): Record<string, string> =>
  Object.fromEntries(
    Object.entries(marks).map(([name, value]) => [toAtlasTag(name), toAtlasTag(value)]),
  );

/** The marks in tags or labels at Atlas. */
export const atlasMarks = (tags: Readonly<Record<string, string>>): ManagedCloudMarks =>
  Object.fromEntries(
    Object.entries(tags).map(([name, value]) => [fromAtlasTag(name), fromAtlasTag(value)]),
  );

/** Maps an AWS region code (`us-east-1`) to the MongoDB Atlas AWS region identifier (`US_EAST_1`). */
export function atlasRegionForAws(region: string): string {
  return region.trim().toUpperCase().replace(/-/g, "_");
}

/** True when `instance` is an Atlas live or copy identifier (`atlas:...` or `atlas-copy:...`). */
export function isAtlasInstanceId(instance: string): boolean {
  return (
    instance.startsWith(ATLAS_INSTANCE_PREFIX) || instance.startsWith(ATLAS_COPY_INSTANCE_PREFIX)
  );
}

/** Parsed Atlas instance identifier (`atlas:<projectId>:<clusterName>` or copy form). */
export interface ParsedAtlasInstance {
  readonly isCopy: boolean;
  readonly projectId: string;
  readonly clusterName: string;
}

/** Parses `atlas:<projectId>:<clusterName>` or `atlas-copy:<projectId>:<clusterName>`. */
export function parseAtlasInstanceId(raw: string): ParsedAtlasInstance | undefined {
  if (raw.startsWith(ATLAS_COPY_INSTANCE_PREFIX)) {
    const parts = raw.slice(ATLAS_COPY_INSTANCE_PREFIX.length).split(":");
    const [projectId, clusterName] = parts;
    if (!projectId || !clusterName) return undefined;
    return { isCopy: true, projectId, clusterName };
  }
  if (raw.startsWith(ATLAS_INSTANCE_PREFIX)) {
    const parts = raw.slice(ATLAS_INSTANCE_PREFIX.length).split(":");
    const [projectId, clusterName] = parts;
    if (!projectId || !clusterName) return undefined;
    return { isCopy: false, projectId, clusterName };
  }
  return undefined;
}

/** Resolved MongoDB Atlas configuration for an `AwsTarget`. */
export interface AwsAtlasConfig {
  readonly service: "mongodb-atlas-aws";
  readonly tier: AwsAtlasDedicatedTier;
  readonly privateLink: boolean;
  readonly iamAuth: boolean;
  readonly storageGb: number;
  readonly backupRetentionDays: number;
  readonly atlasCidrBlock: string;
  readonly mongoDbMajorVersion: string;
}

/** Extracts normalized MongoDB Atlas settings from `target`, or `undefined` if not Atlas. */
export function atlasConfig(target: Pick<AwsTarget, "components">): AwsAtlasConfig | undefined {
  const db = target.components.database;
  if (db === undefined || !isAwsMongoDbAtlasService(db.service)) return undefined;
  const cfg = db.config;
  const rawTier = typeof cfg.tier === "string" ? cfg.tier.trim().toUpperCase() : ATLAS_DEFAULT_TIER;
  const tier: AwsAtlasDedicatedTier = isAwsAtlasDedicatedTier(rawTier)
    ? rawTier
    : ATLAS_DEFAULT_TIER;
  const privateLink = cfg.privateLink === true;
  const iamAuth = cfg.iamAuth === true;
  const defaultStorage = ATLAS_TIERS[tier].defaultStorageGb;
  const storageGb =
    typeof cfg.storageGb === "number" && Number.isInteger(cfg.storageGb) && cfg.storageGb >= 10
      ? cfg.storageGb
      : defaultStorage;
  const backupRetentionDays =
    typeof cfg.backupRetentionDays === "number" &&
    Number.isInteger(cfg.backupRetentionDays) &&
    cfg.backupRetentionDays >= 1 &&
    cfg.backupRetentionDays <= 365
      ? cfg.backupRetentionDays
      : ATLAS_DEFAULT_RETENTION_DAYS;
  const atlasCidrBlock =
    typeof cfg.atlasCidrBlock === "string" && cfg.atlasCidrBlock.trim() !== ""
      ? cfg.atlasCidrBlock.trim()
      : AWS_ATLAS_DEFAULT_CIDR;
  const mongoDbMajorVersion =
    typeof cfg.mongoDbMajorVersion === "string" && cfg.mongoDbMajorVersion.trim() !== ""
      ? cfg.mongoDbMajorVersion.trim()
      : ATLAS_DEFAULT_MONGO_MAJOR_VERSION;
  return {
    service: "mongodb-atlas-aws",
    tier,
    privateLink,
    iamAuth,
    storageGb,
    backupRetentionDays,
    atlasCidrBlock,
    mongoDbMajorVersion,
  };
}

/** Detailed monthly price breakdown for MongoDB Atlas on AWS. */
export interface AtlasMonthlyPrice {
  readonly monthlyUsd: number;
  readonly clusterMonthlyUsd: number;
  readonly privateLinkMonthlyUsd: number;
  readonly hourlyUsd: number;
}

/** Computes monthly USD cost for MongoDB Atlas on AWS (`tier` + optional 2-AZ AWS PrivateLink endpoints). */
export function atlasMonthlyUsd(input: {
  readonly tier?: AwsAtlasDedicatedTier;
  readonly privateLink?: boolean;
  readonly region: string;
}): AtlasMonthlyPrice {
  const tier = input.tier ?? ATLAS_DEFAULT_TIER;
  const rate = ATLAS_TIERS[tier];
  const clusterMonthlyUsd = regionalUsd(rate.monthlyUsd, input.region);
  const privateLinkMonthlyUsd =
    input.privateLink === true
      ? regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 2, input.region)
      : 0;
  return {
    monthlyUsd: roundUsd(clusterMonthlyUsd + privateLinkMonthlyUsd),
    clusterMonthlyUsd,
    privateLinkMonthlyUsd,
    hourlyUsd: rate.hourlyUsd,
  };
}

/**
 * Builds the MongoDB whole-price comparison (FR-11419, FR-11420, SC-11405):
 * - `ec2-ebs-mongodb`: dedicated private `t4g.small` (2 GiB RAM) + 50 GiB `gp3` + DLM snapshots
 *   behind an existing NAT Gateway (`~$17.53–$19.40/mo` in `us-east-1`, `$0` extra VPC endpoints)
 * - `ec2-ebs-mongodb` with SSM Interface Endpoints cost trap (`+$14.60–$21.90/mo` — never offered)
 * - `mongodb-atlas-aws` (`M10` 3-node Multi-AZ `$56.94/mo` + AWS VPC Peering `$0` Atlas fee)
 * - `mongodb-atlas-aws` with AWS PrivateLink (`$56.94 + $14.60 = $71.54/mo`)
 */
export function mongoDbPriceComparison(input: {
  readonly region: string;
  readonly compute: AwsComputeKind;
  readonly behindNat: boolean;
  readonly storageGb?: number;
  readonly instanceType?: string;
}): {
  readonly ec2LowUsd: number;
  readonly ec2HighUsd: number;
  readonly ec2TrapLowUsd: number;
  readonly ec2TrapHighUsd: number;
  readonly atlasPeeringUsd: number;
  readonly atlasPrivateLinkUsd: number;
  readonly privateLinkDeltaUsd: number;
  readonly summary: string;
} {
  const storageGb = input.storageGb ?? EC2_DB_MONGODB_DEFAULT_STORAGE_GB;
  const instanceType = input.instanceType ?? EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE;
  const ec2 = ec2DbMonthlyUsd({
    placement: "dedicated",
    instanceType,
    storageGb,
    region: input.region,
  });
  const endpoints2 = regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 2, input.region);
  const endpoints3 = regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 3, input.region);
  const ec2TrapLowUsd = roundUsd(ec2.monthlyUsd + endpoints2);
  const ec2TrapHighUsd = roundUsd(ec2.highMonthlyUsd + endpoints3);
  const atlasPeering = atlasMonthlyUsd({
    tier: "M10",
    privateLink: false,
    region: input.region,
  });
  const atlasPl = atlasMonthlyUsd({
    tier: "M10",
    privateLink: true,
    region: input.region,
  });

  const summary = [
    `All-in monthly MongoDB price comparison in ${input.region} (VPC endpoints & public IPv4 included, prices as of ${ATLAS_PRICES_AS_OF}):`,
    `  - Self-hosted ec2-ebs-mongodb (${instanceType} 2 GiB RAM + ${storageGb} GiB gp3 + daily DLM snapshots behind existing NAT Gateway): ~$${ec2.monthlyUsd.toFixed(2)}-$${ec2.highMonthlyUsd.toFixed(2)}/mo ($0 extra VPC endpoints, $0 public IPv4; requires NAT Gateway such as production-ha).`,
    `  - Self-hosted ec2-ebs-mongodb without NAT using SSM Interface Endpoints (cost trap — never offered): +$${endpoints2.toFixed(2)}-$${endpoints3.toFixed(2)}/mo -> ~$${ec2TrapLowUsd.toFixed(2)}-$${ec2TrapHighUsd.toFixed(2)}/mo total.`,
    `  - Managed mongodb-atlas-aws M10 (3-node Multi-AZ replica set, Cloud Backup + PITR) + AWS VPC Peering ($0 Atlas fee): $${atlasPeering.monthlyUsd.toFixed(2)}/mo (+ AWS cross-VPC data transfer ~$0.01/GB; opt-in via --set database.service=mongodb-atlas-aws; requires MongoDB Atlas account + OAuth Service Account).`,
    `  - Managed mongodb-atlas-aws M10 + AWS PrivateLink (2-AZ AWS Interface Endpoints): $${atlasPl.monthlyUsd.toFixed(2)}/mo (+$${atlasPl.privateLinkMonthlyUsd.toFixed(2)}/mo PrivateLink endpoints; opt-in via --set database.service=mongodb-atlas-aws --set database.privateLink=true).`,
    "  - Public-only Atlas M0/Flex tiers are refused under guardrails.privateDatabase = true; Amazon DocumentDB is not offered due to MongoDB wire-protocol subset differences.",
  ].join("\n");

  return {
    ec2LowUsd: ec2.monthlyUsd,
    ec2HighUsd: ec2.highMonthlyUsd,
    ec2TrapLowUsd,
    ec2TrapHighUsd,
    atlasPeeringUsd: atlasPeering.monthlyUsd,
    atlasPrivateLinkUsd: atlasPl.monthlyUsd,
    privateLinkDeltaUsd: atlasPl.privateLinkMonthlyUsd,
    summary,
  };
}

/** Plain-English warnings shown alongside a `mongodb-atlas-aws` plan. */
export function atlasWarnings(
  cfg: AwsAtlasConfig,
  region: string,
  options: { readonly existingVpc?: boolean } = {},
): string[] {
  const out: string[] = [
    `MongoDB Atlas on AWS (${cfg.tier}) is billed by MongoDB Atlas as a separate vendor account outside AWS. Set ${ATLAS_ENV_VARS.clientId}, ${ATLAS_ENV_VARS.clientSecret} (OAuth 2.0 Service Account), and ${ATLAS_ENV_VARS.orgId} before running \`opscrew provision\`.`,
  ];
  const plFee = regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 2, region);
  if (cfg.privateLink) {
    out.push(
      `AWS PrivateLink is enabled for MongoDB Atlas (+$${plFee.toFixed(2)}/mo for 2-AZ AWS Interface Endpoints + AWS data processing). Use \`--set database.privateLink=false\` for AWS VPC Peering ($0 Atlas fee).`,
    );
  } else {
    out.push(
      `MongoDB Atlas connects over private AWS VPC Peering ($0 Atlas fee; AWS cross-VPC data transfer ~$0.01/GB). Use \`--set database.privateLink=true\` (+$${plFee.toFixed(2)}/mo) if your security policy requires AWS PrivateLink.`,
    );
    if (options.existingVpc === true) {
      out.push(
        `Existing VPC detected with AWS VPC Peering: OpsCrew does not edit your existing VPC route tables, so after \`opscrew provision\` add a route for ${cfg.atlasCidrBlock} targeting the accepted VPC peering connection (or switch to \`--set database.privateLink=true\` for automatic PrivateLink interface endpoints).`,
      );
    }
  }
  return out;
}

/** Builds a validated `AwsComponentDecision` for `mongodb-atlas-aws`. */
export function buildAtlasDecision(input: {
  readonly region: string;
  readonly tier?: AwsAtlasDedicatedTier;
  readonly privateLink?: boolean;
  readonly iamAuth?: boolean;
  readonly storageGb?: number;
  readonly backupRetentionDays?: number;
  readonly atlasCidrBlock?: string;
  readonly preset?: AwsPreset;
}): AwsComponentDecision {
  const tier = input.tier ?? ATLAS_DEFAULT_TIER;
  const privateLink = input.privateLink === true;
  const iamAuth = input.iamAuth === true;
  const storageGb = input.storageGb ?? ATLAS_TIERS[tier].defaultStorageGb;
  const backupRetentionDays = input.backupRetentionDays ?? ATLAS_DEFAULT_RETENTION_DAYS;
  const atlasCidrBlock = input.atlasCidrBlock ?? AWS_ATLAS_DEFAULT_CIDR;
  const price = atlasMonthlyUsd({ tier, privateLink, region: input.region });
  const ec2Price = ec2DbMonthlyUsd({
    placement: "dedicated",
    instanceType: EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE,
    storageGb: EC2_DB_MONGODB_DEFAULT_STORAGE_GB,
    region: input.region,
  });
  const otherNet = atlasMonthlyUsd({ tier, privateLink: !privateLink, region: input.region });

  const alternatives: AwsComponentAlternative[] = [
    {
      service: "ec2-ebs-mongodb",
      monthlyCostUsd: ec2Price.monthlyUsd,
      whyNot: `Self-hosted MongoDB 8.0 on dedicated private ${EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE} + ${EC2_DB_MONGODB_DEFAULT_STORAGE_GB} GiB gp3 behind an existing NAT Gateway (~$${ec2Price.monthlyUsd.toFixed(2)}-$${ec2Price.highMonthlyUsd.toFixed(2)}/mo; single AWS account, daily DLM snapshots).`,
    },
    {
      service: privateLink ? "mongodb-atlas-aws-vpc-peering" : "mongodb-atlas-aws-privatelink",
      monthlyCostUsd: otherNet.monthlyUsd,
      whyNot: privateLink
        ? `AWS VPC Peering ($${otherNet.monthlyUsd.toFixed(2)}/mo, $0 Atlas peering fee; use --set database.privateLink=false).`
        : `AWS PrivateLink ($${otherNet.monthlyUsd.toFixed(2)}/mo, +$${otherNet.privateLinkMonthlyUsd.toFixed(2)}/mo for 2-AZ Interface Endpoints; use --set database.privateLink=true).`,
    },
  ];

  const netLabel = privateLink
    ? `AWS PrivateLink (+$${price.privateLinkMonthlyUsd.toFixed(2)}/mo 2-AZ Interface Endpoints)`
    : "AWS VPC Peering ($0 Atlas fee)";
  const authLabel = iamAuth
    ? "MONGODB-AWS IAM role authentication (auto-rotating, zero static passwords)"
    : "SCRAM-SHA-256 credentials created out-of-band (never in Terraform state)";

  return {
    service: "mongodb-atlas-aws",
    why: `MongoDB Atlas on AWS (${tier} 3-node Multi-AZ replica set, MongoDB ${ATLAS_DEFAULT_MONGO_MAJOR_VERSION}, Cloud Backup + Continuous PITR, $${price.monthlyUsd.toFixed(2)}/mo) over private ${netLabel} with ${authLabel}.`,
    alternatives,
    monthlyCostUsd: price.monthlyUsd,
    config: {
      engine: "mongodb",
      tier,
      privateLink,
      iamAuth,
      storageGb,
      backupRetentionDays,
      atlasCidrBlock,
      mongoDbMajorVersion: ATLAS_DEFAULT_MONGO_MAJOR_VERSION,
      ...(input.preset === "production-ha" ? { terminationProtection: true } : {}),
    },
  };
}

/** Shape of an Atlas database user entry returned by the Atlas Admin API v2. */
export interface AtlasDatabaseUser {
  readonly username: string;
  readonly databaseName: string;
  readonly awsIAMType?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

/** A database user to make, or to change into this. */
export interface AtlasUserInput {
  readonly projectId: string;
  readonly username: string;
  /** Absent for a role of AWS's, which signs in without one. */
  readonly password?: string;
  /** The database whose data it may read and write. */
  readonly databaseName: string;
  /** The clusters it opens; users belong to the project, so one without any opens them all. */
  readonly clusters: readonly string[];
  /** When Atlas deletes it by itself. */
  readonly deleteAfterDate?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

/** Shape of an Atlas cluster returned by the Atlas Admin API v2. */
export interface AtlasClusterInfo {
  readonly id?: string;
  readonly name: string;
  readonly stateName: string;
  readonly mongoDBVersion?: string;
  readonly clusterType?: string;
  readonly backupEnabled?: boolean;
  readonly pitEnabled?: boolean;
  readonly terminationProtectionEnabled?: boolean;
  readonly instanceSize?: string;
  readonly diskSizeGB?: number;
  readonly srvAddress?: string;
  readonly privateSrvAddress?: string;
  readonly tags?: Readonly<Record<string, string>>;
}

/** Shape of an Atlas Cloud Backup snapshot returned by the Atlas Admin API v2. */
export interface AtlasSnapshotInfo {
  readonly id: string;
  readonly description?: string;
  readonly createdAt: string;
  readonly status: string;
  readonly storageSizeBytes?: number;
  readonly snapshotType?: string;
  /** When Atlas deletes it by itself. */
  readonly expiresAt?: string;
}

/** What Atlas's own backup schedule of a cluster keeps. */
export interface AtlasBackupSchedule {
  /** The days that it keeps a daily snapshot; 0 when it takes none. */
  readonly dailyKeepsDays: number;
  /** The days back that it can restore to any time. */
  readonly restoreWindowDays: number;
}

/** Shape of an Atlas Cloud Backup restore job returned by the Atlas Admin API v2. */
export interface AtlasRestoreJobInfo {
  readonly id: string;
  readonly deliveryType: string;
  readonly finished?: boolean;
  readonly cancelled?: boolean;
  readonly failed?: boolean;
  readonly errorMessage?: string;
  readonly targetClusterName?: string;
}

/** Typed MongoDB Atlas Admin API v2 client authenticated with OAuth 2.0 Service Account credentials. */
export interface AtlasAdminClient {
  listDatabaseUsers(projectId: string): Promise<readonly AtlasDatabaseUser[]>;
  /** Makes or changes a user, and waits until the clusters it opens let it sign in. */
  upsertUser(input: AtlasUserInput): Promise<void>;
  deleteDatabaseUser(projectId: string, username: string, authDb?: string): Promise<void>;
  listClusters(projectId: string): Promise<readonly AtlasClusterInfo[]>;
  getCluster(projectId: string, clusterName: string): Promise<AtlasClusterInfo | undefined>;
  createCluster(
    projectId: string,
    payload: {
      readonly name: string;
      readonly regionName: string;
      readonly instanceSize: string;
      readonly diskSizeGB: number;
      readonly mongoDBMajorVersion: string;
      readonly tags?: Readonly<Record<string, string>>;
    },
  ): Promise<AtlasClusterInfo>;
  setTerminationProtection(projectId: string, clusterName: string, enabled: boolean): Promise<void>;
  deleteCluster(projectId: string, clusterName: string): Promise<void>;
  listSnapshots(projectId: string, clusterName: string): Promise<readonly AtlasSnapshotInfo[]>;
  /** `undefined` for a cluster without Atlas's backups. */
  getBackupSchedule(
    projectId: string,
    clusterName: string,
  ): Promise<AtlasBackupSchedule | undefined>;
  takeSnapshot(
    projectId: string,
    clusterName: string,
    input: { readonly description: string; readonly retentionInDays: number },
  ): Promise<AtlasSnapshotInfo>;
  deleteSnapshot(
    projectId: string,
    clusterName: string,
    snapshotId: string,
  ): Promise<"deleted" | "already gone">;
  createRestoreJob(
    projectId: string,
    clusterName: string,
    input:
      | {
          readonly deliveryType: "automated";
          readonly snapshotId: string;
          readonly targetGroupId: string;
          readonly targetClusterName: string;
        }
      | {
          readonly deliveryType: "pointInTime";
          readonly pointInTimeUTCSeconds: number;
          readonly targetGroupId: string;
          readonly targetClusterName: string;
        },
  ): Promise<AtlasRestoreJobInfo>;
  getRestoreJob(
    projectId: string,
    clusterName: string,
    restoreJobId: string,
  ): Promise<AtlasRestoreJobInfo>;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** Tags or labels, as Atlas lists them. */
function keyValues(raw: unknown): Record<string, string> {
  const found: Record<string, string> = {};
  for (const one of Array.isArray(raw) ? raw : []) {
    const { key, value } = asRecord(one) ?? {};
    if (typeof key === "string" && typeof value === "string") found[key] = value;
  }
  return found;
}

const listed = (values: Readonly<Record<string, string>>) =>
  Object.entries(values).map(([key, value]) => ({ key, value }));

function parseSnapshot(raw: unknown): Partial<AtlasSnapshotInfo> {
  const r = asRecord(raw) ?? {};
  const text = (name: string) => (typeof r[name] === "string" ? { [name]: r[name] } : {});
  return {
    ...{ ...text("id"), ...text("description"), ...text("createdAt"), ...text("status") },
    ...{ ...text("snapshotType"), ...text("expiresAt") },
    ...(typeof r.storageSizeBytes === "number" ? { storageSizeBytes: r.storageSizeBytes } : {}),
  };
}

/** How many days each unit of a retention at Atlas has. */
const UNIT_DAYS: Readonly<Record<string, number>> = { days: 1, weeks: 7, months: 31, years: 365 };

function parseSchedule(raw: unknown): AtlasBackupSchedule {
  const schedule = asRecord(raw) ?? {};
  const [policy] = Array.isArray(schedule.policies) ? schedule.policies : [];
  const items = asRecord(policy)?.policyItems;
  const daily = (Array.isArray(items) ? items : [])
    .map((one) => asRecord(one) ?? {})
    .filter(({ frequencyType }) => frequencyType === "daily")
    .map(({ retentionUnit, retentionValue }) =>
      typeof retentionValue === "number"
        ? retentionValue * (UNIT_DAYS[String(retentionUnit)] ?? 1)
        : 0,
    );
  const { restoreWindowDays } = schedule;
  return {
    dailyKeepsDays: Math.max(0, ...daily),
    restoreWindowDays: typeof restoreWindowDays === "number" ? restoreWindowDays : 0,
  };
}

function parseCluster(raw: unknown): AtlasClusterInfo {
  const obj = asRecord(raw) ?? {};
  const specs = Array.isArray(obj.replicationSpecs) ? obj.replicationSpecs : [];
  let instanceSize: string | undefined;
  let diskSizeGB: number | undefined =
    typeof obj.diskSizeGB === "number" ? obj.diskSizeGB : undefined;
  for (const s of specs) {
    const rcs = Array.isArray(asRecord(s)?.regionConfigs)
      ? (asRecord(s)?.regionConfigs as unknown[])
      : [];
    for (const rc of rcs) {
      const es = asRecord(asRecord(rc)?.electableSpecs);
      if (es !== undefined) {
        if (typeof es.instanceSize === "string") instanceSize = es.instanceSize;
        if (typeof es.diskSizeGB === "number") diskSizeGB = es.diskSizeGB;
      }
    }
  }
  const conn = asRecord(obj.connectionStrings);
  const srvAddress = typeof conn?.standardSrv === "string" ? conn.standardSrv : undefined;
  let privateSrvAddress = typeof conn?.privateSrv === "string" ? conn.privateSrv : undefined;
  if (privateSrvAddress === undefined && Array.isArray(conn?.privateEndpoint)) {
    const first = asRecord(conn.privateEndpoint[0]);
    if (typeof first?.srvConnectionString === "string") {
      privateSrvAddress = first.srvConnectionString;
    }
  }
  const tags = keyValues(obj.tags);
  return {
    ...(typeof obj.id === "string" ? { id: obj.id } : {}),
    name: typeof obj.name === "string" ? obj.name : "",
    stateName: typeof obj.stateName === "string" ? obj.stateName : "UNKNOWN",
    ...(typeof obj.mongoDBVersion === "string" ? { mongoDBVersion: obj.mongoDBVersion } : {}),
    ...(typeof obj.clusterType === "string" ? { clusterType: obj.clusterType } : {}),
    ...(typeof obj.backupEnabled === "boolean" ? { backupEnabled: obj.backupEnabled } : {}),
    ...(typeof obj.pitEnabled === "boolean" ? { pitEnabled: obj.pitEnabled } : {}),
    ...(typeof obj.terminationProtectionEnabled === "boolean"
      ? { terminationProtectionEnabled: obj.terminationProtectionEnabled }
      : {}),
    ...(instanceSize === undefined ? {} : { instanceSize }),
    ...(diskSizeGB === undefined ? {} : { diskSizeGB }),
    ...(srvAddress === undefined ? {} : { srvAddress }),
    ...(privateSrvAddress === undefined ? {} : { privateSrvAddress }),
    ...(Object.keys(tags).length === 0 ? {} : { tags }),
  };
}

/** How often Atlas is asked whether a cluster has a user's change, and for how long: 15 minutes. */
const USER_POLL_MS = 5_000;
const USER_POLLS = 180;

/**
 * Creates a typed MongoDB Atlas Admin API v2 client authenticated with OAuth 2.0 Service Account
 * credentials (`MONGODB_ATLAS_CLIENT_ID` and `MONGODB_ATLAS_CLIENT_SECRET` from `deps.env`).
 */
export function createAtlasClient(
  deps: ManagedCloudConnectorDeps,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): AtlasAdminClient {
  let cachedToken: { readonly token: string; readonly expiresAtMs: number } | undefined;
  const nowMs = () => (deps.now ? deps.now().getTime() : Date.now());

  const getBearerToken = async (): Promise<string> => {
    if (cachedToken !== undefined && cachedToken.expiresAtMs - 30_000 > nowMs()) {
      return cachedToken.token;
    }
    const clientId = deps.env[ATLAS_ENV_VARS.clientId]?.trim() ?? "";
    const clientSecret = deps.env[ATLAS_ENV_VARS.clientSecret]?.trim() ?? "";
    if (clientId === "" || clientSecret === "") {
      throw new AwsProviderError(
        "MISSING_CREDENTIALS",
        `MongoDB Atlas OAuth 2.0 Service Account credentials are not set (${ATLAS_ENV_VARS.clientId} and ${ATLAS_ENV_VARS.clientSecret}).`,
        {
          hint: `Create an OAuth 2.0 Service Account in MongoDB Atlas (Organization Access Manager -> Applications -> Service Accounts) with the role Organization Project Creator and export ${ATLAS_ENV_VARS.clientId}, ${ATLAS_ENV_VARS.clientSecret}, and ${ATLAS_ENV_VARS.orgId}.`,
        },
      );
    }
    deps.redactor.addLiteral(clientSecret, ATLAS_ENV_VARS.clientSecret);
    const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
    deps.redactor.addLiteral(basic, "ATLAS_OAUTH_BASIC");
    const res = await deps.fetch(ATLAS_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: "grant_type=client_credentials",
    });
    const text = await res.text();
    if (!res.ok) {
      throw new AwsProviderError(
        res.status === 401 || res.status === 403 ? "AUTH_FAILED" : "API_ERROR",
        `MongoDB Atlas OAuth token request failed (HTTP ${res.status}): ${deps.redactor.redact(text).slice(0, 240)}`,
        { status: res.status },
      );
    }
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asRecord(JSON.parse(text));
    } catch {
      parsed = undefined;
    }
    const accessToken = typeof parsed?.access_token === "string" ? parsed.access_token : "";
    if (accessToken === "") {
      throw new AwsProviderError(
        "API_ERROR",
        "MongoDB Atlas OAuth token response did not include an access_token.",
      );
    }
    deps.redactor.addLiteral(accessToken, "ATLAS_OAUTH_TOKEN");
    const expiresIn = typeof parsed?.expires_in === "number" ? parsed.expires_in : 3600;
    cachedToken = { token: accessToken, expiresAtMs: nowMs() + expiresIn * 1000 };
    return accessToken;
  };

  const request = async (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    options: { readonly allow404?: boolean } = {},
  ): Promise<{ readonly status: number; readonly data: unknown }> => {
    const token = await getBearerToken();
    const url = `${ATLAS_API_BASE_URL}${path}`;
    const res = await deps.fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: ATLAS_API_ACCEPT_HEADER,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (res.status === 404 && options.allow404 === true) {
      return { status: 404, data: undefined };
    }
    if (!res.ok) {
      throw new AwsProviderError(
        res.status === 401 || res.status === 403
          ? "AUTH_FAILED"
          : res.status === 404
            ? "NOT_FOUND"
            : "API_ERROR",
        `MongoDB Atlas API ${method} ${path} failed (HTTP ${res.status}): ${deps.redactor.redact(text).slice(0, 280)}`,
        { status: res.status },
      );
    }
    if (text.trim() === "") return { status: res.status, data: undefined };
    try {
      return { status: res.status, data: JSON.parse(text) };
    } catch {
      return { status: res.status, data: text };
    }
  };

  return {
    async listDatabaseUsers(projectId) {
      const { data } = await request(
        "GET",
        `/groups/${encodeURIComponent(projectId)}/databaseUsers?itemsPerPage=500`,
      );
      const results = Array.isArray(asRecord(data)?.results)
        ? (asRecord(data)?.results as unknown[])
        : [];
      return results.map((u) => {
        const r = asRecord(u) ?? {};
        return {
          username: typeof r.username === "string" ? r.username : "",
          databaseName: typeof r.databaseName === "string" ? r.databaseName : "admin",
          ...(typeof r.awsIAMType === "string" ? { awsIAMType: r.awsIAMType } : {}),
          labels: keyValues(r.labels),
        };
      });
    },

    async upsertUser(input) {
      const { projectId, username, password, databaseName, clusters } = input;
      if (password !== undefined) deps.redactor.addLiteral(password, "ATLAS_DB_PASSWORD");
      const group = `/groups/${encodeURIComponent(projectId)}`;
      const signIn = password === undefined ? { awsIAMType: "ROLE" } : { password };
      const authDb = password === undefined ? "$external" : "admin";
      const user = {
        ...signIn,
        roles: [
          { roleName: "readWrite", databaseName },
          { roleName: "dbAdmin", databaseName },
        ],
        scopes: clusters.map((name) => ({ name, type: "CLUSTER" })),
        ...(input.deleteAfterDate === undefined ? {} : { deleteAfterDate: input.deleteAfterDate }),
        ...(input.labels === undefined ? {} : { labels: listed(input.labels) }),
      };
      const { status } = await request(
        "PATCH",
        `${group}/databaseUsers/${encodeURIComponent(authDb)}/${encodeURIComponent(username)}`,
        user,
        { allow404: true },
      );
      if (status === 404) {
        await request("POST", `${group}/databaseUsers`, {
          databaseName: authDb,
          username,
          ...user,
        });
      }
      // Until a cluster has the change, "new users can't log in" (`getClusterStatus`).
      for (const name of clusters) {
        for (let poll = 0; ; poll++) {
          const { data } = await request(
            "GET",
            `${group}/clusters/${encodeURIComponent(name)}/status`,
          );
          if (asRecord(data)?.changeStatus !== "PENDING") break;
          if (poll >= USER_POLLS) {
            throw new AwsProviderError(
              "PROVIDER_ERROR",
              `MongoDB Atlas hasn't given the cluster ${name} the login ${username} after ${Math.round((USER_POLLS * USER_POLL_MS) / 60_000)} minutes.`,
              { hint: "Look at the cluster in MongoDB Atlas, then run the same command again." },
            );
          }
          await sleep(USER_POLL_MS);
        }
      }
    },

    async deleteDatabaseUser(projectId, username, authDb = "admin") {
      await request(
        "DELETE",
        `/groups/${encodeURIComponent(projectId)}/databaseUsers/${encodeURIComponent(authDb)}/${encodeURIComponent(username)}`,
        undefined,
        { allow404: true },
      );
    },

    async listClusters(projectId) {
      const { data } = await request(
        "GET",
        `/groups/${encodeURIComponent(projectId)}/clusters?itemsPerPage=500`,
      );
      const results = Array.isArray(asRecord(data)?.results)
        ? (asRecord(data)?.results as unknown[])
        : [];
      return results.map(parseCluster);
    },

    async getCluster(projectId, clusterName) {
      const { status, data } = await request(
        "GET",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}`,
        undefined,
        { allow404: true },
      );
      return status === 404 ? undefined : parseCluster(data);
    },

    async createCluster(projectId, payload) {
      const { data } = await request("POST", `/groups/${encodeURIComponent(projectId)}/clusters`, {
        name: payload.name,
        clusterType: "REPLICASET",
        mongoDBMajorVersion: payload.mongoDBMajorVersion,
        backupEnabled: false,
        pitEnabled: false,
        terminationProtectionEnabled: false,
        replicationSpecs: [
          {
            regionConfigs: [
              {
                providerName: "AWS",
                regionName: payload.regionName,
                priority: 7,
                electableSpecs: {
                  instanceSize: payload.instanceSize,
                  nodeCount: 3,
                  diskSizeGB: payload.diskSizeGB,
                },
              },
            ],
          },
        ],
        ...(payload.tags === undefined
          ? {}
          : {
              tags: listed(payload.tags),
            }),
      });
      return parseCluster(data);
    },

    async setTerminationProtection(projectId, clusterName, enabled) {
      await request(
        "PATCH",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}`,
        { terminationProtectionEnabled: enabled },
      );
    },

    async deleteCluster(projectId, clusterName) {
      await request(
        "DELETE",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}`,
        undefined,
        { allow404: true },
      );
    },

    async listSnapshots(projectId, clusterName) {
      const { data } = await request(
        "GET",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}/backup/snapshots?itemsPerPage=500`,
      );
      const results = Array.isArray(asRecord(data)?.results)
        ? (asRecord(data)?.results as unknown[])
        : [];
      return results.map((one) => ({
        id: "",
        createdAt: "",
        status: "unknown",
        ...parseSnapshot(one),
      }));
    },

    async getBackupSchedule(projectId, clusterName) {
      const { status, data } = await request(
        "GET",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}/backup/schedule`,
        undefined,
        { allow404: true },
      );
      return status === 404 ? undefined : parseSchedule(data);
    },

    async takeSnapshot(projectId, clusterName, input) {
      const { data } = await request(
        "POST",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}/backup/snapshots`,
        {
          description: input.description,
          retentionInDays: input.retentionInDays,
        },
      );
      return {
        id: "",
        createdAt: new Date(nowMs()).toISOString(),
        status: "queued",
        ...parseSnapshot(data),
      };
    },

    async deleteSnapshot(projectId, clusterName, snapshotId) {
      const { status } = await request(
        "DELETE",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}/backup/snapshots/${encodeURIComponent(snapshotId)}`,
        undefined,
        { allow404: true },
      );
      return status === 404 ? "already gone" : "deleted";
    },

    async createRestoreJob(projectId, clusterName, input) {
      const body =
        input.deliveryType === "automated"
          ? {
              deliveryType: "automated",
              snapshotId: input.snapshotId,
              targetGroupId: input.targetGroupId,
              targetClusterName: input.targetClusterName,
            }
          : {
              deliveryType: "pointInTime",
              pointInTimeUTCSeconds: input.pointInTimeUTCSeconds,
              targetGroupId: input.targetGroupId,
              targetClusterName: input.targetClusterName,
            };
      const { data } = await request(
        "POST",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}/backup/restoreJobs`,
        body,
      );
      const r = asRecord(data) ?? {};
      const finished =
        r.finished === true || (typeof r.finishedAt === "string" && r.finishedAt.trim() !== "");
      return {
        id: typeof r.id === "string" ? r.id : "",
        deliveryType: typeof r.deliveryType === "string" ? r.deliveryType : input.deliveryType,
        ...(finished || typeof r.finished === "boolean" ? { finished } : {}),
        ...(typeof r.cancelled === "boolean" ? { cancelled: r.cancelled } : {}),
        ...(typeof r.failed === "boolean" ? { failed: r.failed } : {}),
        ...(typeof r.errorMessage === "string" ? { errorMessage: r.errorMessage } : {}),
        ...(typeof r.targetClusterName === "string"
          ? { targetClusterName: r.targetClusterName }
          : {}),
      };
    },

    async getRestoreJob(projectId, clusterName, restoreJobId) {
      const { data } = await request(
        "GET",
        `/groups/${encodeURIComponent(projectId)}/clusters/${encodeURIComponent(clusterName)}/backup/restoreJobs/${encodeURIComponent(restoreJobId)}`,
      );
      const r = asRecord(data) ?? {};
      const finished =
        r.finished === true || (typeof r.finishedAt === "string" && r.finishedAt.trim() !== "");
      return {
        id: typeof r.id === "string" ? r.id : restoreJobId,
        deliveryType: typeof r.deliveryType === "string" ? r.deliveryType : "automated",
        ...(finished || typeof r.finished === "boolean" ? { finished } : {}),
        ...(typeof r.cancelled === "boolean" ? { cancelled: r.cancelled } : {}),
        ...(typeof r.failed === "boolean" ? { failed: r.failed } : {}),
        ...(typeof r.errorMessage === "string" ? { errorMessage: r.errorMessage } : {}),
        ...(typeof r.targetClusterName === "string"
          ? { targetClusterName: r.targetClusterName }
          : {}),
      };
    },
  };
}
