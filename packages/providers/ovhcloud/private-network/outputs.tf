output "private_network_id" {
  description = "Id of the private network."
  value       = ovh_cloud_network_private_vrack.this.id
}

output "subnet_id" {
  description = "Id of its subnet."
  value       = ovh_cloud_network_private_vrack_subnet.this.id
}

output "location" {
  description = "Region of the network: a server joins it only there."
  value       = ovh_cloud_network_private_vrack.this.region
}
