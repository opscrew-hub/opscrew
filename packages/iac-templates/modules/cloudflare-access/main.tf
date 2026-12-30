# Cloudflare Access in front of the hostnames the tunnel serves:
# - The service the deploy workflow reaches (SSH, or Portainer's webhook): a Service Auth policy
#   that lets exactly one service token through.
# - Portainer (opt-in): the listed email addresses, after a one-time PIN sent to that address.
# - Beszel's dashboard (opt-in): the same, with its own list.
# The account's Zero Trust organization and its one-time PIN login method are shared by every
# OpsCrew app in the account, so OpsCrew creates them outside this configuration.
# With applications = false the policies and the service token exist without their applications
# (Cloudflare refuses Access applications on a zone that is not active yet).
locals {
  service     = var.service_hostname != null
  portainer   = var.portainer_hostname != null
  beszel      = var.beszel_hostname != null
  app         = length(var.app_hostnames) > 0
  app_health  = local.app && var.app_health_path != null && var.app_health_path != "" && var.app_health_path != "/"
  app_version = local.app && var.app_version_path != null && var.app_version_path != "" && var.app_version_path != "/"
  app_bypass  = local.app && var.app_bypass_hostname != null
}

resource "cloudflare_zero_trust_access_service_token" "ssh" {
  count      = local.service ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew deploy (${var.app_name})"
  # Deploys must not stop working when a token expires; rotate it by re-running provision.
  duration = "forever"
}

resource "cloudflare_zero_trust_access_policy" "ssh" {
  count      = local.service ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew deploy (${var.app_name})"
  decision   = "non_identity"
  include = [
    { service_token = { token_id = cloudflare_zero_trust_access_service_token.ssh[0].id } },
  ]
}

resource "cloudflare_zero_trust_access_application" "ssh" {
  count                     = local.service && var.applications ? 1 : 0
  account_id                = var.account_id
  name                      = "OpsCrew ${var.service_label} (${var.app_name})"
  type                      = "self_hosted"
  domain                    = var.service_hostname
  destinations              = [{ type = "public", uri = var.service_hostname }]
  app_launcher_visible      = false
  service_auth_401_redirect = true
  session_duration          = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.ssh[0].id, precedence = 1 },
  ]
}

resource "cloudflare_zero_trust_access_policy" "portainer" {
  count      = local.portainer ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew Portainer (${var.app_name})"
  decision   = "allow"
  include    = [for email in var.portainer_allowed_emails : { email = { email = email } }]
}

resource "cloudflare_zero_trust_access_application" "portainer" {
  count                     = local.portainer && var.applications ? 1 : 0
  account_id                = var.account_id
  name                      = "OpsCrew Portainer (${var.app_name})"
  type                      = "self_hosted"
  domain                    = var.portainer_hostname
  destinations              = [{ type = "public", uri = var.portainer_hostname }]
  allowed_idps              = [var.one_time_pin_identity_provider_id]
  auto_redirect_to_identity = true
  app_launcher_visible      = false
  session_duration          = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.portainer[0].id, precedence = 1 },
  ]
}

resource "cloudflare_zero_trust_access_policy" "beszel" {
  count      = local.beszel ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew Beszel (${var.app_name})"
  decision   = "allow"
  include    = [for email in var.beszel_allowed_emails : { email = { email = email } }]
}

resource "cloudflare_zero_trust_access_application" "beszel" {
  count                     = local.beszel && var.applications ? 1 : 0
  account_id                = var.account_id
  name                      = "OpsCrew Beszel (${var.app_name})"
  type                      = "self_hosted"
  domain                    = var.beszel_hostname
  destinations              = [{ type = "public", uri = var.beszel_hostname }]
  allowed_idps              = [var.one_time_pin_identity_provider_id]
  auto_redirect_to_identity = true
  app_launcher_visible      = false
  session_duration          = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.beszel[0].id, precedence = 1 },
  ]
}

