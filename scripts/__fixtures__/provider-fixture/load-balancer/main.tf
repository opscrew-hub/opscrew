# The fixture's load balancer: made up, never initialised (feature 126).
resource "fixturecloud_load_balancer" "this" {
  name             = "${var.app_name}-lb"
  size             = var.size
  network_id       = var.network_id
  server_ips       = var.server_ips
  target_port      = var.target_port
  health_port      = coalesce(var.health_port, var.target_port)
  health_path      = var.health_path
  certificate_name = var.certificate_name
}
