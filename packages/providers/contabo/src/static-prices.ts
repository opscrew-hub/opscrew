/**
 * Contabo's Cloud VPS prices. Contabo has no price API, so every Contabo price comes from this
 * dated table, and it is checked against contabo.com before each release.
 *
 * Source: each plan's order page, https://contabo.com/en/vps/cloud-vps-core-4/ (and -6, -8, -12),
 * read 2026-12-23. EUR a month at the standard (monthly term) rate, excluding VAT, which Contabo
 * adds at checkout at the buyer's country's rate; the cheaper 12- and 24-month rates are not
 * offered (plan decision 5). Outside the EU Contabo adds a monthly location fee, which only the
 * order page's region choice shows: the plans' overview page doesn't mention it. Product ids:
 * https://api.contabo.com/ (create instance, `productId`).
 */
export const STATIC_PRICES_AS_OF = "2026-12-23T00:00:00.000Z";

/** A Contabo region OpsCrew offers. */
export type StaticRegion = "EU" | "US-east" | "US-west" | "SIN";

/** Contabo's regions OpsCrew offers. */
export const STATIC_REGIONS: readonly StaticRegion[] = ["EU", "US-east", "US-west", "SIN"];

export interface StaticPlan {
  /** Contabo's `productId`. */
  productId: string;
  name: string;
  vcpus: number;
  memoryGb: number;
  /** SSD. */
  diskGb: number;
  /** EUR a month on a monthly term in the EU, excluding VAT. */
  monthly: number;
  /** EUR a month that each region adds to `monthly`, excluding VAT. */
  locationFees: Readonly<Record<StaticRegion, number>>;
  /** EUR once, excluding VAT, when the server is created on a monthly term. */
  setupFee?: number;
  /** Whole-server snapshots the plan includes. */
  includedSnapshots: number;
}

/** Cloud VPS plans with SSD disks. */
export const STATIC_PLANS: readonly StaticPlan[] = [
  {
    productId: "V153",
    name: "Cloud VPS 4",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 100,
    monthly: 6.4,
    locationFees: { EU: 0, "US-east": 1.55, "US-west": 1.3, SIN: 2.5 },
    setupFee: 2,
    includedSnapshots: 1,
  },
  {
    productId: "V154",
    name: "Cloud VPS 6",
    vcpus: 6,
    memoryGb: 12,
    diskGb: 200,
    monthly: 8.3,
    locationFees: { EU: 0, "US-east": 2.4, "US-west": 2, SIN: 3.95 },
    includedSnapshots: 2,
  },
  {
    productId: "V155",
    name: "Cloud VPS 8",
    vcpus: 8,
    memoryGb: 24,
    diskGb: 300,
    monthly: 15.5,
    locationFees: { EU: 0, "US-east": 4.75, "US-west": 4, SIN: 7.85 },
    includedSnapshots: 3,
  },
  {
    productId: "V156",
    name: "Cloud VPS 12",
    vcpus: 12,
    memoryGb: 48,
    diskGb: 400,
    monthly: 27,
    locationFees: { EU: 0, "US-east": 8.55, "US-west": 7.15, SIN: 14.05 },
    includedSnapshots: 3,
  },
];
