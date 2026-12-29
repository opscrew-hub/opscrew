/**
 * Advise's proposal of web servers on demand (100, T10010): only where OpsCrew can create them
 * billed by the hour, and only when the history's hours under load make that cheaper.
 */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { makeRequirements, testPlan } from "../../testing";
import { createsOnDemand } from "../on-demand";
import type { Proposal, Readings, ServerHistory } from "../types";
import {
  hetznerTable,
  history,
  ids,
  linodeTable,
  reading,
  readingsOf,
  server,
  texts,
  validated,
  vultrTable,
  withServerType,
} from "./__fixtures__/rule-readings";
import { onDemandRules } from "./on-demand";
import { scalingRules } from "./scaling";

const plan = withServerType(testPlan({ deployed: true }), "cx23");
const onDemand = validated((readings) => onDemandRules(readings, scalingRules(readings)));

/** Two weeks whose load needs a second server 56 hours, on ten of the days. */
const PEAKS: Partial<ServerHistory> = {
  loadOverCpus: 0.3,
  extraCopyHours: 56,
  extraCopyDays: 10,
};

async function readings(
  o: { plan?: DeployPlan; past?: Partial<ServerHistory> } & Partial<Readings> = {},
): Promise<Readings> {
  const { plan: planned = plan, past = PEAKS, ...rest } = o;
  return readingsOf(planned, {
    servers: { app: server(reading({ cpus: 2 }), history(past)) },
    prices: [await hetznerTable(), await linodeTable(), await vultrTable()],
    requirements: makeRequirements({ region: "eu-central" }),
    ...rest,
  });
}

describe("createsOnDemand", () => {
  it("is every provider with hourly billing, no setup fee and a token of its own for the pool", () => {
    for (const { id, controllerToken } of CLOUD_PROVIDER_DECLARATIONS) {
      const { billing } = cloudProvider(id).offering;
      expect([id, createsOnDemand(id)]).toEqual([
        id,
        controllerToken !== undefined && billing.model === "hourly" && !billing.setupFee,
      ]);
    }
    expect(createsOnDemand("own")).toBe(false);
  });
});

