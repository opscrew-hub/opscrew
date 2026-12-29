import { randomBytes as nodeRandomBytes } from "node:crypto";
import { join } from "node:path";
import {
  applyK8s,
  createK8sClient,
  createK8sTransport,
  inspectTokenExpiry,
  type K8sClient,
  type K8sPlan,
  type K8sPlanSecretInput,
  type K8sResource,
  type K8sTransport,
  type K8sWaitOptions,
  k8sSecretAggregateHash,
  type LoadK8sConfigOptions,
  loadK8sConnectionConfig,
  OPSCREW_SECRET_HASH_ANNOTATION,
  type PlanK8sResult,
  parseK8sPlan,
  planK8s,
  type TokenExpiryInfo,
} from "@opscrew/connector-kubernetes";
import {
  exists,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import {
  injectSecretHashAnnotation,
  k8sAppSecretName,
  k8sReleaseDbSecretName,
  k8sTunnelSecretName,
  kubernetesTarget,
  renderKubernetesManifests,
  requireKubernetesSupport,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { kubernetesDisclosureLines, renderKubernetesBootstrapFile } from "../design/kubernetes";
import {
  approvalEntry,
  approveAndWriteRenderedFiles,
  chooseEngine,
  ensureSecretFile,
  PlanRefusedError,
  stringOutput,
  writePlanIfChanged,
} from "../shared";
import { findSavedPlan, planAndApply } from "./plan-apply";
import { buildAppEnvironment } from "./secrets";
import { deploymentRecord } from "./steps";
import type { ProvisionOptions, ProvisionResult, ProvisionServices } from "./types";

/**
 * Injectable collaborators for Kubernetes target commands (`provision`, `status`, `logs`,
 * `drift`, `rollback`, `rotate`, `destroy`). Tests inject an offline fake `client` or
 * `transport`; production loads kubeconfig or `OPSCREW_K8S_*` environment variables.
 */
export interface KubernetesServices {
  /** Pre-built Kubernetes client override (offline tests). */
  client?: K8sClient;
  /** Override kubeconfig/env loader options (tests). */
  config?: LoadK8sConfigOptions;
  /** Override HTTPS transport (offline tests). */
  transport?: K8sTransport;
  /** Random bytes for local HMAC-SHA-256 value key (tests). */
  randomBytes?: (size: number) => Uint8Array;
  /** Wait/poll controls for release Jobs and Deployment rollouts (tests). */
  wait?: K8sWaitOptions;
  /** Pinned image digest (`<repo>@sha256:<64-hex>`) override. */
  image?: string;
  /** Optional separate DB-owner env values (ADR 0037 `logins: separate`) for the release Job Secret. */
  releaseDbSecrets?: Readonly<Record<string, string>>;
  /** Optional Cloudflare Tunnel token override (when not supplied by external IaC outputs). */
  tunnelToken?: string;
  /** Optional repo coordinates override when not inside a git clone with a remote. */
  github?: { owner: string; repo: string };
}

/**
 * Strictly non-secret machine-local Kubernetes metadata persisted at
 * `.opscrew/kubernetes.<env>.json` (gitignored). Never stores tokens, keys, or secret values.
 */
export const KubernetesDeploymentRecordSchema = z.strictObject({
  clusterServer: z.string().min(1),
  clusterCaSha256: z.string().regex(/^[0-9a-f]{64}$/),
  namespace: z.string().min(1),
  contextName: z.string().min(1).optional(),
  lastDeployedDigest: z.string().min(1).optional(),
  previousDigests: z.array(z.string().min(1)).optional(),
  lastPlanHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  updatedAt: z.string().min(1),
});
export type KubernetesDeploymentRecord = z.infer<typeof KubernetesDeploymentRecordSchema>;

/** `~/.opscrew/projects/<id>/kubernetes-env.key` (0600): local HMAC key for secret fingerprints. */
export function k8sValueKeyFile(paths: Pick<ProjectPaths, "projectHomeDir">): string {
  return join(paths.projectHomeDir, "kubernetes-env.key");
}

/**
 * `.opscrew/kubernetes.<env>.json` (gitignored): non-secret cluster reference metadata.
 * NEVER stores tokens, client keys, or secret values.
 */
export function kubernetesRecordFile(
  paths: Pick<ProjectPaths, "stateDir" | "environment">,
): string {
  return join(paths.stateDir, `kubernetes.${paths.environment}.json`);
}

/** `.opscrew/plans/k8s-<hash>.json`: canonical saved `K8sPlan` (zero plaintext secrets). */
export function k8sPlanFile(paths: Pick<ProjectPaths, "files">, hash: string): string {
  return join(paths.files.plansDir, `k8s-${hash.toLowerCase()}.json`);
}

/**
 * Ensures the 32-byte local HMAC key in {@link k8sValueKeyFile} (mode 0600) used to compute keyed
 * HMAC-SHA-256 secret value fingerprints and `opscrew.dev/secret-hash` annotations.
 */
export async function ensureK8sValueKey(
  deps: Pick<PhaseDeps, "paths">,
  randomBytes: (size: number) => Uint8Array = nodeRandomBytes,
): Promise<Uint8Array> {
  const file = k8sValueKeyFile(deps.paths);
  const encoded = await ensureSecretFile(
    {
      file,
      valid: (text) => {
        const bytes = Buffer.from(text, "base64");
        return bytes.length === 32 && bytes.toString("base64") === text;
      },
      damaged: {
        message: `OpsCrew's Kubernetes value key (${file}) is damaged, so it cannot verify keyed secret fingerprints. Nothing was changed.`,
        hint: "Delete the damaged key file and run `opscrew provision` again to generate a fresh key and re-approve the Kubernetes plan.",
      },
    },
    () => Buffer.from(randomBytes(32)).toString("base64"),
  );
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

/** Reads `.opscrew/kubernetes.<env>.json` if present, validating its strict non-secret schema. */
export async function readKubernetesRecord(
  paths: Pick<ProjectPaths, "stateDir" | "environment">,
): Promise<KubernetesDeploymentRecord | undefined> {
  const file = kubernetesRecordFile(paths);
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The Kubernetes state record (${file}) is not valid JSON.`,
      {
        hint: "Delete the damaged file and run `opscrew provision` to record fresh cluster metadata.",
      },
    );
  }
  const parsed = KubernetesDeploymentRecordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The Kubernetes state record (${file}) is damaged or has unexpected fields.`,
      {
        hint: "Delete the damaged file and run `opscrew provision` to record fresh cluster metadata.",
      },
    );
  }
  return parsed.data;
}

/** Atomically writes strictly non-secret metadata to `.opscrew/kubernetes.<env>.json`. */
export async function writeKubernetesRecord(
  paths: Pick<ProjectPaths, "stateDir" | "environment">,
  record: KubernetesDeploymentRecord,
): Promise<void> {
  const validated = KubernetesDeploymentRecordSchema.parse(record);
  await writeFileAtomic(kubernetesRecordFile(paths), `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
}

/** Saves a canonical `K8sPlan` (zero plaintext secrets) under `.opscrew/plans/k8s-<hash>.json`. */
export async function saveK8sPlan(
  paths: Pick<ProjectPaths, "files">,
  plan: K8sPlan,
  hash: string,
): Promise<string> {
  const file = k8sPlanFile(paths, hash);
  await writeFileAtomic(file, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** Reads a previously saved `K8sPlan` by its SHA-256 hash, or returns `undefined`. */
export async function readSavedK8sPlan(
  paths: Pick<ProjectPaths, "files">,
  hash: string,
): Promise<K8sPlan | undefined> {
  const text = await readTextIfExists(k8sPlanFile(paths, hash));
  if (text === undefined) return undefined;
  return parseK8sPlan(JSON.parse(text));
}

/** Resolved Kubernetes client plus non-secret connection metadata. */
export interface ResolvedK8sClient {
  readonly client: K8sClient;
  readonly contextName?: string;
  readonly tokenExpiry?: TokenExpiryInfo;
}

/**
 * Connects to the Kubernetes API using either an injected test client, or kubeconfig /
 * `OPSCREW_K8S_*` environment variables. Registers bearer tokens with `deps.redactor` and warns
 * via `deps.reporter.warn` when a time-bounded ServiceAccount JWT is expired or expiring soon.
 */
export async function resolveK8sClient(
  deps: Pick<PhaseDeps, "env" | "redactor" | "reporter" | "clock">,
  plan: DeployPlan,
  services?: KubernetesServices,
): Promise<ResolvedK8sClient> {
  const target = kubernetesTarget(plan);
  if (services?.client !== undefined) {
    return { client: services.client };
  }
  const config = await loadK8sConnectionConfig({
    env: deps.env,
    ...(services?.config ?? {}),
  });
  let tokenExpiry: TokenExpiryInfo | undefined;
  if (config.auth.kind === "bearer") {
    deps.redactor.addLiteral(config.auth.token, "OPSCREW_K8S_TOKEN");
    tokenExpiry = inspectTokenExpiry(config.auth.token, {
      now: deps.clock.now(),
      namespace: target.namespace,
    });
    if (tokenExpiry.warning !== undefined) {
      deps.reporter.warn(deps.redactor.redact(tokenExpiry.warning));
    }
  }
  const transport = services?.transport ?? createK8sTransport(config);
  const client = createK8sClient(transport, { redactor: deps.redactor });
  return {
    client,
    ...(config.contextName !== undefined && { contextName: config.contextName }),
    ...(tokenExpiry !== undefined && { tokenExpiry }),
  };
}

/** Formats a plain-English summary of a {@link PlanK8sResult} (zero secret values). */
export function describeK8sPlan(planResult: PlanK8sResult, plan: DeployPlan): string {
  const target = kubernetesTarget(plan);
  const lines: string[] = [
    `Kubernetes ${planResult.plan.action} plan for ${plan.app.name} (namespace "${target.namespace}", cluster ${planResult.plan.clusterServer}):`,
  ];

  const symbols: Record<PlanK8sResult["diffs"][number]["change"], string> = {
    create: "+",
    update: "~",
    unchanged: "=",
    delete: "-",
    "reclaim-image": "↺",
  };

  const meaningful = planResult.diffs.filter((d) => d.change !== "unchanged");
  if (meaningful.length === 0) {
    lines.push("  (no manifest changes)");
  } else {
    for (const diff of meaningful) {
      const sym = symbols[diff.change];
      const detail =
        diff.changedPaths.length > 0 && diff.change !== "create" && diff.change !== "delete"
          ? ` (${diff.changedPaths.slice(0, 6).join(", ")}${diff.changedPaths.length > 6 ? ", …" : ""})`
          : "";
      lines.push(`  ${sym} ${diff.ref.kind}/${diff.ref.name}${detail}`);
    }
  }

  if (planResult.plan.releaseJob !== undefined) {
    lines.push(
      `  ▶ Release Job: ${planResult.plan.releaseJob.metadata.name} (runs to completion before patching Deployments/CronJobs)`,
    );
  }

  if (planResult.plan.secrets.length > 0) {
    const summary = planResult.plan.secrets
      .map((s) => `${s.name} (${s.keys.length} key${s.keys.length === 1 ? "" : "s"})`)
      .join(", ");
    lines.push(`  Secrets (keyed fingerprints only, sent in memory over TLS): ${summary}`);
  }

  if (planResult.preservedCiImages.length > 0) {
    for (const preserved of planResult.preservedCiImages) {
      lines.push(
        `  Preserving opscrew-ci image on ${preserved.ref.kind}/${preserved.ref.name} (container "${preserved.containerName}")`,
      );
    }
  }

  if (planResult.warnings.length > 0) {
    for (const warning of planResult.warnings) {
      lines.push(`  Warning: ${warning}`);
    }
  }

  lines.push(`Plan hash: ${planResult.hash}`);
  return lines.join("\n");
}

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
    const token = options.tunnelToken ?? services.kubernetes?.tunnelToken;
    if (token !== undefined && token.trim() !== "") {
      deps.redactor.addLiteral(token, "tunnel_token");
      const tunnelSecretName = k8sTunnelSecretName(plan);
      planSecrets.push({
        name: tunnelSecretName,
        type: "Opaque",
        values: { TUNNEL_TOKEN: token },
      });
      secretValues[tunnelSecretName] = { TUNNEL_TOKEN: token };
    }
  }

  const aggregateHash = k8sSecretAggregateHash(valueKey, planSecrets);
  return { planSecrets, secretValues, aggregateHash };
}

/** True when `plan` has external Cloudflare DNS or Tunnel infrastructure beside the cluster. */
function hasExternalInfra(plan: DeployPlan): boolean {
  const target = kubernetesTarget(plan);
  return plan.dns.provider === "cloudflare" || target.tunnel === "cloudflare";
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
  for (const note of kubernetesDisclosureLines(target)) {
    deps.reporter.info(note);
  }

  // 2. Orchestrate optional external infrastructure (Cloudflare DNS / Tunnel) via `iac-apply`.
  let externalPlanHash: string | undefined;
  let externalApplied = false;
  let externalOutputs: Record<string, unknown> = {};
  const infraDir = join(deps.paths.root, plan.infra.dir);
  const runExternalIac =
    hasExternalInfra(plan) &&
    (services.engine !== undefined || (await exists(join(infraDir, "main.tf"))));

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
  }

  // 3. Render committed YAML files (`opscrew/k8s/*.yaml` + `bootstrap-rbac.yaml`, zero secrets).
  const repoCoords = k8sServices?.github ?? { owner: "org", repo: plan.app.name };
  const bundle = renderKubernetesManifests(
    plan,
    { github: repoCoords },
    {
      ...(k8sServices?.image !== undefined && { image: k8sServices.image }),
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
  const tunnelToken = stringOutput(externalOutputs, "tunnel_token") ?? k8sServices?.tunnelToken;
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
