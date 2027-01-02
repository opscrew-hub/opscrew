variable "name" {
  description = "Server name; also prefixes the firewall and SSH key names."
  type        = string
}

variable "location" {
  description = "FixtureCloud location, for example fra1."
  type        = string
}

variable "server_type" {
  description = "FixtureCloud size, for example fx-2c-4g."
  type        = string
}

variable "image" {
  description = "Operating system image."
  type        = string
  default     = "ubuntu-24.04"
}

variable "backups" {
  description = "Enable FixtureCloud automated backups."
  type        = bool
  default     = false
}

variable "ssh_public_key" {
  description = "Public half of the OpsCrew deploy key (ssh-ed25519 ...)."
  type        = string
}

variable "check_key_line" {
  description = "The scheduled check's authorized_keys line for the deploy user, written at the first boot; empty for none."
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

variable "delete_protection" {
  description = "Protect the server against accidental deletion."
  type        = bool
  default     = true
}

variable "labels" {
  description = "Labels added to every resource."
  type        = map(string)
  default     = {}
}

variable "web" {
  description = "Whether the server serves the web: false leaves ports 80 and 443 closed."
  type        = bool
  default     = true
}

variable "wireguard_port" {
  description = "UDP port of the app's private WireGuard network, open to everyone; null for none."
  type        = number
  default     = null
}

variable "ssh_key_id" {
  description = "Id of the deploy key when another server of the app already holds it; null creates the key here."
  type        = string
  default     = null
}

variable "private_ip" {
  description = "The server's address in the app's private network behind a load balancer; null for none."
  type        = string
  default     = null
}
