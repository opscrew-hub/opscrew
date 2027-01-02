// Feature 126: the provider's private network as a module of its own, from a provider's package
// alone. Kamatera has no load balancer, so the test gives it a made-up one.
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { renderInfra } from "../infra";
import type { LoadBalancerStage } from "../types";
import { allocateLoadBalancerPrivateIps, effectiveLoadBalancerStage } from "./index";
import { existingServersToJoin } from "./join";
import { privateNetworkServers } from "./private-network";

const facts = vi.hoisted(() => ({
  // Off while the registry checks the real definitions, which have no balancer for Kamatera.
  on: false,
  join: { restart: "stop", interface: "host-plan" } as {
    restart: "none" | "reboot" | "stop";
    interface: "automatic" | "host-plan";
  },
  checkPort: "traffic" as "own" | "traffic",
}));

vi.mock("@opscrew/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/contracts")>();
  return {
    ...actual,
    CLOUD_PROVIDER_DECLARATIONS: actual.CLOUD_PROVIDER_DECLARATIONS.map((declared) =>
      declared.id === "kamatera"
        ? {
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
                get checkPort() {
                  return facts.checkPort;
                },
                get join() {
                  return facts.join;
                },
                certificate: "after-balancer" as const,
              };
            },
          }
        : declared,
    ),
  };
});

vi.mock("@opscrew/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/providers")>();
  facts.on = true;
  type Provider = ReturnType<typeof actual.cloudProvider>;
  const files = (name: string) => ({
    "main.tf": `# ${name}\n`,
    "outputs.tf": "",
    "variables.tf": "",
  });
  const withBalancer = (provider: Provider): Provider =>
    provider.id !== "kamatera"
      ? provider
      : {
          ...provider,
          terraform: {
            ...provider.terraform,
            loadBalancerModule: {
              name: "made-up-load-balancer",
              files: files("balancer"),
              privateNetwork: {
                loadBalancerIp: "10.126.1.2",
                serverIp: (index) => `10.126.1.${10 + index}`,
              },
              network: {
                name: "made-up-private-network",
                files: files("network"),
                range: "10.126.1.0/24",
                arguments: ({ servers, location }) => [
                  ["servers", JSON.stringify(servers.map(({ module }) => module))],
                  ["location", location],
                ],
                serverArguments: ({ privateIp }) => [["private_ip", JSON.stringify(privateIp)]],
                macAddress: (module) => `module.${module}.private_mac`,
              },
              serverFirewallArg: ["balancer_id", "module.load_balancer.load_balancer_id"],
              arguments: (call) => [
                ["network_id", "module.private_network.id"],
                ["certificate_id", JSON.stringify(call.certificateId ?? null)],
              ],
            },
          },
        };
  return {
    ...actual,
    CLOUD_PROVIDERS: actual.CLOUD_PROVIDERS.map(withBalancer),
    cloudProvider: (id: string) => withBalancer(actual.cloudProvider(id)),
  };
});

const KEY = (n: number) => `${String(n).repeat(42)}A=`;

function plan(edit: { balancer?: boolean; deployment?: Record<string, unknown> } = {}) {
  const base = testPlan({ domain: "shop.example.com" });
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
    app: { ...base.app, servers: ["web2"] },
    servers: [{ name: "web2", target }],
    scaling: { loadBalancer: { kind: edit.balancer === false ? "edge" : "provider" } },
    deployment: { ...base.deployment, ...edit.deployment },
    network: {
      range: "10.200.4.0/24",
      members: ["app", "web2"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: KEY(i + 1),
      })),
    },
  });
}

const DEPLOYED = { lastApplyAt: "2027-01-01T00:00:00.000Z" };
const joined = (servers: Record<string, string>) => ({
  privateNetwork: { provider: "kamatera", servers },
});

