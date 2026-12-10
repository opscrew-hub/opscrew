locals {
  size_parts = regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)
  cores      = tonumber(local.size_parts[0])
  memory_mb  = tonumber(local.size_parts[1]) * 1024
  disk_gb    = tonumber(local.size_parts[2])
  is_dhcp    = var.address == "dhcp"

  # The resource pool that confines OpsCrew's VMs (the least-privilege ACL scope) and the tag of
  # the prepared template; the connector's preflight checks the same names.
  pool_id      = "opscrew"
  template_tag = "opscrew-template"

  # The one template the data source's postcondition guarantees (the preflight checks it first).
  template = data.proxmox_virtual_environment_vms.template.vms[0]

  # A connector firewall rule lists its IPv4 and IPv6 sources apart. A family with no network gets
  # a loopback sentinel (127.0.0.1/32 or ::1/128) that the Proxmox firewall mapper strips so no
  # unintended open rule is ever written.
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

# Locates the user's prepared cloud-init template by name and opscrew-template tag.
# No SSH block and no cloud-init.yaml.tftpl snippet are used (074 Decision 2).
data "proxmox_virtual_environment_vms" "template" {
  tags = [local.template_tag]

  filter {
    name   = "name"
    values = [var.image]
  }

  filter {
    name   = "template"
    values = ["true"]
  }

  lifecycle {
    postcondition {
      condition     = length(self.vms) == 1
      error_message = "Expected exactly one Proxmox VE template named ${var.image} and tagged opscrew-template, found ${length(self.vms)}. Keep one template with that name and tag (qm set <vmid> --tags opscrew-template); docs/guide/proxmox.md shows how to make it."
    }
  }
}

# Full clone of the prepared template on its node, inside the opscrew resource pool.
# No datastore_id or network_device override is set so the template's storage and bridge are used.
resource "proxmox_virtual_environment_vm" "this" {
  name      = var.name
  node_name = local.template.node_name
  pool_id   = local.pool_id
  tags      = ["opscrew", var.app_tag]
  started   = true
  on_boot   = true

  clone {
    vm_id     = local.template.vm_id
    node_name = local.template.node_name
    full      = true
  }

  cpu {
    cores = local.cores
    type  = "x86-64-v2-AES"
  }

  memory {
    dedicated = local.memory_mb
  }

  # Research R9.9: the live pass confirms scsi0 disk resizing on a full clone inherits the
  # template's storage and refuses a size smaller than the template disk.
  disk {
    interface = "scsi0"
    size      = local.disk_gb
  }

  # Proxmox's own cloud-init drive delivers the ubuntu admin SSH key and IP configuration over the
  # API alone (no snippets, no node SSH). OpsCrew's own-server host plan then hardens the VM over SSH.
  initialization {
    user_account {
      username = "ubuntu"
      keys     = [var.admin_ssh_public_key]
    }

    ip_config {
      ipv4 {
        address = var.address
        gateway = local.is_dhcp ? null : (var.gateway != "" ? var.gateway : null)
      }
    }
  }

  # With DHCP, enable the QEMU guest agent with a bounded timeout so ipv4_addresses is populated.
  # With static addressing, leave the template's agent setting untouched (research R4,
  # Decision 5).
  dynamic "agent" {
    for_each = local.is_dhcp ? [1] : []
    content {
      enabled = true
      timeout = "5m"
    }
  }

  lifecycle {
    # Research R9.8: cloud-init initialization changes require a reboot on a running clone and must
    # never silently churn or recreate the VM; clone source is ignored after initial creation.
    ignore_changes = [initialization, clone]
  }
}

# The Proxmox VE VM firewall wish, applied by OpsCrew's Proxmox connector after every apply only
# when the datacenter firewall is already enabled (ADR 0029 D8, 074 Decision 6). Describing the
# rules here ensures the engine plan, its SHA-256 hash approval, and SecOps checks cover them.
resource "terraform_data" "firewall" {
  input = {
    name        = "opscrew-${var.name}"
    description = "OpsCrew's firewall of ${var.name}."
    server_ids  = [tostring(proxmox_virtual_environment_vm.this.vm_id)]
    rules = concat(
      # SSH from the allowed networks; no rule once public SSH is closed (an empty list).
      [
        for port in length(var.ssh_allowed_cidrs) == 0 ? [] : ["22"] :
        { protocol = "tcp", ports = [port], ipv4 = local.ssh_ipv4, ipv6 = local.ssh_ipv6 }
      ],
      # Ports 80 and 443, only on a VM that serves the web.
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
