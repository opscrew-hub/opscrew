# Managed by OpsCrew (feature 126): a NodeBalancer that ends HTTPS with the app's Cloudflare Origin CA
# certificate and forwards plain HTTP over the region's private network to each web server's
# app-proxy (:18090). It can check only that port, on a path that OpsCrew answers. Linode takes the
# certificate's private key only with the port's configuration, so it comes as a sensitive variable
# and is kept in the state, which OpenTofu encrypts.
locals {
  # A NodeBalancer's and a firewall's label has 3 to 32 characters.
  label = (length("${var.app_name}-lb") <= 32
    ? "${var.app_name}-lb"
    : "${trimsuffix(substr(var.app_name, 0, 22), "-")}-${substr(sha1(var.app_name), 0, 6)}-lb"
  )
  # So has a target's, which is only shown.
  node_labels = { for name in keys(var.servers) : name => (length("web-${name}") <= 32
    ? "web-${name}"
    : "web-${trimsuffix(substr(name, 0, 20), "-")}-${substr(sha1(name), 0, 6)}"
  ) }

  ipv4 = [for cidr in distinct(var.allowed_cidrs) : cidr if !strcontains(cidr, ":")]
  ipv6 = [for cidr in distinct(var.allowed_cidrs) : cidr if strcontains(cidr, ":")]
}

resource "linode_nodebalancer" "this" {
  label  = local.label
  region = var.location
  type   = var.load_balancer_type
  tags   = var.tags
}

# Only the allowed sources (Cloudflare) reach the load balancer.
resource "linode_firewall" "this" {
  label           = local.label
  inbound_policy  = "DROP"
  outbound_policy = "ACCEPT"
  nodebalancers   = [linode_nodebalancer.this.id]
  tags            = var.tags

  inbound {
    label    = "allow-https"
    action   = "ACCEPT"
    protocol = "TCP"
    ports    = "443"
    ipv4     = length(local.ipv4) > 0 ? local.ipv4 : null
    ipv6     = length(local.ipv6) > 0 ? local.ipv6 : null
  }
}

resource "linode_nodebalancer_config" "https" {
  nodebalancer_id = linode_nodebalancer.this.id
  port            = 443
  protocol        = "https"
  algorithm       = var.algorithm
  stickiness      = "none"
  ssl_cert        = var.certificate
  ssl_key         = var.certificate_key

  check          = "http"
  check_path     = var.health_path
  check_interval = var.health_interval_seconds
  check_timeout  = 5
  check_attempts = 3
  # One of the app's own 5xx answers doesn't take a server out: only the check does.
  check_passive = false

  # The servers are closed to everyone until the firewall stands.
  depends_on = [linode_firewall.this]

  lifecycle {
    precondition {
      condition     = var.certificate != null && var.certificate_key != null
      error_message = "This computer doesn't have the load balancer's origin certificate with its key. Bring the app's values from the recovery copy (opscrew secrets restore), then run the command again."
    }
  }
}

resource "linode_nodebalancer_node" "web" {
  for_each        = var.servers
  nodebalancer_id = linode_nodebalancer.this.id
  config_id       = linode_nodebalancer_config.https.id
  label           = local.node_labels[each.key]
  address         = "${each.value}:${var.target_port}"
  mode            = "accept"
  weight          = 100
}
