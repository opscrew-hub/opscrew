import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { fakeSleep, fixture, hetznerFetch } from "./__fixtures__/fixtures";
import { HetznerCatalog, StaticHetznerCatalog } from "./catalog";
import { HetznerClient } from "./client";
import {
  HOURS_TO_MONTHLY_CAP,
  STATIC_HEL1_PRICES_AS_OF,
  STATIC_PRICES_AS_OF,
} from "./static-prices";

const NOW = new Date("2026-10-11T12:00:00.000Z");

function liveCatalog(pricing = fixture("pricing.json")) {
  const fake = hetznerFetch({
    "/server_types?page=1": { body: fixture("server-types-page1.json") },
    "/server_types?page=2": { body: fixture("server-types-page2.json") },
    "/pricing": { body: pricing },
  });
  const client = new HetznerClient({
    token: fakeSecret("hcloud-token"),
    fetch: fake.fetch,
    sleep: fakeSleep().sleep,
  });
  return { catalog: new HetznerCatalog(client, { now: () => NOW }), calls: fake.calls };
}

describe("HetznerCatalog (live)", () => {
  it("returns one offer per (server type, location price) with net prices", async () => {
    const { catalog } = liveCatalog();
    const offers = await catalog.listOffers();
    expect(offers.map((o) => `${o.id}@${o.location}`)).toEqual([
      "cx23@fsn1",
      "cx23@nbg1",
      "cpx22@hel1",
      "cpx22@ash",
      "cx22@nbg1",
      "cax11@fsn1",
    ]);
    const cx23 = offers[0];
    expect(cx23).toMatchObject({
      provider: "hetzner",
      vcpus: 2,
      memoryGb: 4,
      diskGb: 40,
      cpuType: "shared",
      architecture: "x86",
      monthly: { amount: 5.49, currency: "EUR" },
      billing: "hourly",
      hourly: { amount: 0.0088, currency: "EUR" },
      pricesIncludeVat: false,
      source: "live",
      asOf: NOW.toISOString(),
    });
    expect(offers.find((o) => o.id === "cpx22" && o.location === "hel1")?.hourly).toEqual({
      amount: 0.0312,
      currency: "EUR",
    });
  });

  it("prices servers in the account's currency, as it prices their addresses", async () => {
    const { pricing } = fixture("pricing.json") as { pricing: Record<string, unknown> };
    const { catalog } = liveCatalog({ pricing: { ...pricing, currency: "USD" } });
    const offers = await catalog.listOffers();
    expect(offers).not.toHaveLength(0);
    for (const offer of offers) {
      expect([offer.monthly.currency, offer.hourly?.currency ?? "USD"]).toEqual(["USD", "USD"]);
    }
    expect((await catalog.extras("fsn1")).ipv4Hourly?.currency).toBe("USD");
  });

  it("derives availability from the type's locations (missing list → available)", async () => {
    const { catalog } = liveCatalog();
    const offers = await catalog.listOffers();
    const by = (key: string) => offers.find((o) => `${o.id}@${o.location}` === key);
    expect(by("cx23@fsn1")?.available).toBe(true);
    expect(by("cx23@nbg1")?.available).toBe(false);
    expect(by("cpx22@ash")?.available).toBe(false); // not listed in locations[]
    expect(by("cax11@fsn1")?.available).toBe(true); // no locations[] on older responses
  });

  it("flags deprecated types and per-location deprecations, and reports ARM", async () => {
    const { catalog } = liveCatalog();
    const offers = await catalog.listOffers();
    const by = (key: string) => offers.find((o) => `${o.id}@${o.location}` === key);
    expect(by("cx22@nbg1")?.deprecated).toBe(true);
    expect(by("cpx22@hel1")?.deprecated).toBe(true);
    expect(by("cx23@fsn1")?.deprecated).toBe(false);
    expect(by("cax11@fsn1")).toMatchObject({ architecture: "arm", deprecated: false });
  });

  it("filters by location and caches server types", async () => {
    const { catalog, calls } = liveCatalog();
    const fsn1 = await catalog.listOffers("fsn1");
    expect(fsn1.map((o) => o.id)).toEqual(["cx23", "cax11"]);
    await catalog.listOffers("nbg1");
    expect(calls.filter((c) => c.path.startsWith("/server_types?"))).toHaveLength(2);
  });

  it("reads extras: IPv4 per location, backup percent and the snapshot rate", async () => {
    const { catalog } = liveCatalog();
    expect(await catalog.extras("fsn1")).toEqual({
      ipv4Monthly: { amount: 0.5, currency: "EUR" },
      ipv4Hourly: { amount: 0.0008, currency: "EUR" },
      backupPercent: 20,
      snapshotPerGbMonth: { amount: 0.011, currency: "EUR" },
      snapshotPerGbHour: { amount: 0.011 / HOURS_TO_MONTHLY_CAP, currency: "EUR" },
      volumePerGbMonth: { amount: 0.044, currency: "EUR" },
      pricesIncludeVat: false,
      source: "live",
      asOf: NOW.toISOString(),
    });
    expect((await catalog.extras("ash")).ipv4Monthly).toEqual({ amount: 0.6, currency: "EUR" });
    expect((await catalog.extras("ash")).ipv4Hourly).toEqual({ amount: 0.001, currency: "EUR" });
    expect((await catalog.extras("sin")).ipv4Monthly).toBeUndefined();
  });
});

