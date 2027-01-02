# Gcore edge proxy and DNS

OpsCrew can serve your app through **Gcore CDN** instead of Cloudflare's proxy — either with Gcore
hosting your DNS (`dns.provider: gcore`), with
[OpsCrew Managed DNS](managed-dns.md#an-edge-proxy-in-front) (not available yet; `dns.provider: dnssrv` with
`dns.edge: gcore`), with [Bunny DNS](bunny.md) (`dns.provider: bunny` with `dns.edge: gcore`) or with
an external DNS provider (`dns.provider: none` with `dns.edge: gcore`).

> **Note:** Interactive selection in `opscrew interview` / `opscrew design` is not wired for Gcore
> yet, and combining `dns.provider: cloudflare` with `dns.edge: gcore` is refused until Cloudflare
> DNS-only readers switch to the active edge provider. Configure Gcore directly in
> `opscrew/plan.yaml` as shown below.

## Prerequisites

1. A Gcore account (Gcore offers a permanent **Free CDN tier of 1 TB/month** and free Managed DNS).
2. A permanent API token from
   [portal.gcore.com/accounts/profile/api-tokens](https://portal.gcore.com/accounts/profile/api-tokens)
   with CDN and DNS permissions, exported as `GCORE_PERMANENT_API_TOKEN`.
3. If `dns.provider: gcore`, create your domain's DNS zone in Gcore Managed DNS before running
   `opscrew provision`.

## Configuration in `opscrew/plan.yaml`

With Gcore hosting both DNS and CDN:

```yaml
dns:
  provider: gcore
  domain: app.example.com
  zone: example.com
  proxied: true
  www: true
security:
  httpAllowedFrom: edge
  wafCustomRules: true
```

With external DNS in front of Gcore CDN:

```yaml
dns:
  provider: none
  edge: gcore
  domain: app.example.com
  proxied: true
security:
  httpAllowedFrom: edge
```

There you add the record yourself: a CNAME from your domain to the hostname Gcore shows for your CDN
resource.

With Bunny DNS, set `provider: bunny` and `edge: gcore`, and export `BUNNYNET_API_KEY` as well.
OpsCrew writes the CNAME there. At the zone's apex Bunny DNS answers it with the addresses behind it.

With OpsCrew Managed DNS, set `provider: dnssrv` and `edge: gcore`.
[Its guide](managed-dns.md#an-edge-proxy-in-front) says how the certificates come, and how long HTTPS
may fail meanwhile.

**Moving an app people use to Gcore:** Gcore gets the visitors' certificate only once your domain points
at it, so HTTPS fails from then on for usually some minutes, up to about half an hour. The approval that
moves the names says so. Pick a quiet time.

**With `dns.provider: none`** OpsCrew doesn't write your DNS. When the domain changes, when you remove the
edge, and before `opscrew destroy`, the approval names the records at your DNS provider that lead to
Gcore: change or delete them before you approve.

## Origin protection: shared header vs mTLS + CIDR firewall

Cloudflare and Fastly publish compact CIDR lists (~20 ranges) and support origin mTLS client
certificates, so OpsCrew restricts cloud firewall ports 80 and 443 to their CIDRs and enforces
per-app mTLS (`pull.pem`) on the server.

Gcore's global PoP list is large and expands regularly, so Gcore recommends authenticating origin
traffic with an unpredictable custom request header rather than static firewall IP lists:

- **Cloud firewall:** Ports 80 and 443 stay open (`0.0.0.0/0`, `::/0`) so Gcore PoPs can always
  reach your origin over HTTPS (`origin_protocol = "HTTPS"`).
- **Shared origin-verification header (the gate):** OpsCrew generates a per-app 32-byte random hex
  secret (`X-OpsCrew-Origin-Token`), keeps it in local `generated_values.json` (`0600`) and GitHub
  Actions (`OPSCREW_EDGE_ORIGIN_TOKEN`), uploads `/srv/edge/tls/<app>/origin-token.<ext>` (`0600`)
  on every deploy, and applies it to your Gcore CDN resource via a hash-approved API call
  (`PATCH /cdn/resources/{id}` `staticRequestHeaders`), preserving any custom headers you already
  configured.
- **Security trade-off (weaker than mTLS):** A shared secret header is strictly weaker than mTLS
  plus a CIDR firewall. Anyone who learns the `X-OpsCrew-Origin-Token` value can send requests
  directly to your origin server around Gcore. Rotate it immediately with
  `opscrew rotate edge-origin-token` if you ever suspect exposure.
- **Never in Terraform state or git:** OpsCrew intentionally does **not** set
  `gcore_cdn_resource.options.static_request_headers` in Terraform, because Terraform would persist
  the secret in state. SecOps blocks any Terraform plan that enables `static_request_headers` in
  state.
- **Reverse-proxy ordering and client IP semantics:** On Caddy, nginx, and OpenLiteSpeed, every
  request missing the exact `X-OpsCrew-Origin-Token` value receives **HTTP 403** before reaching
  `kamal-proxy` and before trusting `X-Forwarded-For`. After verification, every proxy strips
  `X-OpsCrew-Origin-Token` so your app never sees it. Because Gcore appends the connecting visitor's
  IP to any incoming `X-Forwarded-For` header (rather than exposing a dedicated single-IP header),
  apps that parse `X-Forwarded-For` should use the rightmost Gcore-appended hop rather than blindly
  trusting an arbitrary leftmost client-supplied entry. On OpenLiteSpeed,
  Gcore's own address and the proxy's follow it, so the visitor's is third from the end, and a
  request whose `X-Forwarded-For` is longer than 160 characters gets a 403.

## The connection from Gcore to your server

Gcore connects to your server over HTTPS, so the traffic between them is encrypted. By default Gcore
doesn't check whose certificate the server shows
([its API reference](https://docs.gcore.com/api-reference/cdn/cdn-resources/create-cdn-resource):
"Origin SSL certificate validation is disabled"), and OpsCrew leaves it that way.

- **The certificate:** the server makes its own, which it signs itself, during the deploy and renews it
  the same way. It needs no token and no DNS record, whichever DNS provider you use. A server that had a
  public certificate before switches to its own at the next deploy.
- **What it protects against:** someone who only listens on the way between Gcore and your server can't
  read the traffic.
- **What it doesn't:** someone who can redirect that traffic could pose as your server, and Gcore
  wouldn't notice. They would see your visitors' requests and the origin token. A public certificate on
  the server wouldn't change that, because Gcore wouldn't check it either. If that matters for your app,
  use [Bunny.net](bunny.md) or [Fastly](fastly.md): both check the server.

**When you leave Gcore** (you remove `dns.edge`, set `proxied: false`, or choose Bunny.net), the server
still serves the site only to Gcore, with its own certificate, until the next deploy. Visitors get an
error in between. The infrastructure approval says so: merge the pull request and let the deploy run right
after provision. The server then gets a public certificate again.

## Zero-downtime rotation

Rotate the origin-verification secret at any time with:

```bash
opscrew rotate edge-origin-token
```

OpsCrew approves the rotation plan by its SHA-256 hash first (a refusal changes nothing), configures
the server proxy to accept both tokens, switches Gcore CDN to the new token, and narrows the server
proxy to the new token only. If interrupted mid-flight, re-running it on the same computer
resumes with the recorded token pair.

## Caching and probe blocking

- **Dynamic-safe caching:** OpsCrew creates `gcore_cdn_resource` with
  `edge_cache_settings.enabled = false` and `ignore_query_string.enabled = false` so dynamic pages
  and query-parameterized endpoints are never cached unexpectedly.
- **Automated edge TLS:** Terraform provisions a `gcore_cdn_sslcert` (`automated = true`, Let's
  Encrypt) bound to `gcore_cdn_resource` (`ssl_enabled = true`, TLS 1.2/1.3) and points Gcore DNS
  CNAME records at the account's CDN edge target (`data.gcore_cdn_client.this[0].cname`).
- **Free probe blocking:** When `security.wafCustomRules: true`, Terraform creates a
  `gcore_cdn_rule` using `force_return` (`code = 403`, `Forbidden`) blocking `/.env`, `/.git/`,
  `/wp-admin`, `/wp-login.php`, `/xmlrpc.php`, and `/phpmyadmin` at the edge on the Free tier.
  For a [WordPress site](php-runtimes.md#the-edges-probe-rule) the rule leaves `/wp-admin` and
  `/wp-login.php` open, so its owner can sign in, and blocks the other four, `xmlrpc.php` in any
  folder. With
  [`security.wordpressXmlrpc: true`](php-runtimes.md#xmlrpcphp) it leaves that site's
  `xmlrpc.php` open as well, for Jetpack and the WordPress mobile apps.
  The rule matches only at the start of the path for every app but a WordPress site, so
  [`security.probeRule: root`](declared-app.md#security) changes nothing here.

## Moving to another server

`opscrew retarget` switches Gcore's origin server from the old server to the new one, and your
domain stays at Gcore. The new server signs its own certificate, as the old one did.
It works between servers OpsCrew creates at cloud providers:
[how the move goes](retarget.md#behind-bunnynet-gcore-or-fastly).

## What stays Cloudflare-only

Cloudflare-specific products remain on Cloudflare: Cloudflare Tunnel, Cloudflare Access / Zero
Trust, Cloudflare Workers hosting, R2 object storage, Cloudflare Registrar, Workers uptime checks,
and preview environments (`environment.previews`).

## Live-pass checklist (unverified against a real Gcore account)

1. Export `GCORE_PERMANENT_API_TOKEN` and run `opscrew provision` for a test app with
   `dns.provider: gcore`, `dns.proxied: true`, `security.httpAllowedFrom: edge`.
2. Verify `https://<domain>/.env` returns HTTP `403` at Gcore's edge without hitting the origin.
3. Verify a direct request to `https://<server-ip>` without `X-OpsCrew-Origin-Token` returns HTTP `403`.
4. Run `opscrew rotate edge-origin-token` and verify zero failed requests during and after rotation.
5. With `dns.provider: dnssrv`, confirm that Gcore issues its certificate after the records point at
   it, and how long that takes.
6. Confirm that Gcore accepts the certificate the server signed itself (its documentation says that it
   checks none, not in so many words that it accepts one like this).
7. With `dns.provider: bunny`, confirm that a CNAME at the zone's apex reaches Gcore, and that Gcore
   issues its certificate there.
8. Move the app to a server at another provider with `opscrew retarget`. Confirm that the switch's plan
   changes only the origin, how long Gcore takes to use it, and whether the check after it finds its
   request in the new server's log or has to stop the app on the old server for it.
