import {
  applyK8s,
  assertNotHeld,
  type K8sClient,
  type K8sPlanSecretInput,
  type K8sResource,
  type K8sWaitOptions,
  k8sSecretAggregateHash,
  OPSCREW_FIELD_MANAGER,
  planK8s,
  readWorkloadContainers,
  type SeenSecrets,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
import {
  injectSecretHashAnnotation,
  isPlaceholderImageDigest,
  k8sAppSecretName,
  k8sDatabaseName,
  k8sDatabaseSecret,
  k8sOffsiteSecretName,
  k8sReleaseSecretName,
  k8sTunnelSecretName,
  kubernetesTarget,
  kubernetesWebAddress,
  releaseVariables,
  requireKubernetesSupport,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { kubernetesDisclosureLines } from "../design/kubernetes";
import { approvalEntry, type PlanApproval, PlanRefusedError } from "../shared";
import { approveAndWriteRenderedFiles } from "../shared/files";
import { snapshotBeforeClusterRelease } from "../snapshot/kubernetes";
import {
  deployedImage,
  describeK8sPlan,
  ensureK8sValueKey,
  type ResolvedK8sClient,
  readKubernetesRecord,
  resolveK8sClient,
  saveK8sPlan,
  writeKubernetesRecord,
} from "./kubernetes-client";
import { assertNoCopiesKey, drillWayOutWarnings } from "./kubernetes-drills";
import { type AppManifests, renderAppManifests } from "./kubernetes-manifests";
import { offsiteSecretNote } from "./kubernetes-offsite";
import type { PullSecret } from "./kubernetes-registry";
import { buildAppEnvironment } from "./secrets";
import type { ProvisionOptions, ProvisionResult, ProvisionServices } from "./types";

export {
  describeK8sPlan,
  ensureK8sValueKey,
  K8S_ENV_IMAGE,
  type KubernetesDeploymentRecord,
  KubernetesDeploymentRecordSchema,
  type KubernetesServices,
  k8sPlanFile,
  k8sValueKeyFile,
  kubernetesRecordFile,
  type ResolvedK8sClient,
  readKubernetesRecord,
  readSavedK8sPlan,
  releaseRunIdFromImage,
  resolveK8sClient,
  resolveKubernetesImage,
  saveK8sPlan,
  writeKubernetesRecord,
} from "./kubernetes-client";

/** In-memory secret bundle for `planK8s` and `applyK8s` (never persisted to disk or Git). */
export interface BuiltK8sSecrets {
  readonly planSecrets: readonly K8sPlanSecretInput[];
  readonly secretValues: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly aggregateHash: string;
}

/**
 * Builds all in-memory Kubernetes Secrets for `plan`, registers every value with `deps.redactor`,
 * and computes the keyed aggregate `opscrew.dev/secret-hash`. A database in the namespace has a
 * Secret of its own, and the release command one with the databases' owner login.
 */
export async function buildK8sSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  valueKey: Uint8Array,
  services: ProvisionServices,
  options: {
    tunnelToken?: string;
    pull?: K8sPlanSecretInput;
    /** The login of the place the snapshots go to, and the key they are encrypted to. */
    offsite?: () => Promise<Record<string, string>>;
    /** Only what the app's own pods read: no database's Secret, nor the release's. */
    appOnly?: true;
  } = {},
): Promise<BuiltK8sSecrets> {
  const target = kubernetesTarget(plan);
  const appEnv = await buildAppEnvironment(deps, plan, services, plan.dns.domain, {
    // Only `opscrew rotate app` asks for these alone, and it looked for an unfinished one itself.
    ...(options.appOnly === true && { rotating: true }),
  });
  const planSecrets: K8sPlanSecretInput[] = [];
  const secretValues: Record<string, Record<string, string>> = {};

  const appSecretName = k8sAppSecretName(plan);
  const appValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(appEnv.values.app)) {
    deps.redactor.addLiteral(v, k);
    appValues[k] = v;
  }
  planSecrets.push({ name: appSecretName, type: "Opaque", values: appValues });
  secretValues[appSecretName] = appValues;

  if (target.tunnel === "cloudflare") {
    const token =
      options.tunnelToken ?? services.kubernetes?.tunnelToken ?? deps.env.OPSCREW_TUNNEL_TOKEN;
    if (token === undefined || token.trim() === "") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Cloudflare Tunnel is enabled (target.tunnel: "cloudflare"), but no tunnel token is available for Secret "${k8sTunnelSecretName(plan)}". Nothing was changed.`,
        {
          hint: `With the domain on Cloudflare (dns.provider: cloudflare), \`opscrew provision\` creates the tunnel. For a tunnel of your own, route its hostname to ${kubernetesWebAddress(plan)}, set its token in OPSCREW_TUNNEL_TOKEN and run \`opscrew provision\` again.`,
        },
      );
    }
    const trimmed = token.trim();
    deps.redactor.addLiteral(trimmed, "tunnel_token");
    const tunnelSecretName = k8sTunnelSecretName(plan);
    planSecrets.push({
      name: tunnelSecretName,
      type: "Opaque",
      values: { TUNNEL_TOKEN: trimmed },
    });
    secretValues[tunnelSecretName] = { TUNNEL_TOKEN: trimmed };
  }

  // What follows isn't in the hash: the app's running pods don't read it, so a new one restarts none.
  const aggregateHash = k8sSecretAggregateHash(valueKey, planSecrets);
  if (options.appOnly === true) {
    await assertNoCopiesKey(deps, plan, secretValues);
    return { planSecrets, secretValues, aggregateHash };
  }
  const generated = appEnv.values.services;
  for (const service of kubernetesDatabases(plan)) {
    const secret = k8sDatabaseSecret(plan, service, generated[service.name] ?? {});
    planSecrets.push(secret);
    secretValues[secret.name] = secret.values;
  }
  const releaseSecret = k8sReleaseSecretName(plan);
  if (releaseSecret !== undefined) {
    const values = releaseVariables(plan, (service, name) => {
      const value = generated[service.name]?.[name];
      if (value === undefined) {
        throw new OpsCrewError("INTERNAL", `The ${name} of ${service.name} wasn't generated.`);
      }
      return value;
    });
    planSecrets.push({ name: releaseSecret, type: "Opaque", values });
    secretValues[releaseSecret] = values;
  }
  const offsiteSecret = k8sOffsiteSecretName(plan);
  if (offsiteSecret !== undefined) {
    if (options.offsite === undefined) {
      throw new OpsCrewError("INTERNAL", `Nothing gives the Secret ${offsiteSecret} its values.`);
    }
    // Last: the recovery copy it may make has the values above in it.
    const values = await options.offsite();
    planSecrets.push({ name: offsiteSecret, type: "Opaque", values });
    secretValues[offsiteSecret] = values;
  }
  if (options.pull !== undefined) {
    planSecrets.push(options.pull);
    secretValues[options.pull.name] = { ...options.pull.values };
  }
  await assertNoCopiesKey(deps, plan, secretValues);
  return { planSecrets, secretValues, aggregateHash };
}

