import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { applyCiImageUpdate, applyK8s, startWaitingCronJobs } from "./apply";
import { k8sPlanHash, k8sSecretAggregateHash } from "./hash";
import { observeNamespaceStatus, readPodLogs, selectComponentPods, streamPodLogs } from "./observe";
import { planK8s } from "./plan";
import { createK8sClient } from "./transport";
import {
  type K8sManagedFieldEntry,
  type K8sResource,
  type K8sTransport,
  OPSCREW_APP_LABEL,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_FIELD_MANAGER,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
  OPSCREW_SECRET_HASH_ANNOTATION,
} from "./types";

const VALUE_KEY = new Uint8Array(32).fill(0x55);
const OWNER = { app: "shop", environment: "prod" };
const INSTANT_WAIT = {
  timeoutMs: 5_000,
  intervalMs: 1,
  sleep: async () => {},
};

/**
 * Faithful in-memory Kubernetes Server-Side Apply (SSA) simulator tracking per-field ownership in
 * real `metadata.managedFields[].fieldsV1` format and returning HTTP 409 Conflict whenever a
 * manager modifies a field owned by another manager without `force=true`.
 */
class FakeSsaCluster {
  readonly resources = new Map<string, K8sResource>();
  /** Per-resource field path -> manager name. */
  readonly owners = new Map<string, Map<string, string>>();
  readonly deletedKeys: string[] = [];
  readonly pods: K8sResource[] = [];
  readonly events: K8sResource[] = [];
  readonly podLogs = new Map<string, string>();
  gitOpsInjected = false;

  private keyOf(apiVersion: string, kind: string, name: string): string {
    return `${apiVersion}|${kind}|${name}`;
  }

