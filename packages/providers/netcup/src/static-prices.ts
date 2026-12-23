import type { IsoDateTime, Money } from "@opscrew/contracts";

/** Date the official netcup.com G12.5 product pages were read (specs/063-netcup/research.md). */
export const NETCUP_PRICES_AS_OF: IsoDateTime = "2026-12-23T00:00:00Z";

/**
 * A server's public IPv4 address, EUR a month excl. VAT. netcup sells it as an option beside the
 * plan, whose price has only the IPv6 prefix, and OpsCrew needs it.
 */
export const NETCUP_IPV4_MONTHLY_EUR = 0.5;

export type NetcupLocation = "NUE" | "VIE" | "AMS" | "MNZ" | "SIN" | "EU";

export interface NetcupStaticOffer {
  id: string;
  description: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  cpuType: "shared" | "dedicated";
  architecture: "x86" | "arm";
  /** EUR a month excl. VAT on a 1-month contract, without the IPv4 address, per location. */
  monthlyNetByLocation: Readonly<Partial<Record<NetcupLocation, number>>>;
  /** Copy-on-write snapshots are included in every plan (exact slot cap verified per plan in SCP). */
  snapshotsIncluded: true;
}

/**
 * G12.5 prices on a 1-month contract, read from the product pages' own data on netcup.com on
 * 2026-12-23: each variant's `netPrice`, already excl. VAT, as it is. The total a page shows is
 * (`netPrice` + the IPv4 address) with 19% German VAT: (7.48 + 0.50) x 1.19 = EUR 9.50 for a VPS
 * 500 in `EU`. The same data gives no setup fee on a 1-month contract (`netSetup_costs: 0`). The
 * cheaper 12- and 24-month contracts are not offered.
 */
