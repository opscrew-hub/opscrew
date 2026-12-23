/**
 * Provision's memory check on a server other OpsCrew apps share (feature 030, FR-3024, plan 18.):
 * a second app's limits, raised by hand in opscrew/plan.yaml, must still fit beside the first
 * app's limits, the edge and the system's reserve, checked before anything is planned. Found live
 * on 2026-11-19: a forum raised to 1536 MB (its cron follows the app) beside 512 MB of MySQL, on
 * a 3789 MB server whose first app holds 1664 MB.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { type HostFacts, HostFactsSchema } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { onAppServer } from "../design/placement";
import { ownServerFreeDiskGb } from "../design/sizing";
import { replicaWorld } from "../replica/__fixtures__/world";
import { appMemoryMb } from "../shared/memory";
import type { FirstApp } from "../shares/first-app";
import {
  createdServerFacts,
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  fakeSharedCloudflare,
  freshFacts,
  MemoryReporter,
  noOtherApps,
  ownPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  secondAppRecord,
  testPlan,
} from "../testing";
import {
  everythingSeen,
  inventoryPlan,
  type SecondAppProject,
  secondAppProject,
} from "./__fixtures__/second-app";
import { runProvision } from "./run";
import { requireCloudServerFit, requireServerFit } from "./server-fit";
import type { ProvisionServices } from "./types";

/** The server's memory as inspection reports it: 3789 MB, as design rounds it. */
const SERVER_BYTES = 3789 * 1024 ** 2;

/**
 * The second app beside a first app with 1664 MB of limits on a 3789 MB server: the app at
 * `appMb`, a cron job that runs the app's image (its limit follows the app's) and 512 MB of MySQL.
 */
async function forum(appMb: number): Promise<SecondAppProject> {
  const s = await secondAppProject();
  const first = await readArtifact("plan", s.shared.first.files.plan);
  const others = appMemoryMb(first) - first.app.memoryMb;
  const shop = DeployPlanSchema.parse({ ...first, app: { ...first.app, memoryMb: 1664 - others } });
  expect(appMemoryMb(shop)).toBe(1664);
  await writeArtifact("plan", s.shared.first.files.plan, shop);
  const base = inventoryPlan();
  const plan: DeployPlan = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, memoryMb: appMb, env: [] },
    processes: {
      workers: [],
      cron: [{ name: "jobs", schedule: "* * * * *", command: "node jobs.js", enabled: true }],
    },
    services: [
      {
        name: "mysql",
        kind: "mysql",
        version: "8.4",
        memoryMb: 512,
        enabled: true,
        options: {},
        reason: "The app uses MySQL.",
        licence: "GPL-2.0",
      },
    ],
  });
  expect(appMemoryMb(plan)).toBe(appMb * 2 + 512);
  await writeArtifact("plan", s.deps.paths.files.plan, plan);
  const facts: HostFacts = structuredClone(s.host.facts);
  facts.memoryBytes = SERVER_BYTES;
  s.host.facts = facts;
  return s;
}

/** The warnings the run gave. */
const warnings = (s: SecondAppProject) =>
  s.deps.reporter.lines.filter((line) => line.level === "warn").map((line) => line.message);

/** Neither the first app's deploy key nor the server's address leaks, in a refusal too. */
async function expectNoLeak(s: SecondAppProject, error?: OpsCrewError): Promise<void> {
  const seen = await everythingSeen(s);
  expect(seen).not.toContain(s.shared.firstKey);
  const printed = [
    s.deps.reporter.text(),
    JSON.stringify(s.deps.audit.entries),
    error?.message ?? "",
    error?.hint ?? "",
  ].join("\n");
  expect(printed).not.toContain(SERVER_IPV4);
}

