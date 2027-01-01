/**
 * Wave 1 EC2 + EBS container database pricing, placement, and metadata (Feature 114, D1).
 *
 * Single source of truth for `ec2-ebs-postgres`, `ec2-ebs-mysql`, and `ec2-ebs-mariadb`:
 * - Dated baseline prices (`us-east-1`, verified `2026-12-27`, `specs/114-aws-services/research.md` R1).
 * - All-in monthly price comparison including VPC endpoints and public IPv4 (FR-11407).
 * - Placement rules: co-located EBS data disk on `ec2-compose` OR dedicated private EC2+EBS
 *   behind an existing NAT Gateway (`associate_public_ip_address = false`, never public subnet,
 *   never SSM Interface Endpoints).
 * - NVMe by-ID volume path (`ebsVolumeByIdPath`) — never `/dev/xvdf`, never `UUID=`.
 */
import {
  type AwsComponentAlternative,
  type AwsComponentDecision,
  type AwsComputeKind,
  type AwsEc2EbsDatabasePlacement,
  type AwsEc2EbsDatabaseService,
  type AwsTarget,
  isAwsEc2EbsDatabaseService,
} from "@opscrew/plan-schema";
import { ATLAS_TIERS } from "./atlas";
import { awsBehindNat } from "./ecs-task";
import { AWS_UNIT_RATES_USD, ec2InstanceMonthlyUsd, regionalUsd, roundUsd } from "./pricing";

/** Date the Wave 1 EC2+EBS database baseline prices were verified against official AWS pricing. */
export const EC2_DB_PRICES_AS_OF = "2026-12-27" as const;

/** OS root EBS volume size (GiB) on a dedicated DB EC2 host; holds OS only, never DB data. */
export const EC2_DB_ROOT_VOLUME_GB = 8 as const;

/** Default dedicated gp3 data EBS volume size (GiB) for SQL container databases. */
export const EC2_DB_DEFAULT_STORAGE_GB = 20 as const;

/** Default Graviton EC2 instance type for a dedicated SQL DB host behind an existing NAT Gateway. */
export const EC2_DB_DEFAULT_INSTANCE_TYPE = "t4g.micro" as const;

/** Default dedicated gp3 data EBS volume size (GiB) for MongoDB (`ec2-ebs-mongodb`, WiredTiger data + journal). */
export const EC2_DB_MONGODB_DEFAULT_STORAGE_GB = 50 as const;

/** Default Graviton EC2 instance type for MongoDB (`ec2-ebs-mongodb`, 2 GiB RAM for WiredTiger cache). */
export const EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE = "t4g.small" as const;

/** Default DLM daily snapshot retention count (days). */
export const EC2_DB_DEFAULT_RETENTION_DAYS = 7 as const;
/**
 * The tag that the daily snapshots' policy goes by. A policy takes every disk with any one of its
 * tags, so this one alone names the app and its environment.
 */
export const EC2_DB_BACKUP_TAG = "OpsCrewBackup";

/** Mount point for the dedicated EBS data volume (holds both data files and WAL/redo logs). */
export const EC2_DB_MOUNT_PATH = "/var/lib/opscrew-db" as const;

/** Base mount path for on-machine restore/drill copy volumes. */
export const EC2_DB_COPY_MOUNT_BASE = "/var/lib/opscrew-db-copy" as const;

/** Container name for the live EC2+EBS database container. */
export const EC2_DB_CONTAINER_NAME = "opscrew-db" as const;

/** ADR 0037 fixed non-superuser PostgreSQL logins for container databases. */
export const EC2_DB_POSTGRES_OWNER = "app_owner" as const;
export const EC2_DB_POSTGRES_RUNTIME = "app_runtime" as const;
export const EC2_DB_POSTGRES_ADMIN = "opscrew" as const;
/**
 * What `docker exec` takes before the container for a session of the administrator's on the app's
 * database: the names in OpsCrew's SQL are PostgreSQL's own. A copy of `POSTGRES_SESSION` of
 * `@opscrew/core`, which this package doesn't depend on.
 */
export const EC2_DB_SESSION = "-e PGOPTIONS='-c search_path=pg_catalog -c role=none'";

/** Instance identifier prefix for EC2+EBS databases in `database_instance` output. */
export const EC2_DB_INSTANCE_PREFIX = "ec2-ebs:" as const;

