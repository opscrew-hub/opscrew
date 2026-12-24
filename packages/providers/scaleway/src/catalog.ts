import type { ComputeCatalog, ComputeOffer, ProviderExtras } from "@opscrew/contracts";
import type { ScalewayCatalogProduct, ScalewayClient, ScalewayProductServerSpec } from "./client";
import {
  HOURS_A_MONTH,
  IPV4_HOURLY,
  IPV4_MONTHLY,
  isSupportedScalewayZone,
  LOCAL_VOLUME_PER_GB_HOUR,
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_PRICES_AS_OF,
  SUPPORTED_ZONES,
  scalewayServerRateEur,
  staticScalewayOffers,
} from "./static-prices";

const INCLUDED_PREFIXES = ["DEV1-", "GP1-"] as const;

function isIncludedType(typeId: string): boolean {
  return INCLUDED_PREFIXES.some((prefix) => typeId.startsWith(prefix));
}

function retailAmountEur(product: ScalewayCatalogProduct): number | undefined {
  const rp = product.price?.retail_price;
  if (rp?.currency_code !== "EUR") return undefined;
  const amount = rp.units + rp.nanos / 1_000_000_000;
  return amount > 0 ? amount : undefined;
}

/** What Scaleway's public catalogue charges for an hour in one zone, in EUR before VAT. */
export interface ScalewayZoneRates {
  /** By commercial type, without its disk and its address. */
  compute: Map<string, number>;
  /** A gigabyte of local disk. */
  diskGb?: number;
  /** A public IPv4 address. */
  ipv4?: number;
  /** A gigabyte of a local disk's snapshot. */
  snapshotGb?: number;
}

/** Reads the rates of `zone` from the products the catalogue has for it. */
export function zoneRates(
  products: readonly ScalewayCatalogProduct[],
  zone: string,
): ScalewayZoneRates {
  const rates: ScalewayZoneRates = { compute: new Map() };
  for (const product of products) {
    if (product.status !== "general_availability") continue;
    const amount = retailAmountEur(product);
    if (amount === undefined) continue;
    if (product.sku === `/instance/volume/l_ssd/${zone}`) rates.diskGb = amount;
    else if (product.sku === `/network/ipam/ipv4/${zone}`) rates.ipv4 = amount;
    else if (product.sku === `/instance/snapshot/l_ssd/${zone}`) rates.snapshotGb = amount;
    else if (product.unit_of_measure?.unit === "hour") {
      const offerId = product.properties?.instance?.offer_id;
      if (offerId) rates.compute.set(offerId, amount);
    }
  }
  return rates;
}

/** The local disk that a server of this type may have, in GB; 0 when it has none. */
export function localDiskGb(spec: ScalewayProductServerSpec | undefined): number {
  return Math.round((spec?.volumes_constraint?.max_size ?? 0) / 1_000_000_000);
}

/**
 * Live Scaleway pricing and zonal availability catalog backed by Scaleway's public unauthenticated
 * Instance API (`/products/servers`, `/products/servers/availability`) joined with the Public
 * Product Catalog API (`/product-catalog/v2alpha1/public-catalog/products`).
 *
 * Scaleway bills compute, local SSD (`l_ssd`) root storage (`/instance/volume/l_ssd/<zone>`), and
 * routed IPv4 (`/network/ipam/ipv4/<zone>`) separately. Each offer's hourly and monthly price
 * includes both the compute SKU and the provisioned `l_ssd` root disk on the same 730-hour basis,
 * while routed IPv4 is carried through {@link extras}.
 */
export class ScalewayCatalog implements ComputeCatalog {
  readonly provider = "scaleway" as const;

