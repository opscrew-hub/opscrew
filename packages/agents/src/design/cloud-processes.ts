/**
 * The app's workers and scheduled jobs in a managed cloud's design (feature 110): which the app
 * has, whether the server that runs them is large enough, and what its image needs for the jobs.
 */
import { join } from "node:path";
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  CADDY_MEMORY_MB,
  callsRoutesWith,
  detectStack,
  supercronicLine,
} from "@opscrew/iac-templates";
import {
  type AwsTarget,
  type AzureTarget,
  cloudSchedule,
  type DeclaredApp,
  type DeployPlan,
  type GcpTarget,
  isManagedCloudTarget,
  type ProjectFacts,
  type Requirements,
  readSchedule,
} from "@opscrew/plan-schema";
import { cloudFacts } from "../clouds/facts";
import { withDeclaredComponents } from "../declared";
import { appMemoryLimits, memoryHeadroom } from "../shared/memory";
import { appBuildOf, chooseBuilder, probeFor, runtimeLanguageOf } from "./builder";
import {
  designCron,
  designWorkers,
  newRouteJobs,
  routeJobsOffText,
  routeJobsWhy,
  uncallableRouteJobs,
} from "./components";
import {
  type CloudCompute,
  computeRuns,
  idleProcesses,
  runsJob,
  schedulerOf,
  serverOf,
} from "./idle-processes";

type Processes = DeployPlan["processes"];

export interface CloudProcesses {
  /** Detected ones and the plan's own, before `opscrew/declared.yaml`. */
  readonly planned: Processes;
  /** With the declared ones, whatever the compute runs. */
  readonly all: Processes;
  /** Those that a server runs: without the new jobs in {@link unable}. */
  readonly runs: Processes;
  /** At least one of those is on. */
  readonly any: boolean;
  /** Why some jobs run on no server either: they call a route, and the image has no tool for it. */
  readonly unable?: string;
  /** Those that are on and that only `opscrew/plan.yaml` has: a compute without them drops them. */
  readonly onlyPlanned: Processes;
  /** What the user changed in `opscrew/plan.yaml` of those that detection finds, in words. */
  readonly changed: Readonly<Record<keyof Processes, readonly string[]>>;
  /** Names those of the previous plan that this one has no more, with why, in sentences. */
  readonly removed: readonly string[];
  /** About workers that aren't in the plan. */
  readonly warnings: string[];
}

/** The copies, memory and time to stop of a detected worker that the user changed. */
function workerChanges(
  now: Processes["workers"][number],
  { count, memoryMb, stopGraceSeconds }: Processes["workers"][number],
): string[] {
  return [
    ...(now.count === count ? [] : [`${now.count} ${now.count === 1 ? "copy" : "copies"}`]),
    ...(now.memoryMb === memoryMb ? [] : [`${now.memoryMb} MB`]),
    ...(now.stopGraceSeconds === stopGraceSeconds
      ? []
      : [`${now.stopGraceSeconds} seconds to stop`]),
  ];
}

