/**
 * Amazon Aurora Serverless v2 (PostgreSQL and MySQL) facts, dated `us-east-1` pricing catalog,
 * `0 ACU` auto-pause warnings, and design decision builder (Feature 114, Wave 3, D3).
 *
 * Official sources verified 2026-12-27 (`specs/114-aws-services/research.md` R2):
 * - Aurora Standard (`storage_type = "aurora"`): `$0.12/ACU-hr`, `$0.10/GB-mo`, `$0.20/1M I/Os`
 * - Aurora I/O-Optimized (`storage_type = "aurora-iopt1"`): `$0.16/ACU-hr`, `$0.225/GB-mo`, `$0` I/O
 * - Excess backup storage: `$0.021/GB-mo` (both modes; free up to 100% of cluster storage)
 * - Auto-pause (`min_capacity = 0`): PG `16.3+` / `15.7+` / `14.12+` / `13.15+` / `17.x`;
 *   MySQL `3.08.0+`; `seconds_until_auto_pause` in `300..86400` (default `300`).
 */
import {
  type AwsAuroraDatabaseService,
  type AwsAuroraStorageType,
  type AwsComponentAlternative,
  type AwsComponentDecision,
  type AwsPreset,
  type AwsTarget,
  isAuroraZeroAcuVersionSupported,
  isAwsAuroraDatabaseService,
} from "@opscrew/plan-schema";
import { AWS_UNIT_RATES_USD, regionalUsd, roundUsd } from "./pricing";

/** Date the Aurora Serverless v2 rates and version floors were verified against AWS official docs/JSON. */
export const AURORA_PRICES_AS_OF = "2026-12-27" as const;

/** Prefix of `database_instance` output for Aurora Serverless v2 clusters (`aurora:<clusterId>`). */
export const AURORA_INSTANCE_PREFIX = "aurora:" as const;

/** Default ACU and retention settings. */
export const AURORA_DEFAULT_MIN_ACU = 0 as const;
export const AURORA_DEFAULT_PROD_MIN_ACU = 0.5 as const;
export const AURORA_DEFAULT_MAX_ACU = 4 as const;
export const AURORA_DEFAULT_PROD_MAX_ACU = 8 as const;
export const AURORA_DEFAULT_AUTO_PAUSE_SECONDS = 300 as const;
export const AURORA_DEFAULT_RETENTION_DAYS = 7 as const;
export const AURORA_DEFAULT_STORAGE_GB = 10 as const;
/** Assumed active hours per day when estimating a `0 ACU` auto-pause idle-day monthly floor. */
export const AURORA_IDLE_DAY_ACTIVE_HOURS = 2 as const;

/** ADR 0037 fixed login names for Aurora PostgreSQL Serverless v2. */
export const AURORA_POSTGRES_MASTER_USER = "opscrew" as const;
export const AURORA_POSTGRES_OWNER_USER = "app_owner" as const;
export const AURORA_POSTGRES_RUNTIME_USER = "app_runtime" as const;

/** Aurora Serverless v2 unit rates in `us-east-1` (verified 2026-12-27). */
export const AURORA_RATES_USD = {
  standard: {
    acuHourly: 0.12,
    storageGbMonthly: 0.1,
    ioPerMillion: 0.2,
    backupExcessGbMonthly: 0.021,
  },
  "aurora-iopt1": {
    acuHourly: 0.16,
    storageGbMonthly: 0.225,
    ioPerMillion: 0,
    backupExcessGbMonthly: 0.021,
  },
} as const;

/** Engine specification for each supported Aurora Serverless v2 service. */
export interface AuroraEngineSpec {
  readonly service: AwsAuroraDatabaseService;
  readonly engine: "postgres" | "mysql";
  /** AWS RDS/Aurora API & Terraform `engine` attribute. */
  readonly awsEngine: "aurora-postgresql" | "aurora-mysql";
  /** Default engine version satisfying AWS's `0 ACU` auto-pause floor (verified 2026-12-27). */
  readonly defaultVersion: string;
  readonly port: 5432 | 3306;
  readonly masterUser: string;
  /** Login wired into the app's `DATABASE_URL` (ADR 0037 `app_runtime` for PostgreSQL). */
  readonly appUser: string;
  readonly tlsParameterName: "rds.force_ssl" | "require_secure_transport";
  readonly tlsParameterValue: "1" | "ON";
}

