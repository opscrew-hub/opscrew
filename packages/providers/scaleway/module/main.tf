locals {
  # Scaleway instances receive the deploy public key directly through cloud-init (no IAM SSH key
  # write required, so InstancesFullAccess on the project suffices). Passing var.ssh_key_id
  # preserves the shared-key reuse contract for extra servers.
  ssh_key_id = trimspace(coalesce(var.ssh_key_id, var.ssh_public_key))

  ssh_rules = [
    for cidr in var.ssh_allowed_cidrs : {
      protocol = "TCP"
      port     = 22
      ip_range = cidr
    }
  ]

  web_rules = flatten([
    for rule in [
      { protocol = "TCP", port = 80 },
      { protocol = "TCP", port = 443 },
      { protocol = "UDP", port = 443 },
      ] : [
      for cidr in var.http_allowed_cidrs : {
        protocol = rule.protocol
        port     = rule.port
        ip_range = cidr
      }
    ]
  ])

  wireguard_rules = flatten([
    for port in var.wireguard_port[*] : [
      for cidr in ["0.0.0.0/0", "::/0"] : {
        protocol = "UDP"
        port     = port
        ip_range = cidr
      }
    ]
  ])

  public_port_rules = flatten([
    for p in var.public_ports : [
      for cidr in ["0.0.0.0/0", "::/0"] : {
        protocol = upper(p.protocol)
        port     = p.port
        ip_range = cidr
      }
    ]
  ])

  # The scheduled check's key goes in as a second authorized key (YAML-quoted); none without it.
  cloud_init = templatefile("${path.module}/cloud-init.yaml.tftpl", {
    ssh_public_key  = var.ssh_public_key
    check_key_entry = var.check_key_line == "" ? "" : "\n      - ${jsonencode(var.check_key_line)}"
    web             = var.web
  })
}

resource "scaleway_instance_ip" "ipv4" {
  zone = var.location
  type = "routed_ipv4"
  tags = concat([var.app_tag], var.shared_tags)
}

resource "scaleway_instance_ip" "ipv6" {
  zone = var.location
  type = "routed_ipv6"
  tags = concat([var.app_tag], var.shared_tags)
}

resource "scaleway_instance_security_group" "this" {
  zone                    = var.location
  name                    = "${var.name}-firewall"
  description             = "OpsCrew stateful firewall for ${var.name}"
  stateful                = true
  enable_default_security = false
  inbound_default_policy  = "drop"
  outbound_default_policy = "accept"
  tags                    = concat([var.app_tag], var.shared_tags)

  # SSH from the allowed networks; no rule once public SSH is closed (an empty list).
  dynamic "inbound_rule" {
    for_each = local.ssh_rules
    content {
      action   = "accept"
      protocol = inbound_rule.value.protocol
      port     = inbound_rule.value.port
      ip_range = inbound_rule.value.ip_range
    }
  }

  # Ports 80 and 443, only on a server that serves the web.
  dynamic "inbound_rule" {
    for_each = var.web ? local.web_rules : []
    content {
      action   = "accept"
      protocol = inbound_rule.value.protocol
      port     = inbound_rule.value.port
      ip_range = inbound_rule.value.ip_range
    }
  }

  inbound_rule {
    action   = "accept"
    protocol = "ICMP"
    ip_range = "0.0.0.0/0"
  }

  inbound_rule {
    action   = "accept"
    protocol = "ICMP"
    ip_range = "::/0"
  }

  # WireGuard answers nothing without a valid key, and devices roam, so it is open to all.
  dynamic "inbound_rule" {
    for_each = local.wireguard_rules
    content {
      action   = "accept"
      protocol = inbound_rule.value.protocol
      port     = inbound_rule.value.port
      ip_range = inbound_rule.value.ip_range
    }
  }

  # Plan-declared public app ports (for example SMTP/IMAP, game servers, streams).
  dynamic "inbound_rule" {
    for_each = local.public_port_rules
    content {
      action   = "accept"
      protocol = inbound_rule.value.protocol
      port     = inbound_rule.value.port
      ip_range = inbound_rule.value.ip_range
    }
  }
}

resource "scaleway_instance_server" "this" {
  zone                  = var.location
  name                  = var.name
  type                  = var.server_type
  image                 = var.image
  security_group_id     = scaleway_instance_security_group.this.id
  ip_ids                = [scaleway_instance_ip.ipv4.id, scaleway_instance_ip.ipv6.id]
  tags                  = concat([var.app_tag], var.shared_tags)
  cloud_init            = local.cloud_init
  additional_volume_ids = var.volume_ids

  root_volume {
    volume_type = "l_ssd"
  }

  lifecycle {
    # Changing image or cloud_init would reinstall the instance and wipe its disk; OpsCrew never
    # does that silently.
    ignore_changes = [image, cloud_init]
  }
}
