import type { ComputeCatalog, ComputeOffer, ProviderExtras } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  listNetcupStaticOffers,
  NETCUP_IPV4_MONTHLY_EUR,
  NETCUP_PRICES_AS_OF,
  type NetcupLocation,
} from "./static-prices";

const NETCUP_LOCATIONS: readonly NetcupLocation[] = ["NUE", "VIE", "AMS", "MNZ", "SIN", "EU"];

/**
 * netcup's catalogue over the dated G12.5 table in `static-prices.ts` (`source: "static"`).
 * netcup has no public pricing API, so prices come from netcup.com read on `NETCUP_PRICES_AS_OF`.
 */
export class StaticNetcupCatalog implements ComputeCatalog {
  readonly provider = "netcup" as const;
  readonly asOf = NETCUP_PRICES_AS_OF;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    if (location !== undefined && !NETCUP_LOCATIONS.includes(location as NetcupLocation)) {
      return [];
    }
    return listNetcupStaticOffers(location as NetcupLocation | undefined).map((offer) => ({
      provider: "netcup",
      id: offer.id,
      description: offer.description,
      vcpus: offer.vcpus,
      memoryGb: offer.memoryGb,
      diskGb: offer.diskGb,
      cpuType: offer.cpuType,
      architecture: offer.architecture,
      location: offer.location,
      monthly: offer.monthly,
      billing: offer.billing,
      pricesIncludeVat: offer.pricesIncludeVat,
      deprecated: offer.deprecated,
      available: offer.available,
      source: offer.source,
      asOf: offer.asOf,
    }));
  }

  /** The public IPv4 address, billed beside the plan; snapshots included; no provider backups. */
  async extras(location: string): Promise<ProviderExtras> {
    if (!NETCUP_LOCATIONS.includes(location as NetcupLocation)) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown netcup location: ${location}.`, {
        hint: `Use one of ${NETCUP_LOCATIONS.join(", ")}.`,
      });
    }
    return {
      ipv4Monthly: { amount: NETCUP_IPV4_MONTHLY_EUR, currency: "EUR" },
      snapshotsIncluded: true,
      pricesIncludeVat: false,
      source: "static",
      asOf: NETCUP_PRICES_AS_OF,
    };
  }
}