  /** Flattens a manifest into leaf ownership paths (handling containers by name). */
  private extractOwnedFields(obj: Record<string, unknown>, prefix = ""): Map<string, unknown> {
    const out = new Map<string, unknown>();
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (prefix === "" && (k === "apiVersion" || k === "kind" || k === "status")) continue;
      if (
        prefix === "metadata" &&
        (k === "name" || k === "namespace" || k === "managedFields" || k === "generation")
      ) {
        continue;
      }
      const next = prefix ? `${prefix}.${k}` : k;
      if (next.endsWith(".containers") && Array.isArray(v)) {
        for (const item of v) {
          const rec = item as Record<string, unknown>;
          const cname = String(rec.name);
          for (const [ck, cv] of Object.entries(rec)) {
            if (ck === "name" || cv === undefined) continue;
            out.set(`${next}[name=${cname}].${ck}`, cv);
          }
        }
      } else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        for (const [subK, subV] of this.extractOwnedFields(v as Record<string, unknown>, next)) {
          out.set(subK, subV);
        }
      } else {
        out.set(next, v);
      }
    }
    return out;
  }

  /** Merges `patch` into `target` (merging containers by `name`). */
  private mergeObjects(
    target: Record<string, unknown>,
    patch: Record<string, unknown>,
    prefix = "",
  ): void {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      const next = prefix ? `${prefix}.${k}` : k;
      if (next.endsWith(".containers") && Array.isArray(v)) {
        const existing = Array.isArray(target[k])
          ? (structuredClone(target[k]) as Array<Record<string, unknown>>)
          : [];
        for (const item of v as Array<Record<string, unknown>>) {
          const found = existing.find((e) => e.name === item.name);
          if (found) {
            for (const [ck, cv] of Object.entries(item)) {
              if (cv !== undefined) found[ck] = structuredClone(cv);
            }
          } else {
            existing.push(structuredClone(item));
          }
        }
        target[k] = existing;
      } else if (
        typeof v === "object" &&
        v !== null &&
        !Array.isArray(v) &&
        typeof target[k] === "object" &&
        target[k] !== null &&
        !Array.isArray(target[k])
      ) {
        this.mergeObjects(target[k] as Record<string, unknown>, v as Record<string, unknown>, next);
      } else {
        target[k] = structuredClone(v);
      }
    }
  }

  /** Builds Kubernetes-style `managedFields` entries from our ownership map. */
  private buildManagedFields(ownerMap: Map<string, string>): K8sManagedFieldEntry[] {
    const byManager = new Map<string, string[]>();
    for (const [field, manager] of ownerMap.entries()) {
      const list = byManager.get(manager) ?? [];
      list.push(field);
      byManager.set(manager, list);
    }
    const entries: K8sManagedFieldEntry[] = [];
    for (const [manager, fields] of byManager.entries()) {
      const fieldsV1: Record<string, unknown> = {};
      for (const path of fields) {
        let cursor = fieldsV1;
        const segments = path.split(".");
        for (const seg of segments) {
          const match = /^([^[]+)\[name=([^\]]+)\]$/.exec(seg);
          if (match) {
            const listKey = `f:${match[1]}`;
            const itemKey = `k:${JSON.stringify({ name: match[2] })}`;
            if (!(listKey in cursor)) cursor[listKey] = {};
            const listNode = cursor[listKey] as Record<string, unknown>;
            if (!(itemKey in listNode)) listNode[itemKey] = {};
            cursor = listNode[itemKey] as Record<string, unknown>;
          } else {
            const fKey = `f:${seg}`;
            if (!(fKey in cursor)) cursor[fKey] = {};
            cursor = cursor[fKey] as Record<string, unknown>;
          }
        }
      }
      entries.push({ manager, operation: "Apply", fieldsV1 });
    }
    return entries;
  }

  ssaPatch(
    manifest: K8sResource,
    manager: string,
    force: boolean,
    dryRun: boolean,
  ): { status: number; body: unknown } {
    const key = this.keyOf(manifest.apiVersion, manifest.kind, manifest.metadata.name);
    const existing = this.resources.get(key);
    const currentOwners = new Map(this.owners.get(key) ?? []);
    const incomingFields = this.extractOwnedFields(manifest as Record<string, unknown>);

    // Check conflicts with other managers when force !== true.
    const conflicts: Array<{ reason: string; field: string; message: string }> = [];
    for (const field of incomingFields.keys()) {
      const currentOwner = currentOwners.get(field);
      if (currentOwner !== undefined && currentOwner !== manager && !force) {
        conflicts.push({
          reason: "FieldManagerConflict",
          field: `.${field}`,
          message: `conflict with "${currentOwner}" using ${manifest.apiVersion}`,
        });
      }
    }
    if (conflicts.length > 0) {
      return {
        status: 409,
        body: {
          reason: "Conflict",
          message: `Apply failed with ${conflicts.length} conflict(s): ${conflicts.map((c) => `${c.field} (${c.message})`).join(", ")}`,
          details: { causes: conflicts },
        },
      };
    }

    // A manager's apply drops what it owned before and doesn't send now: without its required
    // fields, the object is invalid.
    const required =
      { Deployment: "spec.selector", CronJob: "spec.schedule" }[manifest.kind] ?? undefined;
    const isRequired = (field: string) =>
      required !== undefined && (field === required || field.startsWith(`${required}.`));
    if (
      [...currentOwners].some(([field, owner]) => owner === manager && isRequired(field)) &&
      ![...incomingFields.keys()].some(isRequired)
    ) {
      return {
        status: 422,
        body: { reason: "Invalid", message: `${manifest.kind} is invalid: ${required}: Required` },
      };
    }

    // Merge resource.
    const merged: K8sResource = existing
      ? structuredClone(existing)
      : {
          apiVersion: manifest.apiVersion,
          kind: manifest.kind,
          metadata: {
            name: manifest.metadata.name,
            namespace: manifest.metadata.namespace,
            generation: 0,
          },
        };
    this.mergeObjects(merged as Record<string, unknown>, manifest as Record<string, unknown>);
    const nextGen = (merged.metadata.generation ?? 0) + 1;
    merged.metadata.generation = nextGen;

    for (const field of incomingFields.keys()) {
      currentOwners.set(field, manager);
    }
    merged.metadata.managedFields = this.buildManagedFields(currentOwners);

    // Mark Deployment rolled out immediately for tests.
    if (merged.kind === "Deployment") {
      const replicas =
        typeof (merged.spec as Record<string, unknown> | undefined)?.replicas === "number"
          ? ((merged.spec as Record<string, unknown>).replicas as number)
          : 1;
      merged.status = {
        observedGeneration: nextGen,
        replicas,
        updatedReplicas: replicas,
        availableReplicas: replicas,
        readyReplicas: replicas,
        conditions: [{ type: "Available", status: "True" }],
      };
    }

    if (!dryRun) {
      this.resources.set(key, merged);
      this.owners.set(key, currentOwners);
    }
    return { status: 200, body: merged };
  }

  makeTransport(server = "https://k8s.example.com:6443", caSha256 = "a".repeat(64)): K8sTransport {
    const pluralMap: Record<string, { apiVersion: string; kind: string }> = {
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

    return {
      clusterServer: server,
      clusterCaSha256: caSha256,
      request: async (req) => {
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
        // Pod log endpoint
        const logMatch = /^\/api\/v1\/namespaces\/[^/]+\/pods\/([^/]+)\/log$/.exec(req.path);
        if (logMatch && req.method === "GET") {
          const podName = decodeURIComponent(logMatch[1] as string);
          const key = req.query?.previous ? `${podName}:previous` : podName;
          return { status: 200, headers: {}, body: this.podLogs.get(key) ?? "" };
        }

        const parts = req.path.split("/").filter(Boolean);
        const last = parts.at(-1) ?? "";
        const prev = parts.at(-2) ?? "";

        if (req.method === "GET" && last in pluralMap) {
          const meta = pluralMap[last] as { apiVersion: string; kind: string };
          let items =
            meta.kind === "Pod"
              ? [...this.pods]
              : meta.kind === "Event"
                ? [...this.events]
                : [...this.resources.values()].filter(
                    (r) => r.apiVersion === meta.apiVersion && r.kind === meta.kind,
                  );
          if (this.gitOpsInjected && meta.kind === "ConfigMap") {
            items.push({
              apiVersion: "v1",
              kind: "ConfigMap",
              metadata: {
                name: "argo-injected",
                annotations: {
                  "argocd.argoproj.io/tracking-id": "app:v1/ConfigMap:shop-prod/argo",
                },
              },
            });
          }
          if (req.query?.labelSelector) {
            const pairs = String(req.query.labelSelector)
              .split(",")
              .map((p) => p.split("="));
            items = items.filter((r) =>
              pairs.every(([k, v]) => r.metadata.labels?.[k as string] === v),
            );
          }
          return { status: 200, headers: {}, body: JSON.stringify({ items }) };
        }

        if (req.method === "GET" && prev in pluralMap) {
          const meta = pluralMap[prev] as { apiVersion: string; kind: string };
          const obj = this.resources.get(this.keyOf(meta.apiVersion, meta.kind, last));
          if (!obj)
            return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
          return { status: 200, headers: {}, body: JSON.stringify(obj) };
        }

        if (req.method === "PATCH" && prev in pluralMap) {
          const manifest = JSON.parse(req.body ?? "{}") as K8sResource;
          const manager = String(req.query?.fieldManager ?? "");
          const force = req.query?.force === true || req.query?.force === "true";
          const dryRun = req.query?.dryRun === "All";
          const res = this.ssaPatch(manifest, manager, force, dryRun);
          return { status: res.status, headers: {}, body: JSON.stringify(res.body) };
        }

        if (req.method === "DELETE" && prev in pluralMap) {
          const meta = pluralMap[prev] as { apiVersion: string; kind: string };
          const key = this.keyOf(meta.apiVersion, meta.kind, last);
          if (!this.resources.has(key)) {
            return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
          }
          this.resources.delete(key);
          this.owners.delete(key);
          this.deletedKeys.push(key);
          return { status: 200, headers: {}, body: "{}" };
        }

        return { status: 404, headers: {}, body: JSON.stringify({ reason: "NotFound" }) };
      },
      stream: async (req) => {
        const logMatch = /^\/api\/v1\/namespaces\/[^/]+\/pods\/([^/]+)\/log$/.exec(req.path);
        const podName = logMatch ? decodeURIComponent(logMatch[1] as string) : "";
        const text = this.podLogs.get(podName) ?? "";
        return {
          status: 200,
          headers: {},
          chunks: (async function* () {
            yield text.slice(0, Math.floor(text.length / 2));
            yield text.slice(Math.floor(text.length / 2));
          })(),
        };
      },
    };
  }
}

