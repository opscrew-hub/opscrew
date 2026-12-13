variable "name" {
  type        = string
  description = "OpsCrew server name (the app's name, or <app>-<server> for an extra server), used to label OpsCrew's host-plan firewall."
}

variable "location" {
  type        = string
  description = "OVHcloud VPS datacenter code (for example DE, GRA, SBG, WAW, BHS, SGP or SYD)."
}

variable "server_type" {
  type        = string
  description = "OVHcloud VPS plan code (for example vps-2027-model1)."
}

variable "image" {
  type        = string
  description = "OS name passed as the vps_os order configuration (for example Ubuntu 24.04)."
}

variable "image_id" {
  type        = string
  default     = ""
  description = "OVHcloud VPS image id resolved from /vps/{serviceName}/images/available after the order plan; empty during the initial order plan and set on the rebuild plan alongside admin_ssh_public_key."
}

variable "admin_ssh_public_key" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Public SSH key installed on the VPS during the rebuild plan for OpsCrew's host plans."
}

variable "ssh_allowed_cidrs" {
  type        = list(string)
  default     = []
  description = "CIDRs allowed to reach SSH (port 22) in OpsCrew's host-plan firewall."
}

variable "http_allowed_cidrs" {
  type        = list(string)
  default     = []
  description = "CIDRs allowed to reach HTTP/HTTPS (ports 80 and 443) in OpsCrew's host-plan firewall."
}

variable "web" {
  type        = bool
  default     = true
  description = "Whether the VPS serves web traffic on ports 80 and 443."
}

variable "wireguard_port" {
  type        = number
  default     = null
  description = "Optional UDP WireGuard port when the VPS joins a private mesh."
}

variable "public_ports" {
  type = list(object({
    port     = number
    protocol = string
  }))
  default     = []
  description = "Additional plan-declared public TCP/UDP ports opened on the VPS firewall."
}

variable "app_tag" {
  type        = string
  description = "OpsCrew ownership label stored as the VPS display name (opscrew-app:<app>)."
}
