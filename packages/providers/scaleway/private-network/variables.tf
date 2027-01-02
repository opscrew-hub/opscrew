variable "app_name" {
  description = "App name used to name the network."
  type        = string
}

variable "location" {
  description = "Scaleway zone of the app's servers (for example fr-par-1)."
  type        = string
}

variable "range" {
  description = "The network's IPv4 range."
  type        = string
}

variable "servers" {
  description = "The servers in the network by name: their Scaleway id and their private address."
  type = map(object({
    server_id  = string
    private_ip = string
  }))
}

variable "tags" {
  description = "Tags added to every resource."
  type        = list(string)
  default     = []
}
