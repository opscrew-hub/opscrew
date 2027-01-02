# FixtureCloud's server module (ADR 0041, D12): a test fixture that is never initialised, since
# that would download a Terraform provider. OpsCrew adds cloud-init.yaml.tftpl itself.
locals {
  ssh_key_id = coalesce(var.ssh_key_id, one(fixturecloud_ssh_key.deploy[*].id))
}

resource "fixturecloud_ssh_key" "deploy" {
  count      = var.ssh_key_id == null ? 1 : 0
  name       = "${var.name}-deploy"
  public_key = var.ssh_public_key
  labels     = var.labels
}

resource "fixturecloud_firewall" "this" {
  name   = "${var.name}-firewall"
  labels = var.labels

  dynamic "rule" {
    for_each = length(var.ssh_allowed_cidrs) == 0 ? [] : [var.ssh_allowed_cidrs]
    content {
      direction  = "in"
      protocol   = "tcp"
      port       = "22"
      source_ips = rule.value
    }
  }

  dynamic "rule" {
    for_each = var.web ? ["tcp:80", "tcp:443", "udp:443"] : []
    content {
      direction  = "in"
      protocol   = split(":", rule.value)[0]
      port       = split(":", rule.value)[1]
      source_ips = var.http_allowed_cidrs
    }
  }

  dynamic "rule" {
    for_each = var.wireguard_port[*]
    content {
      direction  = "in"
      protocol   = "udp"
      port       = tostring(rule.value)
      source_ips = ["0.0.0.0/0", "::/0"]
    }
  }
}

resource "fixturecloud_server" "this" {
  name              = var.name
  server_type       = var.server_type
  location          = var.location
  image             = var.image
  backups           = var.backups
  ssh_keys          = [local.ssh_key_id]
  firewall_ids      = [fixturecloud_firewall.this.id]
  private_ip        = var.private_ip
  delete_protection = var.delete_protection
  labels            = var.labels

  user_data = templatefile("${path.module}/cloud-init.yaml.tftpl", {
    ssh_public_key  = var.ssh_public_key
    check_key_entry = var.check_key_line == "" ? "" : "\n      - ${jsonencode(var.check_key_line)}"
    web             = var.web
  })

  lifecycle {
    ignore_changes = [user_data, image, ssh_keys]
  }
}
