output "load_balancer_id" {
  value = hcloud_load_balancer.app.id
}

output "load_balancer_ipv4" {
  value = hcloud_load_balancer.app.ipv4
}

output "load_balancer_ipv6" {
  value = hcloud_load_balancer.app.ipv6
}
