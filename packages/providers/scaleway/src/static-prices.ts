import type { ComputeOffer, Money } from "@opscrew/contracts";

/** When the static fallback price table was verified against Scaleway's Public Product Catalog API. */
export const STATIC_PRICES_AS_OF = "2026-12-30T00:00:00.000Z";

/** Ubuntu 24.04 LTS Marketplace label on Scaleway (verified on GET /marketplace/v2/local-images). */
export const UBUNTU_24_04_IMAGE = "ubuntu_noble";

/** Scaleway's monthly billing horizon (730 hours/month). */
export const HOURS_A_MONTH = 730;

/** Zonal routed IPv4 rate verified from Scaleway Product Catalog (`/network/ipam/ipv4/fr-par-1`). */
export const IPV4_HOURLY: Money = { amount: 0.005, currency: "EUR" };
export const IPV4_MONTHLY: Money = { amount: 3.65, currency: "EUR" };

/** Local SSD root volume rate verified from Scaleway Product Catalog (`/instance/volume/l_ssd/fr-par-1`). */
export const LOCAL_VOLUME_PER_GB_HOUR: Money = { amount: 0.000049, currency: "EUR" };
export const LOCAL_VOLUME_PER_GB_MONTH: Money = { amount: 0.0358, currency: "EUR" };

/** Local SSD snapshot rate verified from Scaleway Product Catalog (`/instance/snapshot/l_ssd/fr-par-1`). */
export const SNAPSHOT_PER_GB_HOUR: Money = { amount: 0.000049, currency: "EUR" };
export const SNAPSHOT_PER_GB_MONTH: Money = { amount: 0.0358, currency: "EUR" };

/**
 * Supported Scaleway availability zones with full `DEV1-*` and `GP1-*` local-SSD (`l_ssd`) support.
 * Used consistently across regions, live/static catalogs, Terraform validation, and whole-server discovery.
 */
export const SUPPORTED_ZONES = [
  "fr-par-1",
  "fr-par-2",
  "nl-ams-1",
  "nl-ams-2",
  "pl-waw-1",
  "pl-waw-2",
] as const;

/** Returns true when `zone` is one of OpsCrew's supported Scaleway availability zones. */
export function isSupportedScalewayZone(zone: string): boolean {
  return (SUPPORTED_ZONES as readonly string[]).includes(zone);
}

interface StaticPlan {
  id: string;
  description: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  cpuType: "shared" | "dedicated";
  /** Compute-only hourly rate in EUR (excl. VAT) before adding the provisioned `l_ssd` root volume. */
  computeHourly: number;
}

/**
 * Rounds an hourly EUR rate to 6 decimal places to avoid IEEE-754 display drift while preserving
 * exact sub-cent precision for compute + storage sums.
 */
