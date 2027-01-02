// Feature 126, SC-12601: every provider that declares a managed load balancer gets one from its
// package alone. No provider is named here; scripts/provider-fixture-smoke.mjs runs this with a
// made-up one added.
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { renderInfra } from "../infra";
import type { LoadBalancerStage } from "../types";
import { managedLoadBalancerCost } from "./index";

const WITH_BALANCER = CLOUD_PROVIDER_DECLARATIONS.filter((one) => one.loadBalancer !== undefined);

function planOf(id: string, kind: "provider" | "edge", deployment: Record<string, unknown> = {}) {
  const base = testPlan({ domain: "shop.example.com" });
  const { samples } = cloudProvider(id);
  const target = {
    provider: id,
    mode: "vps-compose",
    location: samples.location,
    serverType: samples.serverType,
    backups: false,
  };
  const filters = CLOUD_PROVIDER_DECLARATIONS.find((one) => one.id === id)?.loadBalancer;
  return DeployPlanSchema.parse({
    ...base,
    target: { ...target, edge: "caddy" },
    app: { ...base.app, servers: ["web2"] },
    servers: [{ name: "web2", target }],
    security: {
      ...base.security,
      httpAllowedFrom: filters?.sourceFiltering === true ? "edge" : "any",
    },
    scaling: { loadBalancer: { kind } },
    deployment: { ...base.deployment, ...deployment },
    network: {
      range: "10.200.4.0/24",
      members: ["app", "web2"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: `${String(i + 1).repeat(42)}A=`,
      })),
    },
  });
}

function render(plan: ReturnType<typeof planOf>, stage: LoadBalancerStage) {
  const files = renderInfra(
    plan,
    testContext({ cloudflare: testCloudflare(), loadBalancerStage: stage }),
  );
  const at = (test: (path: string) => boolean) =>
    files
      .filter(({ path }) => test(path))
      .map(({ content }) => content)
      .join("\n");
  return {
    main: at((path) => path.endsWith("/main.tf") && !path.includes("/modules/")),
    outputs: at((path) => path.endsWith("/outputs.tf") && !path.includes("/modules/")),
    module: (name: string) => at((path) => path.includes(`/modules/${name}/`)),
    variables: at((path) => path.endsWith("/variables.tf") && !path.includes("/modules/")),
    values: at((path) => path.endsWith("/terraform.tfvars.json")),
    all: at((path) => path.endsWith(".tf")),
  };
}

describe.each(WITH_BALANCER)("the managed load balancer of $id", ({ id, loadBalancer }) => {
  const spec = cloudProvider(id).terraform.loadBalancerModule;
  if (spec === undefined || loadBalancer === undefined) throw new Error(`${id} has no module`);

  it("is rendered from the provider's own module, with its id and address", () => {
    const { main, outputs, module } = render(planOf(id, "provider"), "prepare");
    expect(main).toContain(`source = "../modules/${spec.name}"`);
    expect(outputs).toContain("module.load_balancer.load_balancer_id");
    expect(outputs).toContain("module.load_balancer.load_balancer_ipv4");
    expect(module(spec.name)).toContain('output "load_balancer_id"');
    expect(module(spec.name)).toContain('output "load_balancer_ipv4"');
  });

  it("has a price for every size", () => {
    expect(managedLoadBalancerCost(planOf(id, "provider"))?.monthlyAmount).toBeGreaterThan(0);
    const priced = cloudProvider(id).offering.loadBalancer?.monthly ?? {};
    for (const size of loadBalancer.sizes) expect(priced[size], size).toBeGreaterThan(0);
  });

  it("keeps the certificate's key out of the files; a sensitive variable where the state holds it", () => {
    const { all, main, variables, values } = render(planOf(id, "provider"), "prepare");
    expect(all).not.toMatch(/private_key|PRIVATE KEY/);
    expect(values).not.toContain("lb_certificate");
    if (loadBalancer.certificate !== "state") {
      expect(variables).not.toContain("lb_certificate");
      return;
    }
    expect(main).toContain("var.lb_certificate_key");
    const declared = /variable "lb_certificate_key" \{[\s\S]*?\n\}/.exec(variables)?.[0];
    expect(declared).toMatch(/sensitive\s+= true/);
    expect(declared).toMatch(/default\s+= null/);
    // Without it nothing may change: the module refuses to plan.
    expect(render(planOf(id, "provider"), "prepare").module(spec.name)).toContain("precondition");
    expect(render(planOf(id, "edge"), "edge").variables).not.toContain("lb_certificate");
  });

  it("keeps asking for the addresses the provider gave the servers, and reads them back", () => {
    const { assignedNetwork } = spec;
    if (assignedNetwork === undefined) return;
    const asks = ({ main }: { main: string }) =>
      assignedNetwork.serverArguments.map(
        ([name, value]) => main.match(new RegExp(`^ +${name} += ${value}$`, "gm"))?.length ?? 0,
      );
    const prefix = assignedNetwork.range.split(".").slice(0, 3).join(".");
    const servers = { app: `${prefix}.7`, web2: `${prefix}.8` };
    const joined = { privateNetwork: { provider: id, servers } };
    const on = render(planOf(id, "provider", joined), "active");
    const off = render(planOf(id, "edge", joined), "edge");
    for (const one of [on, off]) {
      expect(asks(one)).toEqual(assignedNetwork.serverArguments.map(() => 2));
      expect(one.outputs).toMatch(/output "private_addresses" \{/);
      expect(one.outputs).toContain(assignedNetwork.address("server_web2"));
    }
    expect(asks(render(planOf(id, "edge"), "edge"))).toEqual(
      assignedNetwork.serverArguments.map(() => 0),
    );
  });

  it("leaves the balancer out once it is turned off, and keeps a network of its own", () => {
    const { network } = spec;
    const servers = {
      app: spec.privateNetwork?.serverIp(0),
      web2: spec.privateNetwork?.serverIp(1),
    };
    const joined = network === undefined ? {} : { privateNetwork: { provider: id, servers } };
    const off = render(planOf(id, "edge", joined), "edge");
    expect(off.main).not.toContain('module "load_balancer"');
    if (network === undefined) return;
    expect(off.main).toContain(`source = "../modules/${network.name}"`);
    const on = render(planOf(id, "provider", joined), "active");
    const block = (main: string) => /module "private_network" \{[\s\S]*?\n\}/.exec(main)?.[0];
    expect(block(off.main)).toBe(block(on.main));
    const addresses = (main: string) =>
      Object.values(servers).filter((ip) => ip !== undefined && main.includes(`"${ip}"`)).length;
    expect(addresses(off.main)).toBe(addresses(on.main));
  });

  it("changes the servers only by the arguments its module declares for them", () => {
    const declared = new Set(
      [
        ...(spec.network?.serverArguments?.({ privateIp: "10.0.0.1" }) ?? []),
        ...(spec.assignedNetwork?.serverArguments ?? []),
        ...(spec.serverFirewallArg === undefined ? [] : [spec.serverFirewallArg]),
      ].map(([name]) => name),
    );
    const servers = (main: string) =>
      [...main.matchAll(/module "(server[^"]*)" \{\n([\s\S]*?)\n\}/g)].map(([, name, body]) => ({
        name,
        args: (body ?? "")
          .split("\n")
          .map((line) => line.trim().replace(/\s+=\s+/, " = "))
          .filter((line) => !declared.has(line.split(" = ")[0] ?? "")),
      }));
    const without = servers(render(planOf(id, "edge"), "edge").main);
    expect(without).toHaveLength(2);
    expect(servers(render(planOf(id, "provider"), "prepare").main)).toEqual(without);
  });
});
