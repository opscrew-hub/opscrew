import type { Currency } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { noServerCost, ownServerOption } from "../design/own";
import { makeFacts, makeRequirements, offer } from "../testing";
import { isUnpriced } from "./unpriced";

describe("isUnpriced and ordered VPS pricing", () => {
  const server = offer({
    provider: "ovhcloudvps",
    id: "vps-2027-model3",
    location: "DE",
    vcpus: 6,
    memoryGb: 12,
    diskGb: 100,
    price: 12.24,
  });

  const input = (budget: number, currency: Currency = "EUR") => ({
    facts: makeFacts(),
    requirements: makeRequirements({
      provider: "own",
      budgetMonthly: { amount: budget, currency },
    }),
    access: "public" as const,
  });

  const vps = {
    title: "A new VPS on OVHcloud VPS",
    noun: "OVHcloud VPS",
    serverType: server.id,
    custom: false,
  };

  it.each([
    [12.24, 5, "EUR", false],
    [12.24, 12.24, "EUR", true],
    [12.24, 15, "EUR", true],
    [0, 5, "EUR", true],
    // €12.24 converts to $13.46 at the fixed rate after rounding to cents.
    [12.24, 13.46, "USD", true],
    [12.24, 13.45, "USD", false],
    [0, 5, "USD", true],
  ] as const)(
    "prices a €%s ordered VPS against a %s %s budget",
    (amount, budget, currency, fits) => {
      const monthly = { amount, currency: "EUR" as const };
      const { option } = ownServerOption(
        input(budget, currency),
        { ...server, monthly },
        {
          ...vps,
          ordered: {
            cost: {
              monthly,
              breakdown: [{ item: server.id, monthly, billing: "monthly" }],
              source: server.source,
              pricesIncludeVat: server.pricesIncludeVat,
              asOf: server.asOf,
            },
            priceNote: `€${amount.toFixed(2)} a month, excl. VAT.`,
          },
        },
      );
      expect(isUnpriced(option)).toBe(false);
      expect(option.fitsBudget).toBe(fits);
    },
  );

  it("requires explicit free billing even when the monthly total is zero", () => {
    const { option } = ownServerOption(input(5), server);
    expect(isUnpriced({ target: option.target, cost: { ...option.cost, breakdown: [] } })).toBe(
      false,
    );
  });

  it("keeps an unknown custom size unpriced", () => {
    const { option } = ownServerOption(input(5), server, {
      ...vps,
      custom: true,
      serverType: "custom",
      ordered: {
        cost: noServerCost("Unknown size", "EUR", server.asOf),
        priceNote: "No price for this size.",
      },
    });
    expect(isUnpriced(option)).toBe(true);
    expect(option.fitsBudget).toBe(true);
  });

  it("keeps existing servers, Proxmox VMs, shared servers, preview hosts and Portainer unpriced", () => {
    const own = ownServerOption(input(5), server).option;
    const proxmox = ownServerOption(input(5), server, {
      title: "A new VM on Proxmox VE",
      noun: "Proxmox VE VM",
      serverType: "vm-small",
      custom: false,
    }).option;
    const shared = ownServerOption(
      {
        ...input(5),
        shares: {
          app: "blog",
          provider: "Hetzner Cloud",
          site: { proxied: false, web: { serving: "dns-only" } },
          others: [],
        },
      },
      server,
    ).option;
    const preview = ownServerOption(
      {
        ...input(5),
        previewHost: { environment: "staging", memoryMb: 4096, cloudflareOnly: false },
      },
      server,
    ).option;

    for (const option of [own, proxmox, shared, preview]) {
      expect(isUnpriced(option)).toBe(true);
      expect(option.fitsBudget).toBe(true);
    }
    expect(
      isUnpriced({
        target: { ...own.target, provider: "portainer" },
        cost: noServerCost("Your Portainer", "EUR", server.asOf),
      }),
    ).toBe(true);
  });
});
