variable "app_name" {
  type = string
}

variable "size" {
  type = string
}

variable "network_id" {
  type = string
}

variable "server_ips" {
  type = list(string)
}

variable "target_port" {
  type = number
}

variable "health_port" {
  type    = number
  default = null
}

variable "health_path" {
  type = string
}

variable "certificate_name" {
  type = string
}
