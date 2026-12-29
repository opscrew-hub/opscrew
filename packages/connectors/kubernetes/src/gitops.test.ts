import { describe, expect, it } from "vitest";
import {
  assertNoGitOps,
  detectGitOps,
  inspectEventForGitOps,
  inspectResourceForGitOps,
} from "./gitops";
import { createK8sClient } from "./transport";
import type { K8sResource, K8sTransport } from "./types";

interface FakeNamespaceFixture {
  namespaceObject?: K8sResource | "forbidden";
  resources?: Record<string, K8sResource[]>;
  events?: K8sResource[];
}

function makeGitOpsClient(fixture: FakeNamespaceFixture) {
  const transport: K8sTransport = {
    clusterServer: "https://k8s.example.com:6443",
    clusterCaSha256: "c".repeat(64),
    async request(req) {
      if (req.method === "GET" && req.path === "/api/v1/namespaces/shop-prod") {
        if (fixture.namespaceObject === "forbidden" || fixture.namespaceObject === undefined) {
          return { status: 403, headers: {}, body: JSON.stringify({ reason: "Forbidden" }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify(fixture.namespaceObject) };
      }
      if (req.method === "GET" && req.path === "/api/v1/namespaces/shop-prod/events") {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ items: fixture.events ?? [] }),
        };
      }
      const items = fixture.resources?.[req.path] ?? [];
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ items }),
      };
    },
  };
  return createK8sClient(transport);
}

