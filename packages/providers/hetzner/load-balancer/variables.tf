variable "app_name" {
  description = "App name used to name and label the Hetzner Cloud Load Balancer."
  type        = string
}

variable "location" {
  description = "Hetzner Cloud location (for example nbg1, fsn1, hel1)."
  type        = string
}

variable "load_balancer_type" {
  description = "Hetzner Cloud Load Balancer type (lb11, lb21, lb31)."
  type        = string
  default     = "lb11"
}

variable "algorithm" {
  description = "Load-balancing algorithm (round_robin or least_connections)."
  type        = string
  default     = "round_robin"
}

variable "server_targets" {
  description = "Map of web server name to Hetzner Cloud server ID and deterministic private IP on 10.10.1.0/24."
  type = map(object({
    server_id  = number
    private_ip = string
  }))
}

variable "load_balancer_private_ip" {
  description = "Deterministic private IP for the load balancer inside 10.10.1.0/24."
  type        = string
  default     = "10.10.1.2"
}

variable "domains" {
  description = "Hostnames served by the load balancer (used for HTTP health check Host header)."
  type        = list(string)
}

variable "certificate_name" {
  description = "Name of the pre-uploaded Cloudflare Origin CA certificate in Hetzner Cloud."
  type        = string
}

variable "target_port" {
  description = "Private HTTP port on each web server's app-proxy."
  type        = number
  default     = 18090
}

variable "health_port" {
  description = "Optional private HTTP port probed for target health checks (defaults to target_port; set to 18091 when the health gate is enabled)."
  type        = number
  default     = null
}

variable "health_path" {
  description = "HTTP path probed on target_port for target health checks (expects 2xx)."
  type        = string
  default     = "/health"
}

variable "health_interval_seconds" {
  description = "Interval in seconds between target health probes."
  type        = number
  default     = 15
}
