output "load_balancer_id" {
  description = "Id of the load balancer."
  value       = ovh_cloud_loadbalancer.this.id
}

output "load_balancer_ipv4" {
  description = "Public IPv4 address of the load balancer (a floating IP)."
  value       = ovh_cloud_floating_ip.this.id
}
