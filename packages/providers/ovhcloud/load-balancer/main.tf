# Managed by OpsCrew (feature 126): an OVHcloud Public Cloud Load Balancer that ends HTTPS with the
# app's Cloudflare Origin CA certificate and forwards plain HTTP over the servers' private network to
# each web server's app-proxy (:18090). OpsCrew puts the certificate and its key in OVHcloud's Key
# Manager through the API, and only the container's id is here: no private key ever enters
# Terraform/OpenTofu state. The public address needs a gateway; it is in a network of the load
# balancer's own, so that no server ever gets a second way out.
locals {
  allow_any = contains(var.allowed_cidrs, "0.0.0.0/0")
  # The load balancer has an IPv4 address only.
  allowed_cidrs = [for cidr in distinct(var.allowed_cidrs) : cidr if !strcontains(cidr, ":")]
}

data "ovh_cloud_key_manager_container" "certificate" {
  service_name = var.project_id
  container_id = var.certificate_id

  lifecycle {
    postcondition {
      condition     = try(length(self.current_state.container_ref) > 0, false)
      error_message = "OVHcloud's Key Manager gave no reference for the certificate ${var.certificate_id}, so the load balancer can't use it. Nothing was changed."
    }
  }
}

resource "ovh_cloud_network_private_vrack" "public" {
  service_name = var.project_id
  region       = var.location
  name         = "${var.app_name}-lb"
  description  = "OpsCrew's network of ${var.app_name}'s load balancer, with its way to the internet."
}

resource "ovh_cloud_network_private_vrack_subnet" "public" {
  service_name = var.project_id
  region       = var.location
  network_id   = ovh_cloud_network_private_vrack.public.id
  name         = "${var.app_name}-lb"
  cidr         = var.gateway_range
  gateway_ip   = cidrhost(var.gateway_range, 1)
}

resource "ovh_cloud_gateway" "this" {
  service_name = var.project_id
  region       = var.location
  name         = "${var.app_name}-lb"
  subnet_ids   = [ovh_cloud_network_private_vrack_subnet.public.id]

  external_gateway = {
    enabled = true
    model   = "S"
  }
}

resource "ovh_cloud_floating_ip" "this" {
  service_name = var.project_id
  region       = var.location
  description  = "${var.app_name}-lb"
}

resource "ovh_cloud_loadbalancer" "this" {
  service_name = var.project_id
  region       = var.location
  name         = "${var.app_name}-lb"
  flavor_name  = var.size

  network = {
    id        = ovh_cloud_network_private_vrack.public.id
    subnet_id = ovh_cloud_network_private_vrack_subnet.public.id
    # An address outside the subnet: the floating IP, which the gateway carries.
    ip = ovh_cloud_floating_ip.this.id
  }

  depends_on = [ovh_cloud_gateway.this]
}

resource "ovh_cloud_loadbalancer_pool" "web" {
  service_name    = var.project_id
  loadbalancer_id = ovh_cloud_loadbalancer.this.id
  name            = "${var.app_name}-web"
  protocol        = "HTTP"
  algorithm       = var.algorithm

  # Three failed checks take a server out and three good ones bring it back.
  health_monitor = {
    name             = "${var.app_name}-web"
    type             = "HTTP"
    delay            = var.health_interval_seconds
    timeout          = min(5, var.health_interval_seconds - 1)
    max_retries      = 3
    max_retries_down = 3
    http_method      = "GET"
    http_version     = "1.1"
    url_path         = var.health_path
    expected_codes   = "200"
    domain_name      = var.domains[0]
  }
}

resource "ovh_cloud_loadbalancer_pool_member" "web" {
  for_each        = var.servers
  service_name    = var.project_id
  loadbalancer_id = ovh_cloud_loadbalancer.this.id
  pool_id         = ovh_cloud_loadbalancer_pool.web.id
  name            = each.key
  address         = each.value
  protocol_port   = var.target_port
  subnet_id       = var.servers_subnet_id

  monitor = var.health_port == null ? null : {
    address = each.value
    port    = var.health_port
  }
}

resource "ovh_cloud_loadbalancer_listener" "https" {
  service_name              = var.project_id
  loadbalancer_id           = ovh_cloud_loadbalancer.this.id
  name                      = "${var.app_name}-https"
  protocol                  = "TERMINATED_HTTPS"
  protocol_port             = 443
  default_pool_id           = ovh_cloud_loadbalancer_pool.web.id
  default_tls_container_ref = data.ovh_cloud_key_manager_container.certificate.current_state.container_ref
  tls_versions              = ["TLSv1.2", "TLSv1.3"]
  # Only the allowed sources (Cloudflare) reach the load balancer.
  allowed_cidrs = local.allow_any ? ["0.0.0.0/0"] : local.allowed_cidrs

  insert_headers = {
    x_forwarded_for   = true
    x_forwarded_port  = true
    x_forwarded_proto = true
  }
}
