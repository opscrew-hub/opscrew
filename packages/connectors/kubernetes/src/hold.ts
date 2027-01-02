/**
 * The hold on an app in a cluster while its data changes (feature 125, D8): a ConfigMap in its
 * namespace with the marker a server keeps in `.snapshots/.held`. The pipeline reads it before it
 * changes anything. It also says what ran before, so a command that finishes the work starts that again.
 */
import { type AppHold, durationText, OpsCrewError, parseHold, realSleep } from "@opscrew/core";
import type { K8sWaitOptions } from "./apply";
import {
  K8S_VOLUME_CLAIM,
  OPSCREW_DATABASE_COMPONENT,
  OPSCREW_READY_IMAGE_ANNOTATION,
  OPSCREW_SET_ASIDE_ANNOTATION,
} from "./database";
import { type K8sResourceOwner, ownerSelector } from "./ownership";
import {
  K8sApiError,
  type K8sClient,
  type K8sManagedFieldEntry,
  type K8sResource,
  type K8sResourceRef,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_FIELD_MANAGER,
  resourceItemPath,
} from "./types";

/** The `opscrew.dev/component` of the hold's ConfigMap. */
export const OPSCREW_HOLD_COMPONENT = "hold";
/** Who stops and starts the app's workloads for a hold, among the managers of their fields. */
export const OPSCREW_HOLD_FIELD_MANAGER = "opscrew-hold";

const CONFIG_MAP = { apiVersion: "v1", kind: "ConfigMap" } as const;
const DEPLOYMENT = { apiVersion: "apps/v1", kind: "Deployment" } as const;
const CRON_JOB = { apiVersion: "batch/v1", kind: "CronJob" } as const;
const POD = { apiVersion: "v1", kind: "Pod" } as const;

/** One of the app's workloads as it was before the hold. */
export interface HeldWorkload {
  readonly kind: "Deployment" | "CronJob";
  readonly name: string;
  /** A Deployment's number of pods; a CronJob that wasn't suspended has none. */
  readonly replicas?: number;
  /** OpsCrew's own apply set that number, so it gets the field back. */
  readonly owned?: boolean;
}

/** A hold as its ConfigMap has it. */
export interface K8sHold {
  readonly name: string;
  readonly uid: string;
  /** Who holds the app. */
  readonly by: AppHold;
  /** What the holder keeps in it, by its own names. */
  readonly data: Readonly<Record<string, string>>;
}

/** The ConfigMap's entry with the marker. */
const HELD = "held";

const holdOf = ({ metadata, data }: K8sResource): K8sHold => {
  const values = (data ?? {}) as Record<string, string>;
  return {
    name: metadata.name,
    uid: metadata.uid ?? "",
    by: parseHold(values[HELD] ?? ""),
    data: values,
  };
};

/** The hold on `owner`'s app in `namespace`; undefined without one. */
export async function readK8sHold(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
): Promise<K8sHold | undefined> {
  const [found] = await client.listResources(namespace, "v1", "ConfigMap", {
    labelSelector: `${ownerSelector(owner)},${OPSCREW_COMPONENT_LABEL}=${OPSCREW_HOLD_COMPONENT}`,
  });
  return found === undefined ? undefined : holdOf(found);
}

/**
 * Refuses a change to an app that is held: its data is being replaced, and a pod started now would
 * write to it. `what` didn't happen: `nothing was deployed`.
 * @throws OpsCrewError `PHASE_PRECONDITION` while the app is held.
 */
export async function assertNotHeld(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  what = "nothing was changed",
): Promise<void> {
  if ((await readK8sHold(client, namespace, owner)) === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `A restore holds ${owner.app} (${owner.environment}) in namespace "${namespace}" while it replaces the app's data, so ${what}.`,
    {
      hint: `Wait until it has ended, then try again. If it was cut off, \`opscrew restore --undo --env ${owner.environment}\` ends it (with \`--app <key>\` for a further app).`,
    },
  );
}

/**
 * Takes the hold: `labels` are the ConfigMap's, `held` is the marker ({@link parseHold}) and `data` what
 * the holder needs to go on.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the app is held already.
 */
export async function takeK8sHold(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  hold: {
    name: string;
    labels: Record<string, string>;
    held: string;
    data: Record<string, string>;
  },
): Promise<K8sHold> {
  await assertNotHeld(client, namespace, owner);
  try {
    return holdOf(
      await client.createResource(namespace, {
        ...CONFIG_MAP,
        metadata: { name: hold.name, namespace, labels: hold.labels },
        data: { ...hold.data, [HELD]: hold.held },
      }),
    );
  } catch (error) {
    if (!(error instanceof K8sApiError && error.status === 409)) throw error;
    await assertNotHeld(client, namespace, owner);
    throw error;
  }
}

