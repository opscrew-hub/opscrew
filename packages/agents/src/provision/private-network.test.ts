// Feature 126: running servers join a provider's private network one at a time where that restarts
// them (FR-12605). No provider with such a balancer is needed: Kamatera gets a made-up one.
import type { AppServer, LoadBalancerApi, ServerSnapshotApi } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  type JoinTurn,
  joinApprovalNote,
  joinNextStepNote,
  joinRun,
  joinTurn,
  withAssigned,
  withJoined,
  withJoining,
} from "./private-network";
import type { ProvisionServices } from "./types";

const facts = vi.hoisted(() => ({
  // Off while the registry checks the real definitions, which have no balancer for Kamatera.
  on: false,
  restart: "stop" as "none" | "reboot" | "stop",
  // True for a provider that chooses the servers' private addresses itself.
  assigned: false,
}));
const app = vi.hoisted(() => ({
  down: new Set<string>(),
  waited: [] as string[],
  /** No SSH there. */
  silent: new Set<string>(),
  /** The copies the autoscaler keeps stopped. */
  scaledIn: new Set<string>(),
}));

vi.mock("../scaling/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../scaling/copies")>()),
  scaledInCopies: async () => [...app.scaledIn],
}));

vi.mock("../retarget/server-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../retarget/server-ops")>()),
  isAppReady: async (remote: { host: string }) => !app.down.has(remote.host),
  waitAppReady: async (remote: { host: string }) => {
    app.waited.push(remote.host);
  },
}));

vi.mock("../shared/servers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/servers")>()),
  loginShell: async (_deps: unknown, _plan: unknown, name: string) => ({
    login: {},
    remote: {
      host: name,
      run: async (command: string) => {
        if (app.silent.has(name)) throw new Error("connection timed out");
        return {
          exitCode: 0,
          stdout: command.startsWith("ip ") ? addresses.join("\n") : "",
          stderr: "",
          timedOut: false,
        };
      },
    },
  }),
}));
let addresses: string[] = [];

vi.mock("@opscrew/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/contracts")>();
  return {
    ...actual,
    CLOUD_PROVIDER_DECLARATIONS: actual.CLOUD_PROVIDER_DECLARATIONS.map((declared) =>
      declared.id !== "kamatera"
        ? declared
        : {
            ...declared,
            get loadBalancer() {
              if (!facts.on) return undefined;
              return {
                defaultSize: "small",
                sizes: ["small"],
                priceKey: "kamatera-lb",
                currency: "USD" as const,
                minHealthIntervalSeconds: 5,
                sourceFiltering: true,
                checkPort: "own" as const,
                join: { restart: facts.restart, interface: "automatic", permanent: true as const },
                certificate: "api" as const,
              };
            },
          },
    ),
  };
});

vi.mock("@opscrew/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/providers")>();
  facts.on = true;
  type Provider = ReturnType<typeof actual.cloudProvider>;
  const withBalancer = (provider: Provider): Provider =>
    provider.id !== "kamatera"
      ? provider
      : {
          ...provider,
          terraform: {
            ...provider.terraform,
            loadBalancerModule: {
              name: "made-up-load-balancer",
              files: {},
              get assignedNetwork() {
                return facts.assigned
                  ? {
                      range: "192.168.128.0/17",
                      serverArguments: [["private_ip", "true"]] as const,
                      address: (module: string) => `module.${module}.private_ipv4`,
                    }
                  : undefined;
              },
              get privateNetwork() {
                if (facts.assigned) return undefined;
                return {
                  loadBalancerIp: "10.126.1.2",
                  serverIp: (index: number) => `10.126.1.${10 + index}`,
                };
              },
              get network() {
                if (facts.assigned) return undefined;
                return {
                  name: "made-up-private-network",
                  files: {},
                  range: "10.126.1.0/24",
                  arguments: () => [],
                };
              },
              arguments: () => [],
            },
          },
        };
  return { ...actual, cloudProvider: (id: string) => withBalancer(actual.cloudProvider(id)) };
});

function plan(
  edit: {
    joined?: Record<string, string>;
    id?: string;
    joining?: string;
    destroyed?: boolean;
    off?: boolean;
  } = {},
): DeployPlan {
  const base = testPlan({ domain: "shop.example.com", deployed: true });
  const { samples } = cloudProvider("kamatera");
  const target = {
    provider: "kamatera",
    mode: "vps-compose",
    location: samples.location,
    serverType: samples.serverType,
    backups: false,
  };
  return DeployPlanSchema.parse({
    ...base,
    target: { ...target, edge: "caddy" },
    app: { ...base.app, servers: ["web2", "web3"] },
    servers: ["web2", "web3"].map((name) => ({ name, target })),
    scaling: { loadBalancer: { kind: edit.off === true ? "edge" : "provider" } },
    deployment: {
      ...base.deployment,
      ...(edit.joined === undefined
        ? {}
        : {
            privateNetwork: {
              provider: "kamatera",
              servers: edit.joined,
              ...(edit.joining === undefined ? {} : { joining: edit.joining }),
            },
          }),
      ...(edit.destroyed === true ? { destroyedAt: "2027-01-01T00:00:00.000Z" } : {}),
      ...(edit.id === undefined ? {} : { loadBalancer: { id: edit.id, stage: "active" } }),
    },
    network: {
      range: "10.200.4.0/24",
      members: ["app", "web2", "web3"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: `${String(i + 1).repeat(42)}A=`,
      })),
    },
  });
}

