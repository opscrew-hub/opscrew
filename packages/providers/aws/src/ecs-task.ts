/**
 * The ECS task an app runs (#87): one source for the HCL's `aws_ecs_task_definition` and the
 * revision the deploy workflow registers, which can't read the HCL's back
 * (`ecs:DescribeTaskDefinition` has no resource type, so it can't be scoped to one app).
 */
import type {
  ManagedCloudJob,
  ManagedCloudServerSizes,
  ManagedCloudWorker,
} from "@opscrew/contracts";
import type { AwsComponentDecision, AwsPins, AwsTarget } from "@opscrew/plan-schema";
import { type AwsComputeShape, awsComputeArchitecture } from "./architecture";
import { AwsProviderError } from "./connector";

/** The settings the ECS task definition is made of. */
export interface AwsEcsTaskSettings {
  readonly launchType: "EC2" | "FARGATE";
  /**
   * Fargate: `awsvpc` (each task its own network interface). ECS on EC2: `bridge`, each task on a
   * free host port from the instance's ephemeral range, so the instances need no NAT Gateway to
   * reach ECR (a task in `awsvpc` mode on EC2 gets no public IP) (#87).
   */
  readonly networkMode: "awsvpc" | "bridge";
  /** CPU units (1024 = 1 vCPU). */
  readonly cpu: number;
  readonly memoryMb: number;
  readonly cpuArchitecture: "ARM64" | "X86_64";
  /** The app's container port; `undefined` for a worker app, which serves none. */
  readonly port: number | undefined;
}

/**
 * Whether the target's ECS compute serves web traffic behind an Application Load Balancer
 * (ADR 0040 D7): every ECS web app does; a worker app (`compute.alb = false`) serves no port.
 */
export function ecsWeb(target: AwsTarget): boolean {
  const { compute } = target;
  return (
    (compute === "ecs-fargate" || compute === "ecs-ec2") &&
    target.components.compute?.config.alb !== false
  );
}

/** The app's container port, checked (default 8080). */
export function checkedContainerPort(containerPort: number | undefined): number {
  const port = containerPort ?? 8080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The app's container port ${port} is not a port number (1-65535). Fix app.port in opscrew/plan.yaml and try again.`,
    );
  }
  return port;
}

/** The ECS task settings of an `ecs-fargate` or `ecs-ec2` target. */
export function ecsTaskSettings(
  target: AwsTarget,
  containerPort: number | undefined,
): AwsEcsTaskSettings {
  const cfg = target.components.compute?.config ?? {};
  return {
    launchType: target.compute === "ecs-ec2" ? "EC2" : "FARGATE",
    networkMode: target.compute === "ecs-ec2" ? "bridge" : "awsvpc",
    cpu: typeof cfg.cpu === "number" ? cfg.cpu : 256,
    memoryMb: typeof cfg.memoryMb === "number" ? cfg.memoryMb : 512,
    cpuArchitecture: awsComputeArchitecture(target) === "arm64" ? "ARM64" : "X86_64",
    port: ecsWeb(target) ? checkedContainerPort(containerPort) : undefined,
  };
}

/** The EC2 capacity an `ecs-ec2` target runs on. */
export interface AwsEcsEc2Capacity {
  readonly instanceType: string;
  /** How many instances (and as many tasks) at baseline. */
  readonly instances: number;
  /** Auto Scaling group lower bound (`minCopies` when autoscaling is on, else `instances`). */
  readonly minInstances: number;
  /** Auto Scaling group upper bound (`maxCopies` when autoscaling is on, else `instances`). */
  readonly maxInstances: number;
}

/** Each ECS on EC2 instance's root volume (gp3), the ECS-optimized AMI's own 30 GiB. */
export const ECS_EC2_ROOT_VOLUME_GB = 30;

/**
 * The ec2-compose host's root volume (gp3) in GB: the design's `volumeGb`, else 20, room for the
 * app's images (Ubuntu's AMI alone has 8 GiB). Pricing and the HCL both read it (#87).
 */
export function ec2ComposeVolumeGb(target: AwsComputeShape): number {
  const volumeGb = target.components.compute?.config.volumeGb;
  return typeof volumeGb === "number" ? volumeGb : 20;
}