export const AURORA_SPECS: Readonly<Record<AwsAuroraDatabaseService, AuroraEngineSpec>> = {
  "aurora-postgres-serverless-v2": {
    service: "aurora-postgres-serverless-v2",
    engine: "postgres",
    awsEngine: "aurora-postgresql",
    defaultVersion: "16.6",
    port: 5432,
    masterUser: AURORA_POSTGRES_MASTER_USER,
    appUser: AURORA_POSTGRES_RUNTIME_USER,
    tlsParameterName: "rds.force_ssl",
    tlsParameterValue: "1",
  },
  "aurora-mysql-serverless-v2": {
    service: "aurora-mysql-serverless-v2",
    engine: "mysql",
    awsEngine: "aurora-mysql",
    defaultVersion: "8.0.mysql_aurora.3.08.1",
    port: 3306,
    masterUser: AURORA_POSTGRES_MASTER_USER,
    appUser: AURORA_POSTGRES_MASTER_USER,
    tlsParameterName: "require_secure_transport",
    tlsParameterValue: "ON",
  },
};

/** Returns the {@link AuroraEngineSpec} when `service` is an Aurora Serverless v2 service. */
export function auroraSpec(service: string | undefined): AuroraEngineSpec | undefined {
  if (service === undefined || !isAwsAuroraDatabaseService(service)) return undefined;
  return AURORA_SPECS[service];
}

/** True when a `database_instance` output identifies an Aurora Serverless v2 cluster (`aurora:<id>`). */
export function isAuroraInstanceId(instance: string): boolean {
  return (
    instance.startsWith(AURORA_INSTANCE_PREFIX) && instance.length > AURORA_INSTANCE_PREFIX.length
  );
}

/** Extracts the Aurora DB cluster identifier from `aurora:<clusterId>`, or returns `undefined`. */
export function parseAuroraInstanceId(instance: string): string | undefined {
  if (!isAuroraInstanceId(instance)) return undefined;
  return instance.slice(AURORA_INSTANCE_PREFIX.length);
}

/** Derives the AWS `aws_rds_cluster_parameter_group` family for `service` and `engineVersion`. */
export function auroraParameterGroupFamily(
  service: AwsAuroraDatabaseService,
  engineVersion: string,
): string {
  if (service === "aurora-mysql-serverless-v2") {
    return "aurora-mysql8.0";
  }
  const major = /^(\d+)/.exec(engineVersion.trim())?.[1] ?? "16";
  return `aurora-postgresql${major}`;
}

/** Normalized Aurora Serverless v2 configuration read from `target.components.database`. */
export interface AwsAuroraConfig {
  readonly service: AwsAuroraDatabaseService;
  readonly spec: AuroraEngineSpec;
  readonly engineVersion: string;
  readonly minAcu: number;
  readonly maxAcu: number;
  readonly secondsUntilAutoPause: number;
  readonly storageType: AwsAuroraStorageType;
  readonly storageGb: number;
  readonly backupRetentionDays: number;
  readonly multiAz: boolean;
}

