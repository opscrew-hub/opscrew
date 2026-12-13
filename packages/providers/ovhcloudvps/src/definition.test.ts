import { describe, expect, it } from "vitest";
import { definition } from "./definition";

describe("ovhcloudvps provider definition", () => {
  it("declares monthly billing, confirm-by-email removal, terraform_data.firewall, and ovh_vps module arguments", () => {
    expect(definition.id).toBe("ovhcloudvps");
    expect(definition.displayName).toBe("OVHcloud VPS");
    expect(definition.offering.billing).toEqual({ model: "monthly", setupFee: false });
    expect(definition.offering.removal).toEqual({ kind: "confirm-by-email" });
    expect(definition.terraform.serverResourceType).toBe("ovh_vps");
    expect(definition.terraform.firewallResourceType).toBe("terraform_data.firewall");
    expect(definition.texts.secops.firewallCheck).toBeUndefined();
    expect(definition.terraform.lifecycleIgnored).toEqual(["do_not_send_password"]);
    expect(definition.terraform.moduleArguments({ prefix: "" })).toEqual([
      ["name", "var.app_name"],
      ["location", "var.location"],
      ["server_type", "var.server_type"],
      ["image", "var.image"],
      ["image_id", "var.created_image_id"],
      ["admin_ssh_public_key", "var.admin_ssh_public_key"],
      ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
      ["http_allowed_cidrs", "var.http_allowed_cidrs"],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
      ["app_tag", '"opscrew-app:${var.app_name}"'],
    ]);
  });

  it("embeds the ovh_vps Terraform module with two-plan order and terraform_data.firewall", () => {
    const main = definition.terraform.module.files["main.tf"] ?? "";
    const vars = definition.terraform.module.files["variables.tf"] ?? "";
    expect(vars).toContain('variable "name"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
    expect(main).toContain('name        = "opscrew-${var.name}"');
    expect(main).toContain('resource "ovh_vps" "this"');
    expect(main).toContain('duration     = "P1M"');
    expect(main).toContain('pricing_mode = "default"');
    expect(main).toContain("image_id             = local.has_rebuild_image ? var.image_id : null");
    expect(main).toContain(
      'public_ssh_key       = local.has_rebuild_image && var.admin_ssh_public_key != "" ? var.admin_ssh_public_key : null',
    );
    expect(main).toContain("do_not_send_password = true");
    expect(main).toContain('resource "terraform_data" "firewall"');
    expect(main).toContain('data "ovh_me" "account"');
    expect(main).toContain('data "ovh_vps" "this"');
  });
});
