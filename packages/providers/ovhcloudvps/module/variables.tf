variable "name" {
  type        = string
  description = "Short app server name."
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
  description = "OVHcloud VPS image id resolved for var.image before the plan, required with public_ssh_key."
}

variable "admin_ssh_public_key" {
  type        = string
  sensitive   = true
  description = "Public SSH key pre-installed on the VPS for OpsCrew's host plans."
}

variable "app_tag" {
  type        = string
  description = "OpsCrew ownership label stored as the VPS display name (opscrew-app:<app>)."
}
