# Research: Environment Password Protection (HTTP Basic Auth & Cloudflare Access)

**Feature:** `055` (`#81`, follow-up to `022`)
**Date:** 2026-12-02

## R1. Caddy v2 `basic_auth` directive

- **Official source:** Caddy Documentation — `basic_auth` (Caddyfile directive), <https://caddyserver.com/docs/caddyfile/directives/basic_auth>.
- Renamed from `basicauth` in Caddy v2.8.0 (OpsCrew pins Caddy v2.11.x in `packages/iac-templates/src/pins.ts`).
- Syntax:
  ```caddyfile
  @opscrew_basic_auth {
      not path /health
  }
  basic_auth @opscrew_basic_auth bcrypt "Restricted" {
      <username> <bcrypt-hash>
  }
  ```
- Caddy rejects plaintext passwords and verifies bcrypt hashes (`$2a$`, `$2b$`, `$2y$`) via Go's `golang.org/x/crypto/bcrypt`.
- Caddy only expands `{...}` placeholders (such as `{$ENV}`), never bare `$2b$...` tokens in standalone `.caddy` files. When a Caddyfile is embedded inside Docker Compose `configs.content` (Portainer stacks), `composeLiteral` already doubles `$` to `$$` so Compose hands literal `$2b$...` to Caddy.
- Caddy's built-in ACME HTTP-01 solver handles `/.well-known/acme-challenge/` before HTTP route handlers run, so no ACME path exemption is needed.
- Excluding `plan.app.healthPath` (and `/.well-known/opscrew-version` on Portainer stacks) via a named `not path` matcher leaves deploy and uptime health probes unauthenticated while protecting every other route.

## R2. nginx `ngx_http_auth_basic_module` on Alpine (musl libc)

- **Official sources:**
  - nginx documentation — `ngx_http_auth_basic_module`: <https://nginx.org/en/docs/http/ngx_http_auth_basic_module.html>
  - musl libc `crypt_blowfish.c`: native support for `$2a$`, `$2b$`, `$2y$` bcrypt hashes.
- Directives: `auth_basic "<realm>";` and `auth_basic_user_file <path>;` in `server` or `location` context, with `auth_basic off;` to exempt a specific location.
- OpsCrew pins `nginxinc/nginx-unprivileged` on Alpine Linux (musl libc), which natively supports `$2b$` bcrypt in `crypt(3)` / `crypt_r(3)`.
- Placing `auth_basic` and `auth_basic_user_file /etc/nginx/tls/<app>/basic-auth.htpasswd;` at the `server` block level ensures user-supplied `additions.nginx` locations also inherit Basic Auth rather than bypassing it.
- Explicit `location = <healthPath> { auth_basic off; ... }` (exact match, so `/health` does not exempt `/health-admin`) and `auth_basic off;` inside `location /.well-known/acme-challenge/` keep health probes and certbot HTTP-01 renewals working.
- Keeping the bcrypt hash out of git (`OPSCREW_BASIC_AUTH` deploy secret written with `0600` to `/srv/edge/tls/<app>/basic-auth.htpasswd`, mounted read-only at `/etc/nginx/tls/<app>/basic-auth.htpasswd`) aligns with Constitution IV: no credential material or hash is committed to the repository.

## R3. OpenLiteSpeed `realm` / `userDB` and proxy `context`

- **Official sources:**
  - OpenLiteSpeed Documentation — Authentication & Realms: <https://docs.openlitespeed.org/security/authentication/>
  - OpenLiteSpeed Documentation — WebSocket Proxying: <https://docs.openlitespeed.org/config/proxy/websocket/>
  - OpenLiteSpeed Virtual Host Configuration (`vhconf`): `realm`, `userDB`, `authName`, `required`, and `context`.
- OpsCrew pins `litespeedtech/openlitespeed` (Ubuntu/Debian with `libxcrypt`), which supports bcrypt (`$2b$`, `$2y$`, `$2a$`) in Apache-compatible `htpasswd` files.
- OpenLiteSpeed's main process runs as `root` while its workers drop to `nobody:nogroup`, so workers cannot read a `0600` file owned by the deploy user directly under `/etc/opscrew/tls/<app>/`. OpenLiteSpeed's root `check()` script (`OPENLITESPEED_CHECK`) creates container-only `/usr/local/lsws/conf/auth` (`0750 root:nogroup`) and copies `/etc/opscrew/tls/*/basic-auth.htpasswd` into `/usr/local/lsws/conf/auth/<app>.htpasswd` (`0640 root:nogroup`), readable by `nobody:nogroup` workers without ever making it world-readable.
- In `<app>.vhconf`:
  ```text
  realm opscrew_basic_auth {
    userDB {
      location              /usr/local/lsws/conf/auth/<app>.htpasswd
      maxCacheSize          200
      cacheTimeout          60
    }
  }
  ```
