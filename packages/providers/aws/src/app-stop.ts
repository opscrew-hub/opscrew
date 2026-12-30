/**
 * Stops the app on AWS and starts it again (features 104 and 110), with no change of the
 * infrastructure. On Amazon ECS each service's count of tasks goes to 0 and back; autoscaling would
 * raise it again, so it is suspended first. A Lambda function may run 0 at a time, and a Lightsail
 * container service is disabled. The scheduled jobs' schedules go off before all of it and on after
 * it, and a run on ECS that is under way is stopped. What the docs say of each is in
 * specs/104-cloud-data/research.md, 9.
 */
import type {
  ManagedAppPart,
  ManagedCloudConnector,
  ManagedRunningApp,
  ManagedStoppedPart,
} from "@opscrew/contracts";
import { AwsProviderError } from "./connector";
import { AWS_JOB_FAMILY } from "./ecs-task";

const ECS = "AmazonEC2ContainerServiceV20141113";
const SCALING = "AnyScaleFrontendService";
/** The most services one `DescribeServices` takes. */
const AT_ONCE = 10;
/** A task gets up to 30 seconds from the load balancer and two minutes to end: 10 minutes at most. */
const POLL_MS = 5_000;
const POLLS = 120;

const SUSPENDED = [
  "DynamicScalingInSuspended",
  "DynamicScalingOutSuspended",
  "ScheduledScalingSuspended",
] as const;

/** What a stop that was cut off can leave of a job whose schedule is off. */
const RUN_LEFT = "a run of it is still under way";

/** The longest a Lambda function may run, in seconds. */
const LAMBDA_LONGEST = 900;
const LIGHTSAIL = "Lightsail_20161128";

/** What a change of a schedule may hold. Without any of it, AWS puts its own default there. */
const SCHEDULE_FIELDS = [
  "ActionAfterCompletion",
  "Description",
  "EndDate",
  "FlexibleTimeWindow",
  "GroupName",
  "KmsKeyArn",
  "ScheduleExpression",
  "ScheduleExpressionTimezone",
  "StartDate",
  "Target",
] as const;

export interface RestCall {
  readonly service: "dlm" | "lambda" | "scheduler" | "ses";
  readonly method?: "GET" | "PUT" | "DELETE";
  readonly region: string;
  readonly path: string;
  /** The API's name of the call, for messages. */
  readonly action: string;
  readonly payload?: Record<string, unknown>;
}

interface JsonCall {
  readonly service: string;
  readonly region: string;
  readonly target: string;
  readonly payload: Record<string, unknown>;
}

interface Tools {
  /** `undefined` when AWS doesn't have what the call is about. */
  readonly rest: (input: RestCall) => Promise<Record<string, unknown> | undefined>;
  readonly call: {
    (input: JsonCall & { missing: string }): Promise<Record<string, unknown> | undefined>;
    (input: JsonCall): Promise<Record<string, unknown>>;
  };
  readonly sleep: (ms: number) => Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);
const count = (value: unknown) => (typeof value === "number" ? value : 0);

const nameOf = ({ appName, environment }: ManagedRunningApp) => `opscrew-${appName}-${environment}`;

/** A compute that runs the web process alone, without workers of its own. */
interface Single {
  /** Whether the app is there; what it had, unless it is stopped already. */
  read(): Promise<{ there: boolean; ran?: ManagedStoppedPart }>;
  stop(): Promise<void>;
  /** Waits until nothing of it runs. */
  ended(): Promise<void>;
  start(web: ManagedStoppedPart): Promise<void>;
  /** The version it has. */
  version(): Promise<string>;
}

function lambdaOf({ rest, sleep }: Tools, app: ManagedRunningApp): Single {
  const { region } = app;
  const functions = `functions/${nameOf(app)}`;
  const lambda = (input: Omit<RestCall, "service" | "region">) =>
    rest({ service: "lambda", region, ...input });
  const limit = `/2017-10-31/${functions}/concurrency`;
  const put = async (count: number) => {
    await lambda({
      method: "PUT",
      path: limit,
      action: "PutFunctionConcurrency",
      payload: { ReservedConcurrentExecutions: count },
    });
  };
  return {
    read: async () => {
      const was = await lambda({
        path: `/2019-09-30/${functions}/concurrency`,
        action: "GetFunctionConcurrency",
      });
      const reserved = was?.ReservedConcurrentExecutions;
      if (reserved === 0 || was === undefined) return { there: was !== undefined };
      const ran: ManagedStoppedPart = typeof reserved === "number" ? { reserved } : {};
      return { there: true, ran };
    },
    stop: () => put(0),
    // Lambda says of no call when it ends, only that none outlasts the function's timeout.
    ended: async () => {
      const settings = await lambda({
        path: `/2015-03-31/${functions}/configuration`,
        action: "GetFunctionConfiguration",
      });
      await sleep((count(settings?.Timeout) || LAMBDA_LONGEST) * 1000);
    },
    start: async ({ reserved }) => {
      if (typeof reserved === "number") return put(reserved);
      await lambda({
        method: "DELETE",
        path: limit,
        action: "DeleteFunctionConcurrency",
      });
    },
    version: async () => {
      const settings = await lambda({
        path: `/2015-03-31/${functions}/configuration`,
        action: "GetFunctionConfiguration",
      });
      return String(settings?.CodeSha256 ?? "");
    },
  };
}