const ipv4 = (n: number) => ({ ipv4: `203.0.113.${n}` });
const state =
  (...names: string[]) =>
  async () => ({
    extra_servers: Object.fromEntries(names.map((name, i) => [name, ipv4(i + 1)])),
  });

describe("joinTurn", () => {
  it("takes the copies first and the main server last, one a run", async () => {
    const first = await joinTurn(plan(), state("web2", "web3"));
    expect(first).toMatchObject({ server: "web2", after: ["web3", "app"], joins: ["web2"] });
    expect(first?.privateIp).toBe("10.126.1.11");
    const after = withJoined(plan(), "join", {}, first?.joins);
    expect(after.deployment.privateNetwork?.servers).toEqual({ web2: "10.126.1.11" });
    const last = plan({ joined: { web2: "10.126.1.11", web3: "10.126.1.12" } });
    expect(await joinTurn(last, state("web2", "web3"))).toMatchObject({ server: "app", after: [] });
  });

  it("lets a server that is being made join at once, without a turn", async () => {
    const turn = await joinTurn(plan(), state("web2"));
    expect(turn).toMatchObject({ server: "web2", after: ["app"], joins: ["web2", "web3"] });
  });

  it("is none once every server joined, and where joining restarts nothing", async () => {
    const all = { app: "10.126.1.10", web2: "10.126.1.11", web3: "10.126.1.12" };
    expect(await joinTurn(plan({ joined: all }), state("web2", "web3"))).toBeUndefined();
    facts.restart = "none";
    const read = vi.fn(state("web2"));
    expect(await joinTurn(plan(), read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    facts.restart = "stop";
  });

  it("refuses to restart a server behind a load balancer that already works", async () => {
    await expect(joinTurn(plan({ id: "lb-1" }), state("web2"))).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Nothing was changed"),
    });
  });
});

describe("a turn after a run that stopped, or after destroy", () => {
  it("is the server's whose restart didn't finish, before any other", async () => {
    const turn = await joinTurn(plan({ joined: {}, joining: "web3" }), state("web2", "web3"));
    expect(turn).toMatchObject({ server: "web3", after: ["web2", "app"], resumed: true });
  });

  it("is that server's alone once the balancer is turned off", async () => {
    const off = plan({ joined: { web2: "10.126.1.11" }, joining: "web3", off: true });
    const turn = (await joinTurn(off, state("web2", "web3"))) as JoinTurn;
    expect(turn).toMatchObject({
      server: "web3",
      after: [],
      joins: ["web3"],
      resumed: true,
      last: true,
    });
    expect(joinApprovalNote(off, turn)).toContain("The load balancer is turned off");
    expect(joinNextStepNote(turn, "opscrew provision")).not.toContain("create the load balancer");
    expect(withJoined(off, "join", {}, turn.joins).deployment.privateNetwork).toEqual({
      provider: "kamatera",
      servers: { web2: "10.126.1.11", web3: "10.126.1.12" },
    });
    // Nobody else joins without a balancer, and a server that is gone is nobody's turn.
    expect(await joinTurn(plan({ joined: {}, off: true }), state("web2", "web3"))).toBeUndefined();
    expect(
      await joinTurn(plan({ joined: {}, joining: "web3", off: true }), state("web2")),
    ).toBeUndefined();
  });

  it("ends with the record of the server that joined", async () => {
    const turn = (await joinTurn(plan(), state("web2", "web3"))) as JoinTurn;
    const during = withJoining(plan(), turn);
    expect(during.deployment.privateNetwork).toEqual({
      provider: "kamatera",
      servers: {},
      joining: "web2",
    });
    expect(withJoined(during, "join", {}, turn.joins).deployment.privateNetwork).toEqual({
      provider: "kamatera",
      servers: { web2: "10.126.1.11" },
    });
  });

  it("is none for an app that was destroyed: its new servers join when they are made", async () => {
    expect(await joinTurn(plan({ destroyed: true }), async () => ({}))).toBeUndefined();
    expect(await joinTurn(plan({ destroyed: true }), async () => undefined)).toBeUndefined();
  });
});

