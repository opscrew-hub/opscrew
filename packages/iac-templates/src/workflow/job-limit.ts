import {
  DEPLOY_REST_MINUTES,
  type DeployPlan,
  isKubernetesTarget,
  mostJobMinutes,
  releaseLimitMinutes,
} from "@opscrew/plan-schema";
import { RELEASE_SNAPSHOT_MINUTES, releaseTakesKubernetesSnapshot } from "../kubernetes";
import { linuxgsmInstallSeconds } from "../runtime/healthcheck";

/** A deploy job's limit where the plan's own waits fit in it. */
export const DEPLOY_JOB_MINUTES = 120;

/** The default timeout of a GitLab CI or Azure Pipelines job when none is set on the job. */
const DEFAULT_HOST_JOB_MINUTES = 60;

/** GitLab's own default `RUNNER_AFTER_SCRIPT_TIMEOUT`, in minutes. */
const MIN_AFTER_SCRIPT_MINUTES = 5;

/**
 * How long a job that deploys `plan` may run, in minutes: {@link DEPLOY_JOB_MINUTES}, and in whole
 * hours as much longer as the release command's limit, a cluster's snapshot before it, LinuxGSM's
 * install and a new copy's own time need, but never more than the Git host's runners give a job. The plan refuses a release command
 * and an install that don't fit in it together. `undefined` without any of them: the host's own
 * limit is enough.
 */
export function deployJobMinutes(plan: DeployPlan): number | undefined {
  const install = linuxgsmInstallSeconds(plan) / 60;
  const release = plan.app.releaseCommand === undefined ? 0 : releaseLimitMinutes(plan);
  const snapshot =
    isKubernetesTarget(plan.target) && releaseTakesKubernetesSnapshot(plan)
      ? RELEASE_SNAPSHOT_MINUTES
      : 0;
  if (install === 0 && release === 0 && snapshot === 0) return undefined;
  // The time LinuxGSM's game gets in all holds its health check's.
  const health = install > 0 ? 0 : (plan.deploy.healthTimeoutSeconds ?? 0) / 60;
  const needed = Math.ceil((release + snapshot + install + health + DEPLOY_REST_MINUTES) / 60) * 60;
  return Math.min(Math.max(DEPLOY_JOB_MINUTES, needed), mostJobMinutes(plan.cicd.provider));
}

/**
 * How long a rollback step or `after_script` may need, in whole minutes: the start script's lock
 * wait (15 minutes plus `deploy.healthTimeoutSeconds` and LinuxGSM's install), the previous copy's
 * health check, and 2 minutes for stopping and starting containers and workers.
 */
export function rollbackWaitMinutes(plan: DeployPlan): number {
  const install = linuxgsmInstallSeconds(plan);
  const health = plan.deploy.healthTimeoutSeconds ?? 60;
  const lock = 900 + (plan.deploy.healthTimeoutSeconds ?? 0) + install;
  return Math.ceil((lock + (install > 0 ? install : health) + 120) / 60);
}

/**
 * `RUNNER_SCRIPT_TIMEOUT` and `RUNNER_AFTER_SCRIPT_TIMEOUT` for a GitLab CI `deploy` or `rollback`
 * job so that both fit inside the job's own timeout (`jobMinutes ?? 60`), `script` keeps enough
 * time for the plan's waits, and `after_script` still runs if `script` times out.
 */
export function gitlabJobTimeouts(
  plan: DeployPlan,
  jobMinutes: number | undefined,
  isDeploy: boolean,
): { RUNNER_SCRIPT_TIMEOUT: string; RUNNER_AFTER_SCRIPT_TIMEOUT: string } {
  const jobLimit = jobMinutes ?? DEFAULT_HOST_JOB_MINUTES;
  const install = Math.ceil(linuxgsmInstallSeconds(plan) / 60);
  const release = isDeploy && plan.app.releaseCommand !== undefined ? releaseLimitMinutes(plan) : 0;
  const health = install > 0 ? 0 : Math.ceil((plan.deploy.healthTimeoutSeconds ?? 60) / 60);
  const scriptFloor = release + install + health + 15;
  const afterMinutes = Math.max(
    MIN_AFTER_SCRIPT_MINUTES,
    Math.min(rollbackWaitMinutes(plan), jobLimit - scriptFloor),
  );
  const scriptMinutes = Math.max(MIN_AFTER_SCRIPT_MINUTES, jobLimit - afterMinutes);
  return {
    RUNNER_SCRIPT_TIMEOUT: `${scriptMinutes}m`,
    RUNNER_AFTER_SCRIPT_TIMEOUT: `${afterMinutes}m`,
  };
}

/**
 * `cancelTimeoutInMinutes` for an Azure Pipelines `deploy` or `rollback` job: enough for the
 * restore step to wait for the start lock and health check after a cancel, bounded by the job's
 * timeout (`jobMinutes ?? 60`).
 */
export function azureCancelTimeoutMinutes(
  plan: DeployPlan,
  jobMinutes: number | undefined,
): number {
  const jobLimit = jobMinutes ?? DEFAULT_HOST_JOB_MINUTES;
  return Math.min(rollbackWaitMinutes(plan), jobLimit);
}