/** Instance identifier prefix for an on-machine EC2+EBS copy container. */
export const EC2_DB_COPY_INSTANCE_PREFIX = "ec2-ebs-copy:" as const;

/** Minimum free host memory (MiB) required before starting a restore/drill copy container on the DB host. */
export const EC2_DB_COPY_MIN_FREE_MEMORY_MB = 384 as const;
/** Hard memory limit (MiB) assigned to the throwaway copy container on the DB host. */
export const EC2_DB_COPY_CONTAINER_MEMORY_MB = 256 as const;
/**
 * The same for MongoDB, whose cache is 256 MiB at the least: with that and what the server, its shell
 * and its tools take besides, a container of 256 MiB would be ended in the middle of a restore.
 */
export const EC2_DB_MONGODB_COPY_MIN_FREE_MEMORY_MB = 896 as const;
export const EC2_DB_MONGODB_COPY_CONTAINER_MEMORY_MB = 768 as const;

/** What a restore/drill copy container of `engine` needs free on the DB host, and may take (MiB). */
export const ec2DbCopyMemoryMb = (engine: "postgres" | "mysql" | "mongodb" | undefined) =>
  engine === "mongodb"
    ? {
        free: EC2_DB_MONGODB_COPY_MIN_FREE_MEMORY_MB,
        limit: EC2_DB_MONGODB_COPY_CONTAINER_MEMORY_MB,
      }
    : { free: EC2_DB_COPY_MIN_FREE_MEMORY_MB, limit: EC2_DB_COPY_CONTAINER_MEMORY_MB };

/** EBS snapshot storage rate ($0.05/GB-month incremental, `us-east-1`, read 2026-12-27). */
export const AWS_EBS_SNAPSHOT_GB_MONTHLY_USD = 0.05 as const;

/** AWS PrivateLink Interface VPC Endpoint monthly rate ($0.01/hr * 730h = $7.30/mo per endpoint/AZ, `us-east-1`, read 2026-12-27). */
export const AWS_INTERFACE_ENDPOINT_MONTHLY_USD = 7.3 as const;

/** EC2 instance types allowed and priced for a dedicated EC2+EBS database host. */
export const EC2_DB_ALLOWED_INSTANCE_TYPES: readonly string[] = [
  "t4g.micro",
  "t4g.small",
  "t4g.medium",
  "t4g.large",
  "t3.micro",
  "t3.small",
  "t3.medium",
  "t3.large",
];

/** The next larger machine of the same kind; `undefined` for the largest, or one not listed. */
export function nextEc2DbInstanceType(type: string): string | undefined {
  const next = EC2_DB_ALLOWED_INSTANCE_TYPES[EC2_DB_ALLOWED_INSTANCE_TYPES.indexOf(type) + 1];
  return next?.split(".")[0] === type.split(".")[0] ? next : undefined;
}

export interface Ec2DbEngineSpec {
  readonly service: AwsEc2EbsDatabaseService;
  readonly engine: "postgres" | "mysql" | "mongodb";
  readonly engineLabel: "PostgreSQL 17" | "MySQL 8.4" | "MariaDB 12.3" | "MongoDB 8.0";
  readonly port: 5432 | 3306 | 27017;
  readonly version: string;
  /** Digest-pinned multi-arch (amd64 + arm64) image matching `packages/iac-templates/src/pins.ts` (read 2026-12-27). */
  readonly image: string;
  /** Login user written to `DATABASE_URL` / `MONGODB_URI` (`app_runtime` non-superuser for PostgreSQL per ADR 0037). */
  readonly appUser: string;
  readonly isMariaDb: boolean;
}

