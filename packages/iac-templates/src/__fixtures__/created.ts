import type { CloudProviderDefinition } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";

/**
 * The first provider whose servers are set up by host plans (ADR 0029, D15), as the registry lists
 * it: the tests never name it.
 */
export function creatorProvider(): CloudProviderDefinition {
  const creator = CLOUD_PROVIDERS.find(({ id }) => setsUpByHostPlan(id));
  if (creator === undefined) throw new Error("no provider sets its servers up by host plans");
  return creator;
}

/**
 * `plan` (an own target) with the server OpsCrew creates for it at {@link creatorProvider}: its
 * sample size, and `image` when given (the provider's default image otherwise).
 */
export function withCreated(plan: DeployPlan, o: { image?: string } = {}): DeployPlan {
  const creator = creatorProvider();
  return DeployPlanSchema.parse({
    ...plan,
    target: {
      ...plan.target,
      created: {
        provider: creator.id,
        serverType: creator.samples.serverType,
        ...(o.image === undefined ? {} : { image: o.image }),
      },
    },
  });
}
