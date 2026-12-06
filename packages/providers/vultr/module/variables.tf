variable "name" {
  description = "Instance label and hostname; also prefixes the firewall group and SSH key names."
  type        = string
}

variable "location" {
  description = "Vultr region code, for example fra, sto, ewr, sjc or sgp."
  type        = string
}

variable "server_type" {
  description = "Vultr plan id, for example vc2-1c-2gb."
  type        = string
}

variable "image" {
  description = "Vultr operating system id as a string, for example 2284 (Ubuntu 24.04 LTS x64)."
  type        = string
}

variable "backups" {
  description = "Whether Vultr automatic backups are enabled (+20% of the instance price)."
  type        = bool
  default     = false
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
  description = "Whether the server serves the web: false leaves ports 80 and 443 closed, in the cloud firewall and in ufw."
  type        = bool
  default     = true
}

variable "wireguard_port" {
  description = "UDP port of the app's private WireGuard network, open to everyone; null for none."
  type        = number
  default     = null
}

variable "ssh_key_id" {
  description = "Id of the deploy key when another server of the app already holds it (one key serves all of them); null creates the key here."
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
