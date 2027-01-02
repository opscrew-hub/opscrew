# Managed by OpsCrew (feature 126): a Scaleway Load Balancer that ends HTTPS with the app's
# Cloudflare Origin CA certificate and forwards plain HTTP over the private network to each web
# server's app-proxy (:18090), checking each server's health on its own port. The certificate belongs
# to this load balancer, so OpsCrew uploads it through Scaleway's API once the load balancer exists
# and only its id is here: no private key ever enters Terraform/OpenTofu state. Until then the
# load balancer answers nothing.
locals {
  allow_any = contains(var.allowed_cidrs, "0.0.0.0/0")
  # The load balancer has an IPv4 address only.
  allowed_cidrs = [for cidr in distinct(var.allowed_cidrs) : cidr if !strcontains(cidr, ":")]
}

resource "scaleway_lb_ip" "this" {
  zone = var.location
  tags = var.tags
}

resource "scaleway_ipam_ip" "this" {
  address = var.load_balancer_private_ip
  region  = join("-", slice(split("-", var.location), 0, 2))
  tags    = var.tags

  source {
    private_network_id = var.private_network_id
  }
}

resource "scaleway_lb" "this" {
  name   = "${var.app_name}-lb"
  zone   = var.location
  type   = var.load_balancer_type
  ip_ids = [scaleway_lb_ip.this.id]
  tags   = var.tags

  private_network {
    private_network_id = var.private_network_id
    ipam_ids           = [scaleway_ipam_ip.this.id]
  }
}

resource "scaleway_lb_backend" "web" {
  name                   = "${var.app_name}-web"
  lb_id                  = scaleway_lb.this.id
  forward_protocol       = "http"
  forward_port           = var.target_port
  forward_port_algorithm = var.algorithm
  server_ips             = var.server_ips
  # Connections that are open stay open when a server's check fails: it takes no new ones.
  on_marked_down_action = "none"

  health_check_port        = coalesce(var.health_port, var.target_port)
  health_check_delay       = "${var.health_interval_seconds}s"
  health_check_timeout     = "5s"
  health_check_max_retries = 3

  health_check_http {
    uri         = var.health_path
    method      = "GET"
    code        = 200
    host_header = var.domains[0]
  }
}

resource "scaleway_lb_frontend" "https" {
  count           = var.certificate_id == null ? 0 : 1
  name            = "${var.app_name}-https"
  lb_id           = scaleway_lb.this.id
  backend_id      = scaleway_lb_backend.web.id
  inbound_port    = 443
  certificate_ids = [var.certificate_id]

  # Only the allowed sources (Cloudflare) reach the load balancer, in this order.
  dynamic "acl" {
    for_each = local.allow_any ? [] : [1]
    content {
      name = "allowed"
      action {
        type = "allow"
      }
      match {
        ip_subnet = local.allowed_cidrs
      }
    }
  }

  dynamic "acl" {
    for_each = local.allow_any ? [] : [1]
    content {
      name = "others"
      action {
        type = "deny"
      }
      match {
        ip_subnet = ["0.0.0.0/0"]
      }
    }
  }
}
