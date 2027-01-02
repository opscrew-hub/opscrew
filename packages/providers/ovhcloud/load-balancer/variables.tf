variable "app_name" {
  description = "App name used to name the load balancer."
  type        = string
}

variable "project_id" {
  description = "Id of the Public Cloud project."
  type        = string
}

variable "location" {
  description = "OVHcloud Public Cloud region of the load balancer: the app's servers', for example GRA11."
  type        = string
}

variable "size" {
  description = "Size of the load balancer (SMALL, MEDIUM, LARGE or XL); another size replaces it."
  type        = string
  default     = "SMALL"
}

variable "algorithm" {
  description = "Load-balancing algorithm (ROUND_ROBIN or LEAST_CONNECTIONS)."
  type        = string
  default     = "ROUND_ROBIN"
}

variable "gateway_range" {
  description = "IPv4 range of the load balancer's own network, which has the gateway and no server."
  type        = string
}

variable "servers_subnet_id" {
  description = "Id of the subnet the servers are in."
  type        = string
}

variable "servers" {
  description = "The web servers' addresses in the private network, by server name."
  type        = map(string)
}

variable "domains" {
  description = "Hostnames served by the load balancer (the first is the health check's Host header)."
  type        = list(string)
}

variable "certificate_id" {
  description = "Id of the Key Manager container OpsCrew put the certificate and its key in."
  type        = string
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
