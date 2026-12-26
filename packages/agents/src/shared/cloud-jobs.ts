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
import { schedulerOf } from "../design/idle-processes";

type CronJob = DeployPlan["processes"]["cron"][number];

/** How long a run of `job` may take: until the next is due, and at most a day. */
export const jobLimitSeconds = (job: Pick<CronJob, "name" | "schedule">): number =>
  shortestGapSeconds(readSchedule(job));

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
  const jobs = enabled(plan.processes.cron).map((job) => ({
    name: job.name,
    schedule: cloudJobSchedule(job, compute),
    start: jobStart(plan, job),
    memoryMb: cronMemoryMb({ app: plan.app, processes: { cron: [job] } }) ?? plan.app.memoryMb,
    timeoutSeconds: jobLimitSeconds(job),
    callsApp: job.route !== undefined,
  }));
  return {
    ...(workers.length === 0 ? {} : { workers }),
    ...(jobs.length === 0 ? {} : { jobs }),
  };
}

/** Their names, for a status. */
export function cloudWorkerAndJobNames(plan: DeployPlan): { workers?: string[]; jobs?: string[] } {
  const { workers, jobs } = cloudWorkersAndJobs(plan);
  return {
    ...(workers === undefined ? {} : { workers: workers.map(({ name }) => name) }),
    ...(jobs === undefined ? {} : { jobs: jobs.map(({ name }) => name) }),
  };
}
