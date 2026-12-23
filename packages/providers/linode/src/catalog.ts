import type { ComputeCatalog, ComputeOffer, ProviderExtras } from "@opscrew/contracts";
import type { LinodeClient, LinodeType } from "./client";
import {
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  SNAPSHOT_PRICE_AS_OF,
  STATIC_BACKUP_PERCENT,
  STATIC_LOCATIONS,
  STATIC_PRICES_AS_OF,
  staticLinodeOffers,
} from "./static-prices";

const INCLUDED_CLASSES = new Set(["nanode", "standard", "dedicated"]);
/** Akamai Cloud's monthly billing cap horizon, used to derive monthly estimates for hourly-only plans. */
const HOURS_A_MONTH = 730;

function toOffers(
  type: LinodeType,
  locations: readonly string[],
  asOf: string,
  isAvailable: (location: string, planId: string) => boolean,
): ComputeOffer[] {
  if (!INCLUDED_CLASSES.has(type.class) || type.memory < 1024) return [];
  const overrides = new Map((type.region_prices ?? []).map((r) => [r.id, r]));
  const backups = type.addons?.backups;
  const backupOverrides = new Map((backups?.region_prices ?? []).map((r) => [r.id, r]));
  const cpuType = type.class === "dedicated" ? "dedicated" : "shared";
  const memoryGb = Math.round((type.memory / 1024) * 10) / 10;
  const diskGb = Math.round(type.disk / 1024);

  const out: ComputeOffer[] = [];
  for (const location of locations) {
    const regional = overrides.get(location);
    // When a regional override exists (even with monthly: null), never leak the base monthly price.
    const hourly = regional ? (regional.hourly ?? undefined) : (type.price.hourly ?? undefined);
    const explicitMonthly = regional
      ? (regional.monthly ?? undefined)
      : (type.price.monthly ?? undefined);
    // Hourly-only Linode plans (e.g. g8-dedicated-*) return monthly: null with a positive hourly
    // rate; derive their 730-hour monthly estimate so they stay comparable alongside capped plans.
    const monthly =
      explicitMonthly ??
      (hourly !== undefined ? Math.round(hourly * HOURS_A_MONTH * 100) / 100 : undefined);
    if (monthly === undefined) continue;

    const offer: ComputeOffer = {
      provider: "linode",
      id: type.id,
      description:
        type.label ?? `${type.id} (${type.vcpus} vCPU, ${memoryGb} GB RAM, ${diskGb} GB SSD)`,
      vcpus: type.vcpus,
      memoryGb,
      diskGb,
      cpuType,
      architecture: "x86",
      location,
      monthly: { amount: monthly, currency: "USD" },
      billing: "hourly",
      pricesIncludeVat: false,
      deprecated: false,
      available: isAvailable(location, type.id),
      source: "live",
      asOf,
    };
    if (hourly !== undefined) offer.hourly = { amount: hourly, currency: "USD" };
    // The region's own backup price, never the base one where the region has an entry.
    const backupsMonthly = (backupOverrides.get(location) ?? backups?.price)?.monthly ?? undefined;
    if (backupsMonthly !== undefined) {
      offer.backupsMonthly = { amount: backupsMonthly, currency: "USD" };
    }
    out.push(offer);
  }
  return out;
}

/**
 * Live Linode pricing catalog backed by public `GET /v4/linode/types` joined with
 * `GET /v4/regions/{region}/availability` (or `GET /v4/regions/availability` for all regions).
 */
export class LinodeCatalog implements ComputeCatalog {
  readonly provider = "linode" as const;
  private typesPromise?: Promise<LinodeType[]>;

  constructor(
    private readonly client: LinodeClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private loadTypes(): Promise<LinodeType[]> {
    this.typesPromise ??= this.client.listTypes().catch((err: unknown) => {
      this.typesPromise = undefined;
      throw err;
    });
    return this.typesPromise;
  }

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    const [types, availability] = await Promise.all([
      this.loadTypes(),
      this.client.listRegionAvailability(location),
    ]);
    if (availability.length === 0) return [];

    const asOf = this.now().toISOString();
    const availByRegionPlan = new Map<string, boolean>();
    const knownRegions = new Set<string>();
    for (const row of availability) {
      knownRegions.add(row.region);
      availByRegionPlan.set(`${row.region}\0${row.plan}`, row.available);
    }

    const locations =
      location !== undefined
        ? knownRegions.has(location)
          ? [location]
          : []
        : STATIC_LOCATIONS.filter((loc) => knownRegions.has(loc));
    if (locations.length === 0) return [];

    return types.flatMap((type) =>
      toOffers(
        type,
        locations,
        asOf,
        (loc, planId) => availByRegionPlan.get(`${loc}\0${planId}`) ?? false,
      ),
    );
  }

  async extras(_location: string): Promise<ProviderExtras> {
    const asOf = this.now().toISOString();
    return {
      backupPercent: STATIC_BACKUP_PERCENT,
      snapshotPerGbMonth: SNAPSHOT_PER_GB_MONTH,
      snapshotPerGbHour: SNAPSHOT_PER_GB_HOUR,
      snapshotRateAsOf: SNAPSHOT_PRICE_AS_OF,
      pricesIncludeVat: false,
      source: "live",
      asOf,
    };
  }
}

/** Offline static fallback catalog for Linode. */
export class StaticLinodeCatalog implements ComputeCatalog {
  readonly provider = "linode" as const;

  async listOffers(location?: string): Promise<ComputeOffer[]> {
    return staticLinodeOffers(location);
  }

  async extras(_location: string): Promise<ProviderExtras> {
    return {
      backupPercent: STATIC_BACKUP_PERCENT,
      snapshotPerGbMonth: SNAPSHOT_PER_GB_MONTH,
      snapshotPerGbHour: SNAPSHOT_PER_GB_HOUR,
      snapshotRateAsOf: SNAPSHOT_PRICE_AS_OF,
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    };
  }
}
