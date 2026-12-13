/**
 * Dated static fallback for Vultr Cloud Compute (`vc2`) prices.
 *
 * Source: https://www.vultr.com/pricing/ (Cloud Compute Regular Performance), read 2026-11-28.
 * USD, excluding tax. Vultr bills instances by the started hour up to the monthly cap (672 hours)
 * and continues billing stopped instances until they are destroyed. Live API prices (`GET /v2/plans`)
 * always win when `VULTR_API_KEY` works.
 */
export const STATIC_PRICES_AS_OF = "2026-11-28T00:00:00.000Z";

/**
 * Automatic backups add a flat 20% surcharge to the instance price.
 * Source: https://docs.vultr.com/how-to-configure-automatic-backups-on-vultr, read 2026-11-28.
 */
export const BACKUP_PERCENT = 20;

/**
 * Snapshots cost $0.05 per GB per month based on compressed size, excluding tax.
 * Source: https://docs.vultr.com/vultr-snapshots, read 2026-11-28.
 */
export const SNAPSHOT_PER_GB_MONTH = 0.05;
/** Hours per month at which hourly billing reaches the monthly cap (672 hours = 28 days). */
const HOURS_TO_MONTHLY_CAP = 672;
/** Snapshot rate per GB per hour, derived from the monthly rate over 672 hours. */
export const SNAPSHOT_PER_GB_HOUR = SNAPSHOT_PER_GB_MONTH / HOURS_TO_MONTHLY_CAP;
/** When {@link SNAPSHOT_PER_GB_MONTH} was read. */
export const SNAPSHOT_PRICE_AS_OF = "2026-11-28T00:00:00.000Z";

/** Vultr regions mapped by OpsCrew (`GET /v2/regions`). */
export const STATIC_REGIONS: readonly string[] = [
  "fra",
  "ams",
  "cdg",
  "lhr",
  "sto",
  "ewr",
  "atl",
  "mia",
  "ord",
  "sjc",
  "lax",
  "sea",
  "sgp",
  "syd",
  "nrt",
];

export interface StaticPlan {
  id: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  /** USD per month, excluding tax. */
  monthly: number;
  /** USD per hour, excluding tax. */
  hourly: number;
}

/**
 * Cloud Compute Regular Performance (`vc2`) plans. Dedicated CPU (`voc-c-*`) plans come from the
 * live API (`GET /v2/plans`).
 */
export const STATIC_PLANS: readonly StaticPlan[] = [
  { id: "vc2-1c-1gb", vcpus: 1, memoryGb: 1, diskGb: 25, monthly: 5, hourly: 0.007 },
  { id: "vc2-1c-2gb", vcpus: 1, memoryGb: 2, diskGb: 55, monthly: 10, hourly: 0.015 },
  { id: "vc2-2c-4gb", vcpus: 2, memoryGb: 4, diskGb: 80, monthly: 20, hourly: 0.03 },
  { id: "vc2-4c-8gb", vcpus: 4, memoryGb: 8, diskGb: 160, monthly: 40, hourly: 0.06 },
  { id: "vc2-6c-16gb", vcpus: 6, memoryGb: 16, diskGb: 320, monthly: 80, hourly: 0.119 },
];

/**
 * Dated static published price for Vultr NVMe Block Storage (USD per GB-month, excl. tax).
 *
 * Source: https://www.vultr.com/products/block-storage/ read 2026-12-12 ($0.10/GB-month, billed
 * hourly up to the monthly cap).
 */
export const STATIC_VOLUME_PER_GB_MONTH_USD = 0.1;
export const STATIC_VOLUME_PRICES_AS_OF = "2026-12-12T00:00:00.000Z";
export const STATIC_VOLUME_PRICING_SOURCE = "https://www.vultr.com/products/block-storage/";
