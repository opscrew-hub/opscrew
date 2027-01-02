output "private_network_id" {
  description = "Id of the private network, which the load balancer joins."
  value       = scaleway_vpc_private_network.this.id
}
