import type { PlannedResourceJson } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { definition } from "./definition";

describe("vultr provider definition", () => {
  it("exposes contract v1 metadata, vendored module files, and SecOps rules/attachment/backup checks", () => {
    expect(definition.contractVersion).toBe(1);
    expect(definition.id).toBe("vultr");
    expect(definition.offering.currency).toBe("USD");
    expect(definition.offering.defaultImage).toBe("2284");
    expect(definition.terraform.connectorFirewall).toBe(true);
    expect(definition.terraform.firewallResourceType).toBe("terraform_data.firewall");
    expect(definition.terraform.module.files["main.tf"]).toContain('resource "vultr_instance"');
    expect(definition.terraform.module.files["cloud-init.yaml.tftpl"]).toBeUndefined();

    const firewall: PlannedResourceJson = {
      address: "module.server.terraform_data.firewall",
      type: "terraform_data",
      name: "firewall",
      values: {
        input: {
          name: "shop-firewall",
          description: "shop-firewall",
          server_ids: ["11111111-2222-4333-8444-555555555555"],
          rules: [
            { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
            { protocol: "tcp", ports: ["80", "443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
          ],
        },
      },
      unknown: {},
    };
    const server: PlannedResourceJson = {
      address: "module.server.vultr_instance.this",
      type: "vultr_instance",
      name: "this",
      values: {
        id: "11111111-2222-4333-8444-555555555555",
        backups: "enabled",
        ssh_key_ids: ["key-1"],
      },
      unknown: {},
    };

    const rules = definition.texts.secops.rules(firewall);
    expect(rules).toHaveLength(3);
    expect(rules[0]).toMatchObject({
      direction: "in",
      protocol: "tcp",
      port: "22",
      source_ips: ["203.0.113.10/32"],
    });
    expect(definition.texts.secops.attached(server, [firewall], {})).toBe(true);
    expect(definition.texts.secops.sshKeyAttribute).toBe("ssh_key_ids");
    expect(definition.texts.secops.backups?.(server, [server])).toBe(true);
    expect(
      definition.texts.secops.backups?.(
        { ...server, values: { ...server.values, backups: "disabled" } },
        [server],
      ),
    ).toBe(false);
  });

  it("declares volume pricing and builds volume module arguments", () => {
    expect(definition.offering.volume).toEqual({
      perGbMonth: 0.1,
      pricesAsOf: "2026-12-12T00:00:00.000Z",
      pricingSource: "https://www.vultr.com/products/block-storage/",
      billing: "hourly",
    });
    const vol = definition.terraform.volumeModule;
    expect(vol?.name).toBe("vultr-volume");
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
          "instance_id",
          "module.server_files.server_id",
        ],
      ]
    `);
  });
});
