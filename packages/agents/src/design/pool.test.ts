// Feature 100 (T10017): design completes the pool of servers on demand (ADR 0042, amendment of
// 2026-12-23, points 7 to 9).
import type { ComputeOffer } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { MemoryCatalog, offer, testKeyPair, testPlan } from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { EditedScalingSchema } from "./placement-edits";
import { designPool, type PoolInput } from "./pool";

const eur = (amount: number) => ({ amount, currency: "EUR" as const });

const OFFERS: ComputeOffer[] = [
  offer({ id: "cx13", vcpus: 1, memoryGb: 0.5, diskGb: 20, price: 2, hourly: eur(0.003) }),
  offer({
    id: "cax11",
    vcpus: 2,
    memoryGb: 4,
    diskGb: 40,
    price: 3,
    hourly: eur(0.005),
    architecture: "arm",
  }),
  offer({ id: "cx23", vcpus: 2, memoryGb: 4, diskGb: 40, price: 5, hourly: eur(0.008) }),
  offer({ id: "cx33", vcpus: 4, memoryGb: 8, diskGb: 80, price: 9, hourly: eur(0.015) }),
  offer({ id: "cx43", vcpus: 8, memoryGb: 16, diskGb: 160, price: 15 }),
];

const NETWORK = {
  range: "10.200.4.0/24",
  members: [
    { name: "app", address: "10.200.4.1", port: 51820, publicKey: testKeyPair("app").publicKey },
    { name: "data", address: "10.200.4.2", port: 51820, publicKey: testKeyPair("data").publicKey },
  ],
};

/** {@link designPool} for one web copy and one worker's, with `edited` as the user wrote it. */
function design(
  edited: Partial<PoolInput["edited"]> = {},
  over: Partial<PoolInput> & { change?: (plan: DeployPlan) => DeployPlan } = {},
) {
  const { change = (plan: DeployPlan) => plan, ...input } = over;
  const plan = change(withCreatedCopies(testPlan()));
  const { pool: _designed, ...scaling } = plan.scaling ?? {};
  return designPool({
    plan: { ...plan, scaling, cost: { monthly: eur(10) } },
    edited: { provider: "hetzner", location: "nbg1", ...edited },
    network: NETWORK,
    before: undefined,
    architecture: "x86",
    catalogFor: async () =>
      new MemoryCatalog(OFFERS, {
        ipv4Monthly: eur(0.5),
        ipv4Hourly: eur(0.001),
        backupPercent: 20,
        pricesIncludeVat: false,
      }),
    ...input,
  });
}

const size = (serverType: string) => ({ sizes: [{ runs: "mailer", serverType }] });

