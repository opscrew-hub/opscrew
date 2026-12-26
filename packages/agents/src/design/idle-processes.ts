import { listText } from "@opscrew/core";
import type {
  AwsTarget,
  AzureTarget,
  DeployPlan,
  GcpTarget,
  ProjectFacts,
  ScheduleTarget,
} from "@opscrew/plan-schema";
import { workerName } from "./components";

export type CloudCompute = (AwsTarget | AzureTarget | GcpTarget)["compute"];

/** What a managed cloud's compute runs beside the app's web process, and what to choose instead. */
interface Runs {
  /** The compute's name after "On". */
  readonly place: string;
  readonly workers: boolean;
  readonly cron: boolean;
  /** Of the scheduled jobs, only those that call a route: a function of OpsCrew's calls it. */
  readonly routes?: true;
  /** The same cloud's compute that runs all of them. */
  readonly server: "ec2-compose" | "vm-compose" | "compute-engine";
  /** The cloud whose own scheduler starts the jobs there; a server's are supercronic's. */
  readonly scheduler?: ScheduleTarget;
}

const AWS_WEB = { workers: false, cron: false, server: "ec2-compose" } as const;
const CALLED = { ...AWS_WEB, routes: true, scheduler: "aws" } as const;
const ECS: Runs = {
  place: "Amazon ECS",
  workers: true,
  cron: true,
  server: "ec2-compose",
  scheduler: "aws",
};

/**
 * Per compute (feature 110, plan decision 1). A server runs both, as OpsCrew's own servers do.
 */
const COMPUTES: Readonly<Record<CloudCompute, Runs>> = {
  "ec2-compose": { place: "Amazon EC2", workers: true, cron: true, server: "ec2-compose" },
  "ecs-fargate": ECS,
  "ecs-ec2": ECS,
  "lambda-web": { place: "AWS Lambda", ...CALLED },
  "lambda-event": { place: "AWS Lambda", ...AWS_WEB },
  "lightsail-containers": { place: "Amazon Lightsail", ...CALLED },
  "vm-compose": { place: "an Azure server", workers: true, cron: true, server: "vm-compose" },
  "container-apps": {
    place: "Azure Container Apps",
    workers: true,
    cron: true,
    server: "vm-compose",
    scheduler: "azure",
  },
  "app-service": { place: "Azure App Service", workers: false, cron: false, server: "vm-compose" },
  "compute-engine": {
    place: "Compute Engine",
    workers: true,
    cron: true,
    server: "compute-engine",
  },
  "cloud-run": {
    place: "Cloud Run",
    workers: true,
    cron: true,
    server: "compute-engine",
    scheduler: "gcp",
  },
};

/** Whether `compute` runs the app's workers, and its scheduled jobs. */
export const computeRuns = (
  compute: CloudCompute,
): { workers: boolean; cron: boolean; routes?: true } => COMPUTES[compute];

/** Whether `compute` runs this scheduled job. */
export const runsJob = (compute: CloudCompute, job: { readonly route?: string | undefined }) =>
  COMPUTES[compute].cron || (COMPUTES[compute].routes === true && job.route !== undefined);

/** `compute` in words, as after "On". */
export const placeOf = (compute: CloudCompute): string => COMPUTES[compute].place;

/** Whether `compute` is a server that runs them in Docker Compose, as OpsCrew's own servers do. */
export const runsOnServer = (compute: CloudCompute): boolean =>
  COMPUTES[compute].server === compute;

/** The same cloud's compute that is a server. */
export const serverOf = (compute: CloudCompute): CloudCompute => COMPUTES[compute].server;

/** The cloud whose own scheduler starts the app's jobs on `compute`; none on a server. */
export const schedulerOf = (compute: CloudCompute): ScheduleTarget | undefined =>
  COMPUTES[compute].scheduler;

/**
 * The warning that names the app's enabled workers and cron jobs that nothing runs on `compute`,
 * with what does; `undefined` when there are none. A worker of a job library whose command OpsCrew
 * doesn't know, which `processes` leaves out, counts too.
 */
export function idleProcesses(
  compute: CloudCompute,
  { workers }: ProjectFacts,
  processes: DeployPlan["processes"],
): string | undefined {
  const { place, server, ...runs } = COMPUTES[compute];
  const enabled = (entries: readonly { name: string; enabled: boolean }[]) =>
    entries.filter((entry) => entry.enabled).map(({ name }) => name);
  const known = new Set(processes.workers.map(({ name }) => name));
  const unknown = (workers ?? [])
    .map(({ name }) => workerName(name))
    .filter((name) => !known.has(name));
  const idleWorkers = runs.workers ? [] : [...enabled(processes.workers), ...unknown];
  const idleCron = enabled(processes.cron.filter((job) => !runsJob(compute, job)));
  const idle = (
    [
      ["worker", idleWorkers],
      ["cron job", idleCron],
    ] as const
  ).flatMap(([kind, names]) =>
    names.length === 0 ? [] : [`the ${kind}${names.length === 1 ? "" : "s"} ${listText(names)}`],
  );
  if (idle.length === 0) return undefined;
  const only =
    runs.routes === true
      ? "OpsCrew runs only the web process of an app, and the cron jobs that call its routes"
      : "OpsCrew runs only the web process of an app";
  const them = idleWorkers.length + idleCron.length === 1 ? "it" : "them";
  return `On ${place}, ${only}: ${idle.join(" and ")} won't run there. A server runs ${them} beside the app: choose one with \`opscrew design --set compute=${server}\` (an app that is deployed already moves there), or run ${them} somewhere else.`;
}
