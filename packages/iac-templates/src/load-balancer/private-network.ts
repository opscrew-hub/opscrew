/**
 * The provider's private network behind a managed load balancer, where it is a module of its own
 * (126): which servers are in it, and its root wiring. The servers stay in it after the balancer
 * is turned off (FR-12613), so it is rendered from the plan's record of who joined, apart from the
 * balancer's. Everything about a provider comes from its declaration and its module.
 */
import {
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  webServers,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { moduleBlock } from "../infra/hcl";
import type { LoadBalancerStage, RenderContext } from "../types";
import { allocateLoadBalancerPrivateIps, effectiveLoadBalancerStage } from "./index";
import { joinedServers, privateNetworkModule } from "./join";

/**
 * The servers in the private network at `stage`, with their addresses: those that joined and, once
 * the balancer is being made, every web server. Undefined without a network of its own.
 */
export function privateNetworkServers(
  plan: DeployPlan,
  stage: LoadBalancerStage,
  joining: readonly string[] = [],
): { provider: CloudProvider; servers: Record<string, string> } | undefined {
  const managed = stage === "prepare" || stage === "active" || stage === "join";
  const provider = managed ? plan.target.provider : plan.deployment.privateNetwork?.provider;
  if (provider === undefined || !isCloudProvider(provider)) return undefined;
  if (privateNetworkModule(provider) === undefined) return undefined;
  const servers: Record<string, string> = { ...joinedServers(plan, provider) };
  if (managed) {
    const addresses = allocateLoadBalancerPrivateIps(plan) ?? {};
    const joins = stage === "join" ? joining : webServers(plan);
    for (const name of joins) {
      const ip = addresses[name];
      if (ip !== undefined) servers[name] ??= ip;
    }
  }
  return Object.keys(servers).length === 0 ? undefined : { provider, servers };
}

/** Root Terraform fragments of the private network in `renderInfra`. */
export interface PrivateNetworkRoot {
  provider: CloudProvider;
  moduleName: string;
  main: string[];
  outputs: string[];
  /** The arguments of the server module call `module` in the network; none for any other. */
  serverArguments(module: string): readonly (readonly [string, string])[];
}

/** The output with the MAC address of each joined server's private interface, by server. */
export const PRIVATE_INTERFACES_OUTPUT = "private_interfaces";

/**
 * The root wiring of the private network, or undefined without one. `moduleOf` names the root's
 * server module of a server at a provider, and undefined for a server it doesn't render.
 */
export function privateNetworkRoot(
  plan: DeployPlan,
  ctx: RenderContext,
  moduleOf: (server: string, provider: CloudProvider) => string | undefined,
): PrivateNetworkRoot | undefined {
  const stage = effectiveLoadBalancerStage(plan, ctx.loadBalancerStage);
  const placed = privateNetworkServers(plan, stage, ctx.privateNetworkJoin);
  if (placed === undefined) return undefined;
  const { provider } = placed;
  const spec = privateNetworkModule(provider);
  const servers = Object.entries(placed.servers).flatMap(([name, privateIp]) => {
    const module = moduleOf(name, provider);
    return module === undefined ? [] : [{ name, module, privateIp }];
  });
  if (spec === undefined || servers.length === 0) return undefined;
  const { macAddress } = spec;
  const width = Math.max(...servers.map(({ name }) => JSON.stringify(name).length));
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
      args: spec.arguments({ servers }),
    }),
    outputs:
      macAddress === undefined
        ? []
        : [
            "# The private interface of each server, which OpsCrew sets up on the server.",
            `output "${PRIVATE_INTERFACES_OUTPUT}" {`,
            "  value = {",
            ...servers.map(
              ({ name, module }) =>
                `    ${JSON.stringify(name).padEnd(width)} = ${macAddress(module)}`,
            ),
            "  }",
            "}",
            "",
          ],
    serverArguments: (module) => {
      const server = servers.find((one) => one.module === module);
      if (server === undefined) return [];
      return spec.serverArguments?.({ privateIp: server.privateIp }) ?? [];
    },
  };
}