/** What the flow around the cluster's part of provision gives it. */
export interface KubernetesInput {
  /** The connection, when the caller made it already. */
  readonly resolved?: ResolvedK8sClient;
  /** The namespace's Secrets as they were when this computer's values were compared with them. */
  readonly seen?: SeenSecrets;
  /** The token of the tunnel OpsCrew created for the app. */
  readonly tunnelToken?: string;
  /** The Secret the pods pull the app's image with; absent, the namespace's stays as it is. */
  readonly pull?: PullSecret;
  /** What the Secret of the snapshots' place holds, with `snapshots.offsite` in the plan. */
  readonly offsite?: () => Promise<Record<string, string>>;
  /** The command again for this environment (`opscrew provision --env staging`). */
  readonly command?: string;
}

/** The cluster's part of a provision run. */
export interface KubernetesOutcome {
  /** What the cluster's plan and its approval came to, for the run's result. */
  readonly result: ProvisionResult;
  /** The manifests as rendered and written. */
  readonly manifests: AppManifests;
  readonly approval?: PlanApproval;
}

/** The image the app's web workload has after `plan`: CI's while it holds the field. */
function imageAfter(
  manifests: AppManifests,
  preserved: readonly { ref: { kind: string }; containerName: string; liveImage?: string }[],
): string | undefined {
  const kept = preserved.some(
    ({ ref, containerName }) => ref.kind === "Deployment" && containerName === "web",
  );
  if (kept) return deployedImage(manifests.live);
  return manifests.awaitingFirstImage ? undefined : manifests.image;
}

