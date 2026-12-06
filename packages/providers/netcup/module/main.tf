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
  ssh_key_id = coalesce(var.ssh_key_id, var.ssh_public_key)
  user_data = templatefile("${path.module}/cloud-init.yaml.tftpl", {
    ssh_public_key  = var.ssh_public_key
    check_key_entry = var.check_key_line == "" ? "" : "\n      - ${jsonencode(var.check_key_line)}"
    web             = var.web
  })
}

# Portal-ordered netcup server adopted through OpsCrew's SCP connector (ADR 0029, D14).
# netcup has no server-creation API and no official Terraform provider, so the server is ordered in
# the Customer Control Panel (CCP) and recorded here once approved by plan hash.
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
    user_data    = local.user_data
  }

  lifecycle {
    # Changing image or first-boot template after adoption/snapshot rebuild must never replace the
    # server record silently.
    ignore_changes = [input]
  }
}

# The netcup hypervisor firewall, applied through OpsCrew's SCP connector after every apply
# (ADR 0029, D8): the module describes the exact rules here so the plan, its hash-bound approval
# and SecOps checks cover them, and outputs them as wanted_firewall. Planned only once a real
# numeric netcup server_id has been adopted (never against a synthetic terraform_data UUID).
resource "terraform_data" "firewall" {
  count = var.server_id != "" ? 1 : 0

  input = {
    name        = "${var.name}-firewall"
    description = "OpsCrew's firewall of ${var.name}."
    server_ids  = [var.server_id]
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
