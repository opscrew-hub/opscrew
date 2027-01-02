variable "app_name" {
  description = "App name used to name the load balancer."
  type        = string
}

variable "location" {
  description = "UpCloud zone of the load balancer: the app's servers', for example de-fra1."
  type        = string
}

variable "size" {
  description = "UpCloud's plan for the load balancer: production-small (2 nodes) or production-medium (5 nodes)."
  type        = string
  default     = "production-small"
}

variable "servers_network_id" {
  description = "UUID of the private network the servers are in."
  type        = string
}

variable "servers" {
  description = "The web servers' addresses in the private network, by server name."
  type        = map(string)
}

variable "certificate_id" {
  description = "UUID of the certificate bundle OpsCrew made with the certificate and its key."
  type        = string
}

variable "allowed_cidrs" {
  description = "Source ranges that reach the app through port 443 (0.0.0.0/0 for everyone); IPv6 ranges are left out, since the load balancer has an IPv4 address only."
  type        = list(string)
}

variable "target_port" {
  description = "Private HTTP port on each web server's app-proxy."
  type        = number
  default     = 18090
}

variable "health_path" {
  description = "HTTP path the health check asks for on target_port; a healthy server answers 200."
  type        = string
  default     = "/health"
}

variable "health_interval_seconds" {
  description = "Seconds between two health checks of a server."
  type        = number
  default     = 15
}

variable "max_sessions" {
  description = "Requests one server takes at a time before UpCloud queues the next; 50000 is what one node of a production plan carries."
  type        = number
  default     = 50000
}
