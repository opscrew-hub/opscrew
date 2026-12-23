import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { StaticContaboCatalog } from "./catalog";
import { STATIC_PRICES_AS_OF } from "./static-prices";

describe("StaticContaboCatalog", () => {
  it("offers the Cloud VPS plans at the monthly rate with their included snapshots", async () => {
    const offers = await new StaticContaboCatalog().listOffers("EU");
    expect(
      offers.map((o) => [o.id, o.description, o.vcpus, o.memoryGb, o.diskGb, o.monthly.amount]),
    ).toEqual([
      ["V153", "Cloud VPS 4", 4, 8, 100, 6.4],
      ["V154", "Cloud VPS 6", 6, 12, 200, 8.3],
      ["V155", "Cloud VPS 8", 8, 24, 300, 15.5],
      ["V156", "Cloud VPS 12", 12, 48, 400, 27],
    ]);
    expect(offers.map((o) => o.includedSnapshots)).toEqual([1, 2, 3, 3]);
    // A monthly Cloud VPS 4 costs a setup fee once; the others none.
    expect(offers.map((o) => o.setupFee)).toEqual([
      { amount: 2, currency: "EUR" },
      undefined,
      undefined,
      undefined,
    ]);
    for (const offer of offers) {
      expect(offer).toMatchObject({
        provider: "contabo",
        location: "EU",
        cpuType: "shared",
        architecture: "x86",
        monthly: { currency: "EUR" },
        // A monthly term, prepaid: no hourly price.
        billing: "monthly",
        pricesIncludeVat: false,
        available: true,
        deprecated: false,
        source: "static",
        asOf: STATIC_PRICES_AS_OF,
      });
      expect(offer.hourly).toBeUndefined();
    }
  });

  it("offers every plan in each region OpsCrew uses, with the region's location fee in the price", async () => {
    const offers = await new StaticContaboCatalog().listOffers();
    expect([...new Set(offers.map((o) => o.location))]).toEqual([
      "EU",
      "US-east",
      "US-west",
      "SIN",
    ]);
    expect(offers).toHaveLength(16);
    const prices = (id: string) =>
      offers.filter((o) => o.id === id).map((o) => `${o.location} ${o.monthly.amount}`);
    expect(prices("V153")).toEqual(["EU 6.4", "US-east 7.95", "US-west 7.7", "SIN 8.9"]);
    expect(prices("V154")).toEqual(["EU 8.3", "US-east 10.7", "US-west 10.3", "SIN 12.25"]);
    expect(prices("V155")).toEqual(["EU 15.5", "US-east 20.25", "US-west 19.5", "SIN 23.35"]);
    expect(prices("V156")).toEqual(["EU 27", "US-east 35.55", "US-west 34.15", "SIN 41.05"]);
    expect(await new StaticContaboCatalog().listOffers("US-central")).toEqual([]);
  });

  it("is dated", () => {
    expect(new StaticContaboCatalog().asOf).toBe(STATIC_PRICES_AS_OF);
    expect(Number.isNaN(Date.parse(STATIC_PRICES_AS_OF))).toBe(false);
  });

  it("includes snapshots and has no provider backups", async () => {
    const extras = await new StaticContaboCatalog().extras("SIN");
    expect(extras).toEqual({
      snapshotsIncluded: true,
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    });
  });

  it("refuses a region it does not offer", async () => {
    const error = await new StaticContaboCatalog().extras("UK").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INVALID_INPUT");
  });
});
