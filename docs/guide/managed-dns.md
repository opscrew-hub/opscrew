# OpsCrew Managed DNS

OpsCrew Managed DNS (`dns.provider: dnssrv`) hosts your domain's authoritative DNS at OpsCrew, so
you can point a domain at your app without a Cloudflare account. It is authoritative DNS only:
there is no HTTP proxy in front of your app, so visitors connect directly to your server and Caddy
obtains TLS certificates from Let's Encrypt.

> **Note:** Preview environments (one site per pull request) are supported on OpsCrew Managed DNS
> in DNS-only wildcard mode (see [Preview environments on OpsCrew Managed DNS](#preview-environments-on-opscrew-managed-dns)).
> An edge proxy in front (`dns.edge`) isn't supported with OpsCrew Managed DNS yet: provision stops
> before anything changes.

## How it works, nameservers, and zone states

Unlike Cloudflare DNS (which OpsCrew manages through OpenTofu/Terraform), OpsCrew Managed DNS uses
a typed HTTPS client directly against OpsCrew's Managed DNS API
(`https://app.opscrew.dev/m/dnssrv`, overridable via `OPSCREW_DNSSRV_URL` for a staging dashboard;
HTTPS is required except for `http://localhost`):

- **Per-zone nameservers:** OpsCrew's CLI does not hardcode nameserver hostnames. When you add your
  domain's zone in the OpsCrew dashboard (**Managed DNS**), the dashboard assigns the authoritative
  nameservers for that zone and displays them for you to set at your domain registrar. The CLI reads
  those exact assigned nameservers from the zone API (`GET /cli/zones/<zone>`) and prints them
  during `opscrew provision` whenever delegation is still pending.
- **Zone lifecycle states:**
  - `pending_verification`: the zone has been created in the dashboard and still needs ownership
    verification before delegation.
  - `pending_delegation`: your registrar has not switched to the zone's assigned nameservers yet.
    OpsCrew can still write your app's DNS records so they are ready ahead of cutover, and
    `opscrew provision` reminds you which nameservers to delegate to.
  - `active`: delegation is live and OpsCrew's nameservers are serving your zone's records.
  - `suspended`: the zone or project is read-only or suspended in the dashboard; OpsCrew refuses
    writes until it is reactivated.
- **Record ownership (`managedBy`):** every record in OpsCrew Managed DNS carries an owner tag.
  OpsCrew only creates, updates, or deletes `A`, `AAAA`, and `CAA` records tagged
  `managedBy: opscrew`. Your `MX`, `TXT` (SPF, DKIM, DMARC), and manually created records stay
  untouched, and any pre-existing non-OpsCrew record or `CNAME` at the app's hostname stops with a
  conflict error rather than overwriting.

## Supported and unsupported setups

| Capability | Status with `dns.provider: dnssrv` |
|---|---|
| Cloud server providers & your own server (`target.provider: own`) | Supported |
| Direct DNS-only TLS (`dns.proxied: false`) + `dns.www: true` | Supported |
| Moving servers with `opscrew retarget` (`300s → 60s → switch → 300s` TTL cutover) | Supported |
| `opscrew verify`, `opscrew drift`, and `opscrew destroy` record cleanup | Supported |
| Preview environments (`*.<preview-domain>` DNS-only + ACME DNS-01 wildcard TLS) | Supported |
| Portainer targets (`target.provider: portainer`) | Not supported yet (`provision` refuses before changing anything) |
| Third-party edge proxies (`dns.edge`), Cloudflare Proxy/Tunnel/Access/WAF | Not supported (`provision` refuses before changing anything) |

## Prerequisites

1. Add your domain's zone in the OpsCrew dashboard (**Managed DNS**) and point your domain
   registrar at the authoritative nameservers the dashboard displays for that zone.
2. Create a CLI token for the zone in the dashboard and export it in your terminal (never commit it
   to a file):

   ```bash
   export OPSCREW_DNSSRV_TOKEN=dnssrv_cli_...
   ```

   OpsCrew hides the token in everything it prints and never writes it to a plan, a generated file,
   a log, or an audit entry.

## Tokens and scoping

OpsCrew Managed DNS uses two separate, least-privilege bearer token types:

| Variable | Token prefix | Where it lives | What it can do |
|---|---|---|---|
| `OPSCREW_DNSSRV_TOKEN` | `dnssrv_cli_<uuid>_<64hex>` | Your local machine only (never on servers or in GitHub Actions) | Reads zone status/records and applies hash-approved `A`, `AAAA`, and `CAA` record plans during `provision`, `retarget`, `drift`, and `destroy`. |
| `OPSCREW_DNSSRV_ACME_TOKEN` | `dnssrv_acme_<uuid>_<64hex>` | Preview server only, in root-owned `0600` `/etc/opscrew/dnssrv-acme.env` (delivered over stdin at apply time) | Only needed for wildcard TLS (`*.<preview-domain>`). Scoped server-side to setting and deleting `_acme-challenge.<hostname>` `TXT` records (`TTL = 60s`). |

Normal (non-wildcard) apps obtain Let's Encrypt certificates over HTTP-01 via Caddy and do **not**
need `OPSCREW_DNSSRV_ACME_TOKEN`.

## Configuration in `opscrew/plan.yaml`

```yaml
dns:
  provider: dnssrv
  domain: app.example.com
  zone: example.com # optional: the zone's apex; without it, OpsCrew finds the zone
  proxied: false
  www: false
```

OpsCrew Managed DNS works for any [cloud server provider](index.md#where-your-app-runs) OpsCrew
creates and for [your own server](own-server.md). An app in your Portainer isn't supported yet:
`opscrew provision` stops before anything changes.

## What `opscrew provision` does

Once the server's address is known (after the infrastructure apply), provision builds a separate
`dnssrv-records` plan showing both the current and wanted records, hashes its canonical JSON
(SHA-256), and asks you to approve that exact hash:

- an `A` record for the domain (and `AAAA` when the server has IPv6), with a TTL of 300 seconds;
- the same at `www.<domain>` with `dns.www: true`;
- `CAA` records naming the certificate authorities Caddy uses, Let's Encrypt and Sectigo (ZeroSSL,
  Caddy's fallback) — never on the zone's apex, where a `CAA` record would bind every name in the
  zone;
- with `dns.www` turned off, OpsCrew's own records at `www.<domain>` are deleted.

Before anything is created, provision checks the token, the zone, `dns.edge`, and the names the app
needs: if a record someone else created holds one (or a `CNAME` sits there), it stops and names the
conflicting record. Immediately after your approval, OpsCrew re-reads the zone and writes nothing
if any record changed in between.

In a script, approve both plans by their hashes (`--yes` never approves a records plan). For a new
server, `opscrew provision --plan-only` shows the infrastructure plan's hash, and the records plan
follows its apply (`--approve <infra>`; the next run shows the records hash). Once the server
exists, `--plan-only` shows both hashes:
`opscrew provision --approve <infra> --approve <records>`. A records hash is never accepted in place
of the infrastructure plan's hash.

## Errors and what they mean

- **`OPSCREW_DNSSRV_TOKEN was refused`:** create a new CLI token for the zone and export it again.
- **The project is read-only:** reactivate the project or billing plan in the dashboard.
- **The domain is in no zone:** add the zone in the dashboard, or set `dns.zone` to its apex.
- **A record OpsCrew did not create:** delete or rename the existing non-OpsCrew record in the
  dashboard if the app should use that hostname.

To target a different API endpoint (such as a staging dashboard), set `OPSCREW_DNSSRV_URL`.

## Moving the app with `opscrew retarget`

A move switches your domain's records for you, each step through a records plan approved by its
SHA-256 hash:

1. **Before the switch,** the records still point at the old server, with their TTL lowered from
   300 to 60 seconds. When this changed them, `opscrew retarget` stops: wait 5 minutes so resolvers
   that cached the old 300-second TTL have dropped it, then run it again.
2. **The switch** points the records at the new server, still at 60 seconds (deleting the `AAAA`
   record when the new server has no IPv6), and OpsCrew waits until the domain resolves there.
3. **`opscrew retarget --finish`** puts the 300-second TTL back once the app answers on the new
   server. **`opscrew retarget --abort`** points the records back at the old server, at 300.

In a script, each step shows its plan and hash and stops; run the same command again with
`--approve <hash>` (plus any flags it names, such as `--allow-downtime`). The switch's plan is shown
before the maintenance window, so a script never stops the app for a switch it hasn't approved.

## Checking the records: `opscrew verify` and `opscrew drift`

- **`opscrew verify`** checks the app at `https://<domain>` (and `www.` with `dns.www`), just like
  a domain on Cloudflare.
- **`opscrew drift`** compares the domain's live records in OpsCrew Managed DNS with what provision
  writes for the server's address recorded on this computer. Any record set deleted or modified
  elsewhere is reported; run `opscrew provision` to put it back. Without the token, or when the API
  can't be reached, drift records a note and still checks everything else.

## Removing the app: `opscrew destroy`

Once the server (or, on your own server, the app) is gone, destroy deletes only the OpsCrew-managed
records written for this deployment: the `A` and `AAAA` records at the addresses it recorded, and
the `CAA` records beside them, at the domain and at `www.`. You approve their removal by typing the
app's name. Records at another address (for example another deployment that reused the domain) and
anyone else's records stay untouched. A refused or failed removal leaves the teardown in place and
lists the records under "What remains", for you to delete in the dashboard.

## Preview environments on OpsCrew Managed DNS

Preview environments (`opscrew env add preview --previews --domain preview.example.com`) work on
OpsCrew Managed DNS without a Cloudflare account:

- **Wildcard DNS record:** `opscrew provision --env preview` writes a single DNS-only wildcard
  record set (`*.preview.example.com` `A` / `AAAA`) in your OpsCrew Managed DNS zone via a
  hash-approved records plan.
- **Wildcard TLS certificate:** `opscrew provision --env preview` installs a root-owned ACME DNS-01
  hook (`/usr/local/lib/opscrew/opscrew-acme-dns01`), a daily renewal timer
  (`opscrew-dnssrv-tls@<app>.timer`), and obtains one wildcard Let's Encrypt certificate
  (`*.preview.example.com`) placed in `/srv/edge/tls/<app>/origin.pem` (`0644`) and `origin.key`
  (`0600`, `deploy:deploy`). Because only the single wildcard name appears in public Certificate
  Transparency logs, individual preview hostnames (`pr-<number>-<random>.preview.example.com`) are
  not published.
- **ACME token isolation:** Create a dedicated `OPSCREW_DNSSRV_ACME_TOKEN` (`dnssrv_acme_...`)
  scoped strictly to `_acme-challenge.<previews.domain>` — never reuse production's ACME token,
  because OpsCrew validates the `dnssrv_acme_` prefix locally and cannot prove the token's
  server-side scope. Set it in your terminal when running `opscrew provision --env preview`.
  OpsCrew delivers it only over stdin, verifies its SHA-256 against the approved host plan, and
  stores it strictly in root-owned `0600` `/etc/opscrew/dnssrv-acme.env`. It is never placed in
  GitHub Actions and never readable by `deploy`, `opscrew-preview`, or preview containers.
- **DNS-only tradeoffs:** Because there is no Cloudflare proxy in front (`dns.proxied: false`,
  `security.httpAllowedFrom: any`), the preview server's IP address is visible in DNS, web ports 80
  and 443 stay open to everyone, and Cloudflare WAF / DDoS protection is absent.

## Certificates and the ACME token

Caddy gets a normal app's certificate by answering Let's Encrypt over HTTP, which needs nothing more
from OpsCrew Managed DNS. A certificate HTTP can't prove (a wildcard such as
`*.preview.example.com`, for preview environments) uses a DNS-01 challenge instead. OpsCrew deploys
`/usr/local/lib/opscrew/opscrew-acme-dns01` as root via `opscrew provision --env preview`, which
calls `POST`/`DELETE <base>/acme-dns01` to set and clear the `_acme-challenge` `TXT` record (`TTL =
60s`) using the host-scoped ACME token (`dnssrv_acme_…`) from the dashboard.

The helper reads the ACME token only from `/etc/opscrew/dnssrv-acme.env`, which must be owned by
root with mode `0600`, in a folder only root can write to. The token never goes into a Compose file,
a Caddyfile, a plan, a workflow, or a log, and is sent only over HTTPS.

`opscrew scan` flags either Managed DNS token (`dnssrv_cli_…` or `dnssrv_acme_…`) wherever it
appears in your repository (generated files, plans, and workflows included), as a critical finding.