describe("provision's memory check on a server other apps share", () => {
  it("refuses a second app's hand-raised limits before anything is planned, in design's words", async () => {
    const s = await forum(1536);
    const error = await runProvision(s.deps, { services: s.services }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OpsCrewError);
    const refusal = error as OpsCrewError;
    expect(refusal.code).toBe("PHASE_PRECONDITION");
    expect(refusal.message).toBe(
      `Your server has 3789 MB of memory. After 384 MB for the system and 192 MB for OpsCrew's edge, the other OpsCrew app on it takes 1696 MB of memory limits ("shop" 1664 MB and 32 MB for its proxy), which leaves 1517 MB, and this app's containers have 3584 MB of memory limits. Nothing was changed.`,
    );
    expect(refusal.hint).toBe(
      "Lower the memory limits in opscrew/plan.yaml (app.memoryMb, and those of the workers and services), add memory to the server, or remove an app from it, then run `opscrew design` and `opscrew provision` again.",
    );
    // Before any plan: no Cloudflare, infrastructure or host plan asked, made or saved.
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
    expect(s.host.applies).toEqual([]);
    expect(await readdir(s.deps.paths.files.plansDir).catch(() => [])).toEqual([]);
    await expectNoLeak(s, refusal);
  });

  it("lets a plan that fits through with no warning", async () => {
    // 992 MB of limits leave 525 MB (15.4%) of the 3405 MB the system leaves; the PHP app's limits
    // as design makes them (1024 MB) leave 14.5% beside Caddy's default edge, and warn.
    const s = await forum(240);
    await runProvision(s.deps, { services: s.services, planOnly: true });

    expect(warnings(s).filter((line) => line.includes("of its memory free"))).toEqual([]);
    expect(s.engine.calls).toContain("plan");
    await expectNoLeak(s);
  });

  it("warns, and goes on, when less than 15% of the server's memory stays free", async () => {
    // 1472 MB of limits leave 45 MB of the 3405 MB the system leaves.
    const s = await forum(480);
    await runProvision(s.deps, { services: s.services, planOnly: true });

    expect(warnings(s)).toContain(
      `Your server keeps only 1% of its memory free after the memory limits of this app (1472 MB) and of the other OpsCrew app on it (1696 MB: "shop" 1664 MB and 32 MB for its proxy), OpsCrew's edge and the system, so a container that grows can make the server run out of memory. Lower a memory limit in opscrew/plan.yaml, or add memory to the server.`,
    );
    expect(s.engine.calls).toContain("plan");
    await expectNoLeak(s);
  });

  it("counts OpsCrew's agent's 96 MB with its token and URL: a plan that just fits without it is refused", async () => {
    // 1516 MB of limits leave 1 MB.
    const without = await forum(502);
    await runProvision(without.deps, { services: without.services, planOnly: true });
    expect(without.engine.calls).toContain("plan");

    const s = await forum(502);
    s.github.secrets.set("OPSCREW_AGENT_TOKEN", "stored");
    s.github.variables.set("OPSCREW_AGENT_URL", "wss://app.example.com/agent");
    const error = await runProvision(s.deps, { services: s.services }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toBe(
      `Your server has 3789 MB of memory. After 384 MB for the system and 192 MB for OpsCrew's edge, the other OpsCrew app on it takes 1696 MB of memory limits ("shop" 1664 MB and 32 MB for its proxy), which leaves 1517 MB, and this app's containers have 1612 MB of memory limits. Nothing was changed.`,
    );
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
    await expectNoLeak(s, error as OpsCrewError);
  });

  it("counts another app's agent where its containers show it: 96 MB more beside its limits", async () => {
    const s = await forum(502);
    const facts = structuredClone(s.host.facts);
    facts.containers.push(
      { name: "shop-opscrew-agent-1", project: "shop", ports: "", running: true },
      { name: "shop-opscrew-agent-proxy-1", project: "shop", ports: "", running: true },
      // Another project's container named like one of the agent's counts for nothing.
      { name: "shop-opscrew-agent-1", project: "other", ports: "", running: true },
    );
    s.host.facts = facts;
    const error = await runProvision(s.deps, { services: s.services }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toBe(
      `Your server has 3789 MB of memory. After 384 MB for the system and 192 MB for OpsCrew's edge, the other OpsCrew app on it takes 1792 MB of memory limits ("shop" 1760 MB and 32 MB for its proxy), which leaves 1421 MB, and this app's containers have 1516 MB of memory limits. Nothing was changed.`,
    );
    expect(s.handler.requests).toEqual([]);
    await expectNoLeak(s, error as OpsCrewError);
  });

  it("counts the other second apps' records beside the first app, never this app's own", async () => {
    const s = await forum(256);
    // Provisioned once: this app's own record on the server holds its limits.
    await runProvision(s.deps, { services: s.services });
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "opscrew/deploy-setup");
    const own = s.host.facts.apps.find((app) => app.name === "inventory");
    expect(own?.record?.memoryMb).toBe(1024);
    // Another second app takes 600 MB more: 1024 MB no longer fit beside 2264 MB.
    const facts = structuredClone(s.host.facts);
    const record = structuredClone(own?.record);
    if (record === undefined || record === null) throw new Error("no record");
    facts.apps.push({ name: "blog", record: { ...record, app: "blog", memoryMb: 600 } });
    s.host.facts = facts;
    s.handler.requests.length = 0;

    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        `the other OpsCrew apps on it take 2328 MB of memory limits ("shop" 1664 MB and 32 MB for its proxy and "blog" 600 MB and 32 MB for its proxy), which leaves 885 MB, and this app's containers have 1024 MB of memory limits. Nothing was changed.`,
      ),
    });
    expect(s.handler.requests).toEqual([]);
    await expectNoLeak(s);
  });
});

