locals {
  # coalesce's result is known not to be null before apply, so another server's count (below) is
  # known when it gets this id.
  ssh_key_id = coalesce(var.ssh_key_id, one(vultr_ssh_key.deploy[*].id))

  ssh_ipv4_actual  = distinct([for cidr in var.ssh_allowed_cidrs : cidr if !strcontains(cidr, ":") && cidr != "127.0.0.1/32"])
  ssh_ipv6_actual  = distinct([for cidr in var.ssh_allowed_cidrs : cidr if strcontains(cidr, ":") && cidr != "::1/128"])
  http_ipv4_actual = distinct([for cidr in var.http_allowed_cidrs : cidr if !strcontains(cidr, ":") && cidr != "127.0.0.1/32"])
  http_ipv6_actual = distinct([for cidr in var.http_allowed_cidrs : cidr if strcontains(cidr, ":") && cidr != "::1/128"])

  ssh_ipv4  = coalescelist(local.ssh_ipv4_actual, ["127.0.0.1/32"])
  ssh_ipv6  = coalescelist(local.ssh_ipv6_actual, ["::1/128"])
  http_ipv4 = coalescelist(local.http_ipv4_actual, ["127.0.0.1/32"])
  http_ipv6 = coalescelist(local.http_ipv6_actual, ["::1/128"])
  web_rules = [
    { protocol = "tcp", port = "80" },
    { protocol = "tcp", port = "443" },
    { protocol = "udp", port = "443" },
  ]

  # Exact count of Vultr firewall rules required to preserve every approved CIDR verbatim (matching
  # vultrFirewallApi): SSH + web ports (TCP 80/443, UDP 443) + ICMP (IPv4+IPv6) + optional WireGuard
  # + plan-declared public ports (IPv4+IPv6 each).
  firewall_rule_count = (
    (length(var.ssh_allowed_cidrs) == 0 ? 0 : length(local.ssh_ipv4_actual) + length(local.ssh_ipv6_actual))
    + (var.web ? length(local.web_rules) * (length(local.http_ipv4_actual) + length(local.http_ipv6_actual)) : 0)
    + 2
    + (var.wireguard_port == null ? 0 : 2)
    + length(var.public_ports) * 2
  )
}

# One deploy key serves all the app's servers, so another server of the app passes the app
# server's key (ssh_key_id) and none is created here.
resource "vultr_ssh_key" "deploy" {
  count   = var.ssh_key_id == null ? 1 : 0
  name    = "${var.name}-deploy"
  ssh_key = var.ssh_public_key
}

# Created and attached to the instance at birth so Vultr's stateful default-deny inbound firewall
# protects the server immediately. Rules are reconciled by OpsCrew's Vultr connector (ADR 0029 D8)
# preserving the exact approved CIDRs within Vultr's 50-rule group limit. The precondition rejects
# over-quota plans during planning, before Terraform can create a billable instance.
resource "vultr_firewall_group" "this" {
  description = "${var.name}-firewall"

  lifecycle {
    precondition {
      condition     = local.firewall_rule_count <= 50
      error_message = "Vultr firewall group requires ${local.firewall_rule_count} inbound rules to preserve the exact CIDRs approved in the plan, exceeding Vultr's limit of 50 rules per firewall group. Keep your origin restricted by combining CIDRs only where they cover exactly the same approved addresses and fit within the group quota, or by choosing a provider whose firewall can hold the entire original allowlist."
    }
  }
}

resource "vultr_instance" "this" {
  plan              = var.server_type
  region            = var.location
  os_id             = tonumber(var.image)
  label             = var.name
  hostname          = var.name
  enable_ipv6       = true
  backups           = var.backups ? "enabled" : "disabled"
  ssh_key_ids       = [local.ssh_key_id]
  firewall_group_id = vultr_firewall_group.this.id
  tags              = concat([var.app_tag], var.shared_tags)

  # The scheduled check's key goes in as a second authorized key (YAML-quoted); none without it.
  user_data = templatefile("${path.module}/cloud-init.yaml.tftpl", {
    ssh_public_key  = var.ssh_public_key
    check_key_entry = var.check_key_line == "" ? "" : "\n      - ${jsonencode(var.check_key_line)}"
    web             = var.web
  })

  lifecycle {
    # Changing these would reinstall the instance and wipe its disk; OpsCrew never does that silently.
    ignore_changes = [user_data, os_id, ssh_key_ids]
  }
}

# The firewall rules OpsCrew's Vultr connector reconciles into vultr_firewall_group.this after
# every apply (ADR 0029, D8): Vultr's Terraform resource splits rules into separate resources and
# caps each group at 50 rules. Keeping the desired rule set here lets the plan hash, human approval
# and SecOps inspect every rule while the connector enforces the exact approved CIDRs and fails
# before any write if the rule count exceeds the group quota.
resource "terraform_data" "firewall" {
  input = {
    name        = "${var.name}-firewall"
    description = "${var.name}-firewall"
    server_ids  = [vultr_instance.this.id]
    rules = concat(
      # SSH from the allowed networks; no rule once public SSH is closed (an empty list).
      [
        for port in length(var.ssh_allowed_cidrs) == 0 ? [] : ["22"] :
        { protocol = "tcp", ports = [port], ipv4 = local.ssh_ipv4, ipv6 = local.ssh_ipv6 }
      ],
      # Ports 80 and 443, only on a server that serves the web.
      [
        for rule in var.web ? local.web_rules : [] :
        { protocol = rule.protocol, ports = [rule.port], ipv4 = local.http_ipv4, ipv6 = local.http_ipv6 }
      ],
      [{ protocol = "icmp", ports = [], ipv4 = ["0.0.0.0/0"], ipv6 = ["::/0"] }],
      # WireGuard answers nothing without a valid key, and devices roam, so it is open to all.
      [
        for port in var.wireguard_port[*] :
        { protocol = "udp", ports = [tostring(port)], ipv4 = ["0.0.0.0/0"], ipv6 = ["::/0"] }
      ],
      # Plan-declared public app ports (for example SMTP/IMAP, game servers, streams).
      [
        for p in var.public_ports :
        { protocol = p.protocol, ports = [tostring(p.port)], ipv4 = ["0.0.0.0/0"], ipv6 = ["::/0"] }
      ],
    )
  }
}
