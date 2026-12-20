variable "account_id" {
  description = "Cloudflare account id (the Worker belongs to the account)."
  type        = string
}

variable "zone_id" {
  description = "Cloudflare zone id of the domain."
  type        = string
  default     = ""
}

variable "worker" {
  description = "Name of the Worker, unique in the account, for example example-app."
  type        = string
}

variable "domain" {
  description = "Hostname of the app, for example app.example.com."
  type        = string
  default     = ""
}

variable "workers_dev_subdomain" {
  description = "Account's workers.dev subdomain, used for the url output when no custom domain is configured."
  type        = string
  default     = ""
}

variable "www" {
  description = "Also serve www.<domain>."
  type        = bool
  default     = false
}

variable "workers_dev" {
  description = "Serve the Worker on its workers.dev address."
  type        = bool
  default     = false
}

variable "preview_urls" {
  description = "Give each version of the Worker its own preview URL."
  type        = bool
  default     = false
}

variable "custom_domains" {
  description = "Give the Worker its custom domains; false while a move between site hosts leaves the hostnames with the other host."
  type        = bool
  default     = true

  validation {
    condition     = !var.custom_domains || (var.zone_id != "" && var.domain != "")
    error_message = "zone_id and domain must be non-empty when custom_domains is true."
  }
}
