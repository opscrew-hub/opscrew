/**
 * Dated static fallback for Hetzner Cloud prices.
 *
 * Source: Hetzner Docs, "Hetzner Price Adjustment 15 June 2026"
 * (https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/), "Cloud
 * servers" tables, prices valid for orders from 2026-06-15; checked against the live Cloud API on
 * 2026-10-14 (`static-prices.live.test.ts`), which added cpx02 and cpx12 in the EU and corrected
 * ccx63 in the USA. Monthly, EUR, net (excluding VAT) and excluding the primary IPv4. Live API
 * prices always win when a token works.
 *
 * Hourly prices: the Cloud API's `price_hourly` (net), read on 2026-11-20 in fsn1/nbg1, ash/hil and
 * sin; they are the published hourly prices of https://www.hetzner.com/cloud/ without the primary
 * IPv4's €0.0008 an hour (the pages show both together). Hetzner bills each started hour up to the
 * monthly price (https://docs.hetzner.com/cloud/billing/faq/).
 *
 * Read again on 2026-12-12 from https://www.hetzner.com/cloud/cost-optimized/ (080 research,
 * "Hetzner"), https://www.hetzner.com/cloud/regular-performance/ and
 * https://www.hetzner.com/cloud/general-purpose/, whose prices hold the primary IPv4's €0.50 a month
 * and €0.0008 an hour: less that, every NBG1, Ashburn, Hillsboro and Singapore price they show is
 * the table's. HEL1 sells the CPX and CCX types for less (Hetzner's HEL1 price cut of 2026-11-10,
 * per its press page), so each has HEL1's own price ({@link StaticServerType.hel1}); the
 * cost-optimized and Arm lines cost the same there. The pages show no FSN1 price for cpx22 and up or
 * for the CCX types, so FSN1 keeps the EU group's (NBG1's).
 */
export const STATIC_PRICES_AS_OF = "2026-10-14T00:00:00.000Z";

/** When HEL1's own prices ({@link StaticServerType.hel1}) were read from hetzner.com. */
export const STATIC_HEL1_PRICES_AS_OF = "2026-12-12T00:00:00.000Z";

/** Price group a location belongs to in Hetzner's price list. */
export type StaticPriceGroup = "eu" | "us" | "sin";

export interface StaticLocation {
  /** Hetzner location id, for example `nbg1`. */
  id: string;
  /** City, for example `Nuremberg`. */
  name: string;
  /** Country code, checked against the API by the live price test. */
  country: string;
  group: StaticPriceGroup;
}

export const STATIC_LOCATIONS: readonly StaticLocation[] = [
  { id: "fsn1", name: "Falkenstein", country: "DE", group: "eu" },
  { id: "nbg1", name: "Nuremberg", country: "DE", group: "eu" },
  { id: "hel1", name: "Helsinki", country: "FI", group: "eu" },
  { id: "ash", name: "Ashburn", country: "US", group: "us" },
  { id: "hil", name: "Hillsboro", country: "US", group: "us" },
  { id: "sin", name: "Singapore", country: "SG", group: "sin" },
];

export interface StaticServerType {
  name: string;
  vcpus: number;
  memoryGb: number;
  diskGb: number;
  cpuType: "shared" | "dedicated";
  architecture: "x86" | "arm";
  /**
   * Net EUR price per price group, a month (the cap) and an hour; a missing group means the type is
   * not sold (or the price is unknown) there.
   */
  prices: Partial<Record<StaticPriceGroup, readonly [monthly: number, hourly: number]>>;
  /**
   * HEL1's own net EUR price, a month and an hour, where it is lower than the `eu` group's. The
   * pages give one hourly price per type, HEL1's (its monthly over {@link HOURS_TO_MONTHLY_CAP});
   * the table's is that less the IPv4's €0.0008.
   */
  hel1?: readonly [monthly: number, hourly: number];
}