function lightsailOf({ call, sleep }: Tools, app: ManagedRunningApp): Single {
  const serviceName = nameOf(app);
  const lightsail = (action: string, payload: Record<string, unknown>) =>
    call({
      service: "lightsail",
      region: app.region,
      target: `${LIGHTSAIL}.${action}`,
      payload: { serviceName, ...payload },
      missing: "NotFoundException",
    });
  const disable = async (isDisabled: boolean) => {
    await lightsail("UpdateContainerService", { isDisabled });
  };
  const service = async () =>
    records((await lightsail("GetContainerServices", {}))?.containerServices)[0];
  return {
    read: async () => {
      const found = await service();
      if (found === undefined) return { there: false };
      return found.isDisabled === true ? { there: true } : { there: true, ran: {} };
    },
    stop: () => disable(true),
    ended: async () => {
      for (let poll = 0; ; poll++) {
        const state = (await service())?.state;
        if (state === undefined || state === "DISABLED") return;
        if (poll >= POLLS) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `Lightsail doesn't say that ${serviceName} is disabled (${String(state)}), 10 minutes after OpsCrew stopped it.`,
            { hint: "Look at the service in the Lightsail console, then run the command again." },
          );
        }
        await sleep(POLL_MS);
      }
    },
    start: () => disable(false),
    version: async () => {
      const current = (await service())?.currentDeployment;
      return String((isRecord(current) ? current.version : undefined) ?? "");
    },
  };
}

const singleOf = (tools: Tools, app: ManagedRunningApp): Single | undefined =>
  app.computeKind === "lambda-web"
    ? lambdaOf(tools, app)
    : app.computeKind === "lightsail-containers"
      ? lightsailOf(tools, app)
      : undefined;

/** The calls for the services of `app`. */
function servicesOf({ call }: Tools, app: ManagedRunningApp) {
  if (app.computeKind !== "ecs-fargate" && app.computeKind !== "ecs-ec2") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `OpsCrew can't stop or start an app on ${app.computeKind ?? "an unknown compute"} at AWS, only one on ECS, Lambda or Lightsail.`,
    );
  }
  const { region } = app;
  const cluster = nameOf(app);
  const scaled = {
    ServiceNamespace: "ecs",
    ScalableDimension: "ecs:service:DesiredCount",
  };
  const resource = `service/${cluster}/${cluster}`;
  const scaling = (action: string, payload: Record<string, unknown>) =>
    call({
      service: "application-autoscaling",
      region,
      target: `${SCALING}.${action}`,
      payload: { ...scaled, ...payload },
    });
  return {
    web: cluster,
    worker: (name: string) => `${cluster}-${name}`,
    /** The services of `names` that are there. */
    read: async (names: readonly string[]) => {
      const found: Record<string, unknown>[] = [];
      for (let at = 0; at < names.length; at += AT_ONCE) {
        const { services, failures } = await call({
          service: "ecs",
          region,
          target: `${ECS}.DescribeServices`,
          payload: { cluster, services: names.slice(at, at + AT_ONCE) },
        });
        const failed = records(failures).find(({ reason }) => reason !== "MISSING");
        if (failed !== undefined) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `Amazon ECS didn't show the app's services (${String(failed.reason)}).`,
          );
        }
        found.push(...records(services).filter(({ status }) => status !== "INACTIVE"));
      }
      return found;
    },
    setCount: (service: string, desiredCount: number) =>
      call({
        service: "ecs",
        region,
        target: `${ECS}.UpdateService`,
        payload: { cluster, service, desiredCount },
      }),
    /** What of the web service's autoscaling is suspended; `undefined` without autoscaling. */
    suspended: async () => {
      const { ScalableTargets } = await scaling("DescribeScalableTargets", {
        ResourceIds: [resource],
      });
      const [target] = records(ScalableTargets);
      if (target === undefined) return undefined;
      const state = isRecord(target.SuspendedState) ? target.SuspendedState : {};
      return Object.fromEntries(SUSPENDED.map((name) => [name, state[name] === true]));
    },
    suspend: (state: Record<string, unknown>) =>
      scaling("RegisterScalableTarget", { ResourceId: resource, SuspendedState: state }),
  };
}

