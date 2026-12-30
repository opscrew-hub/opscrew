import { join } from "node:path";
import {
  applyK8s,
  type K8sPlanSecretInput,
  type K8sResource,
  k8sSecretAggregateHash,
  OPSCREW_SECRET_HASH_ANNOTATION,
  planK8s,
} from "@opscrew/connector-kubernetes";
import { exists, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  injectSecretHashAnnotation,
  k8sAppSecretName,
  k8sReleaseDbSecretName,
  k8sTunnelSecretName,
  kubernetesTarget,
  kubernetesWebAddress,
  renderKubernetesManifests,
  requireKubernetesSupport,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  kubernetesDisclosureLines,
  renderKubernetesBootstrapFile,
} from "../design/kubernetes";
import { approvalEntry, PlanRefusedError } from "../shared/approvals";
import { chooseEngine, stringOutput } from "../shared/engine";
import { approveAndWriteRenderedFiles } from "../shared/files";
import { writePlanIfChanged } from "../shared/plan-file";
import {
  describeK8sPlan,
  ensureK8sValueKey,
  readKubernetesRecord,
  releaseRunIdFromImage,
  resolveK8sClient,
  resolveKubernetesImage,
  resolveKubernetesRepoCoords,
  saveK8sPlan,
  writeKubernetesRecord,
} from "./kubernetes-client";
import { findSavedPlan, planAndApply } from "./plan-apply";
import { buildAppEnvironment } from "./secrets";
import { deploymentRecord } from "./steps";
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
  resolveKubernetesRepoCoords,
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
 * and computes the keyed aggregate `opscrew.dev/secret-hash`.
 */
