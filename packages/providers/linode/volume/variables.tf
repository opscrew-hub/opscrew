variable "label" {
  type        = string
  description = "Volume label (<app>-<server>-volume)."
}

variable "region" {
  type        = string
  description = "Linode region where the volume is created (same as its Linode)."
}

variable "size_gb" {
  type        = number
  description = "Volume size in GB (10 to 10240). Can only grow."
}

variable "linode_id" {
  type        = number
  description = "Linode instance ID to attach the volume to."
}

variable "tags" {
  type        = list(string)
  default     = []
  description = "Tags applied to the Linode volume."
}