/** Extracts normalized Aurora configuration from `target`, or `undefined` when not Aurora. */
export function auroraConfig(
  target: Pick<AwsTarget, "components"> & Partial<Pick<AwsTarget, "preset">>,
): AwsAuroraConfig | undefined {
  const db = target.components.database;
  if (db === undefined || !isAwsAuroraDatabaseService(db.service)) return undefined;
  const spec = AURORA_SPECS[db.service];
  const cfg = db.config;
  const isProdHa = target.preset === "production-ha";
  const multiAz = typeof cfg.multiAz === "boolean" ? cfg.multiAz : isProdHa;
  const minAcu =
    typeof cfg.minAcu === "number"
      ? cfg.minAcu
      : isProdHa
        ? AURORA_DEFAULT_PROD_MIN_ACU
        : AURORA_DEFAULT_MIN_ACU;
  const defaultMax = isProdHa ? AURORA_DEFAULT_PROD_MAX_ACU : AURORA_DEFAULT_MAX_ACU;
  const maxAcu = typeof cfg.maxAcu === "number" ? cfg.maxAcu : Math.max(defaultMax, minAcu || 0.5);
  const secondsUntilAutoPause =
    typeof cfg.secondsUntilAutoPause === "number" && Number.isInteger(cfg.secondsUntilAutoPause)
      ? cfg.secondsUntilAutoPause
      : AURORA_DEFAULT_AUTO_PAUSE_SECONDS;
  const storageType: AwsAuroraStorageType =
    cfg.storageType === "aurora-iopt1" ? "aurora-iopt1" : "standard";
  const storageGb =
    typeof cfg.storageGb === "number" && Number.isInteger(cfg.storageGb) && cfg.storageGb >= 10
      ? cfg.storageGb
      : AURORA_DEFAULT_STORAGE_GB;
  const backupRetentionDays =
    typeof cfg.backupRetentionDays === "number" &&
    Number.isInteger(cfg.backupRetentionDays) &&
    cfg.backupRetentionDays >= 1 &&
    cfg.backupRetentionDays <= 35
      ? cfg.backupRetentionDays
      : AURORA_DEFAULT_RETENTION_DAYS;
  const engineVersion =
    typeof cfg.engineVersion === "string" && cfg.engineVersion.trim() !== ""
      ? cfg.engineVersion.trim()
      : spec.defaultVersion;
  return {
    service: db.service,
    spec,
    engineVersion,
    minAcu,
    maxAcu,
    secondsUntilAutoPause,
    storageType,
    storageGb,
    backupRetentionDays,
    multiAz,
  };
}

/** Itemized monthly USD estimate for an Aurora Serverless v2 cluster. */
export interface AuroraMonthlyPrice {
  readonly monthlyUsd: number;
  readonly idleDayMonthlyUsd: number;
  readonly alwaysOnFloorMonthlyUsd: number;
  readonly computeMonthlyUsd: number;
  readonly storageMonthlyUsd: number;
  readonly acuHourlyUsd: number;
  readonly storageGbMonthlyUsd: number;
  readonly ioPerMillionUsd: number;
}

/**
 * Computes monthly USD estimates for Aurora Serverless v2 (`us-east-1` baseline scaled by region):
 * - When `minAcu === 0`, `monthlyUsd` uses the intermittent idle-day model (`0.5 ACU` active
 *   `activeHoursPerDay` h/day for 30 days + cluster storage) AND reports `alwaysOnFloorMonthlyUsd`
 *   (`0.5 ACU` × 730 h + storage) so the user sees what happens if auto-pause is blocked.
 * - When `minAcu >= 0.5`, `monthlyUsd` is the continuous floor (`minAcu` × 730 h × instances +
 *   cluster storage).
 */
