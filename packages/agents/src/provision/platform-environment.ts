import type { GitPlatformClient, GitPlatformRemote } from "@opscrew/contracts";
import { PIPELINES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";

/**
 * The deployment environment name OpsCrew manages on the plan's non-GitHub git platform:
 * Bitbucket uses `opscrew-<env>` so OpsCrew never adopts a user-created environment; other
 * platforms use `gitlabEnvironmentName`. Its deploy secrets are in {@link platformSecretsScope}.
 */
export function platformEnvironmentName(plan: DeployPlan): string {
  return PIPELINES[plan.cicd.provider].environmentName(plan);
}

/**
 * Where that platform keeps `plan`'s deploy secrets by environment: every read and write of one names
 * it. The environment's own name, but for GitLab's previews, whose jobs each run in one of their own.
 */
export function platformSecretsScope(plan: DeployPlan): string {
  const pipeline = PIPELINES[plan.cicd.provider];
  return pipeline.secretsScope?.(plan) ?? pipeline.environmentName(plan);
}

/**
 * Creates the environment `plan` deploys in before its secrets are stored in `scope`. Jobs that each
 * run in an environment of their own make it themselves.
 */
export async function ensurePlatformEnvironment(
  { client, remote }: { client: GitPlatformClient; remote: GitPlatformRemote },
  plan: DeployPlan,
  scope: string,
): Promise<void> {
  if (scope === platformEnvironmentName(plan)) await client.ensureEnvironment(remote, scope);
}

/**
 * Whether `plan`'s secrets may be for protected branches only. Never a preview's: its pipeline runs on
 * the merge request's branch, which reads no protected variable.
 */
export const mayProtectSecrets = (plan: DeployPlan): boolean =>
  plan.environment?.previews === undefined;