export async function buildK8sSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  valueKey: Uint8Array,
  services: ProvisionServices,
  options: { tunnelToken?: string } = {},
): Promise<BuiltK8sSecrets> {
  const target = kubernetesTarget(plan);
  const appEnv = await buildAppEnvironment(deps, plan, services, plan.dns.domain);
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

  const releaseDbSecrets = services.kubernetes?.releaseDbSecrets;
  if (releaseDbSecrets !== undefined && Object.keys(releaseDbSecrets).length > 0) {
    const releaseSecretName = k8sReleaseDbSecretName(plan);
    const copy: Record<string, string> = {};
    for (const [k, v] of Object.entries(releaseDbSecrets)) {
      deps.redactor.addLiteral(v, `${releaseSecretName}.${k}`);
      copy[k] = v;
    }
    planSecrets.push({ name: releaseSecretName, type: "Opaque", values: copy });
    secretValues[releaseSecretName] = copy;
  }

  if (target.tunnel === "cloudflare") {
    const token =
      options.tunnelToken ?? services.kubernetes?.tunnelToken ?? deps.env.OPSCREW_TUNNEL_TOKEN;
    if (token === undefined || token.trim() === "") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Cloudflare Tunnel is enabled (target.tunnel: "cloudflare"), but no tunnel token is available for Secret "${k8sTunnelSecretName(plan)}". Nothing was changed.`,
        {
          hint: `Create the tunnel in Cloudflare and route its hostname to ${kubernetesWebAddress(plan)}, then set its token in OPSCREW_TUNNEL_TOKEN and run \`opscrew provision\` again. OpsCrew doesn't create the tunnel for a cluster.`,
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

  const aggregateHash = k8sSecretAggregateHash(valueKey, planSecrets);
  return { planSecrets, secretValues, aggregateHash };
}

/** True when `plan` has external Cloudflare DNS or Tunnel infrastructure beside the cluster. */
function hasExternalInfra(plan: DeployPlan): boolean {
  const target = kubernetesTarget(plan);
  return plan.dns.provider === "cloudflare" || target.tunnel === "cloudflare";
}

/**
 * True when `<infra>/main.tf` is one OpsCrew wrote for a server this app had before: planning it
 * again would create that server. OpsCrew writes none for a cluster, so any other is the user's own.
 */
async function isEarlierServerInfra(file: string): Promise<boolean> {
  const text = await readTextIfExists(file);
  return text !== undefined && /^# Generated by OpsCrew from /m.test(text);
}

/** Extracts the pinned image digest from the rendered web Deployment manifest, if present. */
function extractWebImageDigest(manifests: readonly K8sResource[]): string | undefined {
  for (const obj of manifests) {
    if (obj.apiVersion === "apps/v1" && obj.kind === "Deployment") {
      const spec = obj.spec as Record<string, unknown> | undefined;
      const template = spec?.template as Record<string, unknown> | undefined;
      const podSpec = template?.spec as Record<string, unknown> | undefined;
      const containers = podSpec?.containers as Array<Record<string, unknown>> | undefined;
      const web = containers?.find((c) => c.name === "web");
      if (typeof web?.image === "string") return web.image;
    }
  }
  return undefined;
}

/**
 * Provisions a Kubernetes single-namespace deployment (`target.provider: "kubernetes"`, ADR 0046,
 * T11109):
 * 1. Validates Kubernetes plan support and reports operational/security disclosures (etcd
 *    encryption, single-namespace RBAC scope, token expiry, HPA `metrics-server`, Ingress class).
 * 2. Orchestrates optional external infrastructure (`iac-apply` when Cloudflare DNS/Tunnel IaC
 *    files or engine are configured).
 * 3. Renders deterministic committed YAML (`opscrew/k8s/*.yaml` + `bootstrap-rbac.yaml`) with ZERO
 *    plaintext secrets and ZERO `opscrew.dev/secret-hash` annotations.
 * 4. Builds managed Secrets in memory, injects the keyed `opscrew.dev/secret-hash` ONLY into
 *    in-memory manifests, and runs `planK8s` (RBAC pre-flight + GitOps refusal + `metrics-server`
 *    probe + SSA dry-run + keyed HMAC secret fingerprints).
 * 5. Supports `--plan-only` (returning `k8sPlanHash` and any external `planHash`) and `--approve
 *    <hash>` (`k8s-apply`, hash-bound, with `allowDestroy` + typed confirmation when pruning).
 * 6. Executes `applyK8s`, records strictly non-secret metadata in `.opscrew/kubernetes.<env>.json`,
 *    and updates `opscrew/plan.yaml`.
 */
export async function provisionKubernetes(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions = {},
): Promise<ProvisionResult> {
  requireKubernetesSupport(plan);
  const target = kubernetesTarget(plan);
  const services = options.services ?? {};
  const k8sServices = services.kubernetes;

  // 1. Report mandatory Kubernetes operational & security disclosures.
  for (const note of kubernetesDisclosureLines(target, plan.app.healthCheck !== undefined)) {
    deps.reporter.info(note);
  }

  // 2. Orchestrate optional external infrastructure (Cloudflare DNS / Tunnel) via `iac-apply`.
  let externalPlanHash: string | undefined;
  let externalApplied = false;
  let externalOutputs: Record<string, unknown> = {};
  const infraDir = join(deps.paths.root, plan.infra.dir);
  const mainFile = join(infraDir, "main.tf");
  const earlierServer = await isEarlierServerInfra(mainFile);
  if (earlierServer) {
    deps.reporter.info(
      `${plan.infra.dir}/main.tf describes the server this app had before, so OpsCrew doesn't run it for the cluster. Delete that folder once you no longer need it.`,
    );
  }
  const runExternalIac =
    hasExternalInfra(plan) &&
    !earlierServer &&
    (services.engine !== undefined || (await exists(mainFile)));

  if (runExternalIac) {
    deps.reporter.step("Planning external infrastructure (Cloudflare DNS / Tunnel)");
    const engine = await chooseEngine(deps, options.engine ?? plan.infra.engine, services.engine);
    const savedExternalHash = (
      await Promise.all(
        (options.approveHashes ?? []).map(async (hash) =>
          (await findSavedPlan(deps.paths.files.plansDir, hash)) !== undefined ? hash : undefined,
        ),
      )
    ).find((h): h is string => h !== undefined);

    const iacResult = await planAndApply(deps, {
      engine,
      dir: infraDir,
      deployPlan: plan,
      files: [],
      env: { ...deps.env },
      planOnly: options.planOnly === true,
      ...(savedExternalHash !== undefined ? { approvePlanHash: savedExternalHash } : {}),
      phase: "provision",
      approvalTitle: `Apply external infrastructure for ${plan.app.name} (Kubernetes target)`,
      costDelta: null,
    });
    externalPlanHash = iacResult.planHash;
    externalApplied = iacResult.applied;
    externalOutputs = iacResult.outputs;
    // In `--plan-only`, read existing IaC state outputs (if any) so `tunnel_token` stays
    // deterministic between `--plan-only` and `--approve` (B4).
    if (
      target.tunnel === "cloudflare" &&
      stringOutput(externalOutputs, "tunnel_token") === undefined
    ) {
      const existingOutputs = await engine
        .output(infraDir, { env: { ...deps.env } })
        .catch(() => ({}));
      const existingToken = stringOutput(existingOutputs, "tunnel_token");
      if (existingToken !== undefined) {
        externalOutputs = { ...externalOutputs, tunnel_token: existingToken };
      }
    }
  }

  // 3. Resolve a real pinned image digest & repository coordinates (refusing placeholders, B1),
  //    then render committed YAML (`opscrew/k8s/*.yaml` + `bootstrap-rbac.yaml`, zero secrets).
  const resolvedImage = await resolveKubernetesImage(deps, plan, {
    ...(options.image !== undefined && { image: options.image }),
    ...(k8sServices !== undefined && { services: k8sServices }),
  });
  const repoCoords = await resolveKubernetesRepoCoords(deps, plan, k8sServices, resolvedImage);
  const releaseRunId = releaseRunIdFromImage(resolvedImage);
  const bundle = renderKubernetesManifests(
    plan,
    { github: repoCoords },
    {
      image: resolvedImage,
      releaseRunId,
      ...(k8sServices?.releaseDbSecrets !== undefined &&
        Object.keys(k8sServices.releaseDbSecrets).length > 0 && {
          separateReleaseDbLogin: true,
        }),
    },
  );
  const bootstrapFile = renderKubernetesBootstrapFile(plan);
  const committedFiles = [...bundle.files, bootstrapFile];

  // Defense-in-depth: never commit secret-hash annotations to Git.
  for (const file of committedFiles) {
    if (file.content.includes(OPSCREW_SECRET_HASH_ANNOTATION)) {
      throw new OpsCrewError(
        "INTERNAL",
        `Refusing to write ${file.path}: committed Kubernetes manifests must omit ${OPSCREW_SECRET_HASH_ANNOTATION}.`,
      );
    }
  }

  await approveAndWriteRenderedFiles(deps, deps.paths.root, committedFiles, {
    what: "the Kubernetes manifests and bootstrap RBAC",
  });

  // 4. Build in-memory Secrets + keyed `opscrew.dev/secret-hash` (in memory only).
  const valueKey = await ensureK8sValueKey(deps, k8sServices?.randomBytes);
  const tunnelToken =
    stringOutput(externalOutputs, "tunnel_token") ??
    k8sServices?.tunnelToken ??
    deps.env.OPSCREW_TUNNEL_TOKEN;
  // S1: On a fresh `--plan-only` with `target.tunnel === "cloudflare"` before the external
  // Cloudflare Tunnel infrastructure plan has been applied, return the external `planHash`
  // cleanly and defer the Kubernetes plan until the tunnel token exists.
  if (
    target.tunnel === "cloudflare" &&
    (tunnelToken === undefined || tunnelToken.trim() === "") &&
    options.planOnly === true &&
    externalPlanHash !== undefined &&
    !externalApplied
  ) {
    deps.reporter.info(`Saved the external infrastructure plan (${externalPlanHash}).`);
    return {
      applied: false,
      planHash: externalPlanHash,
      k8sApplied: false,
      outputs: externalOutputs,
      later: [
        {
          plan: `Kubernetes plan for namespace "${target.namespace}"`,
          why: "the Cloudflare Tunnel token is created when the external infrastructure plan is applied",
        },
      ],
    };
  }
  const builtSecrets = await buildK8sSecrets(deps, plan, valueKey, services, {
    ...(tunnelToken !== undefined && { tunnelToken }),
  });

  const inMemoryManifests = injectSecretHashAnnotation(
    bundle.manifests,
    builtSecrets.aggregateHash,
  );

  // 5. Connect to cluster and run `planK8s` (RBAC + GitOps + metrics-server + SSA dry-run).
  deps.reporter.step(`Planning Kubernetes workloads in namespace "${target.namespace}"`);
  const { client, contextName } = await resolveK8sClient(deps, plan, k8sServices);
  const planResult = await planK8s(client, {
    action: "apply",
    app: plan.app.name,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: inMemoryManifests as unknown as readonly K8sResource[],
    ...(bundle.releaseJob !== undefined && {
      releaseJob: bundle.releaseJob as unknown as K8sResource,
    }),
    secrets: builtSecrets.planSecrets,
    valueKey,
    hpaEnabled: target.hpa !== undefined,
  });

  for (const warning of [...bundle.warnings, ...planResult.warnings]) {
    deps.reporter.warn(deps.redactor.redact(warning));
  }

  if (planResult.conflicts.length > 0) {
    const details = planResult.conflicts
      .map(
        (c) =>
          `${c.ref.kind}/${c.ref.name}${c.fields.length > 0 ? ` (${c.fields.join(", ")})` : ""}: ${c.message}`,
      )
      .join("; ");
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server-Side Apply dry-run found field-manager conflicts in namespace "${target.namespace}": ${deps.redactor.redact(details)}. Nothing was changed.`,
      {
        hint: "Resolve the conflicting manual or controller edits in the namespace, then run `opscrew provision` again.",
      },
    );
  }

  await saveK8sPlan(deps.paths, planResult.plan, planResult.hash);
  const details = deps.redactor.redact(describeK8sPlan(planResult, plan));
  deps.reporter.info(details);

  // 6. `--plan-only`: stop after saving and printing the plan hash(es).
  if (options.planOnly === true) {
    deps.reporter.info(
      `Saved the Kubernetes plan (hash ${planResult.hash}); nothing in namespace "${target.namespace}" was changed.`,
    );
    return {
      applied: false,
      ...(externalPlanHash !== undefined && { planHash: externalPlanHash }),
      k8sPlanHash: planResult.hash,
      k8sApplied: false,
      ...(planResult.hasDestroy && {
        typedNames: { [planResult.hash]: { phrase: plan.app.name, deletes: true } },
      }),
      outputs: externalOutputs,
    };
  }

  // 7. Request hash-bound `k8s-apply` approval.
  const approval = await deps.approvals.request({
    kind: "k8s-apply",
    title: `Apply Kubernetes manifests for ${plan.app.name} in namespace "${target.namespace}"`,
    details,
    planHash: planResult.hash,
    ...(planResult.hasDestroy && {
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    }),
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "Kubernetes plan",
      ...(approval.reason !== undefined && { reason: approval.reason }),
      unchanged: `Nothing in namespace "${target.namespace}" was changed.`,
      hint: `To apply it later without prompts, run: opscrew provision --approve ${planResult.hash}${planResult.hasDestroy ? ` --confirm ${plan.app.name}` : ""}`,
    });
  }
  await deps.approvals.assertApprovedK8sPlan(planResult.hash, {
    allowDestroy: planResult.hasDestroy,
  });

  // 8. Execute approved `K8sPlan` via `applyK8s`.
  deps.reporter.step(`Applying Kubernetes manifests to namespace "${target.namespace}"`);
  const applyResult = await applyK8s(client, planResult.plan, {
    approvedHash: planResult.hash,
    allowDestroy: planResult.hasDestroy,
    ...(planResult.hasDestroy && {
      confirmPhrase: plan.app.name,
      expectedConfirmPhrase: plan.app.name,
    }),
    secrets: builtSecrets.secretValues,
    valueKey,
    ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
  });

  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "apply Kubernetes plan",
    target: "kubernetes",
    decision: "allow",
    detail: `namespace=${target.namespace} applied=${applyResult.applied.length} secrets=${applyResult.secretsApplied.length} pruned=${applyResult.pruned.length} hash=${applyResult.planHash.slice(0, 12)}`,
  });

  // 9. Persist non-secret cluster metadata to `.opscrew/kubernetes.<env>.json` and update plan.yaml.
  const existingRecord = await readKubernetesRecord(deps.paths).catch(() => undefined);
  const deployedDigest = extractWebImageDigest(planResult.plan.manifests);
  const previousDigests = [
    ...(existingRecord?.lastDeployedDigest !== undefined &&
    existingRecord.lastDeployedDigest !== deployedDigest
      ? [existingRecord.lastDeployedDigest]
      : []),
    ...(existingRecord?.previousDigests ?? []),
  ]
    .filter((d, idx, arr) => d !== deployedDigest && arr.indexOf(d) === idx)
    .slice(0, 10);

  await writeKubernetesRecord(deps.paths, {
    clusterServer: client.clusterServer,
    clusterCaSha256: client.clusterCaSha256,
    namespace: target.namespace,
    ...(contextName !== undefined && { contextName }),
    ...(deployedDigest !== undefined && { lastDeployedDigest: deployedDigest }),
    ...(previousDigests.length > 0 && { previousDigests }),
    lastPlanHash: planResult.hash,
    updatedAt: deps.clock.now().toISOString(),
  });

  const recorded = deploymentRecord(deps, {
    plan,
    url: plan.dns.domain !== undefined ? `https://${plan.dns.domain}` : undefined,
    iac: {
      applied: true,
      ...(externalPlanHash !== undefined
        ? { planHash: externalPlanHash }
        : { planHash: planResult.hash }),
    },
    approvals: [approvalEntry(approval)],
  })(true);
  await writePlanIfChanged(deps, recorded);

  deps.reporter.success(
    `Applied ${applyResult.applied.length} Kubernetes resource${applyResult.applied.length === 1 ? "" : "s"} in namespace "${target.namespace}".`,
  );

  return {
    applied: externalApplied || applyResult.applied.length > 0 || applyResult.pruned.length > 0,
    ...(externalPlanHash !== undefined && { planHash: externalPlanHash }),
    k8sPlanHash: planResult.hash,
    k8sApplied: true,
    outputs: {
      ...externalOutputs,
      namespace: target.namespace,
    },
  };
}
