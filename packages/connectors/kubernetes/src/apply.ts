import { durationText, isPlanHash, OpsCrewError, realSleep } from "@opscrew/core";
import {
  assertSameVolumes,
  deleteVolume,
  isDatabaseResource,
  isStatefulSet,
  isVolumeClaim,
  K8S_VOLUME_CLAIM,
  needsDatabaseRights,
  volumeProblem,
  waitForStatefulSet,
} from "./database";
import { databaseImage } from "./database-status";
import { assertNoGitOps } from "./gitops";
import {
  deletesAnything,
  type K8sPlan,
  type K8sPlanAction,
  type K8sPlanSecret,
  k8sPlanHash,
  k8sSecretFingerprints,
  parseK8sPlan,
} from "./hash";
import { assertNotHeld, markReadyImage } from "./hold";
import { assertOwnResources, type K8sResourceOwner, ownerLabels, ownerSelector } from "./ownership";
import {
  buildImageOnlyPatch,
  managedContainerImageNames,
  type SeenSecrets,
  secretVersion,
  stripContainerImages,
} from "./plan";
import { assertNamespaceRbac, type RbacRuleRequirement, requiredRbacRules } from "./rbac";
import {
  assertNoDatabaseJob,
  assertNoOtherRelease,
  runPasswordsJob,
  runReleaseJob,
} from "./release-job";
import { assertScratchVolumes, endDrills } from "./scratch";
import {
  K8sApiError,
  type K8sClient,
  type K8sResource,
  type K8sResourceRef,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_FIELD_MANAGER,
} from "./types";

const DEFAULT_ROLLOUT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_ROLLOUT_INTERVAL_MS = 2_000;

/**
 * Timing options for release Job & Deployment rollout polling (injectable for tests). A release Job
 * is waited for until its own deadline, whatever `timeoutMs` says.
 */
export interface K8sWaitOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Options passed to {@link applyK8s}. */
export interface ApplyK8sOptions {
  /** SHA-256 hash approved by the user (`k8s-apply`). Refuses any mismatch. */
  readonly approvedHash: string;
  /** Required (`true`) whenever `plan.prune` is non-empty or `plan.action === "destroy"`. */
  readonly allowDestroy?: boolean;
  /** Typed confirmation phrase required whenever `allowDestroy` is required. */
  readonly confirmPhrase?: string;
  /** Expected confirmation phrase (defaults to `plan.namespace`). */
  readonly expectedConfirmPhrase?: string;
  /** Plaintext secret values supplied in memory, keyed by Secret name -> key -> value. */
  readonly secrets?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Local value key used to verify `plan.secrets[].valueFingerprints` before any API write. */
  readonly valueKey?: Uint8Array;
  /** Optional custom RBAC rule subset (defaults to the full rules, with a database's if it has one). */
  readonly requiredRbacRules?: readonly RbacRuleRequirement[];
  /** Wait/poll controls for databases, release Jobs and Deployment rollouts. */
  readonly wait?: K8sWaitOptions;
  /**
   * Deployments whose rollout isn't waited for: their pods can't start yet, since the app's first
   * image doesn't exist until its first deploy.
   */
  readonly awaitingImage?: ReadonlySet<string>;
  /**
   * What the plan saw of its Secrets (`PlanK8sResult.seen`). Each is looked at again right before it
   * is written, and one that changed since stops the run: another computer may have rotated it.
   */
  readonly seen?: SeenSecrets;
  /** Called once every check passed, right before the first change to the cluster. */
  readonly onFirstChange?: () => void;
}

/** Redacted summary returned by {@link applyK8s} (zero secret values). */
export interface ApplyK8sResult {
  readonly planHash: string;
  readonly action: K8sPlanAction;
  readonly namespace: string;
  /** Names only — NEVER secret values. */
  readonly secretsApplied: readonly string[];
  readonly releaseJobCompleted?: string;
  readonly reclaimedImages: readonly K8sResourceRef[];
  readonly applied: readonly K8sResourceRef[];
  readonly pruned: readonly K8sResourceRef[];
  /** The volumes of `plan.deleteVolumes` that are gone, by name. */
  readonly deletedVolumes: readonly string[];
  /** Those the cluster was told to delete, which go once their database's Pod is gone. */
  readonly leavingVolumes: readonly string[];
}

