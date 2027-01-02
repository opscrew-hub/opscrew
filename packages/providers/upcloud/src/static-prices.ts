/**
 * UpCloud prices, dated. The catalogue's prices come from this table alone, checked against the
 * list before each release; with a token, UpCloud's plan list only says which plans exist.
 *
 * Source: UpCloud's pricing page, https://upcloud.com/pricing/ ("Pricing updated: 24/10/2026"),
 * read 2026-11-28 in a browser and again 2026-12-30, unchanged: euros, before VAT, one "Global
 * price" for every zone. Servers are
 * billed by the started hour, at most 28 days a month; storage and backups by the hour, their
 * monthly figures over a 30-day month (research R6 §3, §5, §7).
 */
export const STATIC_PRICES_AS_OF = "2026-12-30T00:00:00.000Z";

/**
 * The hours UpCloud bills a server for in a month at most (28 days): a plan's hourly price is its
 * monthly price over these, and a 730-hour month costs the monthly price (decision 25).
 */
export const BILLED_HOURS_A_MONTH = 672;

/** The hours in a month of OpsCrew's monthly figures. */
export const HOURS_A_MONTH = 730;

/** The hours in the 30-day month UpCloud prices storage and backups over. */
export const HOURS_PER_30_DAYS = 720;

/**
 * The zones OpsCrew maps its regions to (decision 26): Frankfurt, Amsterdam and Warsaw
 * (eu-central), Helsinki 1 and 2 (eu-north), New York (us-east), San Jose (us-west) and Singapore
 * (ap-southeast). Each has the newer CPU generations Premium plans run on (research R6 §6). Starter
 * plans run on the previous AMD generation, and UpCloud's plan list isn't per zone, so whether every
 * zone offers them is unverified until the live pass: an apply UpCloud refuses takes the generic
 * unavailable-size path.
 */
export const UPCLOUD_ZONES = [
  "de-fra1",
  "nl-ams1",
  "pl-waw1",
  "fi-hel1",
  "fi-hel2",
  "us-nyc1",
  "us-sjo1",
  "sg-sin1",
] as const;

/** One of {@link UPCLOUD_ZONES}. */
export type UpCloudZone = (typeof UPCLOUD_ZONES)[number];

/** One Starter or Premium plan OpsCrew offers, with its included disk. */
export interface UpCloudPlan {
  /**
   * UpCloud's plan name, `STARTER-<cores>xCPU-<GB of memory>GB` or `PREMIUM-…`. Only
   * `PREMIUM-1xCPU-1GB` and `PREMIUM-2xCPU-4GB` are confirmed in UpCloud's sources; the others
   * follow the pattern (research R6 §7), so a plan lister drops any UpCloud doesn't list.
   */
  id: string;
  vcpus: number;
  memoryGb: number;
  /** The included disk. */
  diskGb: number;
  /** The included disk's storage tier: Standard for a Starter plan, MaxIOPS for a Premium one. */
  tier: "standard" | "maxiops";
  /** EUR a month: the cap of its hourly billing. */
  monthly: number;
}

/**
 * The plans OpsCrew offers: the Starter plans with 2 GB of memory or more (080 design 4; the 1 GB
 * one is too small for an app with OpsCrew's edge), on Standard storage, then the Premium plans
 * (decision 24), on MaxIOPS storage. Each is the plan's included disk, with no storage added.
 */
export const STATIC_PLANS: readonly UpCloudPlan[] = [
  { id: "STARTER-1xCPU-2GB", vcpus: 1, memoryGb: 2, diskGb: 20, tier: "standard", monthly: 6 },
  { id: "STARTER-2xCPU-2GB", vcpus: 2, memoryGb: 2, diskGb: 30, tier: "standard", monthly: 8 },
  { id: "STARTER-1xCPU-4GB", vcpus: 1, memoryGb: 4, diskGb: 30, tier: "standard", monthly: 10 },
  { id: "STARTER-2xCPU-4GB", vcpus: 2, memoryGb: 4, diskGb: 30, tier: "standard", monthly: 12 },
  { id: "STARTER-2xCPU-8GB", vcpus: 2, memoryGb: 8, diskGb: 40, tier: "standard", monthly: 18 },
  { id: "STARTER-4xCPU-8GB", vcpus: 4, memoryGb: 8, diskGb: 40, tier: "standard", monthly: 20 },
  { id: "STARTER-2xCPU-16GB", vcpus: 2, memoryGb: 16, diskGb: 50, tier: "standard", monthly: 24 },
  { id: "STARTER-4xCPU-16GB", vcpus: 4, memoryGb: 16, diskGb: 50, tier: "standard", monthly: 28 },
  { id: "PREMIUM-2xCPU-2GB", vcpus: 2, memoryGb: 2, diskGb: 50, tier: "maxiops", monthly: 16 },
  { id: "PREMIUM-2xCPU-4GB", vcpus: 2, memoryGb: 4, diskGb: 50, tier: "maxiops", monthly: 26 },
  { id: "PREMIUM-2xCPU-8GB", vcpus: 2, memoryGb: 8, diskGb: 100, tier: "maxiops", monthly: 38 },
  { id: "PREMIUM-4xCPU-8GB", vcpus: 4, memoryGb: 8, diskGb: 100, tier: "maxiops", monthly: 52 },
  { id: "PREMIUM-4xCPU-16GB", vcpus: 4, memoryGb: 16, diskGb: 150, tier: "maxiops", monthly: 92 },
];

/** The list's rates besides the plans, EUR. */
export interface UpCloudRates {
  /** One GB of a flexible or on-demand backup (OpsCrew's snapshots), a 30-day month. */
  backupGbMonth: number;
  /** Simple Backup's week plan (`dailies`: a daily backup kept 7 days), % of the plan's price. */
  weekPlanBackupPercent: number;
}

/** The list's rates. */
export const STATIC_RATES: UpCloudRates = {
  backupGbMonth: 0.056,
  weekPlanBackupPercent: 20,
};

/**
 * Dated static published price for UpCloud MaxIOPS Block Storage (net EUR per GB for OpsCrew's
 * 730-hour month, excl. VAT), converted from UpCloud's 30-day rate (€0.22/GB/30 days, billed
 * hourly).
 *
 * Source: https://upcloud.com/pricing/ read 2026-12-30.
 */
export const STATIC_VOLUME_PER_GB_MONTH_EUR = Number(
  ((0.22 * HOURS_A_MONTH) / HOURS_PER_30_DAYS).toFixed(4),
);
export const STATIC_VOLUME_PRICES_AS_OF = "2026-12-30T00:00:00.000Z";
export const STATIC_VOLUME_PRICING_SOURCE = "https://upcloud.com/pricing/";

/**
 * Dated static published price of a Managed Load Balancer (net EUR a month, excl. VAT), by plan,
 * with the floating IP address OpsCrew puts in front of it (€3.47): Production S €30, Production M
 * €75.
 *
 * Source: https://upcloud.com/pricing/ as a search engine quoted it on 2027-01-02. UpCloud's page
 * answers only a browser, so these are to be checked there by hand before a release.
 */
export const STATIC_LOAD_BALANCER_MONTHLY_EUR: Readonly<Record<string, number>> = {
  "production-small": 33.47,
  "production-medium": 78.47,
};
export const STATIC_LOAD_BALANCER_PRICES_AS_OF = "2027-01-02T00:00:00.000Z";
export const STATIC_LOAD_BALANCER_PRICING_SOURCE = "https://upcloud.com/pricing/";
