import {
  DEPLOY_REST_MINUTES,
  type DeployPlan,
  mostJobMinutes,
  releaseLimitMinutes,
} from "@opscrew/plan-schema";
import { linuxgsmInstallSeconds } from "../runtime/healthcheck";

/** A deploy job's limit where the plan's own waits fit in it. */
export const DEPLOY_JOB_MINUTES = 120;

/**
 * How long a job that deploys `plan` may run, in minutes: {@link DEPLOY_JOB_MINUTES}, and in whole
 * hours as much longer as the release command's limit, LinuxGSM's install and a new copy's own time
 * need, but never more than the Git host's runners give a job. The plan refuses a release command
 * and an install that don't fit in it together. `undefined` without either of them: the host's own
 * limit is enough.
 */
export function deployJobMinutes(plan: DeployPlan): number | undefined {
  const install = linuxgsmInstallSeconds(plan) / 60;
  const release = plan.app.releaseCommand === undefined ? 0 : releaseLimitMinutes(plan);
  if (install === 0 && release === 0) return undefined;
  // The time LinuxGSM's game gets in all holds its health check's.
  const health = install > 0 ? 0 : (plan.deploy.healthTimeoutSeconds ?? 0) / 60;
  const needed = Math.ceil((release + install + health + DEPLOY_REST_MINUTES) / 60) * 60;
  return Math.min(Math.max(DEPLOY_JOB_MINUTES, needed), mostJobMinutes(plan.cicd.provider));
}
