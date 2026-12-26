/**
 * What an app's workers and scheduled jobs mean for the design on a compute whose cloud runs each of
 * them as a service or a job of its own (feature 110): its price, its limits, and whether a server
 * that holds all of them costs less.
 */
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { durationText, listText, OpsCrewError } from "@opscrew/core";
import { cronMemoryMb } from "@opscrew/iac-templates";
import {
  type AzureTarget,
  type DeployPlan,
  type GcpTarget,
  readSchedule,
  runsPerMonth,
} from "@opscrew/plan-schema";
import { jobLimitSeconds } from "../shared/cloud-jobs";
import { type CloudProcesses, cloudJobSchedule } from "./cloud-processes";
import { serverOf } from "./idle-processes";

type Worker = DeployPlan["processes"]["workers"][number];

/** A compute that runs them itself. */
interface Place {
  readonly compute: "container-apps" | "cloud-run" | "ecs-fargate" | "ecs-ec2";
  /** Its name, and that of its cloud. */
  readonly name: string;
  readonly cloud: string;
  /** The most memory a container has there. */
  readonly mostMemoryMb: number;
  /** How long a worker has to stop there at most, where the cloud has a limit. */
  readonly stopSeconds?: number;
  /** What the runs of the scheduled jobs cost. */
  readonly bills: string;
  /** Its regions without the cloud's scheduler, which starts the jobs. */
  readonly noSchedules?: readonly string[];
  /** The settings of the design's compute with which the plugin prices them. */
  readonly config: (load: {
    /** Each copy's memory. */
    copies: readonly number[];
    /** Each job's memory, and the seconds that its runs take a month. */
    jobs: readonly { memoryMb: number; seconds: number }[];
  }) => PriceConfig;
}

const sum = (all: readonly number[]) => all.reduce((total, one) => total + one, 0);
type PriceConfig = Readonly<Record<string, string | number>>;
const copiesConfig = (copies: readonly number[]): PriceConfig =>
  copies.length === 0 ? {} : { workerMemoryMb: copies.join(",") };
const jobsConfig = (jobs: readonly unknown[], config: () => PriceConfig): PriceConfig =>
  jobs.length === 0 ? {} : config();

export const CONTAINER_APPS: Place = {
  compute: "container-apps",
  name: "Azure Container Apps",
  cloud: "Azure",
  mostMemoryMb: 8192,
  bills: "The price takes each run for a minute, and Azure bills it by the second.",
  config: ({ copies, jobs }) => ({
    ...copiesConfig(copies),
    ...jobsConfig(jobs, () => ({
      // As Azure sizes it: half a GB at least.
      jobGbSeconds: Math.round(
        sum(
          jobs.map(
            ({ memoryMb, seconds }) => (Math.max(1, Math.ceil(memoryMb / 512)) / 2) * seconds,
          ),
        ),
      ),
    })),
  }),
};

export const CLOUD_RUN: Place = {
  compute: "cloud-run",
  name: "Cloud Run",
  cloud: "Google Cloud",
  mostMemoryMb: 32_768,
  stopSeconds: 10,
  bills: "The price takes each run for a minute, and Google Cloud bills it by the second.",
  // Cloud Run's regions that aren't among Cloud Scheduler's (docs.cloud.google.com/scheduler/docs/locations).
  noSchedules: [
    ...["africa-south1", "australia-southeast2", "europe-north1", "europe-north2"],
    ...["europe-southwest1", "europe-west10", "northamerica-south1", "southamerica-west1"],
    "us-east5",
  ],
  config: ({ copies, jobs }) => ({
    ...copiesConfig(copies),
    ...jobsConfig(jobs, () => ({
      scheduledJobs: jobs.length,
      jobCpuSeconds: Math.round(sum(jobs.map((job) => cpusFor(job.memoryMb) * job.seconds))),
      jobGbSeconds: Math.round(
        sum(jobs.map((job) => (Math.max(512, job.memoryMb) / 1024) * job.seconds)),
      ),
    })),
  }),
};

