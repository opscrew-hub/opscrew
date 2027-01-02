# Scaling across servers: web and worker copies

By default, your app runs one web process (and any workers) on one server. That stays simple and
inexpensive while one server holds your traffic. When your app needs more web capacity, more
background worker throughput, or redundancy across machines, OpsCrew can run copies of your web
process and workers across several servers — at one cloud provider, across a mix of providers, or
alongside servers you already own.

The servers join an encrypted [WireGuard private network](private-network.md). The front server's
[reverse proxy](reverse-proxy.md) load-balances requests across every web copy at **no extra load
balancer cost**, and every deploy rolls across copies one server at a time without downtime.

This works on servers OpsCrew creates at any of
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs) (mixed freely), and on
[servers you already have](own-server.md) reached at a public address. It does not apply to a
[Portainer](portainer-target.md), [your computer](localhost.md), [previews](previews.md), a
[hosting account](hosting-accounts.md), [Cloudflare's hosting](cloudflare-hosting.md) or
[GitHub Pages](github-pages.md): design refuses it there and says why.

## Before you add a second web server: stateless readiness

When two or more servers handle web requests, a visitor's next request can land on a different
server than their first. Anything stored only on one server's disk — a SQLite file, uploaded files,
or file/in-memory sessions — breaks across copies.

OpsCrew checks this before you scale out:

- **Hard blocks in `opscrew/plan.yaml`:** `npx opscrew design` refuses `app.servers` and worker
  `servers` when your plan uses local [SQLite](databases.md#sqlite) (`storage.sqlite`), a local
  kept folder (`storage.files`), or local persistent volumes (`storage.volumes`). Move your database
  to PostgreSQL or another networked database, and move uploaded files to
  [S3-compatible object storage](object-storage.md) first. An app with `app.single: true` (see
  [An app whose web process must never run twice](zero-downtime.md#an-app-whose-web-process-must-never-run-twice-appsingle))
  also refuses `app.servers`, `scaling.loadBalancer`, `scaling.canary.enabled: true` and
  `scaling.autoscale` — scale vertically on a larger server instead.
- **Framework session and upload checks:** `npx opscrew analyze` deterministically inspects common
  frameworks (Laravel/PHP, Express/Node.js, Django/Python and Rails/Ruby) for local session drivers
  (such as `SESSION_DRIVER=file` or Express's default in-memory `MemoryStore`) and local disk
  uploads (such as `multer.diskStorage`, Django's default `FileSystemStorage` or Rails Active
  Storage `:local`). When you add `app.servers`, `npx opscrew design` prints a warning for each
  finding with the file and the concrete fix (for example switching sessions to Valkey/Redis, a
  database or signed cookies, and uploads to object storage).

## Add web and worker copies

Declare the extra servers under `servers` in `opscrew/plan.yaml`, list the ones that should run
copies of the web process under `app.servers`, and (optionally) list extra servers on any worker
under `processes.workers[].servers`:

```yaml
app:
  name: shop
  port: 3000
  healthPath: /api/health
  servers: [web2]

processes:
  workers:
    - name: jobs
      command: node worker.js
      count: 1
      memoryMb: 512
      enabled: true
      servers: [web2, w2]

servers:
  - name: web2
  - name: w2
    target: { provider: digitalocean, location: fra1 }

scaling:
  loadBalancer:
    kind: edge
    policy: least_conn
```

- **The front server (`app`) always runs copy 1.** Listing `app.servers: [web2]` gives you 2 web
  copies (`app` and `web2`); listing `[web2, web3]` gives you 3.
- **Leave `location` and `serverType` out** on a cloud server and `npx opscrew design` fills them
  in: the app server's provider and location (the lowest-latency hop), and the smallest server size
  whose memory holds every copy placed on it (`app.memoryMb` plus `app-proxy`'s 32 MB for a web
  copy, `worker.memoryMb * worker.count` for each enabled worker copy, any co-located services or
  monitoring, and the system's 384 MB reserve).
- **Mix cloud providers and your own servers freely.** Set `target: { provider: digitalocean,
  location: fra1 }` (or another provider's id and location) for another cloud provider, or
  `target: { provider: own, mode: vps-compose, arch: amd64 }` for a server you already own. Design
  asks for an own server's address and SSH login once and keeps them only on your computer.
- **Single-instance workers and cron jobs stay on `app`.** Workers marked `single: true` (such as
  schedulers) cannot set `servers`, and cron jobs (`processes.cron`) always run on `app` only so
  scheduled tasks never fire twice.
- **A dedicated monitoring server stays for monitoring.** You cannot place web or worker copies on
  a server dedicated to the [self-hosted monitoring stack](monitoring.md).

Then run:

```bash
npx opscrew design      # sizes and prices each server, enables PgBouncer, checks readiness
npx opscrew provision   # creates and wires each server after you approve the plan hash
```

Every infrastructure and host change still goes through OpsCrew's normal plan-hash-bound approval.

## Zero-extra-cost load balancing over WireGuard

You do not need to pay for a cloud load balancer to run multiple web copies. The front server's
[reverse proxy](reverse-proxy.md) — **Caddy**, **nginx** or **OpenLiteSpeed** — balances HTTP and
WebSocket requests across its local `app-proxy` and each copy server's `app-proxy` over the
encrypted WireGuard network:

- **Private only:** copy servers run the app on a private Docker network and expose their
  `app-proxy` only on their private WireGuard address — never on public ports 80 or 443.
- **Automatic failover:** active and passive health checks mark an unhealthy copy down and route
  all traffic to the remaining healthy copies until it recovers.
- **Load-balancing policy (`scaling.loadBalancer.policy`):**
  - `round_robin` (default): distributes requests evenly in turn.
  - `least_conn`: sends each request to the copy handling the fewest active connections (helpful
    when some endpoints take longer than others).
  - `ip_hash`: pins a client IP to the same copy when possible.
- **Single-copy plans stay untouched:** without `app.servers`, OpsCrew generates the exact same
  single-server proxy configuration as before.

## PostgreSQL connection pooling with PgBouncer

Every additional web or worker server opens its own pool of database connections. With several
copies running, apps can quickly hit PostgreSQL's `max_connections` limit.

When your plan has two or more web servers (`app.servers` non-empty) and an enabled self-hosted
PostgreSQL 15+ database, `npx opscrew design` automatically enables
[PgBouncer](databases.md) (`options: { logins: separate, pooler: pgbouncer }`) and counts
PgBouncer's memory on the database server. If your database runs PostgreSQL 14 or an older deployed
database without `logins: separate`, design leaves the database untouched and prints a warning
explaining how to turn connection pooling on.

PgBouncer opens at most 20 connections to PostgreSQL and takes at most 100 from your app. With more
web copies, raise them with `poolSize` and `maxClients` under the database's options
([Changing its limits](databases.md#changing-its-limits)). Workers connect to PostgreSQL directly,
so each worker copy you add leaves one connection less for the pool.

## Cross-provider and cross-region database latency

Databases, caches and message brokers remain on one server each
([split placement](split-placement.md)). When remote web or worker copies exist, any backing
service running on `app` publishes on `app`'s private WireGuard address so copy servers reach it
over the encrypted tunnel.

Every query from a remote copy to a database or cache crosses the network between those two
servers:

- **Same provider and region (recommended):** WireGuard adds roughly 1 ms per query.
- **Different cloud regions or different providers (or a cloud server beside your own server):**
  every query crosses the internet over WireGuard and adds round-trip latency on every round trip.
  `npx opscrew design` flags this with a clear warning (including an estimated round-trip time when
  both cloud locations are known).

Keep web and worker copy servers in the same provider and region as your database whenever low
request latency matters.

## Serial rolling deploys, rollbacks and operations

When you push a release to a multi-copy app, the deploy workflow keeps the site online and keeps
every copy on the same version:

1. **Pull everywhere first:** every web and worker server pulls the new container image before any
   traffic changes, so a bad image or registry hiccup fails fast with zero impact.
2. **Snapshot and migrations once:** the pre-release [snapshot](snapshots.md) and your
   `releaseCommand` (database migrations) run once on `app` only.
3. **One web server at a time:** `app` switches to the new version and passes its health check
   first, then each server in `app.servers` switches serially one by one.
4. **Automatic rollback on failure:** if any web copy fails its health check, OpsCrew restores that
   copy's previous route and rolls back every already-updated copy to the previous digest so you
   never run mixed versions.
5. **Workers roll after web succeeds:** worker copies on extra servers update after all web copies
   are healthy; cron jobs remain on `app` only.

Day-to-day commands cover all copy servers automatically:

- `npx opscrew status` shows the web copies, load-balancer policy, worker copies, private network
  links and per-server status ([logs and status](logs-and-status.md)).
- `npx opscrew rollback` rolls back all web and worker copies together with `--database keep`
  ([rollback](rollback.md)). Database-mutating rollbacks (`--database snapshot` or `migrations`) and
  `npx opscrew restore` are refused while remote copies run so no copy can write to a database being
  restored — scale back to one server first if you need to restore a database snapshot.
- [Automatic rollback on a crash loop](rollback.md#automatic-rollback-on-a-crash-loop)
  (`scaling.crashLoopRollback`) also works across all kept web and worker copies (behind either
  `kind: edge` or a provider load balancer's `:18091` health gate, and alongside created servers on
  demand): it pulls a crashing web copy out of load first, verifies every server agrees on the
  release, previous image, migration records, and unchanged settings, and rolls back `app`, web
  copies, and worker servers one by one.
- `npx opscrew drift`, `npx opscrew verify`, `npx opscrew rotate` and `npx opscrew destroy` include
  every copy server cleanly (`verify` checks each copy server's WireGuard `app-proxy` port, running
  web/worker containers, and private network links).
- A copy that autoscaling keeps stopped is no failure: `verify` says it is stopped and why. A copy
  that should run and doesn't still fails, and so does every stopped copy while autoscaling isn't
  installed on `app` yet.
- When autoscaling couldn't start a copy or keeps refusing, `verify` warns about each stopped copy
  and quotes what autoscaling wrote.
- `verify` fails when fewer copies run than the least you set, whatever autoscaling says of them,
  the copy on `app` included. For an app you stopped with `npx opscrew stop`, or one held for a
  restore, a rotation, a move or a promotion, it only warns: the copies wait with it.
- A copy on another release than `app` is named by `status` and `verify`: deploy again to bring it
  to the same one.
- With a [managed load balancer](#managed-cloud-load-balancers-optional-ha), `drift` names each of its
  settings that somebody changed at the provider.

## When advise recommends scaling out

[`npx opscrew advise`](advise.md#from-one-server-to-several) tells you when it is time to go from
one larger server to several, compares the price of both, and says when several are more than you
need. On a single-server app it watches for sustained high CPU load, sustained web process memory
pressure, or hitting the largest single-server tier at your provider:

- If no local-state blockers are present, advise proposes adding a second web server under
  `servers` and `app.servers`.
- If `storage.sqlite`, `storage.files`, `storage.volumes`, or framework `statelessIssues` from
  `opscrew/architecture.json` are present, advise lists each concrete blocker and its fix before
  suggesting horizontal copies.
- If `app.single: true` is set, advise never proposes adding a second web copy.
- If your workers are what fills the server, it proposes another copy of the busiest worker on a
  server of its own instead.

With several copies, it proposes one more when all of their servers are under load, and one fewer
when all are idle. It also says when autoscaling is at its most copies, never scaled or keeps
refusing, and when a canary has been left running.

## Managed cloud load balancers (optional HA)

Phase 1's default `kind: edge` load balancer costs nothing extra and works across any mix of
providers and own servers. When you want to remove the front server as a single point of failure,
set `scaling.loadBalancer.kind: provider` in `opscrew/plan.yaml` (a paid add-on on your cloud
account; `opscrew design`, `opscrew_placement_estimate`, and re-pricing include its dated monthly
price line in `plan.cost` before you approve any plan):

- **Supported cloud providers right now:**
  - **Hetzner Cloud:** `lb11` €7.49/mo, `lb21` €21.49/mo, `lb31` €42.99/mo (published net rates as
    of 2026-12-30, excl. VAT, from https://www.hetzner.com/cloud/load-balancer).
  - **DigitalOcean:** `$12/mo` per node for sizes `"1"` through `"6"` (`$12`–`$72/mo`, published
    rates as of 2026-12-30, excl. tax, from
    https://docs.digitalocean.com/products/networking/load-balancers/details/pricing/).
  - **Scaleway:** `LB-S` €23.65/mo, `LB-GP-M` €45.63/mo, `LB-GP-L` €78.62/mo, each with the public
    IPv4 address it needs (€3.65 of it; from Scaleway's public product catalogue, read 2027-01-02,
    excl. VAT).
  - **OVHcloud:** `SMALL` €9.97/mo, `MEDIUM` €18.97/mo, `LARGE` €43.97/mo, `XL` €153.97/mo, each
    with the gateway and the floating IP its public address needs (€3.97 of it; from OVHcloud's
    public catalogue for Ireland, read 2027-01-02, excl. VAT).
  - **Akamai Cloud (Linode):** a NodeBalancer, $10/mo (from
    https://www.akamai.com/cloud/pricing/nodebalancers, read 2027-01-02, excl. tax).
  - **UpCloud:** `production-small` (2 nodes) €33.47/mo, `production-medium` (5 nodes) €78.47/mo,
    each with its floating IP address (€3.47 of it; from https://upcloud.com/pricing/, as of
    2027-01-02, excl. VAT). **These two prices aren't confirmed yet:** OpsCrew has them from a search
    engine's excerpt of that page, so compare them with the page before you approve.

  Side by side: [what each load balancer does](#what-each-providers-load-balancer-does). What differs
  there: [Scaleway and OVHcloud](#scaleway-and-ovhcloud),
  [Akamai Cloud (Linode) and UpCloud](#akamai-cloud-linode-and-upcloud).
- **Refused clearly elsewhere:** All web copies must be on the same provider, `dns.provider` must
  be `cloudflare` with `dns.domain` set and `dns.proxied: true` (so Cloudflare terminates public
  TLS and OpsCrew uploads a Cloudflare Origin CA certificate to the load balancer), the server must
  not be shared with another OpsCrew app.
  Unproxied DNS, unknown sizes and the providers
  [without a load balancer that fits](#providers-whose-load-balancer-opscrew-doesnt-use) are refused
  with a plain-English message.
- **Public source filtering and Cloudflare bypass:**
  - **DigitalOcean (filtered to Cloudflare IPv4):** When `security.httpAllowedFrom` is `"edge"` (the
    default for proxied Cloudflare plans), OpsCrew attaches a `firewall { allow }` block to the
    DigitalOcean load balancer admitting public port 443 **strictly from Cloudflare's IPv4 ranges**
    (DigitalOcean load balancers are IPv4-only and reject IPv6 CIDRs in `firewall.allow`), so
    visitors cannot bypass Cloudflare's proxy and WAF directly to the load balancer. During Run 1
    (`prepare`), OpsCrew temporarily adds your computer's public IPv4 `/32` via
    `TF_VAR_lb_probe_cidrs` (disclosed in the prepare approval note and never committed to git;
    override with `OPSCREW_LB_PROBE_IPV4`) so Run 2's direct HTTPS origin probe succeeds, and Run 2
    (`active`) drops that `/32` automatically when DNS cuts over.
  - **Every other provider except Hetzner Cloud (filtered to Cloudflare):** the same,
    with the load balancer's own list of allowed addresses (on Linode a Cloud Firewall in front of
    it, which takes Cloudflare's IPv6 ranges too).
  - **Hetzner Cloud (no public LB source filtering — requires `security.httpAllowedFrom: any`):**
    Hetzner Cloud load balancers cannot filter public inbound source IP addresses (Hetzner Cloud
    Firewalls attach only to servers, not load balancers). That means **Hetzner's load balancer
    public address can be reached directly around Cloudflare**, bypassing Cloudflare's proxy and
    WAF. OpsCrew refuses `scaling.loadBalancer.kind: provider` on Hetzner unless you explicitly set
    `security.httpAllowedFrom: any` in `opscrew/plan.yaml` to accept this; use another provider above
    if you require Cloudflare-only source filtering on a managed load balancer, or keep `kind: edge`.
- **Front-server reverse proxy is skipped (no HTTP Basic Auth):** Behind a
  managed load balancer, requests flow directly from the load balancer to each web server's
  `app-proxy:18090` over the private network and never pass through the front server's Caddy,
  nginx, or OpenLiteSpeed proxy. Because of this, `security.basicAuth` (the front proxy is what
  enforces HTTP Basic Auth) is refused together with `scaling.loadBalancer.kind: provider` — use
  `security.cloudflareAccess` instead when protecting an environment behind a managed load
  balancer — and custom proxy additions (`opscrew/proxy/additions.*`) and front-server `www`
  redirects are not on the request path. [Canary rollouts](#canary-behind-a-managed-load-balancer)
  work there.

**How traffic, TLS and cutover work:**

- **TLS ends at the load balancer with your Cloudflare Origin CA certificate:** During `prepare`,
  OpsCrew uploads the app's Cloudflare Origin CA certificate directly through your cloud provider's
  API (its private key stays only in your local `generated_values.json` and is never written to
  Terraform files, Terraform state, logs or approvals; if a certificate with the same name already
  exists on the provider with a different fingerprint, OpsCrew refuses to reuse it). Not at Akamai
  Cloud (Linode): nothing is uploaded there, and the key is in the
  [encrypted state](#akamai-cloud-linode-and-upcloud). Terraform
  references the uploaded certificate read-only (`data "hcloud_certificate"` on Hetzner,
  `certificate_name` directly on DigitalOcean), and HTTPS runs end-to-end from Cloudflare's edge to
  the load balancer without opening a public port-80 redirect loop. The load balancer's public IPv4
  stays in OpenTofu outputs and is never committed to `opscrew/plan.yaml`.
- **Plain HTTP over the provider's private network to every web server's `app-proxy:18090`:** The
  front server (`app`) and every web copy in `app.servers` publish their per-app `app-proxy`
  (`kamal-proxy`) on port `18090` bound to their provider-private address — never on public ports
  80 or 443 on copies:
  - **Hetzner:** creates a private `hcloud_network` (`10.10.0.0/16`, subnet `10.10.1.0/24`) with
    `use_private_ip = true` (`10.10.1.2` for the load balancer, stable `10.10.1.10+` addresses
    persisted per web server in `deployment.loadBalancer.serverPrivateIps` so removing a middle
    copy never renumbers surviving servers), installs OpsCrew's fail-closed `DOCKER-USER` filter
    (`OPSCREW-lb-private`) on every web server admitting TCP `18090` strictly from `10.10.1.2`, and
    runs HTTP health checks on `app.healthPath` over port `18090`.
  - **DigitalOcean:** routes over the region's VPC to each Droplet's private IP
    (`OPSCREW_PRIVATE_IPV4`, discovered from DigitalOcean's metadata service during deploy and
    preserved in `.env` across deploys, rotations, and moves so plain `docker compose ps` works on
    the server) on port `18090`, with the cloud firewall admitting TCP `18090` strictly from
    `source_load_balancer_uids` and HTTP health checks on `app.healthPath`.
- **Two-run, reversible cutover in `opscrew provision`:** Each `opscrew provision` executes at most
  one cutover stage, and `opscrew status` shows the current stage (`prepare`, `active`, or
  `rollback`):
  1. **Moving to `kind: provider` (Run 1 `prepare` → deploy → Run 2 `active`):**
     - **Run 1 (`prepare`):** uploads the Cloudflare Origin CA certificate via the provider API
       (hash-approved and recorded immediately; `--plan-only` prints the certificate plan and hash
       and stops before `tofu plan` until the certificate is uploaded; at
       [Akamai Cloud (Linode)](#akamai-cloud-linode-and-upcloud) nothing is uploaded, and the
       certificate is part of the load balancer's own plan), creates the load balancer
       and private-network/firewall attachments while DNS and front-server edge balancing stay on
       `app`, closes port `18090` on every web server to all but the load balancer (the `lb-private`
       `DOCKER-USER` filter, or the cloud firewall on DigitalOcean and Linode), and pushes Compose
       files publishing that port.
     - **Wait for your deploy workflow** to finish binding `app-proxy` on port `18090` on every web
       server.
     - **Run 2 (`active`):** reads `load_balancer_ipv4` from OpenTofu outputs, polls provider
       target health through startup `"unknown"` states AND verifies 3 consecutive `2xx` HTTPS
       responses directly from the load balancer's IPv4 (with `Host` + TLS SNI pinned against the
       Cloudflare Origin CA certificate) before moving DNS to the load balancer and retiring the
       front server's edge upstream pool.
  2. **Moving back to `kind: edge` (Run 1 `rollback` → deploy + DNS TTL → Run 2 `edge`):**
     - **Run 1 (`rollback`):** whether leaving from `active` or abandoning from `prepare`, restores
       front-server edge balancing and points DNS back to `app` while keeping the load balancer
       alive during DNS propagation, and pushes Compose files without port `18090` so the next
       deploy unbinds it cleanly.
     - **Wait for your deploy workflow** to finish unbinding port `18090` and for at least one DNS
       TTL (5 minutes) to elapse.
     - **Run 2 (`edge`):** verifies the 5-minute drain window has elapsed and port `18090` is no
       longer bound on any web server, destroys the idle load balancer (with destroy confirmation),
       removes the `lb-private` filter where there is one, and deletes the origin certificate from
       your provider if `prepare` uploaded one.
   - **Removing the whole app:** `npx opscrew destroy` deletes the load balancer, then the certificate
     OpsCrew uploaded for it, with its private key. Both are listed and approved first. If the
     certificate can't be deleted, it says which one to delete by hand.

- **What still stops if `app` fails:** Moving visitors behind a managed load balancer keeps web
  requests flowing to surviving copy servers, but deploys, scheduled jobs (cron and single
  workers), scaling, automatic crash-loop rollback, and every backing service placed on `app` still
  stop while `app` is down. Visitors get the release the other servers have. If
  your database runs on `app`, your app will not survive losing `app` — place databases and caches
  on another server (`services[].server`), and note that a PostgreSQL standby is promoted by hand
  (`npx opscrew db promote`). When `app` is gone for good, `npx opscrew retarget --server-lost app`
  [replaces it behind the load balancer](retarget.md#behind-the-providers-load-balancer) while the
  others go on serving. Deploying while `app` is down, without replacing it, isn't built.
- **Autoscaling kept servers behind a managed load balancer:** `scaling.loadBalancer.kind: provider`
  works together with kept-server web autoscaling (`scaling.autoscale` with `poolMode: kept`) on
  every provider above, with **no provider API key on any server** and no OpenTofu state drift:
  - **Health-check gate (`:18091`):** every web server's `app-proxy` runs a small second listener
    on port `18091` (restricted to the load balancer by the `DOCKER-USER` filter or, on
    DigitalOcean, its cloud firewall) that passes the app's own health check while the copy is in and
    answers `503` while it is out. Visitor traffic stays on port `18090`. On Linode and UpCloud the
    gate is a path on port `18090` instead, [as below](#akamai-cloud-linode-and-upcloud).
  - **Safe in and out:** a copy opens its gate only after passing its health check. Before scaling
    in, its gate closes first, the autoscaler waits for the balancer's checks
    (`healthCheckIntervalSeconds × 3`) plus `drainSeconds` while open requests finish on `:18090`,
    and only then stops the container.
  - **Fail-open self-start (10 minutes):** each kept copy records the autoscaler's last `status`
    check. If it has not heard from `app` for 10 minutes, its local timer starts the app's web
    container on the release it holds, checks its health, and opens its gate (within the approved
    copies and monthly budget cap). It never self-starts while the app is held, stopped, closed,
    locked, paused, or in a canary, and it never stops anything by itself. `npx opscrew status`
    shows when a self-start happened, and when `app` returns the autoscaler adopts the running
    copies and honors its usual cooldown before scaling in.
  - **A copy that is scaled in** holds nothing up: OpsCrew doesn't wait for it when it turns the load
    balancer on or puts a server in the private network.
  - **Still refused:** servers on demand (`poolMode: on-demand`) behind a provider's load balancer, and
    apps on a shared server (`target.shares`).
  - **Not yet proved on a live provider balancer:** what each provider does with open
    connections (including WebSockets) when a target fails its health check, and what each provider
    does when every target is unhealthy, await a live balancer test.

```yaml
security:
  httpAllowedFrom: any  # required on Hetzner (Hetzner LBs cannot filter public sources);
                        # the others support the default "edge" (Cloudflare only)

scaling:
  loadBalancer:
    kind: provider    # "edge" ($0 default) or "provider"
    size: lb11        # optional provider size (refused for "edge")
    policy: least_conn
```

### What each provider's load balancer does

Prices are a month for the smallest size OpsCrew offers, without tax, as listed with their sources
[above](#managed-cloud-load-balancers-optional-ha). "Not documented" is what the provider's own pages
don't say, so OpsCrew can't promise it.

| Provider | From | Its health check asks | Who can reach it | Not documented |
|---|---|---|---|---|
| Hetzner Cloud | €7.49 | your app's health path, or the gate on port `18091` | everyone: it can't filter, so you set `httpAllowedFrom: any` | what happens to open connections when a server fails its check |
| DigitalOcean | $12 | the same as above | Cloudflare only | what happens to open connections when a server fails its check |
| Scaleway | €23.65 | the same as above | Cloudflare only | how long the replacement of a failed machine takes |
| OVHcloud | €9.97 | the same as above | Cloudflare only | what happens to open connections when a server fails its check |
| Akamai Cloud (Linode) | $10 | a path of OpsCrew's own on port `18090` | Cloudflare only, by a Cloud Firewall | what happens to open connections, and which addresses its checks come from |
| UpCloud | €33.47, not confirmed yet | a path of OpsCrew's own on port `18090` | Cloudflare only: others get an error | what it answers while no server is healthy |

The gate is there with autoscaling or the crash-loop rollback, and it asks your app as an HTTPS
request (`X-Forwarded-Proto: https`). Without them the provider's check asks your app itself, over plain
HTTP: the health path must then answer 200 there. If your app sends plain HTTP to HTTPS, leave the health
path out of that redirect, or the move to the load balancer is refused.

### Providers whose load balancer OpsCrew doesn't use

`kind: provider` is refused there; `kind: edge` works.

| Provider | Why |
|---|---|
| Contabo | Its load balancer (in its Labs) never asks a server whether it is healthy, so a copy couldn't be taken out before it stops |
| Kamatera | No documented API or OpenTofu resource makes one |
| netcup, Proxmox VE | They have none |
| Vultr | Its pages don't say whether the load balancer survives the failure of one of its machines, or what more machines cost |
| IONOS Cloud | The one that checks over TCP can't filter who reaches it. For the other, its pages don't say what survives a failure or how your app sees the visitor's address |
| OVHcloud VPS | OVHcloud's separate load balancer checks every 30 seconds at the fastest, and no page says how it reaches a VPS privately |

### Scaleway and OVHcloud

- **One more private network.** OpsCrew makes a private network for the app's servers
  (`10.126.1.0/24`) and gives each web server a second network interface there. No server restarts,
  and its public address stays. The network must be free of other uses, and every web server has to be
  in the load balancer's region. When you go back to `kind: edge`, the load balancer goes and the
  servers stay in the network, so nothing restarts then either; the network itself is free.
- **On every web server,** the `DOCKER-USER` filter lets only the load balancer's addresses reach
  ports `18090` and `18091`.
- **Scaleway: three runs to turn it on.** A certificate belongs to one load balancer there, so the
  first `opscrew provision` makes the load balancer, the second uploads the certificate through
  Scaleway's API (its key is in no OpenTofu state) and opens port 443, and the third moves your domain
  after your deploy workflow has run. Until the second, the load balancer answers nothing.
- **Scaleway: a short gap when its machine fails.** A load balancer of these sizes is one machine.
  When it fails, Scaleway starts a replacement that takes over the address; your site doesn't answer
  until then. Scaleway doesn't say how long that takes.
- **Scaleway: what the key needs.** Give your API key `LoadBalancersFullAccess`, `VPCFullAccess`,
  `PrivateNetworksFullAccess` and `IPAMFullAccess` on the project as well.
- **OVHcloud: OpsCrew sets up the new interface.** OVHcloud leaves that to you, so once the first
  run has attached it, OpsCrew writes one network file on each web server, in a plan you approve by
  its hash, one server at a time. It names the interface by its hardware address and gives it no
  default route and no DNS server. OpsCrew then connects again over the server's public address; if
  it can't within two minutes, the server takes the file back by itself.
- **OVHcloud: the project needs a vRack.** New Public Cloud projects get one by themselves. For an
  older one, order a vRack (free) in the OVHcloud control panel and add the project to it.
- **OVHcloud: where the certificate is.** OpsCrew puts it in OVHcloud's Key Manager through the API,
  and OpenTofu knows only its id.
- **Not yet proved on a live account:** OpsCrew's tests run the real OpenTofu providers and recorded
  answers, never these two providers' own load balancers.

### Akamai Cloud (Linode) and UpCloud

- **Joining the private network restarts each web server.** A load balancer there reaches your
  servers only over a private network, and a running server gets its place in it only with a restart
  (Linode) or a shutdown and start (UpCloud). So the first runs of `opscrew provision` do just that:
  **one server a run**, each approved by its own plan, and the next only when this one is healthy
  again. The copies come first. The `app` server comes last, and its approval says that your site is
  down while it restarts. A server that a later `opscrew provision` makes joins from the start.
- **If a run stops halfway,** run the same command again: it first brings back the server it had shut
  down. That also works when you have set `kind: edge` meanwhile: OpsCrew finishes that one server and
  leaves the others alone.
- **Your app sees an HTTPS check.** OpsCrew asks your app's health path with `X-Forwarded-Proto: https`,
  as for a visitor, so an app that sends plain HTTP to HTTPS still counts as healthy.
- **Only one port.** These load balancers can't check another port than the one they send visitors
  to. So OpsCrew's check is a path on port `18090` that OpsCrew answers itself, not your app:
  `200` while the copy is in, `503` while it is out and before your app's first release. It says
  nothing else, and an outside visitor can't switch it.
- **Back to `kind: edge`:** the load balancer goes and the servers stay in the network, so nothing
  restarts.

**Akamai Cloud (Linode):**

- **OpenTofu only.** A NodeBalancer takes the certificate's private key only as part of its
  configuration, so the key is in the infrastructure's state. OpsCrew allows that only with OpenTofu,
  which encrypts the state, and refuses with Terraform. The key is in no log, plan or message, and on
  no server.
- **The private address stays.** Each web server gets a private IPv4 address
  (`192.168.128.0/17`), which Linode doesn't take back.
- **One lock on port `18090`: the Linode's Cloud Firewall.** Linode's customers in a region share that
  private network, and the firewall lets only NodeBalancers' addresses (`192.168.255.0/24`) reach the
  port. There is no second filter on the server itself. Linode doesn't say whether another
  customer's NodeBalancer could be pointed at your server's address, so don't let your app trust a
  request only because it came over that port.
- **Servers with "Linode interfaces" are refused** before anything changes: they can't have such an
  address. OpsCrew makes its Linodes with the kind that can.
- **The token** needs **NodeBalancers: Read/Write** as well.

**UpCloud:**

- **OpsCrew shuts the server down gently itself** and waits until it is off. Left to UpCloud's
  Terraform provider, a server that takes longer than two minutes would be switched off hard.
- **OpsCrew sets up the new interface,** as on OVHcloud: one network file on each web server, in a
  plan you approve by its hash, which undoes itself when the server doesn't answer within two
  minutes.
- **The server's own firewall** (UpCloud has no usable cloud firewall) lets the load balancer's
  network reach port `18090`, and nobody else.
- **Anyone else gets an error.** Visitors who don't come through Cloudflare reach UpCloud's load
  balancer, never your servers.
- **Some approvals ask you to type the app's name.** The list of addresses that may reach the load
  balancer is a rule, and UpCloud's provider changes a rule by making the new one and then deleting the
  old one. OpenTofu counts that as a deletion. It happens when the traffic moves to the load balancer
  and whenever Cloudflare's addresses change. The approval says so when the rule is all that goes.
- **The balancing method is UpCloud's own:** it has no setting for it, so `least_conn` has no effect
  there.
- **The sub-account** of the token needs load balancers and networks as well. The floating IP address
  is deleted with the load balancer.

**Not yet proved on a live account:** OpsCrew's tests run the real OpenTofu providers and the real
`kamal-proxy`, never these two providers' own load balancers.

## Canary and percentage rollouts (`opscrew canary`)

On provisioned cloud servers and servers you own, you can send a controlled slice of live traffic
(`1%` to `99%`) to a new pinned image digest from your app's own registry repository before
switching 100% of requests, using `kamal-proxy`'s built-in rollout split.

### Enable canary rollouts

Canary rollouts are opt-in so apps that do not use them never emit extra cookies or workflow
inputs. Add `scaling.canary.enabled: true` to `opscrew/plan.yaml` and provision the change first:

```yaml
scaling:
  canary:
    enabled: true
```

```bash
npx opscrew provision
```

Provisioning updates your reverse proxy to set the sticky `kamal-rollout` cookie, adds the
`canary` profile service to `compose.yaml`, and adds `mode: canary` support to the deploy
workflow. `opscrew canary start` refuses to run until `scaling.canary.enabled` is true and
applied.

### Canary behind a managed load balancer

With `scaling.loadBalancer.kind: provider` the commands, shares and approvals are the same, at every
provider with a load balancer. The load balancer's visitors don't pass the front server's proxy, so
each web server then runs one more small container, `canary-front` (the same Caddy image, 64 MB),
which sets the `kamal-rollout` cookie. A visitor keeps one release whichever server the load balancer
picks, and `opscrew canary abort` gives everyone the release again within seconds, without a change
at the load balancer. The visitor's address and protocol reach the app as before.

- **The deploy after you turn it on or off** changes what answers the load balancer on each server.
  One server at a time first leaves the load: its health check fails on purpose until the load
  balancer has stopped sending and open requests are done. Then the container changes, and the next
  server waits until this one is counted in again. It takes a few minutes longer, once. An app with
  one web server (or with all others scaled in) has no one to serve meanwhile, so that deploy
  interrupts it for a few seconds.
- **The health path:** except at Akamai Cloud (Linode) and UpCloud, the load balancer asks the app's
  own health path, so `app.healthPath` must be a path of its own, such as `/health`, not `/`. While a
  server leaves, it answers that path with an error to everyone.
- **A deploy that stops in between** leaves at most one server out of the load, and the next deploy
  brings it back.

### Start, adjust, promote, or abort a canary

```bash
npx opscrew canary start --image ghcr.io/acme/shop@sha256:<digest> --percent 10
npx opscrew canary status
npx opscrew canary set --percent 50    # add --image <digest> to insist on one canary
npx opscrew canary promote    # clears the split and runs the normal release deploy workflow
npx opscrew canary abort      # stops routing to the canary and removes the canary container
```

**How traffic splitting, migrations, and promotion work:**

- **Workflow-backed `canary start`:** `opscrew canary start` dispatches the environment's deploy
  workflow with `mode: canary`, the pinned digest, and `canary_percent`, bound to a SHA-256
  approval hash (the same model as `opscrew promote`). The workflow run verifies image provenance,
  pulls with `secrets.GITHUB_TOKEN` (and logs out on exit), refuses if the app is held
  (`.snapshots/.held`) or already has an active rollout, takes the pre-release snapshot, runs
  `app.releaseCommand` with its output kept on the server in `release.log`, and starts the
  `canary` Compose profile across every web server. If any server fails to start, the workflow
  rolls back the canary on every server that already started while leaving production traffic on
  the previous version. A cancelled run does the same. Only a canary that this attempt of the run
  started is taken away: one that already ran stays. If that cleanup can't finish on a server, the
  run names the server and what is left there, and `opscrew canary abort` removes it. An abort needs
  the app's `app-proxy` container. If that is down, first run
  `docker compose up -d --no-deps app-proxy` in `/srv/apps/<app>` on that server. GitHub ends a
  cancelled run after 5 minutes, so a slow start can outlast the cleanup: then
  `opscrew canary abort` removes what is left.
- **Database migrations must be expand-only:** While a canary runs, both the primary version and
  the canary version serve live traffic against the same database at once. Any migration run by
  `app.releaseCommand` must stay backwards-compatible with the currently running release (add new
  columns or tables as nullable or with defaults; avoid destructive drops or renames until after
  promotion).
- **Automatic visitor stickiness via `kamal-rollout` cookie:** When `scaling.canary.enabled` is
  true, OpsCrew configures your edge proxy (**Caddy**, **nginx**, or **OpenLiteSpeed**), or
  `canary-front` behind a managed load balancer, to set a
  host-only `HttpOnly; SameSite=Lax` (and `Secure` over HTTPS) `kamal-rollout` cookie whenever a
  visitor's request does not already carry one, so visitors stay pinned to either the primary or
  canary version across requests. Note that on a visitor's first response, if your app also emits
  a `Set-Cookie: kamal-rollout=...` header, both the edge's and the app's `Set-Cookie` headers are
  sent on that response; on subsequent requests the visitor already sends the cookie so the edge
  leaves it untouched.
- **Choosing who sees the canary:** OpsCrew does not manage `kamal-proxy`'s rollout allowlist yet,
  so every visitor is placed in the percentage split based on their `kamal-rollout` cookie.
- **Same runtime environment as `app` (Compose `canary` profile):** The canary container runs from
  a dedicated `canary` service under `profiles: ["canary"]` in your app's `compose.yaml`. It
  inherits `app.env`, memory limits, hardening, health checks, and backing dependencies, and
  `opscrew destroy` removes it automatically with the Compose project.
- **Deploy guards and unblocked `abort`:** The normal deploy workflow refuses to deploy while a
  canary rollout is active so pushes never overwrite a live split, and `canary start`, `set`, and
  `promote` refuse while a deploy workflow is running. **`opscrew canary abort` is never blocked
  by a running deploy workflow** and waits briefly on `.start.lock` instead of failing immediately,
  so you can always stop a broken canary. On a multi-server app, running `opscrew canary abort`
  while a `canary start` workflow is still starting later copy servers can leave a rollout running
  on a copy server that finished starting after abort ran — re-run `opscrew canary abort` once the
  workflow finishes to clear every copy.
- **Safe promotion via the release deploy workflow:** `opscrew canary promote` does not leave the
  `canary` container serving live traffic. Its host plan binds the canary's pinned digest into the
  plan hash and verifies the running canary's image matches before mutating anything; after you
  approve that hash, it clears the rollout split, removes the temporary `canary` container while
  keeping the primary container serving, and dispatches the app's normal release deploy workflow
  with the canary's pinned digest so `.env`, `kamal-proxy` settings, workers, cron, and release
  labels update together.
- **An approval is for one canary:** The plans of `set`, `promote` and `abort` name the canary's
  image, so approving one later (in CI, or from a saved hash) never changes a canary that replaced
  the one you reviewed.
  - **On several servers,** each server's plan names the canary there. No server changes until every
    server's plan is approved.
  - **`--image <repository>@sha256:<digest>`** on `set`, `promote` and `abort` is optional. It
    refuses the plan when a server runs another canary.
  - **Before it changes a server,** OpsCrew compares the digest there again and stops when it is
    another one. A tag never counts as the same image, because a tag can move.
  - **`set`** makes no plan when a server has no canary, a stopped one, or one whose image can't be
    read. The server checks again that the canary runs.
  - **`abort`** still works then. Where no canary is found, its plan says so: an abort on a server
    whose canary is gone is done, and one that finds a new canary stops. Where the image can't be
    read, the plan says it is unknown, and approving it removes whatever canary runs there by then.
    When it fails on one server it goes on with the others, then names each server that isn't done:
    run it again for those.
  - **`promote`** needs the same running canary on every server. It refuses before anything changes,
    and names each server that runs another canary, a stopped one or none.
  - **When Docker can't say** whether a canary is on a server, nothing changes there. OpsCrew finds
    the canary by its container, also when `compose.yaml` no longer has the `canary` service.
  - **A `promote` that stopped half-way,** or whose deploy failed, can be run again with the same
    hashes. A server where that image was already promoted counts as done. That ends when another
    release finishes on the app's own server (a rollback is one), when you abort, or when you start a
    new canary. A copy server counts only while the app's own server does, or once that server runs
    the image as its release.
  - **`opscrew status` and `opscrew canary status` say when a promotion is unfinished,** where it is
    done and what to run. [Below](#an-unfinished-promotion-in-status---json) is its JSON.
  - **A hash from an older OpsCrew** no longer matches: make the plan again.
- **On a server of yours and on a shared server:** `canary status`, `set`, `promote` and `abort` work
  as the app's `deploy` user there, also when the login OpsCrew uses becomes root only through
  Docker. A [second app on another app's server](shared-server.md) needs no root for them.
- **Plan-hash-bound approvals:** `canary start` requires approval bound to the SHA-256 hash of its
  workflow dispatch inputs, and `set`, `promote`, and `abort` require approval bound to the
  SHA-256 hash of each web server's host plan (pass `--approve <hash>` in scripts). None of `set`,
  `promote`, or `abort` pull images or send registry tokens. `opscrew canary status` is strictly
  read-only. Canary rollouts do not apply to Portainer, localhost, previews, hosting accounts, or
  serverless sites.

- **A canary that keeps restarting:** Docker starts a canary again when it stops, and says it runs
  meanwhile. `set` to a larger share and `promote` refuse a canary that is restarting, that its own
  health check calls unhealthy, that restarted less than 2 minutes ago, or that restarted again since
  the plan you approved. One that restarted earlier and runs since goes on, and the plan names the
  count. A smaller share and `abort` always work. `opscrew canary status` shows
  `canary=restarting` with `restarts=<n>`, and `opscrew status` says so too (`canary` in `--json`
  and in the `opscrew_status` tool: each server's `state`, `restarts`, `image` and `health`).

### An unfinished promotion in `status --json`

When a `promote` stopped before every server was done, or before its deploy finished,
`opscrew status --json` (and the `opscrew_status` tool) has:

```json
{
  "unfinishedPromotion": {
    "image": "ghcr.io/acme/shop@sha256:<digest>",
    "promoted": ["app"],
    "waiting": ["web-2"],
    "command": "opscrew canary promote"
  }
}
```

- `promoted` lists the servers whose canary was already taken away for it, and those that run the image
  as their release. `waiting` lists the others. It is empty when only the deploy is left.
- `command` finishes it: `opscrew canary promote`, or `opscrew canary abort` when a promote would be
  refused. It is there while the promotion's own deploy runs too, so look at that first.
- `promote` always starts the deploy, also when the canary has the release's own image. That is how
  values or settings you tried on a canary reach the whole app.
- `unfinishedPromotion` is left out when nothing is unfinished, when a server couldn't be read (the
  text of `opscrew status` says so) and for a plan without canaries.

## Bounded autoscaling (version 1: kept server pool)

When your app already runs stateless web copies in `app.servers` behind the front server's edge
load balancer (`scaling.loadBalancer.kind: edge`) or a managed provider load balancer
(`scaling.loadBalancer.kind: provider`), you can opt into OpsCrew's
bounded autoscaling controller (`scaling.autoscale` in `opscrew/plan.yaml`).

> **Version 1 saves no money:** Version 1 starts and stops app containers on the copy servers you
> already provisioned and keep paying for, so it saves no money on cloud server bills — it frees
> capacity during quiet periods and brings standby copies online automatically under load. To pay for
> extra servers only while the load needs them, see
> [on-demand cloud pool autoscaling](#on-demand-cloud-pool-autoscaling-version-2).

```yaml
scaling:
  loadBalancer:
    kind: edge
    policy: least_conn
  autoscale:
    app: shop
    environment: prod
    billing: kept
    statelessCopies: [web-2]
    minCopies: 1
    maxCopies: 2
    cooldownSeconds: 300
    triggers:
      - metric: cpu_percent
        scaleOutAbove: 70
        scaleInBelow: 25
        sustainedSeconds: 180
    monthlyBudgetCap:
      amount: 50
      currency: EUR
    allowScaleInRemoval: true
```

**What the thresholds mean:**

- `cpu_percent` counts per core, as `docker stats` does: 100 is one full core, so on a server with 4
  cores the web container can reach 400, and `scaleOutAbove: 70` there is less than a fifth of the
  server.
- `memory_percent` is the share of the web container's own memory limit.
- Both are the average of the web containers on `app` and on every active copy.
- Keep `scaleInBelow` under half of `scaleOutAbove`. When one of two copies stops, the other takes its
  load, and closer thresholds could start and stop copies in turn. `npx opscrew design` warns about
  them.

**After you update OpsCrew to 0.2.18,** run `npx opscrew provision` once if you installed autoscaling
with an earlier version. It shows the controller's corrected script and asks for your approval again;
until then the old one keeps running.

**How it works and what it enforces:**

- **Where the controller runs and what it can reach:** The autoscaler runs on `app` every 60 seconds
  as the `deploy` user (`opscrew-autoscale@<app>.timer`). It holds **no cloud, GitHub, or registry
  credentials**. On `app` it uses Docker (which reaches every container and file on that server). On
  each server in `statelessCopies`, OpsCrew installs `/usr/local/sbin/opscrew-copy-control` and an
  SSH key on `app` whose forced command allows only `status`, `stats`, `start`, `stop`, and
  `rollback` for this app. Anyone with root or `docker` group access on these servers (including the
  deploy runner) can use that access beyond the recipe's limits.
- **Strict isolation and preconditions:** Before installing, `opscrew provision` verifies that `app`
  and every server in `statelessCopies` host only this app (no `target.shares`, no other apps, no
  PR previews, no other app's deploy runner, and no misplaced copy-control key), that an alert path
  (the scheduled check key or uptime reports) is installed, that the full kept pool's monthly cost
  fits within `monthlyBudgetCap`, that `scaling.loadBalancer.kind` is `edge` or (for kept servers)
  `provider`, and that your
  deploy workflow respects `.controllers/active-copies` (so deploys keep stopped copies stopped).
- **Tamper-evident recipe and isolated decision program:** Every bound, price figure, and date is
  hashed into the plan's SHA-256 approval hash and pinned into a root-owned systemd drop-in. Before
  acting, the controller verifies the recipe and decision bundle SHA-256 hashes, coordinates on
  `.start.lock`, writes a concurrency lease, and evaluates the policy inside an isolated read-only
  container with `--network none` and no Docker socket.
- **Safe scale-out and drained scale-in:** On `scale-out`, the controller starts the next declared
  copy, waits for its HTTP health check on `app-proxy:18090` (holding `.start.lock` for up to about
  3½ minutes — 30 checks × 5 s timeout + 2 s sleep, or for
  [`deploy.healthTimeoutSeconds`](zero-downtime.md#an-app-that-starts-slowly) when the plan sets it —
  so a deploy arriving concurrently waits until the check finishes or times out), and then either
  adds it to `.controllers/active-copies` and reloads front upstreams (`start.sh upstreams`, for
  `kind: edge`) or opens its health-check gate (`gate-open`, for `kind: provider`). On `scale-in`
  (only when `allowScaleInRemoval: true`), it removes the copy from load **first** (updating front
  upstreams for `kind: edge`, or closing its gate with `gate-close` for `kind: provider`), waits for
  health checks and in-flight requests to drain (`drainSeconds + 2 × healthCheckIntervalSeconds` for
  `edge`, or `healthCheckIntervalSeconds × 3 + drainSeconds` for `provider`), and only then stops
  the copy container.
- **Approvals and removal:** Installing or changing `scaling.autoscale` requires typing `<app>-<env>`
  against the plan's SHA-256 hash; enabling `allowScaleInRemoval: true` additionally requires
  destructive confirmation (`allowDestroy`). Removing `scaling.autoscale` from `opscrew/plan.yaml`
  and running `opscrew provision` disables the timer, starts any stopped copies, deletes
  `.controllers/active-copies`, reloads all copies back into the front upstreams, and keeps
  `.controllers/actions.log` for audit history. OpsCrew asks the server whether the controller is
  installed, so this works on any computer and after you merged the change. If it can't ask, it says
  so.
- **Inspecting status:** `npx opscrew status` shows the active stateless copies, remaining cooldown,
  whether the installed recipe hash matches your locally approved hash, when the controller last
  ran and why it waited, and recent actions from `.controllers/actions.log`. A refusal that lasts is
  recorded there when it starts and then once an hour. Alerts from `refused-budget`, `refused-state`, or `recipe-changed`
  reach you on the path `observability.check.runner` names:
  - **GitHub's scheduled check (`actions`)** keeps one issue. While several alerts last, it shows one of
    them (a crash loop first, then the servers on demand, then scaling), and the next one when that is
    over. It also says when a controller doesn't run.
  - **Cloudflare's uptime report (`cloudflare`)** posts each alert once to your webhook, the servers on
    demand's too, and again when it comes back. It doesn't check whether the controllers run.
  - **`npx opscrew status`** shows each controller's newest alert, and whether it runs, on both paths.
- **When an alert closes:** a later run closes it once nothing is wrong and no scaling is due, for web
  copies and [workers](#workers-that-scale-on-their-queue) alike. After a copy that failed to start,
  that is when the next attempt works or the load (a worker's queue) has dropped. While a copy that
  should be off still runs, the alert stays open. A web copy that started but doesn't answer its
  health check, or that the reverse proxy couldn't be told about, is stopped again until the next
  attempt. Before it closes a web copy's alert, the controller updates the reverse proxy once more; if
  that fails, the alert stays open and the update is tried again after `cooldownSeconds`.
  `npx opscrew provision` closes the alert about a changed recipe, and the one about a worker or web
  copies that you stopped scaling.

## Workers that scale on their queue

The same controller can start and stop the copies of your [workers](workers-and-cron.md) by how
many jobs wait (`scaling.workerAutoscale`), with or without web autoscaling. An app that scales
only its workers needs no second web copy and no load balancer, and the controller never touches
the reverse proxy.

> **On servers you keep, it saves no money:** you pay for them whether a copy runs there or not.
> [On demand](#on-demand-cloud-pool-autoscaling-version-2), OpsCrew creates a worker's servers when its
> queue grows and deletes them after.

Name the servers in the worker first, then set its bounds:

```yaml
processes:
  workers:
    - name: mailer
      command: bundle exec sidekiq
      count: 1
      memoryMb: 256
      stopGraceSeconds: 60
      servers: [w-2, w-3]     # besides app, which always has the first copy
scaling:
  workerAutoscale:
    monthlyBudgetCap: { amount: 50, currency: EUR }
    workers:
      - worker: mailer
        copies: [w-2, w-3]        # after app's own copy, in the order they start
        minCopies: 1              # 0 also stops the copy on app
        maxCopies: 3              # app and every server in copies
        cooldownSeconds: 300
        backlog:
          command: bundle exec ruby -rsidekiq/api -e "puts Sidekiq::Queue.new('default').size"
          unit: jobs
          scaleOutAbove: 100
          scaleInBelow: 10
          sustainedSeconds: 60
          timeoutSeconds: 15      # 5 to 30
        monthlyShare: { amount: 20, currency: EUR }
        allowScaleInRemoval: true # false never stops a copy
```

A **copy** is the worker on one server, with all of its `count` containers. A server can hold the
copies of one scaled worker, or web copies that scale, not both.

**The backlog command** prints how much work waits, as one number and nothing else. It runs on
`app` every 60 seconds in a container of the worker's own service, so it has your app's code, its
values and its private network. Some more examples, for a queue named `default` or Celery's own:

| Library | Command |
|---|---|
| Sidekiq | `bundle exec ruby -rsidekiq/api -e "puts Sidekiq::Queue.new('default').size"` |
| Celery with Redis | `python -c "import os, redis; print(redis.Redis.from_url(os.environ['REDIS_URL']).llen('celery'))"` |
| Laravel, with Tinker | `php artisan tinker --execute="echo Queue::size('default');"` |

Try it once by hand before you turn scaling on; your framework may print a log line first, which
makes the reading invalid.

**What it does and what it enforces:**

- **One change at a time:** one run starts or stops at most one copy, of the web or of a worker.
  The web goes first; after a web change, the workers do.
- **A reading that can't be trusted changes nothing:** a command that fails, runs longer than
  `timeoutSeconds` or prints anything but one number leaves the copies as they are. Once that has
  lasted longer than the cooldown, you get an alert. What the command printed is never kept, in a
  log, an alert or anywhere else.
- **A copy finishes its job before it stops:** the controller sends the worker's own stop signal
  and leaves. A later run sees it stopped and records how it ended. A job still running after
  `stopGraceSeconds` is cut off, as in a deploy, and the record says so. Until the copy has
  stopped, nothing else changes for that worker.
- **With `minCopies: 0`** the command is still read while no copy runs, and the first waiting job
  starts one: that job waits for the next reading, up to a minute or a little more, and never for
  the cooldown after the last stop. Only after a start that failed does the next one wait for
  `cooldownSeconds`. The last copy stops only when the command prints 0.
- **A server that doesn't answer** stops every change for that worker, and you get an alert once
  that has lasted longer than the cooldown.
- **Deploys and rollbacks** keep a stopped copy stopped, with the new version ready for its next
  start. See [How a deploy updates them](workers-and-cron.md#how-a-deploy-updates-them).
- **Cost and memory:** a copy starts only while the environment's monthly cost fits
  `monthlyBudgetCap` and the worker's own servers fit its `monthlyShare`. Design counts one more
  worker container on `app` for the backlog reading.
- **Database connections:** for PostgreSQL behind [PgBouncer](databases.md#changing-its-limits),
  design counts the pool (your `poolSize`, or the default of 20) and one direct connection for each
  worker container with every worker at its most copies, and refuses a plan that doesn't fit. It
  checks no other database: make sure yourself that yours takes them all.
- **Thresholds:** design warns when `scaleInBelow` is at least half of `scaleOutAbove`, since copies
  could then start and stop in turn.

**Who can go beyond the bounds:** anyone with root or `docker` group access on these servers, the
deploy runner included, as for [web autoscaling](#bounded-autoscaling-version-1-kept-server-pool).
The backlog command runs from your app's image, so whoever can change the image (push to the branch
that deploys, or to its registry) can change what the command does. On each server of a worker's
copies, the controller's key can only read, start and stop the workers named for that server.

Turning it on or changing it asks for the same approval as web autoscaling. `npx opscrew status`
shows, per worker, where its copies run, which one is finishing its job, and the last reading.
Removing `scaling.workerAutoscale` (or one worker from it) and running `npx opscrew provision`
starts every copy that the plan still has again, on each server that answers; one that doesn't
starts its copy at the next deploy, and so does a worker that a deploy was holding up. The command
names each. While the app is stopped or held by a restore, the copies start with the app.

Taking a server off a scaled worker, or removing the worker or turning it off, stops its copy there
after its current job, also when you stop scaling it in the same edit. This comes before the new
bounds are in place or the controller goes. The command says when a copy is still busy: let it finish
before you restore a snapshot. If that server doesn't answer, or a deploy is at work on it, the
command stops and says so, and the controller goes on with its earlier bounds, or names the workers
that don't scale meanwhile: run it again. If the server is gone for good, take it out of the plan and
give it up with `npx opscrew provision --server-lost <name>`
([When an extra server is lost](split-placement.md#when-an-extra-server-is-lost)).
If you recreated it, put the worker back on it, run `npx opscrew provision`, then take it off again.
Two kinds of servers hold nothing up: one that your app was never deployed to, and one that you took
out of the plan altogether, where the command says when a copy may still run.

## On-demand cloud pool autoscaling (version 2)

With `poolMode: on-demand`, OpsCrew creates a server when the load rises and deletes it when the load
falls, for web copies, for workers or for both. You pay for a created server only while it exists.
Servers can be created at [Hetzner Cloud](hetzner.md#servers-on-demand),
[DigitalOcean](digitalocean.md#servers-on-demand), [Scaleway](scaleway.md#servers-on-demand),
[OVHcloud](ovhcloud.md#servers-on-demand) and [Akamai Cloud (Linode)](linode.md#servers-on-demand).
Your app itself may run at another provider, or on a server of your own with a public address.

**Why not at every provider:** the credential that creates these servers stays on your app's server, so
OpsCrew needs proof that it reaches nothing else of yours.

- **UpCloud:** its way to hold a token to some servers is a sub-account. By UpCloud's documentation a
  sub-account may change its own details, which include its rights, and nothing says that it is refused.
- **IONOS Cloud:** a token there can be held to one data centre, but any token can make more tokens for
  the same user. Whoever took it from your app's server could make one that still works after you
  deleted yours.
- **Vultr:** deferred pending a live test confirming that a service user in a second organization
  cannot create new API keys for itself (`POST /v2/apikeys`).
- **Kamatera:** its documentation names no way to limit an API key.

`poolMode: kept`, the default, never creates or deletes a server. The bounds, thresholds and alerts
work as in the two sections above, and both modes check the same things before they install.

### Turning it on

1. **Write it into `opscrew/plan.yaml`.** Give the copies names that `servers` doesn't have, and say
   where their servers are made:

   ```yaml
   scaling:
     loadBalancer:
       kind: edge
     autoscale:
       app: shop
       environment: prod
       poolMode: on-demand
       statelessCopies: [auto-1, auto-2]   # new names, the first one starts first
       minCopies: 1
       maxCopies: 3                        # app and both servers
       triggers:
         - metric: cpu_percent
           scaleOutAbove: 150
           scaleInBelow: 50
       monthlyBudgetCap: { amount: 40, currency: EUR }
       allowScaleInRemoval: true           # false never deletes a server when the load falls
     pool:
       provider: hetzner
       location: nbg1
   ```

   For workers, set `scaling.workerAutoscale.poolMode: on-demand` and name the servers in the worker's
   `copies`. Leave them out of the worker's own `servers`: that list is for servers you keep. A created
   server runs that one worker and nothing else, with no open port.
2. **Run `npx opscrew design`.** It adds the server type for each kind of copy, its hourly price and
   its address on the app's [private network](private-network.md) to `scaling.pool`, and shows the most
   these servers can cost a month. To choose a type yourself, change `serverType` there and run it again.
3. **Make a project for these servers alone** at the provider, and a token in it that can create and
   delete servers. The token OpsCrew uses for your other servers can't be used: this one is kept on your
   app's server, and whoever gets into that server could use it on everything it reaches.

   | Provider | What to make | What to set |
   | --- | --- | --- |
   | [Hetzner](hetzner.md#servers-on-demand) | A project, and a **Read & Write** token in it | `OPSCREW_CONTROLLER_HCLOUD_TOKEN` |
   | [DigitalOcean](digitalocean.md#servers-on-demand) | A team, and a token in it with **custom scopes** | `OPSCREW_CONTROLLER_DIGITALOCEAN_TOKEN` |
   | [Scaleway](scaleway.md#servers-on-demand) | A project, and an API key that has **InstancesFullAccess** on it and nothing else | `OPSCREW_CONTROLLER_SCW_SECRET_KEY`, `OPSCREW_CONTROLLER_SCW_PROJECT_ID` |
   | [OVHcloud](ovhcloud.md#servers-on-demand) | A Public Cloud project, and a service account whose policy has that project and **the listed actions** alone | `OPSCREW_CONTROLLER_OVH_CLIENT_ID`, `OPSCREW_CONTROLLER_OVH_CLIENT_SECRET`, `OPSCREW_CONTROLLER_OVH_PROJECT_ID` |
   | [Akamai Cloud (Linode)](linode.md#servers-on-demand) | A dedicated second Akamai account, and a Personal Access Token with **Linodes** and **Firewalls** Read/Write | `OPSCREW_CONTROLLER_LINODE_TOKEN` |

   ```bash
   npx opscrew credentials set OPSCREW_CONTROLLER_HCLOUD_TOKEN   # and each other variable
   ```

   At DigitalOcean a **team** takes the place of the project, and at Linode a **second account** does,
   also in the rest of this page.

   Do you want this for a second app or environment too? Then don't store the token: see
   [Two environments, two tokens](#two-environments-two-tokens).
4. **Run `npx opscrew provision`.** Before it changes anything, it checks that the token reaches nothing
   but this app's created servers. Then it asks for one approval for the program and the token on `app`,
   and one for each server of the app that has to learn the new servers' keys. The first says how many
   follow, and names [the pool's own id](#the-pools-own-id). No server is made yet. If your app scaled over servers you keep until now, this run first
   removes that scaling, with an approval of its own: nothing scales until step 6 is done.
5. **Merge OpsCrew's pull request and let it deploy.** The new servers get your app from `app`, which
   has a release for them from this deploy on.
6. **Run `npx opscrew provision` again.** It asks for one more approval, makes one server, starts your
   app on it, checks it and deletes it. Only when all of that worked is scaling turned on.

If your app already had a deploy with this plan, steps 4 and 6 are one run.

### The first server is a try

OpsCrew can't see beforehand whether a token may create servers, whether your account has reached a
limit, or whether a new server can reach `app`. So the last approval includes one real server, and
says what it costs. When every wait takes as long as OpsCrew allows, the server exists for about two and a
quarter hours. Where a provider bills each started hour (Hetzner, Scaleway,
or Linode), that is at least one hour of
that server, and at most three. It costs more only if your provider doesn't delete it or `app` goes off
meanwhile. A web copy gets no request of a visitor there. A worker may do a few of its jobs, and ends them
first. With both web copies and workers on demand, the try is a web copy.

- **If the try fails,** scaling stays off and your app runs as before. The message says what went
  wrong, for example that the token can only read, and which server may still be there, with its price.
  When your provider didn't say whether it made the server, it can still turn up later. The program on
  `app` looks every minute and raises an alert if one is there, and the next `npx opscrew provision`
  deletes it first.
- **If your computer or its connection goes off meanwhile,** the program on `app` deletes the server by
  itself. Run `npx opscrew provision` again to go on.
- **A later change** isn't tried again, unless you move the servers to another provider or location.

### The pool's own id

Another project of yours can have an app with the same name and environment, so names alone never tell
OpsCrew that it made a server. The first `npx opscrew provision` with servers on demand makes a random
id, such as `3f9a0c51b7e2`, which every server and address of this pool carries. OpsCrew counts, uses
and deletes only what carries it.

- **Where it is:** in the plan you approve, in the settings on `app`, and in a record on your computer
  (`pool.json` in the environment's folder under `.opscrew`). Each is enough without the other: another
  computer takes the id from `app`, and once `app` is lost, OpsCrew finds the servers it left with the
  record. OpsCrew deletes the record once the pool is gone.
- **Anything without the id** stops `npx opscrew provision` and `npx opscrew rotate controller-token`
  before they change anything. The message names what it found, and OpsCrew never deletes it.
- **When your computer and `app` have different ids,** another computer has set the pool up again.
  OpsCrew stops, changes nothing and says how to go on.
- **If both are lost,** the next `provision` makes a new id and can't know the old servers any more. It
  names each with its id at the provider. Delete them there yourself: they cost money.

### Two environments, two tokens

Your computer stores one `OPSCREW_CONTROLLER_HCLOUD_TOKEN` (or what your provider has instead, in the
table above), but each app and each environment with servers on demand has a project and a token of its
own. With more than one of them, store none
(`npx opscrew credentials remove OPSCREW_CONTROLLER_HCLOUD_TOKEN`) and set the variable for the run that
needs it. In bash or zsh, `read` keeps the token out of your shell's history:

```bash
read -rs OPSCREW_CONTROLLER_HCLOUD_TOKEN    # paste staging's token and press Enter
export OPSCREW_CONTROLLER_HCLOUD_TOKEN
npx opscrew provision --env staging
unset OPSCREW_CONTROLLER_HCLOUD_TOKEN
```

In another shell, store the token before the run with `npx opscrew credentials set`, and remove it after.

- **Runs that need it:** the first `provision` with servers on demand, one that moves them to another
  provider or location, `rotate controller-token`, and a `provision`, `destroy` or
  `retarget --server-lost` once `app` is lost. Any other `provision` leaves the token on `app` as it is,
  and says that it didn't check it.
- **The variable wins over a stored token,** so one you stored for another environment does no harm to a
  run with the variable set.
- **Another environment's token** is refused as soon as its project has a server. While it has none,
  OpsCrew can't tell, and puts it on this environment's `app`. So name the projects after the app and the
  environment, such as `shop-staging-on-demand`. To put a mistake right, set the right token and run
  `npx opscrew rotate controller-token --env <name>` at a moment when this environment has no created
  server: while it has one, the command refuses.

### What it can cost

- **The cap covers the worst case.** Your servers, plus every created server running the whole month
  (744 hours), must fit `monthlyBudgetCap`, and each worker's servers its `monthlyShare`. Otherwise
  design refuses the plan. Write the cap in the currency of the created servers' prices. When your own
  servers are priced in another one, the approval names the exchange rate it used.
- **A provider may bill whole hours.** At Hetzner, Scaleway,
  and Linode a server that runs for ten minutes costs
  one hour. So a server that isn't needed any more stays until that hour is nearly over, ready for the
  next rise, and is deleted then. DigitalOcean and OVHcloud bill by the second, so there it doesn't stay.
- **The cap binds OpsCrew, not the token.** Anyone with root on `app` or in its `docker` group (the
  deploy runner too) can create anything that token allows. Set a limit or a spending alert for that
  project at the provider.
- **If `app` is lost,** the program that deletes created servers is lost with it. Those that exist go
  on and cost money until you run `npx opscrew provision` or `npx opscrew destroy` with their token
  set, or delete them in the provider's console. Their names begin with the app's and end with the copy's,
  such as `shop-auto-1`. After `npx opscrew provision` made `app` anew, the run
  that tries a server (step 6 above) deletes the old ones first, and its approval names each with its id.
  Run these on the computer that set the pool up: only its record still has the
  [pool's own id](#the-pools-own-id). Set the token of the same project as before: with one of another
  project nothing finds the old servers. So when that computer has servers on record and the provider
  lists none, the first approval names them, says where to look and leaves it to you to go on.

### Things to know before you turn it on

- **Every app and every environment needs a project of its own** for its created servers. OpsCrew
  refuses a token whose project has anything else in it, also servers of another app with the same name
  and environment: they don't carry this [pool's own id](#the-pools-own-id). It can't see an app that
  has no server there at that moment. Two such apps in one project never delete each other's servers,
  but at Hetzner one can't make a server while the other has one of the same name.
- **A new server needs a few minutes** before it serves: it starts, installs Docker and gets your app's
  image from `app`. That suits a load that lasts, such as busy hours. For short peaks, use servers you
  keep.
- **It isn't for every app.** Copies on demand are refused with SQLite, a kept folder or volumes, whose
  data is on one server's disk; in the environment of [previews](previews.md); and on a server of yours
  that is reached only through a Cloudflare Tunnel.
- **To replace the token,** set the new one and run `npx opscrew rotate controller-token`
  ([Rotating your app's credentials](credential-rotation.md#your-own-tokens)).
- **To turn it off,** remove `scaling.pool` and set `poolMode: kept` with servers of yours, or remove
  the scaling, then run `npx opscrew provision`. It deletes the created servers first, and the token
  on `app` last.
- **A plan from before version 0.2.18** can have `poolMode: on-demand` without `scaling.pool`. Those
  versions accepted it and never created a server. Most commands stop and ask for `scaling.pool`;
  `npx opscrew status` and `npx opscrew destroy` leave the setting out and tell you. Add the pool as
  above, or change the mode to `kept`.
- **If you ran `npx opscrew rotate controller-token` with version 0.2.17,** it may have put a token on
  your server that nothing uses. When you turn servers on demand on, your new token replaces it. When
  you remove the setting instead, `npx opscrew provision` shows its deletion for your approval, and
  `npx opscrew destroy` deletes it with the app. Delete the old token at its provider too.

### How created servers follow your app

- **What a created server has:** Docker, a firewall that lets in only `app` over the
  [private network](private-network.md), and the web process or one worker. It never has your deploy
  key, a registry login or a database. `app` sends it the image, the Compose file and the settings
  over the private network, through one SSH command that only created servers have.
- **What your provider can read:** the server's first-boot file, for as long as the server exists. It
  holds the server's own private network key and none of your app's settings. With that key someone
  could reach your services' ports on the private network, which still ask for their passwords.
  `npx opscrew rotate network` replaces it.
- **Until the first deploy with servers on demand in the plan** none is created, not even the one that
  the install tries: `app` has no release for them yet.
- **A deploy, a rollback or `values set`** ends by asking `app` to bring each created copy to the new
  release, one at a time and in at most 15 minutes for all of them. It never fails for a copy that
  can't be brought along: the workflow run shows a warning, that copy gets no requests or new jobs,
  and `app` tries again every minute.
- **A server that stops answering** gets no requests. If it wasn't on the current release and settings,
  `app` gives it up after 3 minutes and deletes it, with whatever job it was doing. That goes for the
  only server made on demand too. When there are several and none of them answers, the private network
  of `app` itself may be what is down, so it waits 30 minutes. A computer of yours on that network
  that is off doesn't count. While the private network is off on `app`, no server is given up.
- **`npx opscrew rotate`** gives created copies a new password or secret before the old one stops
  working. After `rotate network` the load brings new servers in place of the old ones. `rotate
  deploy-key` has nothing to change on them.
- **`npx opscrew db promote`** points them at the new primary too, also while the old primary's server
  is down. If that was the app's own server, nothing can update them any more, so OpsCrew takes them
  off the private network: delete them in your provider's console.
- **`npx opscrew stop` and `restart`** stop created copies and delete their servers, a worker's once its
  job is done. The load brings new ones when the app runs again.
- **Taking servers on demand out of the plan, or `npx opscrew destroy`**, stops every created copy
  first (a worker finishes its job within its grace period), then deletes the servers and last the
  program and the credential that made them. Until that is done, no deploy, rotation or promotion
  starts a copy there again. If `app` doesn't answer, `npx opscrew provision` deletes the servers from
  your computer. While an `npx opscrew rotate` is unfinished, `npx opscrew provision` stops before it
  changes anything and says how to finish or undo that first: the rotation still needs the copies'
  settings on `app`. If a removal is cut off, the next `npx opscrew provision` shows what is left and
  removes it.
- **A canary can't start while a created web copy gets requests**, since its visitors would get the
  current release only. Wait until the load is lower and `npx opscrew status` shows none, or end them:
  set `scaling.autoscale.minCopies` and `maxCopies` to 1 with `allowScaleInRemoval: true`, run
  `npx opscrew provision`, start the canary once they are gone, and set both back after it. While a
  canary runs, no web copy is created.
- **Restoring a snapshot, moving the app or a service, and upgrading PostgreSQL to a new major version**
  need every copy stopped, so they refuse while the plan has servers on demand and say what to take
  out of it first.
- **Pipelines on GitLab, Azure DevOps and Bitbucket** deploy to one server, so a plan with one of
  them can't have servers on demand.

## Bounded autoscaling on a Docker Swarm (`scaling.swarmAutoscale`)

On a Docker Swarm (your own Swarm over SSH or a Swarm environment in Portainer), use
`scaling.swarmAutoscale` instead of `scaling.autoscale` / `scaling.workerAutoscale`. See
[Docker Swarm](docker-swarm.md#bounded-autoscaling-on-a-docker-swarm-scalingswarmautoscale) for the
full Swarm setup guide.

- **Web and worker scaling on existing nodes (`billing: "kept"`):** scales `app` replicas on
  sustained `cpu_percent` / `memory_percent` triggers and/or named `processes.workers` replicas on
  queue backlog commands (`--read-only --cap-drop ALL --network <stack>_internal`, 5–30 s timeout,
  64-byte stdout cap, raw output never logged). Multi-node Swarms deploy a `GET`-only
  `deploy.mode: global` (`node.platform.os == linux`) metrics collector on an `internal: true`
  overlay network (mounting `/var/run/docker.sock` on every Linux node); single-node Swarms read
  local manager stats directly.
- **No external credentials and strict replicas-only updates:** the scale-gate holds no Portainer,
  cloud, GitHub, or registry token. On Own Swarm it installs as a local systemd unit
  (`opscrew-swarm-autoscale@<app>`) with a root-owned recipe and SHA-256 drop-in; on Portainer Swarm
  it installs as a separate static (string-created, non-Git, non-webhook) stack
  `opscrew-<app>-scaler` with an immutable content-hashed Swarm `config` recipe bound into
  `stackPlanHash`. Installing with `allowScaleInRemoval: true` requires `allowDestroy` and typed
  `<app>-<env>`.
- **Portainer Git redeploy baseline:** on Portainer Swarm, Git redeploys briefly reset autoscaled
  services to `minCopies` during rollouts while the scale-gate yields on
  `UpdateStatus.State === "updating"`, then reconciles once the rolling update settles. On Own Swarm,
  `npx opscrew provision` reads live replica counts (clamped to `[minCopies, maxCopies]`) and
  streams them on stdin so deploys preserve current scale.
- **Adding Swarm nodes on demand is not in v1:** Swarm autoscaling scales container replicas across
  your existing Swarm nodes only; provisioning or draining Swarm nodes on demand is not in v1.

> The Swarm autoscaler runs on your Swarm manager (`dataNodeId`) as a local systemd service (on your
> own Swarm) or a separate static non-Git Portainer stack `opscrew-<app>-scaler` (on Portainer
> Swarm). It holds no Portainer, cloud, GitHub, or registry credential, checks its hashed recipe on
> every run, and changes only the replica counts of `opscrew-<app>`'s allowlisted services within
> `[min, max]`. Because Docker Swarm has no per-service access control, the scale-gate mounts the
> manager's Docker socket (`/var/run/docker.sock`), and on multi-node Swarms the global
> `metrics-collector` also mounts `/var/run/docker.sock` on every Linux node (bind-mounting a Unix
> socket `read_only` does not restrict Docker API writes); anyone with root on a Swarm node, in its
> `docker` group, or with Portainer administrator access can exceed the recipe's limits or reach
> other stacks on the Swarm. With worker queue triggers, whoever can change the app's image can
> change what the backlog command prints, and so when it scales, but never past the approved counts.