/** A JSON merge patch of `ref`, refused with a 409 when it isn't the object `uid` any more. */
async function mergePatch(
  client: K8sClient,
  namespace: string,
  ref: K8sResourceRef,
  patch: { metadata?: Record<string, unknown>; [key: string]: unknown },
): Promise<K8sResource> {
  return client.requestJson<K8sResource>({
    method: "PATCH",
    path: resourceItemPath(namespace, ref),
    query: { fieldManager: OPSCREW_HOLD_FIELD_MANAGER },
    headers: { "Content-Type": "application/merge-patch+json" },
    body: JSON.stringify({
      apiVersion: ref.apiVersion,
      kind: ref.kind,
      ...patch,
      metadata: { ...patch.metadata, name: ref.name },
    }),
  });
}

/** Adds `data` to the hold, which must still be the same one. */
export async function updateK8sHold(
  client: K8sClient,
  namespace: string,
  hold: K8sHold,
  data: Record<string, string>,
): Promise<void> {
  const ref = { ...CONFIG_MAP, name: hold.name };
  await mergePatch(client, namespace, ref, { metadata: { uid: hold.uid }, data });
}

/**
 * Writes on a database's volume (`claim`) that it may hold data set aside under the name `data`;
 * without one, that it doesn't any more.
 */
export async function markSetAside(
  client: K8sClient,
  namespace: string,
  claim: string,
  data: string | undefined,
): Promise<void> {
  const annotations = { [OPSCREW_SET_ASIDE_ANNOTATION]: data ?? null };
  await mergePatch(
    client,
    namespace,
    { ...K8S_VOLUME_CLAIM, name: claim },
    {
      metadata: { annotations },
    },
  );
}

/** Writes on the volume of the database `name` that it was ready with `image`. */
export async function markReadyImage(
  client: K8sClient,
  namespace: string,
  name: string,
  image: string,
): Promise<void> {
  const ref = { ...K8S_VOLUME_CLAIM, name };
  const volume = await client.getResource(namespace, ref);
  if (volume?.metadata.annotations?.[OPSCREW_READY_IMAGE_ANNOTATION] === image) return;
  const annotations = { [OPSCREW_READY_IMAGE_ANNOTATION]: image };
  if (volume !== undefined) await mergePatch(client, namespace, ref, { metadata: { annotations } });
}

/** Ends the hold, unless another one took its place. */
export async function endK8sHold(
  client: K8sClient,
  namespace: string,
  hold: K8sHold,
): Promise<void> {
  const ref = { ...CONFIG_MAP, name: hold.name };
  await client.deleteResource(namespace, ref, undefined, { uid: hold.uid });
}

/** The fields of `entry` under `f:spec`. */
const specFields = (entry: K8sManagedFieldEntry): Record<string, unknown> =>
  ((entry.fieldsV1 as Record<string, unknown> | undefined)?.["f:spec"] ?? {}) as Record<
    string,
    unknown
  >;
const isOwnApply = ({ manager, operation }: K8sManagedFieldEntry): boolean =>
  manager === OPSCREW_FIELD_MANAGER && operation === "Apply";

/**
 * What goes on while the app is held: its databases, and what has nothing to do with their data, a tunnel
 * and a restore drill.
 */
const GOES_ON: readonly (string | undefined)[] = [
  OPSCREW_DATABASE_COMPONENT,
  "tunnel",
  "drill",
  "drill-check",
];
const goesOn = ({ metadata }: K8sResource): boolean =>
  GOES_ON.includes(metadata.labels?.[OPSCREW_COMPONENT_LABEL]);

/**
 * What runs of `owner`'s app and may use its data: its Deployments with pods, and its CronJobs that
 * aren't suspended.
 */
