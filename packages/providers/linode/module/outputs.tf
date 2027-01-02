output "ipv4_address" {
  description = "Public IPv4 address of the Linode."
  value       = linode_instance.this.ip_address
}

output "ipv6_address" {
  description = "Public IPv6 address of the Linode (bare address without /128), or null when it has none."
  value       = linode_instance.this.ipv6 != "" ? try(cidrhost(linode_instance.this.ipv6, 0), split("/", linode_instance.this.ipv6)[0]) : null
}

output "server_id" {
  description = "Linode instance id as a string."
  value       = tostring(linode_instance.this.id)
}

output "server_name" {
  description = "Linode instance label."
  value       = linode_instance.this.label
}

output "ssh_key_id" {
  description = "Public half of the deploy key, for the app's other servers on Linode."
  value       = local.ssh_key_id
}

output "private_ipv4" {
  description = "Private IPv4 address in the region's network, or null without one."
  value       = linode_instance.this.private_ip_address != "" ? linode_instance.this.private_ip_address : null
}