const ECS = {
  name: "Amazon ECS",
  cloud: "AWS",
  // The workers' copies have settings of their own (`withProcessTasks`).
  config: ({ jobs }) =>
    jobsConfig(jobs, () => ({
      jobMemoryMb: jobs.map((job) => job.memoryMb).join(","),
      jobSeconds: jobs.map((job) => Math.max(1, Math.round(job.seconds))).join(","),
    })),
} satisfies Partial<Place>;

export const ECS_FARGATE: Place = {
  ...ECS,
  compute: "ecs-fargate",
  mostMemoryMb: 122_880,
  stopSeconds: 120,
  bills:
    "The price takes each run for a minute, which is also the least that AWS bills for one; a longer run costs more.",
};

export const ECS_EC2: Place = {
  ...ECS,
  compute: "ecs-ec2",
  // The largest instance decides, and the plugin checks that.
  mostMemoryMb: Number.POSITIVE_INFINITY,
  bills: "The runs have no price of their own: they use the instances that the app has.",
};

/** As the provider gives a container on Cloud Run its CPUs. */
const cpusFor = (memoryMb: number) => (memoryMb <= 4096 ? 1 : 2 * Math.ceil(memoryMb / 8192));

/** What the compute runs beside the app. */
export interface ProcessLoad {
  readonly place: Place;
  /** The `--set` values with which the plugin prices it. */
  readonly flags: readonly string[];
  /** The app's workers and jobs, for the design's own words. */
  readonly names: readonly string[];
  /** What the design says of them. */
  readonly lines: readonly string[];
  /** Why the compute can't run it; the server may. */
  readonly refused?: OpsCrewError;
}

/** Nothing says how long a run takes, so its price is a guess that the design names. */
const JOB_RUN_SECONDS = 60;

/** Names the workers that get less time to stop than the plan gives them. */
function stopLines(workers: readonly Worker[], { name, stopSeconds }: Place): string[] {
  const short = workers.filter(
    (one) => stopSeconds !== undefined && one.stopGraceSeconds > stopSeconds,
  );
  if (short.length === 0) return [];
  const asked = short.map((one) => `${one.name} (${one.stopGraceSeconds} seconds in the plan)`);
  return [
    `${name} gives a worker ${stopSeconds} seconds to finish when it stops, and no more: ${listText(asked)}. A job that takes longer is cut off, so make its work safe to repeat.`,
  ];
}

export function processLoad(
  processes: Pick<CloudProcesses, "runs">,
  appMemoryMb: number,
  place: Place,
  region?: string,
): ProcessLoad {
  const workers = processes.runs.workers.filter(({ enabled }) => enabled);
  const jobs = processes.runs.cron
    .filter(({ enabled }) => enabled)
    .map((job) => ({
      ...job,
      memoryMb:
        cronMemoryMb({ app: { memoryMb: appMemoryMb }, processes: { cron: [job] } }) ?? appMemoryMb,
    }));
  const names = [...workers, ...jobs].map(({ name }) => name);
  try {
    if (jobs.length > 0 && region !== undefined && place.noSchedules?.includes(region)) {
      const them = listText(jobs.map(({ name }) => name));
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${place.cloud} can't start ${them} on ${place.name} in ${region}: it has no scheduler in that region.`,
        {
          hint: `Choose another region with \`opscrew interview\`, or run the app on a server there, which starts its jobs itself: \`opscrew design --set compute=${serverOf(place.compute)}\`. To go on without ${jobs.length === 1 ? "it" : "them"}, set \`enabled: false\` for ${jobs.length === 1 ? "it" : "each"} in opscrew/plan.yaml (processes.cron), or in opscrew/declared.yaml if it is written there.`,
        },
      );
    }
    for (const job of jobs) cloudJobSchedule(job, place.compute);
    const large = [...workers, ...jobs].find(({ memoryMb }) => memoryMb > place.mostMemoryMb);
    if (large !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${large.name} gets ${large.memoryMb} MB of memory, and ${place.name} gives a container at most ${place.mostMemoryMb} MB.`,
        {
          hint: `Give it less in opscrew/plan.yaml, or run the app on a server: \`opscrew design --set compute=${serverOf(place.compute)}\`.`,
        },
      );
    }
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    return { place, flags: [], names, lines: [], refused: error };
  }
  const config = place.config({
    copies: workers.flatMap(({ count, memoryMb }) => Array.from({ length: count }, () => memoryMb)),
    jobs: jobs.map((job) => ({
      memoryMb: job.memoryMb,
      seconds: Math.min(jobLimitSeconds(job), JOB_RUN_SECONDS) * runsPerMonth(readSchedule(job)),
    })),
  });
  const limits = jobs.map(
    (job) => `${job.name} after ${durationText(jobLimitSeconds(job) * 1000)}`,
  );
  return {
    place,
    flags: Object.entries(config).map(([name, value]) => `compute.${name}=${value}`),
    names,
    lines: [
      ...stopLines(workers, place),
      ...(jobs.length === 0
        ? []
        : [
            `${place.cloud} stops a run of a scheduled job when the next one is due: ${listText(limits)}. A server lets the run finish and skips the next one instead. ${place.bills}`,
          ]),
    ],
  };
}

