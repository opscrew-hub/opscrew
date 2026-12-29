# Managed by OpsCrew (Feature 058): Hetzner Cloud Load Balancer terminating TLS with the app's
# Cloudflare Origin CA certificate (uploaded via Hetzner's API and looked up by data source so no
# private key ever enters Terraform/OpenTofu state) and forwarding plain HTTP over a private
# hcloud_network to each web server's app-proxy (:18090). Copies open no public web ports.
locals {
  network_zone = (
    var.location == "ash" ? "us-east" :
    var.location == "hil" ? "us-west" :
    var.location == "sin" ? "ap-southeast" :
    "eu-central"
  )
}

data "hcloud_certificate" "app" {
  name = var.certificate_name
}

resource "hcloud_network" "lb" {
  name     = "${var.app_name}-lb-net"
  ip_range = "10.10.0.0/16"
  labels = {
    managed_by = "opscrew"
    app        = var.app_name
  }
}

resource "hcloud_network_subnet" "lb" {
  network_id   = hcloud_network.lb.id
  type         = "cloud"
  network_zone = local.network_zone
  ip_range     = "10.10.1.0/24"
}

resource "hcloud_server_network" "servers" {
  for_each   = var.server_targets
  server_id  = each.value.server_id
  network_id = hcloud_network.lb.id
  ip         = each.value.private_ip
  depends_on = [hcloud_network_subnet.lb]
}

resource "hcloud_load_balancer" "app" {
  name               = "${var.app_name}-lb"
  load_balancer_type = var.load_balancer_type
  location           = var.location

  algorithm {
    type = var.algorithm
  }

  labels = {
    managed_by = "opscrew"
    app        = var.app_name
  }
}

resource "hcloud_load_balancer_network" "app" {
  load_balancer_id = hcloud_load_balancer.app.id
  network_id       = hcloud_network.lb.id
  ip               = var.load_balancer_private_ip
  depends_on       = [hcloud_network_subnet.lb]
}

resource "hcloud_load_balancer_target" "servers" {
  for_each         = var.server_targets
  type             = "server"
  load_balancer_id = hcloud_load_balancer.app.id
  server_id        = each.value.server_id
  use_private_ip   = true
  depends_on       = [hcloud_load_balancer_network.app, hcloud_server_network.servers]
}

resource "hcloud_load_balancer_service" "https" {
  load_balancer_id = hcloud_load_balancer.app.id
  protocol         = "https"
  listen_port      = 443
  destination_port = var.target_port
  proxyprotocol    = false

  http {
    certificates  = [data.hcloud_certificate.app.id]
    redirect_http = false
  }

  health_check {
    protocol = "http"
    port     = coalesce(var.health_port, var.target_port)
    interval = var.health_interval_seconds
    timeout  = 5
    retries  = 3
    http {
      domain       = var.domains[0]
      path         = var.health_path
      status_codes = ["2??"]
      tls          = false
    }
  }
}
