variable "name" {
  type        = string
  description = "Volume name (<app>-<server>-volume)."
}

variable "project_id" {
  type        = string
  description = "OVHcloud Public Cloud project ID."
}

variable "location" {
  type        = string
  description = "OVHcloud Public Cloud region (same as its server)."
}

variable "size_gb" {
  type        = number
  description = "Volume size in GB (10 to 12000). Can only grow."
}
