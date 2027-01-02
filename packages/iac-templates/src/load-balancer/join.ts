/**
 * How servers join the provider's private network behind a managed load balancer (126): what its
 * declaration says, and which servers of a plan have joined or still have to.
 */
import {
  CLOUD_PROVIDER_DECLARATIONS,
  type ProviderLoadBalancerDeclaration,
  type ProviderPrivateNetworkModuleSpec,
} from "@opscrew/contracts";
import { APP_SERVER, type DeployPlan, isCloudProvider, webServers } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";

/** What the provider's declaration says of its managed load balancer, if it has one. */
export function loadBalancerFacts(provider: string): ProviderLoadBalancerDeclaration | undefined {
  return CLOUD_PROVIDER_DECLARATIONS.find(({ id }) => id === provider)?.loadBalancer;
}

/** The provider's private network module, for a provider that has it as a module of its own. */
export function privateNetworkModule(
  provider: string,
): ProviderPrivateNetworkModuleSpec | undefined {
  if (!isCloudProvider(provider)) return undefined;
  return cloudProvider(provider).terraform.loadBalancerModule?.network;
}

/** The servers recorded in `provider`'s private network, with their addresses; none elsewhere. */
export function joinedServers(
  plan: Pick<DeployPlan, "deployment">,
  provider: string,
): Readonly<Record<string, string>> {
  const recorded = plan.deployment.privateNetwork;
  return recorded?.provider === provider ? recorded.servers : {};
}

/**
 * The web servers that already run and still have to join the private network where joining
 * restarts them (FR-12605), in the order they do: the copies first, the main server last. None for
 * an app that isn't deployed yet, whose servers join when they are made, and none on a provider
 * where joining restarts nothing. `existing` narrows it to the servers that exist (provision reads
 * them from the state); without it every web server of a deployed app counts.
 */
export function existingServersToJoin(
  plan: Pick<DeployPlan, "app" | "target" | "deployment">,
  existing?: readonly string[],
): string[] {
  const { provider } = plan.target;
  if ((loadBalancerFacts(provider)?.join.restart ?? "none") === "none") return [];
  if (existing === undefined && plan.deployment.lastApplyAt === undefined) return [];
  const joined = joinedServers(plan, provider);
  const left = webServers(plan).filter(
    (name) => joined[name] === undefined && (existing === undefined || existing.includes(name)),
  );
  return [
    ...left.filter((name) => name !== APP_SERVER),
    ...left.filter((name) => name === APP_SERVER),
  ];
}
