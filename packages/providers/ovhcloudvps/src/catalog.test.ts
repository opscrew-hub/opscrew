import { describe, expect, it } from "vitest";
import { StaticOvhcloudVpsCatalog } from "./catalog";
import { STATIC_PRICES_AS_OF } from "./static-prices";

describe("StaticOvhcloudVpsCatalog", () => {
  it("lists vps-2027-model1 through model4 with monthly EUR prices net of VAT", async () => {
    const catalog = new StaticOvhcloudVpsCatalog();
    expect(catalog.provider).toBe("ovhcloudvps");
    expect(catalog.asOf).toBe(STATIC_PRICES_AS_OF);

    const offers = await catalog.listOffers("DE");
    expect(
      offers.map((o) => [
        o.id,
        o.vcpus,
        o.memoryGb,
        o.diskGb,
        o.billing,
        o.monthly.amount,
        o.monthly.currency,
        o.pricesIncludeVat,
      ]),
    ).toEqual([
      ["vps-2027-model1", 2, 4, 40, "monthly", 4.49, "EUR", false],
      ["vps-2027-model2", 4, 8, 75, "monthly", 8.49, "EUR", false],
      ["vps-2027-model3", 6, 12, 100, "monthly", 12.24, "EUR", false],
      ["vps-2027-model4", 8, 24, 200, "monthly", 23.49, "EUR", false],
    ]);
  });

  it("returns empty list for unknown datacenters and validates extras locations", async () => {
    const catalog = new StaticOvhcloudVpsCatalog();
    expect(await catalog.listOffers("MARS")).toEqual([]);
    await expect(catalog.extras("DE")).resolves.toMatchObject({
      snapshotsIncluded: true,
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    });
    await expect(catalog.extras("MARS")).rejects.toThrow(/Unknown OVHcloud VPS location/);
  });
});
