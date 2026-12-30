import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  isKubernetesTarget,
  type KubernetesTarget,
  webProcessOf,
} from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import { artefactsFolder } from "../runtime-dir";
import { environmentName } from "../workflow/shared";

/** Supported workload/component roles in OpsCrew's Kubernetes manifests. */
export type K8sComponent = "web" | "worker" | "cron" | "release" | "tunnel";

/** Standard Kubernetes label keys stamped on every OpsCrew-managed resource. */
export const K8S_LABELS = {
  managedBy: "app.kubernetes.io/managed-by",
  name: "app.kubernetes.io/name",
  component: "app.kubernetes.io/component",
  app: "opscrew.dev/app",
  env: "opscrew.dev/env",
  opscrewComponent: "opscrew.dev/component",
  process: "opscrew.dev/process",
} as const;

/** Value of `app.kubernetes.io/managed-by` on every OpsCrew Kubernetes resource. */
export const K8S_MANAGED_BY_VALUE = "opscrew";

/**
 * Pod template annotation injected ONLY in memory at apply/rotate time to trigger a `RollingUpdate`
 * when managed Secrets rotate. Committed `opscrew/k8s/*.yaml` files MUST omit this annotation.
 */
export const K8S_SECRET_HASH_ANNOTATION = "opscrew.dev/secret-hash";

/** Default container memory budget (MiB) when `app.memoryMb` is omitted on a non-HPA Deployment. */
export const DEFAULT_K8S_MEMORY_MB = 512;

/** Minimum container CPU request in millicores. */
const MIN_CPU_REQUEST_MILLICORES = 100;
/** Maximum derived container CPU request in millicores. */
const MAX_CPU_REQUEST_MILLICORES = 2000;

/** Strict pattern for digest-pinned container images (`<repo>@sha256:<64-hex>`). */
export const PINNED_IMAGE_DIGEST_RE = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

/** Pattern matching all-zero placeholder SHA-256 digests, which are always refused (B1). */
export const PLACEHOLDER_IMAGE_DIGEST_RE = /@sha256:0{64}$/;

/** True when `image` ends with an all-zero placeholder SHA-256 digest. */
export function isPlaceholderImageDigest(image: string): boolean {
  return PLACEHOLDER_IMAGE_DIGEST_RE.test(image);
}

/** Standard Kubernetes `ObjectMeta` structure compatible with `@opscrew/connector-kubernetes`. */
export interface K8sObjectMeta {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  annotations?: Record<string, string>;
}

/**
 * Structured Kubernetes manifest object compatible with `@opscrew/connector-kubernetes`'s
 * `K8sResource` and ready for `planK8s`.
 */
export interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: K8sObjectMeta;
  spec?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Container resource requests & limits rendered for every Kubernetes container. */
export interface K8sContainerResources {
  requests: {
    cpu: string;
    memory: string;
  };
  limits: {
    cpu: string;
    memory: string;
  };
}

/** Options shared across workload renderers. */
export interface WorkloadRenderOptions {
  /** Pinned container image digest (`<repo>@sha256:<64-hex>`). */
  readonly image: string;
  /** Optional `imagePullSecrets` names for private container registries. */
  readonly imagePullSecrets?: readonly string[];
}

/** Narrows `plan.target` to a `KubernetesTarget` or throws `PHASE_PRECONDITION`. */
export function kubernetesTarget(plan: Pick<DeployPlan, "target">): KubernetesTarget {
  if (!isKubernetesTarget(plan.target)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Expected a Kubernetes deploy target, got "${plan.target.provider}".`,
      { hint: "This renderer only applies to plans targeting an existing Kubernetes cluster." },
    );
  }
  return plan.target;
}

/** Validates that a container image reference is pinned by a non-placeholder SHA-256 digest. */
export function assertPinnedImageDigest(image: string): string {
  if (!PINNED_IMAGE_DIGEST_RE.test(image) || isPlaceholderImageDigest(image)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Kubernetes workload image "${image}" must be pinned by a real SHA-256 digest (<repo>@sha256:<64 hex chars>, never a floating tag or all-zero placeholder).`,
      {
        hint: "Build and push the image first, then pass an immutable digest with `--image <registry>/<owner>/<repo>@sha256:<64-hex>`.",
      },
    );
  }
  return image;
}

