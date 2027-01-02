output "load_balancer_id" {
  description = "NodeBalancer id as a string."
  value       = tostring(linode_nodebalancer.this.id)
}

output "load_balancer_ipv4" {
  description = "Public IPv4 address of the NodeBalancer."
  value       = linode_nodebalancer.this.ipv4
}

output "load_balancer_ipv6" {
  description = "Public IPv6 address of the NodeBalancer."
  value       = linode_nodebalancer.this.ipv6
}