export function auroraMonthlyUsd(input: {
  readonly storageType: AwsAuroraStorageType;
  readonly minAcu: number;
  readonly storageGb?: number;
  readonly multiAz?: boolean;
  readonly activeHoursPerDay?: number;
  readonly region: string;
}): AuroraMonthlyPrice {
  const rates = AURORA_RATES_USD[input.storageType];
  const storageGb = input.storageGb ?? AURORA_DEFAULT_STORAGE_GB;
  const activeHours = input.activeHoursPerDay ?? AURORA_IDLE_DAY_ACTIVE_HOURS;
  const instances = input.multiAz === true ? 2 : 1;

  const storageBase = storageGb * rates.storageGbMonthly;
  const idleComputeBase = 0.5 * activeHours * 30 * rates.acuHourly * instances;
  const alwaysOnAcu = Math.max(0.5, input.minAcu);
  const alwaysOnComputeBase = alwaysOnAcu * 730 * rates.acuHourly * instances;

  const computeBase = input.minAcu === 0 ? idleComputeBase : alwaysOnComputeBase;
  const computeMonthlyUsd = regionalUsd(computeBase, input.region);
  const storageMonthlyUsd = regionalUsd(storageBase, input.region);
  const idleDayMonthlyUsd = regionalUsd(idleComputeBase + storageBase, input.region);
  const alwaysOnFloorMonthlyUsd = regionalUsd(alwaysOnComputeBase + storageBase, input.region);
  const monthlyUsd = regionalUsd(computeBase + storageBase, input.region);

  return {
    monthlyUsd,
    idleDayMonthlyUsd,
    alwaysOnFloorMonthlyUsd,
    computeMonthlyUsd,
    storageMonthlyUsd,
    acuHourlyUsd: rates.acuHourly,
    storageGbMonthlyUsd: rates.storageGbMonthly,
    ioPerMillionUsd: rates.ioPerMillion,
  };
}

/**
 * Plain-English side-by-side price comparison contrasting Aurora Standard vs Aurora I/O-Optimized
 * for both `0 ACU` idle-day and `0.5 ACU` always-on floors against RDS `db.t4g.micro` ($14.00/mo).
 */
export function auroraPriceComparison(input: {
  readonly region: string;
  readonly engine: "postgres" | "mysql";
  readonly storageGb?: number;
}): {
  readonly standardIdleUsd: number;
  readonly standardAlwaysOnUsd: number;
  readonly ioOptIdleUsd: number;
  readonly ioOptAlwaysOnUsd: number;
  readonly rdsMicroUsd: number;
  readonly summary: string;
} {
  const storageGb = input.storageGb ?? AURORA_DEFAULT_STORAGE_GB;
  const std = auroraMonthlyUsd({
    storageType: "standard",
    minAcu: 0,
    storageGb,
    region: input.region,
  });
  const ioOpt = auroraMonthlyUsd({
    storageType: "aurora-iopt1",
    minAcu: 0,
    storageGb,
    region: input.region,
  });
  const rdsMicroUsd = regionalUsd(AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly, input.region);
  const svc =
    input.engine === "postgres" ? "aurora-postgres-serverless-v2" : "aurora-mysql-serverless-v2";
  const summary = [
    `Aurora Serverless v2 comparison (${input.region}, ${storageGb} GB data, prices checked ${AURORA_PRICES_AS_OF}; opt-in via \`--set database.service=${svc}\`):`,
    `  1. Aurora Standard ($0.12/ACU-hr, $0.10/GB-mo, $0.20/1M I/O): ~$${std.idleDayMonthlyUsd.toFixed(2)}/mo at 0 ACU auto-pause (active 2 h/day at 0.5 ACU) vs ~$${std.alwaysOnFloorMonthlyUsd.toFixed(2)}/mo + I/O always-on at 0.5 ACU.`,
    `  2. Aurora I/O-Optimized (--set database.storageType=aurora-iopt1: $0.16/ACU-hr, $0.225/GB-mo, $0 I/O): ~$${ioOpt.idleDayMonthlyUsd.toFixed(2)}/mo at 0 ACU auto-pause (active 2 h/day) vs ~$${ioOpt.alwaysOnFloorMonthlyUsd.toFixed(2)}/mo always-on at 0.5 ACU.`,
    `  3. Managed RDS db.t4g.micro Single-AZ: $${rdsMicroUsd.toFixed(2)}/mo (20 GiB gp3 + automated backups) — cheaper than always-on 0.5 ACU for steady small apps.`,
  ].join("\n");
  return {
    standardIdleUsd: std.idleDayMonthlyUsd,
    standardAlwaysOnUsd: std.alwaysOnFloorMonthlyUsd,
    ioOptIdleUsd: ioOpt.idleDayMonthlyUsd,
    ioOptAlwaysOnUsd: ioOpt.alwaysOnFloorMonthlyUsd,
    rdsMicroUsd,
    summary,
  };
}

