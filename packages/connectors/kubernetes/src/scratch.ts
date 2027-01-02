/**
 * How an app's schedule of restore drills goes (feature 125, D9). Its scratch volume is the one volume an
 * `apply` may delete: several things must say that it is one, so that no label on a database's volume is
 * enough. Its network policy goes last, since a pod it closes off may have the app's data open.
 */
import { OpsCrewError, realSleep } from "@opscrew/core";
import type { K8sWaitOptions } from "./apply";
import { K8S_VOLUME_CLAIM, OPSCREW_DATABASE_LABEL } from "./database";
import { SCRATCH_NAME } from "./hash";
import { isOwnResource, type K8sResourceOwner, ownerSelector } from "./ownership";
import {
  K8sApiError,
  type K8sClient,
  type K8sResource,
  type K8sResourceRef,
  OPSCREW_COMPONENT_LABEL,
} from "./types";

/** The `opscrew.dev/component` of what a schedule of restore drills keeps in the namespace. */
export const OPSCREW_DRILL_SCHEDULE_COMPONENT = "drill-schedule";

const ofSchedule = (owner: K8sResourceOwner): string =>
  `${ownerSelector(owner)},${OPSCREW_COMPONENT_LABEL}=${OPSCREW_DRILL_SCHEDULE_COMPONENT}`;

/** How long the pods of a drill may take to end: they have 30 seconds, and a busy node a while more. */
const DRILL_END_MS = 3 * 60_000;

/**
 * Ends the drills whose network policy is in `prune`, the schedule first, and returns once no pod is left
 * that the policy closes off: without it, such a pod would have a network beside the data it opened.
 * `remove` deletes one of `prune`.
 * @throws OpsCrewError `PHASE_PRECONDITION` when a pod still runs after {@link DRILL_END_MS}.
 */
export async function endDrills(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  prune: readonly K8sResourceRef[],
  remove: (ref: K8sResourceRef) => Promise<void>,
  options: K8sWaitOptions = {},
): Promise<void> {
  const labelSelector = ofSchedule(owner);
  const list = (apiVersion: string, kind: string, selector = labelSelector) =>
    client.listResources(namespace, apiVersion, kind, { labelSelector: selector });
  const gone = async (kind: string) => {
    const refs = prune.filter((ref) => ref.kind === kind);
    const [first] = refs;
    const live = first === undefined ? [] : await list(first.apiVersion, kind);
    return live.flatMap((resource) => {
      const ref = refs.find(({ name }) => name === resource.metadata.name);
      return ref === undefined ? [] : [{ ref, spec: resource.spec }];
    });
  };
  const policies = await gone("NetworkPolicy");
  if (policies.length === 0) return;
  for (const { ref } of await gone("CronJob")) await remove(ref);
  const closed = policies.map(({ spec }) => {
    const { matchLabels = {} } =
      (spec as { podSelector?: { matchLabels?: object } }).podSelector ?? {};
    const labels = Object.entries(matchLabels).map(([key, value]) => `${key}=${value}`);
    return [ownerSelector(owner), ...labels].join(",");
  });
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const startedAt = now();
  for (;;) {
    const jobs = await list("batch/v1", "Job");
    for (const { metadata } of jobs) {
      const job = { apiVersion: "batch/v1", kind: "Job", name: metadata.name };
      await client.deleteResource(namespace, job, { propagationPolicy: "Background" });
    }
    const running: string[] = [];
    for (const selector of closed) {
      for (const { metadata, status } of await list("v1", "Pod", selector)) {
        const { phase = "" } = (status ?? {}) as { phase?: string };
        if (!["Succeeded", "Failed"].includes(phase)) running.push(metadata.name);
      }
    }
    if (jobs.length + running.length === 0) return;
    if (now() - startedAt >= Math.min(options.timeoutMs ?? DRILL_END_MS, DRILL_END_MS)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A restore drill was told to end, and its pod ${running.join(", ")} may still run in namespace "${namespace}". It may have the app's data open, and only the drills' network policy keeps it off the network, so that one stays. No other drill starts, and nothing else was changed.`,
        {
          hint: `Its node may not answer: \`kubectl get nodes\` and \`kubectl -n ${namespace} get pod -o wide\` show it. Run the command again once the pod is gone.`,
        },
      );
    }
    await sleep(options.intervalMs ?? 2_000);
  }
}

/** The volumes a StatefulSet's Pods use, by name. */
function volumesOf({ spec }: K8sResource): string[] {
  const { template } = (spec ?? {}) as {
    template?: {
      spec?: { volumes?: { persistentVolumeClaim?: { claimName?: string } }[] };
    };
  };
  return (template?.spec?.volumes ?? []).flatMap(
    ({ persistentVolumeClaim }) => persistentVolumeClaim?.claimName ?? [],
  );
}

/** The scratch volumes of `owner`'s drills; none where OpsCrew's login may not list volumes. */
export async function scratchVolumes(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
): Promise<K8sResource[]> {
  const labelSelector = ofSchedule(owner);
  const { apiVersion, kind } = K8S_VOLUME_CLAIM;
  try {
    const found = await client.listResources(namespace, apiVersion, kind, { labelSelector });
    if (found.length === 0) return [];
    const sets = await client.listResources(namespace, "apps/v1", "StatefulSet");
    const used = new Set(sets.flatMap(volumesOf));
    return found.filter(
      (volume) =>
        isOwnResource(volume, owner) &&
        SCRATCH_NAME.test(volume.metadata.name) &&
        volume.metadata.labels?.[OPSCREW_COMPONENT_LABEL] === OPSCREW_DRILL_SCHEDULE_COMPONENT &&
        volume.metadata.labels[OPSCREW_DATABASE_LABEL] === undefined &&
        !used.has(volume.metadata.name),
    );
  } catch (error) {
    if (error instanceof K8sApiError && [403, 404].includes(error.status)) return [];
    throw error;
  }
}

/** Stops before a volume that isn't the scratch volume the approved plan names. */
export async function assertScratchVolumes(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  volumes: readonly { readonly name: string; readonly uid: string }[],
): Promise<void> {
  if (volumes.length === 0) return;
  const now = await scratchVolumes(client, namespace, owner);
  for (const { name, uid } of volumes) {
    if (now.some(({ metadata }) => metadata.name === name && metadata.uid === uid)) continue;
    const live = await client.getResource(namespace, { ...K8S_VOLUME_CLAIM, name });
    if (live === undefined) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The volume "${name}" in namespace "${namespace}" isn't the drills' scratch volume this plan was made for. Nothing was changed.`,
      { hint: "Run the command again and look at the new plan before you approve it." },
    );
  }
}
