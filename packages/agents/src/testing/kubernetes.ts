import {
  createK8sClient,
  type K8sClient,
  type K8sResource,
  type K8sTransport,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_FIELD_MANAGER,
} from "@opscrew/connector-kubernetes";
import type { Redactor } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, type KubernetesTarget } from "@opscrew/plan-schema";

/** Default pinned image digest for offline Kubernetes tests. */
export const TEST_K8S_IMAGE =
  "ghcr.io/acme/shop@sha256:1111111111111111111111111111111111111111111111111111111111111111";
export const TEST_K8S_IMAGE_PREV =
  "ghcr.io/acme/shop@sha256:2222222222222222222222222222222222222222222222222222222222222222";
export const TEST_K8S_IMAGE_CI =
  "ghcr.io/acme/shop@sha256:3333333333333333333333333333333333333333333333333333333333333333";

/** Builds a valid Kubernetes `DeployPlan` for offline tests. */
export function testKubernetesPlan(
  overrides: {
    appName?: string;
    namespace?: string;
    clusterKind?: KubernetesTarget["clusterKind"];
    domain?: string;
    dnsProvider?: "cloudflare" | "none";
    ingressClassName?: string;
    tlsSecretName?: string;
    tunnel?: "cloudflare";
    hpa?: KubernetesTarget["hpa"];
    networkPolicy?: boolean;
    releaseCommand?: string;
    workers?: DeployPlan["processes"]["workers"];
    cron?: DeployPlan["processes"]["cron"];
    env?: DeployPlan["app"]["env"];
    deployed?: boolean;
  } = {},
): DeployPlan {
  const appName = overrides.appName ?? "shop";
  const namespace = overrides.namespace ?? "shop-prod";
  const target: KubernetesTarget = {
    provider: "kubernetes",
    mode: "kubernetes",
    namespace,
    clusterKind: overrides.clusterKind ?? "k3s",
    networkPolicy: overrides.networkPolicy ?? true,
    ...(overrides.ingressClassName !== undefined && {
      ingressClassName: overrides.ingressClassName,
    }),
    ...(overrides.tlsSecretName !== undefined && {
      tlsSecretName: overrides.tlsSecretName,
    }),
    ...(overrides.tunnel !== undefined && { tunnel: overrides.tunnel }),
    ...(overrides.hpa !== undefined && { hpa: overrides.hpa }),
  };

  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    target,
    app: {
      name: appName,
      dockerfile: "Dockerfile",
      buildContext: ".",
      port: 3000,
      healthPath: "/health",
      memoryMb: 512,
      ...(overrides.releaseCommand !== undefined && {
        releaseCommand: overrides.releaseCommand,
      }),
      env: overrides.env ?? [],
    },
    services: [],
    externalServices: ["postgres"],
    processes: {
      workers: overrides.workers ?? [],
      cron: overrides.cron ?? [],
    },
    dns: {
      provider:
        overrides.dnsProvider ?? (overrides.tunnel === "cloudflare" ? "cloudflare" : "none"),
      ...(overrides.domain !== undefined && { domain: overrides.domain }),
      proxied: false,
    },
    security: {},
    deploy: { strategy: "rolling" },
    cicd: {
      provider: "github-actions",
      registry: "ghcr",
      branch: "main",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
    },
    infra: { engine: "tofu", dir: "opscrew/infra/prod" },
    cost: {
      monthly: { amount: 0, currency: "USD" },
      breakdown: [],
      pricesIncludeVat: true,
      source: "static",
      asOf: "2026-10-11T12:00:00.000Z",
    },
    codeChanges: [],
    ...(overrides.deployed
      ? {
          deployment: {
            lastApplyAt: "2026-10-11T12:05:00.000Z",
            firstDeployAt: "2026-10-11T12:05:00.000Z",
            lastPlanHash: "a".repeat(64),
          },
        }
      : {}),
  });
}

