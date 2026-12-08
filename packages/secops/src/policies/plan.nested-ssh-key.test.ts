import { DeployPlanSchema } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { evaluatePlanPolicies } from "./index";

/** A provider whose server takes its key in a nested block (ADR 0029 D15's VM: its cloud-init drive). */
const nested = CLOUD_PROVIDERS.find(
  ({ id, texts }) => setsUpByHostPlan(id) && texts.secops.sshKeyAttribute?.includes(".") === true,
);

const plan = DeployPlanSchema.parse({
  schemaVersion: 1,
  createdAt: "2026-12-08T12:00:00.000Z",
  updatedAt: "2026-12-08T12:00:00.000Z",
  app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
  target: {
    provider: "hetzner",
    mode: "vps-compose",
    location: "nbg1",
    serverType: "cx23",
    backups: false,
  },
  services: [],
  externalServices: [],
  cost: {
    monthly: { amount: 7.59, currency: "EUR" },
    breakdown: [{ item: "server", monthly: { amount: 7.59, currency: "EUR" } }],
    pricesIncludeVat: false,
    source: "static",
    asOf: "2026-12-08T00:00:00.000Z",
  },
  codeChanges: [],
  infra: {},
  dns: { provider: "none", proxied: false },
  cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
  security: {},
});

/** `path`'s segments as Terraform's plan JSON writes nested blocks: each block a list of one. */
function nestedValue(path: readonly string[], leaf: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return leaf;
  return rest.length === 0 ? { [head]: leaf } : { [head]: [nestedValue(rest, leaf)] };
}

/** A plan JSON with the provider's server, its values and what is known only after apply. */
function planJson(values: unknown, afterUnknown: unknown = {}) {
  const [type = "", name = "this"] = (nested?.terraform.serverResourceType ?? "").split(".");
  const address = `module.server.${type}.${name}`;
  return {
    planned_values: {
      root_module: {
        child_modules: [{ resources: [{ address, mode: "managed", type, name, values }] }],
      },
    },
    resource_changes: [{ address, change: { after_unknown: afterUnknown } }],
  };
}

function sshCheck(json: unknown) {
  return evaluatePlanPolicies(json, plan).find((r) => r.policyId === "ssh-keys-set");
}

describe("the SSH key check reads a key in a nested block", () => {
  const path = nested?.texts.secops.sshKeyAttribute?.split(".") ?? [];

  it("has a provider whose key is in a nested block", () => {
    expect(nested).toBeDefined();
    expect(path.length).toBeGreaterThan(1);
  });

  it("passes for the planned server with its key in the block", () => {
    const values = { name: "shop", ...(nestedValue(path, ["ssh-ed25519 AAAA admin"]) as object) };
    expect(sshCheck(planJson(values))?.passed).toBe(true);
  });

  it("passes when the key is only known after apply", () => {
    const values = { name: "shop", ...(nestedValue(path, []) as object) };
    expect(sshCheck(planJson(values, nestedValue(path, true)))?.passed).toBe(true);
  });

  it("fails without a key, and without the block", () => {
    const empty = { name: "shop", ...(nestedValue(path, []) as object) };
    expect(sshCheck(planJson(empty))?.passed).toBe(false);
    expect(sshCheck(planJson({ name: "shop" }))?.passed).toBe(false);
    const [block = ""] = path;
    expect(sshCheck(planJson({ name: "shop", [block]: [] }))?.passed).toBe(false);
  });
});
