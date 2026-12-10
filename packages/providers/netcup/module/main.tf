locals {
  # A connector firewall rule lists its IPv4 and IPv6 sources apart. A family with no network gets
  # a loopback sentinel (127.0.0.1/32 or ::1/128) that the netcup firewall mapper strips so no
  # unintended rule is ever written.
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

# The netcup server you ordered in the Customer Control Panel (CCP), adopted by its Server Control
# Panel (SCP) id (ADR 0029, D14 and D15). netcup has no server-creation API and no official
# Terraform provider, so this only records the server: OpsCrew's SCP connector adopts it after the
# plan's approval (its deploy key and opscrew-app tag) and never wipes or reinstalls it. OpsCrew
# then sets it up over SSH as a server you own, with its host plans.
resource "terraform_data" "server" {
  input = {
    provider     = "netcup"
    name         = var.name
    location     = var.location
    server_type  = var.server_type
    image        = var.image
    server_id    = var.server_id
    ipv4_address = var.ipv4_address
    ipv6_address = var.ipv6_address
    app_tag      = var.app_tag
    ssh_keys     = [var.ssh_public_key]
  }

  lifecycle {
    # A changed size, image or address never replaces the record of a server you ordered.
    ignore_changes = [input]
  }
}

# The netcup hypervisor firewall, applied through OpsCrew's SCP connector after every apply
# (ADR 0029, D8): the module describes the exact rules here so the plan, its hash-bound approval
# and SecOps checks cover them, and outputs them as wanted_firewall. It lists the server the
# record above adopted, so a later server_id never moves it to another server.
resource "terraform_data" "firewall" {
  input = {
    name        = "${var.name}-firewall"
    description = "OpsCrew's firewall of ${var.name}."
    server_ids  = [terraform_data.server.input.server_id]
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
