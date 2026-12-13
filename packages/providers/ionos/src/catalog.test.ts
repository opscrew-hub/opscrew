import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { CUBE_NOTE, IonosCatalog } from "./catalog";
import {
  HOURS_A_MONTH,
  HOURS_PER_30_DAYS,
  IONOS_LOCATIONS,
  STATIC_PRICES_AS_OF,
  STATIC_RATES,
  STATIC_SIZES,
  TRAFFIC_INCLUDED_GB_A_MONTH,
} from "./static-prices";

/**
 * The sizes, as `[id, vCPUs, GB of memory, GB of disk]`: plan 13.'s vCPU servers, then the Basic
 * Cubes (080 design 5), whose NVMe disk is part of the Cube.
 */
const SIZES: [string, number, number, number][] = [
  ["vcpu-1-2", 1, 2, 40],
  ["vcpu-2-4", 2, 4, 80],
  ["vcpu-4-8", 4, 8, 160],
  ["vcpu-2-8", 2, 8, 80],
  ["vcpu-4-16", 4, 16, 160],
  ["cube-xs", 1, 2, 60],
  ["cube-s", 2, 4, 120],
  ["cube-m", 4, 8, 240],
];

/** The vCPU servers' ids, priced from their parts. */
const VCPU = new Set(["vcpu-1-2", "vcpu-2-4", "vcpu-4-8", "vcpu-2-8", "vcpu-4-16"]);

/** Each Basic Cube's price an hour, EUR, disk included (list v2026-10-29, 035 research §7). */
const CUBE_HOURLY: Record<string, number> = { "cube-xs": 0.007, "cube-s": 0.013, "cube-m": 0.024 };

/**
 * The 730-hour figures, EUR, worked out by hand from the list v2026-10-29, with the server's
 * reserved IPv4 address (5 EUR per 30 days, decision 21).
 */
const MONTHLY: [string, number][] = [
  ["vcpu-1-2", 18.3717],
  ["vcpu-2-4", 31.6739],
  ["vcpu-4-8", 58.2783],
  ["vcpu-2-8", 37.5139],
  ["vcpu-4-16", 69.9583],
  ["cube-xs", 10.1794],
  ["cube-s", 14.5594],
  ["cube-m", 22.5894],
];

