/**
 * A database OpsCrew runs in the app's namespace (feature 125): what keeps its volume safe, and the
 * wait for its StatefulSet. Nothing here replaces a volume, and only {@link deleteVolume} deletes one.
 */
import { durationText, listText, OpsCrewError, realSleep } from "@opscrew/core";
import type { K8sWaitOptions } from "./apply";
import { isOwnResource, type K8sResourceOwner } from "./ownership";
import { lostNode, type PodProblem, podProblem, problemText } from "./pod-problem";
import {
  K8sApiError,
  type K8sClient,
  type K8sResource,
  type K8sResourceRef,
  OPSCREW_APP_LABEL,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
} from "./types";

/** The `opscrew.dev/component` of everything that belongs to a database in the cluster. */
export const OPSCREW_DATABASE_COMPONENT = "database";
/** Which database of the plan (the service's name) an object belongs to. */
export const OPSCREW_DATABASE_LABEL = "opscrew.dev/database";
/**
 * On a database's volume while it may hold data that a restore set aside: the name of that data. It
 * stays when the hold is lost, and only the volume's own end takes it away.
 */
export const OPSCREW_SET_ASIDE_ANNOTATION = "opscrew.dev/set-aside";

/** On a database's volume: the last image the database was ready with on it. */
export const OPSCREW_READY_IMAGE_ANNOTATION = "opscrew.dev/ready-image";

const STATEFUL_SET = { apiVersion: "apps/v1", kind: "StatefulSet" } as const;
/** A database's volume, as the namespace asks for it. */
export const K8S_VOLUME_CLAIM = { apiVersion: "v1", kind: "PersistentVolumeClaim" } as const;

const isKind =
  (wanted: { readonly apiVersion: string; readonly kind: string }) =>
  ({ apiVersion, kind }: { readonly apiVersion: string; readonly kind: string }): boolean =>
    apiVersion === wanted.apiVersion && kind === wanted.kind;
export const isStatefulSet = isKind(STATEFUL_SET);
export const isVolumeClaim = isKind(K8S_VOLUME_CLAIM);

/** True for an object of a database: its volume, StatefulSet, Service, settings, policy or Secret. */
export const isDatabaseResource = ({ metadata }: Pick<K8sResource, "metadata">): boolean =>
  metadata.labels?.[OPSCREW_COMPONENT_LABEL] === OPSCREW_DATABASE_COMPONENT;

/** True when a change needs the rights of a database: it writes or deletes one's objects. */
export const needsDatabaseRights = (
  resources: readonly { readonly apiVersion: string; readonly kind: string }[],
): boolean => resources.some((resource) => isStatefulSet(resource) || isVolumeClaim(resource));

const BINARY = ["Ki", "Mi", "Gi", "Ti", "Pi", "Ei"];
const DECIMAL = ["k", "M", "G", "T", "P", "E"];

/** The bytes of a Kubernetes quantity such as `10Gi`, or undefined for one OpsCrew can't read. */
function quantityBytes(quantity: unknown): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([A-Za-z]{0,2})$/.exec(String(quantity ?? ""));
  if (match === null) return undefined;
  const unit = match[2] ?? "";
  const value = Number(match[1]);
  if (unit === "") return value;
  if (BINARY.includes(unit)) return value * 1024 ** (BINARY.indexOf(unit) + 1);
  return DECIMAL.includes(unit) ? value * 1000 ** (DECIMAL.indexOf(unit) + 1) : undefined;
}

interface ClaimSpec {
  storageClassName?: string;
  resources?: { requests?: { storage?: string } };
}
const claimSpec = (claim: K8sResource) => (claim.spec ?? {}) as ClaimSpec;
const claimSize = (claim: K8sResource) => claimSpec(claim).resources?.requests?.storage;

/** Why a volume can't become what the plan says, or undefined. */
export interface VolumeProblem {
  readonly message: string;
  readonly hint: string;
  readonly fields: readonly string[];
}

