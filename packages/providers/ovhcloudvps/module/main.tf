data "ovh_me" "account" {}

locals {
  has_rebuild_image = var.image_id != ""

  # A firewall rule records its IPv4 and IPv6 sources apart. A family with no network gets a
  # loopback sentinel (127.0.0.1/32 or ::1/128) so no unintended open rule is ever recorded.
  ssh_ipv4  = coalescelist([for cidr in var.ssh_allowed_cidrs : cidr if !strcontains(cidr, ":")], ["127.0.0.1/32"])
  ssh_ipv6  = coalescelist([for cidr in var.ssh_allowed_cidrs : cidr if strcontains(cidr, ":")], ["::1/128"])
  http_ipv4 = coalescelist([for cidr in var.http_allowed_cidrs : cidr if !strcontains(cidr, ":")], ["127.0.0.1/32"])
  http_ipv6 = coalescelist([for cidr in var.http_allowed_cidrs : cidr if strcontains(cidr, ":")], ["::1/128"])
  web_rules = [
    { protocol = "tcp", port = "80" },
    { protocol = "tcp", port = "443" },
    { protocol = "udp", port = "443" },
  ]
}

resource "ovh_vps" "this" {
  display_name         = var.app_tag
  ovh_subsidiary       = data.ovh_me.account.ovh_subsidiary
  image_id             = local.has_rebuild_image ? var.image_id : null
  public_ssh_key       = local.has_rebuild_image && var.admin_ssh_public_key != "" ? var.admin_ssh_public_key : null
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

# Records the host-plan UFW/nftables firewall rules planned for this VPS so the engine plan, its
# SHA-256 hash approval, and SecOps policy checks cover them (feature 080, design 6).
resource "terraform_data" "firewall" {
  input = {
    name        = "opscrew-${var.name}"
    description = "OpsCrew's host-plan firewall for ${var.name}."
    server_ids  = [ovh_vps.this.service_name]
    rules = concat(
      [
        for port in length(var.ssh_allowed_cidrs) == 0 ? [] : ["22"] :
        { protocol = "tcp", ports = [port], ipv4 = local.ssh_ipv4, ipv6 = local.ssh_ipv6 }
      ],
      [
        for rule in var.web ? local.web_rules : [] :
        { protocol = rule.protocol, ports = [rule.port], ipv4 = local.http_ipv4, ipv6 = local.http_ipv6 }
      ],
      [{ protocol = "icmp", ports = [], ipv4 = ["0.0.0.0/0"], ipv6 = ["::/0"] }],
      [
        for port in var.wireguard_port[*] :
        { protocol = "udp", ports = [tostring(port)], ipv4 = ["0.0.0.0/0"], ipv6 = ["::/0"] }
      ],
      [
        for p in var.public_ports :
        { protocol = p.protocol, ports = [tostring(p.port)], ipv4 = ["0.0.0.0/0"], ipv6 = ["::/0"] }
      ],
    )
  }
}
