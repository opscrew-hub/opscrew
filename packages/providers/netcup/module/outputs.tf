output "server_id" {
  description = "Numeric netcup SCP server id of the adopted server, as its record holds it."
  value       = terraform_data.server.input.server_id
}

output "ipv4" {
  description = "Public IPv4 address of the adopted server, as netcup's SCP reports it."
  value       = var.ipv4_address
}

output "ipv6" {
  description = "Public IPv6 address of the adopted server, or null when it has none."
  value       = var.ipv6_address
}

output "admin_user" {
  description = "The admin login netcup gives a new server, which OpsCrew's own-server host plans log in as."
  value       = "root"
}

output "wanted_firewall" {
  description = "The netcup hypervisor firewall OpsCrew's connector applies after every apply: its name, description, server ids and rules."
  value       = terraform_data.firewall.input
}
