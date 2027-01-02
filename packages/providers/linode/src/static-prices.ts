import type { ComputeOffer, Money } from "@opscrew/contracts";

/** When the static fallback price table was verified against `GET /v4/linode/types`. */
export const STATIC_PRICES_AS_OF = "2026-12-30T00:00:00.000Z";

/**
 * Automated backups as a share of a Shared CPU plan's price ($2.50 on $12, $5 on $24: 20.8%), only
 * for an offer without its own `backupsMonthly`: Dedicated CPU plans' backups cost about 14%.
 */
export const STATIC_BACKUP_PERCENT = 21;

/** When the Custom Image rate was read. */
export const SNAPSHOT_PRICE_AS_OF = "2026-11-29T00:00:00.000Z";

/** Custom Image (snapshot) storage rate: $0.10/GB/month uncompressed (Akamai TechDocs). */
export const SNAPSHOT_PER_GB_MONTH: Money = { amount: 0.1, currency: "USD" };
export const SNAPSHOT_PER_GB_HOUR: Money = { amount: 0.00014, currency: "USD" };

/** Default core Linode locations mapped across OpsCrew's 5 regions. */
export const STATIC_LOCATIONS = [
  "eu-central",
  "nl-ams",
  "fr-par",
  "eu-west",
  "se-sto",
  "us-east",
  "us-iad",
  "us-southeast",
  "us-ord",
  "us-west",
  "us-sea",
  "us-lax",
  "ap-south",
  "ap-southeast",
  "ap-northeast",
] as const;

interface StaticPlan {
  id: string;
  description: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  cpuType: "shared" | "dedicated";
  monthly: number;
  hourly: number;
  /** The plan's Backups add-on (`addons.backups.price.monthly`), USD a month. */
  backupsMonthly: number;
}

const STATIC_PLANS: readonly StaticPlan[] = [
  {
    id: "g6-nanode-1",
    description: "Nanode 1GB (1 vCPU, 1 GB RAM, 25 GB SSD)",
    vcpus: 1,
    memoryGb: 1,
    diskGb: 25,
    cpuType: "shared",
    monthly: 5,
    hourly: 0.0075,
    backupsMonthly: 2,
  },
  {
    id: "g6-standard-1",
    description: "Linode 2GB (1 vCPU, 2 GB RAM, 50 GB SSD)",
    vcpus: 1,
    memoryGb: 2,
    diskGb: 50,
    cpuType: "shared",
    monthly: 12,
    hourly: 0.018,
    backupsMonthly: 2.5,
  },
  {
    id: "g6-standard-2",
    description: "Linode 4GB (2 vCPU, 4 GB RAM, 80 GB SSD)",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 80,
    cpuType: "shared",
    monthly: 24,
    hourly: 0.036,
    backupsMonthly: 5,
  },
  {
    id: "g6-standard-4",
    description: "Linode 8GB (4 vCPU, 8 GB RAM, 160 GB SSD)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 160,
    cpuType: "shared",
    monthly: 48,
    hourly: 0.072,
    backupsMonthly: 10,
  },
  {
    id: "g6-standard-6",
    description: "Linode 16GB (6 vCPU, 16 GB RAM, 320 GB SSD)",
    vcpus: 6,
    memoryGb: 16,
    diskGb: 320,
    cpuType: "shared",
    monthly: 96,
    hourly: 0.144,
    backupsMonthly: 20,
  },
  {
    id: "g6-dedicated-2",
    description: "Dedicated 4GB (2 Dedicated vCPU, 4 GB RAM, 80 GB SSD)",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 80,
    cpuType: "dedicated",
    monthly: 36,
    hourly: 0.054,
    backupsMonthly: 5,
  },
  {
    id: "g6-dedicated-4",
    description: "Dedicated 8GB (4 Dedicated vCPU, 8 GB RAM, 160 GB SSD)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 160,
    cpuType: "dedicated",
    monthly: 72,
    hourly: 0.108,
    backupsMonthly: 10,
  },
  {
    id: "g6-dedicated-8",
    description: "Dedicated 16GB (8 Dedicated vCPU, 16 GB RAM, 320 GB SSD)",
    vcpus: 8,
    memoryGb: 16,
    diskGb: 320,
    cpuType: "dedicated",
    monthly: 144,
    hourly: 0.216,
    backupsMonthly: 20,
  },
];

/** Dated fallback offers when the live Linode pricing API is unreachable. */
export function staticLinodeOffers(location?: string): ComputeOffer[] {
  const locations =
    location !== undefined
      ? STATIC_LOCATIONS.includes(location as (typeof STATIC_LOCATIONS)[number])
        ? [location]
        : []
      : [...STATIC_LOCATIONS];
  const offers: ComputeOffer[] = [];
  for (const loc of locations) {
    for (const plan of STATIC_PLANS) {
      offers.push({
        provider: "linode",
        id: plan.id,
        description: plan.description,
        vcpus: plan.vcpus,
        memoryGb: plan.memoryGb,
        diskGb: plan.diskGb,
        cpuType: plan.cpuType,
        architecture: "x86",
        location: loc,
        monthly: { amount: plan.monthly, currency: "USD" },
        billing: "hourly",
        hourly: { amount: plan.hourly, currency: "USD" },
        backupsMonthly: { amount: plan.backupsMonthly, currency: "USD" },
        pricesIncludeVat: false,
        deprecated: false,
        available: true,
        source: "static",
        asOf: STATIC_PRICES_AS_OF,
      });
    }
  }
  return offers;
}

/**
 * Dated static published price for Akamai Cloud (Linode) Block Storage Volumes (USD per GB-month,
 * excl. tax).
 *
 * Source: https://www.linode.com/pricing/ read 2026-12-30 ($0.10/GB-month, billed hourly up to the
 * monthly cap).
 */
export const STATIC_VOLUME_PER_GB_MONTH_USD = 0.1;
export const STATIC_VOLUME_PRICES_AS_OF = "2026-12-30T00:00:00.000Z";
export const STATIC_VOLUME_PRICING_SOURCE = "https://www.linode.com/pricing/";

/**
 * Dated static published price of a NodeBalancer (USD a month, excl. tax), by type.
 *
 * Source: https://www.akamai.com/cloud/pricing/nodebalancers read 2027-01-02 ($10/month, $0.015/h).
 */
export const STATIC_LOAD_BALANCER_MONTHLY_USD: Readonly<Record<string, number>> = { common: 10 };
export const STATIC_LOAD_BALANCER_PRICES_AS_OF = "2027-01-02T00:00:00.000Z";
export const STATIC_LOAD_BALANCER_PRICING_SOURCE =
  "https://www.akamai.com/cloud/pricing/nodebalancers";
