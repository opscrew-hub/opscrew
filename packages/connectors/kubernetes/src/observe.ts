import { OpsCrewError } from "@opscrew/core";
import { type ObservedDatabase, observeDatabases } from "./database-status";
import { readK8sHold } from "./hold";
import { readWorkloadContainers } from "./plan";
import {
  K8S_NAMESPACE_PATTERN,
  K8sApiError,
  type K8sClient,
  type K8sResource,
  OPSCREW_APP_LABEL,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_ENV_LABEL,
} from "./types";

/** Summarized Deployment readiness and live container images for `opscrew status`. */
export interface ObservedDeployment {
  readonly name: string;
  readonly component?: string;
  readonly generation: number;
  readonly observedGeneration: number;
  readonly desiredReplicas: number;
  readonly readyReplicas: number;
  readonly updatedReplicas: number;
  readonly availableReplicas: number;
  readonly conditions: readonly {
    readonly type: string;
    readonly status: string;
    readonly reason?: string;
    readonly message?: string;
  }[];
  readonly containerImages: Readonly<Record<string, string>>;
}

/** Summarized Pod state including waiting/terminated reasons (`CrashLoopBackOff`, `OOMKilled`, etc.). */
export interface ObservedPod {
  readonly name: string;
  readonly component?: string;
  readonly phase: string;
  readonly ready: boolean;
  readonly restarts: number;
  readonly waitingReasons: readonly string[];
  readonly terminatedReasons: readonly {
    readonly container: string;
    readonly reason: string;
    readonly exitCode?: number;
  }[];
  readonly startTime?: string;
}

/** Summarized `HorizontalPodAutoscaler` (`autoscaling/v2`) state. */
export interface ObservedHpa {
  readonly name: string;
  readonly minReplicas?: number;
  readonly maxReplicas?: number;
  readonly currentReplicas: number;
  readonly desiredReplicas: number;
  readonly conditions: readonly {
    readonly type: string;
    readonly status: string;
    readonly reason?: string;
    readonly message?: string;
  }[];
}

/** Summarized `CronJob` (`batch/v1`) state. */
export interface ObservedCronJob {
  readonly name: string;
  readonly component?: string;
  readonly schedule: string;
  readonly timeZone?: string;
  readonly suspend: boolean;
  readonly lastScheduleTime?: string;
  readonly lastSuccessfulTime?: string;
  readonly activeCount: number;
}

/** Redacted Kubernetes `Warning` Event summary. */
export interface ObservedWarningEvent {
  readonly name: string;
  readonly involvedObject: string;
  readonly reason: string;
  readonly message: string;
  readonly count: number;
  readonly lastTimestamp?: string;
}

/** Aggregate read-only observation of an app's namespace (`opscrew status`). */
export interface NamespaceStatusSnapshot {
  readonly namespace: string;
  readonly app: string;
  readonly environment: string;
  readonly deployments: readonly ObservedDeployment[];
  readonly pods: readonly ObservedPod[];
  readonly hpas: readonly ObservedHpa[];
  readonly cronJobs: readonly ObservedCronJob[];
  readonly warningEvents: readonly ObservedWarningEvent[];
  /** A restore holds the app: its pods are stopped, and nothing deploys until it ends. */
  readonly held?: true;
  /** Undefined: OpsCrew's login may not see databases there. */
  readonly databases?: readonly ObservedDatabase[];
}

/** Options for reading or streaming pod logs (`FR-11109`, `R5.1`). */
export interface PodLogOptions {
  readonly container?: string;
  readonly previous?: boolean;
  readonly tailLines?: number;
  readonly sinceSeconds?: number;
  readonly timestamps?: boolean;
  readonly signal?: AbortSignal;
}

function asRec(val: unknown): Record<string, unknown> | undefined {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function extractConditions(
  status: Record<string, unknown> | undefined,
  redact: (text: string) => string,
): Array<{ type: string; status: string; reason?: string; message?: string }> {
  const raw = status?.conditions;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ type: string; status: string; reason?: string; message?: string }> = [];
  for (const item of raw) {
    const rec = asRec(item);
    if (typeof rec?.type === "string" && typeof rec?.status === "string") {
      out.push({
        type: rec.type,
        status: rec.status,
        ...(typeof rec.reason === "string" && { reason: rec.reason }),
        ...(typeof rec.message === "string" && { message: redact(rec.message) }),
      });
    }
  }
  return out;
}

/**
 * Reads Deployments, Pods, HPAs, CronJobs, and recent Warning Events in `namespace` for
 * `opscrew status`, redacting all user-visible messages.
 */
