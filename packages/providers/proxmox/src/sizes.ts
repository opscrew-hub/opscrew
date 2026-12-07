import type { ComputeCatalog, ComputeOffer, ProviderExtras, ProviderId } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";

/** Fixed Proxmox VE location representing the node holding the user's prepared template (074 design 10). */
export const PROXMOX_LOCATION = "node";

/** Date the static Proxmox VE ladder definition was recorded. */
export const PROXMOX_CATALOG_AS_OF = "2026-12-07T00:00:00.000Z";

/** Bounds matching `module/variables.tf` so custom sizes validated here also pass OpenTofu/Terraform. */
export const PROXMOX_SIZE_LIMITS = {
  minCores: 1,
  maxCores: 128,
  minMemoryGb: 1,
  maxMemoryGb: 1024,
  minDiskGb: 10,
  maxDiskGb: 16384,
} as const;

const SIZE_PATTERN = /^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$/;

export interface ProxmoxVmSize {
  id: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
}

/** Fixed sizing ladder for Proxmox VE VMs (074 design 9, FR-7407). */
export const PROXMOX_SIZE_LADDER: readonly (ProxmoxVmSize & { description: string })[] = [
  {
    id: "c1-m2-d20",
    description: "Small VM — 1 vCPU, 2 GiB RAM, 20 GiB disk (your own hardware)",
    vcpus: 1,
    memoryGb: 2,
    diskGb: 20,
  },
  {
    id: "c2-m4-d40",
    description: "Medium VM — 2 vCPU, 4 GiB RAM, 40 GiB disk (your own hardware)",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 40,
  },
  {
    id: "c4-m8-d80",
    description: "Large VM — 4 vCPU, 8 GiB RAM, 80 GiB disk (your own hardware)",
    vcpus: 4,
    memoryGb: 8,
    diskGb: 80,
  },
  {
    id: "c8-m16-d160",
    description: "XL VM — 8 vCPU, 16 GiB RAM, 160 GiB disk (your own hardware)",
    vcpus: 8,
    memoryGb: 16,
    diskGb: 160,
  },
];

/**
 * Parses and validates a Proxmox VE VM size tag (`c<cores>-m<GiB>-d<GiB>`).
 * Refuses malformed, zero, too-small disk (<10 GiB), or oversized values.
 */
export function parseProxmoxSize(raw: string): ProxmoxVmSize {
  const id = raw.trim();
  const match = SIZE_PATTERN.exec(id);
  if (!match) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Proxmox VE server size "${raw}": expected c<cores>-m<GiB>-d<GiB> (for example c2-m4-d40).`,
      {
        hint: `Choose one of ${PROXMOX_SIZE_LADDER.map((r) => r.id).join(", ")} or a custom c<cores>-m<GiB>-d<GiB> value.`,
      },
    );
  }
  const vcpus = Number.parseInt(match[1] ?? "0", 10);
  const memoryGb = Number.parseInt(match[2] ?? "0", 10);
  const diskGb = Number.parseInt(match[3] ?? "0", 10);

  if (vcpus < PROXMOX_SIZE_LIMITS.minCores || vcpus > PROXMOX_SIZE_LIMITS.maxCores) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Proxmox VE size "${id}" requests ${vcpus} cores (allowed: ${PROXMOX_SIZE_LIMITS.minCores}..${PROXMOX_SIZE_LIMITS.maxCores}).`,
    );
  }
  if (memoryGb < PROXMOX_SIZE_LIMITS.minMemoryGb || memoryGb > PROXMOX_SIZE_LIMITS.maxMemoryGb) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Proxmox VE size "${id}" requests ${memoryGb} GiB memory (allowed: ${PROXMOX_SIZE_LIMITS.minMemoryGb}..${PROXMOX_SIZE_LIMITS.maxMemoryGb}).`,
    );
  }
  if (diskGb < PROXMOX_SIZE_LIMITS.minDiskGb || diskGb > PROXMOX_SIZE_LIMITS.maxDiskGb) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Proxmox VE size "${id}" requests ${diskGb} GiB disk (allowed: ${PROXMOX_SIZE_LIMITS.minDiskGb}..${PROXMOX_SIZE_LIMITS.maxDiskGb}).`,
    );
  }
  return { id, vcpus, memoryGb, diskGb };
}

// T7409 registers "proxmox" in generated CloudProviderId via `pnpm gen:providers`.
const PROXMOX_PROVIDER_ID = "proxmox" as ProviderId;

/**
 * Offline static catalogue of Proxmox VE VM sizing rungs (074 design 9 & 10).
 * Every rung is offered at location `"node"` for `{ amount: 0, currency: "EUR" }` (`source: "static"`).
 */
export class StaticProxmoxCatalog implements ComputeCatalog {
  readonly provider: ProviderId = PROXMOX_PROVIDER_ID;
  readonly asOf = PROXMOX_CATALOG_AS_OF;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    if (location !== undefined && location !== PROXMOX_LOCATION) return [];
    return PROXMOX_SIZE_LADDER.map((rung) => ({
      provider: PROXMOX_PROVIDER_ID,
      id: rung.id,
      description: rung.description,
      vcpus: rung.vcpus,
      memoryGb: rung.memoryGb,
      diskGb: rung.diskGb,
      cpuType: "dedicated",
      architecture: "x86",
      location: PROXMOX_LOCATION,
      monthly: { amount: 0, currency: "EUR" },
      billing: "monthly",
      pricesIncludeVat: false,
      deprecated: false,
      available: true,
      source: "static",
      asOf: PROXMOX_CATALOG_AS_OF,
    }));
  }

  async extras(location: string): Promise<ProviderExtras> {
    if (location !== PROXMOX_LOCATION) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Unknown Proxmox VE location "${location}": use "${PROXMOX_LOCATION}".`,
      );
    }
    return {
      snapshotsIncluded: true,
      pricesIncludeVat: false,
      source: "static",
      asOf: PROXMOX_CATALOG_AS_OF,
    };
  }
}
