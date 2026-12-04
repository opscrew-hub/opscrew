# Research: Feature 058 — Scaling Phase 2 (Wave A)

Official sources only.

## Part A: Managed Cloud Load Balancers (`T5801`–`T5804`)

### 1. Why Cloudflare Origin CA certificates via provider APIs (not provider-managed Let's Encrypt)

- **DigitalOcean managed Let's Encrypt certificates** (`docs.digitalocean.com/products/networking/load-balancers/how-to/ssl-termination/`) require the domain's authoritative DNS to be hosted on DigitalOcean DNS for automated issuance/renewal. OpsCrew manages DNS on Cloudflare.
- **Hetzner managed certificates** (`docs.hetzner.cloud/#certificates`) likewise rely on Hetzner DNS or ACME HTTP-01 challenges that conflict with Cloudflare-proxied origins and require extra DNS API credentials.
- **No private keys in Terraform state (Constitution Principles III & IV):** OpenTofu supports state encryption (`TF_ENCRYPTION`), while Terraform does not. Creating `hcloud_uploaded_certificate` or `digitalocean_certificate` resources directly in HCL would persist the TLS private key in Terraform state.
- **Decision:** Require `dns.provider: "cloudflare"` with `dns.proxied: true`, issue/reuse the app's Cloudflare Origin CA certificate (`agents/src/provision/origin-tls.ts`), upload it via each provider's typed REST API (`POST /v1/certificates` on Hetzner, `POST /v2/certificates` on DigitalOcean) under a hash-bound approval, verify the SHA-256 certificate fingerprint before reusing an existing certificate by name, and reference it read-only in HCL (`data "hcloud_certificate"` on Hetzner; `certificate_name` directly on DigitalOcean).

### 2. Public source-IP filtering on managed load balancers

- **DigitalOcean** (`registry.terraform.io/providers/digitalocean/digitalocean/latest/docs/resources/loadbalancer`): `digitalocean_loadbalancer` supports a `firewall` block with `allow = ["cidr:<ip/mask>", ...]` restricting which client CIDRs may reach the load balancer's public ports. When `security.httpAllowedFrom === "edge"`, OpsCrew populates `allow` with Cloudflare's published IPv4 and IPv6 ranges (`@opscrew/edge-providers`) so visitors cannot bypass Cloudflare's proxy and WAF.
- **Hetzner Cloud** (`docs.hetzner.cloud/#load-balancers`, `docs.hetzner.cloud/#firewalls`): Hetzner Cloud Firewalls attach only to servers, not to Load Balancers, and `hcloud_load_balancer` has no source-CIDR filter on public listeners. Consequently, a Hetzner Load Balancer's public IPv4 is reachable directly around Cloudflare. OpsCrew therefore refuses `kind: "provider"` on Hetzner unless the user explicitly sets `security.httpAllowedFrom: "any"` and discloses the direct-origin reachability in schema errors, design summaries, and `docs/guide/scaling.md`.

### 3. Private networking and target health checks

- **Hetzner:** Cloud Firewalls do not filter traffic over `hcloud_network` private interfaces. OpsCrew creates a dedicated `10.10.0.0/16` network (`10.10.1.0/24` subnet, LB at `10.10.1.2`, stable web-server IPs `10.10.1.10+` persisted in `deployment.loadBalancer.serverPrivateIps`) and installs a fail-closed `DOCKER-USER` chain (`OPSCREW-lb-private`) on each web server admitting TCP `18090` solely from `10.10.1.2`.
- **DigitalOcean:** Droplets join the region's VPC and read their VPC IPv4 from `http://169.254.169.254/metadata/v1/interfaces/private/0/ipv4/address`, persisted as `OPSCREW_PRIVATE_IPV4` in `.env` across every `.env` writer so plain `docker compose ps` works. Cloud firewalls admit TCP `18090` strictly from `source_load_balancer_uids`.
- **Health gate:** DigitalOcean's load balancer API reports only overall `status === "active"` (provisioned), not per-droplet health; Hetzner reports `"unknown"` immediately after creation. Before moving DNS in stage `active`, OpsCrew polls provider health through `"unknown"` and verifies 3 consecutive `2xx` HTTPS responses directly from `load_balancer_ipv4` (read from OpenTofu outputs, never committed to `plan.yaml`) with `Host`/SNI pinned to the uploaded Origin CA certificate's DER SHA-256.

---

## Part B: Canary and Percentage Rollouts (`T5805`)

Checked during implementation and review of PR #136.

### 1. `kamal-proxy` v0.10.2 native rollout commands

