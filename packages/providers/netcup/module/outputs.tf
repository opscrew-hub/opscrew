output "ipv4_address" {
  description = "Public IPv4 address of the adopted netcup server."
  value       = terraform_data.server.input.ipv4_address
}

output "ipv6_address" {
  description = "Public IPv6 address of the adopted netcup server, or null when it has none."
  value       = terraform_data.server.input.ipv6_address
}

output "server_id" {
  description = "Adopted numeric netcup SCP server id."
  value       = local.resolved_server_id
}

output "server_name" {
  description = "Server name (recorded in the SCP nickname tag)."
  value       = terraform_data.server.input.name
}

output "ssh_key_id" {
  description = "Public deploy key text (netcup registers SSH keys through SCP during adoption)."
  value       = var.ssh_public_key
}

output "wanted_firewall" {
  description = "The netcup hypervisor firewall OpsCrew's connector applies after every apply: its name, description, server ids and rules."
  value       = terraform_data.firewall.input
}
