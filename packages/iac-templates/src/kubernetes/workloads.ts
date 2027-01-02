import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  isKubernetesTarget,
  type KubernetesTarget,
  kubernetesDatabases,
  webProcessOf,
} from "@opscrew/plan-schema";
import { serviceSpec } from "../catalog";
import { IMAGES } from "../pins";
import { composeEnvironmentMap, shellQuote } from "../runtime";
import { imageStart, plainWords, sqliteVolumeOwner } from "../runtime/components";
import { artefactsFolder } from "../runtime-dir";
import { environmentName } from "../workflow/shared";
import { k8sDatabaseName, k8sWorkloadName, sanitizeK8sName } from "./names";

export { k8sWorkloadName, sanitizeK8sName };

/** Supported workload/component roles in OpsCrew's Kubernetes manifests. */
export type K8sComponent =
  | "web"
  | "worker"
  | "cron"
  | "release"
  | "tunnel"
  | "database"
  | "snapshot"
  | "passwords"
  | "restore"
  | "drill"
  | "drill-check"
  | "drill-schedule"
  | "drill-dump"
  | "drill-load"
  | "drill-control"
  | "hold";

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

/**
 * The image of an app before its first deploy: `repository` with a digest no image can have. The
 * pods wait for it, and the first deploy replaces it as every later one replaces the image before.
 */