/** Digest-pinned Wave 1 container database definitions matching `packages/iac-templates/src/pins.ts`. */
export const EC2_DB_SPECS: Readonly<Record<AwsEc2EbsDatabaseService, Ec2DbEngineSpec>> = {
  "ec2-ebs-postgres": {
    service: "ec2-ebs-postgres",
    engine: "postgres",
    engineLabel: "PostgreSQL 17",
    port: 5432,
    version: "17",
    image:
      "postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325",
    appUser: EC2_DB_POSTGRES_RUNTIME,
    isMariaDb: false,
  },
  "ec2-ebs-mysql": {
    service: "ec2-ebs-mysql",
    engine: "mysql",
    engineLabel: "MySQL 8.4",
    port: 3306,
    version: "8.4",
    image: "mysql:8.4.13.1@sha256:40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea",
    appUser: "opscrew",
    isMariaDb: false,
  },
  "ec2-ebs-mariadb": {
    service: "ec2-ebs-mariadb",
    engine: "mysql",
    engineLabel: "MariaDB 12.3",
    port: 3306,
    version: "12.3",
    image: "mariadb:12.3.4@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021",
    appUser: "opscrew",
    isMariaDb: true,
  },
  "ec2-ebs-mongodb": {
    service: "ec2-ebs-mongodb",
    engine: "mongodb",
    engineLabel: "MongoDB 8.0",
    port: 27017,
    version: "8.0",
    image: "mongo:8.0.40@sha256:409c6c0c62512e19f2b24460e17d5114ed147d555ef4b782d72c902cb816c81c",
    appUser: "opscrew",
    isMariaDb: false,
  },
};

/** Returns the engine spec for a Wave 1 EC2+EBS database service, or `undefined` otherwise. */
export function ec2DbSpec(service: string | undefined): Ec2DbEngineSpec | undefined {
  if (service === undefined || !isAwsEc2EbsDatabaseService(service)) return undefined;
  return EC2_DB_SPECS[service];
}

/** True when `instance` is an EC2+EBS database or copy identifier (`ec2-ebs:...` or `ec2-ebs-copy:...`). */
export function isEc2DbInstanceId(instance: string): boolean {
  return (
    instance.startsWith(EC2_DB_INSTANCE_PREFIX) || instance.startsWith(EC2_DB_COPY_INSTANCE_PREFIX)
  );
}

/** Parsed EC2+EBS instance identifier (`ec2-ebs:<instanceId>:<volumeId>` or copy form). */
export interface ParsedEc2DbInstance {
  readonly isCopy: boolean;
  readonly instanceId: string;
  readonly volumeId: string;
  readonly copyContainer?: string;
}

/** Parses `ec2-ebs:<instanceId>:<volumeId>` or `ec2-ebs-copy:<instanceId>:<volumeId>:<container>`. */
export function parseEc2DbInstanceId(raw: string): ParsedEc2DbInstance | undefined {
  if (raw.startsWith(EC2_DB_COPY_INSTANCE_PREFIX)) {
    const parts = raw.slice(EC2_DB_COPY_INSTANCE_PREFIX.length).split(":");
    const [instanceId, volumeId, copyContainer] = parts;
    if (!instanceId || !volumeId || !copyContainer) return undefined;
    return { isCopy: true, instanceId, volumeId, copyContainer };
  }
  if (raw.startsWith(EC2_DB_INSTANCE_PREFIX)) {
    const parts = raw.slice(EC2_DB_INSTANCE_PREFIX.length).split(":");
    const [instanceId, volumeId] = parts;
    if (!instanceId || !volumeId) return undefined;
    return { isCopy: false, instanceId, volumeId };
  }
  return undefined;
}

/**
 * Returns the NVMe by-ID device path for an EBS volume ID (`vol-0a1b...` ->
 * `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0a1b...`).
 *
 * Volumes are ALWAYS located and mounted by their EBS volume ID — never by `/dev/xvdf`
 * (which AWS maps to NVMe devices in arbitrary order) and never by filesystem UUID or label
 * (because a restore copy volume carries the exact same filesystem UUID as the live disk).
 */
export function ebsVolumeByIdPath(volumeId: string): string {
  const clean = volumeId.trim().replace(/-/g, "");
  return `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${clean}`;
}

/**
 * Determines the allowed EC2+EBS database placement for `target`, or `undefined` when no viable
 * placement is supported.
 *
 * Wave 1 ships the dedicated private EC2+EBS host behind an existing NAT Gateway (`ecs-fargate` or
 * `ecs-ec2` with `network.natGateway: true` and `pins.noNat !== true`). Co-located placement on
 * `ec2-compose` is deferred to a follow-up PR. A database machine NEVER stands in a public subnet,
 * NEVER gets a public IPv4 address, and SSM Interface Endpoints are NEVER enabled.
 */