/** The root files of `p` at `stage`, by file name, and the vendored modules' folders. */
function root(p: ReturnType<typeof plan>, stage?: LoadBalancerStage, join?: string[]) {
  const files = renderInfra(
    p,
    testContext({
      cloudflare: testCloudflare(),
      loadBalancerStage: stage,
      privateNetworkJoin: join,
    }),
  );
  const file = (name: string) =>
    files.find(({ path }) => path.endsWith(`/${name}`) && !path.includes("/modules/"))?.content;
  return {
    main: file("main.tf") ?? "",
    outputs: file("outputs.tf") ?? "",
    modules: new Set(
      files.flatMap(({ path }) => /modules\/(made-up[^/]*)\//.exec(path)?.[1] ?? []),
    ),
  };
}

describe("the private network behind a managed load balancer (126)", () => {
  it("is a module of its own with every web server, beside the balancer", () => {
    const { main, outputs, modules } = root(plan(), "prepare");
    expect(modules).toEqual(new Set(["made-up-load-balancer", "made-up-private-network"]));
    expect(main).toContain(
      'module "private_network" {\n  source = "../modules/made-up-private-network"',
    );
    expect(main).toContain('servers  = ["server","server_web2"]');
    expect(main.match(/private_ip += "10\.126\.1\.1[01]"/g)).toHaveLength(2);
    expect(outputs).toContain('"web2" = module.server_web2.private_mac');
  });

  it("keeps the servers in it once the balancer is off (FR-12613)", () => {
    const servers = { app: "10.126.1.10", web2: "10.126.1.11" };
    const { main, modules } = root(
      plan({ balancer: false, deployment: { ...DEPLOYED, ...joined(servers) } }),
      "edge",
    );
    expect(modules).toEqual(new Set(["made-up-private-network"]));
    expect(main).not.toContain('module "load_balancer"');
    expect(main).not.toContain("balancer_id");
    const before = root(plan({ deployment: { ...DEPLOYED, ...joined(servers) } }), "prepare");
    const network = (text: string) =>
      text.slice(text.indexOf("# The app's private network")).split("\n}")[0];
    expect(network(main)).toBe(network(before.main));
    expect(main.match(/private_ip += "[^"]+"/g)).toEqual(
      before.main.match(/private_ip += "[^"]+"/g),
    );
  });

  it("renders neither for a plan that never had a balancer", () => {
    const { main, modules } = root(plan({ balancer: false, deployment: DEPLOYED }));
    expect(modules.size).toBe(0);
    expect(main).not.toContain("private_network");
  });

  it("ignores the record of another provider's network", () => {
    const other = { privateNetwork: { provider: "linode", servers: { app: "192.168.1.2" } } };
    expect(
      root(plan({ balancer: false, deployment: { ...DEPLOYED, ...other } })).modules.size,
    ).toBe(0);
  });

  it("lies where its servers are, also after the app moved to another provider", () => {
    const servers = { app: "10.126.1.10", web2: "10.126.1.11" };
    const here = plan({ balancer: false, deployment: { ...DEPLOYED, ...joined(servers) } });
    expect(root(here).main).toMatch(/location += var\.location\n/);
    const { samples } = cloudProvider("linode");
    const moved = DeployPlanSchema.parse({
      ...here,
      target: {
        ...here.target,
        provider: "linode",
        location: samples.location,
        serverType: samples.serverType,
      },
    });
    const { main } = root(moved);
    const network = main.slice(main.indexOf('module "private_network"')).split("\n}")[0] ?? "";
    expect(network).toContain('servers  = ["server_web2"]');
    expect(network).toMatch(/location += var\.web2_location$/m);
  });

  it("forgets a server that left the plan, whose address is free again", () => {
    const servers = { app: "10.126.1.10", web2: "10.126.1.11", web3: "10.126.1.12" };
    const p = plan({ deployment: { ...DEPLOYED, ...joined(servers) } });
    expect(privateNetworkServers(p, "prepare")?.servers).toEqual({
      app: "10.126.1.10",
      web2: "10.126.1.11",
    });
  });

  it("gives the certificate's id to the module once it is uploaded", () => {
    expect(root(plan(), "prepare").main).toContain("certificate_id = null");
    const uploaded = { loadBalancer: { stage: "prepare", id: "lb-1", certificateId: "cert-1" } };
    expect(root(plan({ deployment: uploaded }), "prepare").main).toContain(
      'certificate_id = "cert-1"',
    );
  });
});

describe("joining where it restarts a running server (FR-12605)", () => {
  it("comes before the balancer, the main server last", () => {
    expect(existingServersToJoin(plan({ deployment: DEPLOYED }))).toEqual(["web2", "app"]);
    expect(effectiveLoadBalancerStage(plan({ deployment: DEPLOYED }))).toBe("join");
    const one = plan({ deployment: { ...DEPLOYED, ...joined({ web2: "10.126.1.11" }) } });
    expect(existingServersToJoin(one)).toEqual(["app"]);
    const both = { app: "10.126.1.10", web2: "10.126.1.11" };
    const all = plan({ deployment: { ...DEPLOYED, ...joined(both) } });
    expect(effectiveLoadBalancerStage(all)).toBe("prepare");
  });

  it("is skipped for an app that isn't deployed yet and for a server that is being made", () => {
    expect(effectiveLoadBalancerStage(plan())).toBe("prepare");
    expect(existingServersToJoin(plan({ deployment: DEPLOYED }), ["app"])).toEqual(["app"]);
    expect(existingServersToJoin(plan(), [])).toEqual([]);
  });

  it("is no step of its own where joining restarts nothing", () => {
    const { join } = facts;
    facts.join = { restart: "none", interface: "automatic" };
    expect(effectiveLoadBalancerStage(plan({ deployment: DEPLOYED }))).toBe("prepare");
    facts.join = join;
  });

  it("puts only the joining server in the network, and makes no balancer", () => {
    const { main, modules } = root(plan({ deployment: DEPLOYED }), "join", ["web2"]);
    expect(modules).toEqual(new Set(["made-up-private-network"]));
    expect(main).toContain('servers  = ["server_web2"]');
    expect(main.match(/private_ip += "10\.126\.1\.11"/g)).toHaveLength(1);
    expect(main).not.toContain("balancer_id");
  });

  it("never gives a server the address of one that stays in the network", () => {
    const old = { app: "10.126.1.10", db: "10.126.1.11" };
    expect(allocateLoadBalancerPrivateIps(plan({ deployment: joined(old) }))).toEqual({
      app: "10.126.1.10",
      web2: "10.126.1.12",
    });
  });
});
