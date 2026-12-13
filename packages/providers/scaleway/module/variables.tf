variable "name" {
  description = "Instance name; also prefixes the security group name."
  type        = string
}

variable "location" {
  description = "Scaleway availability zone (fr-par-1, fr-par-2, nl-ams-1, nl-ams-2, pl-waw-1 or pl-waw-2)."
  type        = string

  validation {
    condition     = contains(["fr-par-1", "fr-par-2", "nl-ams-1", "nl-ams-2", "pl-waw-1", "pl-waw-2"], var.location)
    error_message = "Scaleway location must be one of the OpsCrew-supported local-SSD zones: fr-par-1, fr-par-2, nl-ams-1, nl-ams-2, pl-waw-1, pl-waw-2."
  }
}

variable "server_type" {
  description = "Scaleway commercial instance type (for example DEV1-S, DEV1-M or GP1-XS)."
  type        = string
}

variable "image" {
  description = "Scaleway Marketplace image label or UUID (for example ubuntu_noble)."
  type        = string
}

variable "ssh_public_key" {
  description = "Public half of the OpsCrew deploy key (ssh-ed25519 ...)."
  type        = string
}

variable "check_key_line" {
  description = "The scheduled check's authorized_keys line for the deploy user (its key, restricted to OpsCrew's read-only command for the disk and the scheduled snapshots), written at the first boot; empty for none."
  type        = string
  default     = ""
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
  description = "The app's own tag, for example opscrew-app:shop, assigned to the instance; OpsCrew finds the app's instances by it."
  type        = string
}

variable "shared_tags" {
  description = "Tags shared by every OpsCrew-managed instance (for example managed-by:opscrew)."
  type        = list(string)
  default     = ["managed-by:opscrew"]
}

variable "web" {
  description = "Whether the server serves the web: false leaves ports 80 and 443 closed, in the cloud security group and in ufw."
  type        = bool
  default     = true
}

variable "wireguard_port" {
  description = "UDP port of the app's private WireGuard network, open to everyone; null for none."
  type        = number
  default     = null
}

variable "ssh_key_id" {
  description = "Public half of the deploy key when another server of the app already passes it; null uses ssh_public_key directly."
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

variable "volume_ids" {
  description = "Additional Scaleway Block Storage volume IDs attached to this instance."
  type        = list(string)
  default     = []
}
