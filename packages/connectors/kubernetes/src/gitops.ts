import { OpsCrewError } from "@opscrew/core";
import { K8S_NAMESPACE_PATTERN, K8sApiError, type K8sClient, type K8sResource } from "./types";

/** Supported GitOps controllers detected by OpsCrew. */
export type GitOpsController = "argocd" | "flux";

/** A single detected GitOps ownership marker on a resource or event. */
export interface GitOpsConflict {
  readonly controller: GitOpsController;
  readonly resource: string;
  readonly marker: string;
  readonly detail: string;
}

/** Result of {@link detectGitOps}. */
export interface GitOpsDetectionResult {
  readonly detected: boolean;
  readonly namespace: string;
  readonly controllers: readonly GitOpsController[];
  readonly conflicts: readonly GitOpsConflict[];
}

/** Official Argo CD SSA/controller `managedFields[].manager` names (`research.md` R3.2). */
export const ARGOCD_FIELD_MANAGERS = new Set([
  "argocd-controller",
  "argocd-application-controller",
]);

/** Official Flux CD `managedFields[].manager` names (`research.md` R3.2). */
export const FLUX_FIELD_MANAGERS = new Set([
  "kustomize-controller",
  "helm-controller",
  "flux-client-side-apply",
]);

/** Official Flux CD Event reporting components (`research.md` R3.2). */
export const FLUX_EVENT_COMPONENTS = new Set(["kustomize-controller", "helm-controller"]);

