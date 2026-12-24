// Feature 100 (T10017): `scaling.pool` and the one function that lists an app's copies (ADR 0042,
// amendment of 2026-12-23, points 7 to 9 and 12).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  appCopies,
  appCopyServers,
  createdCopies,
  type DeployPlan,
  DeployPlanSchema,
  hasRemoteAppCopies,
  MAX_POOL_SLOTS,
  type Pool,
  parseArtifact,
  poolMonthlyMost,
  poolProviders,
  poolServers,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const key = () => randomBytes(32).toString("base64");
const asOf = "2026-12-23T10:00:00.000Z";
const eur = (amount: number) => ({ amount, currency: "EUR" as const, asOf });

const WEB = {
  app: "acme-web",
  environment: "prod",
  poolMode: "on-demand" as const,
  statelessCopies: ["web-2", "web-3"],
  minCopies: 1,
  maxCopies: 3,
  triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 25 }],
  monthlyBudgetCap: { amount: 60, currency: "EUR" as const },
};

const WORKERS = {
  poolMode: "on-demand" as const,
  monthlyBudgetCap: { amount: 60, currency: "EUR" as const },
  workers: [
    {
      worker: "mailer",
      copies: ["job-2"],
      maxCopies: 2,
      backlog: { command: "node backlog.js", unit: "jobs", scaleOutAbove: 100, scaleInBelow: 5 },
      monthlyShare: { amount: 20, currency: "EUR" as const },
    },
  ],
};

const POOL: Pool = {
  provider: "hetzner",
  location: "nbg1",
  sizes: [
    { runs: "app", serverType: "cpx22", hourlyPrice: eur(0.01) },
    { runs: "mailer", serverType: "cx23", hourlyPrice: eur(0.02) },
  ],
  slots: [
    { name: "web-2", address: "10.200.4.10" },
    { name: "web-3", address: "10.200.4.11" },
    { name: "job-2", address: "10.200.4.12", publicKey: key() },
  ],
};

type Draft = Record<string, unknown>;

/** The fixture plan with a worker, a network and both policies creating servers. */
async function draft(over: { pool?: unknown; scaling?: Draft; plan?: Draft } = {}): Promise<Draft> {
  const base = parseArtifact(
    "plan",
    await readFile(new URL("plan.yaml", FIXTURES), "utf8"),
    "fixture",
  );
  return {
    ...base,
    processes: {
      workers: [{ name: "mailer", command: "node mailer.js", source: "user" }],
      cron: [],
    },
    network: {
      range: "10.200.4.0/24",
      members: [{ name: "app", address: "10.200.4.1", port: 51820, publicKey: key() }],
      devices: [{ name: "laptop", address: "10.200.4.100", publicKey: key(), addedAt: asOf }],
    },
    scaling: {
      autoscale: WEB,
      workerAutoscale: WORKERS,
      pool: "pool" in over ? over.pool : POOL,
      ...over.scaling,
    },
    ...over.plan,
  };
}

/** The refusals of such a plan. */
async function refusals(over: Parameters<typeof draft>[0] = {}): Promise<string[]> {
  const parsed = DeployPlanSchema.safeParse(await draft(over));
  return (parsed.error?.issues ?? []).map((issue) => `${issue.path.join(".")} ${issue.message}`);
}

const pool = (over: Partial<Pool>): { pool: Pool } => ({ pool: { ...POOL, ...over } });

