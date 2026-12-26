/**
 * Deterministic Google Cloud (GCP) managed-services architecture designer (Feature 039, T3902).
 *
 * Maps `ProjectFacts` + `Requirements` onto `lean`, `balanced`, or `production-ha` presets:
 * - Cloud Run v2 default (Direct VPC Egress `PRIVATE_RANGES_ONLY`, zero legacy VPC connector VMs)
 * - Private Cloud SQL (`ipv4_enabled = false`, zero public IPv4 fee)
 * - Memorystore for Valkey (`google_memorystore_instance`, NEVER legacy `google_redis_instance`)
 * - Only what OpsCrew sets up: a message broker is the user's to give (issue #540)
 * - Secret Manager shells ONLY (populated out-of-band)
 */
import type { ManagedCloudAppBucket } from "@opscrew/contracts";
import type {
  GcpComponentDecision,
  GcpComputeKind,
  GcpPins,
  GcpPreset,
  GcpTarget,
  ProjectFacts,
  Requirements,
} from "@opscrew/plan-schema";
import { gcpCacheMonthlyUsd, gcpDatabaseMonthlyUsd, requireGcpAppServices } from "./app-services";
import { gcpBucketDecision } from "./file-access";
import {
  estimateGcpMonthlyCost,
  GCP_UNIT_RATES_USD,
  gcpComputeMonthlyUsd,
  gcpRegionFor,
  regionalUsd,
} from "./pricing";
import { StandaloneGcpTargetSchema } from "./schema";

export interface DesignGcpInput {
  readonly facts: ProjectFacts;
  readonly requirements: Requirements;
  readonly preset?: GcpPreset;
  readonly pins?: Partial<GcpPins>;
  /** The bucket to make for the app's files, and let it into (feature 109). Absent: none. */
  readonly appBucket?: ManagedCloudAppBucket;
}

export interface DesignGcpResult {
  readonly target: GcpTarget;
  readonly totalMonthlyUsd: number;
  readonly warnings: readonly string[];
}

export function defaultGcpPreset(requirements: Requirements): GcpPreset {
  if (requirements.uptime === "high" || requirements.expectedMonthlyUsers === ">100k") {
    return "production-ha";
  }
  if (
    requirements.uptime === "best-effort" ||
    requirements.expectedMonthlyUsers === "<1k" ||
    requirements.budgetMonthly.amount <= 45
  ) {
    return "lean";
  }
  return "balanced";
}

function hasService(facts: ProjectFacts, ...kinds: readonly string[]): boolean {
  const detected = facts.services ?? [];
  return detected.some((s) => kinds.includes(s.kind));
}

function selectCompute(
  preset: GcpPreset,
  region: string,
): {
  kind: GcpComputeKind;
  decision: GcpComponentDecision;
} {
  if (preset === "lean") {
    return {
      kind: "cloud-run",
      decision: {
        service: "cloud-run",
        why: "Cloud Run v2 scales to zero with a free monthly allowance (180k vCPU-s, 360k GiB-s, 2M req) and built-in *.run.app HTTPS.",
        alternatives: [
          {
            service: "compute-engine",
            monthlyCostUsd: gcpComputeMonthlyUsd("compute-engine", {}, region),
            whyNot: "Fixed VM + external IPv4 billing and manual OS/Docker patching.",
          },
        ],
        monthlyCostUsd: regionalUsd(GCP_UNIT_RATES_USD.cloudRunLeanMonthly, region),
        config: { minInstances: 0, maxInstances: 4, cpu: 1, memoryMb: 512 },
      },
    };
  }
  if (preset === "balanced") {
    return {
      kind: "cloud-run",
      decision: {
        service: "cloud-run",
        why: "Cloud Run v2 with 1 always-warm instance eliminates cold starts while auto-scaling seamlessly.",
        alternatives: [
          {
            service: "compute-engine",
            monthlyCostUsd: gcpComputeMonthlyUsd("compute-engine", {}, region),
            whyNot: "Requires manual zero-downtime rollout and OS maintenance.",
          },
        ],
        monthlyCostUsd: regionalUsd(GCP_UNIT_RATES_USD.cloudRunBalancedMonthly, region),
        config: { minInstances: 1, maxInstances: 8, cpu: 1, memoryMb: 512 },
      },
    };
  }
  return {
    kind: "cloud-run",
    decision: {
      service: "cloud-run",
      why: "Cloud Run v2 with 2+ warm instances for high availability.",
      alternatives: [],
      monthlyCostUsd: regionalUsd(GCP_UNIT_RATES_USD.cloudRunHaMonthly, region),
      config: { minInstances: 2, maxInstances: 16, cpu: 1, memoryMb: 1024 },
    },
  };
}