/** Input for {@link applyCiImageUpdate} (CI-only minimal image patch). */
export interface CiImageUpdateInput {
  readonly namespace: string;
  /** Whose workload it is: one without OpsCrew's labels for it is refused. */
  readonly owner: K8sResourceOwner;
  readonly target: {
    readonly apiVersion: "apps/v1" | "batch/v1";
    readonly kind: "Deployment" | "CronJob";
    readonly name: string;
  };
  readonly containers: ReadonlyArray<{ readonly name: string; readonly image: string }>;
  readonly requiredRbacRules?: readonly RbacRuleRequirement[];
  readonly wait?: K8sWaitOptions;
}

/** Result of {@link applyCiImageUpdate}. */
export interface CiImageUpdateResult {
  readonly ref: K8sResourceRef;
  readonly updatedContainers: readonly string[];
}

/**
 * Waits until an `apps/v1` `Deployment` rollout completes: the controller saw this generation,
 * every wanted replica is updated and available, and no pod of the release before it is left.
 * Fails fast on `ProgressDeadlineExceeded`, once the controller saw this generation: before that
 * the condition belongs to an earlier rollout.
 */
export async function waitForDeploymentRollout(
  client: K8sClient,
  namespace: string,
  name: string,
  options: K8sWaitOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ROLLOUT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_ROLLOUT_INTERVAL_MS;
  const startedAt = now();

  for (;;) {
    const dep = await client.getResource(namespace, {
      apiVersion: "apps/v1",
      kind: "Deployment",
      name,
    });
    if (dep !== undefined) {
      const generation = dep.metadata.generation ?? 1;
      const spec = (dep.spec ?? {}) as Record<string, unknown>;
      const status = (dep.status ?? {}) as Record<string, unknown>;
      const observedGeneration =
        typeof status.observedGeneration === "number" ? status.observedGeneration : 0;
      const desired =
        typeof spec.replicas === "number"
          ? spec.replicas
          : typeof status.replicas === "number"
            ? status.replicas
            : 1;
      const observed = observedGeneration >= generation;
      const total = typeof status.replicas === "number" ? status.replicas : 0;
      const updated = typeof status.updatedReplicas === "number" ? status.updatedReplicas : 0;
      const available = typeof status.availableReplicas === "number" ? status.availableReplicas : 0;
      const conditions = Array.isArray(status.conditions)
        ? (status.conditions as Array<Record<string, unknown>>)
        : [];

      const progressing = conditions.find((c) => c.type === "Progressing");
      if (
        observed &&
        progressing?.status === "False" &&
        progressing?.reason === "ProgressDeadlineExceeded"
      ) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `Deployment "${name}" in namespace "${namespace}" exceeded its progress deadline.`,
          {
            hint: `Run \`opscrew status\` and \`opscrew logs\` to inspect failing pods in namespace "${namespace}".`,
          },
        );
      }

      const availableCond = conditions.find((c) => c.type === "Available");
      const ready =
        observed &&
        updated >= desired &&
        total <= updated &&
        available >= desired &&
        (availableCond === undefined || availableCond.status === "True");
      if (ready) return;
    }

    if (now() - startedAt >= timeoutMs) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Deployment "${name}" in namespace "${namespace}" did not become ready within ${durationText(timeoutMs)}.`,
        {
          hint: `Run \`opscrew status\` and \`opscrew logs\` to inspect pod readiness in namespace "${namespace}".`,
        },
      );
    }

    await sleep(intervalMs);
  }
}

/**
 * Verifies every secret in `plan.secrets` against the caller's in-memory `secrets` using
 * `valueKey` (HMAC-SHA-256) before any Kubernetes API mutation.
 */
