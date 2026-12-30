import { type DeployPlan, webProcessOf } from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import {
  commonLabels,
  containerSecurityContext,
  HELPER_USER,
  type K8sObject,
  k8sTunnelSecretName,
  k8sWorkloadName,
  kubernetesTarget,
  podSecurityContext,
  selectorLabels,
} from "./workloads";

/**
 * Renders an in-namespace `cloudflared` tunnel `Deployment` (`apps/v1`) when
 * `target.tunnel === "cloudflare"`. Reads `TUNNEL_TOKEN` exclusively via `secretKeyRef` — zero
 * plaintext tokens ever appear in manifests.
 */
export function renderCloudflaredDeployment(plan: DeployPlan): K8sObject | undefined {
  const target = kubernetesTarget(plan);
  if (target.tunnel !== "cloudflare") return undefined;

  const labels = commonLabels(plan, "tunnel");
  const matchLabels = selectorLabels(plan, "tunnel");

  return {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "cloudflared"),
      namespace: target.namespace,
      labels,
    },
    spec: {
      replicas: 2,
      revisionHistoryLimit: 5,
      strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      selector: { matchLabels },
      template: {
        metadata: { labels: { ...labels, ...matchLabels } },
        spec: {
          securityContext: podSecurityContext(HELPER_USER),
          containers: [
            {
              name: "cloudflared",
              image: IMAGES.cloudflared.ref,
              args: ["tunnel", "--no-autoupdate", "run"],
              env: [
                {
                  name: "TUNNEL_TOKEN",
                  valueFrom: {
                    secretKeyRef: {
                      name: k8sTunnelSecretName(plan),
                      key: "TUNNEL_TOKEN",
                    },
                  },
                },
              ],
              resources: {
                requests: { cpu: "50m", memory: "64Mi" },
                limits: { cpu: "250m", memory: "128Mi" },
              },
              securityContext: containerSecurityContext(),
            },
          ],
        },
      },
    },
  };
}

/**
 * Renders a `networking.k8s.io/v1` `Ingress` when the app exposes HTTP(S) without a Cloudflare
 * Tunnel (`target.tunnel === undefined`, `app.port` set, `dns.domain` set).
 *
 * - NEVER hardcodes `ingressClassName: "nginx"`. Sets `ingressClassName` only if the user
 *   explicitly supplied `target.ingressClassName`.
 * - Merges `target.ingressAnnotations` deterministically (sorted keys) when provided.
 * - Includes a `tls` block only when `target.tlsSecretName` is set.
 */
export function renderIngress(plan: DeployPlan): K8sObject | undefined {
  const target = kubernetesTarget(plan);
  if (target.tunnel === "cloudflare") return undefined;
  if (webProcessOf(plan) === undefined) return undefined;
  const domain = plan.dns.domain;
  if (domain === undefined) return undefined;

  const serviceName = k8sWorkloadName(plan.app.name, "web");
  const hosts = [domain, ...(plan.dns.www ? [`www.${domain}`] : [])];

  const annotationEntries =
    target.ingressAnnotations !== undefined
      ? Object.entries(target.ingressAnnotations).sort(([a], [b]) => a.localeCompare(b))
      : [];
  const annotations =
    annotationEntries.length > 0 ? Object.fromEntries(annotationEntries) : undefined;

  const spec: Record<string, unknown> = {
    ...(target.ingressClassName !== undefined ? { ingressClassName: target.ingressClassName } : {}),
    ...(target.tlsSecretName !== undefined
      ? { tls: [{ hosts, secretName: target.tlsSecretName }] }
      : {}),
    rules: hosts.map((host) => ({
      host,
      http: {
        paths: [
          {
            path: "/",
            pathType: "Prefix",
            backend: {
              service: {
                name: serviceName,
                port: { name: "http" },
              },
            },
          },
        ],
      },
    })),
  };

  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "Ingress",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "web"),
      namespace: target.namespace,
      labels: commonLabels(plan, "web"),
      ...(annotations !== undefined ? { annotations } : {}),
    },
    spec,
  };
}