/**
 * Explicit plain-English warnings required whenever Aurora Serverless v2 is configured with
 * `minAcu === 0` (FR-11416, research R2.1).
 */
export function auroraZeroAcuWarnings(
  service: AwsAuroraDatabaseService,
  secondsUntilAutoPause: number = AURORA_DEFAULT_AUTO_PAUSE_SECONDS,
): readonly string[] {
  const scheduler =
    service === "aurora-postgres-serverless-v2" ? "pg_cron" : "MySQL Event Scheduler";
  const replication =
    service === "aurora-postgres-serverless-v2" ? "logical replication" : "binlog replication";
  return [
    `Aurora Serverless v2 auto-pause (0 ACU after ${secondsUntilAutoPause}s idle): resuming from pause takes ~15 seconds normally and >30 seconds after >24 hours in deep sleep. Configure your database client with connectTimeout > 15s and connection retries (e.g., 3 retries).`,
    `Aurora 0 ACU silent auto-pause blockers (AWS emits no error — the cluster simply never pauses and bills ~$43.80/mo Standard or ~$58.40/mo I/O-Optimized at 0.5 ACU): open idle connection pools, frequent DB health checks hitting the database, RDS Proxy, ${replication}, Aurora Global Database, Zero-ETL integrations, and Babelfish.`,
    `Aurora 0 ACU scheduled jobs: ${scheduler} jobs do not wake a paused writer and are skipped (not queued) while paused at 0 ACU.`,
  ];
}

