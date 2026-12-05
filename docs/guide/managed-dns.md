# OpsCrew Managed DNS

OpsCrew Managed DNS (`dns.provider: dnssrv`) hosts your domain's DNS at OpsCrew, so you can point
a domain at your app without a Cloudflare account. It is authoritative DNS only: there is no proxy
in front of your app, so your server answers visitors directly and Caddy gets its certificate from
Let's Encrypt.

> **Note:** Preview environments (one site per pull request) still need your domain on Cloudflare;
> OpsCrew Managed DNS for them follows in a later release. An edge proxy in front (`dns.edge`) isn't
> supported with OpsCrew Managed DNS yet either: provision stops before anything changes.

## Prerequisites

1. Your domain's zone added in the OpsCrew dashboard (Managed DNS), and your registrar pointed at
   the name servers it shows. Until then, the zone is "pending delegation": OpsCrew writes the
   records, but they don't resolve yet, and `opscrew provision` says so.
2. A CLI token for the zone from the dashboard, set in your terminal (never in a file you commit):

   ```bash
   export OPSCREW_DNSSRV_TOKEN=dnssrv_cli_...
   ```

   OpsCrew hides the token in everything it prints and never writes it to a plan, a generated file,
   a log or an audit entry.

## Configuration in `opscrew/plan.yaml`

```yaml
dns:
  provider: dnssrv
  domain: app.example.com
  zone: example.com # optional: the zone's apex; without it, OpsCrew finds the zone
  proxied: false
  www: false
```

OpsCrew Managed DNS works for a cloud server OpsCrew creates and for your own server. An app in
your Portainer isn't supported yet: `opscrew provision` stops before anything changes.

## What `opscrew provision` does

Once the server's address is known (after the infrastructure apply), provision shows a records plan
of its own and asks you to approve it by its hash, as for every change OpsCrew makes:

- an `A` record for the domain (and `AAAA` when the server has IPv6), with a TTL of 300 seconds;
- the same at `www.<domain>` with `dns.www: true`;
- `CAA` records naming the certificate authorities Caddy uses, Let's Encrypt and Sectigo (ZeroSSL,
  Caddy's fallback), none on the zone's apex, where CAA would bind every name in the zone;
- with `dns.www` turned off, OpsCrew's own records at `www.<domain>` are deleted.

OpsCrew changes only the records it created, and leaves other types (TXT, MX) alone. Before anything
is created, provision checks the token, the zone, `dns.edge` and the names the app needs: if a
record someone else created holds one (or a CNAME sits there), it stops and says which record it
is. After your approval, OpsCrew reads the records again and writes nothing if they changed in the
meantime.

In a script, approve both plans by their hashes. For a new server, `opscrew provision --plan-only`
shows the infrastructure plan's hash, and the records plan follows its apply (`--approve <infra>`;
the next run shows the records hash). Once the server exists, `--plan-only` shows both hashes:
`opscrew provision --approve <infra> --approve <records>`. A records hash is never taken for the
infrastructure plan's.

## Errors and what they mean

- **`OPSCREW_DNSSRV_TOKEN was refused`:** create a new CLI token for the zone and set it again.
- **The project is read-only:** reactivate it in the dashboard (its plan or billing).
- **The domain is in no zone:** add the zone in the dashboard, or set `dns.zone` to its apex.
- **A record OpsCrew did not create:** delete or rename it in the dashboard if the app should use
  the name.

To use a different API endpoint (for a staging dashboard, say), set `OPSCREW_DNSSRV_URL`.

## Moving the app with `opscrew retarget`

A move switches your domain's records for you, each step through a records plan you approve by
its hash:

1. **Before the switch,** the records still point at the old server, with their TTL lowered from
   300 to 60 seconds. When this changed them, `opscrew retarget` stops: wait 5 minutes, so
   resolvers that cached the old 300-second TTL have dropped it, then run it again.
2. **The switch** points the records at the new server, still at 60 seconds (deleting the `AAAA`
   when the new server has no IPv6), and OpsCrew waits until the domain resolves there.
3. **`opscrew retarget --finish`** puts the 300-second TTL back once the app answers on the new
   server. **`opscrew retarget --abort`** points the records back at the old server, at 300.

In a script, each of these steps shows its plan and hash and stops; run the same command again with
`--approve <hash>` (plus the flags it names, such as `--allow-downtime`). The switch's plan is shown
before the maintenance window, so a script never stops the app for a switch it hasn't approved.

## Checking the records: `opscrew verify` and `opscrew drift`

- **`opscrew verify`** checks the app at `https://<domain>` (and `www.` with `dns.www`), as for a
  domain on Cloudflare.
- **`opscrew drift`** compares the domain's records in OpsCrew Managed DNS with what provision
  writes for the server's address recorded on this computer. A record set that was deleted or
  changed elsewhere is reported; run `opscrew provision` to put it back. Without the token, or when
  the API can't be reached, drift says so in a note and still checks everything else.

## Removing the app: `opscrew destroy`

Once the server (or, on your own server, the app) is gone, destroy deletes the records OpsCrew
wrote for this deployment: the `A` and `AAAA` records at the addresses it recorded, and the `CAA`
beside them, at the domain and at `www.`. You approve their removal by typing the app's name.
Records at another address (another deployment that reused the domain) and anyone else's records
stay. A refused or failed removal leaves the teardown in place and lists the records under "What
remains", for you to delete in the dashboard.

## Certificates and the ACME token

Caddy gets your app's certificate by answering Let's Encrypt over HTTP, which needs nothing more
from OpsCrew Managed DNS. A certificate HTTP can't prove (a wildcard such as
`*.preview.example.com`, for preview environments) needs a DNS-01 challenge instead. OpsCrew
includes a helper for it, which sets and clears the `_acme-challenge` TXT record through OpsCrew
Managed DNS with the host-scoped ACME token (`dnssrv_acme_…`) from the dashboard. Nothing deploys
it in this release: preview environments on OpsCrew Managed DNS, which will use it, follow in a
later one.

When it is deployed, the helper reads the ACME token only from `/etc/opscrew/dnssrv-acme.env`, which
must be owned by root with mode 0600, in a folder only root can write to. Put the token there
without it reaching your shell history or the process list, for example by pasting it into
`sudoedit /etc/opscrew/dnssrv-acme.env` as `OPSCREW_DNSSRV_ACME_TOKEN=dnssrv_acme_…`. The token
never goes into a Compose file, a Caddyfile, a plan, a workflow or a log, and only over HTTPS.

`opscrew scan` flags either Managed DNS token (`dnssrv_cli_…` or `dnssrv_acme_…`) wherever it
appears in your repository (generated files, plans and workflows included), as a critical finding.
