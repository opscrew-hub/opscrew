variable "app_name" {
  description = "App name used to name the load balancer."
  type        = string
}

variable "location" {
  description = "Scaleway zone of the load balancer: the app's servers' (for example fr-par-1)."
  type        = string
}

variable "load_balancer_type" {
  description = "Scaleway Load Balancer type (LB-S, LB-GP-M or LB-GP-L)."
  type        = string
  default     = "LB-S"
}

variable "algorithm" {
  description = "Load-balancing algorithm (roundrobin or leastconn)."
  type        = string
  default     = "roundrobin"
}

variable "private_network_id" {
  description = "Id of the private network the servers are in."
  type        = string
}

variable "load_balancer_private_ip" {
  description = "The load balancer's address in the private network."
  type        = string
}

variable "server_ips" {
  description = "The web servers' addresses in the private network."
  type        = list(string)
}

variable "domains" {
  description = "Hostnames served by the load balancer (the first is the health check's Host header)."
  type        = list(string)
}

variable "certificate_id" {
  description = "Id of the certificate OpsCrew uploaded to this load balancer; null before that, without HTTPS."
  type        = string
  default     = null
}

variable "allowed_cidrs" {
  description = "Source ranges that reach port 443 (0.0.0.0/0 for everyone); IPv6 ranges are left out, since the load balancer has an IPv4 address only."
  type        = list(string)
}

variable "target_port" {
  description = "Private HTTP port on each web server's app-proxy."
  type        = number
  default     = 18090
}

variable "health_port" {
  description = "Private HTTP port the health check asks (default: target_port; 18091 with the health gate)."
  type        = number
  default     = null
}

variable "health_path" {
  description = "HTTP path the health check asks for; a healthy server answers 200."
  type        = string
  default     = "/health"
}

variable "health_interval_seconds" {
  description = "Seconds between two health checks of a server."
  type        = number
  default     = 15
}

variable "tags" {
  description = "Tags added to every resource."
  type        = list(string)
  default     = []
}
