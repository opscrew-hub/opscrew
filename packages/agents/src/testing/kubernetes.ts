import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createK8sClient,
  type K8sClient,
  type K8sConnectionConfig,
  type K8sResource,
  type K8sTransport,
  type K8sTransportRequest,
  type K8sTransportResponse,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_FIELD_MANAGER,
} from "@opscrew/connector-kubernetes";
import type { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  type KubernetesDatabaseVolume,
  type KubernetesTarget,
} from "@opscrew/plan-schema";
import type { ProvisionServices } from "../provision/types";
import type { RollbackGitHubApi } from "../rollback";
import {
  createProject,
  FakeEngine,
  type FakeEngineScenario,
  FakeGitHub,
  fakeCloudflare,
  projectRunner,
} from "./deploy";
import { createTestPhaseDeps, ScriptedApprovalHandler, type TestPhaseDepsOptions } from "./deps";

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
    /** A PostgreSQL in the namespace (feature 125), with this volume. */
    database?: KubernetesDatabaseVolume;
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
    ...(overrides.database !== undefined && { databaseVolumes: { db: overrides.database } }),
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
    services:
      overrides.database === undefined
        ? []
        : [
            {
              name: "db",
              kind: "postgres",
              version: "17",
              memoryMb: 512,
              enabled: true,
              options: { logins: "separate" },
              reason: "The app uses PostgreSQL.",
              licence: "PostgreSQL",
            },
          ],
    externalServices: overrides.database === undefined ? ["postgres"] : [],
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
  statefulsets: { apiVersion: "apps/v1", kind: "StatefulSet" },
  persistentvolumeclaims: { apiVersion: "v1", kind: "PersistentVolumeClaim" },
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
  /** Resources the login has no rights on, such as `statefulsets` with a role from before one. */
  deniedResources?: readonly string[];
  metricsStatus?: number;
  liveObjects?: K8sResource[];
  podLogs?: Record<string, { current?: string; previous?: string; streamChunks?: string[] }>;
  /** Logs by `<pod>/<container>`; a container that isn't here has none, as one that hasn't started. */
  containerLogs?: Record<string, string>;
  releaseJobOutcome?: "Complete" | "Failed";
  releaseJobLogs?: string;
  /** What the Ingress controller reports on every Ingress (default: no address yet). */
  ingressAddress?: { ip?: string; hostname?: string };
}

/** The fake for a rollback in a cluster: it has every call one makes, not all that the type names. */
export const rollbackGitHub = (fake: FakeGitHub) => fake as FakeGitHub & RollbackGitHubApi;

