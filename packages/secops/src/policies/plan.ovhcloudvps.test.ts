import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { blockingPolicyFailures, evaluatePlanPolicies } from "./plan";

function ovhcloudVpsDeployPlan() {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
    app: {
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      env: [],
    },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      created: {
        provider: "ovhcloudvps",
        location: "DE",
        serverType: "vps-2027-model1",
      },
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 4.49, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 4.49, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-12T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra" },
    dns: { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {
      sshAllowedCidrs: ["198.51.100.10/32"],
    },
  });
}

function firewallResource(extraRules: Record<string, unknown>[] = []) {
  return {
    address: "module.server.terraform_data.firewall",
    type: "terraform_data",
    name: "firewall",
    values: {
      input: {
        name: "opscrew-shop",
        server_ids: ["vps-00000001.vps.ovh.net"],
        rules: [
          { protocol: "tcp", ports: ["22"], ipv4: ["198.51.100.10/32"], ipv6: ["::1/128"] },
          { protocol: "tcp", ports: ["80"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
          { protocol: "tcp", ports: ["443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
          { protocol: "udp", ports: ["443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
          ...extraRules,
        ],
      },
    },
  };
}

function makePlanJson(input: {
  vpsValues: Record<string, unknown>;
  existing?: boolean;
  includeFirewall?: boolean;
  extraFirewallRules?: Record<string, unknown>[];
}) {
  const resources: Record<string, unknown>[] = [
    {
      address: "module.server.ovh_vps.this",
      type: "ovh_vps",
      name: "this",
      values: input.vpsValues,
    },
  ];
  if (input.includeFirewall !== false) {
    resources.push(firewallResource(input.extraFirewallRules));
  }
  return {
    planned_values: {
      root_module: {
        child_modules: [{ address: "module.server", resources }],
      },
    },
    resource_changes: [
      {
        address: "module.server.ovh_vps.this",
        type: "ovh_vps",
        change: {
          actions: input.existing ? ["update"] : ["create"],
          before: input.existing ? { service_name: "vps-00000001.vps.ovh.net" } : null,
          after: input.vpsValues,
        },
      },
    ],
  };
}

describe("SecOps plan policies for OVHcloud VPS (Finding 1)", () => {
  it("passes plan 1 (initial order with do_not_send_password=true and terraform_data.firewall) and plan 2 (rebuild with image_id and public_ssh_key)", () => {
    const plan = ovhcloudVpsDeployPlan();

    const plan1 = makePlanJson({
      existing: false,
      vpsValues: {
        display_name: "opscrew-app:shop",
        do_not_send_password: true,
        image_id: null,
        public_ssh_key: null,
      },
    });
    const r1 = evaluatePlanPolicies(plan1, plan);
    expect(blockingPolicyFailures(r1)).toEqual([]);
    expect(r1.find((p) => p.policyId === "firewall-attached")?.passed).toBe(true);
    expect(r1.find((p) => p.policyId === "ssh-keys-set")?.passed).toBe(true);

    const plan2 = makePlanJson({
      existing: true,
      vpsValues: {
        service_name: "vps-00000001.vps.ovh.net",
        display_name: "opscrew-app:shop",
        do_not_send_password: true,
        image_id: "img-ubuntu-2404",
        public_ssh_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey",
      },
    });
    const r2 = evaluatePlanPolicies(plan2, plan);
    expect(blockingPolicyFailures(r2)).toEqual([]);
    expect(r2.find((p) => p.policyId === "firewall-attached")?.passed).toBe(true);
    expect(r2.find((p) => p.policyId === "ssh-keys-set")?.passed).toBe(true);
  });

  it("blocks when terraform_data.firewall is missing, when an existing VPS drops public_ssh_key, or when an admin port is open", () => {
    const plan = ovhcloudVpsDeployPlan();

    const noFirewall = makePlanJson({
      existing: false,
      includeFirewall: false,
      vpsValues: {
        display_name: "opscrew-app:shop",
        do_not_send_password: true,
        image_id: null,
        public_ssh_key: null,
      },
    });
    expect(
      blockingPolicyFailures(evaluatePlanPolicies(noFirewall, plan)).some(
        (p) => p.policyId === "firewall-attached",
      ),
    ).toBe(true);

    const existingWithoutKey = makePlanJson({
      existing: true,
      vpsValues: {
        service_name: "vps-00000001.vps.ovh.net",
        display_name: "opscrew-app:shop",
        do_not_send_password: true,
        image_id: null,
        public_ssh_key: null,
      },
    });
    expect(
      blockingPolicyFailures(evaluatePlanPolicies(existingWithoutKey, plan)).some(
        (p) => p.policyId === "ssh-keys-set",
      ),
    ).toBe(true);

    const openDb = makePlanJson({
      existing: true,
      vpsValues: {
        service_name: "vps-00000001.vps.ovh.net",
        display_name: "opscrew-app:shop",
        do_not_send_password: true,
        image_id: "img-ubuntu-2404",
        public_ssh_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey",
      },
      extraFirewallRules: [{ protocol: "tcp", ports: ["5432"], ipv4: ["0.0.0.0/0"], ipv6: [] }],
    });
    expect(
      blockingPolicyFailures(evaluatePlanPolicies(openDb, plan)).some(
        (p) => p.policyId === "no-open-admin-ports",
      ),
    ).toBe(true);
  });

  it("scopes the keyless order exemption strictly to providers declaring keylessOrderAttribute (L1)", () => {
    const hetznerPlan = DeployPlanSchema.parse({
      schemaVersion: 1,
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
      app: { name: "shop", port: 3000, healthPath: "/api/health", env: [] },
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
        monthly: { amount: 4.5, currency: "EUR" },
        breakdown: [{ item: "server", monthly: { amount: 4.5, currency: "EUR" } }],
        pricesIncludeVat: false,
        source: "static",
        asOf: "2026-12-12T00:00:00.000Z",
      },
      codeChanges: [],
      infra: { engine: "tofu", dir: "opscrew/infra" },
      dns: { provider: "none", proxied: false },
      cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
      security: { sshAllowedCidrs: ["198.51.100.10/32"] },
    });
    const hetznerWithoutKey = {
      planned_values: {
        root_module: {
          child_modules: [
            {
              address: "module.server",
              resources: [
                {
                  address: "module.server.hcloud_server.this",
                  type: "hcloud_server",
                  name: "this",
                  values: { name: "shop", do_not_send_password: true, ssh_keys: [] },
                },
              ],
            },
          ],
        },
      },
      resource_changes: [
        {
          address: "module.server.hcloud_server.this",
          type: "hcloud_server",
          change: { actions: ["create"], before: null, after: { do_not_send_password: true } },
        },
      ],
    };
    expect(
      blockingPolicyFailures(evaluatePlanPolicies(hetznerWithoutKey, hetznerPlan)).some(
        (p) => p.policyId === "ssh-keys-set",
      ),
    ).toBe(true);
  });
});