describe("IonosCatalog offers", () => {
  it("notes under each Basic Cube that it can't be resized or snapshotted, and nothing under a vCPU server (080)", async () => {
    const offers = await new IonosCatalog().listOffers();
    for (const offer of offers) {
      if (offer.id.startsWith("cube-")) {
        expect(offer.note).toBe(CUBE_NOTE);
        expect(offer.blockVolumes).toBe(false);
      } else {
        expect(offer.note).toBeUndefined();
        expect(offer.blockVolumes).toBeUndefined();
      }
    }
    expect(CUBE_NOTE).toMatch(/can't be resized/);
    expect(CUBE_NOTE).toMatch(/can't be snapshotted/);
  });

  it("offers the vCPU servers and the Basic Cubes in every mapped location, billed by the hour from the dated list", async () => {
    const offers = await new IonosCatalog().listOffers();

    expect(offers).toHaveLength(SIZES.length * IONOS_LOCATIONS.length);
    for (const location of IONOS_LOCATIONS) {
      const here = offers.filter((o) => o.location === location);
      expect(here.map((o) => [o.id, o.vcpus, o.memoryGb, o.diskGb])).toEqual(SIZES);
    }
    for (const offer of offers) {
      expect(offer).toMatchObject({
        provider: "ionos",
        cpuType: "shared",
        architecture: "x86",
        billing: "hourly",
        pricesIncludeVat: false,
        deprecated: false,
        available: true,
        source: "static",
        asOf: STATIC_PRICES_AS_OF,
      });
      expect(offer.monthly.currency).toBe("EUR");
      expect(offer.hourly?.currency).toBe("EUR");
      expect(offer.setupFee).toBeUndefined();
    }
  });

  it("prices each size from its parts: vCPU, RAM, and the disk's and the reserved IPv4's 30-day prices over 720 hours", async () => {
    const offers = (await new IonosCatalog().listOffers()).filter((o) => VCPU.has(o.id));
    expect(offers).toHaveLength(VCPU.size * IONOS_LOCATIONS.length);
    for (const offer of offers) {
      const hourly =
        offer.vcpus * 0.012 + offer.memoryGb * 0.002 + (offer.diskGb * 0.04) / 720 + 5 / 720;
      expect(offer.hourly?.amount).toBeCloseTo(hourly, 10);
      expect(offer.monthly.amount).toBeCloseTo(hourly * 730, 10);
    }
    const frankfurt = await new IonosCatalog().listOffers("de/fra/1");
    for (const [id, monthly] of MONTHLY) {
      expect(frankfurt.find((o) => o.id === id)?.monthly.amount).toBeCloseTo(monthly, 4);
    }
  });

  it("prices each Basic Cube at its hourly price, disk included, and the reserved IPv4's 30-day price over 720 hours", async () => {
    const offers = (await new IonosCatalog().listOffers()).filter((o) => !VCPU.has(o.id));
    expect(offers).toHaveLength(3 * IONOS_LOCATIONS.length);
    for (const offer of offers) {
      const hourly = (CUBE_HOURLY[offer.id] ?? Number.NaN) + 5 / 720;
      expect(offer.hourly?.amount, offer.id).toBeCloseTo(hourly, 10);
      expect(offer.monthly.amount, offer.id).toBeCloseTo(hourly * 730, 10);
    }
  });

  it("makes cube-xs the cheapest size of at least 1 vCPU, 2 GB and 30 GB in every location", async () => {
    const offers = await new IonosCatalog().listOffers();
    for (const location of IONOS_LOCATIONS) {
      const fits = offers
        .filter((o) => o.location === location && o.vcpus >= 1 && o.memoryGb >= 2 && o.diskGb >= 30)
        .sort((a, b) => a.monthly.amount - b.monthly.amount);
      expect(fits[0]?.id, location).toBe("cube-xs");
    }
  });

  it("names each Cube's template, and no vCPU server's", () => {
    expect(STATIC_SIZES.map((s) => [s.id, s.cube?.template])).toEqual([
      ["vcpu-1-2", undefined],
      ["vcpu-2-4", undefined],
      ["vcpu-4-8", undefined],
      ["vcpu-2-8", undefined],
      ["vcpu-4-16", undefined],
      ["cube-xs", "Basic Cube XS"],
      ["cube-s", "Basic Cube S"],
      ["cube-m", "Basic Cube M"],
    ]);
  });

  it("keeps the list's rates, its date and the month's hours", () => {
    expect(STATIC_PRICES_AS_OF).toBe("2026-12-01T00:00:00.000Z");
    expect(HOURS_A_MONTH).toBe(730);
    expect(HOURS_PER_30_DAYS).toBe(720);
    expect(STATIC_RATES).toEqual({
      vcpuHour: 0.012,
      ramGbHour: 0.002,
      essentialDiskGbPer30Days: 0.04,
      reservedIpv4Per30Days: 5,
      snapshotGbPer30Days: 0.04,
      trafficPerGbOver: 0.03,
    });
    expect(TRAFFIC_INCLUDED_GB_A_MONTH).toBe(2048);
    expect(STATIC_SIZES.map((s) => s.id)).toEqual(SIZES.map(([id]) => id));
  });

  it("lists one location's offers, and none for a location OpsCrew doesn't map", async () => {
    const catalog = new IonosCatalog();
    const berlin = await catalog.listOffers("de/txl");
    expect(berlin).toHaveLength(SIZES.length);
    expect(new Set(berlin.map((o) => o.location))).toEqual(new Set(["de/txl"]));
    expect(await catalog.listOffers("us/las")).toEqual([]);
    expect(await catalog.listOffers("de/fra")).toEqual([]);
  });

  it("maps the five locations of decision 15, in order", () => {
    expect(IONOS_LOCATIONS).toEqual(["de/fra/1", "de/fra/2", "de/txl", "us/ewr", "us/mci"]);
  });
});

describe("IonosCatalog extras", () => {
  it("gives the snapshot rate, per GB an hour and over 730 hours, from the dated list", async () => {
    const catalog = new IonosCatalog();
    for (const location of IONOS_LOCATIONS) {
      expect(await catalog.extras(location)).toEqual({
        snapshotPerGbHour: { amount: 0.04 / 720, currency: "EUR" },
        snapshotPerGbMonth: { amount: (0.04 / 720) * 730, currency: "EUR" },
        pricesIncludeVat: false,
        source: "static",
        asOf: STATIC_PRICES_AS_OF,
      });
    }
  });

  it("refuses a location OpsCrew doesn't map, in plain English", async () => {
    const error = await new IonosCatalog().extras("us/las").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INVALID_INPUT");
    expect((error as OpsCrewError).message).toContain("IONOS");
    expect((error as OpsCrewError).hint).toContain("de/fra/1");
  });
});
