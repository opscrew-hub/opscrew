output "load_balancer_id" {
  description = "UUID of the load balancer."
  value       = upcloud_loadbalancer.this.id
}

output "load_balancer_ipv4" {
  description = "Public IPv4 address of the load balancer (a floating IP address)."
  value       = upcloud_floating_ip_address.this.ip_address
}