/** What of `wanted` the live volume can't take: another class, a smaller size, or a delete begun. */
export function volumeProblem(
  live: K8sResource,
  wanted: K8sResource,
  redact: (text: string) => string = (text) => text,
): VolumeProblem | undefined {
  const { name } = live.metadata;
  const namespace = live.metadata.namespace ?? wanted.metadata.namespace;
  if (live.metadata.deletionTimestamp !== undefined) {
    return {
      message: `The volume "${name}" is being deleted: someone asked the cluster for that, and it goes once no Pod uses it. Nothing was changed.`,
      hint: `OpsCrew didn't ask for it. Copy the data out before the database's Pod stops, and look at the volume with \`kubectl get pvc ${name} -n ${namespace} -o yaml\`. A delete can't be taken back.`,
      fields: ["metadata.deletionTimestamp"],
    };
  }
  const liveClass = claimSpec(live).storageClassName;
  const wantedClass = claimSpec(wanted).storageClassName;
  if (wantedClass !== undefined && liveClass !== undefined && wantedClass !== liveClass) {
    return {
      message: `The volume "${name}" is on the storage class "${redact(liveClass)}", and the plan says "${wantedClass}". A volume can't change its class, and OpsCrew never replaces one. Nothing was changed.`,
      hint: `Set storageClassName back to ${redact(liveClass)} in target.databaseVolumes of plan.yaml.`,
      fields: ["spec.storageClassName"],
    };
  }
  const liveSize = quantityBytes(claimSize(live));
  const wantedSize = quantityBytes(claimSize(wanted));
  if (liveSize !== undefined && wantedSize !== undefined && wantedSize < liveSize) {
    return {
      message: `The volume "${name}" has ${claimSize(live)}, and the plan says ${claimSize(wanted)}. A volume can't shrink, and OpsCrew never replaces one. Nothing was changed.`,
      hint: `Set sizeGb in target.databaseVolumes of plan.yaml to at least ${Math.ceil(liveSize / 1024 ** 3)}.`,
      fields: ["spec.resources.requests.storage"],
    };
  }
  return undefined;
}

/** `wanted` with the class its live volume has, when the plan leaves the class to the cluster. */
export function withLiveClass(live: K8sResource, wanted: K8sResource): K8sResource {
  const { storageClassName } = claimSpec(live);
  if (storageClassName === undefined || claimSpec(wanted).storageClassName !== undefined) {
    return wanted;
  }
  return { ...wanted, spec: { ...wanted.spec, storageClassName } };
}

/** The refusal to grow a volume, in plain words, for the cluster's own; undefined for another error. */
export function volumeGrowthError(
  error: unknown,
  live: K8sResource,
  wanted: K8sResource,
): OpsCrewError | undefined {
  if (!(error instanceof K8sApiError) || (error.status !== 403 && error.status !== 422)) {
    return undefined;
  }
  if (claimSize(live) === claimSize(wanted)) return undefined;
  const { name } = live.metadata;
  const gib = Math.ceil((quantityBytes(claimSize(live)) ?? 0) / 1024 ** 3);
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The cluster won't grow the volume "${name}" from ${claimSize(live)} to ${claimSize(wanted)}: ${error.message} Nothing was changed.`,
    {
      hint: `A volume grows only where its storage class allows it (allowVolumeExpansion, which the cluster's admin sets). Ask for that, or set sizeGb back to ${gib} in target.databaseVolumes of plan.yaml.`,
      cause: error,
    },
  );
}

/**
 * The volumes of OpsCrew's databases in the namespace, other apps' too; none where OpsCrew's login
 * may not list them, which `onUnseen` is told.
 */
export async function listVolumes(
  client: K8sClient,
  namespace: string,
  onUnseen?: () => void,
): Promise<K8sResource[]> {
  const labelSelector = `${OPSCREW_MANAGED_BY_LABEL}=${OPSCREW_MANAGED_BY_VALUE},${OPSCREW_COMPONENT_LABEL}=${OPSCREW_DATABASE_COMPONENT}`;
  try {
    const { apiVersion, kind } = K8S_VOLUME_CLAIM;
    return await client.listResources(namespace, apiVersion, kind, { labelSelector });
  } catch (error) {
    if (error instanceof K8sApiError && error.status === 404) return [];
    if (!(error instanceof K8sApiError) || error.status !== 403) throw error;
    onUnseen?.();
    return [];
  }
}

/** Stops before a volume that isn't the one the approved plan deletes. */
export async function assertSameVolumes(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  volumes: readonly { readonly name: string; readonly uid: string }[],
): Promise<void> {
  for (const { name, uid } of volumes) {
    const live = await client.getResource(namespace, { ...K8S_VOLUME_CLAIM, name });
    if (live === undefined || (live.metadata.uid === uid && isOwnResource(live, owner))) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The volume "${name}" in namespace "${namespace}" isn't the one this plan was made for. Nothing was deleted.`,
      { hint: "Run the command again and look at the new plan before you approve it." },
    );
  }
}

/** How long a deleted volume's database may take to stop before the command goes on without it. */
const VOLUME_TIMEOUT_MS = 5 * 60_000;

/**
 * Deletes one volume, only if it is still the one with `uid`. `false`: the cluster was told, and the
 * volume goes once its database's Pod is gone, which hasn't happened yet.
 */
export async function deleteVolume(
  client: K8sClient,
  namespace: string,
  { name, uid }: { readonly name: string; readonly uid: string },
  options: K8sWaitOptions = {},
): Promise<boolean> {
  const ref = { ...K8S_VOLUME_CLAIM, name };
  const now = options.now ?? Date.now;
  const startedAt = now();
  if ((await client.deleteResource(namespace, ref, undefined, { uid })) === "not-found")
    return true;
  for (;;) {
    const live = await client.getResource(namespace, ref);
    if (live === undefined || live.metadata.uid !== uid) return true;
    if (now() - startedAt >= (options.timeoutMs ?? VOLUME_TIMEOUT_MS)) return false;
    await (options.sleep ?? realSleep)(options.intervalMs ?? DEFAULT_INTERVAL_MS);
  }
}