/** Sanitizes an arbitrary identifier into a valid DNS-1123 label fragment (<= 63 chars). */
export function sanitizeK8sName(raw: string, maxLength = 63): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  const base = cleaned.length > 0 ? cleaned : "app";
  return base.slice(0, maxLength).replace(/-+$/, "") || "app";
}

/** Builds a deterministic DNS-1123 Kubernetes resource name `<app>-<suffix>` (<= 63 chars). */
export function k8sWorkloadName(appName: string, suffix: string): string {
  const cleanSuffix = sanitizeK8sName(suffix, 32);
  const maxAppLen = Math.max(1, 63 - cleanSuffix.length - 1);
  const cleanApp = sanitizeK8sName(appName, maxAppLen);
  return `${cleanApp}-${cleanSuffix}`;
}

/** Repository folder for committed Kubernetes YAML manifests (`opscrew/k8s` for prod). */
export function k8sManifestDir(plan: DeployPlan): string {
  return `${artefactsFolder(plan)}/k8s`;
}

/** Name of the managed runtime env `Secret` referenced via `envFrom` by web/worker/cron/release. */
export function k8sAppSecretName(plan: DeployPlan): string {
  return k8sWorkloadName(plan.app.name, "env");
}

/** Name of the separate DB-owner `Secret` mounted ONLY by the release `Job` (ADR 0037). */
export function k8sReleaseDbSecretName(plan: DeployPlan): string {
  return k8sWorkloadName(plan.app.name, "release-db-env");
}

/** Name of the `Secret` holding `TUNNEL_TOKEN` for an in-namespace `cloudflared` Deployment. */
export function k8sTunnelSecretName(plan: DeployPlan): string {
  return k8sWorkloadName(plan.app.name, "cloudflared-token");
}

/** Common labels stamped on EVERY OpsCrew-managed Kubernetes resource. */
export function commonLabels(
  plan: DeployPlan,
  component: K8sComponent,
  processName?: string,
): Record<string, string> {
  return {
    [K8S_LABELS.managedBy]: K8S_MANAGED_BY_VALUE,
    [K8S_LABELS.name]: plan.app.name,
    [K8S_LABELS.component]: component,
    [K8S_LABELS.app]: plan.app.name,
    [K8S_LABELS.env]: environmentName(plan),
    [K8S_LABELS.opscrewComponent]: component,
    ...(processName !== undefined ? { [K8S_LABELS.process]: processName } : {}),
  };
}

/** Immutable selector labels shared between `spec.selector.matchLabels` and Pod template labels. */
export function selectorLabels(
  plan: DeployPlan,
  component: K8sComponent,
  processName?: string,
): Record<string, string> {
  return {
    [K8S_LABELS.name]: plan.app.name,
    [K8S_LABELS.component]: component,
    [K8S_LABELS.app]: plan.app.name,
    [K8S_LABELS.env]: environmentName(plan),
    ...(processName !== undefined ? { [K8S_LABELS.process]: processName } : {}),
  };
}

/** Pod-level hardened security context. */
export function podSecurityContext(): Record<string, unknown> {
  return {
    runAsNonRoot: true,
    seccompProfile: { type: "RuntimeDefault" },
  };
}

/** Container-level hardened security context (`runAsNonRoot`, no priv esc, drop ALL caps). */
export function containerSecurityContext(capAdd?: readonly string[]): Record<string, unknown> {
  return {
    runAsNonRoot: true,
    allowPrivilegeEscalation: false,
    capabilities: {
      drop: ["ALL"],
      ...(capAdd !== undefined && capAdd.length > 0 ? { add: [...capAdd] } : {}),
    },
  };
}

