import { describe, expect, it } from "vitest";
import { ownServerOption } from "../design/own";
import { makeFacts, makeRequirements } from "../testing";
import { isUnpriced } from "./unpriced";

describe("isUnpriced and ordered VPS pricing", () => {
  const offer = {
    id: "vps-2027-model3",
    name: "vps-2027-model3",
    location: "DE",
    vcpus: 6,
    memoryGb: 12,
    diskGb: 100,
    cpuType: "shared" as const,
    architecture: "x86" as const,
    monthly: { amount: 12.24, currency: "EUR" as const },
    priceSource: "static" as const,
    asOf: "2026-12-01T00:00:00Z",
  };

  it("treats an ordered VPS with positive monthly cost as priced and checks budget", () => {
    const orderedCost = {
      monthly: { amount: 12.24, currency: "EUR" as const },
      breakdown: [
        {
          item: "OVHcloud VPS vps-2027-model3",
          monthly: { amount: 12.24, currency: "EUR" as const },
        },
      ],
      source: "static" as const,
      pricesIncludeVat: false,
      asOf: "2026-12-01T00:00:00Z",
    };

    const over = ownServerOption(
      {
        facts: makeFacts(),
        requirements: makeRequirements({
          provider: "own",
          budgetMonthly: { amount: 5, currency: "EUR" },
        }),
        access: "public",
      },
      offer,
      {
        title: "A new VPS on OVHcloud VPS",
        noun: "OVHcloud VPS",
        serverType: "vps-2027-model3",
        ordered: {
          cost: orderedCost,
          priceNote: "OVHcloud VPS bills it: €12.24 a month, excl. VAT.",
        },
      },
    );
    expect(isUnpriced(over.option)).toBe(false);
    expect(over.option.fitsBudget).toBe(false);

    const within = ownServerOption(
      {
        facts: makeFacts(),
        requirements: makeRequirements({
          provider: "own",
          budgetMonthly: { amount: 15, currency: "EUR" },
        }),
        access: "public",
      },
      offer,
      {
        title: "A new VPS on OVHcloud VPS",
        noun: "OVHcloud VPS",
        serverType: "vps-2027-model3",
        ordered: {
          cost: orderedCost,
          priceNote: "OVHcloud VPS bills it: €12.24 a month, excl. VAT.",
        },
      },
    );
    expect(isUnpriced(within.option)).toBe(false);
    expect(within.option.fitsBudget).toBe(true);
  });

  it("still treats an unpriced own server as unpriced", () => {
    const own = ownServerOption(
      {
        facts: makeFacts(),
        requirements: makeRequirements({ provider: "own" }),
        access: "public",
      },
      offer,
    );
    expect(isUnpriced(own.option)).toBe(true);
    expect(own.option.fitsBudget).toBe(true);
  });
});