export function designGcpTarget(input: DesignGcpInput): DesignGcpResult {
  const preset = input.preset ?? defaultGcpPreset(input.requirements);
  const pins: GcpPins = { ...(input.pins ?? {}) };
  const region = pins.region ?? gcpRegionFor(input.requirements.region ?? "us-east").id;
  const compute = selectCompute(preset, region);

  const components: Record<string, GcpComponentDecision> = {
    compute: compute.decision,
    network: {
      service: "direct-vpc-egress",
      why: "Cloud Run Direct VPC Egress (PRIVATE_RANGES_ONLY) avoids legacy Serverless VPC Access Connector VMs (~$14-18/mo) and Cloud NAT fees.",
      alternatives: [
        {
          service: "serverless-vpc-connector",
          monthlyCostUsd: regionalUsd(16, region),
          whyNot:
            "Legacy 2x e2-micro always-on VMs; blocked by OpsCrew's noLegacyVpcConnector guardrail.",
        },
      ],
      monthlyCostUsd: 0,
      config: { cloudNat: false, directVpcEgress: true },
    },
    secrets: {
      service: "secret-manager",
      why: "Google Secret Manager (6 free active secret versions/mo); secret values populated out-of-band (never in .tfstate).",
      alternatives: [],
      monthlyCostUsd: regionalUsd(GCP_UNIT_RATES_USD.secretManagerMonthly, region),
      config: { outOfBandValues: true },
    },
    observability: {
      service: "cloud-logging",
      why: "Cloud Logging keeps the app's logs for 30 days, Google's default.",
      alternatives: [],
      monthlyCostUsd: regionalUsd(GCP_UNIT_RATES_USD.cloudLoggingMonthly, region),
      config: { retentionDays: 30 },
    },
  };

  const wantsPostgres = hasService(input.facts, "postgres", "supabase");
  const wantsMysql = !wantsPostgres && hasService(input.facts, "mysql", "mariadb");
  if ((wantsPostgres || wantsMysql) && pins.existingDb === undefined) {
    const ha = preset === "production-ha";
    const config = {
      tier: preset === "lean" ? "db-f1-micro" : "db-custom-1-3840",
      regionalHa: ha,
      backupRetentionDays: ha ? 30 : 7,
      diskGb: 10,
    };
    components.database = {
      service: wantsPostgres ? "cloud-sql-postgres" : "cloud-sql-mysql",
      why:
        preset === "lean"
          ? "Private Cloud SQL (ipv4_enabled=false) with daily automated backups."
          : ha
            ? "Regional HA Cloud SQL dedicated-core instance with private VPC IP, PITR, and automated backups."
            : "Dedicated-core private Cloud SQL instance (ipv4_enabled=false) with SLA and automated daily backups.",
      alternatives: [],
      monthlyCostUsd: gcpDatabaseMonthlyUsd(config, region),
      config,
    };
  }

  const queued = hasService(input.facts, "queue");
  if (hasService(input.facts, "redis") || queued) {
    const ha = preset === "production-ha";
    const config = {
      nodeType: ha ? "STANDARD_SMALL" : "SHARED_CORE_NANO",
      replicaCount: ha ? 1 : 0,
      ...(queued ? { maxmemoryPolicy: "noeviction" } : {}),
    };
    components.cache = {
      service: "memorystore-valkey",
      why: queued
        ? "Memorystore for Valkey on the app's private network, with `maxmemory-policy: noeviction` so queued background jobs are never dropped."
        : "Memorystore for Valkey on the app's private network.",
      alternatives: [
        {
          service: "memorystore-redis",
          monthlyCostUsd: regionalUsd(20, region),
          whyNot: "Legacy Redis SKU; blocked by OpsCrew's noLegacyRedis guardrail.",
        },
      ],
      monthlyCostUsd: gcpCacheMonthlyUsd(config, region),
      config,
    };
  }

  if (input.appBucket !== undefined) {
    components.storage = gcpBucketDecision(input.appBucket, region);
  }

  const notMade: string[] = [];
  if (hasService(input.facts, "amqp")) {
    notMade.push(
      "The app uses a message broker (AMQP), which OpsCrew doesn't set up on Google Cloud. Give the app the address of one you have, as one of its variables.",
    );
  }

  const hasCustomDomain = Boolean(input.requirements.domain?.trim());
  const wantsAlb =
    compute.kind === "cloud-run" &&
    pins.noGlobalAlb !== true &&
    preset !== "lean" &&
    hasCustomDomain;
  if (wantsAlb) {
    components.edge = {
      service: "global-alb-cloud-cdn",
      why: "Global External Application Load Balancer + Certificate Manager DNS-01 TLS + Cloud CDN (production custom-domain pattern for Cloud Run).",
      alternatives: [
        {
          service: "cloud-run-default-tls",
          monthlyCostUsd: 0,
          whyNot: "Uses *.run.app only (direct Cloud Run domain mapping is preview-only).",
        },
      ],
      monthlyCostUsd: regionalUsd(GCP_UNIT_RATES_USD.globalAlbMonthly, region),
      config: { globalAlb: true, cloudCdn: true },
    };
  } else {
    components.edge = {
      service: "cloud-run-default-tls",
      why: "Free built-in *.run.app HTTPS avoids the ~$18/mo Global External ALB base fee.",
      alternatives: [
        {
          service: "global-alb-cloud-cdn",
          monthlyCostUsd: regionalUsd(GCP_UNIT_RATES_USD.globalAlbMonthly, region),
          whyNot:
            "Adds ~$18/mo fixed base fee; enable on balanced/production-ha for production custom domains.",
        },
      ],
      monthlyCostUsd: 0,
      config: { globalAlb: false, cloudCdn: false },
    };
  }

  const target: GcpTarget = StandaloneGcpTargetSchema.parse({
    provider: "gcp",
    mode: "gcp-managed",
    region,
    preset,
    compute: compute.kind,
    components,
    pins,
    observability: { logsRetentionDays: 30, cloudTrace: false, alerts: false },
  });
  requireGcpAppServices(target);

  const estimate = estimateGcpMonthlyCost(target);
  return {
    target,
    totalMonthlyUsd: estimate.totalMonthlyUsd,
    warnings: [...notMade, ...estimate.warnings],
  };
}
