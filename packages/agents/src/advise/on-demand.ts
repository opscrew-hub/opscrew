/**
 * Servers on demand in advise (feature 100, T10010; ADR 0042): the one place that says whether, and
 * at which providers, OpsCrew can create a server while the load needs it and delete it after.
 */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { type CloudProvider, isCloudProvider } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";

/**
 * Whether this version of OpsCrew accepts `poolMode: "on-demand"`. T10008 turns it on. While it is
 * off, advise proposes no autoscaling: it never tells the user to do what OpsCrew refuses.
 */
export const ON_DEMAND_BUILT = false;

/**
 * True when OpsCrew can create servers on demand at `provider`: its declaration names a token that
 * reaches only the pool (`controllerToken`), and it bills by the hour, without a fee per server.
 */
export function createsOnDemand(provider: string): provider is CloudProvider {
  if (!isCloudProvider(provider)) return false;
  const { billing } = cloudProvider(provider).offering;
  return (
    billing.model === "hourly" &&
    !billing.setupFee &&
    CLOUD_PROVIDER_DECLARATIONS.some((d) => d.id === provider && d.controllerToken !== undefined)
  );
}
