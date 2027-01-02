/**
 * How servers join the provider's private network behind a managed load balancer (126): what its
 * declaration says, and which servers of a plan have joined or still have to.
 */
import {
  CLOUD_PROVIDER_DECLARATIONS,
  type ProviderAssignedNetworkSpec,
  type ProviderLoadBalancerDeclaration,
  type ProviderPrivateNetworkModuleSpec,
} from "@opscrew/contracts";
import { APP_SERVER, type DeployPlan, isCloudProvider, webServers } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";

/** What the provider's declaration says of its managed load balancer, if it has one. */
export function loadBalancerFacts(provider: string): ProviderLoadBalancerDeclaration | undefined {
  return CLOUD_PROVIDER_DECLARATIONS.find(({ id }) => id === provider)?.loadBalancer;
}

/** The root variables of a certificate that only the state holds (FR-12612), given as `TF_VAR_*`. */
export const STATE_CERTIFICATE_VARIABLES = {
  certificate: "lb_certificate",
  key: "lb_certificate_key",
} as const;

/**
 * Whether the infrastructure state of `plan` holds the key of its load balancer's certificate
 * (FR-12612): the provider takes it only with the balancer's own resource, and the plan has such a
 * balancer, or still has one to take down.
 */
export function certificateInState(
  plan: Partial<Pick<DeployPlan, "target" | "scaling" | "deployment">>,
): boolean {
  if (plan.target === undefined) return false;
  if (loadBalancerFacts(plan.target.provider)?.certificate !== "state") return false;
  return (
    plan.scaling?.loadBalancer?.kind === "provider" || plan.deployment?.loadBalancer !== undefined
  );
}

/** The provider's private network module, for a provider that has it as a module of its own. */
export function privateNetworkModule(
  provider: string,
): ProviderPrivateNetworkModuleSpec | undefined {
  if (!isCloudProvider(provider)) return undefined;
  return cloudProvider(provider).terraform.loadBalancerModule?.network;
}

/** How the provider's servers get a private address it chooses itself, where it does that. */
export function assignedNetwork(provider: string): ProviderAssignedNetworkSpec | undefined {
  if (!isCloudProvider(provider)) return undefined;
  return cloudProvider(provider).terraform.loadBalancerModule?.assignedNetwork;
}

/** The servers recorded in `provider`'s private network, with their addresses; none elsewhere. */
export function joinedServers(
  plan: Pick<DeployPlan, "deployment">,
  provider: string,
): Readonly<Record<string, string>> {
  const recorded = plan.deployment.privateNetwork;
  return recorded?.provider === provider ? recorded.servers : {};
}

/** Whether the app's servers were made and not destroyed since. */
export function serversExist({ deployment }: Pick<DeployPlan, "deployment">): boolean {
  return deployment.lastApplyAt !== undefined && deployment.destroyedAt === undefined;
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
  if (existing === undefined && !serversExist(plan)) return [];
  const joined = joinedServers(plan, provider);
  const left = webServers(plan).filter(
    (name) => joined[name] === undefined && (existing === undefined || existing.includes(name)),
  );
  return [
    ...left.filter((name) => name !== APP_SERVER),
    ...left.filter((name) => name === APP_SERVER),
  ];
}
