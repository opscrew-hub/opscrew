import { type DeployPlan, ManagedCloudProviderSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { evaluateAwsPlanPolicies } from "./aws";
import { evaluateAzurePlanPolicies } from "./azure";
import { evaluateGcpPlanPolicies } from "./gcp";
import { CLOUD_POLICIES, evaluatePlanPolicies } from "./plan";

/** What a server without a firewall looks like in an engine plan: the server policies refuse it. */
const SERVER_ALONE = {
  planned_values: {
    root_module: {
      resources: [
        {
          address: "hcloud_server.app",
          mode: "managed",
          type: "hcloud_server",
          name: "app",
          values: { name: "acme", public_net: [{ ipv4_enabled: true }] },
        },
      ],
    },
  },
};

/** One storage resource open to the internet at each cloud, which that cloud's policies refuse. */
const OPEN_STORAGE = {
  planned_values: {
    root_module: {
      resources: [
        {
          address: "aws_s3_bucket.app",
          type: "aws_s3_bucket",
          values: { bucket: "acme" },
        },
        {
          address: "azurerm_storage_account.app",
          type: "azurerm_storage_account",
          values: { public_network_access_enabled: true, allow_nested_items_to_be_public: true },
        },
        {
          address: "google_storage_bucket.app",
          type: "google_storage_bucket",
          values: { uniform_bucket_level_access: false, public_access_prevention: "inherited" },
        },
      ].map((resource) => ({ ...resource, mode: "managed", name: "app" })),
    },
  },
};

const planAt = (provider: string) =>
  ({
    app: { name: "acme", port: 3000, healthPath: "/health", env: [] },
    target: { provider, compute: "none", components: {}, guardrails: {}, pins: {}, exceptions: [] },
    processes: { workers: [], cron: [] },
    services: [],
    dns: { provider: "none", proxied: false, www: false },
    security: { httpAllowedFrom: "any" },
  }) as unknown as DeployPlan;

const OWN = {
  aws: evaluateAwsPlanPolicies,
  azure: evaluateAzurePlanPolicies,
  gcp: evaluateGcpPlanPolicies,
};

describe("a managed cloud's plan", () => {
  it.each(ManagedCloudProviderSchema.options)("is checked with %s's own policies", (provider) => {
    const plan = planAt(provider);
    const results = evaluatePlanPolicies(OPEN_STORAGE, plan);
    expect(results).toEqual(OWN[provider](OPEN_STORAGE, plan));
    const others = Object.entries(OWN).filter(([id]) => id !== provider);
    for (const [, evaluate] of others) expect(results).not.toEqual(evaluate(OPEN_STORAGE, plan));
  });

  it.each(ManagedCloudProviderSchema.options)("never reaches the servers' (%s)", (provider) => {
    const ids = evaluatePlanPolicies(SERVER_ALONE, planAt(provider)).map((r) => r.policyId);
    expect(ids).not.toContain("firewall-attached");
  });

  it("can't be without policies", () => {
    const { gcp: _gcp, ...others } = CLOUD_POLICIES;
    // @ts-expect-error: a cloud whose policies are missing doesn't compile.
    const missing: typeof CLOUD_POLICIES = others;
    expect(Object.keys(missing)).toEqual(["aws", "azure"]);
  });
});