const PLURAL_TO_META: Record<string, { apiVersion: string; kind: string }> = {
  deployments: { apiVersion: "apps/v1", kind: "Deployment" },
  services: { apiVersion: "v1", kind: "Service" },
  ingresses: { apiVersion: "networking.k8s.io/v1", kind: "Ingress" },
  cronjobs: { apiVersion: "batch/v1", kind: "CronJob" },
  configmaps: { apiVersion: "v1", kind: "ConfigMap" },
  secrets: { apiVersion: "v1", kind: "Secret" },
  horizontalpodautoscalers: { apiVersion: "autoscaling/v2", kind: "HorizontalPodAutoscaler" },
  poddisruptionbudgets: { apiVersion: "policy/v1", kind: "PodDisruptionBudget" },
  networkpolicies: { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" },
  jobs: { apiVersion: "batch/v1", kind: "Job" },
  pods: { apiVersion: "v1", kind: "Pod" },
  events: { apiVersion: "v1", kind: "Event" },
};

/** Options for {@link FakeK8sCluster}. */
export interface FakeK8sClusterOptions {
  namespace?: string;
  clusterServer?: string;
  clusterCaSha256?: string;
  overPrivileged?: boolean;
  missingRbacVerbs?: readonly string[];
  metricsStatus?: number;
  liveObjects?: K8sResource[];
  podLogs?: Record<string, { current?: string; previous?: string; streamChunks?: string[] }>;
  releaseJobOutcome?: "Complete" | "Failed";
  releaseJobLogs?: string;
}

/**
 * In-memory fake Kubernetes API server supporting RBAC `SelfSubjectAccessReview`, GitOps marker
 * inspection, SSA `dryRun=All` & live apply with `opscrew` / `opscrew-ci` field-ownership
 * tracking, release Jobs, Deployments/Pods/HPAs/CronJobs/Events observation, and pod log
 * reading/streaming.
 */
export class FakeK8sCluster {
  readonly namespace: string;
  readonly clusterServer: string;
  readonly clusterCaSha256: string;
  readonly objects = new Map<string, K8sResource>();
  readonly patchCalls: Array<{
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body: K8sResource;
  }> = [];
  readonly deleteCalls: Array<{ path: string }> = [];
  readonly logRequests: Array<{
    pod: string;
    query?: Record<string, string | number | boolean | undefined>;
  }> = [];

  private readonly overPrivileged: boolean;
  private readonly missingRbacVerbs: ReadonlySet<string>;
  private readonly metricsStatus: number;
  private readonly podLogs: Record<
    string,
    { current?: string; previous?: string; streamChunks?: string[] }
  >;
  private readonly releaseJobOutcome: "Complete" | "Failed";
  private readonly releaseJobLogs: string;

  constructor(options: FakeK8sClusterOptions = {}) {
    this.namespace = options.namespace ?? "shop-prod";
    this.clusterServer = options.clusterServer ?? "https://k8s.example.com:6443";
    this.clusterCaSha256 = options.clusterCaSha256 ?? "a".repeat(64);
    this.overPrivileged = options.overPrivileged ?? false;
    this.missingRbacVerbs = new Set(options.missingRbacVerbs ?? []);
    this.metricsStatus = options.metricsStatus ?? 200;
    this.podLogs = options.podLogs ?? {};
    this.releaseJobOutcome = options.releaseJobOutcome ?? "Complete";
    this.releaseJobLogs = options.releaseJobLogs ?? "migration ok\n";

    for (const obj of options.liveObjects ?? []) {
      this.put(obj);
    }
  }

  key(apiVersion: string, kind: string, name: string): string {
    return `${apiVersion}|${kind}|${name}`;
  }

  put(obj: K8sResource): void {
    this.objects.set(this.key(obj.apiVersion, obj.kind, obj.metadata.name), structuredClone(obj));
  }

  get(apiVersion: string, kind: string, name: string): K8sResource | undefined {
    return this.objects.get(this.key(apiVersion, kind, name));
  }

  /** Simulates `opscrew-ci` updating `containers[].image` via SSA (`force=true`). */
  simulateCiImageDeploy(deploymentName: string, containerName: string, newImage: string): void {
    const dep = this.get("apps/v1", "Deployment", deploymentName);
    if (!dep) throw new Error(`Deployment ${deploymentName} not found in FakeK8sCluster`);
    const spec = dep.spec as Record<string, unknown>;
    const template = spec.template as Record<string, unknown>;
    const podSpec = template.spec as Record<string, unknown>;
    const containers = podSpec.containers as Array<Record<string, unknown>>;
    const c = containers.find((item) => item.name === containerName);
    if (!c) throw new Error(`Container ${containerName} not found in ${deploymentName}`);
    c.image = newImage;

    const existingFields = dep.metadata.managedFields ?? [];
    const filtered = existingFields.filter((e) => e.manager !== OPSCREW_CI_FIELD_MANAGER);
    dep.metadata.managedFields = [
      ...filtered,
      {
        manager: OPSCREW_CI_FIELD_MANAGER,
        operation: "Apply",
        fieldsV1: {
          "f:spec": {
            "f:template": {
              "f:spec": {
                "f:containers": {
                  [`k:{"name":${JSON.stringify(containerName)}}`]: {
                    "f:image": {},
                  },
                },
              },
            },
          },
        },
      },
    ];
    this.put(dep);
  }

  createTransport(): K8sTransport {
    return {
      clusterServer: this.clusterServer,
      clusterCaSha256: this.clusterCaSha256,
      request: async (req) => {
        if (req.path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
          const parsed = JSON.parse(req.body ?? "{}") as {
            spec?: {
              resourceAttributes?: { namespace?: string; resource?: string; verb?: string };
            };
          };
          const ns = parsed.spec?.resourceAttributes?.namespace ?? "";
          const resource = parsed.spec?.resourceAttributes?.resource ?? "";
          const verb = parsed.spec?.resourceAttributes?.verb ?? "";
          if (ns === "") {
            return {
              status: 201,
              headers: {},
              body: JSON.stringify({ status: { allowed: this.overPrivileged } }),
            };
          }
          // Least-privilege bootstrap Role never grants rolebindings or serviceaccounts/token.
          if (resource === "rolebindings" || resource === "serviceaccounts") {
            return {
              status: 201,
              headers: {},
              body: JSON.stringify({ status: { allowed: false } }),
            };
          }
          const allowed = ns === this.namespace && !this.missingRbacVerbs.has(verb);
          return {
            status: 201,
            headers: {},
            body: JSON.stringify({ status: { allowed } }),
          };
        }

        if (req.path === `/api/v1/namespaces/${this.namespace}`) {
          return { status: 403, headers: {}, body: JSON.stringify({ reason: "Forbidden" }) };
        }

        if (req.path === `/apis/metrics.k8s.io/v1beta1/namespaces/${this.namespace}/pods`) {
          return {
            status: this.metricsStatus,
            headers: {},
            body:
              this.metricsStatus === 200
                ? JSON.stringify({ items: [] })
                : JSON.stringify({ reason: "NotFound" }),
          };
        }

        // Pod logs endpoint
        const logMatch = /^\/api\/v1\/namespaces\/[^/]+\/pods\/([^/]+)\/log$/.exec(req.path);
        if (logMatch !== null && req.method === "GET") {
          const podName = decodeURIComponent(logMatch[1] as string);
          this.logRequests.push({ pod: podName, query: req.query });
          const entry = this.podLogs[podName];
          const text =
            req.query?.previous === true
              ? (entry?.previous ?? "")
              : (entry?.current ?? this.releaseJobLogs);
          return { status: 200, headers: {}, body: text };
        }

        if (req.method === "GET") {
          const parts = req.path.split("/").filter(Boolean);
          const last = parts.at(-1) ?? "";
          if (last in PLURAL_TO_META) {
            const meta = PLURAL_TO_META[last] as { apiVersion: string; kind: string };
            let items = [...this.objects.values()].filter(
              (o) => o.apiVersion === meta.apiVersion && o.kind === meta.kind,
            );
            if (req.query?.labelSelector) {
              const pairs = String(req.query.labelSelector)
                .split(",")
                .map((s) => s.split("="));
              items = items.filter((o) =>
                pairs.every(([k, v]) => o.metadata.labels?.[k as string] === v),
              );
            }
            return { status: 200, headers: {}, body: JSON.stringify({ items }) };
          }
          const plural = parts.at(-2) ?? "";
          const meta = PLURAL_TO_META[plural];
          if (meta) {
            const item = this.get(meta.apiVersion, meta.kind, decodeURIComponent(last));
            if (item) return { status: 200, headers: {}, body: JSON.stringify(item) };
          }
          return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
        }

        if (req.method === "POST") {
          const body = JSON.parse(req.body ?? "{}") as K8sResource;
          if (body.kind === "Job") {
            const withStatus: K8sResource = {
              ...structuredClone(body),
              status: {
                conditions: [
                  {
                    type: this.releaseJobOutcome,
                    status: "True",
                    reason:
                      this.releaseJobOutcome === "Complete" ? "Completed" : "BackoffLimitExceeded",
                  },
                ],
              },
            };
            this.put(withStatus);
            this.put({
              apiVersion: "v1",
              kind: "Pod",
              metadata: {
                name: `${body.metadata.name}-pod`,
                namespace: this.namespace,
                labels: { "job-name": body.metadata.name },
              },
              status: { phase: this.releaseJobOutcome === "Complete" ? "Succeeded" : "Failed" },
            });
            return { status: 201, headers: {}, body: JSON.stringify(withStatus) };
          }
          this.put(body);
          return { status: 201, headers: {}, body: JSON.stringify(body) };
        }

        if (req.method === "PATCH") {
          const body = JSON.parse(req.body ?? "{}") as K8sResource;
          this.patchCalls.push({ path: req.path, query: req.query, body });
          const dryRun = req.query?.dryRun === "All";
          const force = req.query?.force === true || req.query?.force === "true";
          const manager = String(req.query?.fieldManager ?? OPSCREW_FIELD_MANAGER);
          const existing = this.get(body.apiVersion, body.kind, body.metadata.name);

          // Simulate SSA 409 conflict if `opscrew` attempts to set `containers[].image` with
          // `force=false` while `opscrew-ci` owns it.
          if (
            !force &&
            manager === OPSCREW_FIELD_MANAGER &&
            existing !== undefined &&
            body.kind === "Deployment"
          ) {
            const ciOwnsImage = (existing.metadata.managedFields ?? []).some(
              (m) => m.manager === OPSCREW_CI_FIELD_MANAGER,
            );
            const containers = (
              (body.spec as Record<string, unknown> | undefined)?.template as
                | Record<string, unknown>
                | undefined
            )?.spec as Record<string, unknown> | undefined;
            const list =
              (containers?.containers as Array<Record<string, unknown>> | undefined) ?? [];
            if (ciOwnsImage && list.some((c) => typeof c.image === "string")) {
              return {
                status: 409,
                headers: {},
                body: JSON.stringify({
                  reason: "Conflict",
                  message: `Apply failed with 1 conflict: conflict with "${OPSCREW_CI_FIELD_MANAGER}" using apps/v1: .spec.template.spec.containers[name="web"].image`,
                  details: {
                    causes: [
                      {
                        reason: "FieldManagerConflict",
                        field: '.spec.template.spec.containers[name="web"].image',
                      },
                    ],
                  },
                }),
              };
            }
          }

          const merged = this.mergePatch(existing, body, manager, force);
          if (!dryRun) {
            this.put(merged);
          }
          return { status: 200, headers: {}, body: JSON.stringify(merged) };
        }

        if (req.method === "DELETE") {
          this.deleteCalls.push({ path: req.path });
          const parts = req.path.split("/").filter(Boolean);
          const last = decodeURIComponent(parts.at(-1) ?? "");
          const plural = parts.at(-2) ?? "";
          const meta = PLURAL_TO_META[plural];
          if (meta) {
            const k = this.key(meta.apiVersion, meta.kind, last);
            if (this.objects.has(k)) {
              this.objects.delete(k);
              return { status: 200, headers: {}, body: JSON.stringify({ status: "Success" }) };
            }
          }
          return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
        }

        return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
      },
      stream: async (req) => {
        const logMatch = /^\/api\/v1\/namespaces\/[^/]+\/pods\/([^/]+)\/log$/.exec(req.path);
        const podName = logMatch !== null ? decodeURIComponent(logMatch[1] as string) : "";
        this.logRequests.push({ pod: podName, query: req.query });
        const chunks = this.podLogs[podName]?.streamChunks ?? [
          this.podLogs[podName]?.current ?? "",
        ];
        async function* gen() {
          for (const chunk of chunks) {
            if (req.signal?.aborted) return;
            yield chunk;
          }
        }
        return { status: 200, headers: {}, chunks: gen() };
      },
    };
  }

  createClient(redactor?: Redactor): K8sClient {
    return createK8sClient(this.createTransport(), redactor !== undefined ? { redactor } : {});
  }

  private mergePatch(
    existing: K8sResource | undefined,
    patch: K8sResource,
    manager: string,
    force: boolean,
  ): K8sResource {
    const base: K8sResource = existing ? structuredClone(existing) : structuredClone(patch);

    if (existing) {
      // Shallow-merge metadata labels/annotations and deep-merge spec.template.spec.containers by name
      base.metadata = {
        ...base.metadata,
        ...patch.metadata,
        labels: { ...(base.metadata.labels ?? {}), ...(patch.metadata.labels ?? {}) },
        ...(base.metadata.annotations || patch.metadata.annotations
          ? {
              annotations: {
                ...(base.metadata.annotations ?? {}),
                ...(patch.metadata.annotations ?? {}),
              },
            }
          : {}),
        generation: (base.metadata.generation ?? 1) + 1,
      };
      if (patch.kind === "Deployment") {
        const bSpec = (base.spec ?? {}) as Record<string, unknown>;
        const pSpec = (patch.spec ?? {}) as Record<string, unknown>;
        const bTpl = (bSpec.template ?? {}) as Record<string, unknown>;
        const pTpl = (pSpec.template ?? {}) as Record<string, unknown>;
        const bMeta = (bTpl.metadata ?? {}) as Record<string, unknown>;
        const pMeta = (pTpl.metadata ?? {}) as Record<string, unknown>;
        const bPodSpec = (bTpl.spec ?? {}) as Record<string, unknown>;
        const pPodSpec = (pTpl.spec ?? {}) as Record<string, unknown>;
        const bContainers =
          (bPodSpec.containers as Array<Record<string, unknown>> | undefined) ?? [];
        const pContainers =
          (pPodSpec.containers as Array<Record<string, unknown>> | undefined) ?? [];

        const mergedContainers = bContainers.map((bc) => {
          const pc = pContainers.find((item) => item.name === bc.name);
          if (!pc) return bc;
          return { ...bc, ...pc };
        });
        for (const pc of pContainers) {
          if (!mergedContainers.some((c) => c.name === pc.name)) mergedContainers.push(pc);
        }

        base.spec = {
          ...bSpec,
          ...pSpec,
          template: {
            ...bTpl,
            ...pTpl,
            metadata: {
              ...bMeta,
              ...pMeta,
              ...(bMeta.annotations || pMeta.annotations
                ? {
                    annotations: {
                      ...((bMeta.annotations as Record<string, string> | undefined) ?? {}),
                      ...((pMeta.annotations as Record<string, string> | undefined) ?? {}),
                    },
                  }
                : {}),
            },
            spec: {
              ...bPodSpec,
              ...pPodSpec,
              containers: mergedContainers,
            },
          },
        };
      } else if (patch.spec !== undefined) {
        base.spec = {
          ...((base.spec as Record<string, unknown> | undefined) ?? {}),
          ...(patch.spec as Record<string, unknown>),
        };
      }
      if (patch.data !== undefined) {
        base.data = {
          ...(base.data as Record<string, string> | undefined),
          ...(patch.data as Record<string, string>),
        };
      }
    } else {
      base.metadata.generation = 1;
    }

    // Update managedFields when CI claims image or OpsCrew reclaims it with force=true.
    if (force && manager === OPSCREW_FIELD_MANAGER && base.metadata.managedFields) {
      base.metadata.managedFields = base.metadata.managedFields.filter(
        (m) => m.manager !== OPSCREW_CI_FIELD_MANAGER,
      );
    } else if (manager === OPSCREW_CI_FIELD_MANAGER && base.kind === "Deployment") {
      const pContainers = (
        (
          (patch.spec as Record<string, unknown> | undefined)?.template as
            | Record<string, unknown>
            | undefined
        )?.spec as Record<string, unknown> | undefined
      )?.containers as Array<Record<string, unknown>> | undefined;
      const imageEntries: Record<string, unknown> = {};
      for (const c of pContainers ?? []) {
        if (typeof c.name === "string" && typeof c.image === "string") {
          imageEntries[`k:{"name":${JSON.stringify(c.name)}}`] = { "f:image": {} };
        }
      }
      if (Object.keys(imageEntries).length > 0) {
        const existingFields = base.metadata.managedFields ?? [];
        base.metadata.managedFields = [
          ...existingFields.filter((m) => m.manager !== OPSCREW_CI_FIELD_MANAGER),
          {
            manager: OPSCREW_CI_FIELD_MANAGER,
            operation: "Apply",
            fieldsV1: {
              "f:spec": {
                "f:template": {
                  "f:spec": {
                    "f:containers": imageEntries,
                  },
                },
              },
            },
          },
        ];
      }
    }

    // Mark Deployments as immediately ready for rollout waits
    if (base.kind === "Deployment") {
      const spec = (base.spec ?? {}) as Record<string, unknown>;
      const desired = typeof spec.replicas === "number" ? spec.replicas : 1;
      base.status = {
        observedGeneration: base.metadata.generation ?? 1,
        replicas: desired,
        updatedReplicas: desired,
        availableReplicas: desired,
        readyReplicas: desired,
        conditions: [{ type: "Available", status: "True" }],
      };
    }

    return base;
  }
}
