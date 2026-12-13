data "ovh_me" "account" {}

resource "ovh_vps" "this" {
  display_name         = var.app_tag
  ovh_subsidiary       = data.ovh_me.account.ovh_subsidiary
  image_id             = var.image_id
  public_ssh_key       = var.admin_ssh_public_key
  do_not_send_password = true

  plan = [
    {
      duration     = "P1M"
      plan_code    = var.server_type
      pricing_mode = "default"
      configuration = [
        {
          label = "vps_datacenter"
          value = var.location
        },
        {
          label = "vps_os"
          value = var.image
        },
      ]
    },
  ]

  lifecycle {
    ignore_changes = [
      image_id,
      public_ssh_key,
      do_not_send_password,
    ]
  }
}

data "ovh_vps" "this" {
  service_name = ovh_vps.this.service_name
}

locals {
  vps_ipv4 = [for ip in data.ovh_vps.this.ips : ip if !strcontains(ip, ":")]
  vps_ipv6 = [for ip in data.ovh_vps.this.ips : ip if strcontains(ip, ":")]
}
