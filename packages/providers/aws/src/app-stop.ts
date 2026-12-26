/**
 * Stops the app on AWS and starts it again (feature 104), with no change of the infrastructure. On
 * Amazon ECS each service's count of tasks goes to 0 and back; autoscaling would raise it again, so
 * it is suspended first. A Lambda function may run 0 at a time, and a Lightsail container service is
 * disabled. What the docs say of each is in specs/104-cloud-data/research.md, 9.
 */
import type {
  ManagedCloudConnector,
  ManagedRunningApp,
  ManagedStoppedPart,
} from "@opscrew/contracts";
import { AwsProviderError } from "./connector";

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

/** The longest a Lambda function may run, in seconds. */
const LAMBDA_LONGEST = 900;
const LIGHTSAIL = "Lightsail_20161128";

export interface LambdaCall {
  readonly method: "GET" | "PUT" | "DELETE";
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
  /** `undefined` without the function. */
  readonly lambda: (input: LambdaCall) => Promise<Record<string, unknown> | undefined>;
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
}

function lambdaOf({ lambda, sleep }: Tools, app: ManagedRunningApp): Single {
  const { region } = app;
  const functions = `functions/${nameOf(app)}`;
  const limit = `2017-10-31/${functions}/concurrency`;
  const put = async (count: number) => {
    await lambda({
      method: "PUT",
      region,
      path: limit,
      action: "PutFunctionConcurrency",
      payload: { ReservedConcurrentExecutions: count },
    });
  };
  return {
    read: async () => {
      const was = await lambda({
        method: "GET",
        region,
        path: `2019-09-30/${functions}/concurrency`,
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
        method: "GET",
        region,
        path: `2015-03-31/${functions}/configuration`,
        action: "GetFunctionConfiguration",
      });
      await sleep((count(settings?.Timeout) || LAMBDA_LONGEST) * 1000);
    },
    start: async ({ reserved }) => {
      if (typeof reserved === "number") return put(reserved);
      await lambda({
        method: "DELETE",
        region,
        path: limit,
        action: "DeleteFunctionConcurrency",
      });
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

/** The connector's `stopApp`. */
export async function stopAwsApp(
  tools: Tools,
  input: Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0],
): Promise<void> {
  const single = singleOf(tools, input);
  if (single !== undefined) {
    if (input.keepWeb === true) return;
    const { there, ran } = await single.read();
    if (ran !== undefined) {
      await input.note({ web: ran });
      await single.stop();
    }
    // Also after a stop that was cut off while it waited.
    if (there && (ran !== undefined || input.again !== true)) await single.ended();
    return;
  }
  const ecs = servicesOf(tools, input);
  const names = new Map((input.workers ?? []).map((name) => [ecs.worker(name), name]));
  const web = input.keepWeb !== true;
  const all = [...(web ? [ecs.web] : []), ...names.keys()];
  if (all.length === 0) return;
  const there = await ecs.read(all);
  const run = there.filter(({ desiredCount }) => count(desiredCount) > 0);
  const webRuns = run.find(({ serviceName }) => serviceName === ecs.web);
  const suspended = webRuns === undefined ? undefined : await ecs.suspended();
  if (run.length > 0) {
    const workers = run.flatMap(({ serviceName, desiredCount }) => {
      const name = names.get(String(serviceName));
      return name === undefined ? [] : [[name, { desiredCount: count(desiredCount) }] as const];
    });
    await input.note({
      ...(webRuns === undefined
        ? {}
        : { web: { desiredCount: count(webRuns.desiredCount), ...suspended } }),
      ...(workers.length === 0 ? {} : { workers: Object.fromEntries(workers) }),
    });
  }
  // Each change of the scalable target puts the count into its bounds, so this comes first, once.
  if (suspended !== undefined && Object.values(suspended).includes(false)) {
    await ecs.suspend(Object.fromEntries(SUSPENDED.map((name) => [name, true])));
  }
  for (const { serviceName } of run) await ecs.setCount(String(serviceName), 0);
  for (let poll = 0; ; poll++) {
    const left = (await ecs.read(all)).filter(
      ({ runningCount, pendingCount }) => count(runningCount) + count(pendingCount) > 0,
    );
    if (left.length === 0) return;
    if (poll >= POLLS) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `Amazon ECS still runs tasks of ${left.map(({ serviceName }) => String(serviceName)).join(" and ")}, 10 minutes after OpsCrew stopped them.`,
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
  const single = singleOf(tools, input);
  if (single !== undefined) {
    if (web !== undefined) await single.start(web);
    return;
  }
  const ecs = servicesOf(tools, input);
  const copies = ({ desiredCount }: ManagedStoppedPart) => Math.max(1, count(desiredCount));
  for (const [name, part] of Object.entries(workers)) {
    await ecs.setCount(ecs.worker(name), copies(part));
  }
  if (web === undefined) return;
  await ecs.setCount(ecs.web, copies(web));
  if (SUSPENDED.some((name) => name in web)) {
    await ecs.suspend(Object.fromEntries(SUSPENDED.map((name) => [name, web[name] === true])));
  }
}