export function ec2DbPlacementFor(
  target: Pick<AwsTarget, "compute" | "components"> & { readonly pins?: AwsTarget["pins"] },
): AwsEc2EbsDatabasePlacement | undefined {
  if (
    (target.compute === "ecs-fargate" || target.compute === "ecs-ec2") &&
    awsBehindNat(target) &&
    target.pins?.noNat !== true
  ) {
    return "dedicated";
  }
  return undefined;
}

/** Detailed monthly price breakdown for an EC2+EBS database placement. */
export interface Ec2DbMonthlyPrice {
  readonly monthlyUsd: number;
  readonly highMonthlyUsd: number;
  readonly computeMonthlyUsd: number;
  readonly rootMonthlyUsd: number;
  readonly dataMonthlyUsd: number;
  readonly snapshotLowMonthlyUsd: number;
  readonly snapshotHighMonthlyUsd: number;
  readonly endpointsMonthlyUsd: number;
  readonly publicIpv4MonthlyUsd: number;
}

/**
 * Computes the monthly USD cost of an EC2+EBS container database in `region` (baseline `us-east-1`,
 * verified `2026-12-27`), with VPC endpoints ($0) and public IPv4 ($0) accounted for explicitly.
 */
export function ec2DbMonthlyUsd(input: {
  readonly placement: AwsEc2EbsDatabasePlacement;
  readonly instanceType?: string;
  readonly storageGb?: number;
  readonly region: string;
}): Ec2DbMonthlyPrice {
  const storageGb = input.storageGb ?? EC2_DB_DEFAULT_STORAGE_GB;
  const dataMonthlyUsd = regionalUsd(storageGb * AWS_UNIT_RATES_USD.gp3GbMonthly, input.region);
  const snapshotLowMonthlyUsd = regionalUsd(
    storageGb * 0.25 * AWS_EBS_SNAPSHOT_GB_MONTHLY_USD,
    input.region,
  );
  const snapshotHighMonthlyUsd = regionalUsd(
    storageGb * AWS_EBS_SNAPSHOT_GB_MONTHLY_USD,
    input.region,
  );
  if (input.placement === "colocated") {
    return {
      monthlyUsd: roundUsd(dataMonthlyUsd + snapshotLowMonthlyUsd),
      highMonthlyUsd: roundUsd(dataMonthlyUsd + snapshotHighMonthlyUsd),
      computeMonthlyUsd: 0,
      rootMonthlyUsd: 0,
      dataMonthlyUsd,
      snapshotLowMonthlyUsd,
      snapshotHighMonthlyUsd,
      endpointsMonthlyUsd: 0,
      publicIpv4MonthlyUsd: 0,
    };
  }
  const type = input.instanceType ?? EC2_DB_DEFAULT_INSTANCE_TYPE;
  const computeMonthlyUsd = regionalUsd(ec2InstanceMonthlyUsd(type) ?? 0, input.region);
  const rootMonthlyUsd = regionalUsd(
    EC2_DB_ROOT_VOLUME_GB * AWS_UNIT_RATES_USD.gp3GbMonthly,
    input.region,
  );
  const monthlyUsd = roundUsd(
    computeMonthlyUsd + rootMonthlyUsd + dataMonthlyUsd + snapshotLowMonthlyUsd,
  );
  const highMonthlyUsd = roundUsd(
    computeMonthlyUsd + rootMonthlyUsd + dataMonthlyUsd + snapshotHighMonthlyUsd,
  );
  return {
    monthlyUsd,
    highMonthlyUsd,
    computeMonthlyUsd,
    rootMonthlyUsd,
    dataMonthlyUsd,
    snapshotLowMonthlyUsd,
    snapshotHighMonthlyUsd,
    endpointsMonthlyUsd: 0,
    publicIpv4MonthlyUsd: 0,
  };
}

/** One row in the all-in monthly database price comparison (VPC endpoints and public IPv4 included). */
export interface Ec2DbPriceComparisonRow {
  readonly id:
    | "ec2-ebs-colocated"
    | "ec2-ebs-dedicated-nat"
    | "ec2-ebs-ssm-endpoints-trap"
    | "rds-micro";
  readonly label: string;
  readonly lowMonthlyUsd: number;
  readonly highMonthlyUsd: number;
  readonly endpointsMonthlyUsd: number;
  readonly publicIpv4MonthlyUsd: number;
  readonly offered: boolean;
  readonly viableForCurrentTarget: boolean;
  readonly notes: string;
}

