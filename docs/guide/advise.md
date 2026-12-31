# Advice on size, cost and upkeep: `opscrew advise`

Once your app runs, `opscrew advise` answers "is it the right size?", "can it cost less?" and "is
anything about to break?". It reads your environment, then lists what it would change and why, the
most urgent first, each with its figures, the monthly price before and after, and how to apply it:

```bash
npx opscrew advise
```

It only reads. It changes nothing on any server, account or repository, and nothing in your files.
Applying a proposal is a separate step that you start, and every change to a server still goes
through `opscrew provision` and your approval (see [Applying a proposal](#applying-a-proposal)).

## What it reads

- **Each server,** as [`opscrew status`](logs-and-status.md#the-figures-in-opscrew-status) reads it:
  the load against the CPUs, the memory and the disk in use, and each container's memory against its
  limit and its restarts.
- **14 days of history,** when [self-hosted monitoring](monitoring.md) is on: each server's CPU and
  memory at the 95th percentile, how long the load stayed above the CPUs, how fast the disk fills,
  and each container's memory, restarts and stops for lack of memory. It reads them with fixed,
  read-only queries on the monitoring server.
- **Your plan and the interview's answers:** what runs where, the budget you gave, the region, and
  how much the app's data matters.
- **The providers' prices,** live from the price lists of <!-- opscrew:generated live-price-clouds -->[Hetzner Cloud](hetzner.md), [DigitalOcean](digitalocean.md), [OVHcloud](ovhcloud.md), [Kamatera](kamatera.md), [Akamai Cloud (Linode)](linode.md), [Vultr](vultr.md) and [Scaleway](scaleway.md)<!-- /opscrew:generated -->
  when they can be read (most need their token), otherwise OpsCrew's dated list, and it says so with the date.
  <!-- opscrew:generated no-price-api-clouds -->[Contabo](contabo.md), [UpCloud](upcloud.md), [IONOS Cloud](ionos.md), [netcup](netcup.md), [Proxmox VE](proxmox.md) and [OVHcloud VPS](ovhcloudvps.md)<!-- /opscrew:generated --> have no price API, so
  their prices always come from OpsCrew's dated list.
- **[GitHub](https://github.com/):** the repository's [Dependabot](https://docs.github.com/en/code-security/dependabot) alerts and Dependabot's open pull requests, the
  [scheduled check](alerts.md)'s issues of the last 14 days when the check is on, and when your
  GitHub token expires.
- **[Cloudflare](https://www.cloudflare.com/):** when your Cloudflare token expires, when it has an expiry date.
- **[`secure`](security.md)'s host checks** on each server it reaches over SSH: pending security
  updates, a required reboot, and any check that fails.
- **Each [PostgreSQL](https://www.postgresql.org/) database** on a server it reaches over SSH, the app's
  or another one: what waits and how long, as [the database check](#the-database-check) reads it,
  and, with a [replica](databases.md#read-replicas-and-a-standby), how its standby does.
- **A [benchmark](benchmark.md) of the last year,** when this computer keeps one of that server or you give
  one with `--benchmark`, and the server's hardware is still the same. It also says so when a benchmark
  that was cut off left something there, with the command that removes it.
- **Each server's kernel settings and counters,** for the 10 seconds it watches them: packets dropped,
  connections refused, and how near the limits are ([Tuning a server](tuning.md)).
- **[Autoscaling and a canary](scaling.md),** when your plan has them: the autoscaler's state and the
  latest entries of its log on the app's server, and when a running canary started.

Every command it runs on a server is fixed and read-only, and written to OpsCrew's audit log
without the server's address. What it couldn't read (a server that didn't answer, a missing
permission) is listed at the end with the reason; the rest of the advice still comes.

## History or one reading

Without monitoring, advise sees one moment: the figures as they are while it runs. A busy minute
and a quiet one look very different, so it is careful with them:

- **It never proposes a smaller server on one reading,** or with fewer than 7 days of history.
- **It takes nothing away on days that show another setup:** a smaller server or one copy fewer
  needs days with today's servers and copies. When you removed a copy, added one, or changed a
  server to a smaller type in the 14 days, or a server's figures stopped, advise waits until the
  days show how it runs now.
- **It still proposes a larger server, a higher memory limit or a fix for the disk** on one reading,
  since waiting costs more than checking.
- Each figure says what it rests on: 14 days (or as many as there are), or one reading.

For servers OpsCrew created at any of
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs) without monitoring, a report on one
reading ends with a line suggesting self-hosted monitoring, whose history advise uses from the
first day:

```bash
npx opscrew addon enable monitoring
npx opscrew provision
```

## What it proposes

Each proposal has an id such as `size.app.larger`: the kind, the server (`app` for the app's
server, or an extra server's name, `env` for the whole environment) and what it is about. The id
stays the same from one run to the next.

### Size

| Proposal | When |
|---|---|
| **A higher memory limit** for a container | Its memory reached 95% of its limit, or the system stopped it for lack of memory, in the 14 days (on one reading: its memory now at 95% of its limit). The new limit is 1.5 times the current one, rounded up to 64 MB, when the server's memory in use plus the raise stays at or under 85% |
| **A larger server** | Its memory in use is above 85% (at the 95th percentile with history), or the 15-minute load was above its CPUs for 25% of the time or more (on one reading: the load now above its CPUs), or a container at its limit has no room for a higher one. The type proposed is the cheapest where the server runs that holds the memory under 85%, with the CPUs it needs |
| **A smaller server** | With at least 7 days of history only, and only when nothing else is proposed for the server: the next cheaper type that keeps the CPU and memory at the 95th percentile at or under 60% of it (40% to spare), still holds the memory limits of the containers OpsCrew gives the server, and has at least the current disk |
| **The disk** | The disk is 85% full or more, or at the pace of the last 7 days it is full within 30 days. A type with a larger disk that brings it under 85%, or, when there is none or the server is your own, freeing space with `docker image prune` |
| **A faster disk** | A [benchmark](benchmark.md) measured fewer than 100 writes a second that wait until the disk has them, and a PostgreSQL, MySQL, MariaDB or MongoDB runs there |
| **CPU time the host gives to others** | In a benchmark it was more than 2% of the time the CPU tests asked for, and more than the runs of the one-core test differed among themselves |
| **A game that misses its steps** | In a benchmark the server woke a waiting program 50 ms late or more, or the game's slowest answers took 50 ms or more longer while another core was busy |

The thresholds of the three from a benchmark are OpsCrew's own; no official source gives any.

When a server needs both more memory or CPUs and a larger disk, one type covers both. On a server
OpsCrew can't resize (the largest type at its location, or one it
[doesn't change the hardware of](#what-it-doesnt-do)), a server short of memory or CPUs still gets
a proposal: what it needs, without a price, and what to do yourself.

### From one server to several

An app that outgrows its server has two ways to more room: a larger server, or one more server
that takes a part of the work. When OpsCrew has a price for both, each of the two proposals
compares them: what each adds a month, which one OpsCrew recommends, and why. It recommends the
larger server when that costs no more, as it gives every part of the app more room and leaves one
server to look after. Otherwise it recommends the server more. You choose; nothing is refused
because of this advice.

Do one change at a time, then look at the figures again:

- **While something needs more room, nothing is taken away.** Advise proposes no smaller server and
  no copy fewer in the same report. Nor does it while a process that has copies was killed for lack
  of memory, is at its memory limit or keeps restarting on one of its servers, or while a disk
  there is filling.
- **Room to spare on several servers is counted once.** Advise proposes one copy fewer and names the
  smaller types as the other way to spend less, with what each saves, or else one smaller server.
- **It looks at what fills the server first.** When that's the database, or a worker that must run
  as one copy (`single: true`), another web server wouldn't help, and advise proposes a larger
  server.

| Proposal | When |
|---|---|
| **A second web server** (`size.app.scale-out`) | The app runs on one server and its load was above the CPUs for 25% of the time or more, or the web process keeps running out of memory on a full server, or no larger type is left |
| **Another copy of a worker, on a server of its own** (`size.app.worker-<name>-copy`) | As above, but your [workers](workers-and-cron.md) are what fills the server: with at least 1 day of history, together they use half of its CPU time or memory or more, and more than the web process or the database does. The first copy stays on the app's server |
| **One more web server** (`size.app.one-more-copy`) | You have several, and the load was above the CPUs of every one of them for 25% of the time or more, over at least 1 day of history, and no worker or database is what fills one. For a worker that fills all of its servers it is `size.app.worker-<name>-copy` |
| **One copy fewer** (`cost.app.one-fewer-copy`, `cost.app.worker-<name>-one-fewer-copy`) | With at least 7 days of history, every server with a copy was idle, and the others hold all of the work at or under 60% of their CPUs, and each of them at or under 60% of its memory. It names the last server that holds nothing else |

If something keeps your app on one server, the proposal lists that first, with what to do about it,
and its id ends with `-blocked`. That can be a SQLite database, files on the server's disk, ports
the app publishes itself (`app.publicPorts`), a game server's agent or LinuxGSM, or having no web
process.

A copy that [autoscaling](scaling.md#bounded-autoscaling-version-1-kept-server-pool) keeps stopped
is idle on purpose. Advise never proposes one more copy, one fewer or a smaller server because of it.

When your plan has autoscaling or a [canary](scaling.md#canary-and-percentage-rollouts-opscrew-canary),
advise also says:

| Proposal | When |
|---|---|
| **Autoscaling at its most** (`size.app.autoscale-at-most`) | Every copy it may start has run for 24 hours or more, also when that's since autoscaling was installed, so it can do no more when the load rises further. If its recipe never lets it stop a copy, the proposal is to allow that |
| **Autoscaling that never scaled** (`size.app.autoscale-never-scaled`) | On for 7 days or more with the same settings, without starting or stopping one copy, and not all of them run: its trigger may be one your app never reaches, or you may not need it |
| **Autoscaling that keeps refusing** (`reliability.app.autoscale-refusing`) | It has refused to act for an hour or more. It gives the reason the autoscaler wrote |
| **A canary left running** (`reliability.app.canary-left-running`) | It started 3 days ago or more, and nobody promoted or aborted it |

For a worker, the first three ids are `size.app.worker-<name>-autoscale-at-most`,
`size.app.worker-<name>-autoscale-never-scaled` and
`reliability.app.worker-<name>-autoscale-refusing`. Advise says nothing about the copies of an
autoscaler that is paused or was never approved; [`opscrew status`](logs-and-status.md) shows that.

On [AWS](aws.md) (ECS), [Azure](azure.md) (Container Apps) and [Google Cloud](gcp.md) (Cloud Run), the
cloud scales the app itself, and advise reads from it how long every copy has run: only the first
proposal is there, with the setting that raises the most copies. When the cloud can't be read, or shows
no autoscaling of the app, advise lists that under what it could not read.

**Autoscaling saves money only with
[servers on demand](scaling.md#on-demand-cloud-pool-autoscaling-version-2),** which OpsCrew creates
when the load needs them and deletes after. On servers you keep it saves nothing: a server with a
stopped copy costs the same. Advise proposes servers on demand under [Cost](#cost), for web copies
only.

### Cost

| Proposal | When |
|---|---|
| **Over budget** | The servers OpsCrew created cost more a month than the budget you gave in the interview. It names the other proposals that each bring them under it, or suggests `opscrew design` when none does |
| **A cheaper type** | Where the server runs, a type with at least its CPUs, memory and disk costs less |
| **Another provider** | A server with at least the vCPUs, memory and disk of yours costs less at another provider in your region. It names [`opscrew retarget`](retarget.md), which moves an app on one server with a short maintenance window. It is proposed only when the saving holds whatever VAT you pay, is at least 10% of the current server's monthly price, and pays any setup fee back within 3 months |
| **Web servers on demand** (`cost.app.servers-on-demand`) | You have several web servers that hold nothing else, or advise proposes a second one. The history covers at least 7 days, its load needed more than one server on half of the days or more and for 18 hours of such a day at most, on average, and paying for those hours saves at least 10%. It shows the expected cost, the most it can cost in a month and the cost of keeping the servers. When your provider can't create servers on demand, it names one that can, and your app stays where it is. It isn't proposed when your private network is Tailscale or Headscale alone, which a created server can't join |

Prices are monthly and before VAT, with the server's IPv4 address and backups when they are on.
Each price says so and gives its date: live, or the date of OpsCrew's price list.

A move to another provider compares both servers with the same data protection: where the new
provider offers no automated backups, the current server is priced without them too, and OpsCrew's
[data snapshots](snapshots.md) take their place. Its text also names the new provider's terms where
it has them: a one-time setup fee, a minimum term with a removal that ends only at the end of it,
no change of size in place, and no automated backups from the provider.

Moving off a provider with terms, the old server is billed to the end of its term, so the saving
starts after it, and `opscrew retarget --finish` cancels the old server rather than deleting it.
The new server's automated backups are priced in for prod when the interview says your data
matters; dev and staging rely on OpsCrew's own snapshots.

### Reliability

| Proposal | When |
|---|---|
| **Backups** | A prod server without automated backups while the interview says the app's data is important or critical. Dev and staging rely on OpsCrew's own snapshots, so it is not proposed there |
| **The scheduled check** | The [scheduled check](alerts.md) is off for prod. It adds no server cost |
| **A flapping check** | The scheduled check opened its issue 3 times or more in 14 days: the app keeps failing and recovering. It suggests reading the logs around those dates |
| **A restart loop** | A container restarted 3 times or more in 14 days (deploys don't count, as each starts a new container); on one reading, since it was last deployed |

### The database check

On a server OpsCrew created or [a server you own](own-server.md), advise reads each PostgreSQL
database once, through `docker compose exec` and `psql` in its container, signed in as the image's
`app` login over the container's own socket. It creates no login and reads no password. Each
question is a fixed `SELECT`, sent on standard input, in a session that is read-only and gives up
on a statement after 3 seconds and on a lock after half a second; the whole check stops after 20
seconds. It never reads the text of a running statement (it can hold a password or an email
address): statements come only from `pg_stat_statements`, with their values replaced by `$1`,
`$2`, cut at 120 characters and with any secret OpsCrew knows taken out.

| Proposal | Soon | Now |
|---|---|---|
| **A session waiting for a lock** (`db.app.blocked`): which session holds it, and the app it belongs to | 30 seconds or more | 5 minutes or more |
| **A transaction left open** (`db.app.idle-transaction`): it holds locks and keeps vacuum from cleaning | 5 minutes or more | 1 hour or more |
| **A long query** (`db.app.long-query`) | 5 minutes or more | 30 minutes or more |
| **Connections near the limit** (`db.app.connections`): of `max_connections` less the superuser's reserved ones | 80% | 95% |
| **Slow statements** (`db.app.slow-queries`): among the 5 with the most time, those of 500 ms or more on average with 50 calls or more | 500 ms | 2 seconds |
| **The database's size** (`db.app.size`) | half of its server's disk or more | the same, with the disk 85% full |
| **No answer in time** (`db.app.timeout`): a question took longer than 3 seconds, so the database is under strain now; advise stops reading it | | always |
| **A device that may create objects** (`db.app.device-creates`): every login may create in the schema `public`, as PostgreSQL 14 lets them, and a device has [a login of its own](database-access.md#never-let-a-devices-login-create-objects). It names the `npx opscrew vpn grant` to run again | always | |

Each says when it was read: one reading shows a moment, so a lock seen once may already be gone.
Ending a session is your decision; advise names the `pg_terminate_backend` or `pg_cancel_backend`
call to run as the database's owner. The id ends with the service's name when it isn't `db`
(`db.app.blocked-pg`), and names the server the database runs on.

**A [replica](databases.md#read-replicas-and-a-standby)'s standby** is read at its primary,
once. The [scheduled check](alerts.md) alerts on the same three in the same words:

| Proposal | When | Urgency |
|---|---|---|
| **Not connected** (`db.data.replica-stopped`) | No standby is connected to the primary, so changes are on one server only | Soon |
| **Falling too far behind** (`db.data.replica-unreserved`) | The primary keeps more changes for it than the replica's limit and may drop them | Now |
| **To be copied again** (`db.data.replica-lost`) | The primary dropped changes it still needs, or no longer keeps any for it. It names `npx opscrew db replica rebuild` | Soon |

**A missing index** (`db.app.index-orders`, when convenient): a table of 10,000 rows or more that was
read in full 100 times or more, 5,000 rows a time on average, against fewer index scans than a tenth
of that. Advise names the table and the slowest statement that mentions it, never a column: without
running your queries it can't know which one. Look at the query's plan (`EXPLAIN`), then add the
index yourself with `CREATE INDEX CONCURRENTLY`. Advise never adds one, and `--apply` changes
nothing for it.

**Slow statements need `pg_stat_statements`.** Without it, advise lists "slow queries are not read"
under what it couldn't read, with the two steps: add `pg_stat_statements` to the database's
`shared_preload_libraries` setting and restart it, then run `CREATE EXTENSION pg_stat_statements;`
in it. Advise doesn't turn it on, as that needs a restart. On PostgreSQL 12 and older the slow
statements are skipped, with that reason.

In [a Portainer](portainer-target.md) and on [your computer](localhost.md), advise doesn't read the
database, and a hosting account's MariaDB or MySQL isn't read either: each says so, with the
reason, under what it couldn't read.

### Upkeep and security

| Proposal | When |
|---|---|
| **Dependabot alerts** | The repository has open Dependabot alerts: how many by severity, the packages, and Dependabot's open pull requests |
| **Dependabot alerts are off** | GitHub has them off for the repository, its default for a private one: turn them on in the repository's Settings, Code security |
| **A reboot** | A server installed security updates that need a reboot |
| **Security updates** | Security updates are waiting on a server |
| **Failing host checks** | One of `secure`'s host checks fails on a server, most severe first |
| **Email DNS (SPF and DMARC)** | A configured sending domain on the app's zone is missing SPF/DMARC, has duplicate or `+all` records, or still uses monitoring-only DMARC (`p=none`) |
| **A token expiring** | Your GitHub or Cloudflare token expires within 30 days: make a new one with the same permissions |

### Server tuning

| Proposal | When |
|---|---|
| **A kernel setting of a server** (`reliability.<server>.tuning-<what>`) | The server has a job that asks for it, such as Redis, or its kernel dropped packets, refused connections or came near a limit while advise watched |
| **A limit of one container** (`reliability.<server>.tuning-<service>-<what>`) | That container refused connections, or uses more than 75% of its files or of its ports for outgoing connections |

Each one gives the old and new value, what it risks and its source. When a setting would help but
can't be proposed, advise says why under "Would help, and isn't proposed".
[Tuning a server for its job](tuning.md) lists them all, and how to undo one.

### Components

| Proposal | When |
|---|---|
| **A server of its own for [Postgres](https://www.postgresql.org/)** | With history, the app's server's memory is above 85% at the 95th percentile and Postgres uses more than 50% of it: an alternative to a larger server, [split placement](split-placement.md), priced |
| **Object storage** | The disk is filling (as above) while [Garage](https://garagehq.deuxfleurs.fr/) keeps the app's files on the server: the cheapest [object storage](object-storage.md) that keeps them off it, priced |

## How urgent

| Urgency | What it holds |
|---|---|
| **Now** | About to break: a container at its memory limit, a disk full within 7 days, a required reboot, a token expiring within 7 days, a move in progress |
| **Soon** | A server short of memory or CPUs, a filling disk, security findings, the alerts off, over budget, a flapping check, a restart loop, a token expiring within 30 days, autoscaling at its most or refusing, a canary left running, a standby that isn't connected |
| **When convenient** | Savings, backups, the scheduled check, Postgres on its own server, a missing index, one copy more or fewer, another copy of a worker, autoscaling that never scaled |

Within an urgency, the size of a server comes first, then security, upkeep, cost, reliability and
components.

While a move to another provider ([`opscrew retarget`](retarget.md)) or a move between the app's
servers is in progress, advise lists it first, with how to finish it, and proposes nothing that
changes the servers or the plan until it is done.

## Applying a proposal

```bash
npx opscrew advise --apply size.app.larger
npx opscrew provision
```

`--apply` reads everything again first, so it refuses an id that no longer stands (the figures may
have changed) and lists the current ones. Then:

- **A server's type (where the provider changes it in place, see
  [Changing a server's type](#changing-a-servers-type)), a container's memory limit, a tuning
  setting, backups or the scheduled check:** it writes that
  one field of `opscrew/plan.yaml`, and only that, and prints the change and the new monthly price.
  Nothing else changes yet. `npx opscrew provision` then shows the change and applies it once you
  approve its hash, as for every change.
- **Anything else:** it prints the command to run (such as [`opscrew retarget`](retarget.md) or
  `opscrew secure`), or what to do yourself (such as turning Dependabot alerts on).

A proposal already written to the plan but not provisioned yet says so, and names
`opscrew provision`.

### Changing a server's type

<!-- opscrew:generated resize-clouds -->[Hetzner Cloud](hetzner.md), [DigitalOcean](digitalocean.md), [Akamai Cloud (Linode)](linode.md), [Vultr](vultr.md) and [Proxmox VE](proxmox.md)<!-- /opscrew:generated --> change a server's type in
place. At the other providers, a proposal to change it doesn't write the plan: it says the provider
can't change the server's size in place and names the two ways to another size, a move to another
provider with [`opscrew retarget`](retarget.md), or a new server at the same provider through a
[snapshot](snapshots.md) of the data, `opscrew destroy`, `opscrew design`, `opscrew provision` and
a restore. Where the type changes in place:

- **The app is offline while the server changes type,** and the proposal says for how long at
  its provider: for example one to three minutes at Hetzner, while it restarts on its new type, or
  about a minute per GB of disk in use at DigitalOcean, often less. Its addresses stay the same.
- **The disk grows with the type, and no provider makes it smaller again.** So once a server
  is larger, it can't go back to its previous type. Advise says so in the proposal.
- **A smaller server is rare at Hetzner:** within a line of types each smaller one has a smaller
  disk, and a type with the same disk in another line costs more. The usual saving is a cheaper type
  with at least the same CPUs, memory and disk, which the cost proposals find.
- **`opscrew provision` refuses a type with a smaller disk than the server has,** before any change,
  even in a plan edited by hand: at Hetzner such a change would switch the server off and leave it
  off.

## Options

| Flag | What it does |
|---|---|
| `--apply <id>` | Applies one proposal, as [above](#applying-a-proposal) |
| `--benchmark <file>` | Uses this report of [`opscrew benchmark`](benchmark.md) (JSON) too, beside those kept on this computer |
| `--json` | Prints the proposals as JSON, with each one's figures, prices and how to apply it, what was read and what couldn't be (not with `--apply`) |
| `--app <key>`, `--env <name>` | Another [app](several-apps.md) or [environment](environments.md), as every command takes them |

## The permissions it uses

Advise uses the tokens you already gave OpsCrew, and only reads with them:

- **The GitHub token:** "Dependabot alerts: Read", optional, for the alerts. Without it, advise
  says the token lacks "Dependabot alerts: Read" under what it couldn't read, and the rest of the
  advice still comes. Add it to the token to have the alerts read (see
  [The GitHub token](security.md#the-github-token)). The scheduled check's issues need "Issues: Read",
  which the check already asks for.
- **The provider's token** reads the live prices; without one, the dated list is used. A provider
  without a price API (see [What it reads](#what-it-reads)) always has its dated list used.
- **The Cloudflare token** is only checked for its expiry date.

## From your AI app

The [OpsCrew plugin](index.md#using-opscrew) gives your AI app the same proposals through a
read-only tool when you ask "is it the right size?", "why is it slow?" or "can it cost less?".
Applying stays in your terminal (see [Applying a proposal](#applying-a-proposal)).

## What it doesn't do

- **Use a model:** every proposal comes from fixed rules and the thresholds on this page.
- **Read history from [Grafana Cloud](grafana-cloud.md) or [Beszel](beszel.md):** only from
  [self-hosted monitoring](monitoring.md). With those, advise works on one reading.
- **Grow a disk with a block volume:** a larger disk comes with a larger type.
- **Resize or price [a server you own](own-server.md), [a Portainer](portainer-target.md) or
  [your computer](localhost.md):** OpsCrew doesn't change their hardware. On
  [Cloudflare's hosting](cloudflare-hosting.md) and [GitHub Pages](github-pages.md), with no server, it gives only
  the upkeep and security proposals.
