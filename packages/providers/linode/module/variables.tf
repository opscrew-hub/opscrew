variable "name" {
  description = "Instance label; also prefixes the Cloud Firewall label."
  type        = string
}

variable "location" {
  description = "Linode region id, for example eu-central, se-sto, us-east, us-west or ap-south."
  type        = string
}

variable "server_type" {
  description = "Linode plan id, for example g6-standard-1."
  type        = string
}

variable "image" {
  description = "Linode image id, for example linode/ubuntu24.04."
  type        = string
}

variable "backups" {
  description = "Whether Linode automated backups are enabled."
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

variable "private_ip" {
  description = "Whether the server has a private IPv4 address in the region's network, for a load balancer. It can't be taken away again."
  type        = bool
  default     = false
}

variable "load_balancer_cidr" {
  description = "Network the app's load balancer connects from, which then reaches load_balancer_port; null for none."
  type        = string
  default     = null
}

variable "load_balancer_port" {
  description = "Private HTTP port the load balancer forwards to."
  type        = number
  default     = 18090
}