/**
 * The instances an `ecs-ec2` target runs on, from its design config (`instanceType`, default
 * t4g.medium; `desiredCount`, default 2; or `minCopies`..`maxCopies` when autoscaling is enabled):
 * the one source the price and the HCL's Auto Scaling group are made of, so they never differ (#87).
 */
export function ecsEc2Capacity(target: AwsComputeShape): AwsEcsEc2Capacity {
  const cfg = target.components.compute?.config ?? {};
  const instances = typeof cfg.desiredCount === "number" ? cfg.desiredCount : 2;
  const hasRange = typeof cfg.minCopies === "number" && typeof cfg.maxCopies === "number";
  return {
    instanceType: typeof cfg.instanceType === "string" ? cfg.instanceType : "t4g.medium",
    instances,
    minInstances: hasRange ? (cfg.minCopies as number) : instances,
    maxInstances: hasRange ? (cfg.maxCopies as number) : instances,
  };
}

/** What `awsBehindNat` reads: the network's design config and the pins. */
export type AwsNetworkShape = {
  readonly pins?: Pick<AwsPins, "noNat" | "existingVpcId">;
  readonly components: { readonly network?: Pick<AwsComponentDecision, "config"> };
};

/**
 * Whether the app's compute sits in private subnets behind a NAT Gateway (`network.natGateway`,
 * unless `pins.noNat`), with no public IP of its own; else in public subnets with one (ADR 0040
 * D9). The one source the HCL and the price read (#87).
 */
export function awsBehindNat(target: AwsNetworkShape): boolean {
  return target.components.network?.config.natGateway === true && target.pins?.noNat !== true;
}

/**
 * vCPUs and memory (GiB) of the EC2 instance types OpsCrew prices (`AWS_EC2_HOURLY_USD`), from
 * https://aws.amazon.com/ec2/instance-types/t4/ and https://aws.amazon.com/ec2/instance-types/t3/
 * (read 2026-12-03): t4g, t3 and t3a come in the same sizes.
 */
export const AWS_EC2_INSTANCE_SIZES: Readonly<
  Record<string, { readonly vcpus: number; readonly memoryGib: number }>
> = Object.fromEntries(
  ["t4g", "t3", "t3a"].flatMap((family) =>
    (
      [
        ["nano", 2, 0.5],
        ["micro", 2, 1],
        ["small", 2, 2],
        ["medium", 2, 4],
        ["large", 2, 8],
        ["xlarge", 4, 16],
        ["2xlarge", 8, 32],
      ] as const
    ).map(([size, vcpus, memoryGib]) => [`${family}.${size}`, { vcpus, memoryGib }]),
  ),
);

/** The sizes of an `ec2-compose` target's server; undefined on the other computes. */
export function awsServerSizes(target: AwsComputeShape): ManagedCloudServerSizes | undefined {
  if (target.compute !== "ec2-compose") return undefined;
  const { instanceType } = target.components.compute?.config ?? {};
  const current = typeof instanceType === "string" ? instanceType : "t4g.micro";
  const [family] = current.split(".");
  const memoryMb = (name: string) => (AWS_EC2_INSTANCE_SIZES[name]?.memoryGib ?? 0) * 1024;
  return {
    setting: "compute.instanceType",
    current,
    ...(memoryMb(current) === 0 ? {} : { currentMemoryMb: memoryMb(current) }),
    // Of the same family, so the image's architecture stays; nano has too little for any app.
    sizes: ["micro", "small", "medium", "large", "xlarge", "2xlarge"].flatMap((size) => {
      const name = `${family}.${size}`;
      return memoryMb(name) === 0 ? [] : [{ name, memoryMb: memoryMb(name) }];
    }),
  };
}

/**
 * The memory (MiB) ECS places tasks in on an instance of `memoryGib`: less than installed, since
 * the kernel and the OS keep some. AWS's example
 * (https://docs.aws.amazon.com/AmazonECS/latest/developerguide/memory-management.html): an
 * m4.large's 8 GiB (8192 MiB) registers 7985 MiB, 2.5% less, and tasks that take all of it
 * contend with critical system processes. OpsCrew counts 10% less, at least 256 MiB: that loss
 * and room for the OS and the ECS agent.
 */
function ecsAvailableMemoryMib(memoryGib: number): number {
  const mib = memoryGib * 1024;
  return mib - Math.max(256, Math.ceil(mib * 0.1));
}