function verifyAndRegisterSecrets(
  client: K8sClient,
  plan: K8sPlan,
  secrets: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  valueKey: Uint8Array | undefined,
): void {
  if (secrets !== undefined) {
    for (const [secName, entries] of Object.entries(secrets)) {
      for (const [k, v] of Object.entries(entries)) {
        client.registerSecret(v, `${secName}.${k}`);
      }
    }
  }
  const all = [...plan.secrets, ...(plan.passwords === undefined ? [] : [plan.passwords.secret])];
  if (all.length === 0) return;

  if (valueKey === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This Kubernetes plan binds secret value fingerprints, but valueKey was not provided, so OpsCrew changes nothing.",
      { hint: "Supply the project's local value key to verify secrets against the approved plan." },
    );
  }

  for (const planned of all) {
    const provided = secrets?.[planned.name];
    if (provided === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Secret "${planned.name}" is listed in the approved plan, but its values were not supplied in memory.`,
        { hint: "Supply the values for every managed Secret before applying the plan." },
      );
    }
    const providedKeys = Object.keys(provided).sort();
    if (
      providedKeys.length !== planned.keys.length ||
      providedKeys.some((k, i) => k !== planned.keys[i])
    ) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `Secret "${planned.name}" keys do not match the approved Kubernetes plan, so OpsCrew changes nothing.`,
        { hint: "Generate a fresh Kubernetes plan with the current secret keys and approve it." },
      );
    }
    const computed = k8sSecretFingerprints(valueKey, provided);
    for (const key of planned.keys) {
      if (computed[key] !== planned.valueFingerprints[key]) {
        throw new OpsCrewError(
          "PLAN_HASH_MISMATCH",
          `Secret "${planned.name}" values do not match the fingerprints in the approved Kubernetes plan, so OpsCrew changes nothing.`,
          {
            hint: "Generate a fresh Kubernetes plan with the current secret values and approve it.",
          },
        );
      }
    }
  }
}

/** A Secret that changed since the plan saw it; `state` says what this run did so far. */
function secretChanged(namespace: string, name: string, state: string, cause?: unknown) {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `Secret "${name}" in namespace "${namespace}" changed after this was planned: another computer or a person wrote it. OpsCrew would have put older values back. ${state}`,
    {
      hint: "Find out who changed it, then run the command again: it compares the values first and says what to do.",
      cause,
    },
  );
}

/** Stops when one of `secrets` isn't the one the plan saw any more. */
async function assertSeen(
  client: K8sClient,
  namespace: string,
  secrets: readonly K8sPlanSecret[],
  seen: SeenSecrets,
  state: string,
): Promise<void> {
  for (const { name } of secrets) {
    const live = await client.getResource(namespace, { apiVersion: "v1", kind: "Secret", name });
    if (secretVersion(live) !== seen[name]) throw secretChanged(namespace, name, state);
  }
}

/**
 * Executes a hash-approved {@link K8sPlan} against `client`:
 * 1. Validates `plan` schema and checks `k8sPlanHash(plan) === approvedHash`.
 * 2. Verifies `clusterServer`, `clusterCaSha256`, and `namespace` match the live client.
 * 3. Enforces `allowDestroy` + typed confirmation when `prune[]` is non-empty or `action === "destroy"`.
 * 4. Verifies secret HMAC-SHA-256 fingerprints in memory (zero plaintext in plan or logs).
 * 5. Re-verifies namespace RBAC (refusing over-privileged credentials) and GitOps absence, that
 *    every resource it writes is this app's own, and that no other release `Job` of it runs.
 * 6. With `passwords`, runs the `Job` that changes them in the databases, from a Secret that belongs
 *    to it. Then upserts managed `Secret`s in memory over TLS, unless one changed since `seen`, and
 *    deletes the Job with its Secret; a run that stops before keeps both.
 * 7. Applies the objects of the app's databases, StatefulSets last, and waits until each is ready,
 *    then runs
 *    `releaseJob` to completion (stopping with redacted logs on failure BEFORE touching workloads).
 * 8. Applies `plan.manifests[]` via SSA (`fieldManager=opscrew`, `force=false`), failing closed
 *    on 409 if another manager changed ownership since plan time. A `rollback` takes
 *    `containers[].image` back from `opscrew-ci` with `force=true`, once a dry-run without that
 *    image found nothing another manager owns.
 * 9. Waits for `Deployment` rollouts and deletes `prune[]` (NEVER deleting the `Namespace`), then
 *    `deleteVolumes[]` and `deleteScratch[]`, each only while it is the very volume the plan named.
 */
export async function applyK8s(
  client: K8sClient,
  plan: K8sPlan,
  options: ApplyK8sOptions,
): Promise<ApplyK8sResult> {
  const valid = parseK8sPlan(plan);
  const actualHash = k8sPlanHash(valid);

  // 1. Hash check.
  if (!isPlanHash(options.approvedHash) || options.approvedHash.toLowerCase() !== actualHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "This Kubernetes plan does not match the approved SHA-256 hash, so OpsCrew changes nothing in the cluster.",
      { hint: "Inspect the current Kubernetes plan and approve its exact SHA-256 hash." },
    );
  }

  // 2. Cluster server & CA pin check.
  if (valid.clusterServer !== client.clusterServer) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Plan targets cluster "${valid.clusterServer}", but the connected client points to "${client.clusterServer}". OpsCrew changes nothing.`,
      { hint: "Switch to the intended cluster context or generate a fresh plan for this cluster." },
    );
  }
  if (valid.clusterCaSha256 !== client.clusterCaSha256) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cluster CA certificate fingerprint does not match the approved Kubernetes plan, so OpsCrew changes nothing.",
      {
        hint: "Verify the cluster CA certificate has not been tampered with, then generate and approve a fresh plan.",
      },
    );
  }

  // 3. Destructive confirmation gate.
  if (deletesAnything(valid)) {
    const expectedPhrase = options.expectedConfirmPhrase ?? valid.namespace;
    if (options.allowDestroy !== true) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `This Kubernetes plan deletes ${valid.prune.length} resource${valid.prune.length === 1 ? "" : "s"} in namespace "${valid.namespace}", but allowDestroy was not granted.`,
        {
          hint: `Review the prune/delete list and confirm interactively by typing "${expectedPhrase}".`,
        },
      );
    }
    if ((options.confirmPhrase ?? "").trim() !== expectedPhrase) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Destructive confirmation phrase did not match "${expectedPhrase}", so OpsCrew changes nothing in namespace "${valid.namespace}".`,
        { hint: `Type "${expectedPhrase}" exactly to approve resource deletion.` },
      );
    }
  }

  // 4. Secret verification & registration.
  verifyAndRegisterSecrets(client, valid, options.secrets, options.valueKey);

  // 5. Re-verify RBAC, GitOps absence and that no restore holds the app right before mutation.
  await assertNamespaceRbac(
    client,
    valid.namespace,
    options.requiredRbacRules ??
      requiredRbacRules({
        databases:
          valid.deleteVolumes !== undefined ||
          valid.deleteScratch !== undefined ||
          needsDatabaseRights([...valid.manifests, ...valid.prune]),
      }),
  );
  await assertNoGitOps(client, valid.namespace);
  await assertNotHeld(client, valid.namespace, valid);
  for (const volume of valid.manifests.filter(isVolumeClaim)) {
    const { apiVersion, kind, metadata } = volume;
    const ref = { apiVersion, kind, name: metadata.name };
    const live = await client.getResource(valid.namespace, ref);
    if (
      live === undefined &&
      isDatabaseResource(volume) &&
      valid.newVolumes?.includes(metadata.name) !== true
    ) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The volume "${metadata.name}" was in namespace "${valid.namespace}" when this was planned, and is gone now: someone deleted it. OpsCrew would have made a new, empty one in its place. Nothing was changed.`,
        {
          hint: `Find out who deleted it and whether its disk is still there (\`kubectl get pv\`) before you run the command again: the new plan then starts the database empty.`,
        },
      );
    }
    const problem =
      live === undefined ? undefined : volumeProblem(live, volume, (text) => client.redact(text));
    if (problem !== undefined) {
      throw new OpsCrewError("PHASE_PRECONDITION", problem.message, { hint: problem.hint });
    }
  }
  await assertSameVolumes(client, valid.namespace, valid, valid.deleteVolumes ?? []);
  await assertScratchVolumes(client, valid.namespace, valid, valid.deleteScratch ?? []);
  await assertOwnResources(client, valid.namespace, valid, [
    ...[...valid.secrets, valid.passwords?.secret ?? []]
      .flat()
      .map(({ name }) => ({ apiVersion: "v1", kind: "Secret", name })),
    ...valid.manifests.map(({ apiVersion, kind, metadata }) => ({
      apiVersion,
      kind,
      name: metadata.name,
    })),
  ]);
  if (valid.releaseJob !== undefined) {
    await assertNoOtherRelease(client, valid.namespace, valid.releaseJob);
  }
  if (valid.passwords !== undefined) {
    await assertNoDatabaseJob(client, valid.namespace, valid.passwords.job);
  }
  const { seen } = options;
  if (seen !== undefined) {
    const all = [...valid.secrets, ...(valid.passwords ? [valid.passwords.secret] : [])];
    await assertSeen(client, valid.namespace, all, seen, "Nothing was changed.");
  }
  let begun = false;
  const changing = () => {
    if (!begun) options.onFirstChange?.();
    begun = true;
  };

  const pruned: K8sResourceRef[] = [];
  const prune = async (ref: K8sResourceRef) => {
    if (pruned.includes(ref)) return;
    if (ref.kind === "Namespace") {
      throw new OpsCrewError("PHASE_PRECONDITION", "Refusing to delete a Namespace resource.");
    }
    const deleteQuery =
      ref.apiVersion === "batch/v1" && ref.kind === "Job"
        ? { propagationPolicy: "Background" }
        : undefined;
    changing();
    const outcome = await client.deleteResource(valid.namespace, ref, deleteQuery);
    if (outcome === "deleted") {
      pruned.push(ref);
    }
  };
  // A drill that runs ends first: what follows changes the policies of its network.
  await endDrills(client, valid.namespace, valid, valid.prune, prune, options.wait);

  // 6. Upsert managed Secrets in memory over TLS (base64 data never logged or returned).
  const secretResource = (
    plannedSecret: K8sPlanSecret,
    metadata: Partial<K8sResource["metadata"]>,
  ): K8sResource => {
    const plain = options.secrets?.[plannedSecret.name] ?? {};
    const encodedData: Record<string, string> = {};
    for (const key of plannedSecret.keys) {
      encodedData[key] = Buffer.from(plain[key] ?? "", "utf8").toString("base64");
    }
    return {
      apiVersion: "v1",
      kind: "Secret",
      type: plannedSecret.type,
      metadata: {
        name: plannedSecret.name,
        namespace: valid.namespace,
        ...metadata,
        labels: {
          ...ownerLabels(valid),
          ...(plannedSecret.labels ?? {}),
        },
      },
      data: encodedData,
    };
  };
  const upsert = async (plannedSecret: K8sPlanSecret, version?: string) => {
    // With the version, the API refuses a Secret that changed in this very moment.
    const resource = secretResource(plannedSecret, version ? { resourceVersion: version } : {});
    changing();
    try {
      await client.applyManifest(valid.namespace, resource, {
        fieldManager: OPSCREW_FIELD_MANAGER,
        force: true,
      });
    } catch (error) {
      if (!version || !(error instanceof K8sApiError && error.status === 409)) throw error;
      throw secretChanged(valid.namespace, plannedSecret.name, "It was not written.", error);
    }
  };
  const dropSecret = async ({ name }: K8sPlanSecret) => {
    await client.deleteResource(valid.namespace, { apiVersion: "v1", kind: "Secret", name });
  };
  const dropPasswords = async () => {
    if (valid.passwords === undefined) return;
    const { job, secret } = valid.passwords;
    await dropSecret(secret);
    await client.deleteResource(
      valid.namespace,
      { apiVersion: "batch/v1", kind: "Job", name: job.metadata.name },
      { propagationPolicy: "Background" },
    );
  };
  if (valid.passwords !== undefined) {
    const { job, secret } = valid.passwords;
    await runPasswordsJob(client, valid.namespace, job, {
      ...options.wait,
      // Only one computer can make the Job, and its Pod changes nothing before it has this Secret.
      created: async ({ apiVersion, kind, metadata: { name, uid = "" } }) => {
        await dropSecret(secret);
        const owned = { ownerReferences: [{ apiVersion, kind, name, uid }] };
        changing();
        await client.createResource(valid.namespace, secretResource(secret, owned));
      },
    });
    if (seen !== undefined) {
      const now = "The database has its new passwords, and no Secret was written.";
      await assertSeen(client, valid.namespace, valid.secrets, seen, now);
    }
  }
  const secretsApplied: string[] = [];
  for (const planned of valid.secrets) {
    await upsert(planned, seen?.[planned.name]);
    secretsApplied.push(planned.name);
  }
  // Nothing is in it any more that the Secrets above don't have. What stays here goes at the end.
  await dropPasswords().catch(() => undefined);

  // Applies one planned manifest with force=false (fails closed on unexpected 409 conflicts). A
  // rollback also takes the image back where the deploy workflow set it.
  const reclaimedImages: K8sResourceRef[] = [];
  const applied: K8sResourceRef[] = [];
  const deploymentsToWait: string[] = [];
  const applyPlanned = async (manifest: K8sResource) => {
    const ref: K8sResourceRef = {
      apiVersion: manifest.apiVersion,
      kind: manifest.kind,
      name: manifest.metadata.name,
    };
    const ciOwned =
      valid.action === "rollback"
        ? managedContainerImageNames(
            await client.getResource(valid.namespace, ref),
            OPSCREW_CI_FIELD_MANAGER,
          )
        : new Set<string>();
    try {
      if (ciOwned.size > 0) {
        // Whatever else another manager owns by now stops the rollback here, before the force.
        await client.applyManifest(
          valid.namespace,
          stripContainerImages(manifest, ciOwned).manifest,
          { fieldManager: OPSCREW_FIELD_MANAGER, force: false, dryRun: true },
        );
      }
      changing();
      await client.applyManifest(valid.namespace, manifest, {
        fieldManager: OPSCREW_FIELD_MANAGER,
        force: ciOwned.size > 0,
      });
    } catch (error) {
      if (error instanceof K8sApiError && error.status === 409) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `SSA field-manager conflict while applying ${ref.kind}/${ref.name} in namespace "${valid.namespace}": another manager (such as ${OPSCREW_CI_FIELD_MANAGER} or a manual edit) changed field ownership after the plan was created.`,
          {
            hint: "Run a fresh Kubernetes plan so OpsCrew can reconcile current field ownership and approve the new hash.",
            cause: error,
          },
        );
      }
      throw error;
    }
    if (ciOwned.size > 0) reclaimedImages.push(ref);
    applied.push(ref);
    if (manifest.apiVersion === "apps/v1" && manifest.kind === "Deployment") {
      deploymentsToWait.push(manifest.metadata.name);
    }
  };

  // 7. The databases first, as the release command needs them, then the release Job to completion
  // BEFORE touching any Deployment or CronJob.
  const databases = valid.manifests.filter(isDatabaseResource);
  const sets = databases.filter(isStatefulSet);
  // A StatefulSet last: its Pod reads the setup's ConfigMap once, when it starts, so a run that
  // stops before this one still restarts it the next time.
  for (const manifest of databases.filter((one) => !isStatefulSet(one))) {
    await applyPlanned(manifest);
  }
  for (const manifest of sets) await applyPlanned(manifest);
  for (const set of sets) {
    const { name } = set.metadata;
    await waitForStatefulSet(client, valid.namespace, name, options.wait);
    const image = databaseImage(set);
    if (image !== undefined) await markReadyImage(client, valid.namespace, name, image);
  }
  let releaseJobCompleted: string | undefined;
  if (valid.releaseJob !== undefined) {
    changing();
    const jobRes = await runReleaseJob(client, valid.namespace, valid.releaseJob, options.wait);
    releaseJobCompleted = jobRes.jobName;
  }

  // 8. Everything else.
  for (const manifest of valid.manifests) {
    if (!isDatabaseResource(manifest)) await applyPlanned(manifest);
  }

  // 9. Wait for Deployment rollouts.
  for (const depName of deploymentsToWait) {
    if (options.awaitingImage?.has(depName) === true) continue;
    await waitForDeploymentRollout(client, valid.namespace, depName, options.wait);
  }

  // 10. Prune / delete listed resources (NEVER deleting Namespace).
  // A volume goes after the database that uses it, and its passwords only after the volume: a run
  // that stops in between leaves the data readable.
  const volumes = valid.deleteVolumes ?? [];
  const isPassword = ({ kind, name }: K8sResourceRef) =>
    kind === "Secret" && volumes.some((volume) => volume.name === name);
  for (const ref of valid.prune.filter((one) => !isPassword(one))) await prune(ref);
  const deletedVolumes: string[] = [];
  const leavingVolumes: string[] = [];
  for (const volume of volumes) {
    changing();
    const gone = await deleteVolume(client, valid.namespace, volume, options.wait);
    (gone ? deletedVolumes : leavingVolumes).push(volume.name);
  }
  for (const ref of valid.prune.filter(isPassword)) await prune(ref);
  for (const { name, uid } of valid.deleteScratch ?? []) {
    changing();
    // It goes once no drill's pod uses it any more, and nothing here waits for that.
    await client.deleteResource(valid.namespace, { ...K8S_VOLUME_CLAIM, name }, undefined, { uid });
  }
  await dropPasswords();

  return {
    planHash: actualHash,
    action: valid.action,
    namespace: valid.namespace,
    secretsApplied,
    ...(releaseJobCompleted !== undefined && { releaseJobCompleted }),
    reclaimedImages,
    applied,
    pruned,
    deletedVolumes,
    leavingVolumes,
  };
}