/** The Deployments whose image is the placeholder: their pods can't start before the first deploy. */
function awaitingDeployments(manifests: readonly K8sResource[]): Set<string> {
  return new Set(
    manifests.flatMap((manifest) =>
      manifest.kind === "Deployment" &&
      readWorkloadContainers(manifest).some(
        ({ image }) => image !== undefined && isPlaceholderImageDigest(image),
      )
        ? [manifest.metadata.name]
        : [],
    ),
  );
}

/** Whether the Secret `name` in the namespace holds exactly `values` already. */
async function holdsAlready(
  client: K8sClient,
  namespace: string,
  name: string,
  values: Readonly<Record<string, string>>,
): Promise<boolean> {
  const live = await client.getResource(namespace, { apiVersion: "v1", kind: "Secret", name });
  const data = (live as { data?: Record<string, string> } | undefined)?.data;
  return (
    data !== undefined &&
    Object.entries(values).every(
      ([key, value]) => data[key] === Buffer.from(value, "utf8").toString("base64"),
    )
  );
}

/** The snapshot before this run starts another version of the app: its words, and how to take it. */
interface ReleaseSnapshot {
  /** What the approval says of it: that it is taken, or why not. */
  note: string;
  /** Takes it; absent when none is taken. */
  take?: () => Promise<void>;
}

/**
 * With `deploy.snapshots: true`, what becomes of the snapshot before this run starts another version of
 * the app; undefined when it starts none. One that fails stops the run with nothing applied.
 */
async function releaseSnapshot(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    client: K8sClient;
    bundle: AppManifests["bundle"];
    secrets: BuiltK8sSecrets;
    image: string | undefined;
    previous: string | undefined;
    command: string;
    wait: K8sWaitOptions | undefined;
  },
): Promise<ReleaseSnapshot | undefined> {
  const { client, secrets, image, previous } = input;
  const job = input.bundle.snapshotJob as unknown as K8sResource | undefined;
  if (job === undefined || image === undefined) return undefined;
  if (previous === undefined || previous === image) return undefined;
  const { namespace } = kubernetesTarget(plan);
  const needs = [
    ...kubernetesDatabases(plan).map((service) => k8sDatabaseName(plan, service)),
    k8sOffsiteSecretName(plan) ?? [],
  ].flat();
  for (const name of needs) {
    if (await holdsAlready(client, namespace, name, secrets.secretValues[name] ?? {})) continue;
    return {
      note: `No snapshot is taken before this release: what it needs (the Secret ${name}) only comes into the namespace, or changes, with this run. To have one, bring the new image with a later run.`,
    };
  }
  const take = async () => {
    deps.reporter.step("Taking a snapshot before the release");
    const taken = await snapshotBeforeClusterRelease(client, {
      namespace,
      job,
      image,
      previous,
      again: `run \`${input.command}\` again`,
      say: (line) => deps.reporter.info(deps.redactor.redact(line)),
      wait: input.wait,
    });
    if (taken !== undefined) deps.reporter.info(deps.redactor.redact(taken));
  };
  return {
    note: "OpsCrew takes a snapshot of the databases before this release. If it fails, nothing is applied.",
    take,
  };
}

/** What the plan says before the app's first image exists. */
export const FIRST_DEPLOY_NOTE =
  "The app has no image yet: the deploy workflow builds the first one once its pull request is merged. Until then the app's pods wait for it (Kubernetes shows ErrImagePull or ImagePullBackOff), and no release command runs.";

/**
 * The cluster's part of provision for `target.provider: "kubernetes"` (ADR 0046): renders and
 * writes the manifests (no secret in them), makes the Secrets in memory, plans against the
 * namespace (`planK8s`: RBAC, GitOps, a server-side dry run) and applies the plan after its
 * `k8s-apply` approval, bound to the plan's hash. With `planOnly` it stops with the plan saved.
 *
 * Before the app's first image exists, the workloads go in with a placeholder that no registry
 * has: the first deploy replaces it as every later one replaces the image before.
 */