describe("provision's memory check and PostgreSQL's pooler (050)", () => {
  it("counts the pooler's 32 MB beside its database", async () => {
    const s = await forum(480);
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    const pooled = DeployPlanSchema.parse({
      ...plan,
      services: [
        {
          name: "db",
          kind: "postgres",
          version: "17",
          memoryMb: 512,
          enabled: true,
          options: { logins: "separate", pooler: "pgbouncer" },
          reason: "The app uses PostgreSQL.",
          licence: "PostgreSQL",
        },
      ],
    });
    expect(appMemoryMb(pooled)).toBe(480 * 2 + 512 + 32);
    await writeArtifact("plan", s.deps.paths.files.plan, pooled);
    await runProvision(s.deps, { services: s.services, planOnly: true });

    expect(warnings(s).join("\n")).toContain("the memory limits of this app (1504 MB)");
    await expectNoLeak(s);
  });
});

describe("provision's memory check on a server holding this app alone", () => {
  it("refuses a lone 1 GB server that OpsCrew's agent would overfill, and lets it through without the agent", () => {
    // A small site: 512 MB of limits, Caddy at 64 MB (128 MB of edge) and the system's 384 MB.
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, memoryMb: 512 },
      services: [],
      processes: { workers: [], cron: [] },
      target: { ...base.target, caddyMemoryMb: 64 },
    });
    expect(appMemoryMb(onAppServer(plan))).toBe(512);
    const facts = structuredClone(freshFacts());
    facts.memoryBytes = 1024 ** 3;
    const check = (agent: boolean) =>
      requireServerFit(
        { reporter: new MemoryReporter() },
        plan,
        { facts, first: undefined },
        "opscrew provision",
        agent,
      );
    expect(() => check(false)).not.toThrow();
    expect(() => check(true)).toThrow(
      "Your server has 1024 MB of memory. After 384 MB for the system and 128 MB for OpsCrew's edge, 512 MB are left, and this app's containers have 608 MB of memory limits. Nothing was changed.",
    );
    // The hint names the agent, which a first design didn't count, not another app to remove.
    const refusal = (() => {
      try {
        check(true);
      } catch (error) {
        return error as OpsCrewError;
      }
      throw new Error("the memory check let the plan through");
    })();
    expect(refusal.hint).toBe(
      "OpsCrew's agent for the dashboard takes 96 MB, which a first design doesn't count. Run `opscrew design` again, which counts it now that opscrew/plan.yaml exists, then run `opscrew provision` again.",
    );
    // An app without a web process runs no edge (FR-6813): 512 + 96 + 384 MB fit 1024.
    const { port: _port, healthPath: _healthPath, ...app } = plan.app;
    const worker = DeployPlanSchema.parse({
      ...plan,
      app: { ...app, healthCheck: { kind: "process" } },
      deploy: { ...plan.deploy, strategy: "recreate" },
    });
    expect(() =>
      requireServerFit(
        { reporter: new MemoryReporter() },
        worker,
        { facts, first: undefined },
        "opscrew provision",
        true,
      ),
    ).not.toThrow();
  });
});