- Applying `realm opscrew_basic_auth`, `authName "<realm>"`, and `required valid-user` on `context /` protects the app.
- Adding an exact-match regex proxy context `context exp:^<escapedHealthPath>$` (without `realm`) exempts only the exact health check route while keeping prefix-colliding paths (e.g. `/health-admin`) protected. ACME `context exp:^/(\.well-known/acme-challenge/[^/]+)$` already has no `realm`.
- OpenLiteSpeed's `websocket /` block does not take `realm`/`authName` directives; live container/server verification of both `nobody:nogroup` Basic Auth enforcement and unauthenticated WebSocket Upgrade rejection is tracked in the PR's live-test checklist.

## R4. Cloudflare Zero Trust Access for Workers / Pages and proxied sites

- **Official sources:**
  - Cloudflare Zero Trust Access self-hosted applications & Workers/Pages protection: <https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/>
  - Cloudflare Terraform Provider v5 (`cloudflare_zero_trust_access_application`, `cloudflare_zero_trust_access_policy`): <https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs/resources/zero_trust_access_application>
- OpsCrew already manages the account's Zero Trust organization and one-time PIN identity provider through the SHA-256 hash-approved Cloudflare plan (`packages/connectors/cloudflare/src/shared.ts`, `packages/agents/src/provision/shared-cloudflare.ts`) and renders `cloudflare_zero_trust_access_policy` + `cloudflare_zero_trust_access_application` via the vendored `packages/iac-templates/modules/cloudflare-access/` module.
- In Cloudflare Terraform Provider v5, `cloudflare_zero_trust_access_application` accepts a `destinations` list of `{ type = "public", uri = <hostname> }` entries (supporting multiple hostnames such as `example.com` + `www.example.com`, as well as wildcard hostnames such as `*.example.net`).
- Ordering `module.worker`, `module.dns`, and `module.tunnel` with `depends_on = [module.access]` guarantees the Access application exists before hostnames become reachable and is removed only after them.
- Access path matching for the `app_health_path` bypass application is prefix-based (`<hostname><healthPath>` covers `<healthPath>` and any subpath beneath it), unlike HTTP Basic Auth's exact-path match.
- On proxied servers, `security.httpAllowedFrom: "edge"` restricts origin ports to Cloudflare's published IP ranges (which still allows another Cloudflare account's zone to reach the origin around Access); a Cloudflare Tunnel closes that gap.
- In `provisionCloudflareWorkers`, when Access is opted in, the shared Cloudflare plan must run before rendering and IaC planning so `oneTimePinIdentityProviderId` is known (matching the existing server provisioning flow for Portainer and Beszel subdomains, including `--plan-only` returning early with `infrastructureWaits`).

## R5. Local bcrypt generation (`bcryptjs`)

- `@opscrew/core/src/crypto/bcrypt.ts` uses the vetted `bcryptjs` package (`genSaltSync` / `hashSync`, `$2b$` prefix, cost 10 default) instead of a hand-rolled Blowfish implementation, verified against cross-implementation OpenBSD/Go bcrypt test vectors (including multi-byte UTF-8).
- Enforces >= 12 characters, <= 72 UTF-8 bytes, and rejects NUL bytes; `isBcryptHash` validates cost 10..31 and prefixes `$2a$`, `$2b$`, `$2y$`. Neither plaintext passwords nor bcrypt hashes enter `plan.yaml`, git, logs, or audit records; CLI prompts twice with masked input or stdin (never an argv flag) and registers plaintext and hash with `Redactor`.

## R6. Operational caveats (webhooks, OAuth callbacks, API/mobile clients)

- Both HTTP Basic Auth and Cloudflare Access intercept every unauthenticated HTTP request (except the exempted health route on Basic Auth).
- Automated callers — payment webhooks (Stripe, Paddle), GitHub webhooks, OAuth/OIDC callback URLs, mobile apps, and public APIs — fail with HTTP 401 or a Cloudflare Access redirect unless exempted or disabled.
- Therefore both mechanisms are strictly opt-in per environment and emit a clear SecOps advisory + CLI warning when enabled.
