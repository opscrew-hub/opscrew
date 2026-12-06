import type { IsoDateTime, Money } from "@opscrew/contracts";

/** Date the official netcup.com G12.5 product pages were read (specs/063-netcup/research.md). */
export const NETCUP_PRICES_AS_OF: IsoDateTime = "2026-12-06T00:00:00Z";

/** One-time setup fee on 1-month flexible netcup contracts (EUR net excl. VAT; €5.00 incl. 19% VAT). */
export const NETCUP_1M_SETUP_FEE_EUR = 4.2;

export type NetcupLocation = "NUE" | "VIE" | "AMS" | "MNZ" | "SIN" | "EU";

export interface NetcupStaticOffer {
  id: string;
  description: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  cpuType: "shared" | "dedicated";
  architecture: "x86" | "arm";
  /** Net EUR/month (excl. VAT) on a 1-month flexible contract, per supported location. */
  monthlyNetByLocation: Readonly<Partial<Record<NetcupLocation, number>>>;
  setupFeeNetEur: number;
  /** Copy-on-write snapshots are included in every plan (exact slot cap verified per plan in SCP). */
  snapshotsIncluded: true;
}

/**
 * Verified G12.5 1-month flexible prices read from `netcup.com` SSR catalog on 2026-12-06,
 * converted from 19% German VAT gross to net EUR (`Math.round((gross / 1.19) * 100) / 100`).
 * 12M (~13% off) and 24M (~26% off) contracts have €0 setup fee.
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
    monthlyNetByLocation: { EU: 6.29, NUE: 7.29, VIE: 7.29, AMS: 7.29, MNZ: 7.29, SIN: 13.61 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 11.35, NUE: 13.12, VIE: 13.12, AMS: 13.12, MNZ: 13.12, SIN: 25.51 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 21.44, NUE: 24.71, VIE: 24.71, AMS: 24.71, MNZ: 24.71, SIN: 43.94 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 36.41, NUE: 41.94, VIE: 41.94, AMS: 41.94, MNZ: 41.94, SIN: 72.4 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
      EU: 54.07,
      NUE: 62.25,
      VIE: 62.25,
      AMS: 62.25,
      MNZ: 62.25,
      SIN: 102.45,
    },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 6.29, NUE: 7.29, VIE: 7.29, AMS: 7.29, MNZ: 7.29 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 11.35, NUE: 13.12, VIE: 13.12, AMS: 13.12, MNZ: 13.12 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 21.44, NUE: 24.71, VIE: 24.71, AMS: 24.71, MNZ: 24.71 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 10.08, NUE: 11.65, VIE: 11.65, MNZ: 11.65, SIN: 15.38 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 17.23, NUE: 19.87, VIE: 19.87, MNZ: 19.87, SIN: 27.86 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 32.63, NUE: 37.59, VIE: 37.59, MNZ: 37.59, SIN: 48.58 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 62.77, NUE: 72.26, VIE: 72.26, MNZ: 72.26, SIN: 84.04 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
    monthlyNetByLocation: { EU: 120.11, NUE: 138.18, VIE: 138.18, MNZ: 138.18, SIN: 146.68 },
    setupFeeNetEur: NETCUP_1M_SETUP_FEE_EUR,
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
  setupFee: Money;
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
        setupFee: { amount: plan.setupFeeNetEur, currency: "EUR" },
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
