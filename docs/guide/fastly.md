# Fastly edge proxy

OpsCrew can serve your app through **Fastly** instead of Cloudflare's proxy. Because Fastly does not
host authoritative DNS zones, you pair `dns.edge: fastly` with a supported DNS host
(`dns.provider`: `bunny`, `gcore` or `dnssrv`, [OpsCrew Managed DNS](managed-dns.md#an-edge-proxy-in-front),
which isn't available yet).

> **Note:** Interactive selection in `opscrew interview` / `opscrew design` is not wired for Fastly
> yet, and combining `dns.provider: cloudflare` with `dns.edge: fastly` is refused until Cloudflare
> DNS-only readers switch to the active edge provider. Configure Fastly directly in
> `opscrew/plan.yaml` as shown below.

## Prerequisites

1. A Fastly account (Fastly's free developer tier includes up to 5 managed TLS domains, 100 GB
   egress, and 1M requests/month).
2. A Fastly API token from
   [manage.fastly.com/account/personal/tokens](https://manage.fastly.com/account/personal/tokens)
   with global write scope, exported as `FASTLY_API_KEY`.
3. Authoritative DNS hosted at `bunny`, `gcore` or `dnssrv` (and that DNS host's API token).
   `dns.provider: none` with `dns.edge: fastly` is refused because someone must host the DNS records
   pointing at Fastly.

## Configuration in `opscrew/plan.yaml`

With Bunny DNS (or Gcore DNS) in front of Fastly:

```yaml
dns:
  provider: bunny # or "gcore", or "dnssrv"
  edge: fastly
  domain: app.example.com
  zone: example.com
  proxied: true
  www: true
security:
  httpAllowedFrom: edge
  wafCustomRules: true
```

With `dnssrv`, OpsCrew writes the records and Fastly's validation records through a records plan of
their own, after the infrastructure plan. At a zone's apex they are `A` and `AAAA` records at Fastly's
anycast addresses. `security.httpAllowedFrom` must be `edge`. See
[an edge proxy in front of OpsCrew Managed DNS](managed-dns.md#an-edge-proxy-in-front).

**Moving an app people use to Fastly:** visitors get an error from the plan that moves the names until
Fastly has issued its certificate (usually some minutes, sometimes up to an hour) and the deploy that
follows has finished. The approval says so. Pick a quiet time, and merge the pull request right after.

## Origin protection: compact CIDRs + origin mTLS

Like Cloudflare, Fastly gives OpsCrew both layers of origin protection:

- **Compact CIDR cloud firewall:** Fastly publishes ~18 IPv4 and 2 IPv6 CIDRs at
  `https://api.fastly.com/public-ip-list`. OpsCrew restricts cloud firewall ports 80 and 443 to
  Fastly's CIDRs only, and configures Caddy and nginx to trust `Fastly-Client-IP` strictly from
  those CIDRs. The Fastly service writes the visitor's address in that header on every request,
  whatever the visitor sent in it.
- **OpenLiteSpeed can't read that header.** Behind Fastly, `X-Forwarded-For` holds Fastly's address
  there, followed by the proxy's own. Read the visitor's from `Fastly-Client-IP`, and limit the
  requests per visitor in your app, not by `X-Forwarded-For`.
- **Origin TLS & mTLS (`pull.pem`):** Because the cloud firewall blocks public port 80 (so the
  origin cannot run HTTP-01 ACME), OpsCrew generates a per-app P-256 origin server certificate
  (signed by a per-app CA) and client certificate (`pull.pem`) locally in `generated_values.json`
  (`0600`). The server's reverse proxy serves the origin certificate (`OPSCREW_ORIGIN_TLS`) and
  requires `pull.pem`; after Terraform apply, OpsCrew installs `ssl_ca_cert`, `ssl_client_cert`,
  `ssl_client_key`, and reconciles the backend's origin `address` on Fastly's `opscrew_origin`
  backend via a plan-hash-approved Fastly API sequence (clone active version -> update backend ->
  activate). Refusing this post-apply mTLS approval leaves Fastly returning HTTP `503` until
  approved because the origin requires `pull.pem` and Fastly has not yet pinned the origin CA.
- **Never written by Terraform & protected at rest:** OpsCrew omits `backend.ssl_client_key` from
  `fastly_service_vcl` in Terraform (SecOps blocks any Terraform plan setting `ssl_client_key` as a
  `critical` finding) and sets `lifecycle { ignore_changes = [backend] }` on `fastly_service_vcl`
  so subsequent applies never wipe mTLS or trigger a 503 window. OpsCrew registers the client
  private key with its redactor before running OpenTofu/Terraform; when using **OpenTofu**
  (OpsCrew's default), state encryption protects any refreshed provider state at rest, whereas
  plain Terraform does not encrypt local state.

## Caching, TLS, and free probe blocking

- **Dynamic-safe pass & HTTPS:** OpsCrew creates `fastly_service_vcl` with
  `request_setting { action = "pass", force_ssl = true }` so dynamic responses are not cached by
  default and HTTP visitors are redirected to HTTPS.
- **Verified origin TLS:** The `opscrew_origin` backend uses `use_ssl = true`,
  `ssl_check_cert = true`, and matches `ssl_cert_hostname` / `ssl_sni_hostname` to your domain,
  verified against OpsCrew's per-app origin CA pinned via `ssl_ca_cert`.
- **Managed edge TLS & split DNS routing:** `fastly_tls_subscription` provisions managed HTTPS
  certificates for your domain (and `www.<domain>` when enabled). The paired DNS module (Bunny DNS
  or Gcore DNS) automatically creates the ACME DNS validation records from `managed_dns_challenges`
  plus the routing records pointing at Fastly's edge (`Flatten`/`CNAME` on Bunny; anycast
  `A`/`AAAA` at apex and `CNAME` on subdomains on Gcore), and `fastly_tls_subscription_validation`
  waits for validation to complete.
- **Free VCL probe blocking:** When `security.wafCustomRules: true`, Terraform adds a VCL
  `condition` and `response_object` returning HTTP `403 Forbidden` at Fastly's edge for `/.env`,
  `/.git/`, `/wp-admin`, `/wp-login.php`, `/xmlrpc.php`, and `/phpmyadmin`. For a
  [WordPress site](php-runtimes.md#the-edges-probe-rule) the condition leaves `/wp-admin` and
  `/wp-login.php` open, so its owner can sign in, and blocks the other four, `xmlrpc.php` in any
  folder. With
  [`security.wordpressXmlrpc: true`](php-runtimes.md#xmlrpcphp) it leaves that site's
  `xmlrpc.php` open as well, for Jetpack and the WordPress mobile apps.
  The rule matches only at the start of the path for every app but a WordPress site, so
  [`security.probeRule: root`](declared-app.md#security) changes nothing here.

## Moving to another server

`opscrew retarget` switches Fastly's origin server from the old server to the new one, and your
domain stays at Fastly. Fastly keeps the client certificate it shows; only the backend's address changes, through Fastly's API.
It works between servers OpsCrew creates at cloud providers:
[how the move goes](retarget.md#behind-bunnynet-gcore-or-fastly).

## What stays Cloudflare-only

Cloudflare-specific products remain on Cloudflare: Cloudflare Tunnel, Cloudflare Access / Zero
Trust, Cloudflare Workers hosting, R2 object storage, Cloudflare Registrar, Workers uptime checks,
and preview environments (`environment.previews`).

## Live-pass checklist (unverified against a real Fastly account)

1. Export `FASTLY_API_KEY` (and your Bunny/Gcore DNS token) and run `opscrew provision` for a test
   app with `dns.provider: bunny` (or `gcore`), `dns.edge: fastly`, `dns.proxied: true`,
   `security.httpAllowedFrom: edge`.
2. Approve the Terraform plan (creates the Fastly VCL service, Bunny/Gcore edge routing + ACME DNS
   validation records, and waits for `fastly_tls_subscription_validation`), then approve the Fastly
   origin mTLS plan (pins `ssl_ca_cert` + `ssl_client_cert` + `ssl_client_key` on `opscrew_origin`).
3. Verify `https://<domain>/.env` returns HTTP `403` at Fastly's edge without hitting the origin.
4. Verify a direct connection to port 443 on the server IP from outside Fastly's CIDRs is blocked by
   the cloud firewall, and a connection without the `pull.pem` client cert fails TLS handshake.
5. Verify during the live pass whether Fastly's `GET /backend` masks or returns `ssl_client_key` on
   OpenTofu refresh, and confirm a subsequent `opscrew provision` preserves mTLS without HTTP 503.
6. With `dns.provider: dnssrv`, confirm that the certificate is issued once the `_acme-challenge`
   records are written, and that the zone's apex answers at Fastly's anycast addresses.
7. Move the app to a server at another provider with `opscrew retarget`. Confirm that the change through
   the API sets the backend's address, that the next infrastructure plan leaves it, and whether the
   check after it finds its request in the new server's log or has to stop the app on the old server.
