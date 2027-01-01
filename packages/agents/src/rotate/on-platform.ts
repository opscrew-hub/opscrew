import { PIPELINES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";

/** Whether a deploy followed on `plan`'s Git host proves a rotated deploy key or registry login. */
export function rotatesOnPlatform(plan: Pick<DeployPlan, "cicd">): boolean {
  return PIPELINES[plan.cicd.provider].provesRotations === true;
}