function makeRichDeployment(image: string, secretHash: string, graceSeconds = 30): K8sResource {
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
        [OPSCREW_COMPONENT_LABEL]: "web",
      },
    },
    spec: {
      replicas: 2,
      selector: { matchLabels: { [OPSCREW_COMPONENT_LABEL]: "web" } },
      template: {
        metadata: {
          labels: { [OPSCREW_COMPONENT_LABEL]: "web" },
          annotations: {
            [OPSCREW_SECRET_HASH_ANNOTATION]: secretHash,
          },
        },
        spec: {
          terminationGracePeriodSeconds: graceSeconds,
          containers: [
            {
              name: "web",
              image,
              livenessProbe: { httpGet: { path: "/healthz", port: 3000 } },
              resources: { requests: { cpu: "200m", memory: "256Mi" } },
              securityContext: { runAsNonRoot: true, allowPrivilegeEscalation: false },
              envFrom: [{ secretRef: { name: "shop-env" } }],
            },
          ],
        },
      },
    },
  };
}

describe("applyK8s & applyCiImageUpdate — full SSA handoff lifecycle (Reviewer Notes 1, 2, 3)", () => {
  it("covers initial deploy -> CI image update -> routine plan/apply preserving CI image -> rollback reclaim", async () => {
    const cluster = new FakeSsaCluster();
    const client = createK8sClient(cluster.makeTransport());
    const secretV1 = fakeSecret("generic-password", "ssa-handoff-v1");
    const secretV2 = fakeSecret("generic-password", "ssa-handoff-v2");
    const hashV1 = k8sSecretAggregateHash(VALUE_KEY, [
      { name: "shop-env", values: { API_KEY: secretV1 } },
    ]);
    const hashV2 = k8sSecretAggregateHash(VALUE_KEY, [
      { name: "shop-env", values: { API_KEY: secretV2 } },
    ]);

    // Step 1: Initial plan & apply (fieldManager=opscrew owns all fields including image).
    const initialPlan = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", hashV1)],
      secrets: [{ name: "shop-env", values: { API_KEY: secretV1 } }],
      valueKey: VALUE_KEY,
    });
    const initialApply = await applyK8s(client, initialPlan.plan, {
      approvedHash: initialPlan.hash,
      secrets: { "shop-env": { API_KEY: secretV1 } },
      valueKey: VALUE_KEY,
      wait: INSTANT_WAIT,
    });
    expect(initialApply.secretsApplied).toEqual(["shop-env"]);
    expect(JSON.stringify(initialApply)).not.toContain(secretV1);

    // Step 2 (Reviewer Note 3a): First CI deploy (`fieldManager=opscrew-ci&force=true`)
    // takes `containers[].image` from `opscrew` with NO 409 and preserves ALL `opscrew`-owned fields!
    const ciRes = await applyCiImageUpdate(client, {
      namespace: "shop-prod",
      owner: OWNER,
      target: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
      containers: [{ name: "web", image: "ghcr.io/org/app@sha256:v2-ci" }],
      wait: INSTANT_WAIT,
    });
    expect(ciRes.updatedContainers).toEqual(["web"]);

    const afterCi = cluster.resources.get("apps/v1|Deployment|web") as K8sResource;
    const afterCiSpec = afterCi.spec as {
      template: {
        metadata: { annotations: Record<string, string> };
        spec: { containers: Array<Record<string, unknown>> };
      };
    };
    expect(afterCiSpec.template.spec.containers[0]?.image).toBe("ghcr.io/org/app@sha256:v2-ci");
    expect(afterCiSpec.template.spec.containers[0]?.livenessProbe).toEqual({
      httpGet: { path: "/healthz", port: 3000 },
    });
    expect(afterCiSpec.template.spec.containers[0]?.resources).toEqual({
      requests: { cpu: "200m", memory: "256Mi" },
    });
    expect(afterCiSpec.template.spec.containers[0]?.securityContext).toEqual({
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
    });
    expect(afterCiSpec.template.spec.containers[0]?.envFrom).toEqual([
      { secretRef: { name: "shop-env" } },
    ]);
    expect(afterCiSpec.template.metadata.annotations[OPSCREW_SECRET_HASH_ANNOTATION]).toBe(hashV1);
    expect(
      cluster.owners
        .get("apps/v1|Deployment|web")
        ?.get("spec.template.spec.containers[name=web].image"),
    ).toBe(OPSCREW_CI_FIELD_MANAGER);

    // Step 3 (Reviewer Note 3b): Routine `planK8s` / `applyK8s` (`fieldManager=opscrew`, `force=false`)
    // e.g., secret rotation bumping `opscrew.dev/secret-hash`, preserves `opscrew-ci`-owned image with NO 409!
    const rotatePlan = await planK8s(client, {
      action: "rotate",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", hashV2)],
      secrets: [{ name: "shop-env", values: { API_KEY: secretV2 } }],
      valueKey: VALUE_KEY,
    });
    expect(rotatePlan.conflicts).toEqual([]);
    expect(rotatePlan.preservedCiImages).toHaveLength(1);
    await applyK8s(client, rotatePlan.plan, {
      approvedHash: rotatePlan.hash,
      secrets: { "shop-env": { API_KEY: secretV2 } },
      valueKey: VALUE_KEY,
      wait: INSTANT_WAIT,
    });

    const afterRotate = cluster.resources.get("apps/v1|Deployment|web") as K8sResource;
    const afterRotateSpec = afterRotate.spec as {
      template: {
        metadata: { annotations: Record<string, string> };
        spec: { containers: Array<Record<string, unknown>> };
      };
    };
    // CI's live image is preserved AND secret-hash was updated!
    expect(afterRotateSpec.template.spec.containers[0]?.image).toBe("ghcr.io/org/app@sha256:v2-ci");
    expect(afterRotateSpec.template.metadata.annotations[OPSCREW_SECRET_HASH_ANNOTATION]).toBe(
      hashV2,
    );

    // Step 4 (Reviewer Note 1 & 3c): `rollback` reclaims `containers[].image` with the whole manifest.
    const rollbackPlan = await planK8s(client, {
      action: "rollback",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", hashV2)],
      secrets: [{ name: "shop-env", values: { API_KEY: secretV2 } }],
      valueKey: VALUE_KEY,
    });
    expect(rollbackPlan.conflicts).toEqual([]);

    const rollbackResult = await applyK8s(client, rollbackPlan.plan, {
      approvedHash: rollbackPlan.hash,
      secrets: { "shop-env": { API_KEY: secretV2 } },
      valueKey: VALUE_KEY,
      wait: INSTANT_WAIT,
    });
    expect(rollbackResult.reclaimedImages).toEqual([
      { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
    ]);
    const afterRollback = cluster.resources.get("apps/v1|Deployment|web") as K8sResource;
    const afterRollbackSpec = afterRollback.spec as {
      template: { spec: { containers: Array<Record<string, unknown>> } };
    };
    expect(afterRollbackSpec.template.spec.containers[0]?.image).toBe("ghcr.io/org/app@sha256:v1");
    expect(
      cluster.owners
        .get("apps/v1|Deployment|web")
        ?.get("spec.template.spec.containers[name=web].image"),
    ).toBe(OPSCREW_FIELD_MANAGER);
  });

  it("fails closed when CI takes image ownership between routine planK8s and applyK8s (Reviewer Note 2)", async () => {
    const cluster = new FakeSsaCluster();
    const client = createK8sClient(cluster.makeTransport());
    const secretVal = fakeSecret("generic-password", "race-secret");
    const hash = k8sSecretAggregateHash(VALUE_KEY, [
      { name: "shop-env", values: { K: secretVal } },
    ]);

    // First deploy so web exists under opscrew.
    const p1 = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", hash)],
      secrets: [{ name: "shop-env", values: { K: secretVal } }],
      valueKey: VALUE_KEY,
    });
    await applyK8s(client, p1.plan, {
      approvedHash: p1.hash,
      secrets: { "shop-env": { K: secretVal } },
      valueKey: VALUE_KEY,
      wait: INSTANT_WAIT,
    });

    // Plan p2 BEFORE CI deploys (so p2.plan.manifests still binds containers[].image).
    const p2 = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", hash, 45)],
      secrets: [{ name: "shop-env", values: { K: secretVal } }],
      valueKey: VALUE_KEY,
    });

    // Now CI deploys BEFORE p2 is applied!
    await applyCiImageUpdate(client, {
      namespace: "shop-prod",
      owner: OWNER,
      target: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
      containers: [{ name: "web", image: "ghcr.io/org/app@sha256:v2-ci" }],
      wait: INSTANT_WAIT,
    });

    // Applying stale p2 MUST fail closed (force=false) and ask for a fresh plan!
    await expect(
      applyK8s(client, p2.plan, {
        approvedHash: p2.hash,
        secrets: { "shop-env": { K: secretVal } },
        valueKey: VALUE_KEY,
        wait: INSTANT_WAIT,
      }),
    ).rejects.toSatisfy(
      (err: Error & { code?: string; hint?: string }) =>
        err.code === "PHASE_PRECONDITION" &&
        /field-manager conflict/i.test(err.message) &&
        Boolean(err.hint?.includes("fresh Kubernetes plan")),
    );
  });

  it("never silently overrides another manager's non-image field during rollback (Reviewer Note 1)", async () => {
    const cluster = new FakeSsaCluster();
    const client = createK8sClient(cluster.makeTransport());
    const hash = "0".repeat(64);

    // Seed deployment where `manual-ops` owns terminationGracePeriodSeconds and `opscrew-ci` owns image.
    const p1 = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", hash, 30)],
    });
    await applyK8s(client, p1.plan, { approvedHash: p1.hash, wait: INSTANT_WAIT });
    await applyCiImageUpdate(client, {
      namespace: "shop-prod",
      owner: OWNER,
      target: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
      containers: [{ name: "web", image: "ghcr.io/org/app@sha256:v2-ci" }],
      wait: INSTANT_WAIT,
    });

    // Simulate another manager (`manual-ops`) taking ownership of terminationGracePeriodSeconds.
    cluster.owners
      .get("apps/v1|Deployment|web")
      ?.set("spec.template.spec.terminationGracePeriodSeconds", "manual-ops");

    const rbPlan = await planK8s(client, {
      action: "rollback",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", hash, 60)],
    });
    // Planner surfaces the non-image conflict!
    expect(rbPlan.conflicts).toHaveLength(1);
    expect(rbPlan.conflicts[0]?.fields).toContain(
      ".spec.template.spec.terminationGracePeriodSeconds",
    );

    // Even if applied, step 9 uses force=false and refuses to overwrite `manual-ops`!
    await expect(
      applyK8s(client, rbPlan.plan, { approvedHash: rbPlan.hash, wait: INSTANT_WAIT }),
    ).rejects.toThrow(/field-manager conflict/i);
  });
});

