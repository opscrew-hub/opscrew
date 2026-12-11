variable "name" {
  description = "Server name (recorded in the SCP nickname tag and firewall name)."
  type        = string
}

variable "location" {
  description = "netcup datacenter code where you ordered the server, for example NUE, VIE, AMS, MNZ, SIN or EU."
  type        = string
}

variable "server_type" {
  description = "netcup G12.5 plan id you ordered, for example vps-500-g12.5 or rs-1000-g12.5."
  type        = string
}

variable "image" {
  description = "Operating system image label (Ubuntu 24.04)."
  type        = string
}

variable "ssh_public_key" {
  description = "Public half of the OpsCrew deploy key (ssh-ed25519 ...), registered in SCP at adoption and installed on the server by the host plans."
  type        = string
}

variable "ssh_allowed_cidrs" {
  description = "Networks allowed to reach SSH (port 22); empty for no SSH rule (public SSH closed)."
  type        = list(string)
  default     = ["0.0.0.0/0", "::/0"]
}

variable "http_allowed_cidrs" {
  description = "Networks allowed to reach HTTP/HTTPS (ports 80 and 443)."
  type        = list(string)
  default     = ["0.0.0.0/0", "::/0"]
}

variable "app_tag" {
  description = "The app's own tag, for example opscrew-app:shop, recorded on the adopted netcup server."
  type        = string
}

variable "web" {
  description = "Whether the server serves the web: false leaves ports 80 and 443 closed in the netcup firewall."
  type        = bool
  default     = true
}

variable "wireguard_port" {
  description = "UDP port of the app's private WireGuard network, open to everyone; null for none."
  type        = number
  default     = null
}

variable "server_id" {
  description = "Numeric netcup SCP server id of the server you ordered, which OpsCrew adopts once the plan is approved."
  type        = string

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.server_id))
    error_message = "server_id must be a positive numeric netcup SCP server id."
  }
}

variable "ipv4_address" {
  description = "Public IPv4 address of the server, as netcup's SCP reports it."
  type        = string

  validation {
    condition     = can(cidrhost("${var.ipv4_address}/32", 0))
    error_message = "ipv4_address must be an IPv4 address."
  }
}

variable "ipv6_address" {
  description = "Public IPv6 address of the server as netcup's SCP reports it, or null when it has none."
  type        = string
  default     = null
}

variable "public_ports" {
  description = "Additional public TCP/UDP ports opened on the server firewall (0.0.0.0/0 and ::/0)."
  type = list(object({
    port     = number
    protocol = string
  }))
  default = []

  validation {
    condition = alltrue([
      for p in var.public_ports :
      p.port >= 1 && p.port <= 65535 && floor(p.port) == p.port && contains(["tcp", "udp"], p.protocol)
    ])
    error_message = "Each entry in public_ports must have a whole-number port from 1 to 65535 and protocol \"tcp\" or \"udp\"."
  }
}