interface Plugin<T> {
  readonly applyOverrides: (
    input: Pick<
      Parameters<NonNullable<ManagedCloudProviderDefinition["applyOverrides"]>>[0],
      "target" | "setFlags"
    >,
  ) => { readonly target: unknown };
  /** The plugin's target, checked. */
  readonly parse: (target: unknown) => T;
}

/** `target` on the load's compute with the price of what runs beside the app; any other as it is. */
export function withProcessPrice<T extends AzureTarget | GcpTarget>(
  { applyOverrides, parse }: Plugin<T>,
  target: T,
  { flags, place }: ProcessLoad,
): T {
  if (target.compute !== place.compute || flags.length === 0) return target;
  return parse(applyOverrides({ target, setFlags: flags }).target);
}

/**
 * The lean design of an app with workers or scheduled jobs (plan decision 2): on `server`, which is
 * large enough for them, or on the load's compute when that costs less. Each names the other's price.
 */
export function cheaperOf<T extends AzureTarget | GcpTarget>(
  plugin: Plugin<T>,
  { designed, server, load }: { designed: T; server: T; load: ProcessLoad },
): T {
  const { place } = load;
  if (load.refused !== undefined) return server;
  const moved = plugin.applyOverrides({
    target: designed,
    setFlags: designed.compute === place.compute ? [] : [`compute=${place.compute}`],
  });
  const apps = withProcessPrice(plugin, plugin.parse(moved.target), load);
  const [onServer, onApps] = [server.components.compute, apps.components.compute];
  if (onServer === undefined || onApps === undefined) return server;
  const them = listText(load.names);
  const cheaper = onApps.monthlyCostUsd < onServer.monthlyCostUsd;
  const [target, compute, other, why, whyNot] = cheaper
    ? ([
        apps,
        onApps,
        onServer,
        `${place.name}, which also runs ${them} beside the app: for this app it costs less than a server large enough for all of them. The app sleeps while nobody visits it.`,
        "A server large enough for all of them costs more for this app.",
      ] as const)
    : ([
        server,
        onServer,
        onApps,
        onServer.why,
        `It also runs ${them}, and its deploys have no gap, but for this app it costs more.`,
      ] as const);
  return plugin.parse({
    ...target,
    components: {
      ...target.components,
      compute: {
        ...compute,
        why,
        alternatives: [
          ...onServer.alternatives.filter(
            ({ service }) => ![compute.service, other.service].includes(service),
          ),
          { service: other.service, monthlyCostUsd: other.monthlyCostUsd, whyNot },
        ],
      },
    },
  });
}
