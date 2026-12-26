/**
 * The app's workers and scheduled jobs for a cloud that runs a worker as a service of its own and
 * starts a job itself (feature 110), as the cloud's renderers take them.
 */
import type { ManagedCloudJob, ManagedCloudWorker } from "@opscrew/contracts";
import { cronMemoryMb, imageStart, jobStart } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isManagedCloudTarget,
  readSchedule,
  shortestGapSeconds,
} from "@opscrew/plan-schema";
import { cloudJobSchedule } from "../design/cloud-processes";
import { computeRuns, runsJob, runsOnServer, schedulerOf } from "../design/idle-processes";

type CronJob = DeployPlan["processes"]["cron"][number];

/** How long a run of `job` may take: until the next is due, and at most a day. */
export const jobLimitSeconds = (job: Pick<CronJob, "name" | "schedule">): number =>
  shortestGapSeconds(readSchedule(job));

/** The plan's enabled jobs that its compute runs. */
const enabledJobs = ({ target, processes }: DeployPlan): CronJob[] =>
  processes.cron.filter(
    (job) => job.enabled && (!isManagedCloudTarget(target) || runsJob(target.compute, job)),
  );

/** `plan` without the jobs that its compute doesn't run. */
export const withRunJobs = (plan: DeployPlan): DeployPlan => ({
  ...plan,
  processes: { ...plan.processes, cron: enabledJobs(plan) },
});

/**
 * The plan's enabled workers and jobs, on a compute whose cloud starts the jobs; empty on any other,
 * and for an app without one.
 * @throws naming the job, for a schedule the cloud can't say and a route the image can't call.
 */
export function cloudWorkersAndJobs(plan: DeployPlan): {
  workers?: ManagedCloudWorker[];
  jobs?: ManagedCloudJob[];
} {
  if (!isManagedCloudTarget(plan.target)) return {};
  const { compute } = plan.target;
  if (schedulerOf(compute) === undefined) return {};
  const enabled = <T extends { enabled: boolean }>(all: readonly T[]) =>
    all.filter((one) => one.enabled);
  const workers = enabled(plan.processes.workers).map(
    ({ name, command, count, single, memoryMb, stopGraceSeconds }) => ({
      name,
      command,
      count,
      single,
      memoryMb,
      stopGraceSeconds,
      start: imageStart(plan, command, { exec: true }),
    }),
  );
  const called = computeRuns(compute).routes === true;
  const jobs = enabledJobs(plan).map((job) => ({
    name: job.name,
    schedule: cloudJobSchedule(job, compute),
    // Where a function of OpsCrew's calls the route, no container of the app starts.
    ...(called && job.route !== undefined
      ? { start: [], route: job.route }
      : { start: jobStart(plan, job) }),
    memoryMb: cronMemoryMb({ app: plan.app, processes: { cron: [job] } }) ?? plan.app.memoryMb,
    timeoutSeconds: jobLimitSeconds(job),
    callsApp: job.route !== undefined,
  }));
  return {
    ...(workers.length === 0 ? {} : { workers }),
    ...(jobs.length === 0 ? {} : { jobs }),
  };
}

/** Their names, for what asks the cloud for each of them. */
export function cloudWorkerAndJobNames(plan: DeployPlan): { workers?: string[]; jobs?: string[] } {
  const { workers, jobs } = cloudWorkersAndJobs(plan);
  return {
    ...(workers === undefined ? {} : { workers: workers.map(({ name }) => name) }),
    ...(jobs === undefined ? {} : { jobs: jobs.map(({ name }) => name) }),
  };
}

/**
 * The names of the workers and jobs that the app runs, for its status and its logs: also of those on
 * an app's own server at the cloud, which run there in Docker Compose.
 */
export function namesBeside(plan: DeployPlan): { workers?: string[]; jobs?: string[] } {
  if (!isManagedCloudTarget(plan.target) || !runsOnServer(plan.target.compute)) {
    return cloudWorkerAndJobNames(plan);
  }
  const workers = plan.processes.workers.filter((one) => one.enabled).map(({ name }) => name);
  const jobs = enabledJobs(plan).map(({ name }) => name);
  return {
    ...(workers.length === 0 ? {} : { workers }),
    ...(jobs.length === 0 ? {} : { jobs }),
  };
}
