import { bitbucketEnvironmentName, gitlabEnvironmentName } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";

/**
 * The deployment environment name OpsCrew manages on the plan's non-GitHub git platform:
 * Bitbucket uses `opscrew-<env>` so OpsCrew never adopts a user-created environment; other
 * platforms use `gitlabEnvironmentName`.
 */
export function platformEnvironmentName(plan: DeployPlan): string {
  return plan.cicd.provider === "bitbucket-pipelines"
    ? bitbucketEnvironmentName(plan)
    : gitlabEnvironmentName(plan);
}