/**
 * Refuses an `ecs-ec2` task size two copies of which don't fit one instance (#87). A rolling
 * deploy (minimum 100%, maximum 200%) starts each new copy beside the old one, and the instance
 * refresh that brings a new AMI moves one instance's tasks onto another, so each instance must
 * hold two copies of what it runs: its web task (there are as many as instances) and its share of
 * the worker tasks, which ECS spreads across the instances' zones; the largest worker copies count
 * as that share. Workers run at the web task's CPU (`compute.cpu`).
 *
 * `workerCopiesMb`: each worker copy's memory, one entry per copy (render knows the workers);
 * absent, design's (`ecsWorkerCopiesMb`). `jobsMb`: each scheduled job's memory, by the same rule;
 * an instance also has room for one run of the largest. An instance type of unknown size is not
 * checked: its price already says OpsCrew doesn't know it.
 */
export function checkEcsEc2Fit(
  target: AwsComputeShape,
  workerCopiesMb?: readonly number[],
  jobsMb: readonly number[] = ecsJobs(target).map((job) => job.memoryMb),
): void {
  if (target.compute !== "ecs-ec2") return;
  const { instanceType, minInstances: instances } = ecsEc2Capacity(target);
  const size = AWS_EC2_INSTANCE_SIZES[instanceType];
  if (size === undefined || instances < 1) return;
  const cfg = target.components.compute?.config ?? {};
  const cpu = typeof cfg.cpu === "number" ? cfg.cpu : 256;
  const memoryMb = typeof cfg.memoryMb === "number" ? cfg.memoryMb : 512;
  const copiesMb = workerCopiesMb ?? ecsWorkerCopiesMb(target);
  const workersEach = Math.ceil(copiesMb.length / instances);
  const share = [...copiesMb]
    .sort((a, b) => b - a)
    .slice(0, workersEach)
    .reduce((sum, mb) => sum + mb, 0);
  const jobMb = Math.max(0, ...jobsMb);
  const job = jobMb > 0 ? 1 : 0;
  const needMb = 2 * (memoryMb + share) + jobMb;
  const needCpu = (2 * (1 + workersEach) + job) * cpu;
  // ECS registers 1,024 CPU units per vCPU
  // (https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html).
  const holds = (s: { readonly vcpus: number; readonly memoryGib: number }) =>
    needMb <= ecsAvailableMemoryMib(s.memoryGib) && needCpu <= s.vcpus * 1024;
  if (holds(size)) return;

  const available = ecsAvailableMemoryMib(size.memoryGib);
  const units = size.vcpus * 1024;
  const family = instanceType.split(".")[0];
  const larger = Object.entries(AWS_EC2_INSTANCE_SIZES)
    .filter(([type, s]) => type.split(".")[0] === family && holds(s))
    .sort(([, a], [, b]) => a.memoryGib - b.memoryGib || a.vcpus - b.vcpus)[0]?.[0];
  const also = job === 0 ? "" : `, and one run of a scheduled job (${jobMb} MB)`;
  const tasks =
    workersEach === 0
      ? `one task per instance, ${cpu} CPU units and ${memoryMb} MB`
      : `the web and ${workersEach} worker task${workersEach === 1 ? "" : "s"} per instance, ${cpu} CPU units each and ${memoryMb + share} MB in all`;
  const webMaxMb = Math.floor((available - jobMb) / 2 - share);
  const options = [
    ...(needMb > available && webMaxMb >= 128
      ? [`set compute.memoryMb to at most ${webMaxMb}`]
      : []),
    ...(needMb > available && workersEach > 0
      ? ["lower the workers' memoryMb in processes.workers"]
      : []),
    ...(needCpu > units
      ? [`set compute.cpu to at most ${Math.floor(units / (2 * (1 + workersEach) + job))}`]
      : []),
    ...(larger === undefined
      ? []
      : [`pick a larger instance type (--set compute.instanceType=${larger})`]),
    ...(workersEach > 0 ? ["run more instances (--set compute.desiredCount=<n>)"] : []),
  ];
  throw new AwsProviderError(
    "INVALID_INPUT",
    `Two copies of the ECS tasks (${tasks})${also} need ${needMb} MB and ${needCpu} CPU units on one ${instanceType}, which gives ECS about ${available} MB and ${units} CPU units. A rolling deploy starts each new copy beside the old one, so it could never place them. To fix it, ${options.slice(0, -1).join(", ")}${options.length > 1 ? `, or ${options.at(-1)}` : options[0]}.`,
  );
}