/** Derives deterministic, explicit `resources.requests` and `resources.limits` from `memoryMb`. */
export function containerResources(memoryMb: number): K8sContainerResources {
  if (!Number.isFinite(memoryMb) || memoryMb <= 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Container memoryMb must be a positive number (got ${memoryMb}).`,
      {
        hint: "Set a positive memoryMb so OpsCrew can render explicit Kubernetes resource requests.",
      },
    );
  }
  const roundedMem = Math.round(memoryMb);
  const cpuRequest = Math.max(
    MIN_CPU_REQUEST_MILLICORES,
    Math.min(MAX_CPU_REQUEST_MILLICORES, Math.round((roundedMem / 512) * 250)),
  );
  const cpuLimit = Math.max(cpuRequest * 2, Math.min(4000, cpuRequest * 4));
  return {
    requests: {
      cpu: `${cpuRequest}m`,
      memory: `${roundedMem}Mi`,
    },
    limits: {
      cpu: `${cpuLimit}m`,
      memory: `${roundedMem}Mi`,
    },
  };
}

/** Normalizes a health path so it always starts with `/`. */
function normalizeHealthPath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

/** Builds `imagePullSecrets` entry list when private registry secret names are provided. */
export function imagePullSecretsBlock(
  names?: readonly string[],
): { imagePullSecrets: Array<{ name: string }> } | Record<string, never> {
  if (names === undefined || names.length === 0) return {};
  return { imagePullSecrets: names.map((name) => ({ name })) };
}

/**
 * Renders the web (or primary non-web) `apps/v1` `Deployment`.
 * - Omits `spec.replicas` whenever `target.hpa` is enabled so deploys never fight HPA (`FR-11107`).
 * - Always renders explicit `resources.requests` & `limits`, `revisionHistoryLimit: 5`,
 *   hardened `securityContext`, and `envFrom: [{ secretRef }]`.
 * - NEVER writes `opscrew.dev/secret-hash` (injected in memory at apply/rotate time only).
 */
export function renderWebDeployment(plan: DeployPlan, opts: WorkloadRenderOptions): K8sObject {
  const target = kubernetesTarget(plan);
  const image = assertPinnedImageDigest(opts.image);
  const web = webProcessOf(plan);
  const hpaEnabled = target.hpa !== undefined;
  const memoryMb = plan.app.memoryMb ?? DEFAULT_K8S_MEMORY_MB;

  if (hpaEnabled && (plan.app.memoryMb === undefined || plan.app.memoryMb <= 0)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "HorizontalPodAutoscaler requires positive app.memoryMb so OpsCrew can render mandatory container resources.requests.",
      { hint: "Set app.memoryMb to a positive integer in plan.yaml." },
    );
  }

  const single = plan.app.single === true;
  const strategy =
    single || plan.deploy.strategy === "recreate"
      ? { type: "Recreate" }
      : { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } };

  const healthTimeout = plan.deploy.healthTimeoutSeconds;
  const failureThreshold =
    healthTimeout !== undefined ? Math.max(3, Math.ceil(healthTimeout / 10)) : 3;

  const container: Record<string, unknown> = {
    name: "web",
    image,
    envFrom: [{ secretRef: { name: k8sAppSecretName(plan) } }],
    resources: containerResources(memoryMb),
    securityContext: containerSecurityContext(plan.app.capAdd),
  };

  if (web !== undefined) {
    const path = normalizeHealthPath(web.healthPath);
    container.ports = [{ name: "http", containerPort: web.port, protocol: "TCP" }];
    container.readinessProbe = {
      httpGet: { path, port: "http" },
      initialDelaySeconds: 5,
      periodSeconds: 10,
      timeoutSeconds: 5,
      failureThreshold,
    };
    container.livenessProbe = {
      httpGet: { path, port: "http" },
      initialDelaySeconds: 15,
      periodSeconds: 15,
      timeoutSeconds: 5,
      failureThreshold,
    };
  } else if (plan.app.healthCheck?.kind === "command") {
    const startDelay = plan.app.healthCheck.startPeriodSeconds ?? 10;
    const probe = {
      exec: { command: ["/bin/sh", "-c", plan.app.healthCheck.command] },
      initialDelaySeconds: startDelay,
      periodSeconds: 15,
      timeoutSeconds: 5,
      failureThreshold,
    };
    container.readinessProbe = probe;
    container.livenessProbe = probe;
  }

  const spec: Record<string, unknown> = {
    // OMIT spec.replicas whenever HPA is active so SSA never fights kube-controller-manager.
    ...(hpaEnabled ? {} : { replicas: single ? 1 : (plan.app.replicas ?? 1) }),
    revisionHistoryLimit: 5,
    strategy,
    selector: { matchLabels: selectorLabels(plan, "web") },
    template: {
      metadata: {
        labels: {
          ...commonLabels(plan, "web"),
          ...selectorLabels(plan, "web"),
        },
      },
      spec: {
        securityContext: podSecurityContext(),
        terminationGracePeriodSeconds: plan.deploy.drainSeconds,
        ...imagePullSecretsBlock(opts.imagePullSecrets),
        containers: [container],
      },
    },
  };

  return {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "web"),
      namespace: target.namespace,
      labels: commonLabels(plan, "web"),
    },
    spec,
  };
}

/** Renders the `v1` ClusterIP `Service` targeting the web Deployment (undefined for non-web apps). */
export function renderWebService(plan: DeployPlan): K8sObject | undefined {
  const target = kubernetesTarget(plan);
  const web = webProcessOf(plan);
  if (web === undefined) return undefined;

  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "web"),
      namespace: target.namespace,
      labels: commonLabels(plan, "web"),
    },
    spec: {
      type: "ClusterIP",
      selector: selectorLabels(plan, "web"),
      ports: [
        {
          name: "http",
          port: 80,
          targetPort: "http",
          protocol: "TCP",
        },
      ],
    },
  };
}

/**
 * Renders a `policy/v1` `PodDisruptionBudget` (`minAvailable: 1`) when the web Deployment runs
 * more than 1 replica (either fixed `app.replicas > 1` or `target.hpa.maxReplicas > 1`).
 */
export function renderPodDisruptionBudget(plan: DeployPlan): K8sObject | undefined {
  const target = kubernetesTarget(plan);
  if (webProcessOf(plan) === undefined) return undefined;
  if (plan.app.single === true) return undefined;

  const multiReplica =
    target.hpa !== undefined ? target.hpa.maxReplicas > 1 : (plan.app.replicas ?? 1) > 1;
  if (!multiReplica) return undefined;

  return {
    apiVersion: "policy/v1",
    kind: "PodDisruptionBudget",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "web"),
      namespace: target.namespace,
      labels: commonLabels(plan, "web"),
    },
    spec: {
      minAvailable: 1,
      selector: { matchLabels: selectorLabels(plan, "web") },
    },
  };
}

/**
 * Renders one `apps/v1` `Deployment` per enabled worker in `plan.processes.workers`.
 * - `single: true` workers render `strategy: { type: "Recreate" }` and `replicas: 1`.
 * - `terminationGracePeriodSeconds` is set from `worker.stopGraceSeconds`.
 */
export function renderWorkerDeployments(
  plan: DeployPlan,
  opts: WorkloadRenderOptions,
): K8sObject[] {
  const target = kubernetesTarget(plan);
  const image = assertPinnedImageDigest(opts.image);
  const out: K8sObject[] = [];

  for (const worker of plan.processes.workers) {
    if (!worker.enabled) continue;
    const replicas = worker.single ? 1 : worker.count;
    const strategy = worker.single
      ? { type: "Recreate" }
      : { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } };
    const labels = commonLabels(plan, "worker", worker.name);
    const matchLabels = selectorLabels(plan, "worker", worker.name);

    out.push({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name: k8sWorkloadName(plan.app.name, `worker-${worker.name}`),
        namespace: target.namespace,
        labels,
      },
      spec: {
        replicas,
        revisionHistoryLimit: 5,
        strategy,
        selector: { matchLabels },
        template: {
          metadata: { labels: { ...labels, ...matchLabels } },
          spec: {
            securityContext: podSecurityContext(),
            terminationGracePeriodSeconds: worker.stopGraceSeconds,
            ...imagePullSecretsBlock(opts.imagePullSecrets),
            containers: [
              {
                name: sanitizeK8sName(worker.name),
                image,
                command: ["/bin/sh", "-c", worker.command],
                envFrom: [{ secretRef: { name: k8sAppSecretName(plan) } }],
                resources: containerResources(worker.memoryMb),
                securityContext: containerSecurityContext(),
              },
            ],
          },
        },
      },
    });
  }

  return out;
}

/**
 * Renders one `batch/v1` `CronJob` per enabled scheduled job in `plan.processes.cron`.
 * - Always sets `timeZone: "Etc/UTC"`, `concurrencyPolicy: "Forbid"`,
 *   `successfulJobsHistoryLimit: 3`, `failedJobsHistoryLimit: 3`, and `activeDeadlineSeconds`.
 */
export function renderCronJobs(plan: DeployPlan, opts: WorkloadRenderOptions): K8sObject[] {
  const target = kubernetesTarget(plan);
  const image = assertPinnedImageDigest(opts.image);
  const webServiceName = k8sWorkloadName(plan.app.name, "web");
  const out: K8sObject[] = [];

  for (const cron of plan.processes.cron) {
    if (!cron.enabled) continue;
    const labels = commonLabels(plan, "cron", cron.name);
    const isRoute = cron.command === undefined && cron.route !== undefined;

    const container: Record<string, unknown> = isRoute
      ? {
          name: sanitizeK8sName(cron.name),
          image: IMAGES.curl.ref,
          command: [
            "curl",
            "-fsS",
            "--max-time",
            "300",
            `http://${webServiceName}${cron.route?.startsWith("/") ? cron.route : `/${cron.route}`}`,
          ],
          resources: containerResources(64),
          securityContext: containerSecurityContext(),
        }
      : {
          name: sanitizeK8sName(cron.name),
          image,
          command: ["/bin/sh", "-c", cron.command ?? ""],
          envFrom: [{ secretRef: { name: k8sAppSecretName(plan) } }],
          resources: containerResources(plan.app.memoryMb ?? DEFAULT_K8S_MEMORY_MB),
          securityContext: containerSecurityContext(),
        };

    out.push({
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: {
        name: k8sWorkloadName(plan.app.name, `cron-${cron.name}`),
        namespace: target.namespace,
        labels,
      },
      spec: {
        schedule: cron.schedule,
        timeZone: "Etc/UTC",
        concurrencyPolicy: "Forbid",
        startingDeadlineSeconds: 300,
        successfulJobsHistoryLimit: 3,
        failedJobsHistoryLimit: 3,
        jobTemplate: {
          metadata: { labels },
          spec: {
            backoffLimit: 1,
            activeDeadlineSeconds: 3600,
            ttlSecondsAfterFinished: 86400,
            template: {
              metadata: { labels },
              spec: {
                restartPolicy: "Never",
                securityContext: podSecurityContext(),
                ...(isRoute ? {} : imagePullSecretsBlock(opts.imagePullSecrets)),
                containers: [container],
              },
            },
          },
        },
      },
    });
  }

  return out;
}
