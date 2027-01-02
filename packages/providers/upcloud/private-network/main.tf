# Managed by OpsCrew (feature 126): the app's private network at UpCloud, behind its load balancer.
# It has no router and gives no route and no DNS server: each server's address is one OpsCrew chose,
# and its public interface stays its only way out. The load balancer's nodes get their addresses by
# DHCP. The servers stay in it when the load balancer is turned off.
resource "upcloud_network" "this" {
  name   = "${var.app_name}-servers"
  zone   = var.location
  labels = { "opscrew-app" = var.app_name }

  ip_network {
    address            = var.range
    family             = "IPv4"
    dhcp               = true
    dhcp_default_route = false
  }
}