export async function provisionKubernetes(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions = {},
  input: KubernetesInput = {},
): Promise<KubernetesOutcome> {
  requireKubernetesSupport(plan);
  const target = kubernetesTarget(plan);
  const services = options.services ?? {};
  const k8sServices = services.kubernetes;
  const command = input.command ?? "opscrew provision";

  for (const note of kubernetesDisclosureLines(target, plan.app.healthCheck !== undefined)) {
    deps.reporter.info(note);
  }
  const { client, contextName } =
    input.resolved ?? (await resolveK8sClient(deps, plan, k8sServices));
  await assertNotHeld(client, target.namespace, {
    app: plan.app.name,
    environment: deps.paths.environment,
  });

  // 1. The manifests, without secrets or anything made from them.
  const manifests = await renderAppManifests(deps, plan, {
    client,
    services: k8sServices,
    ...(options.image !== undefined && { image: options.image }),
    user: "dockerfile",
  });
  const { bundle, awaitingFirstImage } = manifests;
  await assertNoCopiesKey(deps, plan, {
    "The app's manifests": { all: JSON.stringify(bundle.manifests) },
  });
  await approveAndWriteRenderedFiles(deps, deps.paths.root, [...manifests.files], {
    what: "the Kubernetes manifests and bootstrap RBAC",
  });

  // 2. The Secrets, in memory, and their keyed hash on the pods.
  const valueKey = await ensureK8sValueKey(deps, k8sServices?.randomBytes);
  const secrets = await buildK8sSecrets(deps, plan, valueKey, services, {
    ...(input.tunnelToken !== undefined && { tunnelToken: input.tunnelToken }),
    ...(input.pull !== undefined && { pull: input.pull.secret }),
    ...(input.offsite !== undefined && { offsite: input.offsite }),
  });
  const offsiteSecret = k8sOffsiteSecretName(plan);

  // 3. The plan.
  deps.reporter.step(`Planning Kubernetes workloads in namespace "${target.namespace}"`);
  const planned = await planK8s(client, {
    action: "apply",
    app: plan.app.name,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: injectSecretHashAnnotation(
      bundle.manifests,
      secrets.aggregateHash,
    ) as unknown as readonly K8sResource[],
    // Without an image there is nothing to run the release command with.
    ...(bundle.releaseJob !== undefined &&
      !awaitingFirstImage && { releaseJob: bundle.releaseJob as unknown as K8sResource }),
    secrets: secrets.planSecrets,
    valueKey,
    hpaEnabled: target.hpa !== undefined,
  });
  const before = await readKubernetesRecord(deps.paths).catch(() => undefined);
  const warnings = [
    ...planned.warnings,
    ...(await drillWayOutWarnings(client, plan, bundle.manifests)),
  ];
  if (planned.plan.newVolumes !== undefined && before && before.namespace !== target.namespace) {
    warnings.push(
      `This computer last put the app in namespace "${before.namespace}". What a database has there stays there: the one in "${target.namespace}" starts empty.`,
    );
  }
  for (const warning of [...manifests.warnings, ...warnings]) {
    deps.reporter.warn(deps.redactor.redact(warning));
  }
  if (planned.conflicts.length > 0) {
    const details = planned.conflicts
      .map(
        (c) =>
          `${c.ref.kind}/${c.ref.name}${c.fields.length > 0 ? ` (${c.fields.join(", ")})` : ""}: ${c.message}`,
      )
      .join("; ");
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server-Side Apply dry-run found field-manager conflicts in namespace "${target.namespace}": ${deps.redactor.redact(details)}. Nothing was changed.`,
      {
        hint: `Resolve the conflicting manual or controller edits in the namespace, then run \`${command}\` again.`,
      },
    );
  }
  const image = imageAfter(manifests, planned.preservedCiImages);
  if (options.image !== undefined && image !== undefined && image !== options.image.trim()) {
    deps.reporter.warn(
      `The deploy workflow set the app's image, so this plan keeps ${image}. To run another one, use \`${command.replace("provision", "rollback")} --to ${options.image.trim()}\`.`,
    );
  }

  const snapshot = await releaseSnapshot(deps, plan, {
    client,
    bundle,
    secrets,
    image,
    previous: deployedImage(manifests.live),
    command,
    wait: k8sServices?.wait,
  });
  await saveK8sPlan(deps.paths, planned.plan, planned.hash);
  const details = deps.redactor.redact(
    [
      describeK8sPlan({ ...planned, warnings }, plan),
      ...(input.pull === undefined ? [] : [input.pull.note]),
      ...(offsiteSecret === undefined ? [] : [offsiteSecretNote(plan, offsiteSecret)]),
      ...(awaitingFirstImage ? [FIRST_DEPLOY_NOTE] : []),
      ...(snapshot === undefined ? [] : [snapshot.note]),
    ].join("\n"),
  );
  deps.reporter.info(details);
  if (options.planOnly === true) {
    deps.reporter.info(
      `Saved the Kubernetes plan (hash ${planned.hash}); nothing in namespace "${target.namespace}" was changed.`,
    );
    return {
      manifests,
      result: {
        applied: false,
        k8sPlanHash: planned.hash,
        k8sApplied: false,
        ...(planned.hasDestroy && {
          typedNames: { [planned.hash]: { phrase: plan.app.name, deletes: true } },
        }),
        outputs: {},
      },
    };
  }

  // 4. The approval, then the apply.
  const approval = await deps.approvals.request({
    kind: "k8s-apply",
    title: `Apply Kubernetes manifests for ${plan.app.name} in namespace "${target.namespace}"`,
    details,
    planHash: planned.hash,
    ...(planned.hasDestroy && { allowDestroy: true, confirmPhrase: plan.app.name }),
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "Kubernetes plan",
      ...(approval.reason !== undefined && { reason: approval.reason }),
      unchanged: `Nothing in namespace "${target.namespace}" was changed.`,
      hint: `To apply it later without prompts, run: ${command} --approve ${planned.hash}${planned.hasDestroy ? ` --confirm ${plan.app.name}` : ""}`,
    });
  }
  await deps.approvals.assertApprovedK8sPlan(planned.hash, { allowDestroy: planned.hasDestroy });
  await snapshot?.take?.();
  deps.reporter.step(`Applying Kubernetes manifests to namespace "${target.namespace}"`);
  const applied = await applyK8s(client, planned.plan, {
    approvedHash: planned.hash,
    allowDestroy: planned.hasDestroy,
    ...(planned.hasDestroy && {
      confirmPhrase: plan.app.name,
      expectedConfirmPhrase: plan.app.name,
    }),
    secrets: secrets.secretValues,
    valueKey,
    seen: { ...planned.seen, ...input.seen },
    awaitingImage: awaitingDeployments(planned.plan.manifests as readonly K8sResource[]),
    ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
  });
  await deps.audit.append({
    kind: "provider-call",
    actor: OPSCREW_FIELD_MANAGER,
    action: "apply Kubernetes plan",
    target: "kubernetes",
    decision: "allow",
    detail: `namespace=${target.namespace} applied=${applied.applied.length} secrets=${applied.secretsApplied.length} pruned=${applied.pruned.length} hash=${applied.planHash.slice(0, 12)}`,
  });

  // 5. What this computer remembers of the cluster, never a secret.
  const { lastDeployedDigest, previousDigests = [], ...rest } = before ?? {};
  const previous = [
    ...(lastDeployedDigest === undefined ? [] : [lastDeployedDigest]),
    ...previousDigests,
  ]
    .filter((digest, index, all) => digest !== image && all.indexOf(digest) === index)
    .slice(0, 10);
  await writeKubernetesRecord(deps.paths, {
    ...rest,
    clusterServer: client.clusterServer,
    clusterCaSha256: client.clusterCaSha256,
    namespace: target.namespace,
    ...(contextName !== undefined && { contextName }),
    ...(image !== undefined && { lastDeployedDigest: image }),
    ...(previous.length > 0 && { previousDigests: previous }),
    lastPlanHash: planned.hash,
    updatedAt: deps.clock.now().toISOString(),
  });
  deps.reporter.success(
    `Applied ${applied.applied.length} Kubernetes resource${applied.applied.length === 1 ? "" : "s"} in namespace "${target.namespace}".`,
  );
  return {
    manifests,
    approval: approvalEntry(approval),
    result: {
      applied: applied.applied.length > 0 || applied.pruned.length > 0,
      k8sPlanHash: planned.hash,
      k8sApplied: true,
      outputs: { namespace: target.namespace },
    },
  };
}
