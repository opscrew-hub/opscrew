/** Which NetworkPolicies let a pod out: policies add up, so one that does undoes another that doesn't. */
import type { K8sClient, K8sResource } from "./types";

interface Selector {
  matchLabels?: Record<string, string>;
  matchExpressions?: { key?: string; operator?: string; values?: string[] }[];
}

/** Whether `selector` chooses a pod with `labels`. One it can't read counts as if it did. */
function chooses(selector: Selector, labels: Readonly<Record<string, string>>): boolean {
  const { matchLabels = {}, matchExpressions = [] } = selector;
  return (
    Object.entries(matchLabels).every(([key, value]) => labels[key] === value) &&
    matchExpressions.every(({ key = "", operator, values = [] }) => {
      const value = labels[key];
      switch (operator) {
        case "In":
          return value !== undefined && values.includes(value);
        case "NotIn":
          return value === undefined || !values.includes(value);
        case "Exists":
          return value !== undefined;
        case "DoesNotExist":
          return value === undefined;
        default:
          return true;
      }
    })
  );
}

/** The names of the NetworkPolicies in `namespace` that let a pod with `labels` reach anything. */
export async function policiesLettingOut(
  client: K8sClient,
  namespace: string,
  labels: Readonly<Record<string, string>>,
): Promise<string[]> {
  const policies: K8sResource[] = await client.listResources(
    namespace,
    "networking.k8s.io/v1",
    "NetworkPolicy",
  );
  return policies
    .filter(({ spec }) => {
      const { podSelector = {}, egress = [] } = (spec ?? {}) as {
        podSelector?: Selector;
        egress?: unknown[];
      };
      return egress.length > 0 && chooses(podSelector, labels);
    })
    .map(({ metadata }) => metadata.name);
}
