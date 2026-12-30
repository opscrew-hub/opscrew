variable "zone_id" {
  description = "Cloudflare zone id of the domain."
  type        = string
}

variable "domain" {
  description = "Hostname of the app, for example app.example.com."
  type        = string
}

variable "address" {
  description = "Public address of the Ingress controller's load balancer: an IPv4 or IPv6 address, or a hostname."
  type        = string
}

variable "proxied" {
  description = "Proxy traffic through Cloudflare."
  type        = bool
  default     = false
}

variable "www" {
  description = "Also serve www.<domain>."
  type        = bool
  default     = false
}