describe("provision's memory check on a cloud server OpsCrew creates (080)", () => {
  /**
   * A static site's DigitalOcean project as a first design leaves it: s-1vcpu-1gb (1 GB), 512 MB
   * of limits and Caddy at 64 MB, sized without the agent, since no plan existed to read it from.
   */
  async function droplet(agent: boolean) {
    const base = testPlan({ provider: "digitalocean", postgres: false });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, memoryMb: 512 },
      services: [],
      processes: { workers: [], cron: [] },
      target: { ...base.target, serverType: "s-1vcpu-1gb", caddyMemoryMb: 64 },
    });
    expect(appMemoryMb(onAppServer(plan))).toBe(512);
    const created = await createProject(plan);
    const github = new FakeGitHub();
    if (agent) {
      github.secrets.set("OPSCREW_AGENT_TOKEN", "stored");
      github.variables.set("OPSCREW_AGENT_URL", "wss://app.example.com/agent");
    }
    const engine = new FakeEngine();
    const deps = await createTestPhaseDeps({
      root: created.root,
      env: { ...process.env, OPSCREW_HOME: join(created.root, ".home-opscrew") },
      runner: projectRunner(),
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const services: ProvisionServices = {
      otherApps: { inspect: noOtherApps },
      engine: async () => engine,
      provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
      github,
      tcpConnect: async () => true,
      remote: readyRemote,
      sleep: async () => undefined,
      sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
    };
    return { deps, services, engine, plan };
  }

  /** `plan` as an app without a web process (068): no port, no health route, a process check. */
  function workerOnly(plan: DeployPlan): DeployPlan {
    const { port: _port, healthPath: _healthPath, ...app } = plan.app;
    return DeployPlanSchema.parse({
      ...plan,
      app: { ...app, healthCheck: { kind: "process" } },
      deploy: { ...plan.deploy, strategy: "recreate" },
    });
  }

  it("refuses a first-designed 1 GB server that OpsCrew's agent would overfill, before any plan, saying to design again", async () => {
    const s = await droplet(true);
    const error = await runProvision(s.deps, { services: s.services, planOnly: true }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(OpsCrewError);
    const refusal = error as OpsCrewError;
    expect(refusal.code).toBe("PHASE_PRECONDITION");
    expect(refusal.message).toBe(
      "The s-1vcpu-1gb Droplet has 1024 MB of memory. After 384 MB for the system and 128 MB for OpsCrew's edge, 512 MB are left, and this app's containers have 608 MB of memory limits. Nothing was changed.",
    );
    expect(refusal.hint).toBe(
      "OpsCrew's agent for the dashboard takes 96 MB, which a first design doesn't count. Run `opscrew design` again, which counts it now that opscrew/plan.yaml exists, then run `opscrew provision` again.",
    );
    expect(s.engine.calls).toEqual([]);
    expect(await readdir(s.deps.paths.files.plansDir).catch(() => [])).toEqual([]);
  });

  it("lets the same server through without the agent", async () => {
    const s = await droplet(false);
    await runProvision(s.deps, { services: s.services, planOnly: true });

    expect(s.engine.calls).toContain("plan");
  });

  it("counts no edge for an app without a web process, so its 1 GB server fits with the agent (FR-6813)", async () => {
    // 512 MB of limits, the agent's 96 MB and the system's 384 MB: 992 MB of 1024.
    const s = await droplet(true);
    await expect(
      requireCloudServerFit(s.deps, workerOnly(s.plan), "opscrew provision"),
    ).resolves.toBeUndefined();
  });

  it("says to lower the limits or pick more memory when the app doesn't fit even without the agent", async () => {
    const s = await droplet(true);
    const big = DeployPlanSchema.parse({ ...s.plan, app: { ...s.plan.app, memoryMb: 640 } });
    const error = await requireCloudServerFit(s.deps, big, "opscrew provision").catch(
      (e: unknown) => e,
    );

    expect((error as OpsCrewError).hint).toBe(
      "Lower the memory limits in opscrew/plan.yaml (app.memoryMb, and those of the workers and services), or set a server type with more memory in target.serverType, then run `opscrew provision` again.",
    );
  });
});

describe("provision's memory check and a PostgreSQL standby on the app's server (057)", () => {
  /** The refusal on a server too small for this app beside a first app, with `plan`. */
  function refusal(plan: DeployPlan): string {
    const facts = structuredClone(freshFacts());
    facts.memoryBytes = 1024 ** 3;
    const first = { plan: testPlan() } as FirstApp;
    try {
      requireServerFit(
        { reporter: new MemoryReporter() },
        plan,
        { facts, first },
        "opscrew provision",
      );
    } catch (error) {
      return (error as OpsCrewError).message;
    }
    throw new Error("the memory check let the plan through");
  }

  it("counts the standby's memory, and its pooler's 32 MB, on its server", async () => {
    const w = await replicaWorld({ removed: true });
    const db = w.plan.services.find((s) => s.name === "db");
    if (db === undefined) throw new Error("no db");
    const without = appMemoryMb(onAppServer(w.plan));
    const onApp = (options: Record<string, string>) =>
      DeployPlanSchema.parse({
        ...w.plan,
        services: w.plan.services.map((s) =>
          s.name === "db" ? { ...s, replica: { server: "app" }, options } : s,
        ),
        // A standby on the app's server is recorded there.
        deployment: { ...w.plan.deployment, replicas: { db: { server: "app", major: 17 } } },
      });
    expect(refusal(w.plan)).toContain(`this app's containers have ${without} MB of memory limits`);
    expect(refusal(onApp({}))).toContain(
      `this app's containers have ${without + db.memoryMb} MB of memory limits`,
    );
    expect(refusal(onApp({ logins: "separate", pooler: "pgbouncer" }))).toContain(
      `this app's containers have ${without + db.memoryMb + 32} MB of memory limits`,
    );
  });
});