function type(
  name: string,
  vcpus: number,
  memoryGb: number,
  diskGb: number,
  prices: StaticServerType["prices"],
  hel1?: StaticServerType["hel1"],
): StaticServerType {
  const cpuType = name.startsWith("ccx") ? "dedicated" : "shared";
  const architecture = name.startsWith("cax") ? "arm" : "x86";
  return {
    name,
    vcpus,
    memoryGb,
    diskGb,
    cpuType,
    architecture,
    prices,
    ...(hel1 === undefined ? {} : { hel1 }),
  };
}

/**
 * A server type's static price in a location, a month and an hour, with the date it was read:
 * HEL1's own where the table has one, else the location's group's; undefined where it isn't sold.
 */
export function staticPrice(
  type: StaticServerType,
  location: StaticLocation,
): { price: readonly [monthly: number, hourly: number]; asOf: string; hel1: boolean } | undefined {
  if (location.id === "hel1" && type.hel1 !== undefined) {
    return { price: type.hel1, asOf: STATIC_HEL1_PRICES_AS_OF, hel1: true };
  }
  const price = type.prices[location.group];
  return price === undefined ? undefined : { price, asOf: STATIC_PRICES_AS_OF, hel1: false };
}

/** Server types with their price per group (research.md "Hetzner prices", refreshed 2026-10-14). */
export const STATIC_SERVER_TYPES: readonly StaticServerType[] = [
  // Cost-optimized (shared, x86) — EU only.
  type("cx23", 2, 4, 40, { eu: [5.49, 0.0088] }),
  type("cx33", 4, 8, 80, { eu: [8.49, 0.0136] }),
  type("cx43", 8, 16, 160, { eu: [15.99, 0.0256] }),
  type("cx53", 16, 32, 320, { eu: [29.49, 0.0473] }),
  // Regular performance (shared, x86), current generation — EU and Singapore.
  type("cpx02", 1, 1, 20, { eu: [5.99, 0.0096], sin: [7.49, 0.012] }, [4.99, 0.008]),
  type("cpx12", 1, 2, 40, { eu: [11.49, 0.0184], sin: [15.49, 0.0248] }, [9.49, 0.0152]),
  type("cpx22", 2, 4, 80, { eu: [19.49, 0.0312], sin: [26.49, 0.0425] }, [16.49, 0.0264]),
  type("cpx32", 4, 8, 160, { eu: [35.49, 0.0569], sin: [48.99, 0.0785] }, [29.99, 0.0481]),
  type("cpx42", 8, 16, 320, { eu: [69.49, 0.1114], sin: [93.49, 0.1498] }, [58.99, 0.0945]),
  type("cpx52", 12, 24, 480, { eu: [100.49, 0.161], sin: [134.49, 0.2155] }, [84.99, 0.1362]),
  type("cpx62", 16, 32, 640, { eu: [129.99, 0.2083], sin: [171.99, 0.2756] }, [110.49, 0.1771]),
  // Regular performance (shared, x86), previous generation — USA.
  type("cpx11", 2, 2, 40, { us: [17.49, 0.028] }),
  type("cpx21", 3, 4, 80, { us: [31.99, 0.0513] }),
  type("cpx31", 4, 8, 160, { us: [62.49, 0.1001] }),
  type("cpx41", 8, 16, 240, { us: [120.49, 0.1931] }),
  type("cpx51", 16, 32, 360, { us: [237.99, 0.3814] }),
  // General purpose (dedicated, x86) — all groups.
  type(
    "ccx13",
    2,
    8,
    80,
    { eu: [42.99, 0.0689], us: [43.49, 0.0697], sin: [53.99, 0.0865] },
    [36.49, 0.0585],
  ),
  type(
    "ccx23",
    4,
    16,
    160,
    { eu: [85.99, 0.1378], us: [87.49, 0.1402], sin: [108.49, 0.1739] },
    [72.99, 0.117],
  ),
  type(
    "ccx33",
    8,
    32,
    240,
    { eu: [138.49, 0.2219], us: [140.99, 0.2259], sin: [174.49, 0.2796] },
    [117.49, 0.1883],
  ),
  type(
    "ccx43",
    16,
    64,
    360,
    { eu: [275.99, 0.4423], us: [279.49, 0.4479], sin: [340.99, 0.5465] },
    [234.49, 0.3758],
  ),
  type(
    "ccx53",
    32,
    128,
    600,
    { eu: [533.49, 0.855], us: [538.49, 0.863], sin: [651.99, 1.0449] },
    [452.99, 0.7259],
  ),
  type(
    "ccx63",
    48,
    192,
    960,
    { eu: [853.49, 1.3678], us: [859.99, 1.3782], sin: [1036.49, 1.661] },
    [724.99, 1.1618],
  ),
  // ARM (shared) — EU only. Listed for completeness; design excludes ARM.
  type("cax11", 2, 4, 40, { eu: [5.99, 0.0096] }),
  type("cax21", 4, 8, 80, { eu: [10.49, 0.0168] }),
  type("cax31", 8, 16, 160, { eu: [20.99, 0.0336] }),
  type("cax41", 16, 32, 320, { eu: [40.99, 0.0657] }),
];

