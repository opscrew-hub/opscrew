/**
 * The managed clouds, each with its code for the commands (feature 119). A new cloud adds its entry
 * here and in `./facts`; no shared code compares a cloud's id.
 */
import {
  type DeployPlan,
  isManagedCloudTarget,
  type ManagedCloudProvider,
} from "@opscrew/plan-schema";
import { AWS_CLOUD } from "../aws/cloud";
import { AZURE_CLOUD } from "../azure/cloud";
import { GCP_CLOUD } from "../gcp/cloud";
import type { Cloud } from "./types";

export type * from "./types";

// Functions, since the clouds' own code imports most of what asks here: nothing of it may be read
// while the modules load.
const CLOUDS: Readonly<Record<ManagedCloudProvider, () => Cloud>> = {
  aws: () => AWS_CLOUD,
  azure: () => AZURE_CLOUD,
  gcp: () => GCP_CLOUD,
};

/** The cloud `id`. */
export const cloudOf = (id: ManagedCloudProvider): Cloud => CLOUDS[id]();

/** The cloud that runs the app of `plan`, for code that only a managed cloud's plan reaches. */
export function cloudOfPlan({ target }: Pick<DeployPlan, "target">): Cloud {
  if (!isManagedCloudTarget(target)) {
    throw new Error(`${target.provider} isn't a managed cloud`);
  }
  return cloudOf(target.provider);
}
