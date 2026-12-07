import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
  PROXMOX_LOCATION,
  PROXMOX_SIZE_LADDER,
  parseProxmoxSize,
  StaticProxmoxCatalog,
} from "./sizes";

describe("074 T7407: Proxmox VE size ladder, pattern parser, and static catalog", () => {
  it("parses ladder and custom c<cores>-m<GiB>-d<GiB> sizes", () => {
    expect(parseProxmoxSize("c1-m2-d20")).toEqual({
      id: "c1-m2-d20",
      vcpus: 1,
      memoryGb: 2,
      diskGb: 20,
    });
    expect(parseProxmoxSize("c6-m12-d120")).toEqual({
      id: "c6-m12-d120",
      vcpus: 6,
      memoryGb: 12,
      diskGb: 120,
    });
  });

  it("refuses zero, malformed, too-small disk, or oversized size values", () => {
    for (const bad of [
      "",
      "small",
      "c0-m4-d40",
      "c2-m0-d40",
      "c2-m4-d0",
      "c02-m4-d40",
      "c2-m4-d5",
      "c129-m4-d40",
      "c2-m1025-d40",
      "c2-m4-d20000",
      "c2-m4",
      "c-2-m4-d40",
    ]) {
      expect(() => parseProxmoxSize(bad), `expected refusal for "${bad}"`).toThrow(OpsCrewError);
    }
  });

  it("lists all four ladder rungs at location node for 0 EUR with source static and no network", async () => {
    const catalog = new StaticProxmoxCatalog();
    const offers = await catalog.listOffers();
    expect(offers.map((o) => o.id)).toEqual(PROXMOX_SIZE_LADDER.map((r) => r.id));
    expect(offers.map((o) => o.id)).toEqual(["c1-m2-d20", "c2-m4-d40", "c4-m8-d80", "c8-m16-d160"]);

    for (const offer of offers) {
      expect(offer.location).toBe(PROXMOX_LOCATION);
      expect(offer.monthly).toEqual({ amount: 0, currency: "EUR" });
      expect(offer.source).toBe("static");
      expect(offer.cpuType).toBe("dedicated");
      expect(offer.architecture).toBe("x86");
      expect(offer.available).toBe(true);
      expect(offer.deprecated).toBe(false);
    }

    expect(await catalog.listOffers("node")).toHaveLength(4);
    expect(await catalog.listOffers("eu-central")).toEqual([]);

    const extras = await catalog.extras("node");
    expect(extras.snapshotsIncluded).toBe(true);
    expect(extras.source).toBe("static");
    await expect(catalog.extras("unknown")).rejects.toThrow(OpsCrewError);
  });
});
