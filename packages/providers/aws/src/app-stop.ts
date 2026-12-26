/**
 * Stops the app's services on Amazon ECS and starts them again (feature 104), with no change of the
 * infrastructure: each service's count of tasks goes to 0 and back. Autoscaling would raise it
 * again, so it is suspended first.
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

interface Tools {
  readonly call: (input: {
    service: string;
    region: string;
    target: string;
    payload: Record<string, unknown>;
  }) => Promise<Record<string, unknown>>;
  readonly sleep: (ms: number) => Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);
const count = (value: unknown) => (typeof value === "number" ? value : 0);

/** The calls for the services of `app`. */
function servicesOf({ call }: Tools, app: ManagedRunningApp) {
  if (app.computeKind !== "ecs-fargate" && app.computeKind !== "ecs-ec2") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `OpsCrew can't stop or start an app on ${app.computeKind ?? "an unknown compute"} at AWS, only one on ECS.`,
    );
  }
  const { region } = app;
  const cluster = `opscrew-${app.appName}-${app.environment}`;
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
