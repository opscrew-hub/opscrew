# Managed by OpsCrew (Feature 058): DigitalOcean Load Balancer terminating TLS with the app's
# Cloudflare Origin CA certificate (uploaded via DigitalOcean's API and referenced directly by name
# so no private key ever enters Terraform/OpenTofu state) and forwarding plain HTTP over the VPC to
# each web server's app-proxy (:18090), restricted strictly by source_load_balancer_uids.
# Behind Cloudflare's proxy, Cloudflare handles HTTP -> HTTPS redirection (no port 80 rule), and
# when allowed_cidrs is restricted (security.httpAllowedFrom: "edge"), the load balancer firewall
# admits port 443 strictly from Cloudflare's IPv4 ranges so visitors cannot bypass Cloudflare
# (DigitalOcean load balancers are IPv4-only and reject IPv6 CIDR entries in firewall.allow).
locals {
  allow_any = contains(var.allowed_cidrs, "0.0.0.0/0")
  restricted_cidrs = local.allow_any ? [] : [
    for cidr in var.allowed_cidrs : cidr
    if cidr != "0.0.0.0/0" && cidr != "::/0" && !strcontains(cidr, ":")
  ]
}

resource "digitalocean_loadbalancer" "app" {
  name        = "${var.app_name}-lb"
  region      = var.region
  size_unit   = var.size_unit
  algorithm   = var.algorithm
  droplet_ids = var.droplet_ids

  forwarding_rule {
    entry_port       = 443
    entry_protocol   = "https"
    target_port      = var.target_port
    target_protocol  = "http"
    certificate_name = var.certificate_name
  }

  healthcheck {
    protocol                 = "http"
    port                     = coalesce(var.health_port, var.target_port)
    path                     = var.health_path
    check_interval_seconds   = var.health_interval_seconds
    response_timeout_seconds = 5
    unhealthy_threshold      = 3
    healthy_threshold        = 2
  }

  dynamic "firewall" {
    for_each = length(local.restricted_cidrs) > 0 ? [1] : []
    content {
      allow = [for cidr in local.restricted_cidrs : "cidr:${cidr}"]
    }
  }
}