/** Static extras: primary IPv4 per month (net EUR; the Cloud API's price, read 2026-11-20). */
export const STATIC_IPV4_MONTHLY_EUR = 0.5;
/** The primary IPv4 per started hour, up to {@link STATIC_IPV4_MONTHLY_EUR} (Cloud API, 2026-11-20). */
export const STATIC_IPV4_HOURLY_EUR = 0.0008;
/** Automated backups cost this percentage of the server price, a month and an hour. */
export const STATIC_BACKUP_PERCENT = 20;
/**
 * A snapshot per GB per month (net EUR): https://www.hetzner.com/cloud/ ("Snapshots") and the Cloud
 * API's `image.price_per_gb_month`, both read 2026-11-20.
 */
export const STATIC_SNAPSHOT_PER_GB_MONTH_EUR = 0.0143;
/** Hours after which each of Hetzner's published hourly prices reaches its monthly price. */
export const HOURS_TO_MONTHLY_CAP = 624;
/**
 * A snapshot per GB per hour, derived: Hetzner bills a snapshot for the fraction of the month it
 * exists (https://docs.hetzner.com/cloud/billing/faq/) and publishes no hourly price, so this is the
 * monthly price over the 624 hours after which every hourly price Hetzner publishes (each server
 * type's, the primary IPv4's) reaches its monthly price.
 */
export const STATIC_SNAPSHOT_PER_GB_HOUR_EUR =
  STATIC_SNAPSHOT_PER_GB_MONTH_EUR / HOURS_TO_MONTHLY_CAP;

/**
 * Dated static published prices for Hetzner Cloud Load Balancers (EU locations, net EUR excl. VAT).
 *
 * Source: https://www.hetzner.com/cloud/load-balancer read 2026-12-03 (lb11 €7.49, lb21 €21.49,
 * lb31 €42.99 excl. VAT). Hourly billed up to the monthly cap; single source of truth for Hetzner
 * load balancer pricing.
 */
export const STATIC_LB_PRICES_AS_OF = "2026-12-03T00:00:00.000Z";
export const STATIC_LB_PRICING_SOURCE = "https://www.hetzner.com/cloud/load-balancer";
export const STATIC_LB_PRICES_EUR: Readonly<Record<string, number>> = {
  lb11: 7.49,
  lb21: 21.49,
  lb31: 42.99,
};

/**
 * Dated static published price for Hetzner Cloud Volumes (net EUR per GB per month, excl. VAT).
 *
 * Source: https://www.hetzner.com/cloud ("Volumes"), read 2026-12-11 (€0.0572/GB/month net, billed
 * hourly up to the monthly cap). Live API prices (`GET /pricing`, `volume.price_per_gb_month`)
 * always win when a token works.
 */
export const STATIC_VOLUME_PER_GB_MONTH_EUR = 0.0572;
export const STATIC_VOLUME_PRICES_AS_OF = "2026-12-11T00:00:00.000Z";
export const STATIC_VOLUME_PRICING_SOURCE = "https://www.hetzner.com/cloud";
