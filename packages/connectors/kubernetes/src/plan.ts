import { canonicalJson, OpsCrewError } from "@opscrew/core";
import {
  isDatabaseResource,
  isStatefulSet,
  isVolumeClaim,
  K8S_VOLUME_CLAIM,
  keptDatabaseResources,
  listVolumes,
  needsDatabaseRights,
  newVolumeWarning,
  OPSCREW_DATABASE_COMPONENT,
  OPSCREW_DATABASE_LABEL,
  setAsideOn,
  volumeGrowthError,
  volumeProblem,
  withLiveClass,
} from "./database";
import { assertNoGitOps } from "./gitops";
import {
  deletesAnything,
  K8S_PLAN_SCHEMA_VERSION,
  type K8sPlan,
  type K8sPlanAction,
  type K8sPlanSecret,
  k8sPlanHash,
  k8sSecretFingerprints,
  parseK8sPlan,
  sortManifests,
  sortResourceRefs,
} from "./hash";
import { isOwnResource, notOwnError, ownerSelector } from "./ownership";
import { assertNamespaceRbac, type RbacRuleRequirement, requiredRbacRules } from "./rbac";
import { OPSCREW_PASSWORDS_COMPONENT } from "./release-job";
import { scratchVolumes } from "./scratch";
import {
  K8S_NAMESPACE_PATTERN,
  K8sApiError,
  type K8sClient,
  type K8sResource,
  type K8sResourceRef,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_FIELD_MANAGER,
} from "./types";

/**
 * Resource kinds tracked for OpsCrew-owned pruning inside the target namespace. Never a database's
 * volume: the plan's schema refuses one.
 */
export const PRUNABLE_RESOURCE_KINDS: readonly {
  readonly apiVersion: string;
  readonly kind: string;
}[] = [
  { apiVersion: "apps/v1", kind: "Deployment" },
  { apiVersion: "apps/v1", kind: "StatefulSet" },
  { apiVersion: "v1", kind: "Service" },
  { apiVersion: "networking.k8s.io/v1", kind: "Ingress" },
  { apiVersion: "batch/v1", kind: "CronJob" },
  { apiVersion: "v1", kind: "ConfigMap" },
  { apiVersion: "v1", kind: "Secret" },
  { apiVersion: "autoscaling/v2", kind: "HorizontalPodAutoscaler" },
  { apiVersion: "policy/v1", kind: "PodDisruptionBudget" },
  { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" },
] as const;

/** The actions whose manifests are only what they change: what they leave out stays as it is. */
const ADDS_ONLY: ReadonlySet<K8sPlanAction> = new Set(["rotate", "rollback"]);

/** Input secret definition supplied in memory to {@link planK8s}. */
export interface K8sPlanSecretInput {
  readonly name: string;
  readonly type?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, string>>;
}

/** Input to {@link planK8s}. */
export interface PlanK8sInput {
  readonly action: K8sPlanAction;
  readonly app: string;
  readonly environment: string;
  readonly namespace: string;
  readonly manifests: readonly K8sResource[];
  readonly releaseJob?: K8sResource;
  readonly secrets?: readonly K8sPlanSecretInput[];
  /** Local 32-byte key used for HMAC-SHA-256 secret fingerprints (required when `secrets` is non-empty). */
  readonly valueKey?: Uint8Array;
  /** When true, probes `metrics.k8s.io/v1beta1` in the namespace and warns if unavailable. */
  readonly hpaEnabled?: boolean;
  /** Optional custom RBAC rule subset (defaults to the full rules, with a database's if it has one). */
  readonly requiredRbacRules?: readonly RbacRuleRequirement[];
  /**
   * A resource of the plan that exists without OpsCrew's labels for this app stops the plan before
   * any change. `report` lists it among the conflicts instead, for a command that only looks.
   */
  readonly notOwn?: "refuse" | "report";
  /** With `destroy`: also the databases' volumes, with all their data, and their Secrets. */
  readonly deleteData?: boolean;
  /**
   * With `rotate`: the Job that changes the databases' passwords before any of `secrets` is written,
   * and the one-time Secret only it reads.
   */
  readonly passwords?: { readonly job: K8sResource; readonly secret: K8sPlanSecretInput };
}

/** Diff summary for one resource in {@link PlanK8sResult}. */
export interface K8sResourceDiff {
  readonly ref: K8sResourceRef;
  readonly change: "create" | "update" | "unchanged" | "delete" | "reclaim-image";
  readonly changedPaths: readonly string[];
  readonly before?: K8sResource;
  readonly after?: K8sResource;
}

/** Structured SSA 409 field-manager conflict surfaced during `dryRun=All`. */
export interface K8sFieldConflict {
  readonly ref: K8sResourceRef;
  readonly message: string;
  readonly fields: readonly string[];
}

/** Record of a container image preserved because `opscrew-ci` owns `containers[].image`. */
export interface PreservedCiImage {
  readonly ref: K8sResourceRef;
  readonly containerName: string;
  readonly liveImage?: string;
}

/** Result of {@link probeMetricsServer}. */
export interface MetricsServerProbeResult {
  readonly available: boolean;
  readonly status?: number;
  readonly reason?: string;
}

/** Result returned by {@link planK8s}. */
export interface PlanK8sResult {
  readonly plan: K8sPlan;
  readonly hash: string;
  readonly diffs: readonly K8sResourceDiff[];
  readonly conflicts: readonly K8sFieldConflict[];
  readonly warnings: readonly string[];
  readonly preservedCiImages: readonly PreservedCiImage[];
  readonly hasDestroy: boolean;
  /** Volumes of the app's databases, and their Secrets, that the plan has no place for: they stay. */
  readonly kept: readonly K8sResourceRef[];
  /** The app's volumes that may hold data a restore set aside, with that data's name. */
  readonly setAside: ReturnType<typeof setAsideOn>;
  readonly metricsAvailable?: boolean;
  /** The version of each of the plan's Secrets in the namespace, for {@link ApplyK8sOptions.seen}. */
  readonly seen: SeenSecrets;
}

/** What a plan saw of its Secrets, by name: the version of each, or `undefined` for none. */
export type SeenSecrets = Readonly<Record<string, string | undefined>>;

/** The version of a live Secret, which every change of it makes another. */
export const secretVersion = (live: K8sResource | undefined): string | undefined =>
  live === undefined ? undefined : (live.metadata.resourceVersion ?? "");

const CONTAINER_KEY_RE = /^k:\{"name":"((?:[^"\\]|\\.)*)"\}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Inspects a live Kubernetes `Deployment` or `CronJob`'s `metadata.managedFields` and returns the
 * set of container names whose `image` field is currently owned by `fieldManager` (default
 * `"opscrew-ci"`).
 */