describe("where the provider chooses the addresses", () => {
  const outputs = { private_addresses: { web2: "192.168.140.7", app: null, old: "192.168.140.9" } };
  const assigned = async <T>(run: () => Promise<T> | T) => {
    facts.assigned = true;
    try {
      return await run();
    } finally {
      facts.assigned = false;
    }
  };

  it("takes a turn without an address, and records the one the provider gave", () =>
    assigned(async () => {
      const turn = await joinTurn(plan(), state("web2", "web3"));
      expect(turn).toMatchObject({ server: "web2", joins: ["web2"] });
      expect(turn).not.toHaveProperty("privateIp");
      const after = withJoined(plan(), "join", outputs, turn?.joins);
      expect(after.deployment.privateNetwork).toEqual({
        provider: "kamatera",
        servers: { web2: "192.168.140.7" },
      });
      // One the provider hasn't named yet isn't recorded, and nothing recorded is forgotten.
      expect(withJoined(after, "prepare", {}).deployment.privateNetwork?.servers).toEqual({
        web2: "192.168.140.7",
      });
      expect(withJoined(plan(), "join", {}, ["web2"])).toEqual(plan());
    }));

  it("keeps an address that a run which stopped halfway didn't record", () =>
    assigned(() => {
      const kept = withAssigned(plan(), outputs);
      expect(kept.deployment.privateNetwork?.servers).toEqual({ web2: "192.168.140.7" });
      expect(withAssigned(kept, outputs)).toBe(kept);
      const none = plan();
      expect(withAssigned(none, undefined)).toBe(none);
    }));
});

describe("what the approval and the next step say", () => {
  it("names what stops, what stays and what comes after", () => {
    const turn = { server: "web2", after: ["app"], joins: ["web2"], privateIp: "10.126.1.11" };
    const copy = joinApprovalNote(plan(), { ...turn, restart: "stop" });
    expect(copy).toContain("The other servers keep answering");
    expect(copy).toContain("can't take this private address away again");
    expect(copy).toContain("each with its own approval: app");
    const main = joinApprovalNote(plan(), { ...turn, server: "app", after: [], restart: "stop" });
    expect(main).toContain("so the app is offline until it is back");
    expect(main).toContain("the next run creates the load balancer");
    expect(joinNextStepNote({ ...turn, restart: "stop" }, "opscrew provision")).toContain("(app)");
  });
});