/** `from` to `to` MiB in steps of `step`. */
function mibRange(from: number, to: number, step: number): number[] {
  return Array.from({ length: (to - from) / step + 1 }, (_, i) => from + i * step);
}

/**
 * Fargate's Linux task sizes, up to 16 vCPU: each CPU value and the memory (MiB) it takes, from
 * https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html#fargate-tasks-size
 * (read 2026-12-03).
 */
const FARGATE_TASK_SIZES: ReadonlyArray<readonly [cpu: number, memoryMb: readonly number[]]> = [
  [256, [512, 1024, 2048]],
  [512, mibRange(1024, 4096, 1024)],
  [1024, mibRange(2048, 8192, 1024)],
  [2048, mibRange(4096, 16384, 1024)],
  [4096, mibRange(8192, 30720, 1024)],
  [8192, mibRange(16384, 61440, 4096)],
  [16384, mibRange(32768, 122880, 8192)],
];

/**
 * The smallest Fargate size that holds `memoryMb` at `cpu` units or, when that CPU takes too
 * little memory, at the next CPU that takes enough; `undefined` above 120 GB.
 */
export function fargateTaskSize(
  cpu: number,
  memoryMb: number,
): { readonly cpu: number; readonly memoryMb: number } | undefined {
  for (const [size, memories] of FARGATE_TASK_SIZES) {
    const fits = size < cpu ? undefined : memories.find((mb) => mb >= memoryMb);
    if (fits !== undefined) return { cpu: size, memoryMb: fits };
  }
  return undefined;
}

/**
 * Each worker copy's memory, from design's `compute.workerTasks` and `compute.workerMemoryMb` (#87):
 * that memory for every copy when it is a number, one memory per copy when it is a comma list
 * (`768,256`, which the AWS design writes when the plan's workers differ), else the web task's
 * `compute.memoryMb`. The one input the price and the ECS on EC2 fit check read.
 */
export function ecsWorkerCopiesMb(target: AwsComputeShape): number[] {
  const cfg = target.components.compute?.config ?? {};
  const tasks = typeof cfg.workerTasks === "number" ? Math.max(0, cfg.workerTasks) : 0;
  const set = cfg.workerMemoryMb;
  if (typeof set !== "string") {
    const each =
      typeof set === "number" ? set : typeof cfg.memoryMb === "number" ? cfg.memoryMb : 512;
    return Array.from({ length: tasks }, () => each);
  }
  const list = set.split(",").map((mb) => Number(mb.trim()));
  if (list.some((mb) => !Number.isInteger(mb) || mb < 1) || list.length !== tasks) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `compute.workerMemoryMb lists ${list.length} worker copies (${set}), and compute.workerTasks is ${tasks}: they must agree, a whole number of MB for each copy. Run opscrew design again, which writes both from processes.workers in opscrew/plan.yaml.`,
    );
  }
  return list;
}

/**
 * The app's scheduled jobs as design prices them, from `compute.jobMemoryMb` and
 * `compute.jobSeconds`: each job's memory, and the seconds that its runs take a month.
 */
export function ecsJobs(target: AwsComputeShape): { memoryMb: number; seconds: number }[] {
  const { jobMemoryMb, jobSeconds } = target.components.compute?.config ?? {};
  const list = (value: unknown) =>
    value === undefined
      ? []
      : String(value)
          .split(",")
          .map((one) => Number(one.trim()));
  const [memories, seconds] = [list(jobMemoryMb), list(jobSeconds)];
  const whole = [...memories, ...seconds].every((one) => Number.isInteger(one) && one > 0);
  if (!whole || memories.length !== seconds.length) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `compute.jobMemoryMb (${jobMemoryMb}) and compute.jobSeconds (${jobSeconds}) must each have a whole number above 0 for every scheduled job. Run opscrew design again, which writes both from processes.cron in opscrew/plan.yaml.`,
    );
  }
  return memories.map((memoryMb, at) => ({ memoryMb, seconds: seconds[at] ?? 0 }));
}