/** The app's workers and scheduled jobs, by the same rules as on a server. */
export function designCloudProcesses(input: {
  facts: ProjectFacts;
  requirements: Requirements;
  declared: DeclaredApp | undefined;
  previous: DeployPlan | undefined;
  /** The further app's key. */
  app: string | undefined;
  /** The cloud being designed. */
  cloud: DeployPlan["target"]["provider"];
  /** The design's PHP settings (feature 083): the image then has PHP. */
  php: boolean;
}): CloudProcesses {
  const { facts, previous, declared } = input;
  const { workers, warnings } = designWorkers(input);
  const planned = { workers, cron: designCron(facts, previous) };
  const { processes: all } = withDeclaredComponents(
    { app: { memoryMb: 0 }, processes: planned, services: [] },
    declared === undefined
      ? undefined
      : {
          schemaVersion: declared.schemaVersion,
          ...(declared.processes === undefined ? {} : { processes: declared.processes }),
        },
    facts,
    input.app,
  );
  const build = input.php && facts.docker.dockerfile === undefined ? undefined : imageFor(input);
  const unable =
    (input.php && build === undefined) || callsRoutesWith(build?.probe)
      ? []
      : newRouteJobs(all.cron, previous);
  const runs = {
    workers: all.workers,
    cron: all.cron.filter(({ name }) => !unable.includes(name)),
  };
  const named = (entries: readonly { name: string }[] | undefined, name: string) =>
    entries?.some((entry) => entry.name === name) === true;
  // What detection alone would plan.
  const found = {
    workers: designWorkers({ ...input, previous: undefined }).workers,
    cron: designCron(facts, undefined),
  };
  const changed = {
    workers: workers.flatMap((worker) => {
      const alone = found.workers.find(({ name }) => name === worker.name);
      if (!worker.enabled || worker.source === "user" || alone === undefined) return [];
      if (named(declared?.processes?.workers, worker.name)) return [];
      const changes = workerChanges(worker, alone);
      return changes.length === 0 ? [] : [`${worker.name} (${changes.join(", ")})`];
    }),
    cron: planned.cron.flatMap(({ name, enabled, command, schedule }) => {
      const alone = found.cron.find((job) => command !== undefined && job.command === command);
      if (!enabled || alone === undefined || alone.schedule === schedule) return [];
      return named(declared?.processes?.cron, name) ? [] : [`${name} (${schedule})`];
    }),
  };
  const removed = [
    ...(previous?.processes.workers ?? []).flatMap(({ name }) =>
      named(all.workers, name)
        ? []
        : [
            `This design takes the worker ${name} out of opscrew/plan.yaml: OpsCrew no longer finds it in the app's Procfile or job libraries.`,
          ],
    ),
    ...(previous?.processes.cron ?? []).flatMap(({ name, route }) =>
      route === undefined || all.cron.some((job) => job.route === route)
        ? []
        : [
            `This design takes the cron job ${name} out of opscrew/plan.yaml: it calls ${route}, and vercel.json has no job for that route. To keep it, write it in opscrew/declared.yaml (processes).`,
          ],
    ),
  ];
  return {
    planned,
    all,
    runs,
    any: [...runs.workers, ...runs.cron].some(({ enabled }) => enabled),
    ...(unable.length === 0 ? {} : { unable: routeJobsWhy(unable, build?.builder) }),
    onlyPlanned: {
      workers: workers.filter(
        ({ name, source, enabled }) =>
          enabled && source === "user" && !named(declared?.processes?.workers, name),
      ),
      cron: planned.cron.filter(
        ({ name, enabled, command }) =>
          enabled &&
          command !== undefined &&
          !named(declared?.processes?.cron, name) &&
          !(facts.cronJobs ?? []).some((job) => "command" in job && job.command === command),
      ),
    },
    changed,
    removed,
    warnings,
  };
}

/** What a design warns of on `compute`: what doesn't run there, and what the plan loses there. */
export function processWarnings(
  compute: CloudCompute,
  facts: ProjectFacts,
  { runs, unable, onlyPlanned, changed, removed }: CloudProcesses,
): string[] {
  const can = computeRuns(compute);
  const idle = idleProcesses(compute, facts, runs);
  // Each with its command, which this design's plan no longer has.
  const lost = [
    ...(can.workers ? [] : onlyPlanned.workers.map(({ name, command }) => `${name} (${command})`)),
    ...(can.cron
      ? []
      : onlyPlanned.cron.map(({ name, schedule, command }) => `${name} (${schedule}, ${command})`)),
  ];
  const changes = [...(can.workers ? [] : changed.workers), ...(can.cron ? [] : changed.cron)];
  if (changes.length > 0) lost.push(`your changes to ${listText(changes)}`);
  const one = lost.length === 1 && changes.length === 0;
  const [it, subject] = one ? ["it", "It"] : ["them", "They"];
  return [
    ...removed,
    ...(idle === undefined ? [] : [idle]),
    ...(can.cron || can.routes === true || unable === undefined
      ? []
      : [
          `${unable}, so no compute runs such a job. To run it on a server, give it a command that runs its code in the image instead of the route.`,
        ]),
    ...(lost.length === 0
      ? []
      : [
          `Only opscrew/plan.yaml had ${listText(lost)}, and this design takes ${it} out of it. ${subject} would not come back with another compute: write ${it} in opscrew/declared.yaml (processes) to keep ${it}.`,
        ]),
  ];
}

