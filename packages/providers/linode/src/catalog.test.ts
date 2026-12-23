import { describe, expect, it } from "vitest";
import { LinodeCatalog, StaticLinodeCatalog } from "./catalog";
import { LinodeClient } from "./client";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("LinodeCatalog and StaticLinodeCatalog", () => {
  it("handles mixed pages with nullable monthly prices, derives hourly-only monthly estimates, joins regional availability, and rejects unknown regions", async () => {
    const typesFixture = [
      {
        id: "g6-standard-1",
        label: "Linode 2GB",
        class: "standard",
        vcpus: 1,
        memory: 2048,
        disk: 51200,
        price: { hourly: 0.018, monthly: 12 },
        region_prices: [{ id: "br-gru", hourly: 0.025, monthly: 16.8 }],
        addons: {
          backups: {
            price: { hourly: 0.004, monthly: 2.5 },
            region_prices: [{ id: "br-gru", hourly: 0.005, monthly: 3.5 }],
          },
        },
      },
      {
        id: "g6-dedicated-2",
        label: "Dedicated 4GB",
        class: "dedicated",
        vcpus: 2,
        memory: 4096,
        disk: 81920,
        price: { hourly: 0.054, monthly: 36 },
        addons: {
          backups: {
            price: { hourly: 0.008, monthly: 5 },
            region_prices: [{ id: "br-gru", hourly: 0.01, monthly: null }],
          },
        },
      },
      // Real Akamai Cloud hourly-only GPU plan (skipped class, monthly: null must not break page).
      {
        id: "g1-gpu-rtx6000-1",
        label: "Dedicated 32GB + RTX6000 GPU x1",
        class: "gpu",
        vcpus: 8,
        memory: 32768,
        disk: 655360,
        price: { hourly: 1.5, monthly: null },
        region_prices: [],
      },
      // Real Akamai Cloud hourly-only dedicated plan with null monthly on base and regional overrides.
      {
        id: "g8-dedicated-4-2",
        label: "Dedicated 4GB Gen 8",
        class: "dedicated",
        vcpus: 2,
        memory: 4096,
        disk: 81920,
        price: { hourly: 0.07, monthly: null },
        region_prices: [
          { id: "id-cgk", hourly: 0.084, monthly: null },
          { id: "br-gru", hourly: 0.098, monthly: null },
        ],
      },
    ];

    const perRegionAvailability: Record<
      string,
      Array<{ region: string; plan: string; available: boolean }>
    > = {
      "us-east": [
        { region: "us-east", plan: "g6-standard-1", available: true },
        { region: "us-east", plan: "g6-dedicated-2", available: true },
        { region: "us-east", plan: "g8-dedicated-4-2", available: false },
      ],
      "br-gru": [
        { region: "br-gru", plan: "g6-standard-1", available: true },
        { region: "br-gru", plan: "g6-dedicated-2", available: true },
        { region: "br-gru", plan: "g8-dedicated-4-2", available: true },
      ],
      "eu-central": [
        { region: "eu-central", plan: "g6-standard-1", available: true },
        { region: "eu-central", plan: "g6-dedicated-2", available: false },
      ],
    };

    const fetchStub: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v4/linode/types") {
        return json({ data: typesFixture, page: 1, pages: 1, results: typesFixture.length });
      }
      if (url.pathname === "/v4/regions/availability") {
        return json({
          data: [
            ...(perRegionAvailability["us-east"] ?? []),
            ...(perRegionAvailability["eu-central"] ?? []),
          ],
          page: 1,
          pages: 1,
          results: 5,
        });
      }
      const match = /^\/v4\/regions\/([^/]+)\/availability$/.exec(url.pathname);
      if (match) {
        const region = decodeURIComponent(match[1] ?? "");
        const rows = perRegionAvailability[region];
        if (!rows) return json({ errors: [{ reason: "Not found" }] }, 404);
        return json(rows);
      }
      throw new Error(`Unexpected call: ${url.pathname}`);
    };

    const catalog = new LinodeCatalog(
      new LinodeClient({ fetch: fetchStub, sleep: async () => {} }),
      () => new Date("2026-11-29T12:00:00.000Z"),
    );

    const usEast = await catalog.listOffers("us-east");
    expect(usEast.map((o) => o.id)).toEqual([
      "g6-standard-1",
      "g6-dedicated-2",
      "g8-dedicated-4-2",
    ]);
    expect(usEast[0]).toMatchObject({
      provider: "linode",
      id: "g6-standard-1",
      vcpus: 1,
      memoryGb: 2,
      diskGb: 50,
      cpuType: "shared",
      location: "us-east",
      monthly: { amount: 12, currency: "USD" },
      hourly: { amount: 0.018, currency: "USD" },
      available: true,
      source: "live",
    });
    // Hourly-only plan has a derived 730h monthly price, yet respects available: false in us-east.
    expect(usEast[2]).toMatchObject({
      id: "g8-dedicated-4-2",
      cpuType: "dedicated",
      location: "us-east",
      hourly: { amount: 0.07, currency: "USD" },
      monthly: { amount: 51.1, currency: "USD" },
      available: false,
    });

    // Each plan's own backup price; none where the API gives none.
    expect(usEast.map((o) => o.backupsMonthly)).toEqual([
      { amount: 2.5, currency: "USD" },
      { amount: 5, currency: "USD" },
      undefined,
    ]);

    // Regional overrides apply cleanly, including hourly-only overrides (0.098 * 730 = 71.54).
    const gruOffers = await catalog.listOffers("br-gru");
    expect(gruOffers.find((o) => o.id === "g6-standard-1")?.monthly).toEqual({
      amount: 16.8,
      currency: "USD",
    });
    expect(gruOffers.find((o) => o.id === "g8-dedicated-4-2")).toMatchObject({
      hourly: { amount: 0.098, currency: "USD" },
      monthly: { amount: 71.54, currency: "USD" },
      available: true,
    });

    // The region's backup price, and never the base one where the region's is null.
    expect(gruOffers.find((o) => o.id === "g6-standard-1")?.backupsMonthly).toEqual({
      amount: 3.5,
      currency: "USD",
    });
    expect(gruOffers.find((o) => o.id === "g6-dedicated-2")?.backupsMonthly).toBeUndefined();

    // Unknown regions return an empty offer list rather than synthetic available offers.
    expect(await catalog.listOffers("unknown-region")).toEqual([]);

    // Unfiltered listOffers joins paginated /v4/regions/availability across known static regions.
    const allOffers = await catalog.listOffers();
    expect(
      allOffers.find((o) => o.location === "eu-central" && o.id === "g6-standard-1")?.available,
    ).toBe(true);
    expect(
      allOffers.find((o) => o.location === "eu-central" && o.id === "g6-dedicated-2")?.available,
    ).toBe(false);
    expect(
      allOffers.find((o) => o.location === "us-east" && o.id === "g8-dedicated-4-2")?.available,
    ).toBe(false);

    const extras = await catalog.extras("eu-central");
    expect(extras.backupPercent).toBe(21);
    expect(extras.snapshotPerGbMonth).toEqual({ amount: 0.1, currency: "USD" });
  });

  it("returns dated static offers and extras when offline", async () => {
    const catalog = new StaticLinodeCatalog();
    const offers = await catalog.listOffers("se-sto");
    expect(offers.length).toBeGreaterThanOrEqual(5);
    expect(offers.every((o) => o.location === "se-sto" && o.source === "static")).toBe(true);
    expect(offers.map((o) => [o.id, o.backupsMonthly?.amount])).toEqual([
      ["g6-nanode-1", 2],
      ["g6-standard-1", 2.5],
      ["g6-standard-2", 5],
      ["g6-standard-4", 10],
      ["g6-standard-6", 20],
      ["g6-dedicated-2", 5],
      ["g6-dedicated-4", 10],
      ["g6-dedicated-8", 20],
    ]);
    expect(await catalog.listOffers("nonexistent")).toEqual([]);
  });
});
