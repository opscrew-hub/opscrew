# The fixture's private network: made up, never initialised (feature 126).
resource "fixturecloud_network" "this" {
  name     = "${var.app_name}-net"
  ip_range = "10.126.1.0/24"
}
