output "load_balancer_id" {
  value = digitalocean_loadbalancer.app.id
}

output "load_balancer_ipv4" {
  value = digitalocean_loadbalancer.app.ip
}