/** A pod template with a patch over it: annotations by key, containers by name. */
function mergePodTemplate(live: unknown, patch: unknown): Record<string, unknown> {
  type Template = {
    metadata?: Record<string, unknown> & { annotations?: Record<string, string> };
    spec?: Record<string, unknown> & { containers?: Record<string, unknown>[] };
  };
  const base = (live ?? {}) as Template;
  const next = (patch ?? {}) as Template;
  const annotations = { ...base.metadata?.annotations, ...next.metadata?.annotations };
  const before = base.spec?.containers ?? [];
  const given = next.spec?.containers ?? [];
  const metadata = {
    ...base.metadata,
    ...next.metadata,
    ...(Object.keys(annotations).length > 0 && { annotations }),
  };
  return {
    ...base,
    ...next,
    ...(Object.keys(metadata).length > 0 && { metadata }),
    spec: {
      ...base.spec,
      ...next.spec,
      containers: [
        ...before.map((item) => ({ ...item, ...given.find(({ name }) => name === item.name) })),
        ...given.filter(({ name }) => !before.some((item) => item.name === name)),
      ],
    },
  };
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
  /** A test's own answer to a request, before the cluster's: `undefined` leaves it to the cluster. */
  answer: ((request: K8sTransportRequest) => K8sTransportResponse | undefined) | undefined;
  /** How many versions of a Secret were written. */
  private versions = 0;
  /** How many volumes it made, for their uids. */
  private made = 0;
  readonly logRequests: Array<{
    pod: string;
    query?: Record<string, string | number | boolean | undefined>;
  }> = [];

  /** How many objects were created, which each one's uid counts. */
  private made = 0;
  private readonly overPrivileged: boolean;
  private readonly missingRbacVerbs: ReadonlySet<string>;
  private readonly deniedResources: ReadonlySet<string>;
  private readonly metricsStatus: number;
  private readonly podLogs: Record<
    string,
    { current?: string; previous?: string; streamChunks?: string[] }
  >;
  private readonly containerLogs: Record<string, string> | undefined;
  private readonly releaseJobOutcome: "Complete" | "Failed";
  private readonly releaseJobLogs: string;
  private readonly ingressAddress: FakeK8sClusterOptions["ingressAddress"];

  constructor(options: FakeK8sClusterOptions = {}) {
    this.namespace = options.namespace ?? "shop-prod";
    this.clusterServer = options.clusterServer ?? "https://k8s.example.com:6443";
    this.clusterCaSha256 = options.clusterCaSha256 ?? "a".repeat(64);
    this.overPrivileged = options.overPrivileged ?? false;
    this.missingRbacVerbs = new Set(options.missingRbacVerbs ?? []);
    this.deniedResources = new Set(options.deniedResources ?? []);
    this.metricsStatus = options.metricsStatus ?? 200;
    this.podLogs = options.podLogs ?? {};
    this.containerLogs = options.containerLogs;
    this.releaseJobOutcome = options.releaseJobOutcome ?? "Complete";
    this.releaseJobLogs = options.releaseJobLogs ?? "migration ok\n";
    this.ingressAddress = options.ingressAddress;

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
        const own = this.answer?.(req);
        if (own !== undefined) return own;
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
          const allowed =
            ns === this.namespace &&
            !this.missingRbacVerbs.has(verb) &&
            !this.deniedResources.has(resource);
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
          if (this.containerLogs !== undefined) {
            const body = this.containerLogs[`${podName}/${req.query?.container}`];
            if (body !== undefined) return { status: 200, headers: {}, body };
            const message = `container "${req.query?.container}" in pod "${podName}" has no log yet`;
            return { status: 400, headers: {}, body: JSON.stringify({ message }) };
          }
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
          this.made += 1;
          body.metadata.uid = `made-${this.made}`;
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

          // A manager's apply drops what it owned before and doesn't send now: `opscrew` owns the
          // selector, so its patch without one leaves an invalid Deployment.
          if (
            manager === OPSCREW_FIELD_MANAGER &&
            existing !== undefined &&
            body.kind === "Deployment" &&
            (body.spec as Record<string, unknown> | undefined)?.selector === undefined
          ) {
            return {
              status: 422,
              headers: {},
              body: JSON.stringify({
                reason: "Invalid",
                message: "Deployment is invalid: spec.selector: Required value",
              }),
            };
          }

          const merged = this.mergePatch(existing, body, manager, force);
          // Only a Secret's version is looked at; one in the patch must be the live one.
          if (body.kind === "Secret" && !dryRun) {
            const sent = body.metadata.resourceVersion;
            if (sent !== undefined && sent !== existing?.metadata.resourceVersion) {
              const message = "Operation cannot be fulfilled: the object has been modified";
              return { status: 409, headers: {}, body: JSON.stringify({ message }) };
            }
            merged.metadata.resourceVersion = String(++this.versions);
          }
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
      const spec = (base.spec ?? {}) as Record<string, unknown>;
      const next = (patch.spec ?? {}) as Record<string, unknown>;
      if (patch.kind === "Deployment") {
        base.spec = { ...spec, ...next, template: mergePodTemplate(spec.template, next.template) };
      } else if (patch.kind === "CronJob" && next.jobTemplate !== undefined) {
        const job = (spec.jobTemplate ?? {}) as { spec?: Record<string, unknown> };
        const nextJob = next.jobTemplate as { spec?: Record<string, unknown> };
        base.spec = {
          ...spec,
          ...next,
          jobTemplate: {
            ...job,
            ...nextJob,
            spec: {
              ...job.spec,
              ...nextJob.spec,
              template: mergePodTemplate(job.spec?.template, nextJob.spec?.template),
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
      if (patch.kind === "PersistentVolumeClaim") base.metadata.uid ??= `uid-${++this.made}`;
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

    // Who suspended a CronJob last: OpsCrew until the first image, or the pipeline that started it.
    const suspend = (patch.spec as Record<string, unknown> | undefined)?.suspend;
    if (base.kind === "CronJob" && suspend !== undefined) {
      base.metadata.managedFields = [
        { manager, operation: "Apply", fieldsV1: { "f:spec": { "f:suspend": {} } } },
      ];
    }

    if (base.kind === "Ingress" && this.ingressAddress !== undefined) {
      base.status = { loadBalancer: { ingress: [this.ingressAddress] } };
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

    // And a database's Pod, of the version just applied.
    if (base.kind === "StatefulSet") {
      const revision = `${base.metadata.name}-${base.metadata.generation ?? 1}`;
      base.status = {
        observedGeneration: base.metadata.generation ?? 1,
        readyReplicas: 1,
        updatedReplicas: 1,
        currentRevision: revision,
        updateRevision: revision,
      };
    }

    return base;
  }
}

/** The certificate authority of the {@link FakeK8sCluster}'s connection: no real certificate. */
const TEST_CLUSTER_CA = "-----BEGIN CERTIFICATE-----\nb3BzY3Jldw==\n-----END CERTIFICATE-----\n";

/** The connection of the user's own login to `cluster`, a token unless `auth` says otherwise. */
export function testClusterConnection(
  cluster: FakeK8sCluster,
  auth: K8sConnectionConfig["auth"] = {
    kind: "bearer",
    token: fakeSecret("generic-password", "cluster login"),
  },
): K8sConnectionConfig {
  return {
    clusterServer: cluster.clusterServer,
    clusterCaSha256: cluster.clusterCaSha256,
    caPem: TEST_CLUSTER_CA,
    auth,
  };
}

/** `show -json` of the root with the app's tunnel to its Service in the namespace. */
export function clusterTunnelPlanJson(plan: DeployPlan) {
  const { domain, www } = plan.dns;
  const hostnames = [domain, ...(www ? [`www.${domain}`] : [])];
  const resource = (type: string, name: string, key: string, values: Record<string, unknown>) => ({
    address: `module.tunnel.${type}.${name}${key}`,
    mode: "managed",
    type,
    name,
    values,
    sensitive_values: {},
  });
  const route = (hostname: string | null, service: string) => ({
    hostname,
    path: null,
    service,
    origin_request: null,
  });
  return {
    format_version: "1.2",
    planned_values: {
      root_module: {
        child_modules: [
          {
            address: "module.tunnel",
            resources: [
              resource("cloudflare_zero_trust_tunnel_cloudflared", "this", "", {
                id: "tunnel-app",
                name: `opscrew-${plan.app.name}`,
                config_src: "cloudflare",
              }),
              resource("cloudflare_zero_trust_tunnel_cloudflared_config", "this", "", {
                tunnel_id: "tunnel-app",
                config: {
                  ingress: [
                    ...hostnames.map((name) =>
                      route(name ?? null, `http://${plan.app.name}-web:80`),
                    ),
                    route(null, "http_status:404"),
                  ],
                  origin_request: null,
                },
              }),
              ...hostnames.map((name) =>
                resource("cloudflare_dns_record", "route", `["${name}"]`, {
                  name,
                  type: "CNAME",
                  content: "tunnel-app.cfargotunnel.com",
                  proxied: true,
                }),
              ),
            ],
          },
        ],
      },
    },
    resource_changes: [],
    variables: {},
    configuration: { root_module: { variables: {} } },
  };
}

/** `show -json` of the root with only the app's record at the Ingress controller. */
export function clusterRecordPlanJson(plan: DeployPlan, address: string) {
  return {
    format_version: "1.2",
    planned_values: {
      root_module: {
        child_modules: [
          {
            address: "module.dns",
            resources: [
              {
                address: "module.dns.cloudflare_dns_record.app",
                mode: "managed",
                type: "cloudflare_dns_record",
                name: "app",
                values: {
                  name: plan.dns.domain,
                  type: "A",
                  content: address,
                  proxied: plan.dns.proxied,
                },
                sensitive_values: {},
              },
            ],
          },
        ],
      },
    },
    resource_changes: [],
    variables: {},
    configuration: { root_module: { variables: {} } },
  };
}

/**
 * A project on GitHub whose app runs in `cluster`, with what a whole `opscrew provision` needs: a
 * Git repository with a Dockerfile, GitHub, Cloudflare, the engine (`engine`: its scenario) and the
 * user's own login to the cluster. Its image is public unless a test sets a login for it.
 */
export async function kubernetesProject(
  options: {
    plan?: DeployPlan;
    cluster?: FakeK8sCluster;
    dockerfile?: string;
    env?: TestPhaseDepsOptions["env"];
    fetch?: TestPhaseDepsOptions["fetch"];
    approve?: ConstructorParameters<typeof ScriptedApprovalHandler>[0];
    engine?: FakeEngineScenario;
    auth?: K8sConnectionConfig["auth"];
  } = {},
) {
  const plan = options.plan ?? testKubernetesPlan();
  const project = await createProject(plan);
  if (options.dockerfile !== undefined) {
    await writeFile(join(project.root, "Dockerfile"), options.dockerfile);
    await project.git(project.root, "commit", "-am", "Dockerfile");
  }
  const { target } = plan;
  if (target.provider !== "kubernetes") throw new Error("expected a Kubernetes plan");
  const cluster = options.cluster ?? new FakeK8sCluster({ namespace: target.namespace });
  const handler = new ScriptedApprovalHandler(options.approve ?? (() => true));
  const deps = await createTestPhaseDeps({
    root: project.root,
    // Git reads its own settings from the process's environment.
    env: {
      PATH: process.env.PATH,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      ...options.env,
    },
    runner: projectRunner(),
    approvalHandler: handler,
    ...(options.fetch !== undefined && { fetch: options.fetch }),
  });
  const github = new FakeGitHub();
  const cloudflare = fakeCloudflare();
  const engine = new FakeEngine(options.engine);
  const seed = createHash("sha256").update("kubernetes test key").digest();
  const kubernetes = {
    client: cluster.createClient(deps.redactor),
    connection: testClusterConnection(cluster, options.auth),
    transport: cluster.createTransport(),
    randomBytes: (size: number) => new Uint8Array(seed.subarray(0, size)),
    wait: { intervalMs: 1, timeoutMs: 50 },
  };
  const services: ProvisionServices = {
    github,
    cloudflare,
    engine: async () => engine,
    sleep: async () => undefined,
    kubernetes,
  };
  return { ...project, plan, cluster, deps, handler, github, cloudflare, engine, services };
}