export function managedContainerImageNames(
  liveResource: K8sResource | undefined,
  fieldManager: string = OPSCREW_CI_FIELD_MANAGER,
): Set<string> {
  const owned = new Set<string>();
  if (liveResource === undefined) return owned;
  const isDeployment = liveResource.apiVersion === "apps/v1" && liveResource.kind === "Deployment";
  const isCronJob = liveResource.apiVersion === "batch/v1" && liveResource.kind === "CronJob";
  if (!isDeployment && !isCronJob) return owned;

  for (const entry of liveResource.metadata.managedFields ?? []) {
    if (entry.manager !== fieldManager) continue;
    const fieldsV1 = asRecord(entry.fieldsV1);
    if (fieldsV1 === undefined) continue;

    let templateNode: Record<string, unknown> | undefined;
    if (isDeployment) {
      templateNode = asRecord(asRecord(fieldsV1["f:spec"])?.["f:template"]);
    } else {
      templateNode = asRecord(
        asRecord(asRecord(asRecord(fieldsV1["f:spec"])?.["f:jobTemplate"])?.["f:spec"])?.[
          "f:template"
        ],
      );
    }
    const containersNode = asRecord(asRecord(templateNode?.["f:spec"])?.["f:containers"]);
    if (containersNode === undefined) continue;

    for (const [key, child] of Object.entries(containersNode)) {
      const match = CONTAINER_KEY_RE.exec(key);
      if (match === null) continue;
      const childRec = asRecord(child);
      if (childRec !== undefined && "f:image" in childRec) {
        const containerName = JSON.parse(`"${match[1]}"`) as string;
        owned.add(containerName);
      }
    }
  }
  return owned;
}

/** Reads container `{ name, image }` entries from a `Deployment` or `CronJob` manifest. */
export function readWorkloadContainers(
  resource: K8sResource | undefined,
): Array<{ name: string; image?: string }> {
  if (resource === undefined) return [];
  const spec = asRecord(resource.spec);
  let podSpec: Record<string, unknown> | undefined;
  if (resource.apiVersion === "apps/v1" && resource.kind === "Deployment") {
    podSpec = asRecord(asRecord(spec?.template)?.spec);
  } else if (resource.apiVersion === "batch/v1" && resource.kind === "CronJob") {
    podSpec = asRecord(asRecord(asRecord(asRecord(spec?.jobTemplate)?.spec)?.template)?.spec);
  }
  const containers = podSpec?.containers;
  if (!Array.isArray(containers)) return [];
  const out: Array<{ name: string; image?: string }> = [];
  for (const item of containers) {
    const rec = asRecord(item);
    if (typeof rec?.name === "string") {
      out.push({
        name: rec.name,
        ...(typeof rec.image === "string" && { image: rec.image }),
      });
    }
  }
  return out;
}

