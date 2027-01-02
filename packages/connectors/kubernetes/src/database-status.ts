/** How the databases in the app's namespace are, for `opscrew status` and the scheduled check. */
import { K8S_VOLUME_CLAIM, OPSCREW_DATABASE_COMPONENT, OPSCREW_DATABASE_LABEL } from "./database";
import { type PodProblem, podNode, podProblem } from "./pod-problem";
import { K8sApiError, type K8sClient, type K8sResource, OPSCREW_COMPONENT_LABEL } from "./types";

/** One database in the namespace, or what is left of one. */
export interface ObservedDatabase {
  /** The plan's name for it. */
  readonly database: string;
  /** The name of its objects, such as the StatefulSet and the volume. */
  readonly name: string;
  /** `kept`: only its volume is left, as the plan dropped it or `destroy` stopped it. */
  readonly state: "ready" | "problem" | "kept";
  readonly image?: string;
  readonly node?: string;
  /** Why it isn't ready, or what threatens its data. `text` may go anywhere; `detail` is redacted, but may quote its log. */
  readonly problem?: Omit<PodProblem, "stuck">;
  /** Undefined: it has none in the namespace. */
  readonly volume?: { readonly size?: string; readonly storageClassName?: string };
}

/** The image a database's StatefulSet runs. */
export function databaseImage(set: K8sResource): string | undefined {
  const spec = set.spec as
    | { template?: { spec?: { containers?: { image?: string }[] } } }
    | undefined;
  return spec?.template?.spec?.containers?.[0]?.image;
}

/** The objects of the kind, or undefined when the login may not list them. */
async function listed(
  client: K8sClient,
  namespace: string,
  { apiVersion, kind }: { apiVersion: string; kind: string },
  labelSelector: string,
): Promise<K8sResource[] | undefined> {
  try {
    return await client.listResources(namespace, apiVersion, kind, { labelSelector });
  } catch (error) {
    if (error instanceof K8sApiError && error.status === 404) return [];
    if (error instanceof K8sApiError && error.status === 403) return undefined;
    throw error;
  }
}

function setProblem(
  set: K8sResource,
  claim: K8sResource | undefined,
  pod: K8sResource | undefined,
  now: number,
): Omit<PodProblem, "stuck"> | undefined {
  const { name, namespace } = set.metadata;
  const volume = (claim?.status as { phase?: string } | undefined)?.phase;
  if (claim === undefined) {
    return {
      text: `its volume "${name}" isn't in the namespace`,
      hint: `Nobody can start the database without it. If someone deleted it, look for its disk with \`kubectl get pv\` (the cluster's admin can) before anything else; \`opscrew snapshot list\` shows the copies.`,
    };
  }
  if (volume === "Lost") {
    return {
      text: `its volume "${name}" has lost its disk`,
      hint: `See \`kubectl describe pvc ${name} -n ${namespace}\`. \`opscrew snapshot list\` shows the copies of the data.`,
    };
  }
  if (claim.metadata.deletionTimestamp !== undefined) {
    return {
      text: `someone asked the cluster to delete its volume "${name}", which goes once the database stops`,
      hint: "A delete can't be taken back. Take a snapshot now (`opscrew snapshot`), before the database stops.",
    };
  }
  const spec = set.spec as { replicas?: number } | undefined;
  const status = (set.status ?? {}) as Record<string, unknown>;
  const found = pod === undefined ? undefined : podProblem(pod, now);
  const ready =
    Number(status.observedGeneration ?? 0) >= (set.metadata.generation ?? 1) &&
    Number(status.readyReplicas ?? 0) >= 1 &&
    status.currentRevision === status.updateRevision;
  if (ready) return undefined;
  if (spec?.replicas === 0) {
    return {
      text: "it is stopped: it was scaled to no Pods",
      hint: `\`kubectl scale statefulset ${name} -n ${namespace} --replicas=1\` starts it again.`,
    };
  }
  if (found !== undefined) return found;
  return { text: pod === undefined ? "it has no Pod yet" : "it is starting" };
}

/**
 * The databases with the labels of `labelSelector`; undefined when OpsCrew's login may not see them
 * yet (its role is from before the plan had one). `pods`: the app's pods.
 */
export async function observeDatabases(
  client: K8sClient,
  namespace: string,
  labelSelector: string,
  pods: readonly K8sResource[],
  now: number,
): Promise<ObservedDatabase[] | undefined> {
  const selector = `${labelSelector},${OPSCREW_COMPONENT_LABEL}=${OPSCREW_DATABASE_COMPONENT}`;
  const [sets, claims] = await Promise.all([
    listed(client, namespace, { apiVersion: "apps/v1", kind: "StatefulSet" }, selector),
    listed(client, namespace, K8S_VOLUME_CLAIM, selector),
  ]);
  if (sets === undefined || claims === undefined) return undefined;
  const names = [...new Set([...sets, ...claims].map(({ metadata }) => metadata.name))].sort();
  return names.map((name) => {
    const set = sets.find(({ metadata }) => metadata.name === name);
    const claim = claims.find(({ metadata }) => metadata.name === name);
    const pod = pods.find(({ metadata }) => metadata.name === `${name}-0`);
    const spec = claim?.spec as
      | { storageClassName?: string; resources?: { requests?: { storage?: string } } }
      | undefined;
    const size =
      (claim?.status as { capacity?: { storage?: string } } | undefined)?.capacity?.storage ??
      spec?.resources?.requests?.storage;
    const problem = set === undefined ? undefined : setProblem(set, claim, pod, now);
    const image = set === undefined ? undefined : databaseImage(set);
    const node = pod === undefined ? undefined : podNode(pod);
    return {
      database: (set ?? claim)?.metadata.labels?.[OPSCREW_DATABASE_LABEL] ?? name,
      name,
      state: set === undefined ? "kept" : problem === undefined ? "ready" : "problem",
      ...(image !== undefined && { image }),
      ...(node !== undefined && { node }),
      ...(problem !== undefined && {
        problem: {
          text: client.redact(problem.text),
          ...(problem.detail !== undefined && { detail: client.redact(problem.detail) }),
          ...(problem.hint !== undefined && { hint: problem.hint }),
        },
      }),
      ...(claim !== undefined && {
        volume: {
          ...(size !== undefined && { size }),
          ...(spec?.storageClassName !== undefined && { storageClassName: spec.storageClassName }),
        },
      }),
    };
  });
}