/**
 * Builds the mandatory 4-option all-in monthly price comparison (FR-11407, SC-11402), showing
 * VPC endpoints and public IPv4 explicitly so users see real AWS bills before choosing:
 * 1. Co-located separate encrypted EBS disk on `ec2-compose` (`+$1.60/mo`, `$0` endpoints, `$0` extra IPv4)
 * 2. Dedicated EC2+EBS behind an existing NAT Gateway (`~$8.62–$9.37/mo`, `$0` endpoints, `$0` IPv4)
 * 3. Dedicated EC2+EBS without NAT using SSM Interface Endpoints (`+$14.60–$21.90/mo`, `~$23.22–$31.27/mo` total — cost trap, NEVER offered)
 * 4. Managed RDS `db.t4g.micro` Single-AZ (`$14.00/mo`, automated backups included, `$0` endpoints, `$0` IPv4)
 */
export function ec2DbPriceComparison(input: {
  readonly region: string;
  readonly compute: AwsComputeKind;
  readonly behindNat: boolean;
  readonly storageGb?: number;
  readonly instanceType?: string;
}): {
  readonly rows: readonly Ec2DbPriceComparisonRow[];
  readonly placement?: AwsEc2EbsDatabasePlacement;
  readonly summary: string;
  readonly rdsFallbackReason?: string;
} {
  const storageGb = input.storageGb ?? EC2_DB_DEFAULT_STORAGE_GB;
  const instanceType = input.instanceType ?? EC2_DB_DEFAULT_INSTANCE_TYPE;
  const colocated = ec2DbMonthlyUsd({ placement: "colocated", storageGb, region: input.region });
  const dedicated = ec2DbMonthlyUsd({
    placement: "dedicated",
    instanceType,
    storageGb,
    region: input.region,
  });
  const endpoints2 = regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 2, input.region);
  const endpoints3 = regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 3, input.region);
  const trapLow = roundUsd(dedicated.monthlyUsd + endpoints2);
  const trapHigh = roundUsd(dedicated.highMonthlyUsd + endpoints3);
  const rdsUsd = regionalUsd(
    AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly +
      Math.max(0, storageGb - 20) * AWS_UNIT_RATES_USD.rdsGp3GbMonthly,
    input.region,
  );

  const placement: AwsEc2EbsDatabasePlacement | undefined =
    (input.compute === "ecs-fargate" || input.compute === "ecs-ec2") && input.behindNat
      ? "dedicated"
      : undefined;

  const rows: Ec2DbPriceComparisonRow[] = [
    {
      id: "ec2-ebs-colocated",
      label: `Co-located encrypted EBS data disk on ec2-compose (${storageGb} GiB gp3 — not yet supported)`,
      lowMonthlyUsd: colocated.monthlyUsd,
      highMonthlyUsd: colocated.highMonthlyUsd,
      endpointsMonthlyUsd: 0,
      publicIpv4MonthlyUsd: 0,
      offered: false,
      viableForCurrentTarget: false,
      notes: `+$${colocated.monthlyUsd.toFixed(2)}-$${colocated.highMonthlyUsd.toFixed(2)}/mo (+$${colocated.dataMonthlyUsd.toFixed(2)}/mo ${storageGb} GiB gp3 volume + ~$${colocated.snapshotLowMonthlyUsd.toFixed(2)}-$${colocated.snapshotHighMonthlyUsd.toFixed(2)}/mo DLM snapshots, $0 extra EC2, $0 VPC endpoints, $0 extra public IPv4; planned in a follow-up PR).`,
    },
    {
      id: "ec2-ebs-dedicated-nat",
      label: `Dedicated EC2+EBS behind existing NAT Gateway (${instanceType} + ${storageGb} GiB gp3)`,
      lowMonthlyUsd: dedicated.monthlyUsd,
      highMonthlyUsd: dedicated.highMonthlyUsd,
      endpointsMonthlyUsd: 0,
      publicIpv4MonthlyUsd: 0,
      offered: true,
      viableForCurrentTarget: placement === "dedicated",
      notes: `~$${dedicated.monthlyUsd.toFixed(2)}-$${dedicated.highMonthlyUsd.toFixed(2)}/mo (${instanceType} + 8 GiB root + ${storageGb} GiB gp3 + DLM snapshots, $0 extra VPC endpoints, $0 public IPv4; existing NAT Gateway also bills $0.045/GB processed for outbound traffic such as image pulls and OS packages).`,
    },
    {
      id: "ec2-ebs-ssm-endpoints-trap",
      label:
        "Dedicated EC2+EBS without NAT using SSM Interface Endpoints (cost trap — never offered)",
      lowMonthlyUsd: trapLow,
      highMonthlyUsd: trapHigh,
      endpointsMonthlyUsd: endpoints2,
      publicIpv4MonthlyUsd: 0,
      offered: false,
      viableForCurrentTarget: false,
      notes: `+$${endpoints2.toFixed(2)}-$${endpoints3.toFixed(2)}/mo for 2-3 SSM Interface Endpoints -> ~$${trapLow.toFixed(2)}-$${trapHigh.toFixed(2)}/mo total (costs more than RDS; OpsCrew never enables SSM Interface Endpoints).`,
    },
    {
      id: "rds-micro",
      label: `Managed RDS db.t4g.micro Single-AZ (${storageGb} GiB gp3)`,
      lowMonthlyUsd: rdsUsd,
      highMonthlyUsd: rdsUsd,
      endpointsMonthlyUsd: 0,
      publicIpv4MonthlyUsd: 0,
      offered: true,
      viableForCurrentTarget:
        input.compute === "ec2-compose" ||
        input.compute === "ecs-fargate" ||
        input.compute === "ecs-ec2",
      notes: `$${rdsUsd.toFixed(2)}/mo (${storageGb} GiB gp3, automated backups included, $0 VPC endpoints, $0 public IPv4).`,
    },
  ];

  const rdsFallbackReason =
    placement === undefined
      ? input.compute === "ec2-compose"
        ? `RDS ($${rdsUsd.toFixed(2)}/mo) is offered on ec2-compose because co-located EC2+EBS container databases on ec2-compose are not supported yet, SSM Interface Endpoints for a separate private DB host would add $${endpoints2.toFixed(2)}-$${endpoints3.toFixed(2)}/mo (total ~$${trapLow.toFixed(2)}-$${trapHigh.toFixed(2)}/mo), and OpsCrew never puts a database machine in a public subnet or gives it a public IPv4 address.`
        : `RDS ($${rdsUsd.toFixed(2)}/mo) is offered here because ${input.compute}${input.behindNat ? "" : " has no NAT Gateway"}: SSM Interface Endpoints for a private DB host would add $${endpoints2.toFixed(2)}-$${endpoints3.toFixed(2)}/mo (total ~$${trapLow.toFixed(2)}-$${trapHigh.toFixed(2)}/mo), and OpsCrew never puts a database machine in a public subnet or gives it a public IPv4 address.`
      : undefined;

  const summary = [
    `All-in monthly database price comparison in ${input.region} (VPC endpoints & public IPv4 included, prices as of ${EC2_DB_PRICES_AS_OF}):`,
    ...rows.map((r) => `  - ${r.label}: ${r.notes}`),
    ...(rdsFallbackReason === undefined ? [] : [`  -> ${rdsFallbackReason}`]),
  ].join("\n");

  return {
    rows,
    ...(placement === undefined ? {} : { placement }),
    summary,
    ...(rdsFallbackReason === undefined ? {} : { rdsFallbackReason }),
  };
}