/**
 * Between the app's name and a job's in its task definition's family. No worker's family has it: a
 * worker's name has no `_`.
 */
export const AWS_JOB_FAMILY = "_job_";

/** The settings of the task that runs the scheduled `job` once, sized as a worker's. */
export const ecsJobTaskSettings = (
  task: AwsEcsTaskSettings,
  { name, memoryMb }: Pick<ManagedCloudJob, "name" | "memoryMb">,
): AwsEcsTaskSettings => sizedTask(task, memoryMb, `scheduled job ${name}`, "app.memoryMb");

/**
 * A worker's task settings (#87): the web task's, with no port and the worker's own memory when it
 * has one. On EC2 that memory as it is; on Fargate the smallest size AWS allows that holds it, at
 * the web task's CPU or, when that CPU takes too little memory, the next CPU that takes enough.
 */
export function ecsWorkerTaskSettings(
  task: AwsEcsTaskSettings,
  worker: ManagedCloudWorker,
): AwsEcsTaskSettings {
  return sizedTask(
    task,
    worker.memoryMb,
    `worker ${worker.name}`,
    "its memoryMb in processes.workers",
  );
}

function sizedTask(
  task: AwsEcsTaskSettings,
  wanted: number | undefined,
  what: string,
  setting: string,
): AwsEcsTaskSettings {
  const base = { ...task, port: undefined };
  if (wanted === undefined) return base;
  if (task.launchType === "EC2") return { ...base, memoryMb: wanted };
  const size = fargateTaskSize(task.cpu, wanted);
  if (size !== undefined) return { ...base, ...size };
  throw new AwsProviderError(
    "INVALID_INPUT",
    `The ${what} asks for ${wanted} MB, more than OpsCrew runs a Fargate task with (120 GB at 16 vCPU). Lower ${setting} of opscrew/plan.yaml, or run it on ECS on EC2 (--set compute.service=ecs-ec2).`,
  );
}

/**
 * On Fargate ECS waits at most 120 seconds for a container to stop after SIGTERM before it kills
 * it, 30 by default (`stopTimeout`, task_definition_parameters.html for Fargate), so a longer
 * stop grace is cut to 120 there. AWS documents no such maximum on EC2.
 */
const FARGATE_MAX_STOP_TIMEOUT_SECONDS = 120;

/**
 * The seconds ECS gives a stopping worker copy to finish its job (`stopTimeout`) (#87): its stop
 * grace, 30 without one, at most 120 on Fargate.
 */
export function ecsWorkerStopTimeout(task: AwsEcsTaskSettings, worker: ManagedCloudWorker): number {
  const seconds = worker.stopGraceSeconds ?? 30;
  return task.launchType === "FARGATE"
    ? Math.min(seconds, FARGATE_MAX_STOP_TIMEOUT_SECONDS)
    : seconds;
}

/**
 * The seconds ECS gives the stopping web container to finish its requests (`stopTimeout`): the
 * plan's stop grace, at most 120 on Fargate; undefined without one (ECS's default, 30).
 */
export function ecsWebStopTimeout(
  task: AwsEcsTaskSettings,
  stopGraceSeconds: number | undefined,
): number | undefined {
  if (stopGraceSeconds === undefined) return undefined;
  if (!Number.isInteger(stopGraceSeconds) || stopGraceSeconds < 1) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The app's stop grace is ${stopGraceSeconds} seconds, and it must be a whole number above 0. Run opscrew design again, which sets it.`,
    );
  }
  return task.launchType === "FARGATE"
    ? Math.min(stopGraceSeconds, FARGATE_MAX_STOP_TIMEOUT_SECONDS)
    : stopGraceSeconds;
}

/** The computes whose containers take the app's plain environment variables. */
const ENVIRONMENT_COMPUTES: readonly string[] = ["ecs-fargate", "ecs-ec2"];

/** A name a shell and ECS take for an environment variable. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The app's plain environment variables (the contract's `appEnv`), checked: names a shell
 * takes, none of the app's secrets (a secret never goes in as a plain value), single-line values,
 * and only on ECS, whose containers take them. Sorted by name, so the task definition is stable.
 */