/** Builds a complete `AwsComponentDecision` for `aurora-postgres-serverless-v2` or `aurora-mysql-serverless-v2`. */
export function buildAuroraDecision(input: {
  readonly service: AwsAuroraDatabaseService;
  readonly region: string;
  readonly preset?: AwsPreset;
  readonly minAcu?: number;
  readonly maxAcu?: number;
  readonly secondsUntilAutoPause?: number;
  readonly storageType?: AwsAuroraStorageType;
  readonly storageGb?: number;
  readonly backupRetentionDays?: number;
  readonly multiAz?: boolean;
  readonly engineVersion?: string;
}): AwsComponentDecision {
  const spec = AURORA_SPECS[input.service];
  const isProdHa = input.preset === "production-ha";
  const multiAz = input.multiAz ?? isProdHa;
  const minAcu = input.minAcu ?? (isProdHa ? AURORA_DEFAULT_PROD_MIN_ACU : AURORA_DEFAULT_MIN_ACU);
  const maxAcu =
    input.maxAcu ??
    Math.max(isProdHa ? AURORA_DEFAULT_PROD_MAX_ACU : AURORA_DEFAULT_MAX_ACU, minAcu || 0.5);
  const secondsUntilAutoPause = input.secondsUntilAutoPause ?? AURORA_DEFAULT_AUTO_PAUSE_SECONDS;
  const storageType: AwsAuroraStorageType = input.storageType ?? "standard";
  const storageGb = input.storageGb ?? AURORA_DEFAULT_STORAGE_GB;
  const backupRetentionDays = input.backupRetentionDays ?? AURORA_DEFAULT_RETENTION_DAYS;
  const engineVersion = input.engineVersion ?? spec.defaultVersion;

  const price = auroraMonthlyUsd({
    storageType,
    minAcu,
    storageGb,
    multiAz,
    region: input.region,
  });
  const otherStorage: AwsAuroraStorageType =
    storageType === "standard" ? "aurora-iopt1" : "standard";
  const otherPrice = auroraMonthlyUsd({
    storageType: otherStorage,
    minAcu,
    storageGb,
    multiAz,
    region: input.region,
  });
  const rdsMicroUsd = regionalUsd(
    AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly * (multiAz ? 2 : 1),
    input.region,
  );
  const storageLabel =
    storageType === "aurora-iopt1"
      ? "Aurora I/O-Optimized ($0.16/ACU-hr, $0.225/GB-mo, $0 I/O)"
      : "Aurora Standard ($0.12/ACU-hr, $0.10/GB-mo, $0.20/1M I/O)";
  const capacityNote =
    minAcu === 0
      ? `0–${maxAcu} ACU with auto-pause after ${secondsUntilAutoPause}s (~$${price.idleDayMonthlyUsd.toFixed(2)}/mo active 2 h/day; ~$${price.alwaysOnFloorMonthlyUsd.toFixed(2)}/mo if kept awake at 0.5 ACU)`
      : `${minAcu}–${maxAcu} ACU always-on floor (~$${price.monthlyUsd.toFixed(2)}/mo)`;

  const alternatives: AwsComponentAlternative[] = [
    {
      service: `${input.service} (${otherStorage})`,
      monthlyCostUsd: roundUsd(otherPrice.monthlyUsd),
      whyNot:
        otherStorage === "aurora-iopt1"
          ? `Aurora I/O-Optimized ($0.16/ACU-hr, $0.225/GB-mo, $0 I/O; ~$${otherPrice.idleDayMonthlyUsd.toFixed(2)}/mo at 0 ACU idle-day or ~$${otherPrice.alwaysOnFloorMonthlyUsd.toFixed(2)}/mo always-on 0.5 ACU) — switch via \`--set database.storageType=aurora-iopt1\` if I/O exceeds ~25% of DB spend.`
          : `Aurora Standard ($0.12/ACU-hr, $0.10/GB-mo, $0.20/1M I/O; ~$${otherPrice.idleDayMonthlyUsd.toFixed(2)}/mo at 0 ACU idle-day or ~$${otherPrice.alwaysOnFloorMonthlyUsd.toFixed(2)}/mo always-on 0.5 ACU) — switch via \`--set database.storageType=standard\`.`,
    },
    {
      service: spec.engine === "postgres" ? "rds-postgres" : "rds-mysql",
      monthlyCostUsd: rdsMicroUsd,
      whyNot: `Managed RDS db.t4g.micro ($${rdsMicroUsd.toFixed(2)}/mo) is cheaper than always-on 0.5 ACU ($${price.alwaysOnFloorMonthlyUsd.toFixed(2)}/mo) for steady small workloads.`,
    },
  ];

  // L1: Reject an explicit engineVersion that cannot run 0 ACU auto-pause instead of silently swapping it.
  if (minAcu === 0 && !isAuroraZeroAcuVersionSupported(input.service, engineVersion)) {
    const floor =
      input.service === "aurora-postgres-serverless-v2"
        ? "16.3+, 15.7+, 14.12+, 13.15+, or 17.x"
        : "3.08.0+ (e.g. 8.0.mysql_aurora.3.08.1)";
    throw new Error(
      `Aurora engineVersion "${engineVersion}" does not support 0 ACU auto-pause on ${input.service} (requires ${floor}). Choose a supported engine version or set minAcu >= 0.5.`,
    );
  }

  return {
    service: input.service,
    why: `Amazon Aurora Serverless v2 (${spec.awsEngine} ${engineVersion}, ${storageLabel}, ${capacityNote}${multiAz ? ", Multi-AZ writer + reader" : ", single writer"}) with TLS enforced via cluster parameter group and out-of-band password setup.`,
    alternatives,
    monthlyCostUsd: roundUsd(price.monthlyUsd),
    config: {
      engine: spec.engine,
      engineVersion,
      minAcu,
      maxAcu,
      ...(minAcu === 0 ? { secondsUntilAutoPause } : {}),
      storageType,
      storageGb,
      multiAz,
      encrypted: true,
      backupRetentionDays,
    },
  };
}
