import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  K8S_PLAN_SCHEMA_VERSION,
  type K8sPlan,
  K8sPlanSchema,
  k8sPlanHash,
  k8sSecretAggregateHash,
  k8sSecretFingerprints,
} from "./hash";
import {
  buildImageOnlyPatch,
  managedContainerImageNames,
  planK8s,
  probeMetricsServer,
  stripContainerImages,
} from "./plan";
import { createK8sClient } from "./transport";
import {
  type K8sResource,
  type K8sTransport,
  OPSCREW_APP_LABEL,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
} from "./types";

const VALUE_KEY = new Uint8Array(32).fill(0x42);

function makeDeployment(image: string, extras?: Partial<K8sResource>): K8sResource {
  return {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: "web",
      namespace: "shop-prod",
      labels: {
        [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
        [OPSCREW_APP_LABEL]: "shop",
        [OPSCREW_ENV_LABEL]: "prod",
      },
    },
    spec: {
      template: {
        spec: {
          containers: [
            {
              name: "web",
              image,
              resources: { requests: { cpu: "100m", memory: "256Mi" } },
            },
          ],
        },
      },
    },
    ...extras,
  };
}

function makePlanTransport(options: {
  liveObjects?: K8sResource[];
  metricsStatus?: number;
  patchResponder?: (
    path: string,
    query: Record<string, string | number | boolean | undefined> | undefined,
    body: K8sResource,
  ) => { status: number; body: unknown };
}) {
  const live = new Map<string, K8sResource>();
  for (const obj of options.liveObjects ?? []) {
    const key = `${obj.apiVersion}|${obj.kind}|${obj.metadata.name}`;
    live.set(key, obj);
  }
  const patchCalls: Array<{
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body: K8sResource;
  }> = [];

  const transport: K8sTransport = {
    clusterServer: "https://k8s.example.com:6443",
    clusterCaSha256: "a".repeat(64),
    async request(req) {
      if (req.path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
        const parsed = JSON.parse(req.body ?? "{}") as {
          spec?: { resourceAttributes?: { namespace?: string } };
        };
        const ns = parsed.spec?.resourceAttributes?.namespace ?? "";
        return {
          status: 201,
          headers: {},
          body: JSON.stringify({ status: { allowed: ns === "shop-prod" } }),
        };
      }
      if (req.path === "/api/v1/namespaces/shop-prod") {
        return { status: 403, headers: {}, body: JSON.stringify({ reason: "Forbidden" }) };
      }
      if (req.path === "/apis/metrics.k8s.io/v1beta1/namespaces/shop-prod/pods") {
        const status = options.metricsStatus ?? 200;
        return {
          status,
          headers: {},
          body:
            status === 200 ? JSON.stringify({ items: [] }) : JSON.stringify({ reason: "NotFound" }),
        };
      }
      if (req.method === "GET") {
        // Collection list vs item get
        const parts = req.path.split("/").filter(Boolean);
        const last = parts.at(-1) ?? "";
        const pluralToKind: Record<string, { apiVersion: string; kind: string }> = {
          deployments: { apiVersion: "apps/v1", kind: "Deployment" },
          services: { apiVersion: "v1", kind: "Service" },
          ingresses: { apiVersion: "networking.k8s.io/v1", kind: "Ingress" },
          cronjobs: { apiVersion: "batch/v1", kind: "CronJob" },
          configmaps: { apiVersion: "v1", kind: "ConfigMap" },
          secrets: { apiVersion: "v1", kind: "Secret" },
          horizontalpodautoscalers: {
            apiVersion: "autoscaling/v2",
            kind: "HorizontalPodAutoscaler",
          },
          poddisruptionbudgets: { apiVersion: "policy/v1", kind: "PodDisruptionBudget" },
          networkpolicies: { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" },
          jobs: { apiVersion: "batch/v1", kind: "Job" },
          events: { apiVersion: "v1", kind: "Event" },
        };
        if (last in pluralToKind) {
          const meta = pluralToKind[last] as { apiVersion: string; kind: string };
          let items = [...live.values()].filter(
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
        const meta = pluralToKind[plural];
        if (meta) {
          const item = live.get(`${meta.apiVersion}|${meta.kind}|${last}`);
          if (item) return { status: 200, headers: {}, body: JSON.stringify(item) };
        }
        return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
      }
      if (req.method === "PATCH") {
        const body = JSON.parse(req.body ?? "{}") as K8sResource;
        patchCalls.push({ path: req.path, query: req.query, body });
        if (options.patchResponder) {
          const res = options.patchResponder(req.path, req.query, body);
          return { status: res.status, headers: {}, body: JSON.stringify(res.body) };
        }
        return { status: 200, headers: {}, body: JSON.stringify(body) };
      }
      return { status: 404, headers: {}, body: "{}" };
    },
  };

  return { client: createK8sClient(transport), patchCalls };
}

describe("K8sPlanSchema, k8sPlanHash, and keyed HMAC-SHA-256 secret fingerprints", () => {
  it("computes keyed HMAC-SHA-256 fingerprints distinct from unkeyed SHA-256 and never leaks plaintext", () => {
    const dbPassword = fakeSecret("generic-password", "k8s-db-pass");
    const fps = k8sSecretFingerprints(VALUE_KEY, { DATABASE_PASSWORD: dbPassword });
    expect(fps.DATABASE_PASSWORD).toMatch(/^[0-9a-f]{64}$/);
    expect(fps.DATABASE_PASSWORD).not.toBe(sha256Hex(dbPassword));
    expect(fps.DATABASE_PASSWORD).not.toBe(sha256Hex(`DATABASE_PASSWORD\0${dbPassword}`));
    expect(JSON.stringify(fps)).not.toContain(dbPassword);

    const otherKey = new Uint8Array(32).fill(0x99);
    expect(
      k8sSecretFingerprints(otherKey, { DATABASE_PASSWORD: dbPassword }).DATABASE_PASSWORD,
    ).not.toBe(fps.DATABASE_PASSWORD);

    const agg1 = k8sSecretAggregateHash(VALUE_KEY, [
      { name: "app-env", values: { DATABASE_PASSWORD: dbPassword } },
    ]);
    const agg2 = k8sSecretAggregateHash(VALUE_KEY, [
      { name: "app-env", values: { DATABASE_PASSWORD: `${dbPassword}-rotated` } },
    ]);
    expect(agg1).toMatch(/^[0-9a-f]{64}$/);
    expect(agg1).not.toBe(agg2);
  });

  it("refuses plaintext Secret manifests, Namespace pruning, and non-rollback imageReclaimPatches", () => {
    const base: K8sPlan = {
      schemaVersion: K8S_PLAN_SCHEMA_VERSION,
      action: "apply",
      app: "shop",
      environment: "prod",
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      namespace: "shop-prod",
      manifests: [],
      secrets: [],
      prune: [],
    };
    expect(k8sPlanHash(base)).toMatch(/^[0-9a-f]{64}$/);

    // Plaintext Secret.data rejected
    expect(
      K8sPlanSchema.safeParse({
        ...base,
        manifests: [
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: { name: "app-env", namespace: "shop-prod" },
            data: { KEY: "dmFs" },
          },
        ],
      }).success,
    ).toBe(false);

    // Pruning Namespace rejected
    expect(
      K8sPlanSchema.safeParse({
        ...base,
        prune: [{ apiVersion: "v1", kind: "Namespace", name: "shop-prod" }],
      }).success,
    ).toBe(false);

    // imageReclaimPatches rejected outside rollback
    expect(
      K8sPlanSchema.safeParse({
        ...base,
        action: "apply",
        imageReclaimPatches: [
          buildImageOnlyPatch(
            {
              apiVersion: "apps/v1",
              kind: "Deployment",
              metadata: { name: "web", namespace: "shop-prod" },
            },
            [{ name: "web", image: "ghcr.io/org/app@sha256:1111" }],
          ),
        ],
      }).success,
    ).toBe(false);
  });
});

describe("planK8s — post-strip hashing, rollback split reclaim, pruning, and metrics probe", () => {
  it("strips opscrew-ci-owned containers[].image on routine planK8s and binds post-strip manifest into K8sPlan hash", async () => {
    const liveDep = makeDeployment("ghcr.io/org/app@sha256:ci-deployed", {
      metadata: {
        name: "web",
        namespace: "shop-prod",
        labels: {
          [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
          [OPSCREW_APP_LABEL]: "shop",
          [OPSCREW_ENV_LABEL]: "prod",
        },
        managedFields: [
          {
            manager: OPSCREW_CI_FIELD_MANAGER,
            fieldsV1: {
              "f:spec": {
                "f:template": {
                  "f:spec": {
                    "f:containers": {
                      'k:{"name":"web"}': { "f:image": {} },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    });
    expect([...managedContainerImageNames(liveDep)]).toEqual(["web"]);

    const { client, patchCalls } = makePlanTransport({ liveObjects: [liveDep] });
    const secretVal = fakeSecret("generic-password", "plan-secret");

    const result = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeDeployment("ghcr.io/org/app@sha256:old-template-digest")],
      secrets: [{ name: "shop-env", values: { API_SECRET: secretVal } }],
      valueKey: VALUE_KEY,
    });

    // Post-strip manifest MUST omit containers[].image in BOTH the dry-run patch and plan.manifests!
    expect(result.preservedCiImages).toEqual([
      {
        ref: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
        containerName: "web",
        liveImage: "ghcr.io/org/app@sha256:ci-deployed",
      },
    ]);
    const boundDep = result.plan.manifests[0] as K8sResource;
    const boundContainers = (
      boundDep.spec as { template: { spec: { containers: Array<Record<string, unknown>> } } }
    ).template.spec.containers;
    expect(boundContainers[0]?.image).toBeUndefined();
    expect(patchCalls[0]?.query).toEqual({ dryRun: "All", fieldManager: "opscrew" });
    expect(result.conflicts).toEqual([]);
    // Zero plaintext secret values anywhere in plan or serialized result.
    expect(JSON.stringify(result.plan)).not.toContain(secretVal);
    expect(result.hash).toBe(k8sPlanHash(result.plan));
  });

  it("splits rollback into minimal image-only force=true reclaim patch and force=false non-image conflict check", async () => {
    const liveDep = makeDeployment("ghcr.io/org/app@sha256:bad-ci-release", {
      metadata: {
        name: "web",
        namespace: "shop-prod",
        managedFields: [
          {
            manager: OPSCREW_CI_FIELD_MANAGER,
            fieldsV1: {
              "f:spec": {
                "f:template": {
                  "f:spec": {
                    "f:containers": {
                      'k:{"name":"web"}': { "f:image": {} },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    });

    const { client, patchCalls } = makePlanTransport({
      liveObjects: [liveDep],
      patchResponder: (_path, query, body) => {
        // Simulate an unexpected conflict on a non-image field when force=false!
        if (query?.force !== true) {
          return {
            status: 409,
            body: {
              reason: "Conflict",
              message: 'Apply failed with 1 conflict: conflict with "manual-ops"',
              details: {
                causes: [
                  {
                    reason: "FieldManagerConflict",
                    field: ".spec.template.spec.terminationGracePeriodSeconds",
                    message: 'conflict with "manual-ops"',
                  },
                ],
              },
            },
          };
        }
        return { status: 200, body };
      },
    });

    const result = await planK8s(client, {
      action: "rollback",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeDeployment("ghcr.io/org/app@sha256:known-good")],
    });

    expect(result.plan.imageReclaimPatches).toHaveLength(1);
    expect(result.plan.imageReclaimPatches?.[0]).toEqual({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "web", namespace: "shop-prod" },
      spec: {
        template: {
          spec: {
            containers: [{ name: "web", image: "ghcr.io/org/app@sha256:known-good" }],
          },
        },
      },
    });
    // First patch is image-only force=true; second is non-image force=false.
    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[0]?.query).toEqual({
      dryRun: "All",
      fieldManager: "opscrew",
      force: true,
    });
    expect(patchCalls[1]?.query).toEqual({
      dryRun: "All",
      fieldManager: "opscrew",
    });
    // Non-image conflict from another manager is surfaced rather than silently overridden!
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.fields).toEqual([
      ".spec.template.spec.terminationGracePeriodSeconds",
    ]);
  });

  it("computes deterministic prune[] excluding user resources and warns when metrics-server is absent", async () => {
    const staleOpsCrewSvc: K8sResource = {
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: "old-worker-svc",
        namespace: "shop-prod",
        labels: {
          [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
          [OPSCREW_APP_LABEL]: "shop",
          [OPSCREW_ENV_LABEL]: "prod",
        },
      },
    };
    const userOwnedSvc: K8sResource = {
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: "user-custom-svc",
        namespace: "shop-prod",
        labels: { owner: "platform-team" },
      },
    };

    const { client } = makePlanTransport({
      liveObjects: [staleOpsCrewSvc, userOwnedSvc],
      metricsStatus: 404,
    });

    const probe = await probeMetricsServer(client, "shop-prod");
    expect(probe.available).toBe(false);

    const res = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeDeployment("ghcr.io/org/app@sha256:v1")],
      hpaEnabled: true,
    });

    expect(res.metricsAvailable).toBe(false);
    expect(res.warnings.some((w) => /metrics\.k8s\.io\/v1beta1/.test(w))).toBe(true);
    expect(res.plan.prune).toEqual([{ apiVersion: "v1", kind: "Service", name: "old-worker-svc" }]);
    expect(res.hasDestroy).toBe(true);
  });

  it("never prunes a Secret referenced by rendered manifests on non-destroy apply (B4)", async () => {
    const tunnelSecret: K8sResource = {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: "shop-cloudflared-token",
        namespace: "shop-prod",
        labels: {
          [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
          [OPSCREW_APP_LABEL]: "shop",
          [OPSCREW_ENV_LABEL]: "prod",
        },
      },
    };
    const orphanSecret: K8sResource = {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: "shop-old-unused",
        namespace: "shop-prod",
        labels: {
          [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
          [OPSCREW_APP_LABEL]: "shop",
          [OPSCREW_ENV_LABEL]: "prod",
        },
      },
    };
    const cloudflaredDep: K8sResource = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "shop-cloudflared", namespace: "shop-prod" },
      spec: {
        template: {
          spec: {
            containers: [
              {
                name: "cloudflared",
                image: "cloudflare/cloudflared@sha256:1111",
                env: [
                  {
                    name: "TUNNEL_TOKEN",
                    valueFrom: {
                      secretKeyRef: { name: "shop-cloudflared-token", key: "TUNNEL_TOKEN" },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    };

    const { client } = makePlanTransport({ liveObjects: [tunnelSecret, orphanSecret] });
    const res = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [cloudflaredDep],
      secrets: [],
    });

    expect(res.plan.prune).toEqual([{ apiVersion: "v1", kind: "Secret", name: "shop-old-unused" }]);
  });

  it("strips CronJob container images cleanly too", () => {
    const cj: K8sResource = {
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: { name: "nightly", namespace: "shop-prod" },
      spec: {
        schedule: "0 2 * * *",
        jobTemplate: {
          spec: {
            template: {
              spec: {
                containers: [{ name: "nightly", image: "ghcr.io/org/app@sha256:old" }],
              },
            },
          },
        },
      },
    };
    const { manifest, stripped } = stripContainerImages(cj, new Set(["nightly"]));
    expect(stripped).toEqual(["nightly"]);
    const containers = (
      manifest.spec as {
        jobTemplate: {
          spec: { template: { spec: { containers: Array<Record<string, unknown>> } } };
        };
      }
    ).jobTemplate.spec.template.spec.containers;
    expect(containers[0]?.image).toBeUndefined();
  });
});
