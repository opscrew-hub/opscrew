/**
 * The provider's private network behind a managed load balancer, where it is a module of its own
 * (126): which servers are in it, and its root wiring. The servers stay in it after the balancer
 * is turned off (FR-12613), so it is rendered from the plan's record of who joined, apart from the
 * balancer's. Everything about a provider comes from its declaration and its module.
 *
 * A provider that hands the addresses out itself has no network to make: only the servers' own
 * modules say who gets one, and the addresses come back in {@link PRIVATE_ADDRESSES_OUTPUT}.
 */
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  webServers,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { moduleBlock } from "../infra/hcl";
import type { LoadBalancerStage, RenderContext } from "../types";
import { allocateLoadBalancerPrivateIps, effectiveLoadBalancerStage } from "./index";
import { assignedNetwork, joinedServers, privateNetworkModule } from "./join";

/**
 * The servers in the private network at `stage`, with their addresses: those that joined and, once
 * the balancer is being made, every web server. An address is undefined while only the provider can
 * know it. The whole is undefined without a network that outlives the balancer.
 */
export function privateNetworkServers(
  plan: DeployPlan,
  stage: LoadBalancerStage,
  joining: readonly string[] = [],
): { provider: CloudProvider; servers: Record<string, string | undefined> } | undefined {
  const managed = stage === "prepare" || stage === "active" || stage === "join";
  const provider = managed ? plan.target.provider : plan.deployment.privateNetwork?.provider;
  if (provider === undefined || !isCloudProvider(provider)) return undefined;
  const assigned = assignedNetwork(provider) !== undefined;
  if (!assigned && privateNetworkModule(provider) === undefined) return undefined;
  // A server taken out of the plan is gone, and its address is free again.
  const kept = new Set([APP_SERVER, ...(plan.servers ?? []).map(({ name }) => name)]);
  const servers: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(joinedServers(plan, provider)).filter(([name]) => kept.has(name)),
  );
  if (managed) {
    const addresses = allocateLoadBalancerPrivateIps(plan) ?? {};
    const joins = stage === "join" ? joining : webServers(plan);
    for (const name of joins) {
      const ip = addresses[name];
      if (ip !== undefined || assigned) servers[name] ??= ip;
    }
  }
  return Object.keys(servers).length === 0 ? undefined : { provider, servers };
}

/** Root Terraform fragments of the private network in `renderInfra`. */
export interface PrivateNetworkRoot {
  provider: CloudProvider;
  /** The network's own module; none where the provider hands the addresses out itself. */
  moduleName?: string;
  main: string[];
  outputs: string[];
  /** The arguments of the server module call `module` in the network; none for any other. */
  serverArguments(module: string): readonly (readonly [string, string])[];
}

/** The output with the MAC address of each joined server's private interface, by server. */
export const PRIVATE_INTERFACES_OUTPUT = "private_interfaces";

/** The output with the private address the provider gave each joined server, by server. */
export const PRIVATE_ADDRESSES_OUTPUT = "private_addresses";

/** A root output with one value per server. */
function byServer(
  name: string,
  comment: string,
  servers: readonly { name: string; module: string }[],
  value: (module: string) => string,
): string[] {
  const width = Math.max(...servers.map((server) => JSON.stringify(server.name).length));
  return [
    `# ${comment}`,
    `output "${name}" {`,
    "  value = {",
    ...servers.map(
      (server) => `    ${JSON.stringify(server.name).padEnd(width)} = ${value(server.module)}`,
    ),
    "  }",
    "}",
    "",
  ];
}

/**
 * The root wiring of the private network, or undefined without one. `serverOf` names the root's
 * server module of a server at a provider and the variable with its location, and is undefined for
 * a server it doesn't render.
 */
export function privateNetworkRoot(
  plan: DeployPlan,
  ctx: RenderContext,
  serverOf: (
    server: string,
    provider: CloudProvider,
  ) => { module: string; location: string } | undefined,
): PrivateNetworkRoot | undefined {
  const stage = effectiveLoadBalancerStage(plan, ctx.loadBalancerStage);
  const placed = privateNetworkServers(plan, stage, ctx.privateNetworkJoin);
  if (placed === undefined) return undefined;
  const { provider } = placed;
  const assigned = assignedNetwork(provider);
  const rendered = Object.entries(placed.servers).flatMap(([name, privateIp]) => {
    const server = serverOf(name, provider);
    return server === undefined ? [] : [{ name, ...server, privateIp }];
  });
  if (rendered.length === 0) return undefined;
  if (assigned !== undefined) {
    const modules = new Set(rendered.map(({ module }) => module));
    return {
      provider,
      main: [],
      outputs: byServer(
        PRIVATE_ADDRESSES_OUTPUT,
        `The private address ${cloudProvider(provider).displayName} gave each server behind the load balancer.`,
        rendered,
        assigned.address,
      ),
      serverArguments: (module) => (modules.has(module) ? assigned.serverArguments : []),
    };
  }
  const spec = privateNetworkModule(provider);
  const servers = rendered.flatMap(({ privateIp, ...server }) =>
    privateIp === undefined ? [] : [{ ...server, privateIp }],
  );
  const first = servers.find(({ name }) => name === APP_SERVER) ?? servers[0];
  if (spec === undefined || first === undefined) return undefined;
  const { macAddress } = spec;
  return {
    provider,
    moduleName: spec.name,
    main: moduleBlock({
      comment: [
        `# The app's private network at ${cloudProvider(provider).displayName}, behind its load balancer. The servers stay in it when the`,
        "# balancer is turned off, so none has to restart.",
      ],
      name: "private_network",
      source: spec.name,
      args: spec.arguments({ servers, location: first.location }),
    }),
    outputs:
      macAddress === undefined
        ? []
        : byServer(
            PRIVATE_INTERFACES_OUTPUT,
            "The private interface of each server, which OpsCrew sets up on the server.",
            servers,
            macAddress,
          ),
    serverArguments: (module) => {
      const server = servers.find((one) => one.module === module);
      if (server === undefined) return [];
      return spec.serverArguments?.({ privateIp: server.privateIp }) ?? [];
    },
  };
}
