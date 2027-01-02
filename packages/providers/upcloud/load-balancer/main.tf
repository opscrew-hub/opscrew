# Managed by OpsCrew (feature 126): an UpCloud Managed Load Balancer that ends HTTPS with the app's
# Cloudflare Origin CA certificate and forwards plain HTTP over the servers' private network to each
# web server's app-proxy (:18090). It can check only that port, on a path that OpsCrew answers.
# OpsCrew makes the certificate bundle through the API, and only its UUID is here: no private key
# ever enters Terraform/OpenTofu state.
locals {
  # UpCloud's names have 1 to 64 letters, digits, dashes or underscores.
  name = (length("${var.app_name}-lb") <= 64
    ? "${var.app_name}-lb"
    : "${trimsuffix(substr(var.app_name, 0, 54), "-")}-${substr(sha1(var.app_name), 0, 6)}-lb"
  )
  member_names = { for name in keys(var.servers) : name => (length(name) <= 64
    ? name
    : "${trimsuffix(substr(name, 0, 57), "-")}-${substr(sha1(name), 0, 6)}"
  ) }

  allow_any = contains(var.allowed_cidrs, "0.0.0.0/0")
  # The load balancer has an IPv4 address only.
  allowed_cidrs = [for cidr in distinct(var.allowed_cidrs) : cidr if !strcontains(cidr, ":")]
}

# The address the domain points at. The load balancer's nodes have addresses of their own, which
# change when UpCloud replaces a node; this one moves with the work. `keep` leaves its release to
# the apply that removes it, after the load balancer.
resource "upcloud_floating_ip_address" "this" {
  zone           = var.location
  access         = "public"
  family         = "IPv4"
  release_policy = "keep"
}

resource "upcloud_loadbalancer" "this" {
  name              = local.name
  plan              = var.size
  zone              = var.location
  configured_status = "started"
  labels            = { "opscrew-app" = var.app_name }

  networks {
    name   = "public"
    type   = "public"
    family = "IPv4"
  }

  networks {
    name    = "servers"
    type    = "private"
    family  = "IPv4"
    network = var.servers_network_id
  }

  ip_addresses = [{
    address      = upcloud_floating_ip_address.this.ip_address
    network_name = "public"
  }]
}

resource "upcloud_loadbalancer_backend" "web" {
  loadbalancer = upcloud_loadbalancer.this.id
  name         = "web"

  # Three failed checks take a server out and three good ones bring it back. UpCloud has no setting
  # for how long one check may take.
  properties {
    health_check_type            = "http"
    health_check_url             = var.health_path
    health_check_expected_status = 200
    health_check_interval        = var.health_interval_seconds
    health_check_fall            = 3
    health_check_rise            = 3
  }
}

resource "upcloud_loadbalancer_static_backend_member" "web" {
  for_each     = var.servers
  backend      = upcloud_loadbalancer_backend.web.id
  name         = local.member_names[each.key]
  ip           = each.value
  port         = var.target_port
  weight       = 100
  max_sessions = var.max_sessions
}

# Where a request goes that no rule lets through: a backend without a server, so UpCloud itself
# answers it, with an error. So the load balancer is closed until the rule below stands, and closed
# again if the rule is ever missing.
resource "upcloud_loadbalancer_backend" "closed" {
  loadbalancer = upcloud_loadbalancer.this.id
  name         = "closed"
}

resource "upcloud_loadbalancer_frontend" "https" {
  loadbalancer         = upcloud_loadbalancer.this.id
  name                 = "https"
  mode                 = "http"
  port                 = 443
  default_backend_name = upcloud_loadbalancer_backend.closed.name

  networks {
    name = "public"
  }
}

resource "upcloud_loadbalancer_frontend_tls_config" "origin" {
  frontend           = upcloud_loadbalancer_frontend.https.id
  name               = "origin"
  certificate_bundle = var.certificate_id
}

# Only the allowed sources (Cloudflare) reach the servers. UpCloud's provider replaces a rule to
# change it, so its name follows its sources: the new rule stands before the old one goes.
resource "upcloud_loadbalancer_frontend_rule" "allowed" {
  frontend           = upcloud_loadbalancer_frontend.https.id
  name               = "allowed-${substr(sha1(jsonencode(local.allow_any ? ["0.0.0.0/0"] : sort(local.allowed_cidrs))), 0, 12)}"
  priority           = 100
  matching_condition = "or"

  # Without a matcher a rule is for every request.
  dynamic "matchers" {
    for_each = local.allow_any ? [] : [local.allowed_cidrs]
    content {
      dynamic "src_ip" {
        for_each = matchers.value
        content {
          value = src_ip.value
        }
      }
    }
  }

  actions {
    set_forwarded_headers {
      active = true
    }

    use_backend {
      backend_name = upcloud_loadbalancer_backend.web.name
    }
  }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = local.allow_any || length(local.allowed_cidrs) > 0 && length(local.allowed_cidrs) <= 40
      error_message = "UpCloud's load balancer needs 1 to 40 IPv4 networks that may reach it, and the plan has ${length(local.allowed_cidrs)}. Set http_allowed_cidrs to those of your edge, or to 0.0.0.0/0 for everyone, then plan again."
    }
  }
}
