import type { PlannedResourceJson } from "@opscrew/contracts";
import { Redactor } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { definition } from "./definition";
import { PROXMOX_LOCATION, PROXMOX_SIZE_LADDER } from "./sizes";
import { PROXMOX_ENV } from "./tls";

const REGIONS = ["eu-central", "eu-north", "us-east", "us-west", "ap-southeast"];

/** The planned VM, its key in the cloud-init drive's nested block as the plan JSON holds it. */
const vm: PlannedResourceJson = {
  address: "module.server.proxmox_virtual_environment_vm.this",
  type: "proxmox_virtual_environment_vm",
  name: "this",
  values: {
    name: "shop",
    initialization: [{ user_account: [{ username: "ubuntu", keys: ["ssh-ed25519 AAAA admin"] }] }],
  },
  unknown: { vm_id: true },
};

/** The module's wanted VM firewall, with the loopback sentinel of a family with no network. */
const firewall: PlannedResourceJson = {
  address: "module.server.terraform_data.firewall",
  type: "terraform_data",
  name: "firewall",
  values: {
    input: {
      name: "opscrew-shop",
      description: "OpsCrew's firewall of shop.",
      rules: [
        { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
        { protocol: "tcp", ports: ["80"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
        { protocol: "icmp", ports: [], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
      ],
    },
  },
  unknown: { input: { server_ids: true } },
};

describe("the Proxmox VE declaration (FR-7402, FR-7403)", () => {
  it("is a host-plan provider at order 120 that starts from OpsCrew's template", () => {
    expect(declaration).toMatchObject({
      id: "proxmox",
      order: 120,
      defaultImage: "opscrew-ubuntu-2404",
      serverSetup: "host-plan",
      credentials: { envPrefixes: ["PROXMOX"] },
      agentPolicy: { commands: ["qm", "pvesh", "pveum"] },
    });
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
  });

  it("redacts the whole token, its secret included, with a sample its pattern matches", () => {
    const [rule] = definition.credentials.tokenRules;
    expect(definition.credentials.tokenRules).toHaveLength(1);
    expect(rule?.id).toBe(declaration.credentials.redaction[0]?.id);
    const token = fakeToken(rule?.sample ?? "");
    const matches = [...`PROXMOX_VE_API_TOKEN=${token}`.matchAll(rule?.pattern ?? /(?!)/g)];
    expect(matches).toHaveLength(1);
    expect(matches[0]?.[0]).toBe(token);
    expect([..."opscrew@pve!opscrew=not-a-uuid".matchAll(rule?.pattern ?? /(?!)/g)]).toEqual([]);
  });

  it("needs both the endpoint and the token", () => {
    expect(definition.credentials).toMatchObject({
      envVars: [PROXMOX_ENV.endpoint, PROXMOX_ENV.apiToken],
      mode: "all",
      envPrefixes: ["PROXMOX"],
    });
    for (const name of definition.credentials.envVars) {
      expect(definition.credentials.labels[name]).toBeTruthy();
    }
  });
});

describe("the Proxmox VE definition (plan: What the contract already expresses)", () => {
  it("offers its sizes on one location, the node, with no coordinates", () => {
    for (const region of REGIONS) {
      expect(definition.regions.locations[region]).toEqual([PROXMOX_LOCATION]);
    }
    expect(Object.keys(definition.regions.locations).sort()).toEqual([...REGIONS].sort());
    expect(definition.regions.locationNames[PROXMOX_LOCATION]).toMatch(/template/);
    expect(definition.regions.coordinates).toEqual({});
  });

  it("has no price, resizes in place, keeps snapshots with the VM and deletes it", () => {
    expect(definition.offering).toMatchObject({
      currency: "EUR",
      billing: { model: "monthly", setupFee: false },
      backupPercent: 0,
      providerBackups: false,
      backupsOutliveServer: false,
      snapshots: { kind: "included" },
      serverSnapshotsOutliveServer: false,
      deleteProtection: false,
      resize: true,
      removal: { kind: "delete" },
    });
    expect(definition.texts.resizeOffline).toMatch(/offline/);
    expect(definition.texts.destroy.snapshotBilling).toMatch(/no price/i);
    expect(definition.texts.destroy.snapshotBilled).toMatch(/no price/i);
  });

  it("samples a rung of the ladder at no price, with snapshot ids of the connector", async () => {
    const { samples } = definition;
    expect(samples.location).toBe(PROXMOX_LOCATION);
    expect(PROXMOX_SIZE_LADDER.map((rung) => rung.id)).toContain(samples.serverType);
    expect(samples.monthly).toBe(0);
    expect(samples.snapshotId).toMatch(/^\d+:opscrew-[A-Za-z0-9_-]+$/);
    const offers = await definition.connector({ env: {} }).catalog().listOffers(samples.location);
    expect(offers.find((offer) => offer.id === samples.serverType)?.monthly).toEqual({
      amount: 0,
      currency: "EUR",
    });
  });

  it("creates the VM with bpg/proxmox, deletes it through the plan and has no first boot", () => {
    const { terraform } = definition;
    expect(terraform.provider).toEqual({
      name: "proxmox",
      source: "bpg/proxmox",
      version: "= 0.125.1",
    });
    expect(terraform).toMatchObject({
      serverResourceType: "proxmox_virtual_environment_vm",
      firewallResourceType: "terraform_data.firewall",
      connectorFirewall: true,
      connectorBackups: false,
      connectorRemoval: false,
      deleteProtectionVariable: false,
      lifecycleIgnored: ["initialization", "clone"],
      extraShared: { resources: [], sshKeyId: "var.deploy_ssh_public_key" },
    });
    expect(terraform.firstBoot).toBeUndefined();
    expect(terraform.builtinOnly).toBeUndefined();
    expect(terraform.rootVariables).toBeUndefined();
    expect(Object.keys(terraform.module.files).sort()).toEqual([
      "main.tf",
      "outputs.tf",
      "variables.tf",
      "versions.tf",
    ]);
    expect(terraform.module.files["main.tf"]).not.toContain("templatefile(");
  });

  it("passes the created server's size, image, address and admin key to the module (design 5)", () => {
    expect(Object.fromEntries(definition.terraform.moduleArguments({ prefix: "" }))).toEqual({
      name: "var.app_name",
      server_type: "var.server_type",
      image: "var.image",
      address: "var.created_address",
      gateway: "var.created_gateway",
      admin_ssh_public_key: "var.admin_ssh_public_key",
      deploy_ssh_public_key: "var.deploy_ssh_public_key",
      ssh_allowed_cidrs: "var.ssh_allowed_cidrs",
      http_allowed_cidrs: "var.http_allowed_cidrs",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
      app_tag: '"opscrew-app-${var.app_name}"',
    });
  });

  it("says the VM firewall works only with the datacenter firewall on (design 6)", () => {
    expect(definition.texts.secops.attachedText).toMatch(/datacenter firewall/);
    expect(definition.texts.secops.attachedText).toMatch(/host plan/);
    expect(definition.texts.runbook.cloudFirewall).toMatch(/datacenter firewall/);
  });

  it("has no servers, and asks for both variables, without credentials", async () => {
    const connector = definition.connector({ env: {}, redactor: new Redactor() });
    expect(connector.configured).toBe(false);
    expect(connector.servers).toBeUndefined();
    const check = await connector.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain(PROXMOX_ENV.endpoint);
    expect(check.message).toContain(PROXMOX_ENV.apiToken);
  });
});

describe("the Proxmox VE SecOps checks", () => {
  it("reads the VM firewall's rules, sentinels kept as sources that open nothing", () => {
    expect(definition.texts.secops.rules(firewall)).toEqual([
      { direction: "in", protocol: "tcp", port: "22", source_ips: ["203.0.113.10/32", "::1/128"] },
      { direction: "in", protocol: "tcp", port: "80", source_ips: ["0.0.0.0/0", "::/0"] },
      { direction: "in", protocol: "icmp", port: "", source_ips: ["0.0.0.0/0", "::/0"] },
    ]);
  });

  it("finds the VM firewall of the VM's own module, by id once it is known", () => {
    const { attached } = definition.texts.secops;
    expect(attached(vm, [firewall], {})).toBe(true);
    expect(attached(vm, [], {})).toBe(false);
    const other = { ...firewall, address: "module.server_db.terraform_data.firewall" };
    expect(attached(vm, [other], {})).toBe(false);
    const known = { ...vm, values: { ...vm.values, vm_id: 101 }, unknown: {} };
    const listing = {
      ...other,
      values: { input: { ...(firewall.values.input as object), server_ids: ["101"] } },
    };
    expect(attached(known, [listing], {})).toBe(true);
  });

  it("names the VM's key in its cloud-init drive", () => {
    expect(definition.texts.secops.noun).toBe("VM");
    expect(definition.texts.secops.sshKeyAttribute).toBe("initialization.user_account.keys");
  });
});
