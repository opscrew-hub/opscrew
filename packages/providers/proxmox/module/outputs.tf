output "server_id" {
  description = "Proxmox VE numeric VM id (as a string)."
  value       = tostring(proxmox_virtual_environment_vm.this.vm_id)
}

output "ipv4" {
  description = "VM IPv4 address (static address without prefix, or the first non-loopback address reported by the QEMU guest agent under DHCP)."
  value = local.is_dhcp ? try(
    [for ip in flatten(proxmox_virtual_environment_vm.this.ipv4_addresses) : ip if !startswith(ip, "127.")][0],
    "",
  ) : split("/", var.address)[0]
}

output "ipv6" {
  description = "VM IPv6 address (null in v1; static and DHCP IPv4 are configured by the module)."
  value       = null
}

output "node" {
  description = "Proxmox VE node name where the VM was cloned from the template."
  value       = proxmox_virtual_environment_vm.this.node_name
}

# Research R9.8: the live pass confirms the clone reads its cloud-init user back into the state.
output "admin_user" {
  description = "The admin login the cloud-init drive gave the VM (passwordless sudo), which OpsCrew's own-server host plans log in as."
  value       = proxmox_virtual_environment_vm.this.initialization[0].user_account[0].username
}

output "wanted_firewall" {
  description = "The Proxmox VE VM firewall OpsCrew's connector applies after every apply (only when the datacenter firewall is already on): its name, description, server ids, and rules."
  value       = terraform_data.firewall.input
}
