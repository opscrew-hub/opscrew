/**
 * The app's workers and scheduled jobs in a managed cloud's design (feature 110): which the app
 * has, whether the server that runs them is large enough, and what its image needs for the jobs.
 */
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import { CADDY_MEMORY_MB, detectStack } from "@opscrew/iac-templates";
import {
  type AwsTarget,
  type AzureTarget,
  type DeclaredApp,
  type DeployPlan,
  type GcpTarget,
  type ProjectFacts,
  type Requirements,
  readSchedule,
  targetArch,
} from "@opscrew/plan-schema";
import { withDeclaredComponents } from "../declared";
import { appMemoryLimits, memoryHeadroom } from "../shared/memory";
import { appBuildOf, chooseBuilder, probeFor, runtimeLanguageOf } from "./builder";
import { designCron, designWorkers, routeJobsOffText, uncallableRouteJobs } from "./components";
import { type CloudCompute, computeRuns } from "./idle-processes";

type Processes = DeployPlan["processes"];

export interface CloudProcesses {
  /** Detected ones and the plan's own, before `opscrew/declared.yaml`. */
  readonly planned: Processes;
  /** With the declared ones, whatever the compute runs. */
  readonly all: Processes;
  /** At least one of them is on. */
  readonly any: boolean;
  /** About workers that aren't in the plan. */
  readonly warnings: string[];
}

/** The app's workers and scheduled jobs, by the same rules as on a server. */
export function designCloudProcesses(input: {
  facts: ProjectFacts;
  requirements: Requirements;
  declared: DeclaredApp | undefined;
  previous: DeployPlan | undefined;
  /** The further app's key. */
  app: string | undefined;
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
  return {
    planned,
    all,
    any: [...all.workers, ...all.cron].some(({ enabled }) => enabled),
    warnings,
  };
}

/**
 * `processes` as far as `compute` runs them, for the plan, and those that are off, so they stay off
 * on another compute.
 * @throws in plain English, naming the job, for a schedule that no server runs.
 */
export function processesOn(compute: CloudCompute, { planned, all }: CloudProcesses): Processes {
  const runs = computeRuns(compute);
  if (runs.cron) for (const job of all.cron) if (job.enabled) readSchedule(job);
  const off = ({ enabled }: { enabled: boolean }) => !enabled;
  return {
    workers: runs.workers ? planned.workers : planned.workers.filter(off),
    cron: runs.cron ? planned.cron : planned.cron.filter(off),
  };
}

/** Names the workers that only `opscrew/plan.yaml` has: one taken out of the declared file runs on. */
export function keptWorkersLines(
  workers: Processes["workers"],
  declared: DeclaredApp | undefined,
): string[] {
  const own = workers.filter(
    ({ name, source, enabled }) =>
      enabled &&
      source === "user" &&
      !declared?.processes?.workers?.some((worker) => worker.name === name),
  );
  if (own.length === 0) return [];
  const one = own.length === 1;
  return [
    `Kept from opscrew/plan.yaml, as only that file names ${one ? "it" : "them"}: the ${one ? "worker" : "workers"} ${listText(own.map(({ name }) => name))}. To stop one, take it out of processes.workers there and run opscrew design again.`,
  ];
}

type CloudTarget = AwsTarget | AzureTarget | GcpTarget;

const gb = (memoryMb: number) => `${memoryMb / 1024} GB`;

/**
 * `target` with a server large enough for the app, its workers and its scheduled jobs: the cheapest
 * that is, unless the size it has is. A size the user chose, and that of a server that runs already,
 * stays: another one restarts the server, so the design only says what to choose. An app without
 * workers and jobs keeps its target as it is.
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
  if (designed === undefined || !processes.any || !computeRuns(input.target.compute).cron) {
    return { target: input.target, lines: [], warnings: [] };
  }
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
  const [app, ...beside] = appMemoryLimits({
    app: { memoryMb: input.previous?.app.memoryMb ?? 512 },
    processes: processes.all,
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
function buildForCron(
  plan: DeployPlan,
  facts: ProjectFacts,
  previous: DeployPlan | undefined,
): DeployPlan["app"]["build"] {
  const earlier = previous?.target.provider === plan.target.provider ? previous : undefined;
  const recorded = plan.app.build ?? earlier?.app.build;
  if (recorded !== undefined) return recorded;
  const choice = chooseBuilder(facts, undefined, targetArch(plan.target));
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
 * `plan` with what its scheduled jobs need, when it has any: {@link buildForCron}, the secret that a
 * job on a route sends, and a new job on a route turned off when the image has no tool to call it.
 */
export function withCronNeeds(
  plan: DeployPlan,
  facts: ProjectFacts,
  previous: DeployPlan | undefined,
): { plan: DeployPlan; warnings: string[] } {
  if (!plan.processes.cron.some(({ enabled }) => enabled)) return { plan, warnings: [] };
  const build = buildForCron(plan, facts, previous);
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