/**
 * Returns a deep clone of `manifest` with `image` stripped from every container whose `name` is
 * in `containerNames`. Used on routine `planK8s` so post-strip manifests are bound into `K8sPlan`
 * and `applyK8s` (`force=false`) never collides with `opscrew-ci`-owned images.
 */
export function stripContainerImages(
  manifest: K8sResource,
  containerNames: ReadonlySet<string>,
): { manifest: K8sResource; stripped: string[] } {
  if (containerNames.size === 0) return { manifest: structuredClone(manifest), stripped: [] };
  const cloned = structuredClone(manifest);
  const spec = asRecord(cloned.spec);
  let podSpec: Record<string, unknown> | undefined;
  if (cloned.apiVersion === "apps/v1" && cloned.kind === "Deployment") {
    podSpec = asRecord(asRecord(spec?.template)?.spec);
  } else if (cloned.apiVersion === "batch/v1" && cloned.kind === "CronJob") {
    podSpec = asRecord(asRecord(asRecord(asRecord(spec?.jobTemplate)?.spec)?.template)?.spec);
  }
  const containers = podSpec?.containers;
  if (!Array.isArray(containers)) return { manifest: cloned, stripped: [] };

  const stripped: string[] = [];
  for (const item of containers) {
    const rec = asRecord(item);
    if (typeof rec?.name === "string" && containerNames.has(rec.name) && "image" in rec) {
      delete rec.image;
      stripped.push(rec.name);
    }
  }
  return { manifest: cloned, stripped: stripped.sort() };
}

/**
 * Builds a minimal SSA patch containing ONLY `containers[].image` for a `Deployment` or `CronJob`
 * (used by `applyCiImageUpdate`). Only for a manager that owns nothing else: Server-Side Apply
 * removes every field the manager owned before and doesn't send now.
 */