describe("applyK8s — safety gates (SC-11101, SC-11105)", () => {
  it("refuses mismatched hash, wrong clusterServer/CA, tampered secrets, GitOps injection, and unapproved destroy", async () => {
    const cluster = new FakeSsaCluster();
    const client = createK8sClient(cluster.makeTransport());
    const secretVal = fakeSecret("generic-password", "gate-secret");

    const planned = await planK8s(client, {
      action: "apply",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", "1".repeat(64))],
      secrets: [{ name: "shop-env", values: { TOKEN: secretVal } }],
      valueKey: VALUE_KEY,
    });

    // 1. Mismatched hash
    await expect(
      applyK8s(client, planned.plan, {
        approvedHash: "f".repeat(64),
        secrets: { "shop-env": { TOKEN: secretVal } },
        valueKey: VALUE_KEY,
        wait: INSTANT_WAIT,
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // 2. Wrong clusterServer
    const otherServerClient = createK8sClient(
      cluster.makeTransport("https://other.example.com:6443", "a".repeat(64)),
    );
    await expect(
      applyK8s(otherServerClient, planned.plan, {
        approvedHash: planned.hash,
        secrets: { "shop-env": { TOKEN: secretVal } },
        valueKey: VALUE_KEY,
        wait: INSTANT_WAIT,
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    // 3. Wrong clusterCaSha256
    const otherCaClient = createK8sClient(
      cluster.makeTransport("https://k8s.example.com:6443", "b".repeat(64)),
    );
    await expect(
      applyK8s(otherCaClient, planned.plan, {
        approvedHash: planned.hash,
        secrets: { "shop-env": { TOKEN: secretVal } },
        valueKey: VALUE_KEY,
        wait: INSTANT_WAIT,
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    // 4. Tampered secret value
    await expect(
      applyK8s(client, planned.plan, {
        approvedHash: planned.hash,
        secrets: { "shop-env": { TOKEN: `${secretVal}-tampered` } },
        valueKey: VALUE_KEY,
        wait: INSTANT_WAIT,
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // 5. GitOps controller appears between plan and apply
    cluster.gitOpsInjected = true;
    await expect(
      applyK8s(client, planned.plan, {
        approvedHash: planned.hash,
        secrets: { "shop-env": { TOKEN: secretVal } },
        valueKey: VALUE_KEY,
        wait: INSTANT_WAIT,
      }),
    ).rejects.toThrow(/Argo CD/);
    cluster.gitOpsInjected = false;

    // Apply cleanly first so destroy has resources to delete.
    await applyK8s(client, planned.plan, {
      approvedHash: planned.hash,
      secrets: { "shop-env": { TOKEN: secretVal } },
      valueKey: VALUE_KEY,
      wait: INSTANT_WAIT,
    });

    // 6. Destroy requires allowDestroy + typed confirmation phrase, and NEVER deletes Namespace.
    const destroyPlan = await planK8s(client, {
      action: "destroy",
      app: "shop",
      environment: "prod",
      namespace: "shop-prod",
      manifests: [],
    });
    expect(destroyPlan.hasDestroy).toBe(true);
    expect(destroyPlan.plan.prune.some((r) => r.kind === "Namespace")).toBe(false);

    await expect(
      applyK8s(client, destroyPlan.plan, {
        approvedHash: destroyPlan.hash,
        wait: INSTANT_WAIT,
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });

    await expect(
      applyK8s(client, destroyPlan.plan, {
        approvedHash: destroyPlan.hash,
        allowDestroy: true,
        confirmPhrase: "wrong-ns",
        wait: INSTANT_WAIT,
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });

    const destroyed = await applyK8s(client, destroyPlan.plan, {
      approvedHash: destroyPlan.hash,
      allowDestroy: true,
      confirmPhrase: "shop-prod",
      wait: INSTANT_WAIT,
    });
    expect(destroyed.pruned.map((r) => `${r.kind}/${r.name}`).sort()).toEqual([
      "Deployment/web",
      "Secret/shop-env",
    ]);
    expect(cluster.deletedKeys.some((k) => k.includes("|Namespace|"))).toBe(false);
    expect(k8sPlanHash(destroyPlan.plan)).toBe(destroyPlan.hash);
  });
});

describe("resources that OpsCrew didn't make for the app", () => {
  const secret = (name: string, labels?: Record<string, string>): K8sResource => ({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: "shop-prod", ...(labels === undefined ? {} : { labels }) },
    data: { mine: "dmFsdWU=" },
  });
  const ownLabels = {
    [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
    [OPSCREW_APP_LABEL]: "shop",
    [OPSCREW_ENV_LABEL]: "prod",
  };

  function setup() {
    const cluster = new FakeSsaCluster();
    const value = fakeSecret("generic-password", "registry login");
    const input = {
      action: "apply" as const,
      ...OWNER,
      namespace: "shop-prod",
      manifests: [makeRichDeployment("ghcr.io/org/app@sha256:v1", "1".repeat(64))],
      secrets: [{ name: "shop-registry", values: { TOKEN: value } }],
      valueKey: VALUE_KEY,
    };
    const apply = {
      secrets: { "shop-registry": { TOKEN: value } },
      valueKey: VALUE_KEY,
      wait: INSTANT_WAIT,
    };
    return { cluster, client: createK8sClient(cluster.makeTransport()), input, apply };
  }

  it("stop the plan, all named at once, and are only reported to a command that looks", async () => {
    const { cluster, client, input } = setup();
    const someones = makeRichDeployment("nginx@sha256:theirs", "2".repeat(64));
    cluster.resources.set("apps/v1|Deployment|web", {
      ...someones,
      metadata: { name: "web", namespace: "shop-prod" },
    });
    cluster.resources.set("v1|Secret|shop-registry", secret("shop-registry"));
    await expect(planK8s(client, input)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /Secret\/shop-registry and Deployment\/web .*Nothing was changed/,
      ),
    });

    const looked = await planK8s(client, { ...input, notOwn: "report" });
    expect(looked.conflicts.map(({ ref }) => `${ref.kind}/${ref.name}`)).toEqual([
      "Secret/shop-registry",
      "Deployment/web",
    ]);
  });

  it.each([
    ["no labels", undefined],
    ["another app's labels", { ...ownLabels, [OPSCREW_APP_LABEL]: "blog" }],
    ["another environment's labels", { ...ownLabels, [OPSCREW_ENV_LABEL]: "staging" }],
    ["the app's labels, and not OpsCrew's", { ...ownLabels, [OPSCREW_MANAGED_BY_LABEL]: "helm" }],
  ])("stop an approved plan before its first change: %s", async (_what, labels) => {
    const { cluster, client, input, apply } = setup();
    const { plan, hash } = await planK8s(client, input);
    cluster.resources.set("v1|Secret|shop-registry", secret("shop-registry", labels));
    let changed = false;
    await expect(
      applyK8s(client, plan, {
        ...apply,
        approvedHash: hash,
        onFirstChange: () => {
          changed = true;
        },
      }),
    ).rejects.toThrow(/Secret\/shop-registry in namespace "shop-prod" is there already/);
    expect(changed).toBe(false);
    expect([...cluster.resources.keys()]).toEqual(["v1|Secret|shop-registry"]);
    expect(cluster.resources.get("v1|Secret|shop-registry")?.data).toEqual({ mine: "dmFsdWU=" });
  });

  it("don't stop the app's own, and say when the first change comes", async () => {
    const { cluster, client, input, apply } = setup();
    cluster.resources.set("v1|Secret|shop-registry", secret("shop-registry", ownLabels));
    const { plan, hash } = await planK8s(client, input);
    let changes = 0;
    await applyK8s(client, plan, {
      ...apply,
      approvedHash: hash,
      onFirstChange: () => {
        changes += 1;
      },
    });
    expect(changes).toBe(1);
    expect(cluster.resources.has("apps/v1|Deployment|web")).toBe(true);
  });

  it("are left alone by the pipeline: no image, no schedule started", async () => {
    const { cluster, client } = setup();
    const labels = { [OPSCREW_APP_LABEL]: "shop", [OPSCREW_ENV_LABEL]: "prod" };
    cluster.resources.set("apps/v1|Deployment|web", {
      ...makeRichDeployment("nginx@sha256:theirs", "2".repeat(64)),
      metadata: { name: "web", namespace: "shop-prod", labels },
    });
    cluster.resources.set("batch/v1|CronJob|theirs", {
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: {
        name: "theirs",
        namespace: "shop-prod",
        labels,
        managedFields: [
          { manager: OPSCREW_FIELD_MANAGER, fieldsV1: { "f:spec": { "f:suspend": {} } } },
        ],
      },
      spec: { suspend: true },
    });
    await expect(
      applyCiImageUpdate(client, {
        namespace: "shop-prod",
        owner: OWNER,
        target: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
        containers: [{ name: "web", image: "ghcr.io/org/app@sha256:v2-ci" }],
        wait: INSTANT_WAIT,
      }),
    ).rejects.toThrow(/Deployment\/web .* is there already/);
    expect(await startWaitingCronJobs(client, { namespace: "shop-prod", ...OWNER })).toEqual([]);
    expect(cluster.owners.size).toBe(0);
  });
});

describe("observe.ts — status and redacted pod logs", () => {
  it("observes Deployments, Pods (CrashLoopBackOff/OOMKilled), HPAs, CronJobs, Warning Events, and redacted logs", async () => {
    const cluster = new FakeSsaCluster();
    const leaked = fakeSecret("stripe-live-key", "obs-log-secret");
    const client = createK8sClient(cluster.makeTransport());
    client.registerSecret(leaked, "STRIPE_KEY");

    cluster.resources.set("apps/v1|Deployment|web", {
      ...makeRichDeployment("ghcr.io/org/app@sha256:v3", "2".repeat(64)),
      metadata: {
        name: "web",
        namespace: "shop-prod",
        generation: 3,
        labels: {
          [OPSCREW_APP_LABEL]: "shop",
          [OPSCREW_ENV_LABEL]: "prod",
          [OPSCREW_COMPONENT_LABEL]: "web",
        },
      },
      status: {
        observedGeneration: 3,
        replicas: 2,
        readyReplicas: 1,
        updatedReplicas: 2,
        availableReplicas: 1,
        conditions: [{ type: "Available", status: "True" }],
      },
    });
    cluster.resources.set("autoscaling/v2|HorizontalPodAutoscaler|web", {
      apiVersion: "autoscaling/v2",
      kind: "HorizontalPodAutoscaler",
      metadata: {
        name: "web",
        namespace: "shop-prod",
        labels: { [OPSCREW_APP_LABEL]: "shop", [OPSCREW_ENV_LABEL]: "prod" },
      },
      spec: { minReplicas: 2, maxReplicas: 10 },
      status: { currentReplicas: 2, desiredReplicas: 3 },
    });
    cluster.resources.set("batch/v1|CronJob|nightly", {
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: {
        name: "nightly",
        namespace: "shop-prod",
        labels: { [OPSCREW_APP_LABEL]: "shop", [OPSCREW_ENV_LABEL]: "prod" },
      },
      spec: { schedule: "0 2 * * *", timeZone: "Etc/UTC" },
      status: { lastScheduleTime: "2026-12-28T02:00:00Z", active: [] },
    });
    cluster.pods.push({
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: "web-abc123",
        namespace: "shop-prod",
        creationTimestamp: "2026-12-28T10:00:00Z",
        labels: {
          [OPSCREW_APP_LABEL]: "shop",
          [OPSCREW_ENV_LABEL]: "prod",
          [OPSCREW_COMPONENT_LABEL]: "web",
        },
      },
      status: {
        phase: "Running",
        containerStatuses: [
          {
            name: "web",
            ready: false,
            restartCount: 4,
            state: { waiting: { reason: "CrashLoopBackOff" } },
            lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } },
          },
        ],
      },
    });
    cluster.events.push({
      apiVersion: "v1",
      kind: "Event",
      type: "Warning",
      reason: "BackOff",
      message: `Back-off restarting failed container with ${leaked}`,
      count: 4,
      involvedObject: { kind: "Pod", name: "web-abc123" },
      metadata: { name: "web-abc123.1", namespace: "shop-prod" },
    });
    cluster.podLogs.set("web-abc123", `boot ok\nstripe=${leaked}\nready\n`);
    cluster.podLogs.set("web-abc123:previous", `fatal crash with ${leaked}\n`);

    const snap = await observeNamespaceStatus(client, "shop-prod", {
      app: "shop",
      environment: "prod",
    });
    expect(snap.deployments[0]?.readyReplicas).toBe(1);
    expect(snap.deployments[0]?.containerImages).toEqual({ web: "ghcr.io/org/app@sha256:v3" });
    expect(snap.pods[0]?.waitingReasons).toEqual(["CrashLoopBackOff"]);
    expect(snap.pods[0]?.terminatedReasons).toEqual([
      { container: "web", reason: "OOMKilled", exitCode: 137 },
    ]);
    expect(snap.hpas[0]?.desiredReplicas).toBe(3);
    expect(snap.cronJobs[0]?.timeZone).toBe("Etc/UTC");
    expect(snap.warningEvents[0]?.message).not.toContain(leaked);

    const selected = await selectComponentPods(client, "shop-prod", {
      app: "shop",
      environment: "prod",
      component: "web",
    });
    expect(selected.map((p) => p.metadata.name)).toEqual(["web-abc123"]);

    const prevLogs = await readPodLogs(client, "shop-prod", "web-abc123", {
      previous: true,
      tailLines: 50,
    });
    expect(prevLogs).toContain("fatal crash");
    expect(prevLogs).not.toContain(leaked);

    const streamed: string[] = [];
    for await (const line of streamPodLogs(client, "shop-prod", "web-abc123")) {
      streamed.push(line);
    }
    expect(streamed.join("\n")).toContain("boot ok");
    expect(streamed.join("\n")).not.toContain(leaked);
  });
});
