variable "name" {
  type        = string
  description = "Volume name (<app>-<server>-volume)."
}

variable "server_id" {
  type        = string
  description = "IONOS Cloud datacenter/server ID (<datacenter_id>/<server_id>)."
}

variable "size_gb" {
  type        = number
  description = "Volume size in GB (1 to 4096). Can only grow."
}
