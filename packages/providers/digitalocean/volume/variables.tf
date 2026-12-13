variable "name" {
  type        = string
  description = "Volume name (<app>-<server>-volume)."
}

variable "region" {
  type        = string
  description = "DigitalOcean region where the volume is created (same as its Droplet)."
}

variable "size_gb" {
  type        = number
  description = "Volume size in GB (1 to 16384). Can only grow."
}

variable "droplet_id" {
  type        = number
  description = "DigitalOcean Droplet ID to attach the volume to."
}

variable "tags" {
  type        = list(string)
  default     = []
  description = "Tags applied to the DigitalOcean volume."
}
