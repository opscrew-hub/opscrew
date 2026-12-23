import { describe, expect, it } from "vitest";
import { StaticVultrCatalog, VultrCatalog } from "./catalog";
import { VultrClient } from "./client";

describe("VultrCatalog & StaticVultrCatalog", () => {
  it("lists offline vc2 plans in USD with hourly billing and published snapshot/backup extras", async () => {
    const catalog = new StaticVultrCatalog();
    const fra = await catalog.listOffers("fra");
    expect(fra.length).toBeGreaterThanOrEqual(5);
    expect(fra.every((o) => o.provider === "vultr" && o.location === "fra")).toBe(true);
    expect(fra.every((o) => o.monthly.currency === "USD" && o.billing === "hourly")).toBe(true);

    const extras = await catalog.extras("fra");
    expect(extras.backupPercent).toBe(20);
    expect(fra.map((o) => [o.id, o.monthly.amount, o.hourly?.amount])).toEqual([
      ["vc2-1c-1gb", 5, 0.007],
      ["vc2-1c-2gb", 10, 0.014],
      ["vc2-2c-4gb", 20, 0.027],
      ["vc2-4c-8gb", 40, 0.055],
      ["vc2-6c-16gb", 80, 0.11],
    ]);
    expect(extras.snapshotPerGbMonth).toEqual({ amount: 0.05, currency: "USD" });
    await expect(catalog.extras("unknown-loc")).rejects.toThrow(/Unknown Vultr region/);
  });

  it("maps live GET /v2/plans shared (vc2-*) and dedicated (voc-c-*) offers", async () => {
    const client = new VultrClient({
      apiKey: "SYNTHETICVULTRKEY0000000000000000003",
      fetch: async () =>
        new Response(
          JSON.stringify({
            plans: [
              {
                id: "vc2-1c-2gb",
                vcpu_count: 1,
                ram: 2048,
                disk: 55,
                monthly_cost: 10,
                hourly_cost: 0.015,
                locations: ["fra", "sto"],
              },
              {
                id: "voc-c-2c-4gb-75s",
                vcpu_count: 2,
                ram: 4096,
                disk: 75,
                monthly_cost: 28,
                hourly_cost: 0.042,
                locations: ["fra"],
              },
              {
                id: "vc2-1c-512mb",
                vcpu_count: 1,
                ram: 512,
                disk: 10,
                monthly_cost: 2.5,
                locations: ["fra"],
              },
            ],
            meta: { links: { next: "" } },
          }),
          { status: 200 },
        ),
    });

    const catalog = new VultrCatalog(client, { now: () => new Date("2026-11-28T10:00:00.000Z") });
    const fra = await catalog.listOffers("fra");
    expect(fra.map((o) => [o.id, o.cpuType, o.source])).toEqual([
      ["vc2-1c-2gb", "shared", "live"],
      ["voc-c-2c-4gb-75s", "dedicated", "live"],
    ]);
  });
});
