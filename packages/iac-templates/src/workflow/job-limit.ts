import { type DeployPlan, mostJobMinutes } from "@opscrew/plan-schema";
import { releaseLimitMinutes } from "../release-task/limit";
import { linuxgsmInstallSeconds } from "../runtime/healthcheck";

/** A deploy job's limit where the plan's own waits fit in it. */
export const DEPLOY_JOB_MINUTES = 120;

/** What the rest of a deploy job may take: the image, the snapshot, the switch and the checks. */
const REST_MINUTES = 30;

/**
 * How long a job that deploys `plan` may run, in minutes: {@link DEPLOY_JOB_MINUTES}, and in whole hours
 * as much longer as the release command's limit, LinuxGSM's install and a new copy's own time need,
 * but never more than the Git host's runners give a job. `undefined` without any of the first two:
 * the host's own limit is enough.
 */
export function deployJobMinutes(plan: DeployPlan): number | undefined {
  const install = linuxgsmInstallSeconds(plan) / 60;
  const release = plan.app.releaseCommand === undefined ? 0 : releaseLimitMinutes(plan);
  if (install === 0 && release === 0) return undefined;
  // The time LinuxGSM's game gets in all holds its health check's.
  const health = install > 0 ? 0 : (plan.deploy.healthTimeoutSeconds ?? 0) / 60;
  const needed = Math.ceil((release + install + health + REST_MINUTES) / 60) * 60;
  return Math.min(Math.max(DEPLOY_JOB_MINUTES, needed), mostJobMinutes(plan.cicd.provider));
}