export function firstDeployImage(repository: string): string {
  return `${repository}@sha256:${"0".repeat(64)}`;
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
  /** Accepts {@link firstDeployImage}: the app's first image doesn't exist yet. */
  readonly awaitingFirstImage?: boolean;
  /**
   * The user id the app's image runs as, when its Dockerfile names the user: Kubernetes starts a
   * container that must not be root only when it is told the number.
   */
  readonly runAsUser?: number;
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

/** The app's image as a workload takes it: pinned, and a real one unless the first is awaited. */
export function workloadImage(opts: WorkloadRenderOptions): string {
  return opts.awaitingFirstImage === true && isPlaceholderImageDigest(opts.image)
    ? opts.image
    : assertPinnedImageDigest(opts.image);
}

/**
 * The host a request from inside the cluster names: the app's own, not the pod's or the Service's.
 * Many frameworks refuse a host they don't know.
 */
const ownHost = (plan: DeployPlan): string => plan.dns.domain ?? "localhost";

/**
 * How long a new pod without a readiness probe must stay up before a rollout counts it: one that
 * stops at once would otherwise pass for a good release.
 */
const MIN_READY_SECONDS = 10;

/** Repository folder for committed Kubernetes YAML manifests (`opscrew/k8s` for prod). */
export function k8sManifestDir(plan: DeployPlan): string {
  return `${artefactsFolder(plan)}/k8s`;
}

/** Name of the managed runtime env `Secret` referenced via `envFrom` by web/worker/cron/release. */
export function k8sAppSecretName(plan: DeployPlan): string {
  return k8sWorkloadName(plan.app.name, "env");
}

/** Name of the `Secret` the cluster pulls the app's image from its registry with. */
export function k8sRegistrySecretName(plan: DeployPlan): string {
  return k8sWorkloadName(plan.app.name, "registry");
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
export function podSecurityContext(
  user: { runAsUser?: number; runAsGroup?: number } = {},
): Record<string, unknown> {
  return {
    runAsNonRoot: true,
    ...user,
    seccompProfile: { type: "RuntimeDefault" },
  };
}

/**
 * The user of the pods that run no app image (the tunnel's connector, a job that calls a route):
 * the curl image names its user, and Kubernetes needs a number. Neither writes a file.
 */
export const HELPER_USER = { runAsUser: 65532, runAsGroup: 65532 };

/** The user the app's containers run as: the one OpsCrew's own build gives it, or `opts`'. */
export function imageUser(
  plan: DeployPlan,
  opts: Pick<WorkloadRenderOptions, "runAsUser">,
): { runAsUser?: number; runAsGroup?: number } {
  const [uid, gid] = sqliteVolumeOwner(plan)?.split(":").map(Number) ?? [];
  if (uid !== undefined && gid !== undefined) return { runAsUser: uid, runAsGroup: gid };
  return opts.runAsUser === undefined ? {} : { runAsUser: opts.runAsUser };
}

/** How often a pod looks for a database before the app starts anyway. */
const DATABASE_LOOKS = 30;

/**
 * What a pod of the app runs first when the plan has a database in the namespace: a wait until it
 * can reach it. A cluster may apply a network policy to a new pod only after the pod started, so a
 * release command or a scheduled job that connects at once would be refused. After
 * {@link DATABASE_LOOKS} tries the app starts anyway, and says itself what is wrong.
 */
export function waitForDatabases(plan: DeployPlan): { initContainers?: Record<string, unknown>[] } {
  const databases = kubernetesDatabases(plan);
  if (databases.length === 0) return {};
  return {
    initContainers: databases.map((service) => {
      const address = `${k8sDatabaseName(plan, service)} ${serviceSpec(service.kind).port}`;
      return {
        name: `wait-${sanitizeK8sName(service.name)}`,
        image: IMAGES.curl.ref,
        command: [
          "/bin/sh",
          "-c",
          `trap 'exit 0' TERM; n=0; while [ "$n" -lt ${DATABASE_LOOKS} ] && ! nc -z -w 2 ${address}; do n=$((n + 1)); sleep 1; done`,
        ],
        resources: containerResources(32),
        securityContext: {
          ...containerSecurityContext(),
          ...HELPER_USER,
          readOnlyRootFilesystem: true,
        },
      };
    }),
  };
}

/** Where a Buildpacks image has its launcher, which puts the runtime on the PATH. */
const LAUNCHER = "/cnb/lifecycle/launcher";

/**
 * How a container runs `script` (a worker's or scheduled job's command, the release command): as
 * on a server, the image's own entrypoint gets it.
 */
export function containerStart(
  plan: DeployPlan,
  script: string,
  o: { exec?: boolean } = {},
): { command?: string[]; args: string[] } {
  const args = imageStart(plan, script, o);
  return plan.app.build?.builder === "buildpacks" ? { command: [LAUNCHER], args } : { args };
}

/** What the container is told besides the app's own values: `PORT` and its runtime's settings. */
export function containerEnv(plan: DeployPlan): { env?: { name: string; value: string }[] } {
  const env = Object.entries(composeEnvironmentMap(plan))
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return env.length === 0 ? {} : { env };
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

/**
 * A container's `command` that runs `script`. Kubernetes puts its own variables into a command: it reads
 * `$(NAME)` as one and `$$` as `$`, also the `$$` around a block of SQL. With each `$` written twice, the
 * shell gets `script` as it is.
 */
export const shellCommand = (script: string): string[] => ["sh", "-c", ...asWritten([script])];

/** `words` of a container's command, in which Kubernetes would put the value of a `$(NAME)`. */
export const asWritten = (words: readonly string[]): string[] =>
  words.map((word) => word.replaceAll("$", () => "$$"));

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
  const image = workloadImage(opts);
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
    ...containerEnv(plan),
    envFrom: [{ secretRef: { name: k8sAppSecretName(plan) } }],
    resources: containerResources(memoryMb),
    securityContext: containerSecurityContext(plan.app.capAdd),
  };

  if (web !== undefined) {
    const path = normalizeHealthPath(web.healthPath);
    const httpHeaders = [{ name: "Host", value: ownHost(plan) }];
    container.ports = [{ name: "http", containerPort: web.port, protocol: "TCP" }];
    container.readinessProbe = {
      httpGet: { path, port: "http", httpHeaders },
      initialDelaySeconds: 5,
      periodSeconds: 10,
      timeoutSeconds: 5,
      failureThreshold,
    };
    container.livenessProbe = {
      httpGet: { path, port: "http", httpHeaders },
      initialDelaySeconds: 15,
      periodSeconds: 15,
      timeoutSeconds: 5,
      failureThreshold,
    };
  } else if (plan.app.healthCheck?.kind === "command") {
    const startDelay = plan.app.healthCheck.startPeriodSeconds ?? 10;
    const { command } = plan.app.healthCheck;
    const probe = {
      exec: {
        command: [
          ...(plan.app.build?.builder === "buildpacks" ? [LAUNCHER, "--"] : []),
          ...(plainWords(command) ?? ["sh", "-c", command]),
        ],
      },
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
    ...(container.readinessProbe === undefined ? { minReadySeconds: MIN_READY_SECONDS } : {}),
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
        securityContext: podSecurityContext(imageUser(plan, opts)),
        terminationGracePeriodSeconds: plan.deploy.drainSeconds,
        ...imagePullSecretsBlock(opts.imagePullSecrets),
        ...waitForDatabases(plan),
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
  const image = workloadImage(opts);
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
        minReadySeconds: MIN_READY_SECONDS,
        revisionHistoryLimit: 5,
        strategy,
        selector: { matchLabels },
        template: {
          metadata: { labels: { ...labels, ...matchLabels } },
          spec: {
            securityContext: podSecurityContext(imageUser(plan, opts)),
            terminationGracePeriodSeconds: worker.stopGraceSeconds,
            ...imagePullSecretsBlock(opts.imagePullSecrets),
            ...waitForDatabases(plan),
            containers: [
              {
                name: sanitizeK8sName(worker.name),
                image,
                ...containerStart(plan, worker.command, { exec: true }),
                ...containerEnv(plan),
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
  const image = workloadImage(opts);
  const webServiceName = k8sWorkloadName(plan.app.name, "web");
  // Until the first image exists a run could only wait for it, and hold back every later one. The
  // first deploy starts the schedule.
  const waits = isPlaceholderImageDigest(image);
  const out: K8sObject[] = [];

  for (const cron of plan.processes.cron) {
    if (!cron.enabled) continue;
    const labels = commonLabels(plan, "cron", cron.name);
    const isRoute = cron.command === undefined && cron.route !== undefined;

    const container: Record<string, unknown> = isRoute
      ? {
          name: sanitizeK8sName(cron.name),
          image: IMAGES.curl.ref,
          // The bearer token goes in on standard input, so it is in no process list.
          command: [
            "/bin/sh",
            "-c",
            `printf 'Authorization: Bearer %s' "$CRON_SECRET" | curl -fsS --max-time 300 -o /dev/null -H @- -H ${shellQuote(`Host: ${ownHost(plan)}`)} ${shellQuote(`http://${webServiceName}${cron.route?.startsWith("/") ? cron.route : `/${cron.route}`}`)}`,
          ],
          env: [
            {
              name: "CRON_SECRET",
              valueFrom: { secretKeyRef: { name: k8sAppSecretName(plan), key: "CRON_SECRET" } },
            },
          ],
          resources: containerResources(64),
          securityContext: containerSecurityContext(),
        }
      : {
          name: sanitizeK8sName(cron.name),
          image,
          ...containerStart(plan, cron.command ?? ""),
          ...containerEnv(plan),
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
        ...(waits ? { suspend: true } : {}),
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
                securityContext: podSecurityContext(isRoute ? HELPER_USER : imageUser(plan, opts)),
                ...(isRoute ? {} : imagePullSecretsBlock(opts.imagePullSecrets)),
                ...(isRoute ? {} : waitForDatabases(plan)),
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