resource "cloudflare_zero_trust_access_policy" "app" {
  count      = local.app ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew app (${var.app_name})"
  decision   = "allow"
  include    = [for email in var.app_allowed_emails : { email = { email = email } }]
}

resource "cloudflare_zero_trust_access_application" "app" {
  count                     = local.app && var.applications ? 1 : 0
  account_id                = var.account_id
  name                      = "OpsCrew app (${var.app_name})"
  type                      = "self_hosted"
  domain                    = var.app_hostnames[0]
  destinations              = [for hostname in var.app_hostnames : { type = "public", uri = hostname }]
  allowed_idps              = [var.one_time_pin_identity_provider_id]
  auto_redirect_to_identity = true
  app_launcher_visible      = false
  session_duration          = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.app[0].id, precedence = 1 },
  ]
}

resource "cloudflare_zero_trust_access_policy" "app_health" {
  count      = local.app_health ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew app health bypass (${var.app_name})"
  decision   = "bypass"
  include    = [{ everyone = {} }]
}

resource "cloudflare_zero_trust_access_application" "app_health" {
  count                = local.app_health && var.applications ? 1 : 0
  account_id           = var.account_id
  name                 = "OpsCrew app health (${var.app_name})"
  type                 = "self_hosted"
  domain               = "${var.app_hostnames[0]}${var.app_health_path}"
  destinations         = [for hostname in var.app_hostnames : { type = "public", uri = "${hostname}${var.app_health_path}" }]
  app_launcher_visible = false
  session_duration     = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.app_health[0].id, precedence = 1 },
  ]
}

resource "cloudflare_zero_trust_access_policy" "app_version" {
  count      = local.app_version ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew app version bypass (${var.app_name})"
  decision   = "bypass"
  include    = [{ everyone = {} }]
}

resource "cloudflare_zero_trust_access_application" "app_version" {
  count                = local.app_version && var.applications ? 1 : 0
  account_id           = var.account_id
  name                 = "OpsCrew app version (${var.app_name})"
  type                 = "self_hosted"
  domain               = "${var.app_hostnames[0]}${var.app_version_path}"
  destinations         = [for hostname in var.app_hostnames : { type = "public", uri = "${hostname}${var.app_version_path}" }]
  app_launcher_visible = false
  session_duration     = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.app_version[0].id, precedence = 1 },
  ]
}

# A whole hostname that a wildcard of app_hostnames would cover: the more specific one wins.
resource "cloudflare_zero_trust_access_policy" "app_bypass" {
  count      = local.app_bypass ? 1 : 0
  account_id = var.account_id
  name       = "OpsCrew app bypass (${var.app_name})"
  decision   = "bypass"
  include    = [{ everyone = {} }]
}

resource "cloudflare_zero_trust_access_application" "app_bypass" {
  count                = local.app_bypass && var.applications ? 1 : 0
  account_id           = var.account_id
  name                 = "OpsCrew app bypass (${var.app_name})"
  type                 = "self_hosted"
  domain               = var.app_bypass_hostname
  destinations         = [{ type = "public", uri = var.app_bypass_hostname }]
  app_launcher_visible = false
  session_duration     = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.app_bypass[0].id, precedence = 1 },
  ]
}

resource "cloudflare_zero_trust_access_policy" "admin_page" {
  for_each   = var.admin_pages
  account_id = var.account_id
  name       = "OpsCrew admin page ${each.key} (${var.app_name})"
  decision   = "allow"
  include    = [for email in each.value.allowed_emails : { email = { email = email } }]
}

resource "cloudflare_zero_trust_access_application" "admin_page" {
  for_each                  = var.applications ? var.admin_pages : {}
  account_id                = var.account_id
  name                      = "OpsCrew admin page ${each.key} (${var.app_name})"
  type                      = "self_hosted"
  domain                    = each.value.hostname
  destinations              = [{ type = "public", uri = each.value.hostname }]
  allowed_idps              = [var.one_time_pin_identity_provider_id]
  auto_redirect_to_identity = true
  app_launcher_visible      = false
  session_duration          = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.admin_page[each.key].id, precedence = 1 },
  ]
}