/** Builds a validated `AwsComponentDecision` for an EC2+EBS container database (Waves 1 & 4). */
export function buildEc2DbDecision(input: {
  readonly service: AwsEc2EbsDatabaseService;
  readonly placement: AwsEc2EbsDatabasePlacement;
  readonly region: string;
  readonly storageGb?: number;
  readonly instanceType?: string;
  readonly backupRetentionDays?: number;
}): AwsComponentDecision {
  const spec = EC2_DB_SPECS[input.service];
  const isMongo = spec.engine === "mongodb";
  const storageGb =
    input.storageGb ?? (isMongo ? EC2_DB_MONGODB_DEFAULT_STORAGE_GB : EC2_DB_DEFAULT_STORAGE_GB);
  const instanceType =
    input.instanceType ??
    (isMongo ? EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE : EC2_DB_DEFAULT_INSTANCE_TYPE);
  const backupRetentionDays = input.backupRetentionDays ?? EC2_DB_DEFAULT_RETENTION_DAYS;
  const price = ec2DbMonthlyUsd({
    placement: input.placement,
    instanceType,
    storageGb,
    region: input.region,
  });
  const endpoints2 = regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 2, input.region);
  const endpoints3 = regionalUsd(AWS_INTERFACE_ENDPOINT_MONTHLY_USD * 3, input.region);
  const dedicatedPrice = ec2DbMonthlyUsd({
    placement: "dedicated",
    instanceType,
    storageGb,
    region: input.region,
  });
  const rdsUsd = regionalUsd(
    AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly +
      Math.max(0, storageGb - 20) * AWS_UNIT_RATES_USD.rdsGp3GbMonthly,
    input.region,
  );
  const atlasM10Usd = regionalUsd(ATLAS_TIERS.M10.monthlyUsd, input.region);
  const alternatives: AwsComponentAlternative[] = isMongo
    ? [
        {
          service: "mongodb-atlas-aws",
          monthlyCostUsd: atlasM10Usd,
          whyNot: `Opt-in managed MongoDB Atlas M10 on AWS ($${atlasM10Usd.toFixed(2)}/mo + AWS VPC Peering $0 Atlas fee, or +$${endpoints2.toFixed(2)}/mo for AWS PrivateLink = $${roundUsd(atlasM10Usd + endpoints2).toFixed(2)}/mo; requires a MongoDB Atlas account + OAuth Service Account; use --set database.service=mongodb-atlas-aws).`,
        },
        {
          service: `${input.service}-ssm-endpoints`,
          monthlyCostUsd: roundUsd(dedicatedPrice.monthlyUsd + endpoints2),
          whyNot: `Never offered: SSM Interface Endpoints without NAT add +$${endpoints2.toFixed(2)}-$${endpoints3.toFixed(2)}/mo (~$${roundUsd(dedicatedPrice.monthlyUsd + endpoints2).toFixed(2)}-$${roundUsd(dedicatedPrice.highMonthlyUsd + endpoints3).toFixed(2)}/mo total).`,
        },
      ]
    : [
        {
          service: spec.engine === "postgres" ? "rds-postgres" : "rds-mysql",
          monthlyCostUsd: rdsUsd,
          whyNot: `Managed RDS db.t4g.micro Single-AZ ($${rdsUsd.toFixed(2)}/mo, automated backups included, $0 VPC endpoints, $0 public IPv4).`,
        },
        {
          service: `${input.service}-ssm-endpoints`,
          monthlyCostUsd: roundUsd(dedicatedPrice.monthlyUsd + endpoints2),
          whyNot: `Never offered: SSM Interface Endpoints without NAT add +$${endpoints2.toFixed(2)}-$${endpoints3.toFixed(2)}/mo (~$${roundUsd(dedicatedPrice.monthlyUsd + endpoints2).toFixed(2)}-$${roundUsd(dedicatedPrice.highMonthlyUsd + endpoints3).toFixed(2)}/mo total), wiping out savings over RDS.`,
        },
      ];
  const why =
    input.placement === "colocated"
      ? `${spec.engineLabel} in a container on the ec2-compose host with its own separate encrypted ${storageGb} GiB gp3 EBS data volume (+$${price.monthlyUsd.toFixed(2)}/mo, $0 extra EC2, $0 VPC endpoints, $0 extra public IPv4; daily DLM EBS snapshots).`
      : `${spec.engineLabel} in a container on a dedicated private ${instanceType} EC2 host (no public IPv4, private subnet behind existing NAT Gateway) with a separate encrypted ${storageGb} GiB gp3 EBS volume (~$${price.monthlyUsd.toFixed(2)}-$${price.highMonthlyUsd.toFixed(2)}/mo, $0 extra VPC endpoints; daily DLM EBS snapshots).`;

  return {
    service: input.service,
    why,
    alternatives,
    monthlyCostUsd: price.monthlyUsd,
    config: {
      engine: spec.engine,
      placement: input.placement,
      ...(input.placement === "dedicated" ? { instanceType } : {}),
      storageGb,
      encrypted: true,
      backupRetentionDays,
    },
  };
}
