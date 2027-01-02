# Managed by OpsCrew (feature 126): the app's private network at OVHcloud, behind its load balancer.
# It has no gateway and hands out no address, route or DNS server by itself: each server's address is
# one OpsCrew chose, and its public interface stays its only way out. The load balancer's own machines
# get their addresses from the upper half only, so a server's firewall can tell them apart. The servers
# stay in it when the load balancer is turned off.
resource "ovh_cloud_network_private_vrack" "this" {
  service_name = var.project_id
  region       = var.location
  name         = "${var.app_name}-servers"
  description  = "OpsCrew's private network of ${var.app_name}'s servers."
}

resource "ovh_cloud_network_private_vrack_subnet" "this" {
  service_name = var.project_id
  region       = var.location
  network_id   = ovh_cloud_network_private_vrack.this.id
  name         = "${var.app_name}-servers"
  cidr         = var.range
  dhcp_enabled = false

  # Without the first address (the network's own) and the last (broadcast) of the upper half.
  allocation_pools = [{
    start = cidrhost(var.load_balancer_range, 1)
    end   = cidrhost(var.load_balancer_range, -2)
  }]
}
