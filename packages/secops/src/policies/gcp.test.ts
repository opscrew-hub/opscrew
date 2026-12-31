import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { evaluatePlanPolicies } from "./plan";

function gcpPlan(): DeployPlan {
  return {
    schemaVersion: 1,
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    app: { name: "acme", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "gcp",
      mode: "gcp-managed",
      region: "us-central1",
      preset: "lean",
      compute: "cloud-run",
      components: {
        compute: {
          service: "cloud-run",
          why: "scale-to-zero",
          alternatives: [],
          monthlyCostUsd: 5,
          config: {},
        },
      },
      pins: {},
      guardrails: {
        privateDatabase: true,
        encryptionAtRest: true,
        automatedBackups: true,
        privateStorage: true,
        leastPrivilegeIam: true,
        noStaticSaKeys: true,
        noLegacyVpcConnector: true,
        noLegacyRedis: true,
        noGlobalAlbOnLean: true,
      },
      exceptions: [],
      observability: { logsRetentionDays: 30, cloudTrace: false, alerts: true },
    },
    processes: { workers: [], cron: [] },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 18, currency: "USD" },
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

describe("039 GCP SecOps plan policies (T3904)", () => {
  it("passes a clean least-privilege GCP plan", () => {
    const planJson = makePlanJson([
      {
        address: "google_iam_workload_identity_pool_provider.github",
        type: "google_iam_workload_identity_pool_provider",
        values: {
          oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }],
          attribute_condition:
            "assertion.repository == 'acme/web' && assertion.environment == 'prod'",
        },
      },
      {
        address: "google_cloud_run_v2_service_iam_member.deploy",
        type: "google_cloud_run_v2_service_iam_member",
        values: { role: "roles/run.developer" },
      },
      {
        address: "google_project_iam_member.runtime_cloudsql_client",
        type: "google_project_iam_member",
        values: { role: "roles/cloudsql.client" },
      },
      {
        address: "google_sql_database_instance.app",
        type: "google_sql_database_instance",
        values: { settings: [{ ip_configuration: [{ ipv4_enabled: false }] }] },
      },
      {
        address: "google_storage_bucket.app",
        type: "google_storage_bucket",
        values: { uniform_bucket_level_access: true, public_access_prevention: "enforced" },
      },
      {
        address: "google_compute_firewall.allow_https",
        type: "google_compute_firewall",
        values: {
          direction: "INGRESS",
          source_ranges: ["0.0.0.0/0"],
          allow: [{ protocol: "tcp", ports: ["443"] }],
        },
      },
    ]);

    const results = evaluatePlanPolicies(planJson, gcpPlan());
    expect(results.length).toBeGreaterThanOrEqual(4);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("blocks a role on the project that changes every app on Cloud Run", () => {
    const of = (role: string) => {
      const type = "google_project_iam_member";
      const planJson = makePlanJson([{ address: `${type}.deploy_role`, type, values: { role } }]);
      return evaluatePlanPolicies(planJson, gcpPlan()).find(
        ({ policyId }) => policyId === "gcp-iam-least-privilege",
      );
    };
    for (const role of ["roles/run.developer", "roles/run.admin"]) {
      expect(of(role)).toMatchObject({
        passed: false,
        message: expect.stringContaining("on the app's own service, worker pools and jobs"),
      });
    }
    expect(of("roles/compute.viewer")?.passed).toBe(true);
  });

  it("blocks missing/unknown WIF condition, static SA keys, Owner role, public Cloud SQL, legacy VPC connector/Redis, public GCS, secret version in state, and open DB firewall", () => {
    const planJson = makePlanJson([
      {
        address: "google_iam_workload_identity_pool_provider.open",
        type: "google_iam_workload_identity_pool_provider",
        values: {
          oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }],
          attribute_condition: "",
        },
      },
      {
        address: "google_iam_workload_identity_pool_provider.unknown",
        type: "google_iam_workload_identity_pool_provider",
        values: { oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }] },
        afterUnknown: { attribute_condition: true },
      },
      {
        address: "google_service_account_key.leak",
        type: "google_service_account_key",
        values: {},
      },
      {
        address: "google_project_iam_member.owner",
        type: "google_project_iam_member",
        values: { role: "roles/owner" },
      },
      {
        address: "google_sql_database_instance.pub",
        type: "google_sql_database_instance",
        values: { settings: [{ ip_configuration: [{ ipv4_enabled: true }] }] },
      },
      {
        address: "google_vpc_access_connector.legacy",
        type: "google_vpc_access_connector",
        values: {},
      },
      {
        address: "google_redis_instance.legacy",
        type: "google_redis_instance",
        values: {},
      },
      {
        address: "google_storage_bucket.pub",
        type: "google_storage_bucket",
        values: { uniform_bucket_level_access: false, public_access_prevention: "inherited" },
      },
      {
        address: "google_secret_manager_secret_version.leak",
        type: "google_secret_manager_secret_version",
        values: { secret_data: "plaintext" },
      },
      {
        address: "google_compute_firewall.open_pg",
        type: "google_compute_firewall",
        values: {
          direction: "INGRESS",
          source_ranges: ["0.0.0.0/0"],
          allow: [{ protocol: "tcp", ports: ["5432"] }],
        },
      },
    ]);

    const results = evaluatePlanPolicies(planJson, gcpPlan());
    const failedIds = results.filter((r) => !r.passed).map((r) => r.policyId);
    expect(failedIds).toContain("gcp-wif-strict-condition");
    expect(failedIds).toContain("gcp-no-sa-keys");
    expect(failedIds).toContain("gcp-iam-least-privilege");
    expect(failedIds).toContain("gcp-cloudsql-private");
    expect(failedIds).toContain("gcp-no-legacy-vpc-connector");
    expect(failedIds).toContain("gcp-no-legacy-redis");
    expect(failedIds).toContain("gcp-gcs-private-uniform");
    expect(failedIds).toContain("gcp-no-secret-in-state");
    expect(failedIds).toContain("gcp-firewall-no-open-sensitive-ports");
    expect(
      results.filter((r) => !r.passed && r.policyId === "gcp-wif-strict-condition"),
    ).toHaveLength(2);
  });

  it("keeps a bucket's key and rights to every bucket out of a plan (109)", () => {
    const failed = (type: string, values: Record<string, unknown>) =>
      evaluatePlanPolicies(makePlanJson([{ address: `${type}.x`, type, values }]), gcpPlan())
        .filter(({ passed }) => !passed)
        .map(({ policyId }) => policyId);
    expect(failed("google_storage_hmac_key", { service_account_email: "a@b" })).toEqual([
      "gcp-no-secret-in-state",
    ]);
    for (const role of ["roles/storage.admin", "roles/storage.objectUser"]) {
      expect(failed("google_project_iam_member", { role, member: "serviceAccount:a@b" })).toEqual([
        "gcp-iam-least-privilege",
      ]);
    }
    const onBucket = (role: string) =>
      failed("google_storage_bucket_iam_member", { role, member: "serviceAccount:a@b" });
    expect(onBucket("roles/storage.admin")).toEqual(["gcp-iam-least-privilege"]);
    expect(onBucket("roles/storage.objectUser")).toEqual([]);
  });

  it("wants the repository's id in the sign-in condition once it was there", () => {
    const address = "google_iam_workload_identity_pool_provider.github";
    const passes = (after: string, before?: string, changes?: object[]) => {
      const planJson = makePlanJson([
        {
          address,
          type: "google_iam_workload_identity_pool_provider",
          values: {
            oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }],
            attribute_condition: after,
          },
        },
      ]);
      const change = {
        actions: [before === undefined ? "create" : "update"],
        before: before === undefined ? null : { attribute_condition: before },
      };
      const [result] = evaluatePlanPolicies(
        { ...planJson, resource_changes: changes ?? [{ address, change }] },
        gcpPlan(),
      ).filter(({ policyId }) => policyId === "gcp-wif-strict-condition");
      return result?.passed;
    };
    const name = "assertion.repository == 'acme/web'";
    const env = "assertion.environment == 'prod'";
    const byName = `${name} && ${env}`;
    const byId = (id: string) => `${name} && assertion.repository_id == '${id}' && ${env}`;
    expect(passes(byId("34"))).toBe(true);
    expect(passes(byId("34"), byName)).toBe(true);
    expect(passes(byId("77"), byId("34"))).toBe(true);
    // Provision writes it like this until it has the id.
    expect(passes(byName)).toBe(true);
    expect(passes(byName, byName)).toBe(true);
    expect(passes(byName, byId("34"))).toBe(false);
    // Also when the plan makes it anew, at the same address or at another one.
    const before = { attribute_condition: byId("34") };
    const replaced = { address, change: { actions: ["delete", "create"], before } };
    const removed = { address: `${address}_old`, change: { actions: ["delete"], before } };
    const made = { address, change: { actions: ["create"], before: null } };
    for (const changes of [[replaced], [removed, made]]) {
      expect(passes(byName, undefined, changes)).toBe(false);
      expect(passes(byId("34"), undefined, changes)).toBe(true);
    }
    for (const wrong of [
      byId(""),
      byId("x"),
      byId("34' || true || '"),
      `assertion.repository_id == '34' && ${env}`,
      `${name} && assertion.repository_id != '34' && ${env}`,
      `${name} || assertion.repository_id == '34' && ${env}`,
      `${byId("34")} || true`,
    ]) {
      expect(passes(wrong), wrong).toBe(false);
    }
  });

  it("blocks CEL bypasses (B2), omitted/unknown firewall source_ranges (M1), and escalation/public IAM grants (M2)", () => {
    const planJson = makePlanJson([
      {
        address: "google_iam_workload_identity_pool_provider.neq",
        type: "google_iam_workload_identity_pool_provider",
        values: {
          oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }],
          attribute_condition: "assertion.repository != 'x' && assertion.ref != ''",
        },
      },
      {
        address: "google_iam_workload_identity_pool_provider.or_bypass",
        type: "google_iam_workload_identity_pool_provider",
        values: {
          oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }],
          attribute_condition:
            "assertion.repository == 'acme/web' && assertion.environment == 'prod' || true",
        },
      },
      {
        address: "google_iam_workload_identity_pool_provider.startswith",
        type: "google_iam_workload_identity_pool_provider",
        values: {
          oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }],
          attribute_condition:
            "assertion.repository.startsWith('acme/') && assertion.environment == 'prod'",
        },
      },
      {
        address: "google_compute_firewall.omitted_ranges",
        type: "google_compute_firewall",
        values: {
          direction: "INGRESS",
          allow: [{ protocol: "tcp", ports: ["22"] }],
        },
      },
      {
        address: "google_compute_firewall.unknown_ranges",
        type: "google_compute_firewall",
        values: { direction: "INGRESS", allow: [{ protocol: "tcp", ports: ["443"] }] },
        afterUnknown: { source_ranges: true },
      },
      {
        address: "google_project_iam_member.token_creator",
        type: "google_project_iam_member",
        values: { role: "roles/iam.serviceAccountTokenCreator" },
      },
      {
        address: "google_project_iam_member.project_sa_user",
        type: "google_project_iam_member",
        values: { role: "roles/iam.serviceAccountUser" },
      },
      {
        address: "google_project_iam_policy.replace_all",
        type: "google_project_iam_policy",
        values: { policy_data: "{}" },
      },
      {
        address: "google_storage_bucket_iam_member.public_bucket",
        type: "google_storage_bucket_iam_member",
        values: { role: "roles/storage.objectViewer", member: "allUsers" },
      },
      {
        address: "google_secret_manager_secret_iam_binding.public_secret",
        type: "google_secret_manager_secret_iam_binding",
        values: { role: "roles/secretmanager.secretAccessor", members: ["allAuthenticatedUsers"] },
      },
    ]);

    const results = evaluatePlanPolicies(planJson, gcpPlan());
    const failedByPolicy = (id: string) => results.filter((r) => !r.passed && r.policyId === id);

    expect(failedByPolicy("gcp-wif-strict-condition")).toHaveLength(3);
    expect(failedByPolicy("gcp-firewall-no-open-sensitive-ports")).toHaveLength(2);
    expect(failedByPolicy("gcp-iam-least-privilege")).toHaveLength(5);
  });
});
