output "load_balancer_id" {
  description = "Zonal id of the load balancer (<zone>/<uuid>)."
  value       = scaleway_lb.this.id
}

output "load_balancer_ipv4" {
  description = "Public IPv4 address of the load balancer, which stays when Scaleway replaces its machine."
  value       = scaleway_lb_ip.this.ip_address
}
