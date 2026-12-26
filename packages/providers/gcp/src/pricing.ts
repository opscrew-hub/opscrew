/**
 * Google Cloud (GCP) region catalog and static monthly pricing estimator (Feature 039, T3902).
 *
 * Baselines reflect `us-central1` estimates from `specs/039-google-cloud/research.md` adjusted by
 * region multiplier, explicitly surfacing GCP cost traps (Global External ALB ~$18/mo, Cloud NAT,
 * legacy Serverless VPC Access Connectors, and Cloud SQL dedicated-core jump).
 */
import type {
  ManagedCloudCostLine,
  ManagedCloudRegion,
  ManagedCloudServerSizes,
} from "@opscrew/contracts";
import type { GcpTarget } from "@opscrew/plan-schema";
import { gcpContainerSize } from "./sizes";

export const GCP_PRICES_AS_OF = "2026-11-27";

export const GCP_REGIONS: readonly ManagedCloudRegion[] = [
  { id: "us-central1", label: "Iowa (us-central1)", geography: "us-east", priceMultiplier: 1.0 },
  { id: "us-west1", label: "Oregon (us-west1)", geography: "us-west", priceMultiplier: 1.0 },
  {
    id: "europe-west1",
    label: "Belgium (europe-west1)",
    geography: "eu-central",
    priceMultiplier: 1.08,
  },
  {
    id: "europe-north1",
    label: "Finland (europe-north1)",
    geography: "eu-north",
    priceMultiplier: 1.06,
  },
  {
    id: "asia-southeast1",
    label: "Singapore (asia-southeast1)",
    geography: "ap-southeast",
    priceMultiplier: 1.1,
  },
];

export const GCP_UNIT_RATES_USD = {
  cloudRunLeanMonthly: 5,
  cloudRunBalancedMonthly: 22,
  /** Two warm instances. */
  cloudRunHaMonthly: 46,
  /** A server's 30 GB disk ($1.20) and its public IPv4 address ($3.65). */
  computeEngineDiskAndAddressMonthly: 4.85,
  cloudSqlMicroMonthly: 11,
  cloudSqlDedicatedSingleMonthly: 52,
  /** Each GB of a database's SSD over the 10 that its price has; a standby has them too. */
  cloudSqlDiskGbMonthly: 0.17,
  /** One node; each replica is one more. */
  memorystoreValkeyNanoMonthly: 23,
  memorystoreValkeySmallMonthly: 104,
  secretManagerMonthly: 0.5,
  cloudLoggingMonthly: 1,
  globalAlbMonthly: 18,
  /** Cloud Storage's Standard class in one region, its requests, and traffic to the internet. */
  storageGbMonthly: 0.02,
  storagePerThousandWrites: 0.005,
  storagePerThousandReads: 0.0004,
  egressPerGb: 0.12,
  cloudNatMonthly: 32,
  /** A worker pool's CPU and GB of memory, a second: https://cloud.google.com/run/pricing */
  workerCpuSecond: 0.000011244,
  workerGbSecond: 0.000001235,
  /** A job's, while a run of it lasts. */
  jobCpuSecond: 0.000018,
  jobGbSecond: 0.000002,
  /** Each job in Cloud Scheduler: https://cloud.google.com/scheduler/pricing */
  schedulerJobMonthly: 0.1,
} as const;

const MONTH_SECONDS = 730 * 3600;

/** The Compute Engine servers OpsCrew has a price for, a month in `us-central1`. */
const COMPUTE_ENGINE_MONTHLY: Readonly<Record<string, number>> = {
  "e2-micro": 6.11,
  "e2-small": 12.23,
  "e2-medium": 24.46,
  "e2-standard-2": 48.92,
};
/** Their memory, in MB: https://cloud.google.com/compute/docs/general-purpose-machines#e2_machine_types */
const MACHINE_MEMORY_MB: Readonly<Record<string, number>> = {
  "e2-micro": 1024,
  "e2-small": 2048,
  "e2-medium": 4096,
  "e2-standard-2": 8192,
};
export const GCP_MACHINE_TYPES: readonly string[] = Object.keys(COMPUTE_ENGINE_MONTHLY);

export function roundUsd(amount: number): number {
  return Math.round(amount * 100) / 100;
}

export function gcpRegionFor(
  geography: "eu-central" | "eu-north" | "us-east" | "us-west" | "ap-southeast",
): ManagedCloudRegion {
  return (
    GCP_REGIONS.find((r) => r.geography === geography) ??
    GCP_REGIONS[0] ?? {
      id: "us-central1",
      label: "Iowa (us-central1)",
      geography: "us-east",
      priceMultiplier: 1.0,
    }
  );
}

export function gcpRegionMultiplier(regionId: string): number {
  return GCP_REGIONS.find((r) => r.id === regionId)?.priceMultiplier ?? 1.08;
}

