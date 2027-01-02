import { type DeployPlan, kubernetesDatabases, webProcessOf } from "@opscrew/plan-schema";
import { environmentName } from "../workflow/shared";
import { k8sDrillSchedule } from "./snapshots";
import {
  commonLabels,
  K8S_LABELS,
  type K8sComponent,
  type K8sObject,
  k8sWorkloadName,
  kubernetesTarget,
} from "./workloads";

/** Plain-English warning emitted whenever a `NetworkPolicy` is rendered (`FR-11101`, `FR-11106`). */
export const NETWORK_POLICY_CNI_WARNING =
  "NetworkPolicy enforcement depends on your cluster's CNI plugin (such as Calico, Cilium, or AWS VPC CNI with network policy enabled). Clusters without a policy-enforcing CNI accept the manifest without enforcing its rules.";

/**
 * Renders a `networking.k8s.io/v1` `NetworkPolicy` isolating app pods within the namespace when
 * `target.networkPolicy !== false` (default `true`).
 *
 * - Ingress: allows intra-namespace pod traffic plus TCP to the web container port when served
 *   through an Ingress controller (omitted when serving exclusively via outbound `cloudflared`).
 *   Nothing comes in to an app without a web process.
 * - Egress: allows cluster DNS (UDP/TCP 53), intra-namespace pods, and outbound traffic to
 *   external databases/APIs while blocking cloud metadata IP `169.254.169.254/32`.
 * - A database in the namespace isn't among these pods, nor is a drill's: each has a stricter policy
 *   of its own, which this one would widen.
 */
export function renderNetworkPolicy(plan: DeployPlan): K8sObject | undefined {
  const target = kubernetesTarget(plan);
  if (target.networkPolicy === false) return undefined;

  const web = webProcessOf(plan);
  const ingress: Record<string, unknown>[] =
    web === undefined ? [] : [{ from: [{ podSelector: {} }] }];
  if (web !== undefined && target.tunnel !== "cloudflare") {
    ingress.push({
      ports: [{ protocol: "TCP", port: web.port }],
    });
  }

  const egress: Record<string, unknown>[] = [
    {
      to: [{ namespaceSelector: {} }],
      ports: [
        { protocol: "UDP", port: 53 },
        { protocol: "TCP", port: 53 },
      ],
    },
    { to: [{ podSelector: {} }] },
    {
      to: [
        { ipBlock: { cidr: "0.0.0.0/0", except: ["169.254.169.254/32"] } },
        { ipBlock: { cidr: "::/0" } },
      ],
    },
  ];

  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: k8sWorkloadName(plan.app.name, "netpol"),
      namespace: target.namespace,
      labels: commonLabels(plan, "web"),
    },
    spec: {
      podSelector: {
        matchLabels: {
          [K8S_LABELS.app]: plan.app.name,
          [K8S_LABELS.env]: environmentName(plan),
        },
        ...(kubernetesDatabases(plan).length === 0
          ? {}
          : {
              matchExpressions: [
                {
                  key: K8S_LABELS.component,
                  operator: "NotIn",
                  values: [
                    "database",
                    "drill-check",
                    ...(k8sDrillSchedule(plan) === undefined ? [] : ["drill-load" as const]),
                  ] satisfies K8sComponent[],
                },
              ],
            }),
      },
      policyTypes: ["Ingress", "Egress"],
      ingress,
      egress,
    },
  };
}
