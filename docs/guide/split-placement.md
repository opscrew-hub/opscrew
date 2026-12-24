# A server of its own for a service: split placement

By default, everything of your app runs on one server: the web process, its workers and cron jobs,
and every database, cache and broker. That is right for most apps, until one part outgrows it: a
busy database wants more memory than the app's server can spare, or you already have a server with
room, at another provider or at home.

OpsCrew can then give that one service a server of its own. The servers are joined by a
[private network](private-network.md), the service listens only there, and only the app's servers
reach it. Your app's code and settings files don't change: only the address the app is given does.

This works on servers: ones OpsCrew creates at any of
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs) (mixed freely), and
[servers you already have](own-server.md) that the internet reaches at a public address. It doesn't
apply to a [Portainer](portainer-target.md), [your computer](localhost.md),
[Cloudflare's hosting](cloudflare-hosting.md) or [GitHub Pages](github-pages.md): design refuses it
there and says why.

## Place a service

Add the server to `opscrew/plan.yaml` and name it on the service:

```yaml
servers:
  - name: db
    target: { provider: hetzner, mode: vps-compose, location: nbg1, serverType: cx23, backups: true }
services:
  - kind: postgres
    server: db
    # … the rest as before
```

- **A server's name** is short (up to 15 lower-case letters, digits or hyphens) and never `app`,
  which is the app's own server. A server OpsCrew creates is named `<app>-<name>` at the provider.
- **Leave `location` and `serverType` out** and design fills them in: the app's server's location
  (the shortest hop), and the smallest type whose memory holds the services you put there, plus the
  system's share.
- **Only services move.** The web process, workers, cron jobs, the release command, [SQLite](https://www.sqlite.org/) and the
  reverse proxy stay on the app's server. An extra server serves no web traffic.
- **A bare-metal LinuxGSM game** can use it too: the game stays on its server and its services go on
  others. A few things differ, such as where the login is and what can't move yet; see
  [Supporting services on their own servers](game-server-agent.md#supporting-services-on-their-own-servers).
- **Your own server as the extra one:** give it `target: { provider: own, mode: vps-compose, arch: amd64 }`.
  Design asks for its address and login once and keeps them on this computer, as it does for the
  app's server.

Then run:

```bash
npx opscrew design      # each server, its price, the total and the delay estimate
npx opscrew provision   # the plans, each approved by its hash
```

## What it costs

`npx opscrew design` shows each server with its provider, location, size and monthly price, the
services on it with their memory limits, and the total for the app. An extra server at a cloud
provider is billed like any other server of that size; a server you already have adds
no server cost. A budget you gave in the interview counts every server.

The private network itself costs nothing: OpsCrew sets up [WireGuard](https://www.wireguard.com/) on the servers, with no account
and no third party. The traffic between the servers counts toward each server's traffic at its
provider, as the app's own traffic does.

## The delay

Every query the app sends to a service on another server crosses the network and waits for the
answer. Design estimates that wait for each server:

```text
Each query from the app to db on server db waits about 1 ms (an estimate: 1 ms plus 1 ms per 50 km between nbg1 and nbg1, 0 km apart), so a page that makes 20 queries in a row takes about 20 ms longer.
```

- **It is an estimate,** from the distance between the two locations: about 1 ms, plus 1 ms for
  every 50 km. In the same location that is about 1 ms a query (0.8 ms measured in OpsCrew's
  tests); between Falkenstein and Nuremberg about 4 ms; between Falkenstein and Helsinki about 27 ms
  (36 ms measured).
- **Design warns above 5 ms a query,** because a page that makes many queries one after another
  then slows down noticeably. It says what would shorten it: the extra server in the app's server's
  location, or the service back on the app's server.
- **On a server you already have,** OpsCrew doesn't know where it is, so design says that
  `npx opscrew status` measures the delay once the servers are linked.
- **`npx opscrew status` measures the real round trip** of every link, so you can check the
  estimate.

Prefer the same location as the app's server. Put a service farther away only when you have a
reason, such as a server you already have elsewhere.

## Moving a service of a live app

When the app already runs and you change a service's `server` (to another server, or back to the
app's server by removing `server`), its data moves with it.

The app must run on one server for this. While it has [copies on other servers](scaling.md),
`npx opscrew provision` stops before any change: the copies would keep writing to the old copy of the
data, and those writes would be lost. Scale back first: in `opscrew/plan.yaml`, remove
`app.servers`, each worker's `servers`, `scaling.autoscale` and `scaling.workerAutoscale`, and take
each server that then runs nothing out of `servers`. Run `npx opscrew design` and
`npx opscrew provision`, merge the pull request and wait for the deploy. Run `npx opscrew provision` again for the window, which
doesn't start while a copy still runs, and add the copies back after the move.

1. **Design shows the maintenance window first.** It reads the database's size and estimates the
   app's downtime: about 2 minutes, plus a minute for every 100 MB of data.
2. **`npx opscrew provision` starts the new copy, empty,** on the new server, through the usual
   pull request and deploy. The app keeps using the old copy meanwhile.
3. **Then the window,** after you approve it (the approval lists every step):
   - the app's deploys are paused (the repository variable `OPSCREW_DEPLOY_PAUSED`; a push in the
     window skips its deploy job), and the window waits until no deploy runs;
   - the [scheduled check](alerts.md) is paused, if it is on;
   - the app, its workers and cron jobs stop;
   - [Postgres](https://www.postgresql.org/)'s data is dumped on the old server, copied to the new one, checked and restored;
   - the app's settings get the new address, and the app starts against the new copy and must
     pass its health check;
   - the deploys and the check resume.

   In a script, where nobody can answer, add `--allow-downtime` to approve the window
   (`npx opscrew provision --allow-downtime`). It approves only the maintenance window: every other
   plan still needs its own approval, with `--approve` and its hash. In a terminal you are always
   asked.
4. **A failure before the app has started on the new copy** puts the app's settings back and starts
   the app on the old copy: nothing is lost, and you run `npx opscrew provision` again when ready.
5. **Once the app has started on the new copy, OpsCrew only goes forward.** The app may already
   have written to the new copy, so going back would lose those writes. If a later step fails, run
   `npx opscrew provision` again: it finishes the switch.

The old copy stays on its server, stopped, with its data. When you are sure the app runs well on the
new one, remove it:

```bash
npx opscrew provision --finish-move
```

It asks you to type the service's name, then deletes the old copy and its data. A server that runs
nothing else after that leaves `servers`, and the next `npx opscrew provision` deletes it after you
type its name, as [destroy](#removing-a-server) does.

Which services can move with their data:

- **Postgres:** its data is copied, as above.
- **[Valkey](https://valkey.io/), [Redis](https://redis.io/) and [Dragonfly](https://www.dragonflydb.io/):** they start empty on the new server, and design says so. Jobs
  waiting in a queue there are lost: let the queue drain first.
- **Every other service that keeps data** ([MySQL](https://www.mysql.com/), [MariaDB](https://mariadb.org/), [MongoDB](https://www.mongodb.com/), the brokers and the engines) is
  refused on a live app, before any change. On an app that was never deployed, every service can be
  placed on any server.

One service moves at a time. Moving the whole app somewhere else is
[`npx opscrew retarget`](retarget.md): the extra servers stay, and the new app server joins the
private network ([Apps on several servers](retarget.md#apps-on-several-servers-and-monitoring)). To
keep a service at the old provider, place it on an extra server first, then move.

## Kafka, Redpanda and OpenSearch

[Kafka](https://kafka.apache.org/) and [Redpanda](https://www.redpanda.com/) run without a login unless you set `login: true` in their options, because
the app's code must send it (see [their login](brokers.md#kafkas-and-redpandas-login)). Without
it, the network protects them. On the app's server, only the app's containers reach them. On
another server, design says so: only the app's servers reach them, through the private network.

[OpenSearch](https://opensearch.org/) always has a login, inside `OPENSEARCH_URL` (see
[Search and analytics engines](search-and-analytics.md#each-engines-settings)). No device can
be given access to Kafka, Redpanda or OpenSearch: with a login, it is the app's only one; without
one, only the app's servers reach them. See [devices](private-network.md).

Every service with a login keeps the password OpsCrew generates for it. Between the servers,
WireGuard encrypts every packet and proves which server sent it, so OpsCrew adds no TLS on top.

## Every command covers every server

- **Deploys** update the services on every server before the app switches to its new version. A
  failure on a server stops the deploy before the app changes.
- **`npx opscrew status`** shows each server with its figures and containers, and the private
  network: each link, whether it is up, its last handshake and its measured round trip.
- **`npx opscrew logs --service db`** reads the lines on the server that runs `db`.
- **`npx opscrew drift`, `secure` and `verify`** check every server and name it in each line.
  `secure` also checks that each service on another server answers only on the private network.
- **The [scheduled check](alerts.md)** reads the disk of every server.

[Beszel](beszel.md) and [Grafana Cloud](grafana-cloud.md) stay on the app's server; `status` gives
the other servers' figures.

After a server restarts, the private network comes back first, then the services, and the app
reconnects, with no action from you.

## Removing a server

`npx opscrew destroy` lists every server of the app, and asks you to type each name before it deletes
a server OpsCrew created. On a server you already have, it removes only what OpsCrew installed: the
app's services, the private network's interface, its firewall rules and its records.

To remove one extra server and keep the app, take it out of `servers` in `opscrew/plan.yaml` once
no service runs on it, then run `npx opscrew provision`. It asks you to type the server's name at
the provider (`<app>-<server>`, such as `shop-data`) before it deletes the server. At Hetzner it
first lifts the server's delete protection, in a plan you approve on its own.

In a script, where nobody can answer, it takes two runs:

1. `npx opscrew provision --confirm shop-data --yes` (one `--confirm` for each server you remove),
   with neither `--plan-only` nor `--approve`. It shows the lift's plan and its hash, lifts the
   delete protection of exactly those servers, then plans their deletion and stops before applying
   it. `--yes` lets it write the generated files the deletion plan is made from. It prints the
   command that applies the deletion. A server you didn't name stops the run before anything
   changes, and the error names the `--confirm` to add.
2. That printed command: `npx opscrew provision --approve <hash> --confirm shop-data --yes`. The names
   alone never approve the deletion: it also needs the plan's hash.

`--plan-only` can't lift the protection, so while it is on, `--plan-only` stops and points to the
first step.

## When an extra server is lost

While one of the app's servers doesn't answer, `npx opscrew provision` and the deploys stop, since they
have work to do on every server. When a server that is not the app's own is gone for good:

1. Take it out of `opscrew/plan.yaml`: out of `servers`, and out of each place that names it, such as
   `app.servers` or a worker's `servers`. For a [standby](databases.md#read-replicas-and-a-standby)
   that ran there, take the whole `replica` out of its database. Then run `npx opscrew design`.
2. Give it up:

   ```bash
   npx opscrew provision --server-lost worker1
   ```

   OpsCrew asks whether the server is gone, and you type its name. This changes nothing by itself. In
   a terminal, the ordinary provision follows, whose plan removes what the server left at its provider
   and takes it out of the private network and the deploy workflow. Merge its pull request, and
   deploys work again.

In a script, the first run prints a hash: go on with `--approve <hash> --confirm worker1`, then run
`npx opscrew provision`.

- **A server that still answers, or that its provider still has, is refused.** Without the flag,
  `npx opscrew provision` takes the app off it and deletes a server OpsCrew created.
- **A server that held data is refused too:** its database would start empty elsewhere. When the
  database has a standby on another server, promote that (`npx opscrew db promote <name>`). Otherwise
  put a new server in its place under the same name, then restore the
  [copy off the server](snapshots.md#an-encrypted-copy-off-the-server). The refusal lists the steps.
- **A storage server is refused as well:** the app's private files were on it. Put a new server in its
  place under the same name, then restore the files from the copy off the server. Without such a copy
  they are lost.
- **When OpsCrew can't tell,** for example because [public SSH](public-ssh.md) is closed on your
  servers, look in your provider's console first. When the server is gone there, add
  `--confirm-off worker1`.
- **If it is ever switched on again,** what ran there starts again, with the app's passwords on its
  disk. Keep it off, or wipe it. The approval lists the commands that clear it.
- **The app's own server** is lost: see
  [When the old server is lost](retarget.md#when-the-old-server-is-lost). If both are lost, give the
  extra server up first, then run `npx opscrew retarget --to <target> --server-lost app`, not
  `provision`, which needs the app's server. What the extra server left at its provider, such as its
  firewall and its key, goes with that move's plan. The approval lists it, and you type the app's
  name. When the new server is at that same provider, it takes the key over.

## What can go wrong

- **Design refuses the placement:** two servers without a public address (a server of yours behind
  a home router, reached through a [Cloudflare Tunnel](https://www.cloudflare.com/products/tunnel/)) can't be linked. Such a server can be the
  app's server, with services on servers that have one, but no service can be placed on it. Design
  says what would work before anything changes.
- **The address range is taken:** the private network uses a range such as `10.200.4.0/24`. When
  one of the servers already has a network in that range (a provider's private network, a home
  network), the host plan refuses and names it. Change `network.range` in `opscrew/plan.yaml` to
  another `/24` inside `10.200.0.0/13` before the first apply, then run `npx opscrew provision`.
- **WireGuard's port is taken** on a server you already have: the host plan picks the next free UDP
  port and says so.
- **A link is down:** `npx opscrew status` shows it with the time of its last handshake. The usual
  cause is a firewall in front of the server that blocks the network's UDP port (51820, or the port
  the plan names): let it in. Until the link is back, the app's health check fails as it would for
  any database it can't reach.
- **The delay is larger than you expected:** compare design's estimate with what `status`
  measures, and move the server to the app's server's location if they are far apart.

## From your AI app

The [OpsCrew plugin](index.md#using-opscrew) can show the app's servers and links with their
measured delay, and what a placement would cost and how slow each query would get, before you change
anything.