export function regionalUsd(usCentral1Usd: number, regionId: string): number {
  return roundUsd(usCentral1Usd * gcpRegionMultiplier(regionId));
}

type Config = Readonly<Record<string, string | number | boolean>>;

/** The sizes of the app's Compute Engine server; undefined on Cloud Run. */
export function gcpServerSizes(target: GcpTarget): ManagedCloudServerSizes | undefined {
  if (target.compute !== "compute-engine") return undefined;
  const current = String(target.components.compute?.config.machineType ?? "e2-small");
  const memoryMb = MACHINE_MEMORY_MB[current];
  return {
    setting: "compute.machineType",
    current,
    ...(memoryMb === undefined ? {} : { currentMemoryMb: memoryMb }),
    sizes: Object.entries(MACHINE_MEMORY_MB).map(([name, memoryMb]) => ({ name, memoryMb })),
  };
}

/**
 * The app's workers and scheduled jobs on Cloud Run, a month in `us-central1`, before the free tier
 * that an account has once: `workerMemoryMb` has each copy's memory, and the jobs' runs come as the
 * seconds of CPU and memory they take.
 */
function processesMonthlyUsd(config: Config): number {
  const rates = GCP_UNIT_RATES_USD;
  const copies = String(config.workerMemoryMb ?? "")
    .split(",")
    .filter((one) => one !== "")
    .map((one) => gcpContainerSize(Number(one)));
  const workers = copies.reduce(
    (sum, size) =>
      sum +
      (size === undefined
        ? 0
        : (size.cpu * rates.workerCpuSecond + (size.memoryMb / 1024) * rates.workerGbSecond) *
          MONTH_SECONDS),
    0,
  );
  const number = (value: unknown) => (typeof value === "number" ? value : 0);
  return (
    workers +
    number(config.jobCpuSeconds) * rates.jobCpuSecond +
    number(config.jobGbSeconds) * rates.jobGbSecond +
    number(config.scheduledJobs) * rates.schedulerJobMonthly
  );
}

/** The app's compute: a server with its disk and address, or Cloud Run's warm instances. */
export function gcpComputeMonthlyUsd(service: string, config: Config, region: string): number {
  const rates = GCP_UNIT_RATES_USD;
  if (service === "compute-engine") {
    const machine = COMPUTE_ENGINE_MONTHLY[String(config.machineType ?? "e2-small")];
    // `requireGcpAppServices` refuses a type without a price.
    return regionalUsd((machine ?? 0) + rates.computeEngineDiskAndAddressMonthly, region);
  }
  const warm = typeof config.minInstances === "number" ? config.minInstances : 0;
  const base =
    warm >= 2
      ? (rates.cloudRunHaMonthly / 2) * warm
      : warm === 1
        ? rates.cloudRunBalancedMonthly
        : rates.cloudRunLeanMonthly;
  return regionalUsd(base + processesMonthlyUsd(config), region);
}

export function estimateGcpMonthlyCost(target: GcpTarget): {
  readonly totalMonthlyUsd: number;
  readonly lines: readonly ManagedCloudCostLine[];
  readonly warnings: readonly string[];
} {
  const lines: ManagedCloudCostLine[] = Object.entries(target.components).map(
    ([component, decision]) => ({
      component,
      label: decision.service,
      monthlyUsd: roundUsd(decision.monthlyCostUsd),
    }),
  );
  const totalMonthlyUsd = roundUsd(lines.reduce((sum, l) => sum + l.monthlyUsd, 0));
  const warnings: string[] = [];

  if (target.components.network?.config.cloudNat === true) {
    warnings.push(
      `Cloud NAT adds gateway + $0.045/GiB egress fees; use Direct VPC Egress (PRIVATE_RANGES_ONLY) with \`--set pins.noNat=true --set network.cloudNat=false\` unless a static outbound IP is mandatory.`,
    );
  }
  if (target.components.edge?.service === "global-alb-cloud-cdn") {
    warnings.push(
      `Global External Application Load Balancer adds ~$${regionalUsd(GCP_UNIT_RATES_USD.globalAlbMonthly, target.region).toFixed(2)}/mo base fee; a domain of yours needs it on Cloud Run (direct Cloud Run domain mapping is preview-only).`,
    );
  }
  if (target.components.database?.config.tier === "db-f1-micro") {
    warnings.push(
      "Cloud SQL db-f1-micro is a shared-core tier with no uptime SLA (great for lean/dev); upgrade to db-custom-1-3840 (~$52/mo) for production SLA.",
    );
  }
  if (target.pins.budgetCapUsd !== undefined && totalMonthlyUsd > target.pins.budgetCapUsd) {
    warnings.push(
      `Estimated $${totalMonthlyUsd.toFixed(2)}/mo exceeds pinned budget cap of $${target.pins.budgetCapUsd.toFixed(2)}/mo.`,
    );
  }

  return { totalMonthlyUsd, lines, warnings };
}