Source: `basecamp/kamal-proxy` v0.10.2 (`internal/cmd/list.go`, `internal/cmd/rollout.go`, `internal/server/router.go`, `internal/server/rollout_controller.go`).

- `kamal-proxy` runs per app as the Compose service `app-proxy` in `/srv/apps/<app>` and is invoked via `docker compose exec -T app-proxy kamal-proxy <args> < /dev/null`.
- Rollout subcommands:
  - `kamal-proxy rollout deploy <service> --target <host:port> --drain-timeout <duration>` — starts health-checking the rollout target alongside the active target.
  - `kamal-proxy rollout set <service> --percent <1..99>` — sets the percentage of hashed `kamal-rollout` cookies routed to the rollout target.
  - `kamal-proxy rollout enable <service>` / `rollout disable <service>` — toggles routing to the rollout target.
  - `kamal-proxy rollout remove <service> --drain-timeout <duration>` — drains and removes the rollout target.
  - `kamal-proxy list --json` — emits a JSON map keyed by service name with `targets` and `rollout: { enabled, percentage, allowlist, targets, read_targets }`.
- `kamal-proxy` hashes the `kamal-rollout` cookie value to decide whether a visitor lands on the primary or rollout target. Without that cookie, requests stay on the primary target.

### 2. Edge proxy sticky `kamal-rollout` cookie

Each supported reverse proxy sets a host-only `kamal-rollout` cookie only when `scaling.canary.enabled: true` and the incoming request does not already carry `kamal-rollout`:

- **Caddy** (official Caddyfile `header` + `header_regexp` docs): uses `{http.request.uuid}` with `Set-Cookie "kamal-rollout={http.request.uuid}; Path=/; HttpOnly; SameSite=Lax; Secure"` (omitting `Secure` over HTTP).
- **nginx** (official `ngx_http_map_module` + `ngx_http_headers_module` docs): per-app `map $http_cookie $opscrew_rollout_<app>` emitted in the site file only when `scaling.canary.enabled: true`, setting `kamal-rollout=$request_id; Path=/; HttpOnly; SameSite=Lax; Secure` (omitting `Secure` over HTTP) with `add_header Set-Cookie ... always;`.
- **OpenLiteSpeed** (verified directly in `litespeedtech/openlitespeed` `master`: `src/http/requestvars.cpp`, `src/http/rewriterule.cpp`, `src/http/rewriteengine.cpp`, `src/http/httpresp.cpp`):
  - `RequestVars::parseBuiltIn` (rewrite context, `ext == 0`) supports `TIME` and `REMOTE_PORT` (`UNIQUE_ID` is not in the rewrite built-in table and fails config load with `"unknown server variable"`).
  - `RewriteRule::parseOneFlag` parses `CO=` up to `,]\t\r\n `; semicolons are accepted.
  - `RewriteEngine::setCookie` splits `CO=` on `:` (`strtok_r`), so the value must not contain `:` (avoiding IPv6 `REMOTE_ADDR`), and omitting the 3rd field (`domain`) passes `pDomain = NULL` to `HttpResp::addCookie`, producing a host-only `Set-Cookie: kamal-rollout=<TIME>-<REMOTE_PORT>;HttpOnly;SameSite=Lax;Secure; path=/` with no `Domain=` attribute.
  - Validated with a Docker test (`packages/iac-templates/src/edge/openlitespeed-validate.test.ts`).

### 3. Design decisions

- **Opt-in via `scaling.canary.enabled: true`:** Apps without canary enabled keep byte-for-byte identical Compose files, edge configs, and deploy workflows.
- **Refused with managed load balancers:** Managed load balancers forward directly to `app-proxy:18090`, bypassing the front server's edge proxy that sets `kamal-rollout`, so `scaling.canary.enabled: true` and `scaling.loadBalancer.kind: "provider"` are mutually exclusive.
- **`canary start` runs through the deploy workflow:** Avoids sending a user GitHub token over SSH; reuses `secrets.GITHUB_TOKEN` (logged out on `EXIT`), provenance/signature checks, `.snapshots/.held` refusal, pre-release snapshots, `release.log` handling, and partial-start rollback across copy servers.
- **`set`, `promote`, and `abort` use SHA-256 hash-bound host plans:** None pull images or require registry tokens; `host.json` replaces canary entries in place per app so the file never grows unboundedly.
- **`abort` is never blocked:** Skips the running-deploy check in `runCanary` and waits on `.start.lock` (`flock -w 60 7`) instead of failing immediately with `-n`.