export function roundHourlyEur(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

/** Computes total hourly and 730h monthly EUR cost for compute plus its provisioned `l_ssd` root volume. */
export function scalewayServerRateEur(
  computeHourly: number,
  diskGb: number,
  localVolumePerGbHour: number = LOCAL_VOLUME_PER_GB_HOUR.amount,
): { hourly: number; monthly: number } {
  const totalHourly = computeHourly + diskGb * localVolumePerGbHour;
  return {
    hourly: roundHourlyEur(totalHourly),
    monthly: Math.round(totalHourly * HOURS_A_MONTH * 100) / 100,
  };
}

/**
 * Verified 2026-11-29 against `GET /product-catalog/v2alpha1/public-catalog/products` and
 * `GET /instance/v1/zones/fr-par-1/products/servers` (EUR, excl. VAT);
 * prices read again 2026-12-30, unchanged.
 * Scaleway bills compute and the provisioned `l_ssd` root volume (`€0.000049/GB/hour`) separately;
 * {@link staticScalewayOffers} combines both on the same 730-hour monthly basis.
 */
const STATIC_PLANS: readonly StaticPlan[] = [
  {
    id: "DEV1-S",
    description: "DEV1-S (2 shared vCPU, 2 GB RAM, 20 GB local SSD)",
    vcpus: 2,
    memoryGb: 2,
    diskGb: 20,
    cpuType: "shared",
    computeHourly: 0.008976,
  },
  {
    id: "DEV1-M",
    description: "DEV1-M (3 shared vCPU, 4 GB RAM, 40 GB local SSD)",
    vcpus: 3,
    memoryGb: 4,
    diskGb: 40,
    cpuType: "shared",
    computeHourly: 0.020196,
  },
  {
    id: "DEV1-L",
    description: "DEV1-L (4 shared vCPU, 8 GB RAM, 80 GB local SSD)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 80,
    cpuType: "shared",
    computeHourly: 0.04284,
  },
  {
    id: "DEV1-XL",
    description: "DEV1-XL (4 shared vCPU, 12 GB RAM, 120 GB local SSD)",
    vcpus: 4,
    memoryGb: 12,
    diskGb: 120,
    cpuType: "shared",
    computeHourly: 0.065076,
  },
  {
    id: "GP1-XS",
    description: "GP1-XS (4 dedicated vCPU, 16 GB RAM, 150 GB local SSD)",
    vcpus: 4,
    memoryGb: 16,
    diskGb: 150,
    cpuType: "dedicated",
    computeHourly: 0.09282,
  },
  {
    id: "GP1-S",
    description: "GP1-S (8 dedicated vCPU, 32 GB RAM, 300 GB local SSD)",
    vcpus: 8,
    memoryGb: 32,
    diskGb: 300,
    cpuType: "dedicated",
    computeHourly: 0.19074,
  },
  {
    id: "GP1-M",
    description: "GP1-M (16 dedicated vCPU, 64 GB RAM, 600 GB local SSD)",
    vcpus: 16,
    memoryGb: 64,
    diskGb: 600,
    cpuType: "dedicated",
    computeHourly: 0.38352,
  },
];

/** Dated fallback offers when Scaleway's public API is unreachable. */
export function staticScalewayOffers(location?: string): ComputeOffer[] {
  const zones =
    location !== undefined
      ? isSupportedScalewayZone(location)
        ? [location]
        : []
      : [...SUPPORTED_ZONES];

  const offers: ComputeOffer[] = [];
  for (const zone of zones) {
    for (const plan of STATIC_PLANS) {
      const rate = scalewayServerRateEur(plan.computeHourly, plan.diskGb);
      offers.push({
        provider: "scaleway",
        id: plan.id,
        description: plan.description,
        vcpus: plan.vcpus,
        memoryGb: plan.memoryGb,
        diskGb: plan.diskGb,
        cpuType: plan.cpuType,
        architecture: "x86",
        location: zone,
        monthly: { amount: rate.monthly, currency: "EUR" },
        billing: "hourly",
        hourly: { amount: rate.hourly, currency: "EUR" },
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
 * Dated static published prices for Scaleway Load Balancers (net EUR a month, the same in every
 * zone), each with the flexible IPv4 address it needs (0.005 EUR an hour).
 *
 * Source: Scaleway's public product catalogue (`product_types=load_balancer`), read 2027-01-01:
 * LB-S 0.0274, LB-GP-M 0.0575 and LB-GP-L 0.1027 EUR an hour x 730 hours, plus 3.65 EUR.
 */
export const STATIC_LB_PRICES_AS_OF = "2027-01-01T00:00:00.000Z";
export const STATIC_LB_PRICING_SOURCE = "https://www.scaleway.com/en/pricing/network/";
export const STATIC_LB_PRICES_EUR: Readonly<Record<string, number>> = {
  "LB-S": 23.65,
  "LB-GP-M": 45.63,
  "LB-GP-L": 78.62,
};

/**
 * Dated static published price for Scaleway Block Storage (SBS 5K, 5,000 IOPS; net EUR per GB-month,
 * excl. VAT).
 *
 * Source: https://www.scaleway.com/en/pricing/storage/ read 2026-12-30 (€0.000130/GB/hour × 730h
 * ≈ €0.0949/GB/month, billed hourly).
 */
export const STATIC_VOLUME_PER_GB_MONTH_EUR = 0.0949;
export const STATIC_VOLUME_PRICES_AS_OF = "2026-12-30T00:00:00.000Z";
export const STATIC_VOLUME_PRICING_SOURCE = "https://www.scaleway.com/en/pricing/storage/";