  constructor(
    private readonly client: ScalewayClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async offersForZone(zone: string, asOf: string): Promise<ComputeOffer[]> {
    if (!isSupportedScalewayZone(zone)) return [];

    const [specs, availability, catalogProducts] = await Promise.all([
      this.client.listProductServers(zone),
      this.client.listProductAvailability(zone),
      this.client.listPublicCatalogProducts(zone),
    ]);
    if (!specs || !availability) return [];

    const rates = zoneRates(catalogProducts, zone);
    const localVolumePerGbHour = rates.diskGb ?? LOCAL_VOLUME_PER_GB_HOUR.amount;
    const source: ComputeOffer["source"] = rates.diskGb !== undefined ? "live" : "static";
    const offerAsOf = rates.diskGb !== undefined ? asOf : STATIC_PRICES_AS_OF;

    const offers: ComputeOffer[] = [];
    for (const [typeId, spec] of Object.entries(specs)) {
      if (!isIncludedType(typeId)) continue;
      if (spec.arch !== "x86_64" || (spec.gpu ?? 0) > 0) continue;
      const computeHourly = rates.compute.get(typeId);
      if (computeHourly === undefined) continue;

      const memoryGb = Math.round((spec.ram / 1_073_741_824) * 10) / 10;
      if (memoryGb < 1) continue;
      const diskGb = localDiskGb(spec);
      if (diskGb <= 0) continue;

      const rate = scalewayServerRateEur(computeHourly, diskGb, localVolumePerGbHour);
      const availStatus = availability[typeId];
      const available = availStatus === "available" || availStatus === "scarce";

      offers.push({
        provider: "scaleway",
        id: typeId,
        description: `${typeId} (${spec.ncpus} vCPU, ${memoryGb} GB RAM, ${diskGb} GB local SSD)`,
        vcpus: spec.ncpus,
        memoryGb,
        diskGb,
        cpuType: typeId.startsWith("GP1-") ? "dedicated" : "shared",
        architecture: "x86",
        location: zone,
        monthly: { amount: rate.monthly, currency: "EUR" },
        billing: "hourly",
        hourly: { amount: rate.hourly, currency: "EUR" },
        pricesIncludeVat: false,
        deprecated: spec.end_of_service === true,
        available,
        source,
        asOf: offerAsOf,
      });
    }
    return offers;
  }

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    const asOf = this.now().toISOString();
    if (location !== undefined) {
      return this.offersForZone(location, asOf);
    }
    const perZone = await Promise.all(
      SUPPORTED_ZONES.map((zone) => this.offersForZone(zone, asOf)),
    );
    return perZone.flat();
  }

  async extras(location: string): Promise<ProviderExtras> {
    const asOf = this.now().toISOString();
    let ipv4Hourly = IPV4_HOURLY.amount;
    let snapshotHour = SNAPSHOT_PER_GB_HOUR.amount;

    try {
      const rates = zoneRates(await this.client.listPublicCatalogProducts(location), location);
      ipv4Hourly = rates.ipv4 ?? ipv4Hourly;
      snapshotHour = rates.snapshotGb ?? snapshotHour;
    } catch {
      // Fall back to dated published rates if the public catalog extras lookup fails.
    }

    return {
      ipv4Hourly: { amount: ipv4Hourly, currency: "EUR" },
      ipv4Monthly: {
        amount: Math.round(ipv4Hourly * HOURS_A_MONTH * 100) / 100,
        currency: "EUR",
      },
      backupPercent: 0,
      snapshotPerGbHour: { amount: snapshotHour, currency: "EUR" },
      snapshotPerGbMonth: {
        amount: Math.round(snapshotHour * HOURS_A_MONTH * 10_000) / 10_000,
        currency: "EUR",
      },
      snapshotRateAsOf: STATIC_PRICES_AS_OF,
      pricesIncludeVat: false,
      source: "live",
      asOf,
    };
  }
}

/** Offline dated static catalog fallback for Scaleway. */
export class StaticScalewayCatalog implements ComputeCatalog {
  readonly provider = "scaleway" as const;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    return staticScalewayOffers(location);
  }

  async extras(_location: string): Promise<ProviderExtras> {
    return {
      ipv4Hourly: IPV4_HOURLY,
      ipv4Monthly: IPV4_MONTHLY,
      backupPercent: 0,
      snapshotPerGbHour: SNAPSHOT_PER_GB_HOUR,
      snapshotPerGbMonth: SNAPSHOT_PER_GB_MONTH,
      snapshotRateAsOf: STATIC_PRICES_AS_OF,
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    };
  }
}
