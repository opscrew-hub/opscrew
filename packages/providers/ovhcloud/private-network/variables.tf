variable "app_name" {
  description = "App name used to name the network."
  type        = string
}

variable "project_id" {
  description = "Id of the Public Cloud project."
  type        = string
}

variable "location" {
  description = "OVHcloud Public Cloud region of the app's servers, for example GRA11."
  type        = string
}

variable "range" {
  description = "The network's IPv4 range."
  type        = string
}

variable "load_balancer_range" {
  description = "The part of the range OVHcloud gives addresses from: the load balancer's machines only."
  type        = string
}
