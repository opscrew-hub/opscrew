# Specification: Environment Password Protection (HTTP Basic Auth & Cloudflare Access)

**Feature:** `055` (`#81`, follow-up to `022`)

## Goal

Let users opt in to putting HTTP Basic Auth (on server/edge targets) or Cloudflare Access (on Cloudflare-hosted Workers sites and Cloudflare-proxied environments) in front of preview, staging, or private environments without ever putting plaintext passwords in git, logs, or CLI arguments.

## Requirements

### FR-5501: Plan schema (`security.basicAuth` and `security.cloudflareAccess`)
- `plan.yaml` accepts optional `security.basicAuth`:
  - `username`: 1–64 characters from `[A-Za-z0-9._-]`.
  - `realm`: optional 1–64 safe ASCII characters (`[A-Za-z0-9 ._()-]`), default `"Restricted"`.
  - No password or password hash ever enters `plan.yaml`; the `<username>:<bcrypt-hash>` entry lives only in OpsCrew's private `generated_values.json` (and SOPS recovery copy) and is delivered via `OPSCREW_BASIC_AUTH`.
- `plan.yaml` accepts optional `security.cloudflareAccess`:
  - `allowedEmails`: non-empty list of valid email addresses allowed through Cloudflare Access one-time PIN login.
- Target compatibility enforced by `DeployPlanSchema`:
  - `security.basicAuth` is allowed only on OpsCrew-edge targets (cloud VPS providers, `own`, `localhost`, `portainer`) and refused with actionable hints on `cloudflare-workers`, `github-pages`, `hosting`, `aws`, `azure`, and `gcp`.
  - `security.cloudflareAccess` is allowed on `cloudflare-workers` (with `workersDev: false` and `previewUrls: false`) and on Cloudflare-proxied / Cloudflare-tunnel server targets (`dns.provider: "cloudflare"` with `dns.proxied: true` and `security.httpAllowedFrom: "edge"` or tunnel mode), and refused on `portainer`, `github-pages`, `hosting`, `aws`, `azure`, `gcp`, `localhost`, DNS-only servers, and non-Cloudflare DNS.

### FR-5502: Local bcrypt password hashing
- `@opscrew/core` provides `bcryptjs`-backed OpenBSD `$2b$` bcrypt generation (`hashBasicAuthPassword`, cost 10 default, enforcing >= 12 characters, <= 72 UTF-8 bytes, and rejecting NUL bytes), validation (`isBcryptHash`, `BCRYPT_HASH_PATTERN`), and htpasswd formatting (`formatHtpasswdLine`).
- Passwords are hashed locally on the user's computer; neither plaintext passwords nor bcrypt hashes enter `plan.yaml`, committed files, logs, or audit records.

### FR-5503: HTTP Basic Auth rendered across Caddy, nginx, and OpenLiteSpeed
- **Caddy:** site config imports `/etc/caddy/tls/<app>/basic-auth.caddy` (a `0600` file written on the server from `OPSCREW_BASIC_AUTH`, into Caddy's tmpfs on Portainer, or via the host plan on previews) containing `@opscrew_basic_auth { not path <healthPath> [/.well-known/opscrew-version] }` and `basic_auth @opscrew_basic_auth bcrypt "<realm>" { <username> <bcrypt-hash> }`.
- **nginx:** site config sets `auth_basic "<realm>";` and `auth_basic_user_file /etc/nginx/tls/<app>/basic-auth.htpasswd;` at server level (covering `additions.nginx`), exempts exact `location = <healthPath>` and `location /.well-known/acme-challenge/` with `auth_basic off;`, and swaps/restores `/srv/edge/tls/<app>/basic-auth.htpasswd` atomically in `edgeCommands` when Basic Auth is active.
- **OpenLiteSpeed:** writes `0600` `/srv/edge/tls/<app>/basic-auth.htpasswd` from `OPSCREW_BASIC_AUTH`; `OPENLITESPEED_CHECK` copies it into container-only `0750`/`0640 root:nogroup` `/usr/local/lsws/conf/auth/<app>.htpasswd` so `nobody:nogroup` workers can read it without world-readable permissions; `<app>.vhconf` binds `realm opscrew_basic_auth` (`userDB` at `/usr/local/lsws/conf/auth/<app>.htpasswd`) to `context /` and leaves exact `context exp:^<escapedHealthPath>$` unauthenticated.

### FR-5504: Cloudflare Access for Cloudflare-hosted sites (Workers) and proxied environments
- Extends `modules/cloudflare-access` with `app_hostnames`, `app_allowed_emails`, and `app_health_path` creating `cloudflare_zero_trust_access_policy.app`, `cloudflare_zero_trust_access_application.app` (one-time PIN login), and an optional bypass application for non-root `app_health_path` (prefix match).
- Wires `module "access"` into `serverless.ts` (with `depends_on = [module.access]` on `module "worker"`), and into server roots (`tunnel.ts`, `index.ts`, `own.ts`, `cloudflare.ts`) with `depends_on = [module.access]` on `module "dns"` and `module "tunnel"` so Access is created before public routes and destroyed after them. Standalone Access roots declare only `access_applications` (not `protected_route_records`).
- `sharedDesired` / `siteRulesDesired` request the account's Zero Trust organization and one-time PIN IdP through the existing hash-approved Cloudflare plan (`cloudflare-apply`).
- `provisionCloudflareWorkers` runs `applySharedCloudflare` before rendering/planning when Access is enabled so `oneTimePinIdentityProviderId` is available (and halts cleanly on `--plan-only` when the IdP does not exist yet).
- Cloudflare account moves (`cloudflare-move`) group Access entries into one multi-destination application per environment (`apex` + `www` or previews wildcard) and create tunnel CNAMEs only for tunnel-backed apps.

### FR-5505: SecOps policies and webhook/OAuth callback warnings
- Advisory (`medium`) check `basic-auth-root-health-path`: warns when `basicAuth` is enabled and `app.healthPath` is `"/"`.
- Advisory (`low`) check `environment-protection-callbacks`: warns that Basic Auth / Cloudflare Access blocks webhooks, OAuth callbacks, and unauthenticated API/mobile clients.
- Blocking (`high`) check `cloudflare-access-applied`: when `security.cloudflareAccess` is enabled, verifies the Terraform plan creates `cloudflare_zero_trust_access_policy` and `cloudflare_zero_trust_access_application` covering the environment's hostnames, unless the plan intentionally holds Access back (`variables.access_applications.value === false` during a Cloudflare account move while the destination zone is pending).

### FR-5506: CLI configuration (`opscrew env set`)
- `opscrew env set <name>` supports:
  - `--basic-auth <username>` (interactive masked password prompt, or `--basic-auth-stdin` for scripts — never a plaintext password flag), optional `--realm <text>`, and `--no-basic-auth`.
  - `--access-email <email...>` (repeatable or comma-separated) and `--no-access`.
- Prints the webhook/OAuth callback warning and next step (`opscrew provision`) when enabling protection.

### FR-5507: Documentation
- Document opt-in Basic Auth and Cloudflare Access (including the health-route exemption and webhook/OAuth caveat) in `docs/guide/previews.md` and `docs/guide/reverse-proxy.md`, respecting `shared-prose.test.ts`.