describe("provision's memory check of native games that share a server (094, FR-9431)", () => {
  /** A native game `name` of 1,024 MB, beside the first app "shop" when `shared`. */
  const game = (name: string, shared: boolean) => {
    const base = shared ? ownPlan({ domain: null, postgres: false }) : testPlan();
    return DeployPlanSchema.parse({
      ...base,
      app: { name, healthCheck: { kind: "process" }, env: [] },
      services: [],
      processes: { workers: [], cron: [] },
      target: shared
        ? { ...base.target, shares: { app: "shop", provider: "hetzner" } }
        : base.target,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: {
          serverScript: "vhserver",
          memoryMb: 1024,
          diskGb: 1,
          ports: [
            {
              name: "game",
              protocol: "udp",
              default: 2456,
              public: false,
              set: [{ lgsm: "port" }],
            },
          ],
        },
      },
    });
  };
  /** The server with `memoryGb` and the record of a third app of 1,024 MB: a game with `web: false`. */
  const facts = (memoryGb: number, web?: false): HostFacts => {
    const record = { ...secondAppRecord({ app: "world3", memoryMb: 1024 }), hostnames: [] };
    return HostFactsSchema.parse({
      ...createdServerFacts([{ ...record, ...(web === undefined ? {} : { web }) }]),
      memoryBytes: Math.ceil(memoryGb * 1024 ** 3),
    });
  };
  const check = (host: HostFacts, first: DeployPlan) =>
    requireServerFit(
      { reporter: new MemoryReporter() },
      game("world2", true),
      { facts: host, first: { plan: first } as FirstApp },
      "opscrew provision",
    );

  it("counts no edge and no proxy when none of the apps serves the web", () => {
    // Three games of 1,024 MB and the system's 384 MB: 3,456 MB, of 3,481.
    expect(() => check(facts(3.4, false), game("shop", false))).not.toThrow();
    const refusal = (() => {
      try {
        check(facts(3.3, false), game("shop", false));
      } catch (error) {
        return (error as OpsCrewError).message;
      }
      throw new Error("the memory check let the game through");
    })();
    expect(refusal).not.toContain("edge");
    expect(refusal).toContain("384 MB for the system");
  });

  it("counts the edge once another app there serves the web", () => {
    expect(() => check(facts(3.4), game("shop", false))).toThrow(/OpsCrew's edge/);
    expect(() => check(facts(3.4, false), testPlan())).toThrow(/OpsCrew's edge/);
  });
});

describe("provision's disk check for a native game (094 T9412, FR-9432)", () => {
  /** A native game with 30 GB of `diskGb`, alone on the user's own server. */
  const game = () => {
    const base = testPlan();
    return DeployPlanSchema.parse({
      ...base,
      services: [],
      processes: { workers: [], cron: [] },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "vhserver", memoryMb: 512, diskGb: 30 },
      },
    });
  };
  /** The server with `freeGb` of free disk, and the game installed there when `installed`. */
  const server = (freeGb: number, installed = false): HostFacts => {
    const facts = structuredClone(freshFacts());
    facts.diskFreeBytes = freeGb * 1024 ** 3;
    if (installed) facts.linuxGsm = [{ app: game().app.name, unit: true, home: true }];
    return facts;
  };
  const check = (facts: HostFacts) =>
    requireServerFit(
      { reporter: new MemoryReporter() },
      game(),
      { facts, first: undefined },
      "opscrew provision",
    );

  it("refuses a game whose diskGb and room for its updates don't fit the free disk", () => {
    const needGb = ownServerFreeDiskGb(game(), 30);
    expect(needGb).toBeGreaterThan(30);
    expect(() => check(server(needGb - 5))).toThrow(
      `Your server has ${needGb - 5} GB of free disk, and this game needs ${needGb} GB: its diskGb, 30 GB, and ${needGb - 30} GB for its updates and logs. Nothing was changed.`,
    );
    expect(() => check(server(needGb))).not.toThrow();
  });

  it("doesn't count the disk of a game already installed, whose files take it already", () => {
    expect(() => check(server(1, true))).not.toThrow();
  });
});
