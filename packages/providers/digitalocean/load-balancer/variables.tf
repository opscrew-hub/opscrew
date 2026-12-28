variable "app_name" {
  description = "App name used to name the DigitalOcean Load Balancer."
  type        = string
}

variable "region" {
  description = "DigitalOcean region slug (for example fra1, nyc3)."
  type        = string
}

variable "size_unit" {
  description = "Number of DigitalOcean Load Balancer nodes ($12/mo per node)."
  type        = number
  default     = 1
}

variable "algorithm" {
  description = "Load-balancing algorithm (round_robin or least_connections)."
  type        = string
  default     = "round_robin"
}

variable "droplet_ids" {
  description = "List of DigitalOcean Droplet IDs running web copies."
  type        = list(number)
}

variable "domains" {
  description = "Hostnames served by the load balancer."
  type        = list(string)
}

variable "certificate_name" {
  description = "Name of the pre-uploaded Cloudflare Origin CA certificate in DigitalOcean."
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
  description = "HTTP health-check path probed on target_port."
  type        = string
  default     = "/health"
}

variable "health_interval_seconds" {
  description = "Interval in seconds between target health checks."
  type        = number
  default     = 15
}

variable "allowed_cidrs" {
  description = "Public source CIDR ranges allowed to reach the load balancer on port 443 (IPv6 entries are ignored because DigitalOcean LB firewalls are IPv4-only; empty or 0.0.0.0/0 allows all)."
  type        = list(string)
  default     = []
}
