# The DNS record of an app served by an Ingress controller that already runs: at the address its load
# balancer has, which some clouds give as an IP address and others (AWS) as a hostname.
locals {
  ipv4 = can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}$", var.address))
  ipv6 = can(regex(":", var.address))
  type = local.ipv4 ? "A" : (local.ipv6 ? "AAAA" : "CNAME")
}

resource "cloudflare_dns_record" "app" {
  zone_id = var.zone_id
  name    = var.domain
  type    = local.type
  content = var.address
  ttl     = 1
  proxied = var.proxied
  comment = "Managed by OpsCrew"
}

resource "cloudflare_dns_record" "www" {
  count   = var.www ? 1 : 0
  zone_id = var.zone_id
  name    = "www.${var.domain}"
  type    = "CNAME"
  content = var.domain
  ttl     = 1
  proxied = var.proxied
  comment = "Managed by OpsCrew"
}