/**
 * `processes` as far as `compute` runs them, for the plan, and those that are off, so they stay off
 * on another compute.
 * @throws in plain English, naming the job, for a schedule that the server, or the cloud's own
 *   scheduler, can't run at those times.
 */
export function processesOn(compute: CloudCompute, { planned, all }: CloudProcesses): Processes {
  const runs = computeRuns(compute);
  for (const job of all.cron) {
    if (job.enabled && runsJob(compute, job)) cloudJobSchedule(job, compute);
  }
  const off = ({ enabled }: { enabled: boolean }) => !enabled;
  return {
    workers: runs.workers ? planned.workers : planned.workers.filter(off),
    cron: planned.cron.filter((job) => runsJob(compute, job) || off(job)),
  };
}

/**
 * `job`'s schedule in the syntax of what starts it on `compute`: the cloud, or a server's own.
 * @throws OpsCrewError `INVALID_INPUT` naming the job and what to write instead, when the cloud can't
 *   run it at the same times as a server.
 */
export function cloudJobSchedule(
  job: { name: string; schedule: string },
  compute: CloudCompute,
): string {
  const cloud = schedulerOf(compute);
  if (cloud === undefined) {
    readSchedule(job);
    return job.schedule;
  }
  try {
    return cloudSchedule(job, cloud);
  } catch (error) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      error instanceof Error ? error.message : String(error),
      {
        hint: `Change the schedule where the job is declared, or run the app on a server, which starts its jobs itself (\`opscrew design --set compute=${serverOf(compute)}\`).`,
      },
    );
  }
}

/** Names the workers that only `opscrew/plan.yaml` has: one taken out of the declared file runs on. */
export function keptWorkersLines({ onlyPlanned }: Pick<CloudProcesses, "onlyPlanned">): string[] {
  const own = onlyPlanned.workers;
  if (own.length === 0) return [];
  const one = own.length === 1;
  return [
    `Kept from opscrew/plan.yaml, as only that file names ${one ? "it" : "them"}: the ${one ? "worker" : "workers"} ${listText(own.map(({ name }) => name))}. To stop one, take it out of processes.workers there and run opscrew design again.`,
  ];
}

type CloudTarget = AwsTarget | AzureTarget | GcpTarget;

/** As Azure's design says it of every setting that a deployed app keeps. */
const keptSizesText = (setting: string, runs: string, would: string) =>
  `The app keeps what it is deployed with: ${setting}=${runs}. OpsCrew would choose ${setting}=${would} for it now: give one with \`--set\` to change it.`;

const gb = (memoryMb: number) => `${memoryMb / 1024} GB`;

/**
 * `target` with a server large enough for the app, its workers and its scheduled jobs: the cheapest
 * that is, unless the size it has is. A size the user chose, and that of a server that runs already,
 * stays: another one restarts the server, so the design only says what to choose. So does one whose
 * last worker or job is gone. An app that never had any keeps its target as it is.
 */
