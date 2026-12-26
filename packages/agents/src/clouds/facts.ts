/**
 * The managed clouds' words and rules (feature 119), for shared code to read instead of comparing a
 * cloud's id. It loads nothing of the clouds' code, so a module that the clouds' code imports can
 * import it too; a command that runs that code asks `cloudOf` (`./index`).
 */
import {
  type DeployPlan,
  isManagedCloudTarget,
  type ManagedCloudProvider,
} from "@opscrew/plan-schema";
import { AWS_FACTS } from "../aws/facts";
import { AZURE_FACTS } from "../azure/facts";
import { GCP_FACTS } from "../gcp/facts";
import type { CloudFacts } from "./types";

const FACTS: Readonly<Record<ManagedCloudProvider, CloudFacts>> = {
  aws: AWS_FACTS,
  azure: AZURE_FACTS,
  gcp: GCP_FACTS,
};

/** The facts of the cloud `id`. */
export const cloudFacts = (id: ManagedCloudProvider): CloudFacts => FACTS[id];

/** The facts of the cloud that `target` is at; `undefined` for any other target. */
export const factsOfTarget = (target: DeployPlan["target"]): CloudFacts | undefined =>
  isManagedCloudTarget(target) ? cloudFacts(target.provider) : undefined;