export function checkedEnvironment(
  target: Pick<AwsTarget, "compute">,
  environment: Readonly<Record<string, string>> | undefined,
  secretNames: readonly string[] | undefined,
): [name: string, value: string][] {
  const entries = Object.entries(environment ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) return [];
  const names = entries.map(([name]) => name).join(", ");
  if (!ENVIRONMENT_COMPUTES.includes(target.compute)) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `OpsCrew passes plain environment variables (${names}) to the app only on ECS, not on ${target.compute}. Move the app to ECS Fargate (--set compute.service=ecs-fargate) and run opscrew design again.`,
    );
  }
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The environment variable name "${name}" can't name a variable: use letters, digits and underscores, not starting with a digit. Fix app.env in opscrew/plan.yaml and try again.`,
      );
    }
    if (secretNames?.includes(name) === true) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `${name} is one of the app's secrets, so it can't also go in as a plain environment variable, where its value would be in the task definition. Run opscrew design again, which keeps secrets apart.`,
      );
    }
    if (/[\r\n\0]/.test(value)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The value of ${name} must be a single line. Fix it in opscrew/plan.yaml and try again.`,
      );
    }
  }
  return entries;
}

/** A worker's name: an ECS service and task definition family suffix, and an HCL map key. */
const WORKER_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * The app's workers (the contract's `ManagedCloudWorker`), checked (#87): names ECS and HCL take,
 * each once, 1-10 copies as the plan allows, and a one-line command.
 */
export function checkedWorkers(
  workers: readonly ManagedCloudWorker[] | undefined,
): readonly ManagedCloudWorker[] {
  const fix = "Fix processes.workers in opscrew/plan.yaml and try again.";
  const seen = new Set<string>();
  for (const worker of workers ?? []) {
    if (!WORKER_NAME.test(worker.name)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The worker name "${worker.name}" can't name an ECS service: it must start with a lower-case letter and hold at most 63 lower-case letters, digits or hyphens. ${fix}`,
      );
    }
    if (seen.has(worker.name)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The worker ${worker.name} is listed more than once. ${fix}`,
      );
    }
    seen.add(worker.name);
    if (!Number.isInteger(worker.count) || worker.count < 1 || worker.count > 10) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The worker ${worker.name} has ${worker.count} copies, and a worker runs 1 to 10. ${fix}`,
      );
    }
    if (!/^[^\r\n\0]*\S[^\r\n\0]*$/.test(worker.command)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The worker ${worker.name}'s command must be one shell command on a single line. ${fix}`,
      );
    }
    // A shell that sends its only command to the background ends at once, and so does the task.
    if (/(?:^|[^&])&[ \t]*$/.test(worker.command)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The worker ${worker.name}'s command ends in &, which starts it in the background: its container's shell would end at once, and ECS would start it again and again. Remove the & at the end of its command in processes.workers of opscrew/plan.yaml, and try again.`,
      );
    }
    for (const [field, value] of [
      ["memoryMb", worker.memoryMb],
      ["stopGraceSeconds", worker.stopGraceSeconds],
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `The worker ${worker.name}'s ${field} is ${value}, and it must be a whole number above 0. ${fix}`,
        );
      }
    }
  }
  return workers ?? [];
}

/** A word that means nothing to a POSIX shell: no quotes, variables, globs, `~` or operators. */
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** POSIX's special builtins, the builtins scripts use most, and the reserved words. */
const SHELL_WORDS: ReadonlySet<string> = new Set([
  ...[".", ":", "break", "continue", "eval", "exec", "exit", "export", "readonly", "return"],
  ...["set", "shift", "times", "trap", "unset", "source", "cd", "ulimit", "umask", "alias"],
  ...["command", "wait", "read", "!", "{", "}", "if", "then", "else", "elif", "fi", "for"],
  ...["while", "until", "do", "done", "case", "esac", "in"],
]);

/** Leading `VAR=value` assignments whose values need no shell to read, each with its space. */
const PLAIN_ASSIGNMENTS = /^(?:[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_@%+=:,./-]*[ \t]+)*/;

/**
 * `script` started with `exec`, so the command it runs is PID 1 and gets SIGTERM: after its leading
 * plain `VAR=value` assignments, which exec passes to the command. As it is when exec can't run
 * it: a chain or a pipeline (`&&`, `||`, `;`, `|`), whose later commands exec would never reach,
 * or a subshell, a shell builtin, keyword or other assignment first (`(…)`, `cd`, `if`,
 * `A="x y"`; `exec (` is a syntax error in dash, bash and ash). The same rule as iac-templates'
 * `execScript` (OpsCrew's servers), with the same cases tested.
 */