export function buildImageOnlyPatch(
  resource: Pick<K8sResource, "apiVersion" | "kind"> & {
    metadata: { name: string; namespace: string };
  },
  containers: ReadonlyArray<{ readonly name: string; readonly image: string }>,
): K8sResource {
  if (containers.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Cannot build image-only patch for ${resource.kind}/${resource.metadata.name}: no container images specified.`,
    );
  }
  const items = containers.map((c) => ({ name: c.name, image: c.image }));
  if (resource.apiVersion === "apps/v1" && resource.kind === "Deployment") {
    return {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: resource.metadata.name, namespace: resource.metadata.namespace },
      spec: {
        template: {
          spec: {
            containers: items,
          },
        },
      },
    };
  }
  if (resource.apiVersion === "batch/v1" && resource.kind === "CronJob") {
    return {
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: { name: resource.metadata.name, namespace: resource.metadata.namespace },
      spec: {
        jobTemplate: {
          spec: {
            template: {
              spec: {
                containers: items,
              },
            },
          },
        },
      },
    };
  }
  throw new OpsCrewError(
    "INVALID_INPUT",
    `Image-only SSA patches are only supported for apps/v1 Deployment and batch/v1 CronJob (got ${resource.apiVersion}/${resource.kind}).`,
  );
}

/** Probes `GET /apis/metrics.k8s.io/v1beta1/namespaces/{ns}/pods` for HPA pre-flight (`FR-11107`). */
export async function probeMetricsServer(
  client: K8sClient,
  namespace: string,
): Promise<MetricsServerProbeResult> {
  try {
    await client.requestJson<unknown>({
      method: "GET",
      path: `/apis/metrics.k8s.io/v1beta1/namespaces/${encodeURIComponent(namespace)}/pods`,
    });
    return { available: true };
  } catch (error) {
    if (error instanceof K8sApiError && (error.status === 404 || error.status === 503)) {
      return {
        available: false,
        status: error.status,
        reason: error.reason ?? `HTTP ${error.status}`,
      };
    }
    if (error instanceof K8sApiError && error.status === 403) {
      return {
        available: false,
        status: 403,
        reason: "Forbidden (metrics.k8s.io pods get/list not permitted)",
      };
    }
    throw error;
  }
}

const ownedByJob = ({ metadata }: K8sResource) =>
  metadata.ownerReferences?.some(({ kind }) => kind === "Job") === true;

/**
 * Lists all resources in `namespace` carrying OpsCrew's ownership labels
 * (`app.kubernetes.io/managed-by=opscrew,opscrew.dev/app=<app>,opscrew.dev/env=<env>`). A login
 * without a database's rights can't list StatefulSets: `onUnseen` is told. What belongs to a Job, such
 * as the network policy of a restore drill, comes and goes with it: it is listed only with the Jobs.
 */
export async function listOpsCrewResources(
  client: K8sClient,
  namespace: string,
  app: string,
  environment: string,
  options?: { includeJobs?: boolean; onUnseen?: () => void },
): Promise<K8sResource[]> {
  const selector = ownerSelector({ app, environment });
  const kinds = options?.includeJobs
    ? [...PRUNABLE_RESOURCE_KINDS, { apiVersion: "batch/v1", kind: "Job" }]
    : PRUNABLE_RESOURCE_KINDS;

  const found: K8sResource[] = [];
  for (const { apiVersion, kind } of kinds) {
    try {
      const items = await client.listResources(namespace, apiVersion, kind, {
        labelSelector: selector,
      });
      found.push(...items.filter((item) => options?.includeJobs === true || !ownedByJob(item)));
    } catch (error) {
      if (error instanceof K8sApiError && error.status === 404) continue;
      if (error instanceof K8sApiError && error.status === 403 && kind === "StatefulSet") {
        options?.onUnseen?.();
        continue;
      }
      throw error;
    }
  }
  return sortManifests(found);
}

/** Strips server-managed metadata and `.status` so diffs focus strictly on spec/data/labels. */
function normalizeForDiff(resource: K8sResource | undefined): Record<string, unknown> | undefined {
  if (resource === undefined) return undefined;
  const cloned = structuredClone(resource) as Record<string, unknown>;
  delete cloned.status;
  const meta = asRecord(cloned.metadata);
  if (meta !== undefined) {
    delete meta.managedFields;
    delete meta.resourceVersion;
    delete meta.uid;
    delete meta.generation;
    delete meta.creationTimestamp;
    delete meta.selfLink;
    if (meta.annotations && Object.keys(meta.annotations as Record<string, unknown>).length === 0) {
      delete meta.annotations;
    }
    if (meta.labels && Object.keys(meta.labels as Record<string, unknown>).length === 0) {
      delete meta.labels;
    }
  }
  return cloned;
}

/** Computes sorted dotted paths where two normalized resource objects differ. */
function diffPaths(before: unknown, after: unknown, prefix = "", out: string[] = []): string[] {
  if (canonicalJson(before) === canonicalJson(after)) return out;
  const bRec = asRecord(before);
  const aRec = asRecord(after);
  if (bRec !== undefined && aRec !== undefined) {
    const keys = new Set([...Object.keys(bRec), ...Object.keys(aRec)]);
    for (const key of [...keys].sort()) {
      const next = prefix ? `${prefix}.${key}` : key;
      diffPaths(bRec[key], aRec[key], next, out);
    }
    return out;
  }
  out.push(prefix || "(root)");
  return out;
}

/**
 * Collects every `Secret` name referenced by rendered manifests (`envFrom[].secretRef.name`,
 * `env[].valueFrom.secretKeyRef.name`, `volumes[].secret.secretName`, `imagePullSecrets[].name`,
 * and `Ingress` `spec.tls[].secretName`) so `planK8s` never prunes a referenced Secret on
 * non-destroy operations.
 */
export function referencedSecretNames(manifests: readonly K8sResource[]): Set<string> {
  const names = new Set<string>();
  const scanPodSpec = (podSpec: Record<string, unknown> | undefined) => {
    if (podSpec === undefined) return;
    for (const key of ["containers", "initContainers"] as const) {
      const list = podSpec[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const container = asRecord(item);
        const envFrom = container?.envFrom;
        if (Array.isArray(envFrom)) {
          for (const entry of envFrom) {
            const secretRef = asRecord(asRecord(entry)?.secretRef);
            if (typeof secretRef?.name === "string" && secretRef.name !== "") {
              names.add(secretRef.name);
            }
          }
        }
        const env = container?.env;
        if (Array.isArray(env)) {
          for (const entry of env) {
            const keyRef = asRecord(asRecord(asRecord(entry)?.valueFrom)?.secretKeyRef);
            if (typeof keyRef?.name === "string" && keyRef.name !== "") {
              names.add(keyRef.name);
            }
          }
        }
      }
    }
    const volumes = podSpec.volumes;
    if (Array.isArray(volumes)) {
      for (const vol of volumes) {
        const secret = asRecord(asRecord(vol)?.secret);
        if (typeof secret?.secretName === "string" && secret.secretName !== "") {
          names.add(secret.secretName);
        }
      }
    }
    const pullSecrets = podSpec.imagePullSecrets;
    if (Array.isArray(pullSecrets)) {
      for (const ref of pullSecrets) {
        const name = asRecord(ref)?.name;
        if (typeof name === "string" && name !== "") names.add(name);
      }
    }
  };

  for (const manifest of manifests) {
    const spec = asRecord(manifest.spec);
    if (manifest.kind === "Deployment" || manifest.kind === "Job" || isStatefulSet(manifest)) {
      scanPodSpec(asRecord(asRecord(spec?.template)?.spec));
    } else if (manifest.kind === "CronJob") {
      scanPodSpec(asRecord(asRecord(asRecord(asRecord(spec?.jobTemplate)?.spec)?.template)?.spec));
    } else if (manifest.kind === "Ingress") {
      const tls = spec?.tls;
      if (Array.isArray(tls)) {
        for (const entry of tls) {
          const secretName = asRecord(entry)?.secretName;
          if (typeof secretName === "string" && secretName !== "") names.add(secretName);
        }
      }
    }
  }
  return names;
}

/**
 * Plans a Kubernetes mutation (`apply`, `rotate`, `rollback`, or `destroy`):
 * 1. Verifies namespace RBAC (`SelfSubjectAccessReview` + cluster-scope over-privilege refusal).
 * 2. Verifies absence of Argo CD / Flux CD markers in the namespace.
 * 3. Probes `metrics.k8s.io/v1beta1` when `hpaEnabled: true`.
 * 4. On routine `apply`/`rotate`, strips `opscrew-ci`-owned `containers[].image` before dry-run
 *    and binds the post-strip manifests into `K8sPlan`.
 * 5. On `rollback`, takes `containers[].image` back from `opscrew-ci`: a dry-run without that image
 *    and with `force=false` first, so other managers' fields are never silently overridden, then
 *    the whole manifest with `force=true`.
 * 6. Refuses resources and Secrets that exist without OpsCrew's labels for this app: applying them
 *    would take over someone else's, and a later destroy would delete them.
 * 7. Lists OpsCrew-labeled resources in `namespace` to compute deterministic `prune[]` (never
 *    including `Namespace`, nor a database's volume and Secret, which `kept` names instead). Only a
 *    `destroy` with `deleteData` has both go, the volumes in a field of their own.
 * 8. Returns the canonical `K8sPlan`, `k8sPlanHash`, diffs, conflicts, and warnings.
 */
export async function planK8s(client: K8sClient, input: PlanK8sInput): Promise<PlanK8sResult> {
  if (!K8S_NAMESPACE_PATTERN.test(input.namespace)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Kubernetes namespace "${input.namespace}".`);
  }

  // Register all secret values before any API call so nothing can leak into errors/diagnostics.
  for (const secret of [...(input.secrets ?? []), input.passwords?.secret ?? []].flat()) {
    for (const [key, val] of Object.entries(secret.values)) {
      client.registerSecret(val, `${secret.name}.${key}`);
    }
  }

  // 1. RBAC pre-flight (refuses over-privileged credentials in every mode).
  const rbacRules =
    input.requiredRbacRules ??
    requiredRbacRules({
      includeMetrics: input.hpaEnabled === true,
      databases: needsDatabaseRights(input.manifests),
    });
  const rbacResult = await assertNamespaceRbac(client, input.namespace, rbacRules);

  // 2. GitOps conflict check.
  await assertNoGitOps(client, input.namespace);

  // 3. Optional metrics-server probe for HPA.
  const warnings: string[] = [...rbacResult.warnings];
  let metricsAvailable: boolean | undefined;
  if (input.hpaEnabled === true) {
    const probe = await probeMetricsServer(client, input.namespace);
    metricsAvailable = probe.available;
    if (!probe.available) {
      warnings.push(
        `Kubernetes metrics API (metrics.k8s.io/v1beta1) is unavailable in namespace "${input.namespace}" (${probe.reason ?? "not found"}). HorizontalPodAutoscaler will not scale until metrics-server is installed and healthy.`,
      );
    }
  }

  // 4. Build keyed HMAC-SHA-256 secret metadata (NEVER plaintext or unkeyed SHA-256).
  const inputSecrets = input.secrets ?? [];
  if ((inputSecrets.length > 0 || input.passwords !== undefined) && input.valueKey === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "A local valueKey (>= 16 bytes) is required to compute keyed HMAC-SHA-256 secret fingerprints for K8sPlan.",
    );
  }
  const planned = (sec: K8sPlanSecretInput): K8sPlanSecret => {
    const valueFingerprints = k8sSecretFingerprints(input.valueKey as Uint8Array, sec.values);
    return {
      name: sec.name,
      type: sec.type ?? "Opaque",
      ...(sec.labels !== undefined && { labels: { ...sec.labels } }),
      keys: Object.keys(valueFingerprints).sort(),
      valueFingerprints,
    };
  };
  const planSecrets: K8sPlanSecret[] = [...inputSecrets]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(planned);

  // 5. Validate, normalize namespace, strip CI-owned images (routine) or take them back (rollback), and SSA dry-run.
  const sortedInput = sortManifests(
    input.manifests.map((m) => ({
      ...structuredClone(m),
      metadata: {
        ...structuredClone(m.metadata),
        namespace: m.metadata.namespace ?? input.namespace,
      },
    })),
  );

  const boundManifests: K8sResource[] = [];
  const diffs: K8sResourceDiff[] = [];
  const conflicts: K8sFieldConflict[] = [];
  const preservedCiImages: PreservedCiImage[] = [];
  const notOwn: K8sResourceRef[] = [];
  const seen: Record<string, string | undefined> = {};
  for (const { name } of planSecrets) {
    const ref: K8sResourceRef = { apiVersion: "v1", kind: "Secret", name };
    const live = await client.getResource(input.namespace, ref);
    if (live !== undefined && !isOwnResource(live, input)) notOwn.push(ref);
    seen[name] = secretVersion(live);
  }
  if (input.passwords !== undefined) {
    const ref: K8sResourceRef = {
      apiVersion: "v1",
      kind: "Secret",
      name: input.passwords.secret.name,
    };
    const live = await client.getResource(input.namespace, ref);
    if (live !== undefined && !isOwnResource(live, input)) notOwn.push(ref);
    seen[ref.name] = secretVersion(live);
  }

  /** The volumes the plan makes new. */
  const newVolumes: K8sResource[] = [];
  for (const rendered of sortedInput) {
    let manifest = rendered;
    if (manifest.metadata.namespace !== input.namespace) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Manifest ${manifest.kind}/${manifest.metadata.name} targets namespace "${manifest.metadata.namespace}", which does not match plan namespace "${input.namespace}".`,
      );
    }
    if (
      manifest.kind === "Secret" &&
      (manifest.data !== undefined || manifest.stringData !== undefined)
    ) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Manifest Secret/${manifest.metadata.name} contains plaintext data/stringData; pass secrets through input.secrets instead.`,
      );
    }

    const ref: K8sResourceRef = {
      apiVersion: manifest.apiVersion,
      kind: manifest.kind,
      name: manifest.metadata.name,
    };
    const live = await client.getResource(input.namespace, ref);
    if (live !== undefined && !isOwnResource(live, input)) {
      notOwn.push(ref);
      boundManifests.push(manifest);
      continue;
    }
    if (isVolumeClaim(manifest)) {
      if (live === undefined) {
        newVolumes.push(manifest);
      } else {
        const problem = volumeProblem(live, manifest, (text) => client.redact(text));
        if (problem !== undefined) {
          if (input.notOwn !== "report") {
            throw new OpsCrewError("PHASE_PRECONDITION", problem.message, { hint: problem.hint });
          }
          conflicts.push({ ref, message: problem.message, fields: problem.fields });
          boundManifests.push(manifest);
          continue;
        }
        manifest = withLiveClass(live, manifest);
      }
    }
    const ciOwned = managedContainerImageNames(live, OPSCREW_CI_FIELD_MANAGER);

    let effectiveManifest = manifest;

    if (input.action === "rollback") {
      // Only a rollback takes the image back from the pipeline. The check without that image
      // (force=false) finds what other managers own; `applyK8s` repeats it before it forces.
      const release =
        ciOwned.size > 0 ? stripContainerImages(manifest, ciOwned).manifest : manifest;
      try {
        let merged = await client.applyManifest(input.namespace, release, {
          fieldManager: OPSCREW_FIELD_MANAGER,
          force: false,
          dryRun: true,
        });
        if (ciOwned.size > 0) {
          // The whole manifest, never the image alone: Server-Side Apply removes every field a
          // manager owned before and doesn't send now.
          merged = await client.applyManifest(input.namespace, manifest, {
            fieldManager: OPSCREW_FIELD_MANAGER,
            force: true,
            dryRun: true,
          });
        }
        const changed =
          live === undefined
            ? ["(new)"]
            : diffPaths(normalizeForDiff(live), normalizeForDiff(merged));
        diffs.push({
          ref,
          change:
            live === undefined
              ? "create"
              : changed.length === 0
                ? "unchanged"
                : ciOwned.size > 0
                  ? "reclaim-image"
                  : "update",
          changedPaths: changed,
          ...(live !== undefined && { before: live }),
          after: merged,
        });
      } catch (error) {
        if (error instanceof K8sApiError && error.status === 409) {
          conflicts.push({
            ref,
            message: error.message,
            fields: error.causes
              .map((c) => c.field)
              .filter((f): f is string => typeof f === "string"),
          });
        } else {
          throw error;
        }
      }
      boundManifests.push(manifest);
      continue;
    }

    // Routine apply / rotate: strip opscrew-ci-owned containers[].image BEFORE dry-run AND bind
    // the post-strip manifest into K8sPlan so applyK8s (force=false) preserves CI images and fails
    // closed if CI takes ownership between plan and apply.
    if (ciOwned.size > 0) {
      const { manifest: stripped, stripped: strippedNames } = stripContainerImages(
        manifest,
        ciOwned,
      );
      effectiveManifest = stripped;
      const liveByName = new Map(readWorkloadContainers(live).map((c) => [c.name, c.image]));
      for (const containerName of strippedNames) {
        const liveImage = liveByName.get(containerName);
        preservedCiImages.push({
          ref,
          containerName,
          ...(liveImage !== undefined && { liveImage }),
        });
      }
    }

    try {
      const merged = await client.applyManifest(input.namespace, effectiveManifest, {
        fieldManager: OPSCREW_FIELD_MANAGER,
        force: false,
        dryRun: true,
      });
      const beforeNorm = normalizeForDiff(live);
      const afterNorm = normalizeForDiff(merged);
      const changed = live === undefined ? ["(new)"] : diffPaths(beforeNorm, afterNorm);
      diffs.push({
        ref,
        change: live === undefined ? "create" : changed.length > 0 ? "update" : "unchanged",
        changedPaths: changed,
        ...(live !== undefined && { before: live }),
        after: merged,
      });
    } catch (error) {
      if (error instanceof K8sApiError && error.status === 409) {
        conflicts.push({
          ref,
          message: error.message,
          fields: error.causes
            .map((c) => c.field)
            .filter((f): f is string => typeof f === "string"),
        });
      } else {
        const growth =
          isVolumeClaim(manifest) && live !== undefined
            ? volumeGrowthError(error, live, manifest)
            : undefined;
        throw growth ?? error;
      }
    }

    boundManifests.push(effectiveManifest);
  }

  if (notOwn.length > 0 && input.notOwn !== "report") {
    throw notOwnError(input.namespace, input, notOwn);
  }
  for (const ref of notOwn) {
    conflicts.push({ ref, message: "OpsCrew didn't make it for this app", fields: [] });
  }

  // 6. Compute deterministic prune[] from live OpsCrew-labeled resources in namespace.
  const desiredKeys = new Set<string>();
  for (const m of boundManifests) {
    desiredKeys.add(`${m.apiVersion}|${m.kind}|${m.metadata.name}`);
  }
  for (const s of planSecrets) {
    desiredKeys.add(`v1|Secret|${s.name}`);
  }
  // Never prune any Secret still referenced by a rendered manifest or release Job on non-destroy.
  if (input.action !== "destroy") {
    const referenced = referencedSecretNames([
      ...boundManifests,
      ...(input.releaseJob !== undefined ? [input.releaseJob] : []),
    ]);
    for (const secretName of referenced) {
      desiredKeys.add(`v1|Secret|${secretName}`);
    }
  }

  let unseenDatabases = false;
  const liveOwned = await listOpsCrewResources(
    client,
    input.namespace,
    input.app,
    input.environment,
    {
      includeJobs: input.action === "destroy",
      onUnseen: () => {
        unseenDatabases = true;
      },
    },
  );
  const deleteData = input.action === "destroy" && input.deleteData === true;
  let unseenVolumes = false;
  const volumes = await listVolumes(client, input.namespace, () => {
    unseenVolumes = true;
  });
  if (deleteData) {
    if (volumes.length > 0 || liveOwned.some(isDatabaseResource)) {
      const rules = requiredRbacRules({ databases: true });
      await assertNamespaceRbac(client, input.namespace, rules).catch((error: unknown) => {
        if (!(error instanceof OpsCrewError)) throw error;
        // The role's file has these rights only while the plan has a database.
        throw new OpsCrewError(error.code, error.message, {
          hint: `${error.hint} If the plan has no database any more, run the command without --delete-data, then delete what is left with your admin context: kubectl delete pvc,secret -n ${input.namespace} -l ${ownerSelector(input)},${OPSCREW_COMPONENT_LABEL}=${OPSCREW_DATABASE_COMPONENT}. That deletes the data for good.`,
          cause: error,
        });
      });
    } else if (unseenVolumes) {
      warnings.push(
        `OpsCrew's login may not see volumes in namespace "${input.namespace}", so it deletes none. If a database of the app ever ran there, look with your admin context: kubectl get pvc -n ${input.namespace} -l ${ownerSelector(input)}.`,
      );
    }
  }
  const ownVolumes = volumes.filter((volume) => isOwnResource(volume, input));
  const isDesired = (item: K8sResource) =>
    desiredKeys.has(`${item.apiVersion}|${item.kind}|${item.metadata.name}`);
  // A rotation or a rollback has only a part of the app in its manifests, and deletes nothing.
  const kept =
    ADDS_ONLY.has(input.action) || deleteData
      ? []
      : keptDatabaseResources(ownVolumes, liveOwned, isDesired);
  const others = volumes.filter((volume) => !isDesired(volume));
  const newDatabases = newVolumes.filter(isDatabaseResource);
  if (newDatabases.length > 0 && others.length > 0) {
    warnings.push(newVolumeWarning(input.namespace, newDatabases, others));
  }
  for (const { metadata } of newDatabases) {
    const database = metadata.labels?.[OPSCREW_DATABASE_LABEL] ?? "";
    const secret = liveOwned.find(
      (item) =>
        item.kind === "Secret" &&
        isDatabaseResource(item) &&
        item.metadata.labels?.[OPSCREW_DATABASE_LABEL] === database,
    );
    if (secret === undefined) continue;
    warnings.push(
      `The database "${database}" has a Secret in namespace "${input.namespace}" but no volume, so it starts with a new, empty one. A run that stopped before it made the volume leaves the same, and then nothing is lost. If the database held data, someone deleted its volume: don't approve this before you know which it is.`,
    );
  }
  if (unseenDatabases && liveOwned.some((i) => i.kind === "Service" && isDatabaseResource(i))) {
    warnings.push(
      `A database of the app may still run in namespace "${input.namespace}", but OpsCrew's login there may not see it, so it stays. Stop it with your admin context: kubectl delete statefulset -n ${input.namespace} -l ${ownerSelector(input)}. Its volume stays.`,
    );
  }

  const prune: K8sResourceRef[] = ADDS_ONLY.has(input.action)
    ? []
    : sortResourceRefs(
        liveOwned
          .filter((item) => {
            if (item.kind === "Namespace") return false;
            // A database's password stays with its volume: the data can't be read without it.
            if (item.kind === "Secret" && isDatabaseResource(item) && !deleteData) return false;
            // Nor do the passwords of an unfinished rotation: the database may take only those.
            if (
              item.metadata.labels?.[OPSCREW_COMPONENT_LABEL] === OPSCREW_PASSWORDS_COMPONENT &&
              !deleteData
            ) {
              return false;
            }
            return !isDesired(item);
          })
          .map((item) => ({
            apiVersion: item.apiVersion,
            kind: item.kind,
            name: item.metadata.name,
          })),
      );

  for (const ref of prune) {
    diffs.push({ ref, change: "delete", changedPaths: ["(deleted)"] });
  }
  const deleteVolumes = deleteData
    ? ownVolumes
        .map(({ metadata: { name, uid } }) => ({ name, uid: uid ?? "" }))
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const deleteScratch = ADDS_ONLY.has(input.action)
    ? []
    : (await scratchVolumes(client, input.namespace, input))
        .filter((volume) => !isDesired(volume))
        .map(({ metadata: { name, uid } }) => ({ name, uid: uid ?? "" }))
        .sort((a, b) => a.name.localeCompare(b.name));
  for (const { name } of [...deleteVolumes, ...deleteScratch]) {
    diffs.push({
      ref: { ...K8S_VOLUME_CLAIM, name },
      change: "delete",
      changedPaths: ["(deleted)"],
    });
  }

  // 7. Build canonical K8sPlan and compute its SHA-256 hash.
  const inNamespace = (job: K8sResource): K8sResource => ({
    ...structuredClone(job),
    metadata: {
      ...structuredClone(job.metadata),
      namespace: job.metadata.namespace ?? input.namespace,
    },
  });

  const plan = parseK8sPlan({
    schemaVersion: K8S_PLAN_SCHEMA_VERSION,
    action: input.action,
    app: input.app,
    environment: input.environment,
    clusterServer: client.clusterServer,
    clusterCaSha256: client.clusterCaSha256,
    namespace: input.namespace,
    ...(input.releaseJob !== undefined && { releaseJob: inNamespace(input.releaseJob) }),
    manifests: sortManifests(boundManifests),
    secrets: planSecrets,
    prune,
    ...(newVolumes.length > 0 && {
      newVolumes: newVolumes.map(({ metadata }) => metadata.name).sort(),
    }),
    ...(deleteVolumes.length > 0 && { deleteVolumes }),
    ...(deleteScratch.length > 0 && { deleteScratch }),
    ...(input.passwords !== undefined && {
      passwords: {
        job: inNamespace(input.passwords.job),
        secret: planned(input.passwords.secret),
      },
    }),
  });

  const hash = k8sPlanHash(plan);
  return {
    plan,
    hash,
    diffs,
    conflicts,
    warnings,
    preservedCiImages,
    hasDestroy: deletesAnything(plan),
    kept,
    setAside: setAsideOn(ownVolumes),
    seen,
    ...(metricsAvailable !== undefined && { metricsAvailable }),
  };
}