export function withServerFor(
  plugin: Pick<ManagedCloudProviderDefinition, "serverSizes"> & {
    readonly applyOverrides: NonNullable<ManagedCloudProviderDefinition["applyOverrides"]>;
  },
  input: {
    target: CloudTarget;
    processes: CloudProcesses;
    previous: DeployPlan | undefined;
    /** The `--set` flags in effect. */
    choices?: readonly string[];
    /** The earlier plan's target on this cloud, while an app runs there. */
    deployed?: CloudTarget | undefined;
  },
): { target: unknown; lines: string[]; warnings: string[] } {
  const { processes, choices = [], deployed } = input;
  const designed = plugin.serverSizes?.({ target: input.target });
  const asDesigned = { target: input.target, lines: [], warnings: [] };
  if (designed === undefined || !computeRuns(input.target.compute).cron) return asDesigned;
  const { setting, sizes } = designed;
  const withSize = (size: string) =>
    plugin.applyOverrides({ target: input.target, setFlags: [`${setting}=${size}`] }).target;
  const chosen = choices.some(
    (flag) => flag.split("=")[0]?.trim().replace(".config.", ".") === setting,
  );
  const running =
    !chosen && deployed?.compute === input.target.compute
      ? plugin.serverSizes?.({ target: deployed })
      : undefined;
  const { current, currentMemoryMb } = running ?? designed;
  const target = current === designed.current ? input.target : withSize(current);
  if (!processes.any) {
    // Another option of the user's brings its own sizes. Some clouds' design keeps those that run itself.
    const stays =
      current !== designed.current &&
      deployed?.preset === input.target.preset &&
      !cloudFacts(input.target.provider).keepsOwnSizes;
    return stays
      ? { target, lines: [keptSizesText(setting, current, designed.current)], warnings: [] }
      : asDesigned;
  }
  const [app, ...beside] = appMemoryLimits({
    app: { memoryMb: input.previous?.app.memoryMb ?? 512 },
    processes: processes.runs,
    services: [],
  });
  const limitMb = [app, ...beside].reduce((sum, limit) => sum + (limit?.memoryMb ?? 0), 0);
  const holds = (memoryMb: number) => memoryHeadroom(memoryMb, limitMb, CADDY_MEMORY_MB).fits;
  const names = listText(beside.map(({ name, memoryMb }) => `${name} (${memoryMb} MB)`));
  const line = (size: string, memoryMb: number) =>
    `The server (${size}, ${gb(memoryMb)}) also runs ${names}, at no price of their own.`;
  // One OpsCrew doesn't know was the user's choice.
  if (currentMemoryMb === undefined) return { target, lines: [], warnings: [] };
  if (holds(currentMemoryMb)) {
    return { target, lines: [line(current, currentMemoryMb)], warnings: [] };
  }
  const larger = sizes.find((size) => holds(size.memoryMb));
  if (chosen || running !== undefined || larger === undefined) {
    const why = chosen
      ? "The size is the one you chose."
      : running !== undefined
        ? "The server that runs the app stays as it is, because another size restarts it."
        : "OpsCrew has no larger one.";
    const instead =
      larger === undefined
        ? "Give them less memory, or run fewer copies (processes in opscrew/plan.yaml)."
        : `Choose a larger one with \`opscrew design --set ${setting}=${larger.name}\` (${gb(larger.memoryMb)}).`;
    return {
      target,
      lines: [],
      warnings: [
        `The server (${current}, ${gb(currentMemoryMb)}) has too little memory for the app with ${names}: they can stop when it runs out. ${why} ${instead}`,
      ],
    };
  }
  return {
    target: withSize(larger.name),
    lines: [line(larger.name, larger.memoryMb)],
    warnings: [],
  };
}

/**
 * The plan's `app.build` for an app with scheduled jobs, which a cloud's plan otherwise leaves out:
 * the deploy adds the program that runs the jobs to the image, and a job that calls a route needs a
 * tool in it. The cloud builds from a Dockerfile, so another builder counts as the user's own.
 */
function imageFor({
  facts,
  previous,
  cloud,
}: {
  facts: ProjectFacts;
  previous: DeployPlan | undefined;
  cloud: DeployPlan["target"]["provider"];
}): DeployPlan["app"]["build"] {
  const earlier = previous?.target.provider === cloud ? previous : undefined;
  if (earlier?.app.build !== undefined) return earlier.app.build;
  // The architecture decides nothing here.
  const choice = chooseBuilder(facts, undefined, "amd64");
  if ("refused" in choice || choice.builder === "generated-dockerfile") {
    return "refused" in choice ? undefined : appBuildOf(choice, facts);
  }
  // OpsCrew wrote the Dockerfile itself, before it knew of the jobs: the image has the runtime.
  const ours = earlier?.codeChanges.some(
    ({ kind, path }) => kind === "dockerfile" && path === facts.docker.dockerfile,
  );
  const probe =
    ours === true
      ? probeFor("generated-dockerfile", runtimeLanguageOf(facts), detectStack(facts))
      : "none";
  return appBuildOf({ ...choice, builder: "own-dockerfile", probe }, facts);
}

