import { describe, expect, it } from "vitest";
import {
  listNetcupStaticOffers,
  NETCUP_PRICES_AS_OF,
  NETCUP_STATIC_CATALOG,
} from "./static-prices";

describe("netcup dated static G12.5 catalogue", () => {
  it("lists dated monthly offers in EUR before VAT, with no setup fee", () => {
    const all = listNetcupStaticOffers();
    expect(all.length).toBeGreaterThan(50);
    for (const offer of all) {
      expect(offer.monthly.currency).toBe("EUR");
      expect(offer.monthly.amount).toBeGreaterThan(0);
      expect(offer.billing).toBe("monthly");
      expect(offer).not.toHaveProperty("setupFee");
      expect(offer.pricesIncludeVat).toBe(false);
      expect(offer.source).toBe("static");
      expect(offer.asOf).toBe(NETCUP_PRICES_AS_OF);
    }
  });

  it("has netcup's net prices as its pages give them, never taking VAT off again", () => {
    const prices: Record<string, Record<string, number>> = {};
    for (const { id, location, monthly } of listNetcupStaticOffers()) {
      prices[id] = { ...prices[id], [location]: monthly.amount };
    }
    expect(prices).toEqual({
      "vps-500-g12.5": { EU: 7.48, NUE: 8.68, VIE: 8.68, AMS: 8.68, MNZ: 8.68, SIN: 16.2 },
      "vps-1000-g12.5": { EU: 13.51, NUE: 15.61, VIE: 15.61, AMS: 15.61, MNZ: 15.61, SIN: 30.36 },
      "vps-2000-g12.5": { EU: 25.51, NUE: 29.41, VIE: 29.41, AMS: 29.41, MNZ: 29.41, SIN: 52.29 },
      "vps-4000-g12.5": { EU: 43.33, NUE: 49.91, VIE: 49.91, AMS: 49.91, MNZ: 49.91, SIN: 86.16 },
      "vps-8000-g12.5": { EU: 64.34, NUE: 74.08, VIE: 74.08, AMS: 74.08, MNZ: 74.08, SIN: 121.91 },
      "vps-500-arm-g12.5": { EU: 7.48, NUE: 8.68, VIE: 8.68, AMS: 8.68, MNZ: 8.68 },
      "vps-1000-arm-g12.5": { EU: 13.51, NUE: 15.61, VIE: 15.61, AMS: 15.61, MNZ: 15.61 },
      "vps-2000-arm-g12.5": { EU: 25.51, NUE: 29.41, VIE: 29.41, AMS: 29.41, MNZ: 29.41 },
      "rs-500-g12.5": { EU: 11.99, NUE: 13.86, VIE: 13.86, MNZ: 13.86, SIN: 18.3 },
      "rs-1000-g12.5": { EU: 20.5, NUE: 23.65, VIE: 23.65, MNZ: 23.65, SIN: 33.15 },
      "rs-2000-g12.5": { EU: 38.83, NUE: 44.73, VIE: 44.73, MNZ: 44.73, SIN: 57.81 },
      "rs-4000-g12.5": { EU: 74.7, NUE: 85.99, VIE: 85.99, MNZ: 85.99, SIN: 100.01 },
      "rs-8000-g12.5": { EU: 142.93, NUE: 164.44, VIE: 164.44, MNZ: 164.44, SIN: 174.55 },
    });
  });

  it("reflects real location availability (no SIN on ARM64; no AMS on Root Server)", () => {
    const sinOffers = listNetcupStaticOffers("SIN");
    expect(sinOffers.some((o) => o.architecture === "arm")).toBe(false);
    expect(sinOffers.some((o) => o.id === "vps-500-g12.5")).toBe(true);
    expect(sinOffers.some((o) => o.id === "rs-1000-g12.5")).toBe(true);

    const amsOffers = listNetcupStaticOffers("AMS");
    expect(amsOffers.some((o) => o.cpuType === "dedicated")).toBe(false);
    expect(amsOffers.some((o) => o.id === "vps-500-arm-g12.5")).toBe(true);

    const nueOffers = listNetcupStaticOffers("NUE");
    expect(nueOffers.length).toBe(NETCUP_STATIC_CATALOG.length);
  });
});
