output "private_network_id" {
  description = "UUID of the private network."
  value       = upcloud_network.this.id
}

output "location" {
  description = "Zone of the network: a server joins it only there."
  value       = upcloud_network.this.zone
}