describe("detectGitOps — Argo CD & Flux CD detection", () => {
  it("passes cleanly on an empty or OpsCrew-only namespace and ignores 403 on Namespace GET", async () => {
    const client = makeGitOpsClient({
      namespaceObject: "forbidden",
      resources: {
        "/apis/apps/v1/namespaces/shop-prod/deployments": [
          {
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: {
              name: "web",
              namespace: "shop-prod",
              labels: {
                "app.kubernetes.io/managed-by": "opscrew",
                "app.kubernetes.io/name": "shop",
              },
              managedFields: [{ manager: "opscrew" }],
            },
          },
        ],
      },
    });
    const res = await assertNoGitOps(client, "shop-prod");
    expect(res.detected).toBe(false);
    expect(res.conflicts).toEqual([]);
  });

  it("MUST NOT false-positive on app.kubernetes.io/instance alone", async () => {
    const client = makeGitOpsClient({
      namespaceObject: "forbidden",
      resources: {
        "/apis/apps/v1/namespaces/shop-prod/deployments": [
          {
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: {
              name: "redis-client",
              namespace: "shop-prod",
              labels: {
                "app.kubernetes.io/instance": "my-helm-release",
                "app.kubernetes.io/managed-by": "Helm",
              },
              managedFields: [{ manager: "helm" }],
            },
          },
        ],
      },
    });
    const res = await detectGitOps(client, "shop-prod");
    expect(res.detected).toBe(false);
    expect(res.conflicts).toEqual([]);
  });

  it("detects Argo CD tracking-id annotation, managed-by annotation, argocd.argoproj.io/* labels, and managedFields", async () => {
    const client = makeGitOpsClient({
      namespaceObject: {
        apiVersion: "v1",
        kind: "Namespace",
        metadata: {
          name: "shop-prod",
          labels: { "argocd.argoproj.io/managed-by": "openshift-gitops" },
        },
      },
      resources: {
        "/apis/apps/v1/namespaces/shop-prod/deployments": [
          {
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: {
              name: "web",
              annotations: {
                "argocd.argoproj.io/tracking-id": "shop:apps/Deployment:shop-prod/web",
                "managed-by": "argocd.argoproj.io",
              },
              managedFields: [{ manager: "argocd-controller" }],
            },
          },
        ],
        "/api/v1/namespaces/shop-prod/services": [
          {
            apiVersion: "v1",
            kind: "Service",
            metadata: {
              name: "web",
              managedFields: [{ manager: "argocd-application-controller" }],
            },
          },
        ],
      },
    });

    const result = await detectGitOps(client, "shop-prod");
    expect(result.detected).toBe(true);
    expect(result.controllers).toEqual(["argocd"]);
    expect(result.conflicts.map((c) => `${c.resource}|${c.marker}`)).toEqual([
      "Deployment/web|annotation:argocd.argoproj.io/tracking-id",
      "Deployment/web|annotation:managed-by=argocd.argoproj.io",
      "Deployment/web|managedFields:argocd-controller",
      "Namespace/shop-prod|label:argocd.argoproj.io/managed-by",
      "Service/web|managedFields:argocd-application-controller",
    ]);

    await expect(assertNoGitOps(client, "shop-prod")).rejects.toSatisfy(
      (err: Error & { code?: string }) =>
        err.code === "PHASE_PRECONDITION" &&
        err.message.includes("Argo CD") &&
        err.message.includes("Deployment/web") &&
        err.message.includes("argocd.argoproj.io/tracking-id"),
    );
  });

  it("detects Flux CD kustomize & helm labels, managedFields, and Events", async () => {
    const client = makeGitOpsClient({
      namespaceObject: "forbidden",
      resources: {
        "/apis/apps/v1/namespaces/shop-prod/deployments": [
          {
            apiVersion: "apps/v1",
            kind: "Deployment",
            metadata: {
              name: "api",
              labels: {
                "kustomize.toolkit.fluxcd.io/name": "apps",
                "kustomize.toolkit.fluxcd.io/namespace": "flux-system",
              },
              managedFields: [{ manager: "kustomize-controller" }],
            },
          },
        ],
        "/api/v1/namespaces/shop-prod/configmaps": [
          {
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: {
              name: "cfg",
              labels: { "helm.toolkit.fluxcd.io/name": "shop" },
              managedFields: [
                { manager: "helm-controller" },
                { manager: "flux-client-side-apply" },
              ],
            },
          },
        ],
      },
      events: [
        {
          apiVersion: "v1",
          kind: "Event",
          metadata: { name: "flux-sync.1" },
          reportingComponent: "kustomize-controller",
          involvedObject: { kind: "Deployment", name: "api" },
        },
        {
          apiVersion: "v1",
          kind: "Event",
          metadata: { name: "helm-sync.2" },
          source: { component: "helm-controller" },
          involvedObject: { kind: "ConfigMap", name: "cfg" },
        },
      ],
    });

    const result = await detectGitOps(client, "shop-prod");
    expect(result.detected).toBe(true);
    expect(result.controllers).toEqual(["flux"]);
    expect(
      result.conflicts.some((c) => c.marker === "label:kustomize.toolkit.fluxcd.io/name"),
    ).toBe(true);
    expect(result.conflicts.some((c) => c.marker === "label:helm.toolkit.fluxcd.io/name")).toBe(
      true,
    );
    expect(result.conflicts.some((c) => c.marker === "managedFields:kustomize-controller")).toBe(
      true,
    );
    expect(result.conflicts.some((c) => c.marker === "managedFields:helm-controller")).toBe(true);
    expect(result.conflicts.some((c) => c.marker === "managedFields:flux-client-side-apply")).toBe(
      true,
    );
    expect(result.conflicts.some((c) => c.marker === "event:kustomize-controller")).toBe(true);
    expect(result.conflicts.some((c) => c.marker === "event:helm-controller")).toBe(true);

    await expect(assertNoGitOps(client, "shop-prod")).rejects.toThrow(/Flux CD/);
  });

  it("exposes pure inspectResourceForGitOps and inspectEventForGitOps helpers", () => {
    expect(
      inspectResourceForGitOps({
        apiVersion: "v1",
        kind: "Secret",
        metadata: {
          name: "s",
          annotations: { "argocd.argoproj.io/compare-options": "IgnoreExtraneous" },
        },
      }),
    ).toHaveLength(1);
    expect(
      inspectEventForGitOps({
        apiVersion: "v1",
        kind: "Event",
        metadata: { name: "kubelet.1" },
        reportingComponent: "kubelet",
      }),
    ).toEqual([]);
  });
});
