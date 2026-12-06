import { describe, expect, it } from "vitest";
import { POOL_WG_FIRST_OCTET, poolStaticMeshPeers, renderPoolInfraRoot } from "./pool";

describe("on-demand autoscaling cloud pool IaC root (ADR 0042 v2, #194)", () => {
  it("assigns deterministic static WireGuard mesh peers starting at 10.88.0.50", () => {
    const peers = poolStaticMeshPeers("shop", ["web-2", "web-3"]);
    expect(peers).toEqual([
      { copy: "web-2", serverName: "shop-web-2", wgIp: `10.88.0.${POOL_WG_FIRST_OCTET}` },
      { copy: "web-3", serverName: "shop-web-3", wgIp: `10.88.0.${POOL_WG_FIRST_OCTET + 1}` },
    ]);
    expect(() => poolStaticMeshPeers("shop", ["web-2", "web-2"])).toThrow(/Duplicate/);
    expect(() => poolStaticMeshPeers("shop", ["../evil"])).toThrow(/Invalid pool copy name/);
  });

  it("renders a self-contained encrypted OpenTofu pool root with static WireGuard cloud-init and zero secrets", () => {
    const files = renderPoolInfraRoot({
      app: "shop",
      environment: "prod",
      provider: "hetzner",
      location: "nbg1",
      serverType: "cpx22",
      statelessCopies: ["web-2", "web-3"],
      primaryWgIp: "10.88.0.1",
    });

    const byPath = new Map(files.map((f) => [f.path, f.content]));
    expect([...byPath.keys()].sort()).toEqual([
      "cloud-init.yaml.tftpl",
      "main.tf",
      "outputs.tf",
      "variables.tf",
      "versions.tf",
    ]);

    const versions = byPath.get("versions.tf") ?? "";
    expect(versions).toContain('required_version = ">= 1.7.0"');
    expect(versions).toContain('key_provider "pbkdf2" "pool"');
    expect(versions).toContain("enforced = true");
    expect(versions).toContain("var.state_passphrase");

    const vars = byPath.get("variables.tf") ?? "";
    expect(vars).toContain('variable "active_copies"');
    expect(vars).toContain('["web-2","web-3"]');
    expect(vars).toContain("sensitive   = true");

    const main = byPath.get("main.tf") ?? "";
    expect(main).toContain('"managed-by"   = "opscrew"');
    expect(main).toContain('"opscrew-pool" = "shop"');
    expect(main).toContain("for_each = var.active_copies");
    expect(main).toContain('resource "hcloud_server" "copy"');

    const cloudInit = byPath.get("cloud-init.yaml.tftpl") ?? "";
    expect(cloudInit).toContain('restrict,command="/usr/local/sbin/opscrew-copy-control');
    expect(cloudInit).toContain("/etc/wireguard/wg0.conf");
    expect(cloudInit).toContain("wg-quick@wg0");
  });

  it("refuses providers that do not declare controllerToken", () => {
    expect(() =>
      renderPoolInfraRoot({
        app: "shop",
        environment: "prod",
        provider: "contabo",
        location: "EU",
        serverType: "vds-s",
        statelessCopies: ["web-2"],
        primaryWgIp: "10.88.0.1",
      }),
    ).toThrow(/controllerToken/);
  });
});
