variable "app_name" {
  description = "App name used to name the load balancer."
  type        = string
}

variable "location" {
  description = "Linode region of the load balancer: the app's servers'."
  type        = string
}

variable "load_balancer_type" {
  description = "NodeBalancer type (common)."
  type        = string
  default     = "common"
}

variable "algorithm" {
  description = "Load-balancing algorithm (roundrobin or leastconn)."
  type        = string
  default     = "roundrobin"
}

variable "servers" {
  description = "The web servers' private IPv4 addresses, by server."
  type        = map(string)
}

variable "certificate" {
  description = "The app's Cloudflare origin certificate (PEM); null on a computer without it, which then changes nothing."
  type        = string
  default     = null
}

variable "certificate_key" {
  description = "That certificate's private key (PEM)."
  type        = string
  default     = null
  sensitive   = true
}

variable "allowed_cidrs" {
  description = "Source ranges that reach port 443."
  type        = list(string)
}

variable "target_port" {
  description = "Private HTTP port on each web server's app-proxy, which the health check asks too."
  type        = number
  default     = 18090
}

variable "health_path" {
  description = "HTTP path the health check asks for; a server that may take requests answers 200."
  type        = string
}

variable "health_interval_seconds" {
  description = "Seconds between two health checks of a server."
  type        = number
  default     = 15
}

variable "tags" {
  description = "Tags added to every resource that takes them."
  type        = list(string)
  default     = []
}