/** In-namespace resource kinds inspected for GitOps markers (all covered by R1.2 Role). */
export const GITOPS_INSPECTED_RESOURCES: readonly {
  readonly apiVersion: string;
  readonly kind: string;
}[] = [
  { apiVersion: "apps/v1", kind: "Deployment" },
  { apiVersion: "v1", kind: "Service" },
  { apiVersion: "networking.k8s.io/v1", kind: "Ingress" },
  { apiVersion: "batch/v1", kind: "CronJob" },
  { apiVersion: "v1", kind: "ConfigMap" },
  { apiVersion: "v1", kind: "Secret" },
  { apiVersion: "autoscaling/v2", kind: "HorizontalPodAutoscaler" },
  { apiVersion: "policy/v1", kind: "PodDisruptionBudget" },
  { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" },
] as const;

/**
 * Inspects a single Kubernetes object's labels, annotations, and `metadata.managedFields` for
 * deterministic Argo CD or Flux CD markers. Never treats `app.kubernetes.io/instance` alone as
 * proof of Argo CD (`FR-11103`).
 */
export function inspectResourceForGitOps(resource: K8sResource): GitOpsConflict[] {
  const conflicts: GitOpsConflict[] = [];
  const resId = `${resource.kind}/${resource.metadata.name}`;
  const annotations = resource.metadata.annotations ?? {};
  const labels = resource.metadata.labels ?? {};

  // Check annotations (sorted keys for deterministic output).
  for (const key of Object.keys(annotations).sort()) {
    const val = annotations[key];
    if (key === "argocd.argoproj.io/tracking-id") {
      conflicts.push({
        controller: "argocd",
        resource: resId,
        marker: `annotation:${key}`,
        detail: `${resId} has Argo CD tracking annotation "${key}"`,
      });
    } else if (key.startsWith("argocd.argoproj.io/")) {
      conflicts.push({
        controller: "argocd",
        resource: resId,
        marker: `annotation:${key}`,
        detail: `${resId} has Argo CD annotation "${key}"`,
      });
    } else if (key === "managed-by" && val === "argocd.argoproj.io") {
      conflicts.push({
        controller: "argocd",
        resource: resId,
        marker: "annotation:managed-by=argocd.argoproj.io",
        detail: `${resId} has Argo CD annotation "managed-by: argocd.argoproj.io"`,
      });
    } else if (
      key.startsWith("kustomize.toolkit.fluxcd.io/") ||
      key.startsWith("helm.toolkit.fluxcd.io/")
    ) {
      conflicts.push({
        controller: "flux",
        resource: resId,
        marker: `annotation:${key}`,
        detail: `${resId} has Flux CD annotation "${key}"`,
      });
    }
  }

  // Check labels (never trigger on `app.kubernetes.io/instance` alone).
  for (const key of Object.keys(labels).sort()) {
    const val = labels[key];
    if (key.startsWith("argocd.argoproj.io/")) {
      conflicts.push({
        controller: "argocd",
        resource: resId,
        marker: `label:${key}`,
        detail: `${resId} has Argo CD label "${key}"`,
      });
    } else if (key === "managed-by" && val === "argocd.argoproj.io") {
      conflicts.push({
        controller: "argocd",
        resource: resId,
        marker: "label:managed-by=argocd.argoproj.io",
        detail: `${resId} has Argo CD label "managed-by: argocd.argoproj.io"`,
      });
    } else if (
      key.startsWith("kustomize.toolkit.fluxcd.io/") ||
      key.startsWith("helm.toolkit.fluxcd.io/")
    ) {
      conflicts.push({
        controller: "flux",
        resource: resId,
        marker: `label:${key}`,
        detail: `${resId} has Flux CD label "${key}"`,
      });
    }
  }

  // Check metadata.managedFields[].manager.
  const seenManagers = new Set<string>();
  for (const entry of resource.metadata.managedFields ?? []) {
    const manager = entry.manager;
    if (!manager || seenManagers.has(manager)) continue;
    seenManagers.add(manager);
    if (ARGOCD_FIELD_MANAGERS.has(manager)) {
      conflicts.push({
        controller: "argocd",
        resource: resId,
        marker: `managedFields:${manager}`,
        detail: `${resId} has metadata.managedFields manager "${manager}"`,
      });
    } else if (FLUX_FIELD_MANAGERS.has(manager)) {
      conflicts.push({
        controller: "flux",
        resource: resId,
        marker: `managedFields:${manager}`,
        detail: `${resId} has metadata.managedFields manager "${manager}"`,
      });
    }
  }

  return conflicts;
}

/** Inspects a Kubernetes `Event` for Flux controller activity (`kustomize-controller` / `helm-controller`). */
export function inspectEventForGitOps(event: K8sResource): GitOpsConflict[] {
  const conflicts: GitOpsConflict[] = [];
  const reportingComponent =
    typeof event.reportingComponent === "string" ? event.reportingComponent : undefined;
  const source =
    typeof event.source === "object" && event.source !== null
      ? (event.source as Record<string, unknown>)
      : undefined;
  const sourceComponent = typeof source?.component === "string" ? source.component : undefined;

  const matchedComponent =
    reportingComponent && FLUX_EVENT_COMPONENTS.has(reportingComponent)
      ? reportingComponent
      : sourceComponent && FLUX_EVENT_COMPONENTS.has(sourceComponent)
        ? sourceComponent
        : undefined;

  if (matchedComponent !== undefined) {
    const involved =
      typeof event.involvedObject === "object" && event.involvedObject !== null
        ? (event.involvedObject as Record<string, unknown>)
        : undefined;
    const target =
      typeof involved?.kind === "string" && typeof involved?.name === "string"
        ? `${involved.kind}/${involved.name}`
        : `Event/${event.metadata.name}`;
    conflicts.push({
      controller: "flux",
      resource: target,
      marker: `event:${matchedComponent}`,
      detail: `Event/${event.metadata.name} (targeting ${target}) was emitted by Flux controller "${matchedComponent}"`,
    });
  }

  return conflicts;
}

/**
 * Inspects a namespace for Argo CD or Flux CD management markers (`FR-11103`, `SC-11102`):
 * 1. Best-effort `GET /api/v1/namespaces/{namespace}` (ignoring HTTP 403/404).
 * 2. All in-namespace resources in {@link GITOPS_INSPECTED_RESOURCES}.
 * 3. In-namespace `Event`s (`v1`).
 */
export async function detectGitOps(
  client: K8sClient,
  namespace: string,
): Promise<GitOpsDetectionResult> {
  if (!K8S_NAMESPACE_PATTERN.test(namespace)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Kubernetes namespace "${namespace}".`);
  }

  const conflicts: GitOpsConflict[] = [];

  // 1. Best-effort namespace object check (namespace-scoped SAs normally receive 403).
  try {
    const nsObj = await client.requestJson<K8sResource>({
      method: "GET",
      path: `/api/v1/namespaces/${encodeURIComponent(namespace)}`,
    });
    conflicts.push(
      ...inspectResourceForGitOps({
        ...nsObj,
        apiVersion: nsObj.apiVersion ?? "v1",
        kind: nsObj.kind ?? "Namespace",
      }),
    );
  } catch (error) {
    if (!(error instanceof K8sApiError && (error.status === 403 || error.status === 404))) {
      throw error;
    }
  }

  // 2. Inspect in-namespace workloads, networking, config, secrets, HPA, PDB, NetworkPolicy.
  for (const { apiVersion, kind } of GITOPS_INSPECTED_RESOURCES) {
    let items: K8sResource[];
    try {
      items = await client.listResources(namespace, apiVersion, kind);
    } catch (error) {
      if (error instanceof K8sApiError && error.status === 404) {
        continue;
      }
      throw error;
    }
    for (const item of items) {
      conflicts.push(...inspectResourceForGitOps(item));
    }
  }

  // 3. Inspect in-namespace Events for Flux controllers.
  try {
    const events = await client.listResources(namespace, "v1", "Event");
    for (const event of events) {
      conflicts.push(...inspectEventForGitOps(event));
    }
  } catch (error) {
    if (!(error instanceof K8sApiError && error.status === 404)) {
      throw error;
    }
  }

  // Deterministic ordering & deduplication.
  const seen = new Set<string>();
  const unique: GitOpsConflict[] = [];
  for (const conflict of conflicts) {
    const key = `${conflict.controller}|${conflict.resource}|${conflict.marker}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(conflict);
  }
  unique.sort(
    (a, b) =>
      a.controller.localeCompare(b.controller) ||
      a.resource.localeCompare(b.resource) ||
      a.marker.localeCompare(b.marker),
  );

  const controllers = [...new Set(unique.map((c) => c.controller))].sort() as GitOpsController[];
  return {
    detected: unique.length > 0,
    namespace,
    controllers,
    conflicts: unique,
  };
}

/**
 * Runs {@link detectGitOps} and throws `OpsCrewError("PHASE_PRECONDITION", ...)` if Argo CD or
 * Flux CD markers are present, naming the controller(s), affected resource(s), and exact marker(s).
 */
export async function assertNoGitOps(
  client: K8sClient,
  namespace: string,
): Promise<GitOpsDetectionResult> {
  const result = await detectGitOps(client, namespace);
  if (result.detected) {
    const names = result.controllers.map((c) => (c === "argocd" ? "Argo CD" : "Flux CD"));
    const summary = result.conflicts
      .slice(0, 8)
      .map((c) => `${c.resource} (${c.marker})`)
      .join(", ");
    const more = result.conflicts.length > 8 ? ` (+${result.conflicts.length - 8} more)` : "";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refusing to touch namespace "${namespace}": ${names.join(" and ")} manages resources here (${summary}${more}).`,
      {
        hint: `OpsCrew will not fight ${names.join(" or ")}. Point OpsCrew at a dedicated namespace not managed by GitOps, or remove namespace "${namespace}" from ${names.join(" / ")} first.`,
      },
    );
  }
  return result;
}
