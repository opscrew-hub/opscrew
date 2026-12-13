variable "name" {
  type        = string
  description = "Volume name (<app>-<server>-volume)."
}

variable "zone" {
  type        = string
  description = "Scaleway availability zone where the block volume is created (same as its instance)."
}

variable "size_gb" {
  type        = number
  description = "Volume size in GB (5 to 15000). Can only grow."
}

variable "tags" {
  type        = list(string)
  default     = []
  description = "Tags applied to the Scaleway block volume."
}