describe("scaling.pool (feature 100)", () => {
  it("takes a pool for the web copies and a worker, together and each alone", async () => {
    expect(DeployPlanSchema.parse(await draft()).scaling?.pool).toEqual(POOL);
    const web = { ...POOL, sizes: POOL.sizes.slice(0, 1), slots: POOL.slots.slice(0, 2) };
    const workers = { ...POOL, sizes: POOL.sizes.slice(1), slots: POOL.slots.slice(2) };
    expect(await refusals({ pool: web, scaling: { workerAutoscale: undefined } })).toEqual([]);
    expect(await refusals({ pool: workers, scaling: { autoscale: undefined } })).toEqual([]);
  });

  it("leaves a plan without a pool as it is", async () => {
    const { scaling: _none, ...rest } = await draft();
    expect("scaling" in DeployPlanSchema.parse(rest)).toBe(false);
  });

  it("is refused without copies on demand, and asked for once with them", async () => {
    const kept = await refusals({ scaling: { autoscale: undefined, workerAutoscale: undefined } });
    expect(kept).toEqual([expect.stringMatching(/^scaling\.pool is only for copies on servers/)]);
    for (const scaling of [{}, { autoscale: undefined }, { workerAutoscale: undefined }]) {
      expect(await refusals({ pool: undefined, scaling })).toEqual([
        expect.stringMatching(
          /^scaling\.pool is required with poolMode: "on-demand": name the provider and the location .* run opscrew design/,
        ),
      ]);
    }
  });

  it("is refused in the environment of pull-request previews", async () => {
    const environment = {
      name: "preview",
      previews: { cap: 3, lifetimeDays: 7, domain: "pr.example.com" },
    };
    const named = { ...WEB, environment: "preview" };
    const found = await refusals({ plan: { environment }, scaling: { autoscale: named } });
    expect(found).toContainEqual(
      expect.stringMatching(
        /^scaling\.pool is refused in the environment of pull-request previews: .* use poolMode: "kept"/,
      ),
    );
  });

  it("takes every provider that declares a token for the pool, and names them for another", async () => {
    expect(poolProviders()).toEqual(
      CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.controllerToken !== undefined).map((d) => d.id),
    );
    const other = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.controllerToken === undefined);
    const [refusal = ""] = await refusals(pool({ provider: other?.id as Pool["provider"] }));
    expect(refusal).toMatch(/^scaling\.pool\.provider can't be /);
    for (const id of poolProviders()) expect(refusal).toContain(id);
  });

  it("takes the location and server type names of every hourly provider", async () => {
    for (const [location, serverType] of [
      ["nbg1", "cpx22"],
      ["fr-par-1", "DEV1-S"],
      ["GRA11", "b3-8"],
      ["de-fra1", "STARTER-2xCPU-4GB"],
      ["fra1", "s-2vcpu-4gb"],
      ["de/fra/1", "vcpu-2-4"],
    ] as const) {
      const sizes = POOL.sizes.map((size) => ({ ...size, serverType }));
      expect(await refusals(pool({ location, sizes })), location).toEqual([]);
    }
    for (const name of [
      "nbg1; reboot",
      "a/../../servers",
      "a//b",
      "/a",
      "a/",
      "a/.b",
      "..",
      "a".repeat(65),
    ]) {
      const sizes = POOL.sizes.map((size) => ({ ...size, serverType: name }));
      const found = (await refusals(pool({ location: name, sizes }))).join("\n");
      expect(found, name).toMatch(/pool\.location must be the provider's own name of a location/);
      expect(found, name).toMatch(/serverType must be the provider's own name of a server type/);
    }
    expect(await refusals(pool({ location: "a".repeat(64) }))).toEqual([]);
  });

  it("needs one size for each service on created servers", async () => {
    const [web, mailer] = POOL.sizes as [Pool["sizes"][0], Pool["sizes"][0]];
    expect((await refusals(pool({ sizes: [web] }))).join()).toMatch(
      /pool\.sizes has no server type for mailer: run opscrew design/,
    );
    expect((await refusals(pool({ sizes: [web, mailer, mailer] }))).join()).toMatch(
      /sizes\.2\.runs "mailer" already has a size/,
    );
    const reports = { ...web, runs: "reports" };
    expect((await refusals(pool({ sizes: [web, mailer, reports] }))).join()).toMatch(
      /sizes\.2\.runs "reports" runs on no created server: remove this entry, or use app or mailer/,
    );
    const usd = { ...mailer, hourlyPrice: { ...mailer.hourlyPrice, currency: "USD" as const } };
    expect((await refusals(pool({ sizes: [web, usd] }))).join()).toMatch(
      /sizes\.1\.hourlyPrice\.currency must be EUR/,
    );
  });

  it("needs one free place on the network for each created server", async () => {
    const [web2, web3, job2] = POOL.slots as [Pool["slots"][0], Pool["slots"][0], Pool["slots"][0]];
    const slots = async (...all: Pool["slots"]) =>
      (await refusals(pool({ slots: all }))).join("\n");
    expect(await slots(web2, web3)).toMatch(/pool\.slots has no place on the network for job-2/);
    expect(await slots(web2, web3, job2, job2)).toMatch(
      /slots\.3\.name "job-2" already has a slot/,
    );
    expect(await slots(web2, web3, job2, { name: "old", address: "10.200.4.13" })).toMatch(
      /slots\.3\.name "old" is no copy OpsCrew creates/,
    );
    const at = (address: string) => slots(web2, web3, { ...job2, address });
    expect(await at("10.200.4.10")).toMatch(/10\.200\.4\.10 is already the address of web-2/);
    for (const outside of ["10.200.4.1", "10.200.4.100", "10.200.5.12"]) {
      expect(await at(outside), outside).toMatch(
        /must be one of the network's addresses for servers, from 10\.200\.4\.2 to 10\.200\.4\.99/,
      );
    }
  });

  it("needs a key of its own for each created server", async () => {
    const [web2, web3, job2] = POOL.slots as [Pool["slots"][0], Pool["slots"][0], Pool["slots"][0]];
    const [app, laptop] = [key(), key()];
    const network = {
      range: "10.200.4.0/24",
      members: [{ name: "app", address: "10.200.4.1", port: 51820, publicKey: app }],
      devices: [{ name: "laptop", address: "10.200.4.100", publicKey: laptop, addedAt: asOf }],
    };
    const withKey = async (publicKey: string | undefined) =>
      refusals({ ...pool({ slots: [web2, { ...web3, publicKey }, job2] }), plan: { network } });
    expect(await withKey(key())).toEqual([]);
    for (const [other, path, publicKey] of [
      ["app", 1, app],
      ["laptop", 1, laptop],
      ["web-3", 2, job2.publicKey],
    ] as const) {
      expect(await withKey(publicKey), other).toEqual([
        expect.stringMatching(
          new RegExp(
            `^scaling\\.pool\\.slots\\.${path}\\.publicKey is already the key of ${other}`,
          ),
        ),
      ]);
    }
  });

  it("refuses more servers than the network has addresses for", async () => {
    const slots = Array.from({ length: MAX_POOL_SLOTS + 1 }, (_, i) => ({
      name: `w-${i}`,
      address: "10.200.4.10",
    }));
    expect((await refusals(pool({ slots }))).join()).toMatch(/can't be more than 98/);
  });

  it("needs a WireGuard network", async () => {
    expect((await refusals({ plan: { network: undefined } })).join()).toMatch(
      /^network is required with servers OpsCrew creates/,
    );
    const mesh = { provider: "tailscale", tags: ["tag:opscrew-shop"] };
    expect((await refusals({ plan: { network: { mesh } } })).join()).toMatch(
      /network must have a WireGuard network \(range and members\)/,
    );
  });

  it("refuses an app's server that a created one can't reach", async () => {
    const target = { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" };
    expect((await refusals({ plan: { target } })).join("\n")).toMatch(
      /scaling\.pool is refused with target\.access: "tunnel"/,
    );
  });

  it("refuses a name that is a device's", async () => {
    const slots = POOL.slots.map((s) => (s.name === "job-2" ? { ...s, name: "laptop" } : s));
    const workers = [{ ...WORKERS.workers[0], copies: ["laptop"] }];
    const found = await refusals({
      ...pool({ slots }),
      scaling: { workerAutoscale: { ...WORKERS, workers } },
    });
    expect(found).toEqual([expect.stringMatching(/copies "laptop" is the name of a device/)]);
  });

  it("refuses worker servers on demand for an app that keeps data on its server", async () => {
    const found = await refusals({
      scaling: { autoscale: undefined },
      pool: { ...POOL, sizes: POOL.sizes.slice(1), slots: POOL.slots.slice(2) },
      plan: { storage: { files: { dir: "public/uploads" } } },
    });
    expect(found.join("\n")).toMatch(/can't be "on-demand" with storage\.files/);
  });
});

describe("the most the pool can cost (point 7)", () => {
  const plan = {
    app: {},
    processes: { workers: [{ name: "mailer" }] },
    scaling: { pool: POOL, autoscale: WEB, workerAutoscale: WORKERS },
  };

  it("is every slot's hourly price for 744 hours", () => {
    // 2 web servers at 0.01 and 1 worker server at 0.02.
    expect(poolMonthlyMost(plan)).toEqual({ amount: 29.76, currency: "EUR" });
    expect(poolMonthlyMost(plan, "app")).toEqual({ amount: 14.88, currency: "EUR" });
    expect(poolMonthlyMost(plan, "mailer")).toEqual({ amount: 14.88, currency: "EUR" });
    expect(poolMonthlyMost({ app: {} })).toBeUndefined();
  });

  it("rounds up to a cent", () => {
    const sizes = [{ runs: "mailer", serverType: "cx23", hourlyPrice: eur(0.00601) }];
    const { autoscale: _web, ...scaling } = plan.scaling;
    // 4.47144
    expect(
      poolMonthlyMost({ ...plan, scaling: { ...scaling, pool: { ...POOL, sizes } } })?.amount,
    ).toBe(4.48);
  });

  it("gives each server with what it runs, its size and its place", () => {
    expect(poolServers(plan).map((s) => [s.name, s.runs, s.serverType, s.address])).toEqual([
      ["web-2", "app", "cpx22", "10.200.4.10"],
      ["web-3", "app", "cpx22", "10.200.4.11"],
      ["job-2", "mailer", "cx23", "10.200.4.12"],
    ]);
  });

  it("is refused over the cap, and over a worker's share", async () => {
    const cap = { amount: 29, currency: "EUR" };
    expect(
      await refusals({
        scaling: {
          autoscale: { ...WEB, monthlyBudgetCap: cap },
          workerAutoscale: { ...WORKERS, monthlyBudgetCap: cap },
        },
      }),
    ).toEqual([
      expect.stringMatching(
        /^scaling\.autoscale\.monthlyBudgetCap is 29\.00 EUR, but the servers OpsCrew may create can cost up to 29\.76 EUR a month \(every server running for 744 hours\)/,
      ),
    ]);
    const workers = [{ ...WORKERS.workers[0], monthlyShare: { amount: 14, currency: "EUR" } }];
    expect(await refusals({ scaling: { workerAutoscale: { ...WORKERS, workers } } })).toEqual([
      expect.stringMatching(/workers\.0\.monthlyShare is 14\.00 EUR, but worker "mailer"'s/),
    ]);
  });
});

describe("a cap in another currency than the pool's prices", () => {
  const cap = { amount: 500, currency: "USD" };
  const workers = [{ ...WORKERS.workers[0], monthlyShare: { amount: 100, currency: "USD" } }];
  const usdWorkers = { ...WORKERS, monthlyBudgetCap: cap, workers };

  it("is refused once, with the currency to write", async () => {
    expect(
      await refusals({
        scaling: { autoscale: { ...WEB, monthlyBudgetCap: cap }, workerAutoscale: usdWorkers },
      }),
    ).toEqual([
      expect.stringMatching(
        /^scaling\.autoscale\.monthlyBudgetCap\.currency must be EUR, .*not USD: write monthlyBudgetCap and each worker's monthlyShare in EUR/,
      ),
    ]);
  });

  it("is refused for the workers alone", async () => {
    const found = await refusals({
      scaling: { autoscale: undefined, workerAutoscale: usdWorkers },
      pool: { ...POOL, sizes: POOL.sizes.slice(1), slots: POOL.slots.slice(2) },
    });
    expect(found).toEqual([
      expect.stringMatching(/^scaling\.workerAutoscale\.monthlyBudgetCap\.currency must be EUR/),
    ]);
  });
});

describe("appCopies (point 12)", () => {
  const plan = (scaling?: DeployPlan["scaling"]) => ({
    app: { servers: ["web-1", "both"] },
    processes: {
      workers: [
        { name: "mailer", servers: ["both", "jobs"] },
        { name: "off", enabled: false, servers: ["idle"] },
      ],
    },
    scaling,
  });

  it("lists the kept copies with what each server runs", () => {
    expect(appCopies(plan())).toEqual([
      { server: "web-1", services: ["app"], created: false },
      { server: "both", services: ["app", "mailer"], created: false },
      { server: "jobs", services: ["mailer"], created: false },
    ]);
    expect(createdCopies(plan())).toEqual([]);
    expect(appCopies({ app: {} })).toEqual([]);
  });

  it("adds the pool's, which the deploy workflow's list leaves out", () => {
    const scaling = {
      autoscale: WEB,
      workerAutoscale: WORKERS,
    } as unknown as DeployPlan["scaling"];
    const created = [
      { server: "web-2", services: ["app"], created: true },
      { server: "web-3", services: ["app"], created: true },
      { server: "job-2", services: ["mailer"], created: true },
    ];
    expect(appCopies(plan(scaling)).slice(3)).toEqual(created);
    expect(createdCopies(plan(scaling))).toEqual(created);
    expect(appCopyServers(plan(scaling))).toEqual(["web-1", "both", "jobs"]);
    expect(hasRemoteAppCopies({ app: {}, scaling })).toBe(true);
    expect(appCopyServers({ app: {}, scaling })).toEqual([]);
  });

  it("counts the copies of a kept pool once", () => {
    const kept = {
      autoscale: { ...WEB, poolMode: "kept", statelessCopies: ["web-1", "both"] },
    } as unknown as DeployPlan["scaling"];
    expect(appCopies(plan(kept))).toEqual(appCopies(plan()));
  });
});
