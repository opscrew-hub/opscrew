locals {
  # Linode instances accept the public key text directly in authorized_keys (no profile SSH key
  # resource is written, so Account Read Only suffices). Passing var.ssh_key_id preserves the
  # shared-key reuse contract for extra servers.
  ssh_key_id = trimspace(coalesce(var.ssh_key_id, var.ssh_public_key))

  ssh_ipv4  = [for cidr in var.ssh_allowed_cidrs : cidr if !strcontains(cidr, ":")]
  ssh_ipv6  = [for cidr in var.ssh_allowed_cidrs : cidr if strcontains(cidr, ":")]
  http_ipv4 = [for cidr in var.http_allowed_cidrs : cidr if !strcontains(cidr, ":")]
  http_ipv6 = [for cidr in var.http_allowed_cidrs : cidr if strcontains(cidr, ":")]

  web_rules = [
    { label = "allow-http", protocol = "TCP", ports = "80" },
    { label = "allow-https", protocol = "TCP", ports = "443" },
    { label = "allow-http3", protocol = "UDP", ports = "443" },
  ]

  # The scheduled check's key goes in as a second authorized key (YAML-quoted); none without it.
  user_data = base64encode(templatefile("${path.module}/cloud-init.yaml.tftpl", {
    ssh_public_key  = var.ssh_public_key
    check_key_entry = var.check_key_line == "" ? "" : "\n      - ${jsonencode(var.check_key_line)}"
    web             = var.web
  }))
}

resource "linode_firewall" "this" {
  label           = "${var.name}-firewall"
  inbound_policy  = "DROP"
  outbound_policy = "ACCEPT"
  tags            = concat([var.app_tag], var.shared_tags)

  # SSH from the allowed networks; no rule once public SSH is closed (an empty list).
  dynamic "inbound" {
    for_each = length(var.ssh_allowed_cidrs) == 0 ? [] : [1]
    content {
      label    = "allow-ssh"
      action   = "ACCEPT"
      protocol = "TCP"
      ports    = "22"
      ipv4     = length(local.ssh_ipv4) > 0 ? local.ssh_ipv4 : null
      ipv6     = length(local.ssh_ipv6) > 0 ? local.ssh_ipv6 : null
    }
  }

  # Ports 80 and 443, only on a server that serves the web.
  dynamic "inbound" {
    for_each = var.web ? local.web_rules : []
    content {
      label    = inbound.value.label
      action   = "ACCEPT"
      protocol = inbound.value.protocol
      ports    = inbound.value.ports
      ipv4     = length(local.http_ipv4) > 0 ? local.http_ipv4 : null
      ipv6     = length(local.http_ipv6) > 0 ? local.http_ipv6 : null
    }
  }

  inbound {
    label    = "allow-icmp"
    action   = "ACCEPT"
    protocol = "ICMP"
    ipv4     = ["0.0.0.0/0"]
    ipv6     = ["::/0"]
  }

  # WireGuard answers nothing without a valid key, and devices roam, so it is open to all.
  dynamic "inbound" {
    for_each = var.wireguard_port[*]
    content {
      label    = "allow-wireguard"
      action   = "ACCEPT"
      protocol = "UDP"
      ports    = tostring(inbound.value)
      ipv4     = ["0.0.0.0/0"]
      ipv6     = ["::/0"]
    }
  }

  # Plan-declared public app ports (for example SMTP/IMAP, game servers, streams).
  dynamic "inbound" {
    for_each = var.public_ports
    content {
      label    = "allow-public-${inbound.value.protocol}-${inbound.value.port}"
      action   = "ACCEPT"
      protocol = upper(inbound.value.protocol)
      ports    = tostring(inbound.value.port)
      ipv4     = ["0.0.0.0/0"]
      ipv6     = ["::/0"]
    }
  }

  # Plain HTTP from the app's load balancer over the private network; no rule without one.
  dynamic "inbound" {
    for_each = var.load_balancer_cidr[*]
    content {
      label    = "allow-load-balancer"
      action   = "ACCEPT"
      protocol = "TCP"
      ports    = tostring(var.load_balancer_port)
      ipv4     = [inbound.value]
    }
  }

  lifecycle {
    # The instance attaches this firewall at creation via firewall_id; Linode mirrors that
    # attachment into linodes, which is not set here.
    ignore_changes = [linodes]
  }
}

resource "linode_instance" "this" {
  label           = var.name
  region          = var.location
  type            = var.server_type
  image           = var.image
  backups_enabled = var.backups
  authorized_keys = [local.ssh_key_id]
  firewall_id     = linode_firewall.this.id
  tags            = concat([var.app_tag], var.shared_tags)
  resize_disk     = true
  # A private address in the region's network, for a load balancer. Linode can't take it away again.
  private_ip = var.private_ip ? true : null
  # The kind of network interface that can have one, which Linode's Network Helper sets up at boot.
  interface_generation = "legacy_config"
  network_helper       = true

  metadata {
    user_data = local.user_data
  }

  lifecycle {
    # Changing these would rebuild the instance and wipe its disk; OpsCrew never does that silently.
    ignore_changes = [metadata, image, authorized_keys, interface_generation, network_helper]
  }
}
