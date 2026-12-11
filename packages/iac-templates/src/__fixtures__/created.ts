import type { CloudProviderDefinition } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";

/**
 * The first provider whose servers are set up by host plans (ADR 0029, D15) on the user's own
 * hardware, as the registry lists it: the tests never name it.
 */
export function creatorProvider(): CloudProviderDefinition {
  const creator = CLOUD_PROVIDERS.find(
    ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
  );
  if (creator === undefined) throw new Error("no provider sets its servers up by host plans");
  return creator;
}

/**
 * The first provider whose servers are ordered in its portal, adopted and then set up by host plans
 * (ADR 0029, D14 and D15), as the registry lists it.
 */
export function adopterProvider(): CloudProviderDefinition {
  const adopter = CLOUD_PROVIDERS.find(
    ({ id, terraform }) => setsUpByHostPlan(id) && terraform.connectorServerAdoption === true,
  );
  if (adopter === undefined) throw new Error("no provider adopts servers ordered in its portal");
  return adopter;
}

/**
 * `plan` (an own target) with the server OpsCrew creates for it at `provider` (default
 * {@link creatorProvider}): its sample size, `image` when given (the provider's default image
 * otherwise), and for a provider that adopts servers its sample location.
 */
export function withCreated(
  plan: DeployPlan,
  o: { image?: string; provider?: CloudProviderDefinition } = {},
): DeployPlan {
  const creator = o.provider ?? creatorProvider();
  return DeployPlanSchema.parse({
    ...plan,
    target: {
      ...plan.target,
      created: {
        provider: creator.id,
        serverType: creator.samples.serverType,
        ...(o.image === undefined ? {} : { image: o.image }),
        ...(creator.terraform.connectorServerAdoption ? { location: creator.samples.location } : {}),
      },
    },
  });
}
