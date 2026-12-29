import type { PlannedResourceJson } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { definition } from "./definition";
import { linodeServerPool } from "./pool";

describe("linode provider definition", () => {
  it("exposes contract v1 metadata, vendored module files, and SecOps rules/attachment/backup checks", () => {
    expect(definition.contractVersion).toBe(1);
    expect(definition.id).toBe("linode");
    expect(definition.serverPool).toBe(linodeServerPool);
    expect(definition.offering.currency).toBe("USD");
    expect(definition.offering.defaultImage).toBe("linode/ubuntu24.04");
    expect(definition.terraform.connectorFirewall).toBe(false);
    expect(definition.terraform.firewallResourceType).toBe("linode_firewall");
    expect(definition.terraform.module.files["main.tf"]).toContain('resource "linode_instance"');
    expect(definition.terraform.module.files["main.tf"]).toContain('resource "linode_firewall"');
    expect(definition.terraform.module.files["main.tf"]).not.toContain('resource "linode_sshkey"');
    expect(definition.terraform.extraShared).toEqual({
      resources: [],
      sshKeyId: "var.deploy_ssh_public_key",
    });

    const firewall: PlannedResourceJson = {
      address: "module.server.linode_firewall.this",
      type: "linode_firewall",
      name: "this",
      values: {
        inbound_policy: "DROP",
        outbound_policy: "ACCEPT",
        inbound: [
          {
            label: "allow-ssh",
            action: "ACCEPT",
            protocol: "TCP",
            ports: "22",
            ipv4: ["203.0.113.10/32"],
            ipv6: [],
          },
          {
            label: "allow-web",
            action: "ACCEPT",
            protocol: "TCP",
            ports: "80, 443",
            ipv4: ["0.0.0.0/0"],
            ipv6: ["::/0"],
          },
          {
            label: "drop-extra",
            action: "DROP",
            protocol: "TCP",
            ports: "5432",
            ipv4: ["0.0.0.0/0"],
          },
        ],
      },
      unknown: {},
    };
    const server: PlannedResourceJson = {
      address: "module.server.linode_instance.this",
      type: "linode_instance",
      name: "this",
      values: {
        id: 123456,
        firewall_id: 999,
        backups_enabled: true,
        authorized_keys: ["ssh-ed25519 AAAA..."],
      },
      unknown: {},
    };

    const rules = definition.texts.secops.rules(firewall);
    expect(rules).toHaveLength(3);
    expect(rules[0]).toEqual({
      direction: "in",
      protocol: "tcp",
      port: "22",
      source_ips: ["203.0.113.10/32"],
    });
    expect(rules[1]?.port).toBe("80");
    expect(rules[2]?.port).toBe("443");
    expect(definition.texts.secops.attached(server, [firewall], {})).toBe(true);
    expect(definition.texts.secops.sshKeyAttribute).toBe("authorized_keys");
    expect(definition.texts.secops.backups?.(server, [server])).toBe(true);
    expect(
      definition.texts.secops.backups?.(
        { ...server, values: { ...server.values, backups_enabled: false } },
        [server],
      ),
    ).toBe(false);
  });

  it("declares volume pricing and builds volume module arguments", () => {
    expect(definition.offering.volume).toEqual({
      perGbMonth: 0.1,
      pricesAsOf: "2026-12-11T00:00:00.000Z",
      pricingSource: "https://www.linode.com/pricing/",
      billing: "hourly",
    });
    const vol = definition.terraform.volumeModule;
    expect(vol?.name).toBe("linode-volume");
    expect(
      vol?.arguments({
        prefix: "files_",
        server: "files",
        module: "volume_files",
        serverModule: "server_files",
      }),
    ).toMatchInlineSnapshot(`
      [
        [
          "label",
          ""\${var.app_name}-files-volume"",
        ],
        [
          "region",
          "var.files_location",
        ],
        [
          "size_gb",
          "var.files_volume_gb",
        ],
        [
          "linode_id",
          "tonumber(module.server_files.server_id)",
        ],
        [
          "tags",
          "["managed-by:opscrew", "opscrew-app:\${var.app_name}"]",
        ],
      ]
    `);
  });
});