/** How long a Pod may keep the same problem before the wait gives up on it. */
const STUCK_MS = 2 * 60_000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_INTERVAL_MS = 2_000;

/**
 * Waits until a database's StatefulSet runs the version just applied and its one Pod is ready. A Pod
 * that can't start ends the wait after two minutes, with what is wrong with it.
 */
export async function waitForStatefulSet(
  client: K8sClient,
  namespace: string,
  name: string,
  options: K8sWaitOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = now();
  let problem: PodProblem | undefined;
  let stuckSince: number | undefined;

  for (;;) {
    const set = await client.getResource(namespace, { ...STATEFUL_SET, name });
    const status = (set?.status ?? {}) as Record<string, unknown>;
    const observed = Number(status.observedGeneration ?? 0) >= (set?.metadata.generation ?? 1);
    if (
      set !== undefined &&
      observed &&
      Number(status.readyReplicas ?? 0) >= 1 &&
      Number(status.updatedReplicas ?? 0) >= 1 &&
      status.currentRevision === status.updateRevision
    ) {
      return;
    }
    const pod = observed
      ? await client.getResource(namespace, { apiVersion: "v1", kind: "Pod", name: `${name}-0` })
      : undefined;
    // Until the Pod is of this version, what it says is about the one before. Only a lost node
    // matters then: the old Pod never goes.
    const current = pod?.metadata.labels?.["controller-revision-hash"] === status.updateRevision;
    problem =
      pod === undefined ? undefined : current ? podProblem(pod, now()) : lostNode(pod, now());
    stuckSince = problem?.stuck === true ? (stuckSince ?? now()) : undefined;

    const waited = now() - startedAt;
    const stuck = stuckSince !== undefined && now() - stuckSince >= STUCK_MS;
    if (stuck || waited >= timeoutMs) {
      const why =
        problem === undefined ? "its Pod isn't ready" : client.redact(problemText(problem));
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The database "${name}" in namespace "${namespace}" didn't start within ${durationText(waited)}: ${why}. Its volume is untouched.`,
        {
          hint:
            problem?.stuck === true && problem.hint !== undefined
              ? problem.hint
              : `${problem?.hint === undefined ? "" : `${problem.hint} `}If the last change to the plan broke it, take that change back and run \`opscrew provision\` again: the cluster then replaces the Pod, on the same volume. Otherwise see \`opscrew status\`, and \`opscrew logs --service <the database's name>\`.`,
        },
      );
    }
    await sleep(options.intervalMs ?? DEFAULT_INTERVAL_MS);
  }
}

/** Whose data may be in `others` when the databases of `made` start empty: a name was changed. */
export function newVolumeWarning(
  namespace: string,
  made: readonly K8sResource[],
  others: readonly K8sResource[],
): string {
  const database = ({ metadata }: K8sResource) =>
    `"${metadata.labels?.[OPSCREW_DATABASE_LABEL] ?? metadata.name}"`;
  const owner = ({ metadata: { name, labels } }: K8sResource) =>
    `${name} (the app ${labels?.[OPSCREW_APP_LABEL]}, environment ${labels?.[OPSCREW_ENV_LABEL]})`;
  const one = others.length === 1;
  return `The database ${listText(made.map(database))} starts empty. Namespace "${namespace}" has ${one ? "another database volume" : "other database volumes"} of OpsCrew's: ${listText(others.map(owner))}. If you renamed the app, its environment or the database, the data is in ${one ? "that one" : "one of those"} and doesn't come along: don't approve this, and take the old name back in plan.yaml.`;
}

/** The volumes that may hold data a restore set aside, each with that data's name. */
export const setAsideOn = (
  volumes: readonly K8sResource[],
): { readonly volume: string; readonly data: string }[] =>
  volumes.flatMap(({ metadata: { name, annotations } }) => {
    const data = annotations?.[OPSCREW_SET_ASIDE_ANNOTATION];
    return data === undefined ? [] : [{ volume: name, data }];
  });

/** What stays in the namespace though the plan has no place for it: volumes and their passwords. */
export function keptDatabaseResources(
  volumes: readonly K8sResource[],
  owned: readonly K8sResource[],
  isWanted: (resource: K8sResource) => boolean,
): K8sResourceRef[] {
  return [
    ...volumes,
    ...owned.filter((resource) => resource.kind === "Secret" && isDatabaseResource(resource)),
  ]
    .filter((resource) => !isWanted(resource))
    .map(({ apiVersion, kind, metadata: { name } }) => ({ apiVersion, kind, name }));
}