describe("StaticHetznerCatalog", () => {
  const catalog = new StaticHetznerCatalog();

  it("is dated and labelled static", async () => {
    expect(catalog.asOf).toBe("2026-10-14T00:00:00.000Z");
    expect(STATIC_HEL1_PRICES_AS_OF).toBe("2026-12-12T00:00:00.000Z");
    const offers = await catalog.listOffers();
    expect(offers.length).toBeGreaterThan(0);
    const hel1Own = new Set([
      ...["cpx02", "cpx12", "cpx22", "cpx32", "cpx42", "cpx52", "cpx62"],
      ...["ccx13", "ccx23", "ccx33", "ccx43", "ccx53", "ccx63"],
    ]);
    for (const offer of offers) {
      expect(offer).toMatchObject({
        source: "static",
        asOf:
          offer.location === "hel1" && hel1Own.has(offer.id)
            ? STATIC_HEL1_PRICES_AS_OF
            : STATIC_PRICES_AS_OF,
        pricesIncludeVat: false,
        available: true,
        deprecated: false,
      });
    }
  });

  it("encodes the research.md price table per location group", async () => {
    const find = async (location: string, id: string) =>
      (await catalog.listOffers(location)).find((o) => o.id === id);
    expect(await find("nbg1", "cx23")).toMatchObject({
      vcpus: 2,
      memoryGb: 4,
      diskGb: 40,
      cpuType: "shared",
      architecture: "x86",
      monthly: { amount: 5.49, currency: "EUR" },
    });
    expect((await find("hel1", "cpx22"))?.monthly.amount).toBe(16.49);
    expect((await find("sin", "cpx22"))?.monthly.amount).toBe(26.49);
    expect((await find("ash", "ccx13"))?.monthly.amount).toBe(43.49);
    expect(await find("hil", "ccx63")).toMatchObject({
      cpuType: "dedicated",
      monthly: { amount: 859.99 },
    });
    expect((await find("fsn1", "cax11"))?.architecture).toBe("arm");
  });

  it("prices HEL1 apart where it is lower than Falkenstein and Nuremberg, and as the EU group elsewhere", async () => {
    const monthly = async (location: string, id: string) =>
      (await catalog.listOffers(location)).find((o) => o.id === id)?.monthly.amount;
    const hourly = async (location: string, id: string) =>
      (await catalog.listOffers(location)).find((o) => o.id === id)?.hourly?.amount;
    // hetzner.com's regular-performance and general-purpose pages, read 2026-12-12, less the
    // primary IPv4's €0.50 a month and €0.0008 an hour.
    const hel1: [string, number, number, number][] = [
      ["cpx02", 4.99, 0.008, 5.99],
      ["cpx12", 9.49, 0.0152, 11.49],
      ["cpx22", 16.49, 0.0264, 19.49],
      ["cpx32", 29.99, 0.0481, 35.49],
      ["cpx42", 58.99, 0.0945, 69.49],
      ["cpx52", 84.99, 0.1362, 100.49],
      ["cpx62", 110.49, 0.1771, 129.99],
      ["ccx13", 36.49, 0.0585, 42.99],
      ["ccx23", 72.99, 0.117, 85.99],
      ["ccx33", 117.49, 0.1883, 138.49],
      ["ccx43", 234.49, 0.3758, 275.99],
      ["ccx53", 452.99, 0.7259, 533.49],
      ["ccx63", 724.99, 1.1618, 853.49],
    ];
    for (const [id, helsinki, helsinkiHourly, elsewhere] of hel1) {
      expect(await monthly("hel1", id), id).toBe(helsinki);
      expect(await hourly("hel1", id), id).toBe(helsinkiHourly);
      for (const location of ["fsn1", "nbg1"]) {
        expect(await monthly(location, id), `${id} in ${location}`).toBe(elsewhere);
      }
    }
    // The cost-optimized and Arm lines cost the same in HEL1.
    expect(await monthly("hel1", "cx23")).toBe(5.49);
    expect(await monthly("hel1", "cax11")).toBe(5.99);
  });

  it("bills every offer hourly at Hetzner's hourly price per location group", async () => {
    const find = async (location: string, id: string) =>
      (await catalog.listOffers(location)).find((o) => o.id === id);
    expect(await find("nbg1", "cx23")).toMatchObject({
      billing: "hourly",
      hourly: { amount: 0.0088, currency: "EUR" },
    });
    expect((await find("sin", "cpx22"))?.hourly?.amount).toBe(0.0425);
    expect((await find("ash", "ccx13"))?.hourly?.amount).toBe(0.0697);
    for (const offer of await catalog.listOffers()) {
      // Hetzner's hourly prices reach the monthly price after about 624 hours.
      const hours = offer.monthly.amount / (offer.hourly?.amount ?? 0);
      expect(hours, `${offer.id} in ${offer.location}`).toBeGreaterThan(620);
      expect(hours, `${offer.id} in ${offer.location}`).toBeLessThan(628);
    }
  });

  it("omits offers with unknown prices", async () => {
    const ash = await catalog.listOffers("ash");
    expect(ash.some((o) => o.id === "cx23")).toBe(false);
    expect(ash.some((o) => o.id === "cpx22")).toBe(false);
    expect(ash.map((o) => o.id)).toContain("cpx11");
    expect((await catalog.listOffers("sin")).some((o) => o.id === "cax11")).toBe(false);
    expect(await catalog.listOffers("nowhere")).toEqual([]);
    expect(await catalog.listOffers()).toHaveLength(3 * 21 + 2 * 11 + 13);
  });

  it("offers six locations and static extras", async () => {
    expect([...new Set((await catalog.listOffers()).map((o) => o.location))]).toEqual([
      "fsn1",
      "nbg1",
      "hel1",
      "ash",
      "hil",
      "sin",
    ]);
    expect(await catalog.extras("hel1")).toEqual({
      ipv4Monthly: { amount: 0.5, currency: "EUR" },
      ipv4Hourly: { amount: 0.0008, currency: "EUR" },
      backupPercent: 20,
      snapshotPerGbMonth: { amount: 0.0143, currency: "EUR" },
      snapshotPerGbHour: { amount: 0.0143 / 624, currency: "EUR" },
      volumePerGbMonth: { amount: 0.0572, currency: "EUR" },
      pricesIncludeVat: false,
      source: "static",
      asOf: STATIC_PRICES_AS_OF,
    });
    await expect(catalog.extras("mars")).rejects.toBeInstanceOf(OpsCrewError);
  });
});
