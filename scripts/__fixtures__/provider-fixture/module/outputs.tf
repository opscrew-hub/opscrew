output "ipv4_address" {
  description = "Public IPv4 address of the server."
  value       = fixturecloud_server.this.ipv4_address
}

output "ipv6_address" {
  description = "Public IPv6 address of the server."
  value       = fixturecloud_server.this.ipv6_address
}

output "server_id" {
  description = "FixtureCloud server id."
  value       = fixturecloud_server.this.id
}

output "server_name" {
  description = "Server name."
  value       = fixturecloud_server.this.name
}

output "ssh_key_id" {
  description = "Id of the deploy key, for the app's other servers on FixtureCloud."
  value       = local.ssh_key_id
}

output "private_mac" {
  description = "MAC address of the server's private interface; null for none."
  value       = fixturecloud_server.this.private_mac
}