/** The schedules of the app's jobs, which are named as in the plan, and the runs of them on ECS. */
function jobsOf({ call, rest }: Tools, app: ManagedRunningApp) {
  const { region, computeKind } = app;
  const group = nameOf(app);
  const at = (name: string) => `/schedules/${encodeURIComponent(name)}`;
  const read = (name: string) =>
    rest({
      service: "scheduler",
      region,
      path: `${at(name)}?groupName=${encodeURIComponent(group)}`,
      action: "GetSchedule",
    });
  const tasks = async (name: string, desiredStatus: "RUNNING" | "STOPPED") => {
    const { taskArns } = await call({
      service: "ecs",
      region,
      target: `${ECS}.ListTasks`,
      payload: { cluster: group, family: `${group}${AWS_JOB_FAMILY}${name}`, desiredStatus },
    });
    return Array.isArray(taskArns) ? taskArns.map(String) : [];
  };
  /** Whether a run that was told to stop hasn't yet: it has up to two minutes, and ECS still shows it. */
  const ending = async (name: string): Promise<boolean> => {
    const told = await tasks(name, "STOPPED");
    for (let from = 0; from < told.length; from += 100) {
      const { tasks: shown } = await call({
        service: "ecs",
        region,
        target: `${ECS}.DescribeTasks`,
        payload: { cluster: group, tasks: told.slice(from, from + 100) },
      });
      if (records(shown).some(({ lastStatus }) => lastStatus !== "STOPPED")) return true;
    }
    return false;
  };
  const onEcs = computeKind?.startsWith("ecs-") === true;
  return {
    read,
    /** Whether a run of the job is under way, as far as AWS says it: of one on Lambda it doesn't. */
    underWay: async (name: string): Promise<boolean> =>
      onEcs && ((await tasks(name, "RUNNING")).length > 0 || (await ending(name))),
    /** Turns the schedule on or off; its times, its target and its rights stay as they are. */
    turn: async (name: string, State: "ENABLED" | "DISABLED") => {
      const timer = await read(name);
      if (timer === undefined) {
        throw new AwsProviderError("PROVIDER_ERROR", `AWS has no schedule for the job ${name}.`, {
          hint: "Run `opscrew provision`: it makes the schedule again.",
        });
      }
      if (timer.State === State) return;
      const kept = SCHEDULE_FIELDS.flatMap((field) =>
        timer[field] === undefined ? [] : [[field, timer[field]]],
      );
      await rest({
        service: "scheduler",
        method: "PUT",
        region,
        path: at(name),
        action: "UpdateSchedule",
        payload: { ...Object.fromEntries(kept), State },
      });
    },
    /** Stops each run of the job, and says whether one still runs. */
    end: async (name: string): Promise<boolean> => {
      if (!onEcs) return false;
      const run = await tasks(name, "RUNNING");
      for (const task of run) {
        await call({
          service: "ecs",
          region,
          target: `${ECS}.StopTask`,
          payload: { cluster: group, task, reason: "opscrew stop" },
        });
      }
      return run.length > 0 || ending(name);
    },
  };
}

/** Turns the jobs' schedules off, the first thing of a stop. */
async function stopSchedules(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0],
) {
  const jobs = jobsOf(tools, input);
  const on: string[] = [];
  for (const name of input.jobs ?? []) {
    const state = (await jobs.read(name))?.State;
    if (state !== undefined && state !== "DISABLED") on.push(name);
  }
  return {
    ran: on.length === 0 ? {} : { jobs: Object.fromEntries(on.map((name) => [name, {}])) },
    off: async () => {
      for (const name of on) await jobs.turn(name, "DISABLED");
    },
    /** The jobs of which a run is still under way. */
    left: async () => {
      const left: string[] = [];
      for (const name of input.jobs ?? []) if (await jobs.end(name)) left.push(name);
      return left;
    },
  };
}

