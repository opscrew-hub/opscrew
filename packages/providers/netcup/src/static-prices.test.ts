import { describe, expect, it } from "vitest";
import {
  listNetcupStaticOffers,
  NETCUP_1M_SETUP_FEE_EUR,
  NETCUP_PRICES_AS_OF,
  NETCUP_STATIC_CATALOG,
} from "./static-prices";

describe("netcup dated static G12.5 catalogue", () => {
  it("lists verified EUR net monthly offers with the 1M setup fee and snapshot inclusion", () => {
    const all = listNetcupStaticOffers();
    expect(all.length).toBeGreaterThan(50);
    for (const offer of all) {
      expect(offer.monthly.currency).toBe("EUR");
      expect(offer.monthly.amount).toBeGreaterThan(0);
      expect(offer.billing).toBe("monthly");
      expect(offer.setupFee).toEqual({ amount: NETCUP_1M_SETUP_FEE_EUR, currency: "EUR" });
      expect(offer.pricesIncludeVat).toBe(false);
      expect(offer.source).toBe("static");
      expect(offer.asOf).toBe(NETCUP_PRICES_AS_OF);
    }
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
