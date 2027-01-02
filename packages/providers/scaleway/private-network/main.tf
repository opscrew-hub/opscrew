# Managed by OpsCrew (feature 126): the app's private network at Scaleway, behind its load balancer.
# Each server gets one more interface, private, with an address reserved for it; its public address
# and route stay as they are, and nothing restarts. The servers stay in it when the load balancer is
# turned off.
locals {
  region = join("-", slice(split("-", var.location), 0, 2))
}

resource "scaleway_vpc" "this" {
  name   = "${var.app_name}-lb"
  region = local.region
  tags   = var.tags
}

resource "scaleway_vpc_private_network" "this" {
  name   = "${var.app_name}-lb"
  vpc_id = scaleway_vpc.this.id
  region = local.region
  tags   = var.tags

  ipv4_subnet {
    subnet = var.range
  }
}

resource "scaleway_ipam_ip" "servers" {
  for_each = var.servers
  address  = each.value.private_ip
  region   = local.region
  tags     = var.tags

  source {
    private_network_id = scaleway_vpc_private_network.this.id
  }
}

resource "scaleway_instance_private_nic" "servers" {
  for_each = var.servers

  # A server's id names its zone (<zone>/<uuid>): the app's servers may be in several of one region.
  zone               = split("/", each.value.server_id)[0]
  server_id          = each.value.server_id
  private_network_id = scaleway_vpc_private_network.this.id
  ipam_ip_ids        = [scaleway_ipam_ip.servers[each.key].id]
  tags               = var.tags

  lifecycle {
    precondition {
      condition     = startswith(each.value.server_id, "${local.region}-")
      error_message = "Server ${each.key} is not in the region ${local.region}, and a Scaleway private network is in one region only. Keep every web server behind the load balancer there."
    }
  }
}