export async function observeNamespaceStatus(
  client: K8sClient,
  namespace: string,
  filter: { readonly app: string; readonly environment: string },
  now: () => number = Date.now,
): Promise<NamespaceStatusSnapshot> {
  if (!K8S_NAMESPACE_PATTERN.test(namespace)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Kubernetes namespace "${namespace}".`);
  }

  const labelSelector = `${OPSCREW_APP_LABEL}=${filter.app},${OPSCREW_ENV_LABEL}=${filter.environment}`;

  const [rawDeployments, rawPods, rawHpas, rawCronJobs, rawEvents] = await Promise.all([
    client.listResources(namespace, "apps/v1", "Deployment", { labelSelector }),
    client.listResources(namespace, "v1", "Pod", { labelSelector }),
    safeListOptional(client, namespace, "autoscaling/v2", "HorizontalPodAutoscaler", {
      labelSelector,
    }),
    safeListOptional(client, namespace, "batch/v1", "CronJob", { labelSelector }),
    safeListOptional(client, namespace, "v1", "Event"),
  ]);

  const databases = await observeDatabases(client, namespace, labelSelector, rawPods, now());
  const hold = await readK8sHold(client, namespace, filter);

  const deployments: ObservedDeployment[] = rawDeployments.map((dep) => {
    const spec = asRec(dep.spec);
    const status = asRec(dep.status);
    const containerImages: Record<string, string> = {};
    for (const c of readWorkloadContainers(dep)) {
      if (c.image !== undefined) containerImages[c.name] = c.image;
    }
    const component = dep.metadata.labels?.[OPSCREW_COMPONENT_LABEL];
    return {
      name: dep.metadata.name,
      ...(component !== undefined && { component }),
      generation: dep.metadata.generation ?? 0,
      observedGeneration:
        typeof status?.observedGeneration === "number" ? status.observedGeneration : 0,
      desiredReplicas:
        typeof spec?.replicas === "number"
          ? spec.replicas
          : typeof status?.replicas === "number"
            ? status.replicas
            : 0,
      readyReplicas: typeof status?.readyReplicas === "number" ? status.readyReplicas : 0,
      updatedReplicas: typeof status?.updatedReplicas === "number" ? status.updatedReplicas : 0,
      availableReplicas:
        typeof status?.availableReplicas === "number" ? status.availableReplicas : 0,
      conditions: extractConditions(status, client.redact),
      containerImages,
    };
  });

  const pods: ObservedPod[] = rawPods.map((pod) => {
    const status = asRec(pod.status);
    const containerStatuses = Array.isArray(status?.containerStatuses)
      ? (status.containerStatuses as unknown[])
      : [];
    let restarts = 0;
    let allReady = containerStatuses.length > 0;
    const waitingReasons: string[] = [];
    const terminatedReasons: Array<{ container: string; reason: string; exitCode?: number }> = [];

    for (const cs of containerStatuses) {
      const rec = asRec(cs);
      if (rec === undefined) continue;
      const container = typeof rec.name === "string" ? rec.name : "container";
      if (typeof rec.restartCount === "number") restarts += rec.restartCount;
      if (rec.ready !== true) allReady = false;

      const state = asRec(rec.state);
      const waiting = asRec(state?.waiting);
      if (typeof waiting?.reason === "string") waitingReasons.push(waiting.reason);

      const terminated = asRec(state?.terminated);
      if (typeof terminated?.reason === "string") {
        terminatedReasons.push({
          container,
          reason: terminated.reason,
          ...(typeof terminated.exitCode === "number" && { exitCode: terminated.exitCode }),
        });
      }

      const lastTerminated = asRec(asRec(rec.lastState)?.terminated);
      if (typeof lastTerminated?.reason === "string") {
        terminatedReasons.push({
          container,
          reason: lastTerminated.reason,
          ...(typeof lastTerminated.exitCode === "number" && {
            exitCode: lastTerminated.exitCode,
          }),
        });
      }
    }

    const component = pod.metadata.labels?.[OPSCREW_COMPONENT_LABEL];
    const startTime = typeof status?.startTime === "string" ? status.startTime : undefined;
    return {
      name: pod.metadata.name,
      ...(component !== undefined && { component }),
      phase: typeof status?.phase === "string" ? status.phase : "Unknown",
      ready: allReady,
      restarts,
      waitingReasons: [...new Set(waitingReasons)].sort(),
      terminatedReasons,
      ...(startTime !== undefined && { startTime }),
    };
  });

  const hpas: ObservedHpa[] = rawHpas.map((hpa) => {
    const spec = asRec(hpa.spec);
    const status = asRec(hpa.status);
    return {
      name: hpa.metadata.name,
      ...(typeof spec?.minReplicas === "number" && { minReplicas: spec.minReplicas }),
      ...(typeof spec?.maxReplicas === "number" && { maxReplicas: spec.maxReplicas }),
      currentReplicas: typeof status?.currentReplicas === "number" ? status.currentReplicas : 0,
      desiredReplicas: typeof status?.desiredReplicas === "number" ? status.desiredReplicas : 0,
      conditions: extractConditions(status, client.redact),
    };
  });

  const cronJobs: ObservedCronJob[] = rawCronJobs.map((cj) => {
    const spec = asRec(cj.spec);
    const status = asRec(cj.status);
    const active = Array.isArray(status?.active) ? status.active.length : 0;
    const component = cj.metadata.labels?.[OPSCREW_COMPONENT_LABEL];
    return {
      name: cj.metadata.name,
      ...(component !== undefined && { component }),
      schedule: typeof spec?.schedule === "string" ? spec.schedule : "",
      ...(typeof spec?.timeZone === "string" && { timeZone: spec.timeZone }),
      suspend: spec?.suspend === true,
      ...(typeof status?.lastScheduleTime === "string" && {
        lastScheduleTime: status.lastScheduleTime,
      }),
      ...(typeof status?.lastSuccessfulTime === "string" && {
        lastSuccessfulTime: status.lastSuccessfulTime,
      }),
      activeCount: active,
    };
  });

  const warningEvents: ObservedWarningEvent[] = rawEvents
    .filter((ev) => ev.type === "Warning")
    .map((ev) => {
      const involved = asRec(ev.involvedObject);
      const involvedObject =
        typeof involved?.kind === "string" && typeof involved?.name === "string"
          ? `${involved.kind}/${involved.name}`
          : ev.metadata.name;
      const lastTimestamp =
        typeof ev.lastTimestamp === "string"
          ? ev.lastTimestamp
          : typeof ev.eventTime === "string"
            ? ev.eventTime
            : undefined;
      return {
        name: ev.metadata.name,
        involvedObject,
        reason: typeof ev.reason === "string" ? ev.reason : "Warning",
        message: client.redact(typeof ev.message === "string" ? ev.message : ""),
        count: typeof ev.count === "number" ? ev.count : 1,
        ...(lastTimestamp !== undefined && { lastTimestamp }),
      };
    });

  return {
    namespace,
    app: filter.app,
    environment: filter.environment,
    deployments,
    pods,
    hpas,
    cronJobs,
    warningEvents,
    ...(hold !== undefined && { held: true as const }),
    ...(databases !== undefined && { databases }),
  };
}

async function safeListOptional(
  client: K8sClient,
  namespace: string,
  apiVersion: string,
  kind: string,
  query?: Readonly<Record<string, string | number | boolean | undefined>>,
): Promise<K8sResource[]> {
  try {
    return await client.listResources(namespace, apiVersion, kind, query);
  } catch (error) {
    if (error instanceof K8sApiError && error.status === 404) return [];
    throw error;
  }
}

/** Selects pods in `namespace` by `opscrew.dev/app`, optional `env`, and optional `component`. */
export async function selectComponentPods(
  client: K8sClient,
  namespace: string,
  filter: {
    readonly app: string;
    readonly environment?: string;
    readonly component?: string;
  },
): Promise<K8sResource[]> {
  const parts = [`${OPSCREW_APP_LABEL}=${filter.app}`];
  if (filter.environment !== undefined) parts.push(`${OPSCREW_ENV_LABEL}=${filter.environment}`);
  if (filter.component !== undefined) {
    parts.push(`${OPSCREW_COMPONENT_LABEL}=${filter.component}`);
  }
  const pods = await client.listResources(namespace, "v1", "Pod", {
    labelSelector: parts.join(","),
  });
  return [...pods].sort((a, b) =>
    (b.metadata.creationTimestamp ?? "").localeCompare(a.metadata.creationTimestamp ?? ""),
  );
}

function buildLogQuery(
  options: PodLogOptions,
  follow: boolean,
): Record<string, string | number | boolean | undefined> {
  return {
    ...(options.container !== undefined && { container: options.container }),
    ...(options.previous === true && { previous: true }),
    ...(options.tailLines !== undefined && { tailLines: options.tailLines }),
    ...(options.sinceSeconds !== undefined && { sinceSeconds: options.sinceSeconds }),
    ...(options.timestamps === true && { timestamps: true }),
    ...(follow && { follow: true }),
  };
}

/** Reads pod logs from `/api/v1/namespaces/{ns}/pods/{pod}/log` and redacts secrets. */
export async function readPodLogs(
  client: K8sClient,
  namespace: string,
  podName: string,
  options: PodLogOptions = {},
): Promise<string> {
  const raw = await client.requestText({
    method: "GET",
    path: `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}/log`,
    query: buildLogQuery(options, false),
    ...(options.signal !== undefined && { signal: options.signal }),
  });
  return client.redact(raw);
}

/** Streams live pod logs (`follow=true`) line-by-line, redacting every line before yielding. */
export async function* streamPodLogs(
  client: K8sClient,
  namespace: string,
  podName: string,
  options: PodLogOptions = {},
): AsyncIterable<string> {
  const stream = await client.streamText({
    method: "GET",
    path: `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}/log`,
    query: buildLogQuery(options, true),
    ...(options.signal !== undefined && { signal: options.signal }),
  });
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      yield client.redact(line);
    }
  }
  if (buffer.length > 0) {
    yield client.redact(buffer);
  }
}
