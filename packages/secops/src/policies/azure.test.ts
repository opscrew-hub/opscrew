import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { evaluatePlanPolicies } from "./plan";

function azurePlan(guardrails: Record<string, boolean> = {}): DeployPlan {
  return {
    schemaVersion: 1,
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    app: { name: "acme", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "azure",
      mode: "azure-managed",
      region: "westeurope",
      preset: "lean",
      compute: "container-apps",
      components: {
        compute: {
          service: "container-apps",
          why: "consumption",
          alternatives: [],
          monthlyCostUsd: 8,
          config: {},
        },
      },
      pins: {},
      guardrails: {
        privateDatabase: true,
        encryptionAtRest: true,
        automatedBackups: true,
        privateStorage: true,
        leastPrivilegeRbac: true,
        logRetention: true,
        noFrontDoorOnLean: true,
        noRetiringRedis: true,
        ...guardrails,
      },
      exceptions: [],
      observability: {
        logsRetentionDays: 30,
        applicationInsights: false,
        alerts: true,
        managedGrafana: false,
      },
    },
    processes: { workers: [], cron: [] },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 25, currency: "USD" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-11-27T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra" },
    dns: { provider: "none", proxied: false, www: false },
    cicd: {
      provider: "github-actions",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      registry: "ghcr",
      branch: "main",
      deployTags: { enabled: false, release: false },
    },
    supplyChain: { sign: false },
  } as unknown as DeployPlan;
}

function makePlanJson(
  resources: Array<{
    address: string;
    type: string;
    values: Record<string, unknown>;
    afterUnknown?: Record<string, unknown>;
  }>,
) {
  return {
    planned_values: {
      root_module: {
        resources: resources.map((r) => ({
          address: r.address,
          type: r.type,
          name: r.address.split(".").pop() ?? "app",
          mode: "managed",
          values: r.values,
        })),
      },
    },
    resource_changes: resources
      .filter((r) => r.afterUnknown !== undefined)
      .map((r) => ({
        address: r.address,
        type: r.type,
        change: { actions: ["create"], after_unknown: r.afterUnknown },
      })),
  };
}

