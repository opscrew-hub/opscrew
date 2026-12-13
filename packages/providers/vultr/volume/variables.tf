variable "label" {
  type        = string
  description = "Volume label (<app>-<server>-volume)."
}

variable "region" {
  type        = string
  description = "Vultr region code where the block storage volume is created (same as its instance)."
}

variable "size_gb" {
  type        = number
  description = "Volume size in GB (1 to 10240 for NVMe). Can only grow."
}

variable "instance_id" {
  type        = string
  description = "Vultr instance ID to attach the block storage volume to."
}
