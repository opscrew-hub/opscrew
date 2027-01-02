import { describe, expect, it } from "vitest";
import { policiesLettingOut } from "./egress";
import type { K8sClient } from "./types";

const LABELS = { app: "shop", component: "drill-check" };
const lettingOut = (podSelector: object, rest: object = { egress: [{}] }) => {
  const policy = { metadata: { name: "theirs" }, spec: { podSelector, ...rest } };
  const client = { listResources: async () => [policy] } as unknown as K8sClient;
  return policiesLettingOut(client, "shop-prod", LABELS);
};

describe("the policies that let a pod out", () => {
  it.each([
    [{}],
    [{ matchLabels: { app: "shop" } }],
    [{ matchExpressions: [{ key: "component", operator: "In", values: ["web", "drill-check"] }] }],
    [{ matchExpressions: [{ key: "component", operator: "NotIn", values: ["database"] }] }],
    [{ matchExpressions: [{ key: "app", operator: "Exists" }] }],
    [{ matchExpressions: [{ key: "team", operator: "DoesNotExist" }] }],
    [{ matchExpressions: [{ key: "app", operator: "SomethingNew" }] }],
  ])("have one that chooses it with %j", async (selector) => {
    expect(await lettingOut(selector)).toEqual(["theirs"]);
  });

  it.each([
    [{ matchLabels: { app: "blog" } }],
    [{ matchLabels: { app: "shop", component: "web" } }],
    [{ matchExpressions: [{ key: "component", operator: "NotIn", values: ["drill-check"] }] }],
    [{ matchExpressions: [{ key: "team", operator: "In", values: ["a"] }] }],
    [{ matchExpressions: [{ key: "app", operator: "DoesNotExist" }] }],
  ])("don't have one that chooses others with %j", async (selector) => {
    expect(await lettingOut(selector)).toEqual([]);
  });

  it("don't have one that lets nothing out", async () => {
    expect(await lettingOut({}, { policyTypes: ["Ingress", "Egress"] })).toEqual([]);
    expect(await lettingOut({}, { policyTypes: ["Egress"], egress: [] })).toEqual([]);
    expect(await lettingOut({}, { ingress: [{}] })).toEqual([]);
  });
});
