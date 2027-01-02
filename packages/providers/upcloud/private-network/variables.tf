variable "app_name" {
  description = "App name used to name the network."
  type        = string
}

variable "location" {
  description = "UpCloud zone of the app's servers, for example de-fra1."
  type        = string
}

variable "range" {
  description = "The network's IPv4 range."
  type        = string
}
