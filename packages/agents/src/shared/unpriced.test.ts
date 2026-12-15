import { describe, expect, it } from "vitest";
import { noServerCost, ownServerOption } from "../design/own";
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

  const orderedCost = (amount: number) => ({
    monthly: { amount, currency: "EUR" as const },
    breakdown: [
      {
        item: "OVHcloud VPS vps-2027-model3",
        monthly: { amount, currency: "EUR" as const },
        billing: "monthly" as const,
      },
    ],
    source: "static" as const,
    pricesIncludeVat: false,
    asOf: "2026-12-01T00:00:00Z",
  });

  it("treats an ordered VPS as priced and checks budget (over, exact boundary, within, €0 promo)", () => {
    const build = (price: number, budget: number) =>
      ownServerOption(
        {
          facts: makeFacts(),
          requirements: makeRequirements({
            provider: "own",
            budgetMonthly: { amount: budget, currency: "EUR" },
          }),
          access: "public",
        },
        offer,
        {
          title: "A new VPS on OVHcloud VPS",
          noun: "OVHcloud VPS",
          serverType: "vps-2027-model3",
          ordered: {
            cost: orderedCost(price),
            priceNote: `OVHcloud VPS bills it: €${price.toFixed(2)} a month, excl. VAT.`,
          },
        },
      ).option;

    const over = build(12.24, 5);
    expect(isUnpriced(over)).toBe(false);
    expect(over.fitsBudget).toBe(false);

    const exact = build(12.24, 12.24);
    expect(isUnpriced(exact)).toBe(false);
    expect(exact.fitsBudget).toBe(true);

    const within = build(12.24, 15);
    expect(isUnpriced(within)).toBe(false);
    expect(within.fitsBudget).toBe(true);

    // Promo €0 ordered VPS is still priced (not "you already pay for it").
    const promo = build(0, 5);
    expect(isUnpriced(promo)).toBe(false);
    expect(promo.fitsBudget).toBe(true);
  });

  it("keeps existing own servers, Proxmox VMs, shared servers, and Portainer unpriced", () => {
    const own = ownServerOption(
      {
        facts: makeFacts(),
        requirements: makeRequirements({ provider: "own" }),
        access: "public",
      },
      offer,
    ).option;
    expect(isUnpriced(own)).toBe(true);
    expect(own.fitsBudget).toBe(true);

    const proxmox = ownServerOption(
      {
        facts: makeFacts(),
        requirements: makeRequirements({ provider: "own" }),
        access: "public",
      },
      offer,
      { title: "A new VM on Proxmox VE", noun: "Proxmox VE VM", serverType: "vm-small" },
    ).option;
    expect(isUnpriced(proxmox)).toBe(true);
    expect(proxmox.fitsBudget).toBe(true);

    const shared = ownServerOption(
      {
        facts: makeFacts(),
        requirements: makeRequirements({ provider: "own" }),
        access: "public",
        shares: { app: "blog", provider: "Hetzner Cloud", proxied: false, others: [] },
      },
      offer,
    ).option;
    expect(isUnpriced(shared)).toBe(true);
    expect(shared.fitsBudget).toBe(true);

    expect(
      isUnpriced({
        target: { ...own.target, provider: "portainer" },
        cost: noServerCost("Your Portainer", "EUR", "2026-12-01T00:00:00Z"),
      }),
    ).toBe(true);
  });
});
