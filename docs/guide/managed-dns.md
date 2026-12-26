# OpsCrew Managed DNS

> **Not available yet.** OpsCrew's name servers don't run yet, so no domain can be moved to them, and
> the dashboard doesn't offer it. OpsCrew's side is built, and this page describes how it will work. Until
> then use Cloudflare, Bunny.net, Gcore, or DNS records that you set yourself.

OpsCrew Managed DNS (`dns.provider: dnssrv`) hosts your domain's authoritative DNS at OpsCrew, so
you can point a domain at your app without a Cloudflare account. It is authoritative DNS only:
visitors connect directly to your server and Caddy obtains TLS certificates from Let's Encrypt,
unless you put [an edge proxy in front](#an-edge-proxy-in-front).

> **Note:** Preview environments (one site per pull request) are supported on OpsCrew Managed DNS
> in DNS-only wildcard mode (see [Preview environments on OpsCrew Managed DNS](#preview-environments-on-opscrew-managed-dns)).
> They can't be behind an edge proxy.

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
  OpsCrew only creates, updates, or deletes `A`, `AAAA`, and `CAA` records (and, with an edge proxy
  in front, `CNAME` and `ALIAS`) tagged `managedBy: opscrew`. Your `MX`, `TXT` (SPF, DKIM, DMARC), and manually created records stay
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
| [An edge proxy in front](#an-edge-proxy-in-front): `dns.edge: bunny`, `gcore` or `fastly`, on a server OpsCrew creates at a cloud provider | Supported |
| Moving servers with `opscrew retarget` behind an edge proxy | Supported between servers OpsCrew creates at cloud providers; to or from your own server `retarget` refuses before changing anything |
| Cloudflare Proxy/Tunnel/Access/WAF | Not supported (`provision` refuses before changing anything) |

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
| `OPSCREW_DNSSRV_TOKEN` | `dnssrv_cli_<uuid>_<64hex>` | Your local machine only (never on servers or in GitHub Actions) | Reads zone status/records and applies hash-approved record plans during `provision`, `retarget`, `drift`, and `destroy`. |
| `OPSCREW_DNSSRV_ACME_TOKEN` | `dnssrv_acme_<uuid>_<64hex>` | The server only, in a root-owned `0600` file: `/etc/opscrew/dnssrv-acme.env` for previews, `/etc/opscrew/dnssrv-acme-<app>.env` for an app behind Bunny.net (delivered over stdin at apply time) | Only needed for previews' wildcard TLS (`*.<preview-domain>`) and for the server's certificate behind [Bunny.net](#an-edge-proxy-in-front). Scoped server-side to setting and deleting `_acme-challenge.<hostname>` `TXT` records (`TTL = 60s`). |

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
- with `dns.www` turned off, OpsCrew's own records at `www.<domain>` are deleted if they point at this
  app. Provision names any others in a warning and leaves them, since another app may use them.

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

## When the domain changes

When you change or remove `dns.domain`, the old domain's records go before the new ones are written,
through a removal plan of their own for which you type the app's name. OpsCrew deletes only records it
made that point at this app's server. It knows the names from its own record of the last provision, or
without it from the address the plan was last deployed at. If you refuse that plan, OpsCrew writes no new
records and asks again with the next run. The same holds for the previews' wildcard.

- **DNS moved elsewhere, same domain:** the old records stay, since the server still serves them until
  the domain changes or you run `opscrew destroy`. Keep `OPSCREW_DNSSRV_TOKEN` for that run.
- **OpsCrew can't read the old zone** (each token is for one zone): provision names the address to look
  for, and you delete those records in the dashboard.
- **`opscrew destroy`** deletes the records of an earlier domain too, or lists them under what remains.

Several apps can run on one server, so OpsCrew deletes only the names of the domain that was deployed
last (`deployment.url` in `opscrew/plan.yaml`, which provision writes). If this computer remembers an
older name that still points at the server, provision and destroy name it in a warning and leave it:
delete its record in the dashboard if no app uses it.

## Errors and what they mean

- **`OPSCREW_DNSSRV_TOKEN was refused`:** create a new CLI token for the zone and export it again.
- **The project is read-only:** reactivate the project or billing plan in the dashboard.
- **The domain is in no zone:** add the zone in the dashboard, or set `dns.zone` to its apex.
- **A record OpsCrew did not create:** delete or rename the existing non-OpsCrew record in the
  dashboard if the app should use that hostname.

To target a different API endpoint (such as a staging dashboard), set `OPSCREW_DNSSRV_URL`.

## An edge proxy in front

[Bunny.net](bunny.md), [Gcore](gcore.md) or [Fastly](fastly.md) can stand in front of your app while
OpsCrew Managed DNS keeps the domain:

```yaml
dns:
  provider: dnssrv
  edge: bunny # or gcore, or fastly
  domain: www.example.com
  zone: example.com
  proxied: true
  www: false
security:
  httpAllowedFrom: edge
```

It makes sense when the domain is already in OpsCrew Managed DNS with other records, or with Fastly,
which hosts no DNS. For a new domain behind Bunny.net or Gcore, their own DNS is simpler: one account
and one token.

It works on a server OpsCrew creates at a cloud provider, not on your own server, in Portainer or on
AWS, Azure and Google Cloud. If your Managed DNS service can't write `CNAME` and `ALIAS` records yet,
provision says so before anything is created.

### The records

- **A subdomain** (`www.example.com`, `app.example.com`) gets a `CNAME` to the edge's hostname. A
  `CNAME` allows no other record at its name, so OpsCrew writes no `CAA` there and removes the one it
  wrote before. Any other record there, your own `TXT` or `MX` included, stops provision before
  anything is created, and the message names it. If you keep a `CAA` record at a parent name, it must allow the edge's certificate
  authority: `letsencrypt.org` for Bunny.net and Gcore, `certainly.com` for Fastly.
- **Behind Bunny.net,** a `CNAME` of yours at `_acme-challenge.<domain>` stops provision too:
  the server proves its own certificate by a `TXT` record there, which can't stand beside it.
- **The zone's apex** (`example.com`) can't have a `CNAME`. With Fastly it gets `A` and `AAAA` records
  at Fastly's anycast addresses. With Bunny.net and Gcore it gets an `ALIAS`.
- **The downside of `ALIAS`:** OpsCrew's DNS servers look the edge up, not the visitor's. An edge that
  picks a location by DNS may then serve every visitor from a location near those servers. Provision's
  plan says so. To avoid it, serve the app at `www.` or another subdomain.

When you add an edge, the records plan shows both sides, and each name changes in one step. When you
remove the edge or replace it with another, the names go first: once you approve the infrastructure
plan that deletes the edge, provision shows a records plan that points them at the server, and deletes
the edge only after that. If you refuse the records plan, nothing changes and the edge keeps serving
the app. With another edge in its place, a further records plan then points the names at that one.

**When you change or remove the domain behind an edge,** or move its DNS elsewhere while you remove the
edge, the old name's records go first too, through a plan of their own for which you type the app's
name. OpsCrew knows those names from its own record of the last provision, or without it from the
edge's address in the infrastructure state: it looks in the old domain's zone for the app's names that
point there, and leaves every name that points anywhere else. If the DNS has moved away and OpsCrew
can't read the old zone, the approval names the address to look for, and you delete those records in
the dashboard first. At Gcore and Fastly several apps can share one address, so there OpsCrew looks
only at the domain that was deployed last, and at its `www.` if the app had one. A name that only an
outdated record on this computer knows is said in a warning and stays. If the DNS moves elsewhere and the edge stays,
the records stay until the domain or the edge goes, so keep `OPSCREW_DNSSRV_TOKEN` for that run.

A record OpsCrew did not create still stops provision before anything is created.

**With Fastly, one stop can come later.** Fastly's record at `_acme-challenge.<domain>` would also
certify every name below your domain, so OpsCrew Managed DNS refuses it while another OpsCrew project
holds one of them (for `example.com`, say `api.example.com`). That shows only when the record is
written, after Fastly's service is created. OpsCrew writes this record first, so your names still
point where they did, but the server already takes web traffic from Fastly only: an app that was live
there is unreachable until you act. Move the other hostname to this project or detach it there, and
run `opscrew provision` again: it goes on with the records. Or remove `dns.edge`, set `proxied: false`
and `httpAllowedFrom: any`, and run it to serve the app directly.

### Without HTTPS for a while

For an app people use, provision gets the certificate that Bunny.net checks on the server before the
names move, through a host plan of its own.

Bunny.net and Gcore get a certificate for your domain only once it points at them, and Fastly only
once it sees the record that proves the domain:

| Edge | When its certificate comes | What you do |
|---|---|---|
| Fastly | Fastly proves the domain by a `CNAME` at `_acme-challenge.<domain>`, which OpsCrew writes right before the other records. The certificate follows usually some minutes later, sometimes up to an hour. | Leave that record in place: the renewals need it. |
| Bunny.net | Provision waits up to 10 minutes for the name to point at Bunny.net, then shows a second infrastructure plan, which asks for the certificate. | Approve the second plan. |
| Gcore | Gcore asks Let's Encrypt by itself once the name points at it, usually within 30 minutes. | If it isn't there by then, look in your Gcore account: after five failed attempts Gcore stops, and you start it again there. |

Until then, visitors who already reach the edge get a certificate error. So for an app that people
use, make the change at a quiet time. Provision says this again in the approval that points the
names, before it happens. If the run stops before Bunny.net's second plan, or you refuse it, run
`opscrew provision` again: it goes on there. The second plan may only change the edge itself. If
anything else changed in the meantime, provision leaves it to the next run, whose first plan shows it.
When the run replaced records, it first waits until resolvers have dropped them (5 minutes). `opscrew status` and `opscrew verify` say HTTPS isn't
ready at the edge until that plan is applied.

Three changes make an app that is already live unreachable until the deploy that follows provision
has finished. The approvals say so before anything changes:

- **Adding Fastly:** applying the infrastructure plan closes the server's firewall to everyone but
  Fastly, and only the deploy sets the server up for Fastly's client certificate.
- **Removing an edge:** the names point at the server again, which still accepts only the edge's
  requests.
- **Replacing an edge with another:** the names point at the server until the new edge exists.

If provision stops in between, it says so, and every later stop repeats it until a run has finished.

Pick a quiet time, and merge the pull request right after provision, so the deploy runs.

### The server's own certificate

The edge connects to your server over HTTPS:

- **Bunny.net** checks that certificate, and answers Let's Encrypt's HTTP check itself, so your server
  can't pass it. It gets its certificate through a `TXT` record at `_acme-challenge.<domain>` instead. Create an ACME
  DNS-01 token for that name in the OpsCrew dashboard and set it before provision:

  ```bash
  export OPSCREW_DNSSRV_ACME_TOKEN=dnssrv_acme_...
  ```

  Provision installs the renewal on the server through a host plan you approve. With `dns.www` one
  certificate covers `<domain>` and `*.<domain>`, both proved at that one name. Later runs don't need
  the token, on this computer or another: provision asks the server whether it renews the certificate.
  A plan that puts a new server in the old one's place needs it again, and says so before you approve.
  To replace the token, set the new one and run `opscrew rotate dnssrv-acme`, which checks only the
  token's format: whether it may write that record shows at the next renewal. Once you remove the
  edge, provision removes the renewal and the token from the server, and the certificate's files with
  the first run after the deploy.
- **Gcore** doesn't check the certificate, so the server signs its own and needs no token. The connection is
  encrypted, but Gcore wouldn't notice another server in its place:
  [what that means](gcore.md#the-connection-from-gcore-to-your-server).
- **Fastly** uses a certificate OpsCrew makes, and no ACME token. It needs
  `security.httpAllowedFrom: edge`.

`opscrew status` and `opscrew verify` read the certificate visitors get from the edge, and on the server
the real end date of the one it renews itself. They warn when the last renewal failed or is overdue, and
fail once the certificate has ended. The timer's log says why:
`sudo journalctl -u opscrew-app-tls@<app>`.

### Moving to another server

`opscrew retarget` gives the edge the new server as its origin server; the records here don't change.
See [Behind Bunny.net, Gcore or Fastly](retarget.md#behind-bunnynet-gcore-or-fastly). Behind Bunny.net set
`OPSCREW_DNSSRV_ACME_TOKEN` for the move: the new server gets a certificate of its own.

To or from your own server a move stops before anything changes. Remove `dns.edge`, set
`proxied: false` and `httpAllowedFrom: any`, run `opscrew provision` and the deploy, move the app, then
put the edge back.

## Moving the app with `opscrew retarget`

Without an edge proxy, a move switches your domain's records for you, each step through a records plan approved by its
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
  writes for the server's address (or the edge's hostname) recorded on this computer. Any record set deleted or modified
  elsewhere is reported; run `opscrew provision` to put it back. Without the token, or when the API
  can't be reached, drift records a note and still checks everything else.

## Removing the app: `opscrew destroy`

Once the server (or, on your own server, the app) is gone, destroy deletes only the OpsCrew-managed
records written for this deployment: the `A` and `AAAA` records at the addresses it recorded, and
the `CAA` records beside them, at the domain and at `www.`; behind an edge proxy, the records that
point at the edge and prove the domain to it. Behind an edge these go first, so no name is left at an
edge that is gone: if you refuse their removal, or it fails, destroy stops, and the edge, the server
and the app stay as they are. The ACME token goes with the server; revoke it in the
dashboard. You approve their removal by typing the
app's name. Records at another address (for example another deployment that reused the domain) and
anyone else's records stay untouched. Without an edge, a refused or failed removal leaves the teardown in place and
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
  Provision with OpsCrew 0.2.17 or older installed a renewal whose certificate Caddy loads only after
  its next change or restart: run `opscrew provision --env preview` once more, with the token, to
  replace it.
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