/**
 * Whether OpsCrew created `cronJob` suspended, to wait for the app's first image: a job started
 * before it never gets its image, and holds back every later run. One the user suspended is theirs.
 */
function waitsForImage(cronJob: K8sResource | undefined): boolean {
  const spec = (cronJob?.spec ?? {}) as Record<string, unknown>;
  return (
    spec.suspend === true &&
    (cronJob?.metadata.managedFields ?? []).some(({ manager, fieldsV1 }) => {
      const owned = (fieldsV1 as Record<string, unknown> | undefined)?.["f:spec"];
      return (
        manager === OPSCREW_FIELD_MANAGER &&
        (owned as Record<string, unknown> | undefined)?.["f:suspend"] !== undefined
      );
    })
  );
}

/**
 * Starts the schedule of the app's cron jobs that waited for its first image and that no image
 * update started: those that call the app instead of running its image.
 */
export async function startWaitingCronJobs(
  client: K8sClient,
  input: { readonly namespace: string; readonly app: string; readonly environment: string },
): Promise<string[]> {
  const cronJobs = await client.listResources(input.namespace, "batch/v1", "CronJob", {
    labelSelector: ownerSelector(input),
  });
  const started: string[] = [];
  for (const cronJob of cronJobs.filter(waitsForImage)) {
    const { name } = cronJob.metadata;
    await client.applyManifest(
      input.namespace,
      {
        apiVersion: "batch/v1",
        kind: "CronJob",
        metadata: { name, namespace: input.namespace },
        spec: { suspend: false },
      },
      { fieldManager: OPSCREW_CI_FIELD_MANAGER, force: true },
    );
    started.push(name);
  }
  return started;
}