describe("038 Azure SecOps plan policies (T3804)", () => {
  it("passes a clean least-privilege Azure plan", () => {
    const planJson = makePlanJson([
      {
        address: "azurerm_federated_identity_credential.github",
        type: "azurerm_federated_identity_credential",
        values: {
          issuer: "https://token.actions.githubusercontent.com",
          audience: ["api://AzureADTokenExchange"],
          subject: "repo:acme/web:environment:prod",
        },
      },
      {
        address: "azurerm_role_assignment.deploy_rg",
        type: "azurerm_role_assignment",
        values: {
          scope: "/subscriptions/sub-1/resourceGroups/rg-opscrew-acme-prod",
          role_definition_name: "Container Apps Contributor",
        },
      },
      {
        address: "azurerm_postgresql_flexible_server.app",
        type: "azurerm_postgresql_flexible_server",
        values: { public_network_access_enabled: false },
      },
      {
        address: "azurerm_storage_account.app",
        type: "azurerm_storage_account",
        values: {
          allow_nested_items_to_be_public: false,
          public_network_access: "Disabled",
          min_tls_version: "TLS1_2",
          https_traffic_only_enabled: true,
        },
      },
      {
        address: "azurerm_log_analytics_workspace.app",
        type: "azurerm_log_analytics_workspace",
        values: { retention_in_days: 30 },
      },
      {
        address: "azurerm_network_security_group.app",
        type: "azurerm_network_security_group",
        values: {
          security_rule: [
            {
              name: "AllowHttps",
              direction: "Inbound",
              access: "Allow",
              source_address_prefix: "Internet",
              destination_port_range: "443",
            },
          ],
        },
      },
    ]);

    const results = evaluatePlanPolicies(planJson, azurePlan());
    expect(results.length).toBeGreaterThanOrEqual(5);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("takes GitHub's subject with numeric ids, and nothing wider", () => {
    const passes = (subject: string) => {
      const planJson = makePlanJson([
        {
          address: "azurerm_federated_identity_credential.github",
          type: "azurerm_federated_identity_credential",
          values: {
            issuer: "https://token.actions.githubusercontent.com",
            audience: ["api://AzureADTokenExchange"],
            subject,
          },
        },
      ]);
      const results = evaluatePlanPolicies(planJson, azurePlan());
      return results.find((one) => one.policyId === "azure-oidc-strict-sub")?.passed;
    };
    expect(passes("repo:acme@12/web@34:environment:prod")).toBe(true);
    expect(passes("repo:acme@12/web@34:ref:refs/heads/main")).toBe(true);
    for (const subject of [
      "repo:acme@*/web@34:environment:prod",
      "repo:acme@12/*:environment:prod",
      "repo:acme@12/web@34:environment:*",
      "repo:acme@12/web:environment:prod",
      "repo:acme@x/web@34:environment:prod",
      "repo:acme@12/web@34:pull_request",
    ]) {
      expect(passes(subject), subject).toBe(false);
    }
  });

  it("blocks wildcard/unknown OIDC, Owner/sub-Contributor RBAC, retiring Redis, public DB, Key Vault secret in state, missing log retention, and open NSG DB ports", () => {
    const planJson = makePlanJson([
      {
        address: "azurerm_federated_identity_credential.bad_sub",
        type: "azurerm_federated_identity_credential",
        values: {
          issuer: "https://token.actions.githubusercontent.com",
          audience: ["api://AzureADTokenExchange"],
          subject: "repo:acme/*:environment:prod",
        },
      },
      {
        address: "azurerm_federated_identity_credential.unknown_sub",
        type: "azurerm_federated_identity_credential",
        values: {
          issuer: "https://token.actions.githubusercontent.com",
          audience: ["api://AzureADTokenExchange"],
        },
        afterUnknown: { subject: true },
      },
      {
        address: "azurerm_role_assignment.too_broad",
        type: "azurerm_role_assignment",
        values: {
          scope: "/subscriptions/sub-1",
          role_definition_name: "Contributor",
        },
      },
      {
        address: "azurerm_redis_cache.legacy",
        type: "azurerm_redis_cache",
        values: { name: "old-redis" },
      },
      {
        address: "azurerm_postgresql_flexible_server.pub",
        type: "azurerm_postgresql_flexible_server",
        values: { public_network_access_enabled: true },
      },
      {
        address: "azurerm_key_vault_secret.leak",
        type: "azurerm_key_vault_secret",
        values: { name: "DB_PASS", value: "plaintext" },
      },
      {
        address: "azurerm_log_analytics_workspace.no_ret",
        type: "azurerm_log_analytics_workspace",
        values: {},
      },
      {
        address: "azurerm_federated_identity_credential.pr_sub",
        type: "azurerm_federated_identity_credential",
        values: {
          issuer: "https://token.actions.githubusercontent.com",
          audience: ["api://AzureADTokenExchange"],
          subject: "repo:acme/web:pull_request",
        },
      },
      {
        address: "azurerm_role_assignment.owner_guid",
        type: "azurerm_role_assignment",
        values: {
          scope: "/subscriptions/sub-1/resourceGroups/rg-app",
          role_definition_id:
            "/providers/Microsoft.Authorization/roleDefinitions/8e3af657-a8ff-443c-a75c-2fe8c4bcb635",
        },
      },
      {
        address: "azurerm_postgresql_flexible_server.unknown_pub",
        type: "azurerm_postgresql_flexible_server",
        values: {},
        afterUnknown: { public_network_access_enabled: true },
      },
      {
        address: "azurerm_network_security_group.open_db",
        type: "azurerm_network_security_group",
        values: {
          security_rule: [
            {
              name: "BadPg",
              direction: "Inbound",
              access: "Allow",
              source_address_prefix: "Internet",
              destination_port_range: "5432",
            },
          ],
        },
      },
    ]);

    const results = evaluatePlanPolicies(planJson, azurePlan());
    const failedIds = results.filter((r) => !r.passed).map((r) => r.policyId);
    expect(failedIds).toContain("azure-oidc-strict-sub");
    expect(failedIds).toContain("azure-rbac-least-privilege");
    expect(failedIds).toContain("azure-no-retiring-redis");
    expect(failedIds).toContain("azure-db-private");
    expect(failedIds).toContain("azure-no-secret-in-state");
    expect(failedIds).toContain("azure-log-retention");
    expect(failedIds).toContain("azure-nsg-no-open-sensitive-ports");
    expect(results.filter((r) => !r.passed && r.policyId === "azure-oidc-strict-sub")).toHaveLength(
      3,
    );
    expect(
      results.filter((r) => !r.passed && r.policyId === "azure-rbac-least-privilege"),
    ).toHaveLength(2);
    expect(results.filter((r) => !r.passed && r.policyId === "azure-db-private")).toHaveLength(2);
  });

  it("takes a role given by its name, whose id a real plan doesn't know yet (#540)", () => {
    const passed = (values: object, afterUnknown: Record<string, unknown>) =>
      evaluatePlanPolicies(
        makePlanJson([
          {
            address: "azurerm_role_assignment.app",
            type: "azurerm_role_assignment",
            values: { ...values },
            afterUnknown: { id: true, scope: true, ...afterUnknown },
          },
        ]),
        azurePlan(),
      ).find((r) => r.policyId === "azure-rbac-least-privilege")?.passed;
    const id = { role_definition_id: true };
    expect(passed({ role_definition_name: "AcrPull" }, id)).toBe(true);
    expect(passed({ role_definition_name: "Owner" }, id)).toBe(false);
    expect(passed({ role_definition_name: "Contributor" }, id)).toBe(false);
    expect(passed({}, id)).toBe(false);
    expect(passed({}, { role_definition_name: true })).toBe(false);
  });

  it("reads whether a MySQL server is private from the setting MySQL has (#540)", () => {
    const passed = (change: object) =>
      evaluatePlanPolicies(
        makePlanJson([
          {
            address: "azurerm_mysql_flexible_server.app",
            type: "azurerm_mysql_flexible_server",
            values: {},
            ...change,
          },
        ]),
        azurePlan(),
      ).find((r) => r.policyId === "azure-db-private")?.passed;
    expect(passed({ values: { public_network_access: "Disabled" } })).toBe(true);
    expect(passed({ values: { public_network_access: "Enabled" } })).toBe(false);
    expect(passed({ values: {} })).toBe(false);
    expect(passed({ afterUnknown: { public_network_access: true } })).toBe(false);
  });

  const outcome = (
    policyId: string,
    resource: { type: string; values: object; afterUnknown?: Record<string, unknown> },
    guardrails: Record<string, boolean> = {},
  ) =>
    evaluatePlanPolicies(
      makePlanJson([
        { address: "example.app", ...resource, values: resource.values as Record<string, unknown> },
      ]),
      azurePlan(guardrails),
    ).find((r) => r.policyId === policyId)?.passed;

  it("takes only a cache that is closed to the internet, however it is made (#540)", () => {
    const azapi = (properties: unknown, afterUnknown?: Record<string, unknown>) =>
      outcome("azure-cache-private", {
        type: "azapi_resource",
        values: { type: "Microsoft.Cache/redisEnterprise@2025-07-01", body: { properties } },
        ...(afterUnknown === undefined ? {} : { afterUnknown }),
      });
    expect(azapi({ publicNetworkAccess: "Disabled" })).toBe(true);
    expect(azapi({ publicNetworkAccess: "Enabled" })).toBe(false);
    // Azure takes a cache without the setting as open.
    expect(azapi({})).toBe(false);
    expect(azapi(undefined)).toBe(false);
    expect(azapi({}, { body: true })).toBe(false);
    expect(azapi({}, { body: { properties: { publicNetworkAccess: true } } })).toBe(false);

    const managed = (values: object, afterUnknown?: Record<string, unknown>) =>
      outcome("azure-cache-private", {
        type: "azurerm_managed_redis",
        values,
        ...(afterUnknown === undefined ? {} : { afterUnknown }),
      });
    expect(managed({ public_network_access: "Disabled" })).toBe(true);
    expect(managed({ public_network_access: "Enabled" })).toBe(false);
    expect(managed({})).toBe(false);
    expect(managed({}, { public_network_access: true })).toBe(false);
  });

  it("looks at no other resource that azapi makes, but finds the retiring cache there (#540)", () => {
    const made = (type: string) => ({ type: "azapi_resource", values: { type, body: {} } });
    const database = made("Microsoft.Cache/redisEnterprise/databases@2025-07-01");
    expect(outcome("azure-cache-private", database)).toBeUndefined();
    expect(outcome("azure-no-retiring-redis", made("Microsoft.Cache/redis@2024-11-01"))).toBe(
      false,
    );
  });

  it("takes only storage that says it is closed to the internet (#540)", () => {
    const storage = (
      change: object,
      afterUnknown?: Record<string, unknown>,
      guardrails: Record<string, boolean> = {},
    ) =>
      outcome(
        "azure-storage-private-tls",
        {
          type: "azurerm_storage_account",
          values: {
            allow_nested_items_to_be_public: false,
            min_tls_version: "TLS1_2",
            https_traffic_only_enabled: true,
            ...change,
          },
          ...(afterUnknown === undefined ? {} : { afterUnknown }),
        },
        guardrails,
      );
    // A real plan doesn't know the older setting yet.
    const closed = { public_network_access: "Disabled" };
    expect(storage(closed, { public_network_access_enabled: true })).toBe(true);
    expect(storage({ public_network_access_enabled: false })).toBe(true);
    expect(storage({ public_network_access: "Enabled" })).toBe(false);
    expect(storage({ public_network_access: "SecuredByPerimeter" })).toBe(false);
    // Azure opens an account that doesn't say.
    expect(storage({})).toBe(false);
    expect(storage({}, { public_network_access: true })).toBe(false);
    expect(storage(closed, { https_traffic_only_enabled: true })).toBe(false);
    expect(
      storage({ public_network_access: "Enabled" }, undefined, { privateStorage: false }),
    ).toBe(true);
  });
});
