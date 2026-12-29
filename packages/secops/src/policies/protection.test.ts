import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { blockingPolicyFailures, evaluatePlanPolicies } from "./plan";

function serverPlan(
  overrides: { healthPath?: string; basicAuth?: boolean; access?: boolean } = {},
) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: {
      name: "shop-staging",
      port: 3000,
      healthPath: overrides.healthPath ?? "/health",
      env: [],
    },
    environment: { name: "staging" },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cx23",
      backups: true,
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 7.09, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 7.09, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-06-15T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: {
      provider: "cloudflare",
      domain: "staging.example.com",
      zone: "example.com",
      proxied: true,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {
      ...(overrides.basicAuth ? { basicAuth: { username: "preview" } } : {}),
      ...(overrides.access
        ? {
            httpAllowedFrom: "edge",
            cloudflareAccess: { allowedEmails: ["alice@example.com"] },
          }
        : {}),
    },
  });
}

function workersPlan(www = false) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: { name: "docs-staging", port: 3000, healthPath: "/health", env: [] },
    environment: { name: "staging" },
    target: {
      provider: "cloudflare-workers",
      mode: "workers-assets",
      worker: "docs-staging",
      render: "static",
      notFound: "single-page-application",
      workersDev: false,
      previewUrls: false,
      site: { tool: "none", outputDir: "public" },
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "USD" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-06-15T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: {
      provider: "cloudflare",
      domain: "staging.example.com",
      zone: "example.com",
      proxied: true,
      www,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {
      cloudflareAccess: { allowedEmails: ["alice@example.com"] },
    },
  });
}