/**
 * CI-only image digest update: re-checks namespace RBAC and GitOps absence, then sends a minimal
 * SSA patch with `fieldManager=opscrew-ci&force=true` updating ONLY `containers[].image`.
 *
 * Cleanly takes ownership of `containers[].image` from `opscrew` with no 409 while leaving all
 * `opscrew`-owned fields (probes, `resources`, `securityContext`, `envFrom`,
 * `opscrew.dev/secret-hash`) untouched (ADR 0046, `FR-11110`). A CronJob that waited for the app's
 * first image also starts its schedule.
 */
export async function applyCiImageUpdate(
  client: K8sClient,
  input: CiImageUpdateInput,
): Promise<CiImageUpdateResult> {
  await assertNamespaceRbac(client, input.namespace, input.requiredRbacRules);
  await assertNoGitOps(client, input.namespace);
  await assertOwnResources(client, input.namespace, input.owner, [input.target]);

  const patch = buildImageOnlyPatch(
    {
      apiVersion: input.target.apiVersion,
      kind: input.target.kind,
      metadata: { name: input.target.name, namespace: input.namespace },
    },
    input.containers,
  );

  const waiting =
    input.target.kind === "CronJob" &&
    waitsForImage(await client.getResource(input.namespace, input.target));
  const manifest: K8sResource = waiting
    ? { ...patch, spec: { ...(patch.spec as Record<string, unknown>), suspend: false } }
    : patch;
  await client.applyManifest(input.namespace, manifest, {
    fieldManager: OPSCREW_CI_FIELD_MANAGER,
    force: true,
  });

  if (input.target.apiVersion === "apps/v1" && input.target.kind === "Deployment") {
    await waitForDeploymentRollout(client, input.namespace, input.target.name, input.wait);
  }

  return {
    ref: {
      apiVersion: input.target.apiVersion,
      kind: input.target.kind,
      name: input.target.name,
    },
    updatedContainers: input.containers.map((c) => c.name),
  };
}
