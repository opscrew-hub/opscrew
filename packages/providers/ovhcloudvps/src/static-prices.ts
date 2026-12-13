import type { ComputeOffer } from "@opscrew/contracts";

/**
 * Date when {@link STATIC_VPS_PLANS} were last read from OVHcloud's public VPS order catalog
 * (`GET https://eu.api.ovh.com/1.0/order/catalog/public/vps?ovhSubsidiary=IE`, net of VAT).
 */
export const STATIC_PRICES_AS_OF = "2026-12-12T00:00:00Z";

/** Public unauthenticated catalog source for OVHcloud VPS 2027 plans (EUR, net of VAT). */
export const STATIC_PRICING_SOURCE =
  "https://eu.api.ovh.com/1.0/order/catalog/public/vps?ovhSubsidiary=IE";

/** Public product pricing page for OVHcloud VPS. */
export const STATIC_PRICING_PAGE = "https://www.ovhcloud.com/en/vps/";

/** Datacenter codes offered for `vps-2027-model1`..`model4` (`vps_datacenter`). */
export const OVHCLOUD_VPS_LOCATIONS = [
  "DE",
  "GRA",
  "SBG",
  "EU-WEST-RBX",
  "EU-SOUTH-MIL",
  "UK",
  "WAW",
  "BHS",
  "SGP",
  "SYD",
  "YNM",
] as const;

export type OvhcloudVpsLocation = (typeof OVHCLOUD_VPS_LOCATIONS)[number];

/** One OVHcloud VPS 2027 plan row (EUR/month, P1M `pricing_mode = "default"`, no commitment). */
export interface StaticVpsPlan {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly vcpus: number;
  readonly memoryGb: number;
  readonly diskGb: number;
  readonly monthly: number;
}

/**
 * OVHcloud VPS 2027 plans (`vps-2027-model1` through `vps-2027-model4`), month-by-month (`P1M`,
 * `pricing_mode = "default"`, zero setup fee, net of VAT). Local Zone (`.LZ`) variants are left
 * out.
 */
export const STATIC_VPS_PLANS: readonly StaticVpsPlan[] = [
  {
    id: "vps-2027-model1",
    name: "VPS-1",
    description: "OVHcloud VPS-1 (2 vCore, 4 GB RAM, 40 GB NVMe, monthly)",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 40,
    monthly: 4.49,
  },
  {
    id: "vps-2027-model2",
    name: "VPS-2",
    description: "OVHcloud VPS-2 (4 vCore, 8 GB RAM, 75 GB NVMe, monthly)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 75,
    monthly: 8.49,
  },
  {
    id: "vps-2027-model3",
    name: "VPS-3",
    description: "OVHcloud VPS-3 (6 vCore, 12 GB RAM, 100 GB NVMe, monthly)",
    vcpus: 6,
    memoryGb: 12,
    diskGb: 100,
    monthly: 12.24,
  },
  {
    id: "vps-2027-model4",
    name: "VPS-4",
    description: "OVHcloud VPS-4 (8 vCore, 24 GB RAM, 200 GB NVMe, monthly)",
    vcpus: 8,
    memoryGb: 24,
    diskGb: 200,
    monthly: 23.49,
  },
];

/** Builds {@link ComputeOffer} entries across `location` (or every supported datacenter). */
export function listOvhcloudVpsStaticOffers(location?: OvhcloudVpsLocation): ComputeOffer[] {
  const locations = location === undefined ? OVHCLOUD_VPS_LOCATIONS : [location];
  return locations.flatMap((loc) =>
    STATIC_VPS_PLANS.map(
      (plan): ComputeOffer => ({
        provider: "ovhcloudvps",
        id: plan.id,
        description: plan.description,
        vcpus: plan.vcpus,
        memoryGb: plan.memoryGb,
        diskGb: plan.diskGb,
        cpuType: "shared",
        architecture: "x86",
        location: loc,
        monthly: { amount: plan.monthly, currency: "EUR" },
        billing: "monthly",
        pricesIncludeVat: false,
        deprecated: false,
        available: true,
        source: "static",
        asOf: STATIC_PRICES_AS_OF,
      }),
    ),
  );
}