describe("environment protection SecOps policies (055)", () => {
  it("passes basic-auth-root-health-path and emits non-blocking webhook/OAuth callback warning", () => {
    const plan = serverPlan({ basicAuth: true });
    const results = evaluatePlanPolicies(
      { planned_values: { root_module: { resources: [] } } },
      plan,
    );
    const rootHealth = results.find((r) => r.policyId === "basic-auth-root-health-path");
    const callbackWarn = results.find((r) => r.policyId === "environment-protection-callbacks");

    expect(results.some((r) => r.policyId === "basic-auth-hash-format")).toBe(false);
    expect(rootHealth?.passed).toBe(true);
    expect(callbackWarn?.severity).toBe("low");
    expect(callbackWarn?.passed).toBe(false);
    expect(callbackWarn?.message).toContain("webhooks");
    expect(callbackWarn?.message).toContain("OAuth callbacks");
    expect(blockingPolicyFailures(results)).toEqual([]);
  });

  it("warns (medium, non-blocking) when Basic Auth is enabled with healthPath '/'", () => {
    const plan = serverPlan({ basicAuth: true, healthPath: "/" });
    const results = evaluatePlanPolicies(
      { planned_values: { root_module: { resources: [] } } },
      plan,
    );
    const rootHealth = results.find((r) => r.policyId === "basic-auth-root-health-path");
    expect(rootHealth?.passed).toBe(false);
    expect(rootHealth?.severity).toBe("medium");
    expect(blockingPolicyFailures(results)).toEqual([]);
  });

  it("blocks when security.cloudflareAccess is enabled but Terraform plan omits Access resources", () => {
    const plan = workersPlan(true);
    const missing = evaluatePlanPolicies(
      { planned_values: { root_module: { resources: [] } } },
      plan,
    );
    expect(blockingPolicyFailures(missing).map((f) => f.policyId)).toContain(
      "cloudflare-access-applied",
    );

    const partialPlanJson = {
      planned_values: {
        root_module: {
          child_modules: [
            {
              address: "module.access",
              resources: [
                {
                  address: "module.access.cloudflare_zero_trust_access_policy.app[0]",
                  mode: "managed",
                  type: "cloudflare_zero_trust_access_policy",
                  name: "app",
                  values: { decision: "allow" },
                },
                {
                  address: "module.access.cloudflare_zero_trust_access_application.app[0]",
                  mode: "managed",
                  type: "cloudflare_zero_trust_access_application",
                  name: "app",
                  values: {
                    type: "self_hosted",
                    domain: "staging.example.com",
                    destinations: [
                      { type: "public", uri: "staging.example.com" },
                      { type: "public", uri: "www.staging.example.com" },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    };
    const ok = evaluatePlanPolicies(partialPlanJson, plan);
    expect(ok.find((r) => r.policyId === "cloudflare-access-applied")?.passed).toBe(true);
    expect(blockingPolicyFailures(ok)).toEqual([]);

    // During a Cloudflare account move while B's zone is pending, shadow-plans passes
    // `-var access_applications=false` so only the Access policy is planned. The engines write a
    // -var into the plan JSON as text.
    const heldBackPlanJson = {
      variables: { access_applications: { value: "false" } },
      planned_values: {
        root_module: {
          child_modules: [
            {
              address: "module.access",
              resources: [
                {
                  address: "module.access.cloudflare_zero_trust_access_policy.app[0]",
                  mode: "managed",
                  type: "cloudflare_zero_trust_access_policy",
                  name: "app",
                  values: { decision: "allow" },
                },
              ],
            },
          ],
        },
      },
    };
    const heldBack = evaluatePlanPolicies(heldBackPlanJson, plan);
    expect(heldBack.find((r) => r.policyId === "cloudflare-access-applied")?.passed).toBe(true);
    expect(blockingPolicyFailures(heldBack)).toEqual([]);
  });

  describe("where cloudflare-access-applied runs (issue #492)", () => {
    const EMPTY = { planned_values: { root_module: {} } };
    const APPLICATION = "module.access.cloudflare_zero_trust_access_application.app[0]";
    const access = (
      options?: Parameters<typeof evaluatePlanPolicies>[2],
      planJson: unknown = EMPTY,
    ) =>
      evaluatePlanPolicies(planJson, serverPlan({ access: true }), options).filter(
        (r) => r.policyId === "cloudflare-access-applied",
      );
    /** The plan deletes the app's Access application. */
    const deleting = {
      ...EMPTY,
      resource_changes: [
        {
          address: APPLICATION,
          mode: "managed",
          type: "cloudflare_zero_trust_access_application",
          name: "app",
          change: { actions: ["delete"], after: null },
        },
      ],
    };

    it("skips a removal and a separate root, which hold no Access of the app's", () => {
      expect(access({ planKind: "removal" }, deleting)).toEqual([]);
      expect(access({ planKind: "separate-root" })).toEqual([]);
    });

    it("fails the app's root without Access, also when the caller names no kind", () => {
      for (const options of [undefined, {}, { planKind: "app-root" as const }]) {
        expect(access(options).map((r) => r.passed)).toEqual([false]);
      }
    });

    it("fails the app's root when the plan deletes Access while the app stays", () => {
      expect(access({ planKind: "app-root" }, deleting).map((r) => r.passed)).toEqual([false]);
    });
  });

  describe("admin-page-cloudflare-access-applied (feature 120 wave 2)", () => {
    const withPublicAdminPage = () => {
      const base = serverPlan();
      return DeployPlanSchema.parse({
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        dns: { ...base.dns, zone: "example.com", proxied: true },
        security: { ...base.security, httpAllowedFrom: "edge" },
        adminPorts: [
          {
            name: "dashboard",
            port: 8080,
            public: {
              hostname: "admin.example.com",
              cloudflareAccess: { allowedEmails: ["ops@example.com"] },
            },
          },
        ],
      });
    };

    it("fails blocking (high) when a public admin page's Cloudflare Access application is missing", () => {
      const plan = withPublicAdminPage();
      const results = evaluatePlanPolicies({ planned_values: { root_module: {} } }, plan);
      const check = results.find((r) => r.policyId === "admin-page-cloudflare-access-applied");
      expect(check?.passed).toBe(false);
      expect(check?.severity).toBe("high");
      expect(blockingPolicyFailures(results).map((r) => r.policyId)).toContain(
        "admin-page-cloudflare-access-applied",
      );
    });

    const strictPlanJson = (overrides?: {
      policyInclude?: unknown[];
      policyDecision?: string;
      optionsPreflightBypass?: boolean;
      extraApp?: boolean;
      unknownIds?: boolean;
    }) => {
      const unknownIds = overrides?.unknownIds === true;
      return {
        planned_values: {
          root_module: {
            child_modules: [
              {
                address: "module.access",
                resources: [
                  {
                    address:
                      'module.access.cloudflare_zero_trust_access_policy.admin_page["dashboard"]',
                    mode: "managed",
                    type: "cloudflare_zero_trust_access_policy",
                    name: "admin_page",
                    values: {
                      ...(unknownIds ? {} : { id: "pol-admin-1" }),
                      name: "OpsCrew admin page dashboard (shop)",
                      decision: overrides?.policyDecision ?? "allow",
                      include: overrides?.policyInclude ?? [
                        { email: { email: "ops@example.com" } },
                      ],
                    },
                  },
                  {
                    address:
                      'module.access.cloudflare_zero_trust_access_application.admin_page["dashboard"]',
                    mode: "managed",
                    type: "cloudflare_zero_trust_access_application",
                    name: "admin_page",
                    values: {
                      type: "self_hosted",
                      domain: "admin.example.com",
                      destinations: [{ type: "public", uri: "admin.example.com" }],
                      ...(overrides?.optionsPreflightBypass
                        ? { options_preflight_bypass: true }
                        : {}),
                      policies: [unknownIds ? {} : { id: "pol-admin-1", precedence: 1 }],
                    },
                  },
                  ...(overrides?.extraApp
                    ? [
                        {
                          address: "module.access.cloudflare_zero_trust_access_application.stray",
                          mode: "managed",
                          type: "cloudflare_zero_trust_access_application",
                          name: "stray",
                          values: {
                            type: "self_hosted",
                            domain: "admin.example.com",
                            policies: [{ id: "pol-admin-1" }],
                          },
                        },
                      ]
                    : []),
                ],
              },
            ],
          },
        },
        ...(unknownIds
          ? {
              resource_changes: [
                {
                  address:
                    'module.access.cloudflare_zero_trust_access_policy.admin_page["dashboard"]',
                  mode: "managed",
                  change: { actions: ["create"], after_unknown: { id: true } },
                },
                {
                  address:
                    'module.access.cloudflare_zero_trust_access_application.admin_page["dashboard"]',
                  mode: "managed",
                  change: {
                    actions: ["create"],
                    after_unknown: { policies: [{ id: true }] },
                  },
                },
              ],
              configuration: {
                root_module: {
                  module_calls: {
                    access: {
                      module: {
                        resources: [
                          {
                            address: "cloudflare_zero_trust_access_policy.admin_page",
                            expressions: {},
                          },
                          {
                            address: "cloudflare_zero_trust_access_application.admin_page",
                            expressions: {
                              policies: {
                                references: [
                                  "cloudflare_zero_trust_access_policy.admin_page[each.key].id",
                                  "cloudflare_zero_trust_access_policy.admin_page",
                                  "each.key",
                                ],
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            }
          : {}),
      };
    };

    it("passes when module.access enforces exactly the listed emails (known or first-apply unknown ids)", () => {
      const plan = withPublicAdminPage();
      for (const planJson of [strictPlanJson(), strictPlanJson({ unknownIds: true })]) {
        const results = evaluatePlanPolicies(planJson, plan);
        expect(
          results.find((r) => r.policyId === "admin-page-cloudflare-access-applied")?.passed,
        ).toBe(true);
        expect(blockingPolicyFailures(results)).toEqual([]);
      }
    });

    it("fails blocking (high) on an everyone policy, extra email, preflight bypass, or stray app (L5)", () => {
      const plan = withPublicAdminPage();
      for (const bad of [
        strictPlanJson({ policyInclude: [{ everyone: {} }] }),
        strictPlanJson({
          policyInclude: [
            { email: { email: "ops@example.com" } },
            { email: { email: "intruder@example.com" } },
          ],
        }),
        strictPlanJson({ optionsPreflightBypass: true }),
        strictPlanJson({ extraApp: true }),
      ]) {
        const results = evaluatePlanPolicies(bad, plan);
        const check = results.find((r) => r.policyId === "admin-page-cloudflare-access-applied");
        expect(check?.passed).toBe(false);
        expect(check?.severity).toBe("high");
        expect(blockingPolicyFailures(results).map((r) => r.policyId)).toContain(
          "admin-page-cloudflare-access-applied",
        );
      }
    });
  });
});
