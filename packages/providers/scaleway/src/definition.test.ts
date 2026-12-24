import type { PlannedResourceJson } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { definition } from "./definition";
import { scalewayServerPool } from "./pool";

describe("scaleway provider definition", () => {
  it("exposes contract v1 metadata, keyless vendored module files, and SecOps rules/attachment checks", () => {
    expect(definition.contractVersion).toBe(1);
    expect(definition.id).toBe("scaleway");
    expect(definition.offering.currency).toBe("EUR");
    expect(definition.offering.defaultImage).toBe("ubuntu_noble");
    expect(definition.terraform.connectorFirewall).toBe(false);
    expect(definition.terraform.firewallResourceType).toBe("scaleway_instance_security_group");
    expect(definition.terraform.module.files["main.tf"]).toContain(
      'resource "scaleway_instance_server"',
    );
    expect(definition.terraform.module.files["main.tf"]).toContain(
      'resource "scaleway_instance_security_group"',
    );
    expect(definition.terraform.module.files["main.tf"]).not.toContain(
      'resource "scaleway_iam_ssh_key"',
    );
    expect(definition.terraform.extraShared).toEqual({
      resources: [],
      sshKeyId: "var.deploy_ssh_public_key",
    });

    const securityGroup: PlannedResourceJson = {
      address: "module.server.scaleway_instance_security_group.this",
      type: "scaleway_instance_security_group",
      name: "this",
      values: {
        inbound_default_policy: "drop",
        outbound_default_policy: "accept",
        inbound_rule: [
          { action: "accept", protocol: "TCP", port: 22, ip_range: "203.0.113.10/32" },
          { action: "accept", protocol: "TCP", port: 443, ip_range: "173.245.48.0/20" },
          { action: "drop", protocol: "TCP", port: 5432, ip_range: "0.0.0.0/0" },
        ],
      },
      unknown: {},
    };
    const server: PlannedResourceJson = {
      address: "module.server.scaleway_instance_server.this",
      type: "scaleway_instance_server",
      name: "this",
      values: {
        id: "fr-par-1/11111111-2222-4333-8444-555555555555",
        security_group_id: "fr-par-1/sg-1",
        cloud_init: "#cloud-config\nusers:\n  - name: deploy",
      },
      unknown: {},
    };

    const rules = definition.texts.secops.rules(securityGroup);
    expect(rules).toEqual([
      { direction: "in", protocol: "tcp", port: "22", source_ips: ["203.0.113.10/32"] },
      { direction: "in", protocol: "tcp", port: "443", source_ips: ["173.245.48.0/20"] },
    ]);
    expect(definition.texts.secops.attached(server, [securityGroup], {})).toBe(true);
    expect(definition.texts.secops.sshKeyAttribute).toBe("cloud_init");
  });

  it("has servers on demand, with a key of their own and the project it is for", () => {
    expect(definition.serverPool).toBe(scalewayServerPool);
    expect(definition.offering.billing).toMatchObject({ counts: "started-hour" });
    expect(declaration.controllerToken.envVars).toEqual([
      "OPSCREW_CONTROLLER_SCW_SECRET_KEY",
      "OPSCREW_CONTROLLER_SCW_PROJECT_ID",
    ]);
    expect(declaration.controllerToken.setup).toContain("InstancesFullAccess on that project");
  });

  it("declares volume pricing, builds volume module arguments, and passes volume_ids to the server module", () => {
    expect(definition.offering.volume).toEqual({
      perGbMonth: 0.0949,
      pricesAsOf: "2026-12-12T00:00:00.000Z",
      pricingSource: "https://www.scaleway.com/en/pricing/storage/",
      billing: "hourly",
    });
    const vol = definition.terraform.volumeModule;
    expect(vol?.name).toBe("scaleway-volume");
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
          "name",
          ""\${var.app_name}-files-volume"",
        ],
        [
          "zone",
          "var.files_location",
        ],
        [
          "size_gb",
          "var.files_volume_gb",
        ],
        [
          "tags",
          "["managed-by:opscrew", "opscrew-app:\${var.app_name}"]",
        ],
      ]
    `);
    expect(
      definition.terraform.moduleArguments({
        prefix: "files_",
        extra: "files",
        volumeIds: "[module.volume_files.volume_id]",
      }),
    ).toContainEqual(["volume_ids", "[module.volume_files.volume_id]"]);
  });
});
