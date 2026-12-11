variable "name" {
  type        = string
  description = "Volume name (<app>-<server>-volume)."
}

variable "location" {
  type        = string
  description = "Hetzner Cloud location where the volume is created (same as its server)."
}

variable "size_gb" {
  type        = number
  description = "Volume size in GB (10 to 10240). Can only grow."
}

variable "server_id" {
  type        = number
  description = "Hetzner Cloud server ID to attach the volume to."
}

variable "delete_protection" {
  type        = bool
  default     = true
  description = "Enable Hetzner Cloud delete protection on the volume."
}

variable "labels" {
  type        = map(string)
  default     = {}
  description = "Labels applied to the Hetzner Cloud volume."
}
