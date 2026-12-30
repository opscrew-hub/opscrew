variable "account_id" {
  description = "Cloudflare account id (Access belongs to the account)."
  type        = string
}

variable "app_name" {
  description = "App name, used in the names of the Access applications, policies and service token."
  type        = string
}

variable "service_hostname" {
  description = "Hostname of the service the deploy workflow reaches with the service token through the tunnel (SSH, or Portainer's webhook); null for none. Only the service token gets through."
  type        = string
  default     = null
}

variable "service_label" {
  description = "What service_hostname serves, in the name of its Access application: OpsCrew <label> (<app_name>), for example SSH or Portainer webhook."
  type        = string
  default     = "SSH"
}

variable "portainer_hostname" {
  description = "Hostname Portainer is served on through the tunnel; null for none. Only portainer_allowed_emails get through, after a one-time PIN."
  type        = string
  default     = null
}

variable "portainer_allowed_emails" {
  description = "Email addresses Access lets through to Portainer."
  type        = list(string)
  default     = []
}

variable "beszel_hostname" {
  description = "Hostname Beszel's dashboard is served on through the tunnel; null for none. Only beszel_allowed_emails get through, after a one-time PIN."
  type        = string
  default     = null
}

variable "beszel_allowed_emails" {
  description = "Email addresses Access lets through to Beszel's dashboard."
  type        = list(string)
  default     = []
}

variable "app_hostnames" {
  description = "App hostnames protected by Cloudflare Access (for example a Worker's domain and www., or a proxied/preview environment); empty for none."
  type        = list(string)
  default     = []
}

variable "app_bypass_hostname" {
  description = "Hostname under a wildcard of app_hostnames that Access lets everyone reach, because what it serves checks its own token (a preview gate); null for none."
  type        = string
  default     = null
}

variable "app_allowed_emails" {
  description = "Email addresses Access lets through to app_hostnames."
  type        = list(string)
  default     = []
}

variable "app_health_path" {
  description = "Exact health-check path (for example /health) to bypass in Cloudflare Access so uptime checks pass without login; null or \"/\" disables the bypass."
  type        = string
  default     = null
}

variable "app_version_path" {
  description = "Exact version-check path (for example /.well-known/opscrew-version) to bypass in Cloudflare Access on Portainer Swarm so staged deploy checks pass without login; null disables the bypass."
  type        = string
  default     = null
}

variable "one_time_pin_identity_provider_id" {
  description = "Id of the account's one-time PIN login method, used by Portainer, Beszel and app Access applications."
  type        = string
  default     = null
}

variable "applications" {
  description = "Create the Access applications. False keeps only the policies and the service token, for a zone that is not active yet (Cloudflare refuses applications there); the hostnames' records must then wait too, or they are public."
  type        = bool
  default     = true
}

variable "admin_pages" {
  description = "Public admin pages behind Cloudflare Access: each page name maps to its own HTTPS hostname and allowed email addresses."
  type = map(object({
    hostname       = string
    allowed_emails = list(string)
  }))
  default = {}
}