describe("onDemandRules", () => {
  it("gives the expected price, the most it can cost and the price of keeping the server", async () => {
    const given = await readings();
    const [proposal] = onDemand(given);
    const offer = given.prices[0]?.offers.find((o) => o.id === "cx23");
    const extras = given.prices[0]?.extras;
    const hour = (offer?.hourly?.amount ?? 0) + (extras?.ipv4Hourly?.amount ?? 0);
    expect(hour).toBeGreaterThan(0);
    // 56 of 336 hours is a sixth of a month's 730.
    const added = Math.round(122 * hour * 100) / 100;
    expect(proposal).toMatchObject({
      id: "cost.app.servers-on-demand",
      category: "cost",
      urgency: "when-convenient",
      server: "app",
      title: "Have OpsCrew create the second web server only while the load needs it",
    });
    expect((proposal?.price?.after ?? 0) - (proposal?.price?.before ?? 0)).toBeCloseTo(added, 2);
    const why = texts(proposal);
    expect(why).toContain(
      "The load rises and falls: it needed more than one web server on 10 days",
    );
    expect(why).toContain("[56 server hours beside the first server]");
    expect(why).toContain("against keeping a second one all month");
    expect(why).toContain("The most they can cost in a month");
    const most = (proposal?.price?.before ?? 0) + Math.round(744 * hour * 100) / 100;
    expect(why).toContain(`€${most.toFixed(2)}`);
    expect(why).toContain("about 122 hours a month");
    expect(why).toContain("you can keep the servers instead, at any provider");
    expect(why).not.toContain("retarget");
    // The plan needs the place of the servers too, or `design` stops.
    expect(proposal?.apply).toMatchObject({
      kind: "manual",
      text: expect.stringContaining("`scaling.pool` to `provider: hetzner` and `location: nbg1`"),
    });
    // What it takes besides the plan: a project and a token of its own, and a deploy between two runs.
    expect(proposal?.apply).toMatchObject({
      text: expect.stringMatching(
        /project at Hetzner for these servers alone.*OPSCREW_CONTROLLER_HCLOUD_TOKEN.*`opscrew provision`\. Merge OpsCrew's pull request and let it deploy, then run `opscrew provision` again: it tries one server/,
      ),
    });
  });

  it("proposes Linode-native servers on demand with 'an account' and OPSCREW_CONTROLLER_LINODE_TOKEN", async () => {
    expect(createsOnDemand("linode")).toBe(true);
    const onLinode = {
      ...plan,
      target: {
        ...plan.target,
        provider: "linode",
        location: "eu-central",
        serverType: "g6-standard-2",
      },
    } as DeployPlan;
    const [proposal] = onDemand(await readings({ plan: onLinode }));
    expect(proposal?.id).toBe("cost.app.servers-on-demand");
    expect(proposal?.price?.currency).toBe("USD");
    const why = texts(proposal);
    expect(why).not.toContain("retarget");
    expect(proposal?.apply).toMatchObject({
      kind: "manual",
      text: expect.stringContaining(
        "`scaling.pool` to `provider: linode` and `location: eu-central`",
      ),
    });
    expect(proposal?.apply).toMatchObject({
      text: expect.stringContaining("Make an account at Linode for these servers alone"),
    });
    expect(proposal?.apply).toMatchObject({
      text: expect.stringContaining("OPSCREW_CONTROLLER_LINODE_TOKEN"),
    });
  });

  it("names where it can be done, that nothing has to move, and a move's price, from elsewhere", async () => {
    const elsewhere = {
      ...plan,
      target: {
        ...plan.target,
        provider: "vultr",
        location: "fra",
        serverType: "vc2-2c-4gb",
      },
    } as DeployPlan;
    const [proposal] = onDemand(await readings({ plan: elsewhere }));
    expect(proposal?.id).toBe("cost.app.servers-on-demand");
    const why = texts(proposal);
    expect(why).toContain("OpsCrew can create servers on demand only at Hetzner");
    expect(why).toContain("The app stays at Vultr and nothing has to move");
    expect(why).toContain("`opscrew retarget --to hetzner` would move the whole app there");
    expect(proposal?.price?.currency).toBe("USD");
  });

  it("proposes nothing on too little history, a steady load, or none", async () => {
    for (const past of [
      { ...PEAKS, days: 6 },
      { ...PEAKS, extraCopyDays: 3 },
      { ...PEAKS, extraCopyHours: 14 * 24, extraCopyDays: 14 },
      { ...PEAKS, extraCopyHours: 0, extraCopyDays: 0 },
      { loadOverCpus: 0.3 },
    ]) {
      expect(onDemand(await readings({ past }))).toEqual([]);
    }
  });

  it("proposes nothing when keeping the server costs no more", async () => {
    const list = await hetznerTable();
    const dear = {
      ...list,
      offers: list.offers.map((o) => ({ ...o, hourly: { amount: 1, currency: "EUR" as const } })),
    };
    expect(onDemand(await readings({ prices: [dear] }))).toEqual([]);
  });

  it("proposes nothing with something in the way of a second copy", async () => {
    const kept = { ...plan, storage: { files: { dir: "uploads" } } } as DeployPlan;
    expect(onDemand(await readings({ plan: kept }))).toEqual([]);
  });

  it("proposes nothing where the private network is Tailscale alone, which the plan refuses", async () => {
    const mesh = { provider: "tailscale", tags: ["tag:opscrew-shop"] };
    const meshOnly = { ...plan, network: { members: [], mesh } } as unknown as DeployPlan;
    expect(onDemand(await readings({ plan: meshOnly }))).toEqual([]);
  });

  it("compares the kept web servers with the same servers on demand", async () => {
    const two = {
      ...plan,
      app: { ...plan.app, servers: ["web2"] },
      servers: [
        {
          name: "web2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cx23",
            backups: false,
          },
        },
      ],
    } as DeployPlan;
    const proposals = onDemand(await readings({ plan: two }));
    expect(ids(proposals)).toEqual(["cost.app.servers-on-demand"]);
    expect(proposals[0]?.price?.after).toBeLessThan(proposals[0]?.price?.before ?? 0);
    expect(proposals[0]?.apply).toMatchObject({
      kind: "manual",
      text: expect.stringContaining("take `web2` out of `app.servers` and `servers`"),
    });
    const poolMode = "on-demand";
    for (const scaling of [
      { autoscale: { poolMode, statelessCopies: ["web3"] } },
      { workerAutoscale: { poolMode, workers: [{ worker: "mailer", copies: ["mailer2"] }] } },
    ]) {
      const scaled = { ...two, scaling } as unknown;
      expect(onDemand(await readings({ plan: scaled as DeployPlan }))).toEqual([]);
    }
    // Not beside the advice to take one of them away.
    const fewer = { id: "cost.app.one-fewer-copy" } as Proposal;
    expect(onDemandRules(await readings({ plan: two }), [fewer])).toEqual([]);
  });
});