export async function runningWorkloads(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
): Promise<HeldWorkload[]> {
  const labelSelector = ownerSelector(owner);
  const deployments = await client.listResources(
    namespace,
    DEPLOYMENT.apiVersion,
    DEPLOYMENT.kind,
    { labelSelector },
  );
  const cronJobs = await client.listResources(namespace, CRON_JOB.apiVersion, CRON_JOB.kind, {
    labelSelector,
  });
  return [
    ...deployments.flatMap((deployment): HeldWorkload[] => {
      const { metadata, spec } = deployment;
      const replicas = (spec as { replicas?: number } | undefined)?.replicas ?? 1;
      const owned = (metadata.managedFields ?? []).some(
        (entry) => isOwnApply(entry) && "f:replicas" in specFields(entry),
      );
      return replicas === 0 || goesOn(deployment)
        ? []
        : [
            {
              kind: "Deployment",
              name: metadata.name,
              replicas,
              ...(owned ? { owned } : {}),
            },
          ];
    }),
    ...cronJobs.flatMap(({ metadata, spec }): HeldWorkload[] =>
      (spec as { suspend?: boolean } | undefined)?.suspend === true
        ? []
        : [{ kind: "CronJob", name: metadata.name }],
    ),
  ];
}

const refOf = ({ kind, name }: HeldWorkload): K8sResourceRef => ({
  ...(kind === "Deployment" ? DEPLOYMENT : CRON_JOB),
  name,
});

/** How long the app's pods may take to end: a pod has 30 seconds unless its plan gives it more. */
const STOP_TIMEOUT_MS = 5 * 60_000;
const INTERVAL_MS = 2_000;

/**
 * Stops `workloads` and waits until no pod of the app that may use its data runs. A Deployment without
 * pods also keeps its HorizontalPodAutoscaler from starting one.
 * @throws OpsCrewError `PHASE_PRECONDITION` when a pod still runs after five minutes: a scheduled job's
 * may take as long as it wants.
 */
export async function stopWorkloads(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  workloads: readonly HeldWorkload[],
  options: K8sWaitOptions = {},
): Promise<void> {
  for (const workload of workloads) {
    const spec = workload.kind === "Deployment" ? { replicas: 0 } : { suspend: true };
    await mergePatch(client, namespace, refOf(workload), { spec });
  }
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const timeoutMs = Math.min(options.timeoutMs ?? STOP_TIMEOUT_MS, STOP_TIMEOUT_MS);
  const startedAt = now();
  for (;;) {
    const pods = await client.listResources(namespace, POD.apiVersion, POD.kind, {
      labelSelector: ownerSelector(owner),
    });
    const running = pods.filter(
      (pod) =>
        !goesOn(pod) &&
        !["Succeeded", "Failed"].includes(
          (pod.status as { phase?: string } | undefined)?.phase ?? "",
        ),
    );
    if (running.length === 0) return;
    if (now() - startedAt >= timeoutMs) {
      const names = running.map(({ metadata }) => metadata.name).join(", ");
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The app was asked to stop, and after ${durationText(timeoutMs)} these pods still run in namespace "${namespace}": ${names}.`,
        {
          hint: `\`kubectl -n ${namespace} logs <pod>\` shows what one does. Try again once they have ended.`,
        },
      );
    }
    await sleep(options.intervalMs ?? INTERVAL_MS);
  }
}

/** How often the number of pods is given back: the cluster writes to a Deployment that starts. */
const OWNER_TRIES = 10;

/**
 * Starts `workloads` as they ran before. OpsCrew's own apply gets the number of pods back, or a later
 * plan that changes it would find someone else's.
 */
export async function startWorkloads(
  client: K8sClient,
  namespace: string,
  workloads: readonly HeldWorkload[],
): Promise<void> {
  for (const workload of workloads) {
    const ref = refOf(workload);
    const spec =
      workload.kind === "Deployment" ? { replicas: workload.replicas } : { suspend: null };
    for (let tries = 1; tries <= OWNER_TRIES; tries++) {
      const live = await mergePatch(client, namespace, ref, { spec });
      const managedFields = (live.metadata.managedFields ?? [])
        .filter(({ manager }) => manager !== OPSCREW_HOLD_FIELD_MANAGER)
        .map((entry) =>
          workload.owned === true && isOwnApply(entry)
            ? {
                ...entry,
                fieldsV1: {
                  ...entry.fieldsV1,
                  "f:spec": { ...specFields(entry), "f:replicas": {} },
                },
              }
            : entry,
        );
      const { resourceVersion } = live.metadata;
      if (managedFields.length === 0) break;
      try {
        await mergePatch(client, namespace, ref, {
          metadata: { resourceVersion, managedFields },
        });
        break;
      } catch (error) {
        // The cluster wrote its status meanwhile, as it does when pods start.
        if (!(error instanceof K8sApiError && error.status === 409)) throw error;
      }
    }
  }
}
