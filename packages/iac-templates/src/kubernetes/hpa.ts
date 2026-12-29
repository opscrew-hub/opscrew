import { OpsCrewError } from "@opscrew/core";
import {
  DEFAULT_KUBERNETES_HPA_SCALE_DOWN_STABILIZATION_SECONDS,
  DEFAULT_KUBERNETES_HPA_TARGET_CPU_PERCENT,
  type DeployPlan,
  type KubernetesHpa,
} from "@opscrew/plan-schema";
import { commonLabels, type K8sObject, k8sWorkloadName, kubernetesTarget } from "./workloads";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Verifies that every container in an HPA-targeted `Deployment` declares explicit
 * `resources.requests` for every metric the HPA scales on (Kubernetes ignores utilization metrics
 * when any container in the Pod omits the matching request).
 */
export function assertHpaContainerRequests(deployment: K8sObject, hpa: KubernetesHpa): void {
  const needsCpu = hpa.targetCpuPercent !== undefined || hpa.targetMemoryPercent === undefined;
  const needsMemory = hpa.targetMemoryPercent !== undefined;

  const spec = asRecord(deployment.spec);
  const templateSpec = asRecord(asRecord(spec?.template)?.spec);
  const containers = templateSpec?.containers;
  if (!Array.isArray(containers) || containers.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Deployment "${deployment.metadata.name}" has no containers for HorizontalPodAutoscaler to target.`,
    );
  }

  for (const raw of containers) {
    const container = asRecord(raw);
    const cname = typeof container?.name === "string" ? container.name : "(unnamed)";
    const requests = asRecord(asRecord(container?.resources)?.requests);
    if (needsCpu && (typeof requests?.cpu !== "string" || requests.cpu.trim() === "")) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Container "${cname}" in Deployment "${deployment.metadata.name}" is missing resources.requests.cpu required by HorizontalPodAutoscaler.`,
        { hint: "Set positive app.memoryMb so OpsCrew renders explicit CPU and memory requests." },
      );
    }
    if (needsMemory && (typeof requests?.memory !== "string" || requests.memory.trim() === "")) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Container "${cname}" in Deployment "${deployment.metadata.name}" is missing resources.requests.memory required by HorizontalPodAutoscaler.`,
        { hint: "Set positive app.memoryMb so OpsCrew renders explicit CPU and memory requests." },
      );
    }
  }
}

/**
 * Renders an `autoscaling/v2` `HorizontalPodAutoscaler` targeting the web `Deployment` when
 * `target.hpa` is configured (`FR-11107`).
 *
 * Enforces explicit `resources.requests` on every container of the target `Deployment`.
 */
export function renderHpa(plan: DeployPlan, webDeployment: K8sObject): K8sObject | undefined {
  const target = kubernetesTarget(plan);
  const hpa = target.hpa;
  if (hpa === undefined) return undefined;

  if (plan.app.single === true) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "HorizontalPodAutoscaler cannot target an app with app.single: true (singleton processes must never scale above 1 replica).",
      { hint: "Remove target.hpa or remove app.single from opscrew/plan.yaml." },
    );
  }

  assertHpaContainerRequests(webDeployment, hpa);

  const metrics: Record<string, unknown>[] = [];
  if (hpa.targetCpuPercent !== undefined || hpa.targetMemoryPercent === undefined) {
    metrics.push({
      type: "Resource",
      resource: {
        name: "cpu",
        target: {
          type: "Utilization",
          averageUtilization: hpa.targetCpuPercent ?? DEFAULT_KUBERNETES_HPA_TARGET_CPU_PERCENT,
        },
      },
    });
  }
  if (hpa.targetMemoryPercent !== undefined) {
    metrics.push({
      type: "Resource",
      resource: {
        name: "memory",
        target: {
          type: "Utilization",
          averageUtilization: hpa.targetMemoryPercent,
        },
      },
    });
  }

  const scaleDownSeconds =
    hpa.scaleDownStabilizationSeconds ?? DEFAULT_KUBERNETES_HPA_SCALE_DOWN_STABILIZATION_SECONDS;

  return {
    apiVersion: "autoscaling/v2",
    kind: "HorizontalPodAutoscaler",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "web"),
      namespace: target.namespace,
      labels: commonLabels(plan, "web"),
    },
    spec: {
      scaleTargetRef: {
        apiVersion: "apps/v1",
        kind: "Deployment",
        name: webDeployment.metadata.name,
      },
      minReplicas: hpa.minReplicas,
      maxReplicas: hpa.maxReplicas,
      metrics,
      behavior: {
        scaleDown: {
          stabilizationWindowSeconds: scaleDownSeconds,
        },
        scaleUp: {
          stabilizationWindowSeconds: 0,
        },
      },
    },
  };
}