describe("joinRun", () => {
  const TURN: JoinTurn = {
    server: "web2",
    after: ["app"],
    joins: ["web2"],
    privateIp: "10.126.1.11",
    restart: "stop",
  };

  async function run(
    turn: Partial<JoinTurn> = {},
    onPowerOn = () => {},
    joinRefusal?: LoadBalancerApi["joinRefusal"],
  ) {
    app.down.clear();
    app.silent.clear();
    app.waited = [];
    app.scaledIn.clear();
    const recorded: string[] = [];
    addresses = [];
    const approvals = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({ approvalHandler: approvals });
    const calls: string[] = [];
    const server = (name: string) => ({ id: `id-${name}`, name, status: "running" }) as AppServer;
    const servers = {
      findAppServers: async (_app: string, names?: readonly string[]) => (names ?? []).map(server),
      powerOff: async (id: string) => void calls.push(`off ${id}`),
      powerOn: async (id: string) => {
        calls.push(`on ${id}`);
        onPowerOn();
      },
    } as unknown as ServerSnapshotApi;
    const services: ProvisionServices = {
      provider: { configured: true, verify: async () => ({}) as never, servers },
      loadBalancers: { health: vi.fn(), ...(joinRefusal === undefined ? {} : { joinRefusal }) },
      sleep: async () => {},
    };
    const join = joinRun(deps, {
      plan: plan(),
      turn: { ...TURN, ...turn },
      record: async () => void recorded.push(calls.join()),
      services,
      command: "opscrew provision",
      phase: "provision",
    });
    return { join, calls, approvals, recorded };
  }

  it("shuts the server down before the apply and starts it after, also when the apply failed", async () => {
    const { join, calls } = await run();
    await join.check();
    await join.beforeApply();
    await join.start();
    await join.start();
    expect(calls).toEqual(["off id-shop-web2", "on id-shop-web2"]);
  });

  it("has the server back before the run goes on after an apply that worked", async () => {
    const { join, calls } = await run();
    await join.check();
    await join.afterApply();
    expect(calls).toEqual([]);
    await join.beforeApply();
    await join.afterApply();
    await join.start();
    await join.restart(true, {});
    expect(calls).toEqual(["off id-shop-web2", "on id-shop-web2"]);
    await join.healthy();
    expect(app.waited).toEqual(["web2"]);
  });

  it("starts nothing when nothing was shut down", async () => {
    const { join, calls } = await run();
    await join.check();
    await join.start();
    expect(calls).toEqual([]);
  });

  it("refuses while another server doesn't answer, before anything changes", async () => {
    const { join, calls } = await run();
    app.down.add("web3");
    await expect(join.check()).rejects.toMatchObject({
      message: expect.stringContaining("doesn't answer on web3"),
    });
    expect(calls).toEqual([]);
  });

  it("refuses to shut down a server that it can't log in to", async () => {
    const { join, calls } = await run();
    app.down.add("web2");
    app.silent.add("web2");
    await expect(join.check()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("can't log in to it over SSH now (connection timed out)"),
    });
    expect(calls).toEqual([]);
  });

  it("doesn't wait for a copy that this run makes", async () => {
    const { join } = await run({ server: "app", after: [], joins: ["app", "web3"] });
    app.down.add("web3");
    await join.check();
  });

  it("refuses to restart the main server too while a copy doesn't answer", async () => {
    const { join } = await run({ server: "app", after: [], joins: ["app"] });
    app.down.add("web2");
    await expect(join.check()).rejects.toMatchObject({
      message: expect.stringContaining("doesn't answer on web2"),
    });
  });

  it("doesn't wait for a copy that the autoscaler keeps stopped", async () => {
    const { join, calls } = await run();
    app.down.add("web3");
    app.scaledIn.add("web3");
    await join.check();
    await join.beforeApply();
    expect(calls).toEqual(["off id-shop-web2"]);
  });

  it("checks that the server of a stopped copy is back, without waiting for the app", async () => {
    const { join, recorded } = await run();
    app.down.add("web2");
    app.scaledIn.add("web2");
    await join.check();
    await join.beforeApply();
    await join.afterApply();
    await join.restart(true, {});
    await join.healthy();
    expect(app.waited).toEqual([]);
    // A run killed during the restart leaves its turn on record here too.
    expect(recorded).toEqual([""]);
    // While the copies that run don't answer, it isn't restarted either.
    app.down.add("web3");
    await expect(join.check()).rejects.toMatchObject({
      message: expect.stringContaining("doesn't answer on web3"),
    });
  });

  it("records the turn before the shutdown, and a next run brings the server back first", async () => {
    const before = await run();
    await before.join.check();
    await before.join.resume();
    expect(before.calls).toEqual([]);
    await before.join.beforeApply();
    expect(before.recorded).toEqual([""]);

    // That run was killed: the app doesn't answer there, and nobody else's state matters now.
    const next = await run({ resumed: true });
    app.down.add("web2");
    app.down.add("web3");
    await next.join.check();
    await next.join.resume();
    expect(next.calls).toEqual(["on id-shop-web2"]);
    await next.join.restart(false, {});
    await next.join.healthy();
    expect(app.waited).toEqual(["web2"]);
  });

  it("restarts after the apply where that connects the server, and not once it is connected", async () => {
    const { join, calls } = await run({ restart: "reboot" }, () => {
      addresses = ["2: eth0    inet 203.0.113.9/24", "2: eth0    inet 10.126.1.11/17 scope global"];
    });
    await join.check();
    await join.beforeApply();
    expect(calls).toEqual([]);
    await join.restart(true, {});
    expect(calls).toEqual(["off id-shop-web2", "on id-shop-web2"]);
    await join.restart(true, {});
    expect(calls).toHaveLength(2);
  });

  it("asks for the restart on its own when a run before it applied the plan", async () => {
    const { join, approvals } = await run({ restart: "reboot" }, () => {
      addresses = ["2: eth0    inet 10.126.1.11/17 scope global"];
    });
    await join.check();
    const approval = await join.restart(false, {});
    expect(approval?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(approvals.requests.at(-1)?.title).toContain("finish joining the private network");
  });

  it("refuses a server of a kind that can't join, a later one too, before anything changes", async () => {
    const { join, calls } = await run({ restart: "reboot" }, undefined, async (id) =>
      id === "id-shop" ? "Give the app a new server." : undefined,
    );
    await expect(join.check()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("shop can't join"),
      hint: "Give the app a new server.",
    });
    expect(calls).toEqual([]);
  });

  it("waits for the address the provider chose, and stops when it names none", async () => {
    const { join, calls } = await run({ restart: "reboot", privateIp: undefined }, () => {
      addresses = ["2: eth0    inet 192.168.140.7/17 scope global"];
    });
    await join.check();
    await expect(join.restart(true, {})).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(calls).toEqual([]);
    await join.restart(true, { private_addresses: { web2: "192.168.140.7" } });
    expect(calls).toEqual(["off id-shop-web2", "on id-shop-web2"]);
  });
});
