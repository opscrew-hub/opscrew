import type { ComputeCatalog, ComputeOffer, ProviderExtras } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  listOvhcloudVpsStaticOffers,
  OVHCLOUD_VPS_LOCATIONS,
  type OvhcloudVpsLocation,
  STATIC_PRICES_AS_OF,
} from "./static-prices";

/**
 * Dated static catalogue of OVHcloud VPS 2027 plans (`vps-2027-model1`..`vps-2027-model4`), billed
 * monthly (`P1M`, `pricing_mode = "default"`, no commitment, EUR net of VAT).
 */
export class StaticOvhcloudVpsCatalog implements ComputeCatalog {
  readonly provider = "ovhcloudvps" as const;
  readonly asOf = STATIC_PRICES_AS_OF;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    if (
      location !== undefined &&
      !(OVHCLOUD_VPS_LOCATIONS as readonly string[]).includes(location)
    ) {
      return [];
    }
    return listOvhcloudVpsStaticOffers(location as OvhcloudVpsLocation | undefined);
  }

  /** No provider auto-backups; IPv4 & IPv6 included in the monthly VPS price. */
  async extras(location: string): Promise<ProviderExtras> {
    if (!(OVHCLOUD_VPS_LOCATIONS as readonly string[]).includes(location)) {
      throw new OpsCrewError("INVALID_INPUT", `Unknown OVHcloud VPS location: ${location}.`, {
        hint: `Use one of ${OVHCLOUD_VPS_LOCATIONS.join(", ")}.`,
      });
    }
    return {
      snapshotsIncluded: true,
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    };
  }
}