function execScript(script: string): string {
  const trimmed = script.trim();
  if (/&&|[;|]/.test(trimmed)) return trimmed;
  const assignments = PLAIN_ASSIGNMENTS.exec(trimmed)?.[0] ?? "";
  const rest = trimmed.slice(assignments.length);
  const first = rest.split(/[ \t]/, 1)[0] ?? "";
  if (
    first === "" ||
    rest.startsWith("(") ||
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(first) ||
    SHELL_WORDS.has(first)
  ) {
    return trimmed;
  }
  return `${assignments}exec ${rest}`;
}

/**
 * How ECS starts a worker's command (#87), as OpsCrew's servers start one (iac-templates'
 * `oneOffStart`): plain words in exec form, so the image's own ENTRYPOINT gets them (in an image
 * with no shell too); anything a shell must read (`&&`, `$VAR`, quotes, a leading `VAR=value`, a
 * builtin) through `sh -c`, with `exec` where exec can run it (`execScript`), so the worker is
 * PID 1 and gets ECS's SIGTERM.
 */
export function ecsWorkerCommand(command: string): string[] {
  const words = command.trim().split(/[ \t]+/);
  const first = words[0] ?? "";
  const plain =
    words.every((word) => PLAIN_WORD.test(word)) && !first.includes("=") && !SHELL_WORDS.has(first);
  return plain ? words : ["sh", "-c", execScript(command)];
}

/** How a rendering names the values the container takes from elsewhere. */
export interface EcsContainerRefs<T> {
  readonly image: T;
  readonly logGroup: T;
  readonly region: T;
  /** The `valueFrom` of the secret `name` (an SSM parameter or a Secrets Manager JSON key). */
  readonly secretValueFrom: (name: string) => T;
}

/** A container definition value: a literal, or a reference `T` the rendering fills in. */
export type EcsContainerValue<T> =
  | string
  | number
  | boolean
  | T
  | readonly EcsContainerValue<T>[]
  | { readonly [key: string]: EcsContainerValue<T> };

/**
 * The app's container, in ECS's container definition shape: the one source of the HCL's
 * `container_definitions` and of the task definition the deploy workflow registers, so the two
 * never differ (#87). Each secret becomes an environment variable ECS reads at task start with the
 * execution role, by reference only: no value is ever in the task definition. `command`: the HCL
 * placeholder's, or a worker's in the deploy; the web task's deploy runs the image's own (#87).
 * `name`: the container's and its log streams' prefix, `app` for the web task, else a worker's.
 */
export function ecsAppContainer<T>(
  task: AwsEcsTaskSettings,
  refs: EcsContainerRefs<T>,
  secretNames: readonly string[],
  options: {
    readonly command?: readonly string[];
    readonly name?: string | T;
    /** A worker's `ecsWorkerStopTimeout`, or the web task's `ecsWebStopTimeout`. */
    readonly stopTimeout?: number | T;
    /** The app's plain environment variables, from `checkedEnvironment`. */
    readonly environment?: readonly (readonly [name: string, value: string])[];
  } = {},
): { readonly [key: string]: EcsContainerValue<T> } {
  const { command, name = "app", stopTimeout, environment = [] } = options;
  return {
    name,
    image: refs.image,
    essential: true,
    ...(command === undefined ? {} : { command }),
    ...(stopTimeout === undefined ? {} : { stopTimeout }),
    ...(environment.length === 0
      ? {}
      : { environment: environment.map(([key, value]) => ({ name: key, value })) }),
    ...(task.port === undefined
      ? {}
      : { portMappings: [{ containerPort: task.port, protocol: "tcp" }] }),
    ...(secretNames.length === 0
      ? {}
      : {
          secrets: secretNames.map((name) => ({ name, valueFrom: refs.secretValueFrom(name) })),
        }),
    logConfiguration: {
      logDriver: "awslogs",
      options: {
        "awslogs-group": refs.logGroup,
        "awslogs-region": refs.region,
        "awslogs-stream-prefix": name,
      },
    },
  };
}
