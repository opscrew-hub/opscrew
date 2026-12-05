# OpsCrew Managed DNS

OpsCrew Managed DNS (`dns.provider: dnssrv`) hosts your domain's DNS at OpsCrew, so you can point
a domain at your app without a Cloudflare account. It is authoritative DNS only: there is no proxy
in front of your app, so your server answers visitors directly and Caddy gets its certificate from
Let's Encrypt.

> **Note:** Wildcard certificates for preview environments and an edge proxy in front (`dns.edge`)
> follow. `opscrew destroy` deletes the records OpsCrew wrote, after the server, through a removal
> plan you approve by typing the app's name; a refused removal leaves them listed for you to delete
> in the dashboard.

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
