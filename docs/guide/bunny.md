# Bunny.net edge proxy and DNS

OpsCrew can serve your app through **Bunny.net** instead of Cloudflare's proxy — either with Bunny
hosting your DNS (`dns.provider: bunny`), with
[OpsCrew Managed DNS](managed-dns.md#an-edge-proxy-in-front) (not available yet; `dns.provider: dnssrv` with
`dns.edge: bunny`) or with [Gcore DNS](gcore.md) (`dns.provider: gcore` with `dns.edge: bunny`).

> **Note:** Interactive selection in `opscrew interview` / `opscrew design` is not wired for
> Bunny.net yet, and combining `dns.provider: cloudflare` with `dns.edge: bunny` is refused until
> Cloudflare DNS-only readers switch to the active edge provider. Configure Bunny directly in
> `opscrew/plan.yaml` as shown below.

## Prerequisites

1. A Bunny.net account (pay-as-you-go with a $1/month account minimum; Bunny DNS is included).
2. Your account API key from [dash.bunny.net/account/api-key](https://dash.bunny.net/account/api-key),
   exported as `BUNNYNET_API_KEY`.
3. If `dns.provider: bunny`, add your domain's zone in Bunny DNS before running `opscrew provision`.
4. A second, smaller key for [the server's certificate](#the-servers-certificate).

## Configuration in `opscrew/plan.yaml`

With Bunny hosting both DNS and the edge proxy:

```yaml
dns:
  provider: bunny
  domain: app.example.com
  zone: example.com
  proxied: true
  www: true
security:
  httpAllowedFrom: edge
  wafCustomRules: true
```

With Gcore hosting the DNS, set `provider: gcore` and `edge: bunny`, and export
`GCORE_PERMANENT_API_TOKEN` as well.

With OpsCrew Managed DNS, set `provider: dnssrv` and `edge: bunny`.
[Its guide](managed-dns.md#an-edge-proxy-in-front) says how the certificates come, in two
infrastructure plans, and how long HTTPS may fail meanwhile.

**DNS anywhere else** (`dns.provider: none`) doesn't work behind Bunny.net: the server couldn't get the
certificate Bunny.net asks for, so provision stops before it changes anything. Move the domain's DNS to one
of the three above, or use [Gcore](gcore.md). An app that already runs that way keeps running, and
provision warns that visitors get an error once the server's certificate ends.

## The server's certificate

Bunny.net connects to your server over HTTPS and checks that its certificate is public and valid
([its documentation](https://bunny.net/docs/cdn/security/origin-tls)). The server can't get one with
Let's Encrypt's usual HTTP check, because Bunny.net answers that check itself. It gets and renews it
through a `TXT` record at `_acme-challenge.<domain>`, for which it keeps a key of its own:

| The domain's DNS | Variable | What to create |
|---|---|---|
| Bunny DNS | `OPSCREW_BUNNY_ACME_KEY` | A [scoped API key](https://bunny.net/docs/account/scoped-api-keys) with only the DNS Zone permission Update, for your zone only. Under Allowed IPs you can limit it to the server's address, once you know it. Bunny.net can't change a key you made: for another address, create another key. |
| Gcore DNS | `OPSCREW_GCORE_ACME_TOKEN` | A second [API token](https://portal.gcore.com/accounts/profile/api-tokens) whose only role can change records in Managed DNS. |
| OpsCrew Managed DNS | `OPSCREW_DNSSRV_ACME_TOKEN` | See [its guide](managed-dns.md#the-servers-own-certificate). |

Set the variable before provision. OpsCrew installs the renewal through a host plan you approve, and
keeps the key on the server in a file of root's. Whoever holds the app's deploy key can become root on
that server, and so read it too. It never goes to GitHub Actions or into the app's containers. OpsCrew refuses the key that provision itself uses, because that one can change your
whole account.

- **What someone with that key could do:** Bunny.net's key can change every record of that zone. Gcore's
  can change the records of every zone in your account.
- **Later runs** don't need the variable.
- **Before the key expires,** or to replace it, set the new one and run `opscrew provision`, then delete the
  old one where you created it. `opscrew status` and `opscrew verify` warn when a renewal failed or is
  overdue.

## Two infrastructure plans the first time

Bunny.net issues the visitors' certificate only once your domain points at it. So the first time,
`opscrew provision` applies one plan, waits up to 10 minutes for the name to point at Bunny.net, then
shows a second plan, which asks for the certificate. Until you approve it, visitors get a certificate
error. If the run stops in between, run `opscrew provision` again: it goes on there. An app that was
already behind Bunny.net keeps its single plan.

### Moving an app people use to Bunny.net

1. **The server's certificate comes first.** `opscrew provision` shows its host plan before the plan that
   moves the names, and installs it while your site runs on. If you refuse it or it fails, your names
   still point where they did. It comes after that plan instead when the domain's DNS moves in the same
   run, or when the app leaves Fastly, whose record holds the name of the check.
2. **Then the names move.** Bunny.net can ask for the visitors' certificate only once your domain points
   at it ([its documentation](https://bunny.net/docs/cdn/ssl-setup)), so from here HTTPS fails until you
   have approved the second plan and the certificate is there: usually some minutes, up to about half an
   hour. The approval says so. Pick a quiet time, and stay until the end of the run.

## Origin protection: shared header vs mTLS + CIDR firewall

Cloudflare and Fastly publish compact CIDR lists (~20 ranges) and support origin mTLS client
certificates, so OpsCrew restricts cloud firewall ports 80 and 443 to their CIDRs and enforces
per-app mTLS (`pull.pem`) on the server.

Bunny.net's global edge uses hundreds of individual edge server IP addresses that change
frequently — too many for cloud provider firewalls. Instead:

- **Cloud firewall:** Ports 80 and 443 stay open (`0.0.0.0/0`, `::/0`) so Bunny's edge servers can
  always reach your origin over verified HTTPS (`origin.verify_ssl = true`).
- **Shared origin-verification header (the gate):** OpsCrew generates a per-app 32-byte random hex
  secret (`X-OpsCrew-Origin-Token`), keeps it in local `generated_values.json` (`0600`) and GitHub
  Actions (`OPSCREW_EDGE_ORIGIN_TOKEN`), uploads `/srv/edge/tls/<app>/origin-token.<ext>` (`0600`)
  on every deploy, and configures Bunny's Pull Zone via a hash-approved Bunny API call
  (`POST /pullzone/{id}/edgerules/addOrUpdate`).
- **Security trade-off (weaker than mTLS):** A shared secret header is strictly weaker than mTLS
  plus a CIDR firewall. Anyone who learns the `X-OpsCrew-Origin-Token` value can send requests
  directly to your origin server around Bunny.net. Rotate it immediately with
  `opscrew rotate edge-origin-token` if you ever suspect exposure.
- **Never in Terraform state or git:** OpsCrew intentionally does **not** manage `SetRequestHeader`
  in Terraform (`bunnynet_pullzone_edgerule`), because Terraform would persist the secret in state.
  SecOps blocks any Terraform plan that tries to put `SetRequestHeader` in state.
- **Reverse-proxy ordering:** On Caddy, nginx, and OpenLiteSpeed, every request missing the exact
  `X-OpsCrew-Origin-Token` value receives **HTTP 403** before reaching `kamal-proxy` and before
  trusting `X-Real-IP`. After verification, every proxy strips `X-OpsCrew-Origin-Token` so your app
  never sees it. Caddy and nginx also forward Bunny's `X-Real-IP` as `X-Forwarded-For`; on
  OpenLiteSpeed, OpsCrew strips untrusted `X-Forwarded-*` headers without copying `X-Real-IP` into
  `X-Forwarded-For` (your app can read `X-Real-IP` directly once OpenLiteSpeed has verified the
  origin token).

## Zero-downtime rotation

Rotate the origin-verification secret at any time with:

```bash
opscrew rotate edge-origin-token
```

OpsCrew approves the rotation plan by its SHA-256 hash first (a refusal changes nothing), then
rotates the token without dropping in-flight traffic:
1. Configures the server's reverse proxy (and `OPSCREW_EDGE_ORIGIN_TOKEN`) to accept both the new
   and previous tokens.
2. Switches Bunny's Pull Zone Edge Rule to the new token.
3. Narrows the server's reverse proxy and deploy secret to accept only the new token.

If an interrupted rotation stops mid-flight, re-running `opscrew rotate edge-origin-token` resumes
with the recorded token pair so live traffic is never dropped.

## Caching and probe blocking

- **Dynamic-safe caching:** OpsCrew creates the Pull Zone with `cache_enabled = false` so dynamic
  HTML, API responses, and cookies are not cached unexpectedly.
- **Free probe blocking:** When `security.wafCustomRules: true`, Terraform creates a free
  `BlockRequest` Edge Rule on the Pull Zone blocking `/.env`, `/.git/`, `/wp-admin`,
  `/wp-login.php`, `/xmlrpc.php`, and `/phpmyadmin` at the edge. For a
  [WordPress site](php-runtimes.md#the-edges-probe-rule) the rule leaves `/wp-admin` and
  `/wp-login.php` open, so its owner can sign in, and blocks the other four. With
  [`security.wordpressXmlrpc: true`](php-runtimes.md#xmlrpcphp) it leaves that site's
  `xmlrpc.php` open as well, for Jetpack and the WordPress mobile apps.
  The rule blocks a path wherever it appears in the address. With
  [`security.probeRule: root`](declared-app.md#security) it blocks the six only at the start of the path, and
  a second Edge Rule blocks them in a path a server may read as one of them, such as `//.env`.
  Bunny.net doesn't document whether its rules see the path as it was sent. If they see it
  normalised, a path such as `/a//../.env` gets through with the setting.

## Moving to another server

`opscrew retarget` switches Bunny.net's origin server from the old server to the new one, and your
domain stays at Bunny.net. The new server gets its own certificate first, so set the same token as for `opscrew provision`.
It works between servers OpsCrew creates at cloud providers:
[how the move goes](retarget.md#behind-bunnynet-gcore-or-fastly).

**If you limited the key in `OPSCREW_BUNNY_ACME_KEY` to your server's address,** the new server needs
another one. OpsCrew shows the new server's address in the terminal before the plan for its certificate.
Don't approve that plan yet: create a second key that allows the new address, set the variable to it and
run `npx opscrew retarget` again. Keep the old key until `npx opscrew retarget --finish`, because the old
server still renews its certificate with it, then delete it. If you undo the move with
`npx opscrew retarget --abort` instead, set the variable back to the old key and delete the second one.

## What stays Cloudflare-only

Cloudflare-specific products remain on Cloudflare: Cloudflare Tunnel, Cloudflare Access / Zero
Trust, Cloudflare Workers hosting, R2 object storage, Cloudflare Registrar, Workers uptime checks,
and preview environments (`environment.previews`).

## Live-pass checklist (unverified against a real Bunny.net account)

The following behaviors are based on official `BunnyWay/bunnynet` documentation and need a live
pass with a real Bunny.net account to confirm end-to-end:

1. Export `BUNNYNET_API_KEY` and run `opscrew provision` for a test app with `dns.provider: bunny`,
   `dns.proxied: true`, `security.httpAllowedFrom: edge`.
2. Confirm how `origin.verify_ssl = true` validates the origin certificate when `origin.url` is
   `https://<server-ip>` with `forward_host_header = true`, and that it accepts the server's
   certificate from the DNS-01 renewal with `OPSCREW_BUNNY_ACME_KEY`.
3. If testing an IPv6-only origin server, verify Bunny reaches `https://[<ipv6>]`.
4. Verify `https://<domain>/.env` returns HTTP `403` at Bunny's edge without hitting the origin.
5. Verify a direct request to `https://<server-ip>` without `X-OpsCrew-Origin-Token` returns HTTP `403`.
6. Run `opscrew rotate edge-origin-token` and verify zero failed requests during and after rotation.
7. With `dns.provider: dnssrv`, confirm that the first plan creates the hostname without a
   certificate, that the second one gets it once the name points at Bunny.net, and that Bunny.net
   accepts the server's certificate from the DNS-01 renewal.
8. With `dns.provider: bunny`, confirm the same two plans, and that a scoped key with only the DNS Zone
   permission Update can write and remove the `TXT` record.
9. With `dns.provider: gcore`, confirm that a CNAME at the zone's apex reaches Bunny.net, that Bunny.net
   issues its certificate there, and that the second Gcore token can write the `TXT` record.
10. Move the app to a server at another provider with `opscrew retarget`. Confirm that the switch's plan
    changes only the pull zone's origin, how long Bunny.net takes to use it, and that the check after it
    finds its request in the new server's log.
