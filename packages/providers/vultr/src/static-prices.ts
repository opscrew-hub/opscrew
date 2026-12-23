/**
 * Dated static fallback for Vultr Cloud Compute (`vc2`) prices.
 *
 * Source: https://api.vultr.com/v2/plans?type=vc2 (`monthly_cost`, `hourly_cost`), read 2026-12-23.
 * USD, excluding tax. Vultr bills instances by the started hour up to the monthly cap (672 hours:
 * https://docs.vultr.com/support/platform/billing/how-am-i-billed-for-my-servers) and continues
 * billing stopped instances until they are destroyed. The API's hourly prices are its monthly ones
 * over about 730 hours, not 672, so both are kept as it gives them. Live API prices always win when
 * `VULTR_API_KEY` works.
 */
export const STATIC_PRICES_AS_OF = "2026-12-23T00:00:00.000Z";

/**
 * Automatic backups add a flat 20% surcharge to the instance price.
 * Source: https://docs.vultr.com/vps-automatic-backups, read 2026-12-23.
 */
export const BACKUP_PERCENT = 20;

/**
 * Snapshots cost $0.05 per GB per month based on compressed size, excluding tax.
 * Source: https://docs.vultr.com/products/storage/snapshots/faq, read 2026-12-23.
 */
export const SNAPSHOT_PER_GB_MONTH = 0.05;
/** Hours per month at which hourly billing reaches the monthly cap (672 hours = 28 days). */
const HOURS_TO_MONTHLY_CAP = 672;
/** Snapshot rate per GB per hour, derived from the monthly rate over 672 hours. */
export const SNAPSHOT_PER_GB_HOUR = SNAPSHOT_PER_GB_MONTH / HOURS_TO_MONTHLY_CAP;
/** When {@link SNAPSHOT_PER_GB_MONTH} was read. */
export const SNAPSHOT_PRICE_AS_OF = "2026-12-23T00:00:00.000Z";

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
  { id: "vc2-1c-2gb", vcpus: 1, memoryGb: 2, diskGb: 55, monthly: 10, hourly: 0.014 },
  { id: "vc2-2c-4gb", vcpus: 2, memoryGb: 4, diskGb: 80, monthly: 20, hourly: 0.027 },
  { id: "vc2-4c-8gb", vcpus: 4, memoryGb: 8, diskGb: 160, monthly: 40, hourly: 0.055 },
  { id: "vc2-6c-16gb", vcpus: 6, memoryGb: 16, diskGb: 320, monthly: 80, hourly: 0.11 },
];

/**
 * Dated static published price for Vultr NVMe Block Storage (USD per GB-month, excl. tax).
 *
 * Source: https://www.vultr.com/products/block-storage/ read 2026-12-23: Accelerated, $100 per TB a
 * month, billed hourly up to the monthly cap. The volume module asks for `block_type = "high_perf"`,
 * the API's name for NVMe before Vultr's four tiers. Vultr's FAQ
 * (https://docs.vultr.com/products/storage/block-storage/faq) says NVMe volumes became Accelerated
 * ones at the same price; it doesn't name the tier of a new `high_perf` volume.
 */
export const STATIC_VOLUME_PER_GB_MONTH_USD = 0.1;
export const STATIC_VOLUME_PRICES_AS_OF = "2026-12-23T00:00:00.000Z";
export const STATIC_VOLUME_PRICING_SOURCE = "https://www.vultr.com/products/block-storage/";
