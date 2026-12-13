import { describe, expect, it } from "vitest";
import { definition } from "./definition";

describe("ovhcloudvps provider definition", () => {
  it("declares monthly billing, confirm-by-email removal, and ovh_vps module arguments", () => {
    expect(definition.id).toBe("ovhcloudvps");
    expect(definition.displayName).toBe("OVHcloud VPS");
    expect(definition.offering.billing).toEqual({ model: "monthly", setupFee: false });
    expect(definition.offering.removal).toEqual({ kind: "confirm-by-email" });
    expect(definition.terraform.serverResourceType).toBe("ovh_vps");
    expect(definition.terraform.moduleArguments({ prefix: "" })).toEqual([
      ["name", "var.app_name"],
      ["location", "var.location"],
      ["server_type", "var.server_type"],
      ["image", "var.image"],
      ["image_id", "var.created_image_id"],
      ["admin_ssh_public_key", "var.admin_ssh_public_key"],
      ["app_tag", '"opscrew-app:${var.app_name}"'],
    ]);
  });

  it("embeds the ovh_vps Terraform module with P1M, default pricing_mode, SSH key, and image_id", () => {
    const main = definition.terraform.module.files["main.tf"] ?? "";
    expect(main).toContain('resource "ovh_vps" "this"');
    expect(main).toContain('duration     = "P1M"');
    expect(main).toContain('pricing_mode = "default"');
    expect(main).toContain("image_id             = var.image_id");
    expect(main).toContain("public_ssh_key       = var.admin_ssh_public_key");
    expect(main).toContain("do_not_send_password = true");
    expect(main).toContain('data "ovh_me" "account"');
    expect(main).toContain('data "ovh_vps" "this"');
  });
});
