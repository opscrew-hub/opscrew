variable "title" {
  type        = string
  description = "Storage title (<app>-<server>-volume)."
}

variable "zone" {
  type        = string
  description = "UpCloud zone where the storage is created (same as its server)."
}

variable "size_gb" {
  type        = number
  description = "Storage size in GiB (1 to 4096, 1 GiB steps). Can only grow."
}

variable "labels" {
  type        = map(string)
  default     = {}
  description = "Labels applied to the UpCloud storage."
}
