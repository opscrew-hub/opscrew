import { join } from "node:path";
import { renderBootstrapRbac } from "@opscrew/connector-kubernetes";
import { writeFileAtomic } from "@opscrew/core";
import {
  k8sManifestDir,
  kubernetesTarget,
  NETWORK_POLICY_CNI_WARNING,
  type RenderedFile,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type DesignOption,
  DesignOptionSchema,
  type KubernetesTarget,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { noServerCost, OWN_SERVER_LOCATION } from "./own";

/** Id of the single design option for an existing Kubernetes cluster. */
export const KUBERNETES_OPTION_ID = "kubernetes";

/** Minimum supported Kubernetes version (ADR 0046, FR-11101). */
export const KUBERNETES_MIN_VERSION = "1.27";

/** Human-readable server-type placeholder for Kubernetes design options (never reaches the plan). */
export const KUBERNETES_SERVER_TYPE = "your Kubernetes cluster (single namespace)";

/** Why a Kubernetes option has no server price. */
export const KUBERNETES_PRICE_NOTE = "No cluster price: you already run this Kubernetes cluster.";

/** Plain-English disclosure of etcd encryption responsibility (FR-11108, ADR 0046). */
export const KUBERNETES_ETCD_ENCRYPTION_NOTE =
  "Encryption of Kubernetes Secrets at rest in etcd is the cluster operator's responsibility: OpsCrew sends secret values only in memory over TLS and never writes plaintext secrets to Git or .opscrew/.";

/** Plain-English disclosure of single-namespace RBAC scope (FR-11102, Constitution X). */
export function kubernetesRbacScopeNote(namespace: string): string {
  return `OpsCrew operates strictly inside namespace "${namespace}" using the least-privilege ServiceAccount "opscrew-deployer" (namespace-scoped Role and RoleBinding). Cluster-wide credentials (cluster-admin, system:masters) are refused in every mode.`;
}

/** Plain-English disclosure of credential handover, token expiry, and rotation (FR-11102). */
export function kubernetesTokenExpiryNote(
  target: Pick<KubernetesTarget, "namespace" | "clusterKind">,
): string {
  if (
    target.clusterKind === "eks" ||
    target.clusterKind === "gke" ||
    target.clusterKind === "aks"
  ) {
    return `On ${target.clusterKind.toUpperCase()}, authenticate locally via ExecCredential and in CI via short-lived OIDC mapped to the namespace-scoped "opscrew-deployer" identity (never a cluster-admin kubeconfig).`;
  }
  return `On ${target.clusterKind}, issue a time-bounded ServiceAccount token (\`kubectl create token opscrew-deployer -n ${target.namespace} --duration=2160h\`; default \`kubectl create token\` lasts ~1 hour) and store it in OPSCREW_K8S_TOKEN or OpsCrew's credentials store (never in .opscrew/kubernetes.<env>.json). OpsCrew checks the JWT exp claim to warn before expiry; renew by minting a fresh token and updating OPSCREW_K8S_TOKEN.`;
}

/** Plain-English disclosure for native HPA and metrics-server (FR-11107). */
export const KUBERNETES_HPA_METRICS_NOTE =
  "HorizontalPodAutoscaler (autoscaling/v2) requires metrics-server (metrics.k8s.io/v1beta1) in the cluster and mandatory container resources.requests. OpsCrew omits Deployment.spec.replicas when HPA is enabled so deploys never fight the autoscaler.";

/** Plain-English disclosure for Ingress class and Ingress NGINX retirement (FR-11106). */
export function kubernetesIngressNote(
  target: Pick<KubernetesTarget, "ingressClassName" | "tunnel" | "tlsSecretName">,
): string {
  if (target.tunnel === "cloudflare") {
    return "Visitors reach the app through an in-namespace cloudflared tunnel Deployment (no Ingress resource or cluster load balancer port is required).";
  }
  const cls =
    target.ingressClassName !== undefined
      ? `Ingress uses ingressClassName "${target.ingressClassName}".`
      : "Ingress omits ingressClassName so your cluster's default IngressClass handles routing (OpsCrew never hardcodes nginx, as Ingress NGINX is retired).";
  const tls =
    target.tlsSecretName !== undefined
      ? ` TLS uses Secret "${target.tlsSecretName}".`
      : " Configure target.tlsSecretName (or a Cloudflare Origin CA kubernetes.io/tls Secret) for HTTPS.";
  return `${cls}${tls}`;
}

/** True when `plan` deploys to an existing Kubernetes cluster. */
export function isKubernetesPlan(plan: Pick<DeployPlan, "target">): boolean {
  return plan.target.provider === "kubernetes";
}

/**
 * Returns every plain-English operational & security disclosure line for a Kubernetes target:
 * - etcd encryption responsibility
 * - single-namespace RBAC scope
 * - credential / token expiry & rotation
 * - HPA `metrics-server` requirement (when HPA is enabled)
 * - Ingress class / Cloudflare tunnel routing
 * - NetworkPolicy CNI enforcement caveat (when NetworkPolicy is enabled)
 */
export function kubernetesDisclosureLines(target: KubernetesTarget): string[] {
  const lines = [
    KUBERNETES_ETCD_ENCRYPTION_NOTE,
    kubernetesRbacScopeNote(target.namespace),
    kubernetesTokenExpiryNote(target),
    kubernetesIngressNote(target),
  ];
  if (target.hpa !== undefined) {
    lines.push(KUBERNETES_HPA_METRICS_NOTE);
  }
  if (target.networkPolicy !== false) {
    lines.push(NETWORK_POLICY_CNI_WARNING);
  }
  return lines;
}

/** Repo-relative POSIX path of the one-time RBAC bootstrap YAML (`opscrew/k8s/bootstrap-rbac.yaml`). */
export function kubernetesBootstrapRbacPath(plan: DeployPlan): string {
  return `${k8sManifestDir(plan)}/bootstrap-rbac.yaml`;
}

/**
 * Renders the deterministic one-time `bootstrap-rbac.yaml` file for `plan`'s Kubernetes target.
 * The operator applies this file once with their own admin context before running `provision`.
 */
export function renderKubernetesBootstrapFile(
  plan: DeployPlan,
  options: { createNamespace?: boolean } = {},
): RenderedFile {
  const target = kubernetesTarget(plan);
  const content = renderBootstrapRbac({
    namespace: target.namespace,
    createNamespace: options.createNamespace ?? true,
  });
  return {
    path: kubernetesBootstrapRbacPath(plan),
    kind: "runtime",
    content,
  };
}

/**
 * Renders and atomically writes `opscrew/k8s/bootstrap-rbac.yaml` during `design`, reporting
 * every applicable disclosure line to the user.
 */
export async function writeKubernetesBootstrapRbac(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: DeployPlan,
  options: { createNamespace?: boolean } = {},
): Promise<{ file: RenderedFile; disclosures: string[] }> {
  const target = kubernetesTarget(plan);
  const file = renderKubernetesBootstrapFile(plan, options);
  const absPath = join(deps.paths.root, file.path);
  await writeFileAtomic(absPath, file.content, { mode: 0o644 });
  const disclosures = kubernetesDisclosureLines(target);
  for (const line of disclosures) {
    deps.reporter.info(line);
  }
  return { file, disclosures };
}

export interface KubernetesOptionInput {
  facts: ProjectFacts;
  requirements: Requirements;
  target: KubernetesTarget;
  /** External services kept outside the cluster (databases stay outside Kubernetes). */
  externalServices?: DesignOption["externalServices"];
  now: Date;
}

/**
 * Builds the single validated `DesignOption` for an existing Kubernetes cluster target, including
 * all disclosure lines in `tradeoffs` and zero cluster price.
 */
export function buildKubernetesOption(input: KubernetesOptionInput): DesignOption {
  const { target, requirements } = input;
  const disclosures = kubernetesDisclosureLines(target);
  const cost = noServerCost(
    `Your Kubernetes cluster (${target.clusterKind}, namespace ${target.namespace})`,
    requirements.budgetMonthly.currency,
    input.now.toISOString(),
  );
  const summary = [
    `Your existing Kubernetes cluster (${target.clusterKind}, Kubernetes >= ${KUBERNETES_MIN_VERSION}), deploying into single namespace "${target.namespace}".`,
    KUBERNETES_PRICE_NOTE,
    KUBERNETES_ETCD_ENCRYPTION_NOTE,
  ].join(" ");

  return DesignOptionSchema.parse({
    id: KUBERNETES_OPTION_ID,
    title: `Your Kubernetes cluster (${target.namespace})`,
    summary,
    target: {
      provider: "kubernetes",
      location: OWN_SERVER_LOCATION,
      serverType: KUBERNETES_SERVER_TYPE,
      vcpus: 1,
      memoryGb: 0.01,
      diskGb: 0.01,
      cpuType: "shared",
      architecture: "x86",
    },
    services: [],
    externalServices: [...(input.externalServices ?? [])],
    backups: false,
    cost,
    fitsBudget: true,
    recommended: true,
    tradeoffs: [
      `Requires Kubernetes >= ${KUBERNETES_MIN_VERSION}; OpsCrew never creates, upgrades, or sizes cluster nodes.`,
      "Databases remain outside the cluster (managed cloud database or an OpsCrew server).",
      ...disclosures,
    ],
  });
}