/**
 * Stops a provision after which no job would start, on any server or in a Portainer: `opscrew adapt`
 * puts the program that starts them into the Dockerfile it writes, but leaves one as it is that it
 * wrote before the app had jobs. Every other image gets the program on top when it is built.
 */
export async function requireCronInImage(root: string, plan: DeployPlan): Promise<void> {
  const { build, dockerfile } = plan.app;
  if (build?.builder !== "generated-dockerfile") return;
  if (!plan.processes.cron.some(({ enabled }) => enabled)) return;
  // A cloud's own scheduler starts the job's command itself.
  if (isManagedCloudTarget(plan.target) && schedulerOf(plan.target.compute) !== undefined) return;
  const text = await readTextIfExists(join(root, dockerfile));
  if (text === undefined || /^[^#\n]*supercronic/m.test(text)) return;
  const wpCron = plan.processes.cron.find(
    ({ enabled, command }) => enabled && command?.includes("wp-cron.php") === true,
  );
  const withoutWpCron =
    wpCron === undefined
      ? ""
      : ` Without ${wpCron.name}, WordPress's scheduled posts and updates don't run either.`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${dockerfile} lacks supercronic, the program that starts the app's cron jobs, so none of them would run. OpsCrew's Dockerfiles for an app with jobs have it, and this one is from before that. Nothing was changed.`,
    {
      hint: `Delete ${dockerfile}, then run \`opscrew analyze\`, \`opscrew design\` and \`opscrew adapt\`: adapt writes the Dockerfile for the plan. Or add this line to its end yourself: ${supercronicLine(plan)}. If the image has it already, from its base image or an install script, add \`RUN supercronic -version\` instead, which proves it at each build. Once the change is merged, run \`opscrew provision\` again. To go on without the jobs, set enabled: false for each in opscrew/plan.yaml (processes.cron).${withoutWpCron}`,
    },
  );
}

/**
 * `plan` with what its scheduled jobs need, when it has any: {@link imageFor}, the secret that a
 * job on a route sends, and a new job on a route turned off when the image has no tool to call it.
 */
export function withCronNeeds(
  plan: DeployPlan,
  facts: ProjectFacts,
  previous: DeployPlan | undefined,
): { plan: DeployPlan; warnings: string[] } {
  if (!plan.processes.cron.some(({ enabled }) => enabled)) return { plan, warnings: [] };
  // Where a function of OpsCrew's calls the routes, the jobs need nothing in the image.
  const called = isManagedCloudTarget(plan.target) && computeRuns(plan.target.compute).routes;
  const build =
    plan.app.build ??
    (called ? undefined : imageFor({ facts, previous, cloud: plan.target.provider }));
  const built = { ...plan, app: { ...plan.app, ...(build === undefined ? {} : { build }) } };
  const off = uncallableRouteJobs(built, previous);
  const cron = built.processes.cron.map((job) =>
    off.includes(job.name) ? { ...job, enabled: false } : job,
  );
  const calls = cron.some((job) => job.enabled && job.route !== undefined);
  const { env } = built.app;
  return {
    plan: {
      ...built,
      app: {
        ...built.app,
        env:
          calls && !env.some(({ name }) => name === "CRON_SECRET")
            ? [...env, { name: "CRON_SECRET", secret: true, source: "generated" }]
            : env,
      },
      processes: { ...built.processes, cron },
    },
    warnings: off.length === 0 ? [] : [routeJobsOffText(off, built)],
  };
}