/** The connector's `stopApp`. */
export async function stopAwsApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0],
): Promise<void> {
  const single = singleOf(tools, input);
  const jobs = await stopSchedules(tools, input);
  if (single !== undefined) {
    const { there, ran } = input.keepWeb === true ? { there: false } : await single.read();
    if (ran !== undefined || jobs.ran.jobs !== undefined) {
      await input.note({ ...(ran === undefined ? {} : { web: ran }), ...jobs.ran });
    }
    await jobs.off();
    if (ran !== undefined) await single.stop();
    // Also after a stop that was cut off while it waited.
    if (there && (ran !== undefined || input.again !== true)) await single.ended();
    return;
  }
  const ecs = servicesOf(tools, input);
  const names = new Map((input.workers ?? []).map((name) => [ecs.worker(name), name]));
  const web = input.keepWeb !== true;
  const all = [...(web ? [ecs.web] : []), ...names.keys()];
  const there = await ecs.read(all);
  const run = there.filter(({ desiredCount }) => count(desiredCount) > 0);
  const webRuns = run.find(({ serviceName }) => serviceName === ecs.web);
  const suspended = webRuns === undefined ? undefined : await ecs.suspended();
  if (run.length > 0 || jobs.ran.jobs !== undefined) {
    const workers = run.flatMap(({ serviceName, desiredCount }) => {
      const name = names.get(String(serviceName));
      return name === undefined ? [] : [[name, { desiredCount: count(desiredCount) }] as const];
    });
    await input.note({
      ...(webRuns === undefined
        ? {}
        : { web: { desiredCount: count(webRuns.desiredCount), ...suspended } }),
      ...(workers.length === 0 ? {} : { workers: Object.fromEntries(workers) }),
      ...jobs.ran,
    });
  }
  await jobs.off();
  // Each change of the scalable target puts the count into its bounds, so this comes first, once.
  if (suspended !== undefined && Object.values(suspended).includes(false)) {
    await ecs.suspend(Object.fromEntries(SUSPENDED.map((name) => [name, true])));
  }
  for (const { serviceName } of run) await ecs.setCount(String(serviceName), 0);
  for (let poll = 0; ; poll++) {
    const left = [
      ...(await ecs.read(all))
        .filter(({ runningCount, pendingCount }) => count(runningCount) + count(pendingCount) > 0)
        .map(({ serviceName }) => String(serviceName)),
      ...(await jobs.left()).map((name) => `the job ${name}`),
    ];
    if (left.length === 0) return;
    if (poll >= POLLS) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `Amazon ECS still runs tasks of ${left.join(" and ")}, 10 minutes after OpsCrew stopped them.`,
        { hint: "Look at the service's tasks in the ECS console, then run the command again." },
      );
    }
    await tools.sleep(POLL_MS);
  }
}

/** The connector's `startApp`. */
export async function startAwsApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["startApp"]>>[0],
): Promise<void> {
  const { web, workers = {} } = input.stopped;
  const jobs = jobsOf(tools, input);
  // A job may call the app, so its times count again last.
  const turnOn = async () => {
    for (const name of Object.keys(input.stopped.jobs ?? {})) await jobs.turn(name, "ENABLED");
  };
  const single = singleOf(tools, input);
  if (single !== undefined) {
    if (web !== undefined) await single.start(web);
    return turnOn();
  }
  const ecs = servicesOf(tools, input);
  const copies = (part: ManagedStoppedPart) => Math.max(1, count(part.desiredCount ?? part.copies));
  for (const [name, part] of Object.entries(workers)) {
    await ecs.setCount(ecs.worker(name), copies(part));
  }
  if (web !== undefined) {
    await ecs.setCount(ecs.web, copies(web));
    const noted = SUSPENDED.some((name) => name in web);
    // Without a note of it, all of the scaling that a stop suspended goes on.
    if (noted || Object.values((await ecs.suspended()) ?? {}).includes(true)) {
      await ecs.suspend(Object.fromEntries(SUSPENDED.map((name) => [name, web[name] === true])));
    }
  }
  await turnOn();
}

/** The connector's `appParts`. */
export async function awsAppParts(
  tools: Tools,
  input: ManagedRunningApp,
): Promise<readonly ManagedAppPart[]> {
  const single = singleOf(tools, input);
  const parts: ManagedAppPart[] = [];
  if (single !== undefined) {
    const { there, ran } = await single.read();
    const state = !there ? "missing" : ran === undefined ? "off" : "on";
    parts.push({ kind: "web", name: "app", state, detail: await single.version() });
  } else {
    const ecs = servicesOf(tools, input);
    const services = [
      { kind: "web" as const, name: "app", id: ecs.web },
      ...(input.workers ?? []).map((name) => ({
        kind: "worker" as const,
        name,
        id: ecs.worker(name),
      })),
    ];
    const found = await ecs.read(services.map(({ id }) => id));
    for (const { id, ...part } of services) {
      const service = found.find(({ serviceName }) => serviceName === id);
      const state =
        service === undefined ? "missing" : count(service.desiredCount) > 0 ? "on" : "off";
      parts.push({ ...part, state, detail: String(service?.taskDefinition ?? "") });
    }
  }
  const jobs = jobsOf(tools, input);
  for (const name of input.jobs ?? []) {
    const timer = await jobs.read(name);
    const state = timer === undefined ? "missing" : timer.State === "DISABLED" ? "off" : "on";
    parts.push({
      kind: "job",
      name,
      state,
      detail: JSON.stringify([timer?.ScheduleExpression, timer?.Target]),
      ...(state === "off" && (await jobs.underWay(name)) ? { left: RUN_LEFT } : {}),
    });
  }
  return parts;
}