describe("designPool", () => {
  it("adds the cheapest type that holds each service, its hourly price with the address, and the slots", async () => {
    const { pool, lines } = await design();
    expect(pool).toMatchObject({
      provider: "hetzner",
      location: "nbg1",
      sizes: [
        { runs: "app", serverType: "cx23", hourlyPrice: eur(0.009) },
        { runs: "mailer", serverType: "cx23", hourlyPrice: eur(0.009) },
      ],
      slots: [
        { name: "web-9", address: "10.200.4.3" },
        { name: "job-9", address: "10.200.4.4" },
      ],
    });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(
      /^Servers on demand for the web copies: up to 1 cx23 .* 0\.009 EUR an/,
    );
    // 2 servers x 0.009 x 744 hours = 13.40, beside the 10 that always run.
    expect(lines[2]).toMatch(/The most the app can cost is .*23\.40.*10\.00.*13\.40.*744 hours/);
  });

  it("makes a pool the plan's schema accepts, but for the refusals T10008 removes", async () => {
    const network = { ...NETWORK, members: NETWORK.members.slice(0, 1) };
    const { pool } = await design({}, { network });
    const plan = withCreatedCopies(testPlan());
    const parsed = DeployPlanSchema.safeParse({
      ...plan,
      network,
      scaling: { ...plan.scaling, pool },
    });
    const left = (parsed.error?.issues ?? []).map((issue) => issue.message);
    expect(left).toHaveLength(2);
    for (const message of left) expect(message).toMatch(/^can't be "on-demand" (yet|for workers)/);
  });

  it("keeps the user's type and the slots with their keys, and prices anew", async () => {
    const { publicKey } = testKeyPair("job-9");
    const { pool } = await design({
      sizes: [
        {
          runs: "mailer",
          serverType: "cx33",
          hourlyPrice: { ...eur(0.001), asOf: "2026-01-01T00:00:00.000Z" },
        },
      ],
      slots: [
        { name: "job-9", address: "10.200.4.50", publicKey },
        { name: "gone", address: "10.200.4.3" },
      ],
    });
    expect(pool.sizes[1]).toMatchObject({ serverType: "cx33", hourlyPrice: eur(0.016) });
    expect(pool.slots).toEqual([
      { name: "web-9", address: "10.200.4.4" },
      { name: "job-9", address: "10.200.4.50", publicKey },
    ]);
  });

  it("gives no slot the address of a server this design takes out", async () => {
    const old = { ...(NETWORK.members[1] as (typeof NETWORK.members)[0]), name: "old" };
    const before = {
      members: [...NETWORK.members, { ...old, address: "10.200.4.3" }],
      devices: [],
    };
    const { pool } = await design({}, { before });
    expect(pool.slots.map((s) => s.address)).toEqual(["10.200.4.4", "10.200.4.5"]);
  });

  it("rounds an hour's price up", async () => {
    const catalogFor = async () =>
      new MemoryCatalog(
        [
          offer({
            id: "cx23",
            vcpus: 2,
            memoryGb: 4,
            diskGb: 40,
            price: 5,
            hourly: eur(0.0080004),
          }),
        ],
        {
          ipv4Monthly: eur(0.5),
          ipv4Hourly: eur(0.0010003),
          backupPercent: 20,
          pricesIncludeVat: false,
        },
      );
    const { pool } = await design({}, { catalogFor });
    expect(pool.sizes[0]?.hourlyPrice.amount).toBe(0.009002);
  });

  it("takes the app's processor architecture", async () => {
    const { pool } = await design({}, { architecture: "arm" });
    expect(pool.sizes.map((s) => s.serverType)).toEqual(["cax11", "cax11"]);
  });

  it.each([
    ["a provider with no token for the pool", { provider: "linode" as const }, /can't be "linode"/],
    ["a type that is not offered", size("cx99"), /no server type cx99 in nbg1/],
    ["a type that is too small", size("cx13"), /cx13 .* has 0\.5 GB of memory/],
    ["another processor", size("cax11"), /has an ARM processor/],
    ["a type without an hourly price", size("cx43"), /no hourly price for cx43/],
    ["a location without servers", { location: "hel1" }, /No available .* in hel1/],
  ])("refuses %s", async (_what, edited, message) => {
    await expect(design(edited)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(message),
      hint: expect.stringContaining("opscrew design"),
    });
  });

  it("refuses more than the cap with what always runs, and a worker over its share", async () => {
    const capped = (amount: number, share: number) => (plan: DeployPlan) => {
      const { autoscale, workerAutoscale } = plan.scaling ?? {};
      if (autoscale === undefined || workerAutoscale === undefined) throw new Error("no policies");
      const monthlyBudgetCap = eur(amount);
      const workers = workerAutoscale.workers.map((w) => ({ ...w, monthlyShare: eur(share) }));
      return {
        ...plan,
        scaling: {
          ...plan.scaling,
          autoscale: { ...autoscale, monthlyBudgetCap },
          workerAutoscale: { ...workerAutoscale, monthlyBudgetCap, workers },
        },
      };
    };
    await expect(design({}, { change: capped(23, 20) })).rejects.toThrow(
      /can cost up to .*23\.40.* over monthlyBudgetCap/,
    );
    await expect(design({}, { change: capped(24, 6) })).rejects.toThrow(
      /Worker mailer's servers can cost up to .*6\.70.* over its monthlyShare/,
    );
    await expect(design({}, { change: capped(24, 7) })).resolves.toBeDefined();
  });
});

describe("the most in another currency", () => {
  /** Caps and share of `withCreatedCopies` in USD. */
  const inUsd = (plan: DeployPlan): DeployPlan => {
    const { autoscale, workerAutoscale } = plan.scaling ?? {};
    if (autoscale === undefined || workerAutoscale === undefined) throw new Error("no policies");
    const usd = (amount: number) => ({ amount, currency: "USD" as const });
    const workers = workerAutoscale.workers.map((w) => ({ ...w, monthlyShare: usd(50) }));
    return {
      ...plan,
      scaling: {
        ...plan.scaling,
        autoscale: { ...autoscale, monthlyBudgetCap: usd(500) },
        workerAutoscale: { ...workerAutoscale, monthlyBudgetCap: usd(500), workers },
      },
    };
  };

  it("refuses a cap in another currency than the pool's prices, and says which to write", async () => {
    await expect(design({}, { change: inUsd })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/monthlyBudgetCap is in USD, but .* in EUR/),
      hint: expect.stringMatching(
        /^Write monthlyBudgetCap and each worker's monthlyShare in EUR .*opscrew design/,
      ),
    });
  });

  it("converts what always runs, rounded up, and names the rate", async () => {
    const plan = withCreatedCopies(testPlan());
    const { pool: _designed, ...scaling } = plan.scaling ?? {};
    const monthly = { amount: 10, currency: "USD" as const };
    const { lines } = await design({}, { plan: { ...plan, scaling, cost: { monthly } } });
    // 10 USD is 9.0909 EUR, and 9.10 + 13.40 = 22.50.
    expect(lines[2]).toMatch(
      /can cost is .*22\.50.*: .*9\.10.* for what always runs \(.*10\.00.* converted at 1 EUR = 1\.10 USD\), and .*13\.40/,
    );
  });
});

describe("the pool as the user writes it", () => {
  it("needs only a provider and a location", () => {
    const pool = { provider: "hetzner", location: "nbg1" };
    expect(EditedScalingSchema.parse({ pool })).toEqual({ pool });
    expect(EditedScalingSchema.safeParse({ pool: { provider: "hetzner" } }).success).toBe(false);
  });
});