export const NETCUP_STATIC_CATALOG: readonly NetcupStaticOffer[] = [
  // ---- VPS x86 G12.5 (shared vCores, SSD) ----
  {
    id: "vps-500-g12.5",
    description: "VPS 500 G12.5 (2 shared vCPU, 4 GB RAM, 64 GB SSD)",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 64,
    cpuType: "shared",
    architecture: "x86",
    monthlyNetByLocation: { EU: 7.48, NUE: 8.68, VIE: 8.68, AMS: 8.68, MNZ: 8.68, SIN: 16.2 },
    snapshotsIncluded: true,
  },
  {
    id: "vps-1000-g12.5",
    description: "VPS 1000 G12.5 (4 shared vCPU, 8 GB RAM, 128 GB SSD)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 128,
    cpuType: "shared",
    architecture: "x86",
    monthlyNetByLocation: { EU: 13.51, NUE: 15.61, VIE: 15.61, AMS: 15.61, MNZ: 15.61, SIN: 30.36 },
    snapshotsIncluded: true,
  },
  {
    id: "vps-2000-g12.5",
    description: "VPS 2000 G12.5 (8 shared vCPU, 16 GB RAM, 256 GB SSD)",
    vcpus: 8,
    memoryGb: 16,
    diskGb: 256,
    cpuType: "shared",
    architecture: "x86",
    monthlyNetByLocation: { EU: 25.51, NUE: 29.41, VIE: 29.41, AMS: 29.41, MNZ: 29.41, SIN: 52.29 },
    snapshotsIncluded: true,
  },
  {
    id: "vps-4000-g12.5",
    description: "VPS 4000 G12.5 (12 shared vCPU, 32 GB RAM, 512 GB SSD)",
    vcpus: 12,
    memoryGb: 32,
    diskGb: 512,
    cpuType: "shared",
    architecture: "x86",
    monthlyNetByLocation: { EU: 43.33, NUE: 49.91, VIE: 49.91, AMS: 49.91, MNZ: 49.91, SIN: 86.16 },
    snapshotsIncluded: true,
  },
  {
    id: "vps-8000-g12.5",
    description: "VPS 8000 G12.5 (16 shared vCPU, 64 GB RAM, 1 TB SSD)",
    vcpus: 16,
    memoryGb: 64,
    diskGb: 1024,
    cpuType: "shared",
    architecture: "x86",
    monthlyNetByLocation: {
      EU: 64.34,
      NUE: 74.08,
      VIE: 74.08,
      AMS: 74.08,
      MNZ: 74.08,
      SIN: 121.91,
    },
    snapshotsIncluded: true,
  },

  // ---- VPS ARM64 G12.5 (Ampere ARM64 vCores, NVMe; no SIN) ----
  {
    id: "vps-500-arm-g12.5",
    description: "VPS 500 ARM G12.5 (2 ARM64 vCPU, 4 GB RAM, 64 GB NVMe)",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 64,
    cpuType: "shared",
    architecture: "arm",
    monthlyNetByLocation: { EU: 7.48, NUE: 8.68, VIE: 8.68, AMS: 8.68, MNZ: 8.68 },
    snapshotsIncluded: true,
  },
  {
    id: "vps-1000-arm-g12.5",
    description: "VPS 1000 ARM G12.5 (4 ARM64 vCPU, 8 GB RAM, 128 GB NVMe)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 128,
    cpuType: "shared",
    architecture: "arm",
    monthlyNetByLocation: { EU: 13.51, NUE: 15.61, VIE: 15.61, AMS: 15.61, MNZ: 15.61 },
    snapshotsIncluded: true,
  },
  {
    id: "vps-2000-arm-g12.5",
    description: "VPS 2000 ARM G12.5 (8 ARM64 vCPU, 16 GB RAM, 256 GB NVMe)",
    vcpus: 8,
    memoryGb: 16,
    diskGb: 256,
    cpuType: "shared",
    architecture: "arm",
    monthlyNetByLocation: { EU: 25.51, NUE: 29.41, VIE: 29.41, AMS: 29.41, MNZ: 29.41 },
    snapshotsIncluded: true,
  },

  // ---- Root Server G12.5 (100% dedicated AMD EPYC cores, NVMe; no AMS) ----
  {
    id: "rs-500-g12.5",
    description: "RS 500 G12.5 (2 dedicated AMD EPYC cores, 4 GB RAM, 64 GB NVMe)",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 64,
    cpuType: "dedicated",
    architecture: "x86",
    monthlyNetByLocation: { EU: 11.99, NUE: 13.86, VIE: 13.86, MNZ: 13.86, SIN: 18.3 },
    snapshotsIncluded: true,
  },
  {
    id: "rs-1000-g12.5",
    description: "RS 1000 G12.5 (4 dedicated AMD EPYC cores, 8 GB RAM, 128 GB NVMe)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 128,
    cpuType: "dedicated",
    architecture: "x86",
    monthlyNetByLocation: { EU: 20.5, NUE: 23.65, VIE: 23.65, MNZ: 23.65, SIN: 33.15 },
    snapshotsIncluded: true,
  },
  {
    id: "rs-2000-g12.5",
    description: "RS 2000 G12.5 (8 dedicated AMD EPYC cores, 16 GB RAM, 256 GB NVMe)",
    vcpus: 8,
    memoryGb: 16,
    diskGb: 256,
    cpuType: "dedicated",
    architecture: "x86",
    monthlyNetByLocation: { EU: 38.83, NUE: 44.73, VIE: 44.73, MNZ: 44.73, SIN: 57.81 },
    snapshotsIncluded: true,
  },
  {
    id: "rs-4000-g12.5",
    description: "RS 4000 G12.5 (12 dedicated AMD EPYC cores, 32 GB RAM, 512 GB NVMe)",
    vcpus: 12,
    memoryGb: 32,
    diskGb: 512,
    cpuType: "dedicated",
    architecture: "x86",
    monthlyNetByLocation: { EU: 74.7, NUE: 85.99, VIE: 85.99, MNZ: 85.99, SIN: 100.01 },
    snapshotsIncluded: true,
  },
  {
    id: "rs-8000-g12.5",
    description: "RS 8000 G12.5 (16 dedicated AMD EPYC cores, 64 GB RAM, 1 TB NVMe)",
    vcpus: 16,
    memoryGb: 64,
    diskGb: 1024,
    cpuType: "dedicated",
    architecture: "x86",
    monthlyNetByLocation: { EU: 142.93, NUE: 164.44, VIE: 164.44, MNZ: 164.44, SIN: 174.55 },
    snapshotsIncluded: true,
  },
];

export interface NetcupCatalogOffer {
  id: string;
  description: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  cpuType: "shared" | "dedicated";
  architecture: "x86" | "arm";
  location: NetcupLocation;
  monthly: Money;
  billing: "monthly";
  pricesIncludeVat: false;
  deprecated: false;
  available: true;
  source: "static";
  asOf: IsoDateTime;
}

/** Returns dated static netcup offers for one location, or all supported locations when omitted. */
export function listNetcupStaticOffers(location?: string): NetcupCatalogOffer[] {
  const out: NetcupCatalogOffer[] = [];
  for (const plan of NETCUP_STATIC_CATALOG) {
    const entries = Object.entries(plan.monthlyNetByLocation) as [NetcupLocation, number][];
    for (const [loc, amount] of entries) {
      if (location !== undefined && loc !== location) continue;
      out.push({
        id: plan.id,
        description: plan.description,
        vcpus: plan.vcpus,
        memoryGb: plan.memoryGb,
        diskGb: plan.diskGb,
        cpuType: plan.cpuType,
        architecture: plan.architecture,
        location: loc,
        monthly: { amount, currency: "EUR" },
        billing: "monthly",
        pricesIncludeVat: false,
        deprecated: false,
        available: true,
        source: "static",
        asOf: NETCUP_PRICES_AS_OF,
      });
    }
  }
  return out;
}
