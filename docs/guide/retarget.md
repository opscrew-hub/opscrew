# Moving your app somewhere else: `opscrew retarget`

`opscrew retarget` moves a live app, with its data, to another place: a new server at one of
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs),
[a server you already have](own-server.md) or [a Portainer you already run](portainer-target.md),
in any direction, from any of these to AWS, Azure or Google Cloud (see
[Moving to AWS, Azure or Google Cloud](#moving-to-aws-azure-or-google-cloud)), and
[from those three to a server](#moving-from-aws-azure-or-google-cloud-to-a-server). That includes moving from one server of yours to another. A site moves between
[Cloudflare's hosting](cloudflare-hosting.md) and [GitHub Pages](github-pages.md).

The new side is set up next to the old one, the app is deployed and checked there, its data is
copied while the app still serves and what changed since in a short maintenance window, and then
your DNS records switch to the new side. The old side stays until you say the new one is good.

```bash
npx opscrew retarget --to digitalocean   # start the move, or continue it after a stop
npx opscrew retarget --finish            # after the switch: remove the old side
npx opscrew retarget --abort             # before the switch: back to the old side
```

A move to AWS, Azure or Google Cloud, or from one of them, can still be aborted after the switch,
until you finish it.

It works only for a repository on GitHub so far, and stops before anything happens elsewhere.

If the old server is gone for good, see [When the old server is lost](#when-the-old-server-is-lost).
An app that keeps its [deploy secrets on its server](server-secrets.md#move-to-another-server) takes them along
to another server. Only for your Portainer, AWS, Azure or Google Cloud do they move to the Git host first.

| `--to` | Moves the app to |
|---|---|
| <!-- opscrew:generated retarget-ids -->`hetzner`, `digitalocean`, `contabo`, `ovhcloud`, `kamatera`, `linode`, `vultr`, `scaleway`, `upcloud`, `ionos`<!-- /opscrew:generated --> | A new server at that cloud provider |
| `own` | A server you already have (OpsCrew asks how to reach it), or [another app's server](#moving-onto-another-apps-server) |
| `portainer` | An environment in the Portainer you run (OpsCrew asks for it) |
| `aws`, `azure`, `gcp` | AWS, Azure or Google Cloud, on their managed services: see [below](#moving-to-aws-azure-or-google-cloud) |
| `cloudflare-workers`, `github-pages` | The other site host, for a site |

Without `--to`, the target in your answers (`opscrew/requirements.yaml`) is used. Moves run only in
your terminal; in [Claude Code](https://claude.com/product/claude-code), `opscrew_status` shows where a move stands. Like every command, it
takes `--app <key>` and `--env <name>` for [another app](several-apps.md) or
[environment](environments.md).

Some moves aren't possible yet; see [What can't move yet](#what-cant-move-yet). To move the app's
Cloudflare setup to another Cloudflare account instead, see
[`opscrew cloudflare move`](cloudflare-move.md).

## Before you move

- **The tokens of both sides:** a cloud provider's variables are on its own guide page, with
  anything to do at the provider first (such as a region to activate), and `npx opscrew providers`
  lists them for every provider. Add `PORTAINER_API_KEY` for Portainer, plus your GitHub token,
  and `CLOUDFLARE_API_TOKEN` when your domain's DNS is on Cloudflare, or the keys `opscrew provision`
  uses for [Bunny.net, Gcore or Fastly](#behind-bunnynet-gcore-or-fastly). A missing or rejected token stops the move before anything
  changes. In Portainer, use the token of the user who deployed the app's stacks (OpsCrew's own
  token for them), or an administrator's: a standard user's token can't stop containers another
  user created.
- **This computer:** run the move on the computer that deployed the app. It has the infrastructure
  state, the SSH keys and the database's password, and the data passes through it, so a fast
  connection shortens the copy and the window.
- **[Public SSH](public-ssh.md) open:** servers are reached over public SSH before they join the
  app's private network. If you closed it, open it with `npx opscrew secure --open-public-ssh`,
  move, then close it again with `npx opscrew secure --close-public-ssh`.
- **Your DNS, if OpsCrew doesn't manage it:** lower the TTL of the app's records (for example to 60
  seconds) beforehand, so the switch reaches your visitors quickly (see
  [Without DNS on Cloudflare](#without-dns-on-cloudflare)). An edge proxy in front needs nothing.
- **The cost:** both sides run until you finish the move. A new cloud server is billed from its
  creation, and the old one until `--finish` deletes it. The summary shows the new side's monthly
  price before anything changes; your own server, your Portainer and another app's server have
  none. A provider that sells servers for a term bills one that `--finish` cancels to the end of
  its term; the provider's guide page says how it bills and removes a server.
- **No other app on a server the move deletes:** a move off a server OpsCrew created ends by
  deleting it, so OpsCrew refuses it while another app runs there. An app that runs on another
  app's server can move off it, and an app can move onto another app's server (see
  [A second app on another app's server](shared-server.md)). Once the last other app has left, run
  `npx opscrew design` and `npx opscrew provision` before the move: they take that app's ports, or
  its limit on ports 80 and 443, out of the server's firewall. Until then the move doesn't start.
  Nor does it while the plan opens those ports to others than the last provision did: run
  `npx opscrew provision` first.
- **Onto another app's server:** that app's repository folder on this computer, where it was
  provisioned. OpsCrew reads its plan and the server's login from it.

## How a move works

```bash
npx opscrew retarget --to own
```

OpsCrew first checks that the app can run on the new side and stops, with nothing changed, when it
can't: a processor architecture OpsCrew builds no image for, too little memory or disk, or the same
place the app already runs. Then it reads the size of each piece of data on the old side, asks
whether to copy each one or start it empty (see [The data](#the-data)), and shows a summary: each
step, the extra monthly cost, the data and its size, the bucket, and the maintenance window's
expected length. Nothing changes until you continue.

1. **Start.** Pick the new target:
   - **a cloud provider:** OpsCrew offers its servers for the region and budget from your
     interview, as `opscrew design` does, and you pick one;
   - **your own server:** name it (address, SSH port, login and key, how visitors reach it), as
     `opscrew interview` asks. OpsCrew connects, shows the server's SSH host key fingerprint for
     you to check, and reads its size, memory, disk and architecture without changing anything;
   - **your Portainer:** name it (address, environment), confirm its certificate, and give the
     public address of its host, where the stack's [Caddy](https://caddyserver.com/) serves the app and the DNS records point;
   - **another app's server:** name that app's repository folder (see
     [Moving onto another app's server](#moving-onto-another-apps-server)).
2. **Prepare the new side.**
   - **A cloud provider:** the current server is renamed in OpsCrew's infrastructure state, so both
     fit in it (nothing changes in your cloud), and the new server is created next to it, from an
     infrastructure plan you approve by its hash.
   - **Your own server:** a host plan sets it up for the app, beside any other apps there, as for
     [several apps on one server](own-server.md#several-apps-on-one-server), and refuses what it
     refuses there. You approve it by its hash.
   - **Your Portainer:** the environment is checked for the app's stacks.
3. **Deploy and check.** The GitHub deploy secrets point to the new side (an approval), the app is
   deployed there and OpsCrew checks that it answers. Your visitors are still served by the old
   side, and the new side's web server stays stopped until the switch.
   - On a server, the deploy workflow runs. If the new side needs different deploy files (the
     workflow for another SSH port or an image built for another processor, or the [Compose](https://docs.docker.com/compose/) and
     web server files when the app comes from your Portainer, or Portainer's stack template when
     it goes there), OpsCrew opens one pull request with them and stops; merge it and run
     `npx opscrew retarget` again.
   - An environment that takes only promotions gets the image its old side runs. OpsCrew checks it
     as `opscrew promote` does, for the new server's processor too, before it creates or stores
     anything.
   - While the deploys are paused for a database's promotion, the move ends that pause right before
     this deploy, once the deploy branch holds the promoted plan and files (see
     [When the app's own server held the primary](databases.md#when-the-apps-own-server-held-the-primary)).
     While they are paused for anything else, such as a rollback or a credential rotation, the move
     doesn't start: it names what ends the pause. A move to your Portainer, which starts no workflow,
     goes on during a rollback's pause and leaves the deploys paused.
   - When the move copies data to a server, its deploys there bring up only the app's image and
     its services until the copy: the release command and the app start on the copied data, so an
     app whose migrations need its existing tables never runs on an empty database. OpsCrew checks that the image is there and the services run. A deploy workflow on
     your branch from an earlier OpsCrew doesn't know this, so OpsCrew proposes the new one in a
     pull request first, as for different deploy files.
   - On a server, the deploy workflow's runs say `opscrew-deployed: <environment> none waiting`,
     since nothing is live there before the switch (see
     [Which version a run put live](when-deploys-run.md#which-version-a-run-put-live)).
   - In Portainer, the app's stacks are planned and approved by hash, as `opscrew provision` does,
     with the exact version the old side runs (the deploy branch is written with it, after your
     approval).

   Until you finish or abort the move, a push to your branch deploys to the new side only, so hold
   changes until the switch. An app that [its server's own runner](runners.md#moving-to-another-server)
   deploys gets a new runner in this step, and a push may wait for it.
4. **The copy and the maintenance window.** The data is copied while the old side still serves
   your visitors, then the maintenance window copies what changed since (see below). The window
   needs its own approval.
5. **The switch.** DNS switches to the new side, from a plan you approve by its hash, and OpsCrew
   checks the app through its domain. The old side stays, with its app stopped, until you
   [finish the move](#finishing-the-move).

Each plan is shown first and applied only once you approve its exact hash. Storing the new deploy
secrets, pausing the [scheduled check](alerts.md) and starting the maintenance window each ask for
your approval too.

### Moving onto another app's server

An app can move, with its data, onto a server where another of your OpsCrew apps runs, and become
a [second app](shared-server.md) there. Pass `server.shares` with that app's repository folder in
the answers (see [In scripts](#in-scripts)):

```bash
npx opscrew retarget --to own --answers onto-shop.yaml
```

In a terminal, `--to own` first asks the interview's question about the server; choose
**A server another of your OpsCrew apps runs on** and name the folder. The app can come from a
server OpsCrew created for it, a server of yours, your Portainer, or another app's server.

- **The checks:** before any change, the move runs the checks design runs for a second app (see
  [What design checks](shared-server.md#what-design-checks)): the name, the hostnames, the
  `<app>-pr-<n>` form, the way of serving, the proxy, server-wide kernel settings and the memory,
  with a warning below 15% free. It also checks that the server has free disk for the data it
  copies. The summary shows no new server cost, the memory left and the
  [shared-access warning](shared-server.md#who-can-reach-what). An app with a
  [private network](private-network.md), [Portainer](portainer.md), [Beszel](beszel.md) or
  [self-hosted monitoring](monitoring.md) is refused, since those run server-wide.
- **On a server OpsCrew created for the other app,** the new side is set up as that server's second
  app. Its host plan holds only the moving app's deploy key line, folders and record. The
  infrastructure plans change nothing at your cloud provider before the switch: they rename the
  app's old server in OpsCrew's infrastructure state, when it has one, and change the DNS records
  at the switch. The app is then deployed and checked, its data is copied (its folders and
  volumes, exactly as they are), and DNS switches. The other app keeps
  serving throughout: its proxy keeps running and reloads once, at the switch.
- **On a server of yours,** the move takes the server's login from the other app, as the interview
  does, and runs as a move to your own server, beside the apps already there.
- **`--abort`,** before the switch, removes only the moving app's parts from the other app's
  server, and DNS stays on the old side.
- **`--finish`** removes the old side as for any move (see
  [Finishing the move](#finishing-the-move)). Afterwards the app is a second app on its new server,
  with its own deploy key, as after a second app's provision.

## The data

Every service on the app's server that keeps data moves with it: [PostgreSQL](https://www.postgresql.org/), [MySQL](https://www.mysql.com/), [MariaDB](https://mariadb.org/),
[MongoDB](https://www.mongodb.com/), [Valkey](https://valkey.io/), [Redis](https://redis.io/), [Dragonfly](https://www.dragonflydb.io/), [RabbitMQ](https://www.rabbitmq.com/), [NATS](https://nats.io/), [Kafka](https://kafka.apache.org/), [Redpanda](https://www.redpanda.com/), [Garage](https://garagehq.deuxfleurs.fr/), [OpenSearch](https://opensearch.org/),
[Elasticsearch](https://www.elastic.co/elasticsearch), [Meilisearch](https://www.meilisearch.com/), [Typesense](https://typesense.org/), [ClickHouse](https://clickhouse.com/) and [Neo4j](https://neo4j.com/), plus the app's own files (a [SQLite](https://www.sqlite.org/)
database, uploads) and [self-hosted monitoring](monitoring.md) on the app's server.

- **Most services:** their data (their [Docker](https://www.docker.com/) volumes) is copied as files to the same service on
  the new side: in full and as they are while they run, then, once each is stopped cleanly in the
  maintenance window, only what changed since. Both sides then compute a SHA-256 digest of the
  data, and the copy counts only when they match. Logins and passwords come along with the data.
  Both sides run the same image versions, which the plan pins.
- **MySQL and MariaDB** are dumped consistently while they serve (`--single-transaction`), and the
  dump is restored on the new side. In the window, with the service stopped, their data folder is
  copied as files and checked like the others; it differs after the restore, so this copies about
  its whole size.
- **PostgreSQL** is copied through its dump instead (`pg_dump` and `pg_restore`), which works across
  versions, in full both times: while it serves and again in the window. The dump is checked on
  both sides too, and your release command runs on it when the app has one.
- **A service that doesn't stop cleanly** (Docker kills it when the 120 seconds to stop run out, or
  for lack of memory) isn't copied: the window stops and starts the old app again.

- **A database you promoted to another server** isn't moved: it already runs there. The old primary
  it left stopped on the app's old server is not copied and never started. The summary names its
  folder, which `--finish` deletes, and `--finish` says so again before you type the app's name.

The data streams through this computer and is never stored on it.

### Copy or start empty

For each service, OpsCrew asks whether to copy its data (the default) or start it empty on the new
side. In a script, name what starts empty with `--empty <service>`, once for each (`app` for the
app's own files, `monitoring` for the monitoring stack). The summary says what starting empty loses:

| Service | Starting it empty loses |
|---|---|
| PostgreSQL, MySQL, MariaDB, ClickHouse | Every table and row |
| MongoDB | Every collection and document |
| Neo4j | Every node and relationship |
| Valkey, Redis, Dragonfly as a cache | Cached values, which the app fills again: usually fine |
| Valkey, Redis, Dragonfly as a queue | The jobs waiting in it: let the queue drain first, or copy it |
| RabbitMQ | The messages waiting in its queues |
| NATS, Kafka, Redpanda | The messages their streams and topics keep |
| Garage | Every file stored in it |
| OpenSearch, Elasticsearch, Meilisearch, Typesense | The search index, which the app must build again |
| The app's own files | Its SQLite database and uploads |
| Monitoring | The metrics, logs and dashboards' history collected so far |

### The maintenance window

The data is copied twice: in full while the app still serves, then, in the maintenance window,
only what changed since. The app is offline only for the second copy: an app with 262 MB of files
and a 219 MB MySQL database, for example, is offline for about 5 minutes instead of for the whole
copy. The summary shows both lengths before anything changes, here "Expected maintenance window:
about 5 minutes, after about 12 minutes of copying while your app serves":

| Part | About |
|---|---|
| The copy while your app serves, between two servers (cloud or your own) | 2 minutes, plus 1 per 100 MB of data |
| The copy while your app serves, between a server and your Portainer | 2 minutes, plus 1 per 900 MB (about 15 MB/s through Portainer's API) |
| Onto a server | Add 5 minutes to the copy for the deploy that starts the app there |
| The maintenance window | 1 minute, plus PostgreSQL's dump and restore and MySQL's or MariaDB's whole data folder at the copy's rate, plus a share of the other files for what changed |
| With a bucket that moves | Add a minute per 2,000 objects to the window, for its last copy |

Data that starts empty doesn't count.

**While your app serves,** once the new side is deployed and with no downtime approval, each piece
of data is copied in full to the new side (the databases by their dumps), and the other services
that keep data start there on their copy. On a server, the deploy workflow then runs there with
the image its first deploy left, without a build: the release command runs on the copied data,
then the app, its workers and cron jobs start. Your domain still leads to the old side, so the run
skips its check through the domain and OpsCrew checks the app's health on the server itself; its
web server stays stopped until the switch, unless other apps there use it. After the check, the
app, its workers and cron jobs stop there again, so no job runs on both servers until the window.
Deploys from pushes to your branch wait meanwhile. If anything fails, a service that can't start
on its copy included, the new side's app stops and the move stops before any downtime: the old
side keeps serving, and the next run copies again. A run that stopped at the window's approval
doesn't copy again.

**In the window,** after your approval (which lists each step and each piece of data with its
size):

1. The app's deploys pause. Once none runs, and no copy of the app runs on another server, the
   scheduled check pauses too, if it is on. A window that stops before this leaves the check on.
2. The app, its workers and cron jobs stop on the old side, and PostgreSQL is dumped.
3. The services stop cleanly on the old side, and the app and services stop on the new side.
4. A bucket that moves gets its last copy.
5. Each piece of data gets what changed since its first copy (new, changed and removed files,
   compared by their content), MySQL's or MariaDB's data folder about whole, and is checked.
6. The services start on the new side and PostgreSQL is restored.
7. On a server, the release command runs once more, on the final data, and the app, its workers
   and cron jobs start again in place and must answer OpsCrew's check on the server; no workflow
   runs. In your Portainer, the release command runs, the app starts and must answer its health
   check.

A volume with a file whose name contains a line break, and any data when the old side lacks the
free disk to gather the changes, is copied whole in the window, and the run says so. A large
PostgreSQL, MySQL or MariaDB database still makes the window longer, since it is copied about in
full there.

If anything fails, the window rolls back: the data written on the new side is emptied, a server's
deploys there go back to bringing up only the image and the services, the old side's services and
app start again, and nothing has switched. Your visitors are served by the old side, and the next
run copies that data again while the app serves, then repeats the window. If the DNS switch
fails, the same happens. The scheduled check stays paused, also after a window that rolled back,
until you finish or abort the move.

Without data to copy (none, or a database hosted elsewhere) and without a bucket that moves, there
is no window: the old side serves until the switch.

## Buckets

A bucket the app has at the provider being left moves to the new provider's object storage, when
the new target is the other cloud provider ([Hetzner Object Storage](https://www.hetzner.com/storage/object-storage/) or [DigitalOcean Spaces](https://www.digitalocean.com/products/spaces)) with
object storage in the app's region. See [Object storage](object-storage.md).

- **Shown first:** the summary shows the bucket's size, its object count, the time to copy it and
  the egress. DigitalOcean Spaces includes 1,024 GiB of outbound traffic a month, then charges
  $0.01 per GiB. Hetzner Object Storage includes about 1 TB of traffic a month in its base price.
- **How it moves:** the new bucket is created from a plan you approve by its hash. The files are
  copied once before the window, from the new server, and the window copies only what changed
  since. The app on the new side uses the new bucket.
- **The keys:** OpsCrew needs a key for each bucket. A terminal asks for the new one once. In a
  script, `OPSCREW_STORAGE_ACCESS_KEY_ID` and `OPSCREW_STORAGE_SECRET_ACCESS_KEY` hold the key of
  the bucket being left, and `OPSCREW_NEW_STORAGE_ACCESS_KEY_ID` and
  `OPSCREW_NEW_STORAGE_SECRET_ACCESS_KEY` the new bucket's. A DigitalOcean key needs Full Access to
  create the bucket. The keys reach the copy only on its standard input, never a plan, log or
  audit entry.
- **To keep it where it is,** pass `--keep-bucket`. It keeps billing at the old provider.
- **At `--finish`,** the old bucket is deleted with its files, after you type the bucket's own name
  (the app's name doesn't count for it). Until then it keeps billing. `--abort` deletes the new
  bucket the same way, after its name.

A bucket stays where it is, and the summary says so, when the new target is your own server or
your Portainer: it keeps billing at its provider, and the app on the new side uses it (OpsCrew asks
for its key if this computer doesn't have it). An [R2](https://developers.cloudflare.com/r2/) bucket always stays, since it's Cloudflare's.
Garage is a service on the server, so its files are copied with the other data.

## Your own server and your Portainer

OpsCrew never deletes, rebuilds or resets a server you own, and never removes your Portainer or its
environment. On either side of a move:

- **As the new side,** the app is set up beside what is already there: a host plan on your server,
  stack plans in your Portainer, each approved by its hash.
- **As the old side,** `--finish` removes only the app, after you type its name:
  - from your server: its containers, its data, its site on the edge and its route, through a
    host plan you approve; the other apps on it keep running;
  - from your Portainer: the app's stacks and their volumes, and the deploy branch the stack was
    built from (OpsCrew asks first).

A move to your own server or Portainer refuses the same things `opscrew provision` refuses there
(see [Own server](own-server.md#when-opscrew-stops-without-changing-anything) and
[Portainer](portainer-target.md)). Your own server as the new side must be reachable from the
internet and serve the app directly (`server.serve: proxy` or `dns-only`). Portainer as the new
side serves the app with the stack's Caddy and the updater (`portainer.web: caddy`,
`portainer.redeploy: updater`), and runs the image the app runs now, so its environment needs the
same processor architecture: move to a server of that architecture first, or run `design` and
`provision` to build for it. OpsCrew doesn't move an app to or from a [Docker Swarm](docker-swarm.md)
yet: either side on a Swarm stops the move before it changes anything.

## Moving to AWS, Azure or Google Cloud

```bash
npx opscrew retarget --to aws    # or azure, or gcp
```

The app moves from its server or your Portainer to the cloud's managed services, as
`npx opscrew design` sets them up there: its containers (Fargate or ECS on EC2; Container Apps; Cloud Run), its
managed database and its cache. It works differently from a move between servers, so this section
says all of it.

**What moves:** one PostgreSQL or MySQL database, with a copy of its data. A cache (Valkey, Redis or
Dragonfly) starts empty; name it with `--empty <service>` when the app keeps queued jobs in it. Files
in a bucket stay where they are, and OpsCrew copies none: the app keeps using the bucket with the same
name and key, also when the interview asked for a bucket of OpsCrew's. From the move on it is yours to
manage, and neither `--finish` nor `--abort` deletes it. The app's variables and the secrets OpsCrew generated come along, and
the new database gets a password of its own.

**What is refused,** all of it named at once, before anything is made:

- a second database, any other service, a SQLite database, or files the app keeps on its server:
  it has no lasting disk there;
- a database newer than PostgreSQL 17 or MySQL 8.4, which a new one there has, and on AWS the
  PostgreSQL extension `postgis_sfcgal`;
- to Azure, a database whose dump is larger than 7 GB: the task that loads it there has no larger
  disk. A dump is often much smaller than its database, so this shows at the trial copy, before your
  app stops;
- copies on other servers, a private network, ports of its own, encrypted
  data, a password or Cloudflare Access in front of the app, a DNS provider other than Cloudflare
  that OpsCrew manages, an image built without a Dockerfile, and an environment that takes only
  promotions;
- an option that runs the app on something else (Lambda, App Runner, App Service or a server), and with a
  domain, one that can't serve it over HTTPS (`gcp-lean`).

Move such an app to another server instead, or set it up in the cloud beside this one with
`npx opscrew env add <name>` and bring its data over yourself.

**Before you start,** besides [what every move needs](#before-you-move): the cloud's credentials, as
its guide says ([AWS](aws.md), [Azure](azure.md), [Google Cloud](gcp.md)). The old server must reach the internet over
HTTPS, since it sends the database's copy to the cloud itself, and for Azure over IPv4: Azure's
container registry has no IPv6 address. Google Cloud's access token lasts an
hour, so export a new one right before the run with the maintenance window; if it still runs out
there, the old app starts again and the next run repeats the window.

1. **The infrastructure.** OpsCrew shows the design, its price and each step, then creates it from a
   plan you approve by its hash. Your domain stays on the old side. Only the record that proves the
   domain for its certificate is written, and OpsCrew checks that the cloud serves your domain over
   HTTPS before it goes on. On AWS that takes a second plan, once the certificate can be issued. On
   Google Cloud the check waits up to 30 minutes for the certificate. Azure makes the certificate
   only after the switch (step 6), so there the record only proves that the domain is yours.
2. **A trial copy.** The database is copied once while your app serves, which shows that it loads
   there and how long that takes, then taken out again.
3. **The deploy workflow.** OpsCrew opens a pull request with the cloud's workflow and lists the
   GitHub repository variables it signs in with. Add those, merge it and run
   `npx opscrew retarget` again. From the merge on, pushes deploy to the cloud and no longer to the
   old side, which keeps serving the version it has. OpsCrew then deploys the app there and checks
   it at the cloud's own address. The app's workers and scheduled commands stay stopped in the
   cloud until after the switch, so that they do no work on a database that is still empty, beside
   the old app, or on data that a way back would drop. OpsCrew stops them as soon as the infrastructure is complete; in the minutes before that, they
   run a placeholder that does nothing, never your app's code.
4. **The maintenance window.** The DNS change is shown and approved first. Then the window, with its
   own approval: the app stops on the old side, its database is dumped, sent and loaded in full, the
   app is deployed there again on that data and checked. If any of it fails, OpsCrew stops the app in
   the cloud and starts the old one again, with its data as it was. Without a database there is no
   window.
5. **The switch.** The domain points to the cloud, DNS only: Cloudflare's proxy isn't in front of it
   there. `www` isn't served there. Once the app answers at your domain from the cloud (on Azure
   after step 6) and the old app is stopped, OpsCrew starts the workers and scheduled commands there.
   On Azure one more deploy follows, about 5 minutes, which gives them the app. If that fails, your
   app keeps running in the cloud, and the next `npx opscrew retarget` deploys again.
6. **On Azure, HTTPS.** Azure makes the domain's certificate only once the domain leads there, so
   OpsCrew then shows a second plan, which binds the domain and makes the certificate. Until you
   approved it and it is applied, some minutes, **visitors see an error in the place of your app**.
   Browsers that remember that your site is HTTPS only (HSTS, which OpsCrew's web server asks of
   them) let nobody past that error. Stay at the terminal for the switch; if Azure doesn't see the
   new record yet, run `npx opscrew retarget` again.

**Workers and scheduled commands stand still** on both sides from the start of the window until
OpsCrew started them after the switch: the window, the minutes until your domain leads to the cloud,
and on Azure also step 6 and the last deploy. With DNS elsewhere that includes the time until you
changed the record and confirmed it. What the app queues meanwhile waits. A scheduled run that falls in that
time doesn't happen, and isn't made up for. Without a database the old ones run until the old app
stops, right before the new ones start.

**A release command** (`app.releaseCommand`, such as your database migrations) comes along. The
cloud's deploys run it before each new version, so in the window it runs on the copied data, after
the load and before the new version starts. If it fails there, the old app starts again and nothing
is switched. The first deploy, before the window, runs it on an empty database: a command that needs
tables or rows which it doesn't make itself fails there, and the move goes no further, while your
app keeps serving. OpsCrew's monitoring on the server isn't set up in the cloud.

**The dump** goes from the old server straight to the storage of OpsCrew's data task in your cloud
account, over HTTPS, at an address made for that one file. OpsCrew deletes it there after the copy,
also when the copy fails, and names the file when it couldn't delete it.

**Only one side works on the data.** Before OpsCrew starts the old app again, it stops the app in the
cloud with its workers and scheduled commands. When it can't, and the copy there isn't whole yet, it takes the copy out of
the database instead. When neither works, or the copy is whole, it starts nothing, says so, and goes
on from there on the next run. The same holds when a switch was cut or declined and OpsCrew can't see
where your domain leads: it starts and stops nothing until it knows. A whole copy is taken out of the
cloud's database only once the old app runs and answers again.

**Workers and scheduled commands never run on both sides**, also when OpsCrew copies no database: both
sides may use one that you host elsewhere, and a command that runs twice sends its emails twice. The
cloud's start only once the old app is stopped, also when a way back is undone. If OpsCrew can't stop
the old app then, your app serves from the cloud without them, and the message says so.
`npx opscrew retarget` stops the old app and starts them. If the old server is gone for good, it asks
you to type that the app there is off. On the way back it is the same: if OpsCrew can't stop the app
in the cloud, it doesn't start an old app that has workers or scheduled commands.

A server that comes back, a push or a person can start an app that OpsCrew stopped. So OpsCrew stops
it again each time that matters: before it starts the other side, before the switch, and while it
waits for your domain to lead back. An app that ran again may have written something that the other
side doesn't have. OpsCrew then asks before that is lost, also when you approved the way back before
it was written: you type the phrase it shows, such as `lose the newer data on AWS`. Once visitors may
have been in the cloud, it also asks when it can't tell whether the app there ran since an earlier run
stopped it. A script stops there: run the command in a terminal.

**When the old server is gone for good** and the copy in the cloud is whole, `npx opscrew retarget`
goes on with that copy, also after a window that was cut. OpsCrew can't see then whether the old app
is off. It asks you to confirm that in a terminal, by typing the phrase it shows, such as
`<app> is off on your old server`. If the old app may have written something since the copy, you also
type `lose the newer data on your old server`. A copy that was cut before it was whole can't be used: then only the old
side has your data.

**Going back after the switch** needs the old side. Before `--abort` asks for your approval, OpsCrew
checks that the old server (or your Portainer) answers and still has the app. If it doesn't, nothing
is changed. If the old app then doesn't start, or you decline an abort that was cut, OpsCrew starts
the app in the cloud again and says which command goes on. If the old server is gone for
good, `--finish` keeps the app in the cloud. If a `--finish` that you declined had lifted a server's
delete protection, `--abort` names the command that turns it back on.

To Azure it goes through the app's own container registry instead, since OpsCrew opens no storage
account to the internet. The old server encrypts it first, with a key made for that one copy, and
gets a sign-in for one repository made for the move (`opscrew_move_dump`). The sign-in and the key
are only in that server's memory, never in a file on its disk. The key is in the Key
Vault of OpsCrew's data task, which refuses a copy that was cut or changed. After the copy OpsCrew
deletes the repository and turns the key off; if it can't, it names the commands that do.

**With DNS elsewhere,** OpsCrew shows the records twice: the one that proves the domain, which sends
no visitor anywhere, and the domain's own one at the switch. Your app is offline from the window
until your change has reached your visitors. Once OpsCrew has shown you the domain's own record, it
can't know whether visitors were in the cloud already, whatever your computer's own lookup says. So
going back asks you first, also when you declined the switch.

**Until you finish,** both sides exist. `npx opscrew retarget --abort` brings the old side back, also
after the switch: it stops the app in the cloud, starts the old one, points your domain back to it
and deletes everything the move made in the cloud, database included. What the app wrote there after
the switch is lost then, so it asks for the app's name first. Your app is offline until the old one
runs. With DNS elsewhere you point your domain back yourself, and OpsCrew deletes nothing in the
cloud before it does. Don't push to your deploy branch until then: a deploy may start the app in the
cloud again. Behind a proxy, OpsCrew sees only the proxy's addresses. It then checks that
the app answers on the old side, and asks you to type the domain to confirm that it leads there again.
A script stops there: confirm it in a terminal. `npx opscrew retarget --finish` checks that the app answers from the
cloud, then removes the old side as [after any move](#finishing-the-move). Until you approve that
removal, you can still abort.

**During the move,** `opscrew snapshot`, its drills, `snapshot delete` and `opscrew restore` are refused:
the database in the cloud may still be empty. The cloud's own daily backups run from the day that its
database exists. The ones from before the window hold an empty database or the trial copy, so restore only one
that is newer than the window. On the old server, scheduled snapshots go on until `--finish`.

**Snapshots** that OpsCrew took on the old side aren't copied to the cloud and can't be restored
there. `--finish` deletes them with a server that OpsCrew created; on your own server they stay with
the app's data until you delete them. Copies you keep elsewhere stay too. The start summary says
what applies to your app.

Run every step on the computer that started the move: the new side's infrastructure state and values
are there until `--finish`.

## Moving from AWS, Azure or Google Cloud to a server

```bash
npx opscrew retarget --to hetzner   # or another provider of the table above, or own
```

The app moves to a server that OpsCrew creates or one you have, set up as `npx opscrew design` does
it there. The cloud keeps everything until you finish the move. Another app's server,
a server at home and a Portainer aren't possible: move to a server of the app's own first.

**What moves:** the app's PostgreSQL or MySQL database and, from AWS, the files in its S3 bucket when
the server's design has a bucket for them. A cache starts empty; name it with `--empty <service>` when
the app keeps queued jobs in it. The app's variables and secrets come along from this computer. So do its
workers and scheduled jobs, with the counts and settings that `opscrew/plan.yaml` has for them.

**A bucket on Google Cloud** that the app reaches with an S3 client stays, and the app goes on using it
from the server: the same bucket, address and [key](gcp.md#the-apps-files). No file is
copied. The key's secret is only in Google Cloud's Secret Manager, which goes with the rest of the app
there. So OpsCrew reads it when the move starts, and keeps it like the app's other secrets, on this
computer and on the server. Neither `--finish` nor `--abort` deletes the bucket, the key or the service
account the key is of. After `--finish` they are yours alone: OpsCrew no longer manages them, and Google
Cloud goes on billing the bucket.

**What is refused,** all of it named at once, before anything is made:

- a database newer than the server's, or a PostgreSQL extension that the server's wouldn't have:
  OpsCrew reads both from the live database first;
- files that the app reaches with Azure's or Google Cloud's own library, without a key, as its account
  there: a server can't sign in like that. On Google Cloud, have the app's code use an S3 client; after
  `npx opscrew analyze`, `design`, `provision` and a deploy it has a key, and its bucket comes along. On
  Azure, have the app keep its files in an S3-compatible bucket first, and copy them there. An empty
  bucket is no obstacle;
- files on AWS without a bucket in the server's design. Answer `keepExternalServices.s3: false` in
  `npx opscrew interview`, and `objectStorage` with where the bucket goes (`garage` keeps it on the
  server). A file over 5 GB, one in the storage classes Glacier Flexible Retrieval and Deep Archive,
  or one with `.` or `..` as a part of its name (`a/../b`) can't be copied;
- a plan with another domain than the app was last deployed at: run `npx opscrew provision` first;
- an app with `app.single`, whose web process must never run twice: take it out for the move;
- a server's design with more servers, Bunny.net, Gcore or Fastly, Cloudflare Access, a load
  balancer, or Portainer or Beszel at a subdomain: turn those on once the app runs on the server;
- an environment that takes only promotions, and a computer without the app's values
  (`npx opscrew secrets restore` brings them back).

1. **The server.** OpsCrew shows the design, its price and each step, then creates the server from a
   plan you approve by its hash. Your domain stays on the cloud.
2. **The deploy workflow.** OpsCrew opens a pull request with the server's workflow. Merge it and run
   `npx opscrew retarget` again. From the merge on, pushes deploy to the server and no longer to
   the cloud, which keeps serving the version it has. The app itself doesn't start on the server yet,
   unless it has no data to copy. Its workers and cron jobs never do before the switch.
3. **A trial copy.** The database is copied once while your app serves, which shows that it loads
   there and how long that takes, then taken out again. Most of the files are copied now, too.
4. **The maintenance window.** The DNS change is shown and approved first. Then the window, with its
   own approval: the app, its workers and its scheduled jobs stop at the cloud, the database is copied in full, with the files
   that changed since, and OpsCrew compares the files' number and sizes. The release command
   (`app.releaseCommand`) runs once on the copied data, then the app starts on the server and is
   checked. If any of it fails, the app at the cloud starts again, as it was. A Lambda function stops only
   once its longest request may have ended, up to 15 minutes; the approval says so.
5. **The switch.** The domain points to the server, with Cloudflare's proxy and `www` as the server's
   design has them. Behind the proxy HTTPS works at once. Otherwise the server gets its certificate
   only once the domain leads there, so for a short while browsers show a warning or an error. Once the
   app answers there at your domain and the one at the cloud is stopped, its workers and cron jobs start
   on the server. Not earlier: `--abort` before the switch would lose what they did. Nothing does
   their work from the start of the window until then, and a scheduled run that falls in that time isn't
   made up for. If OpsCrew can't stop the app at the cloud, they wait, and the message says so.

**The copies** go from the cloud straight to the server over HTTPS, at addresses that work for a few
hours at most. The server keeps those addresses only in memory, never on its disk, and OpsCrew deletes
the database's dump on both sides after the copy. The files are as private in the new bucket as in the
one on AWS: OpsCrew blocks all public access to that one.

**Rights in PostgreSQL** that you granted at the cloud don't come along, because they name logins of the
cloud's database. The app's own login (or [logins](databases.md)) on the server gets what it needs. Grant
the others again there.

**From Azure** the dump goes through the app's own container registry, encrypted with a key that only
the server and the data task get, because OpsCrew opens no storage of yours to the internet.
The dump may have up to about 7 GB, since the task that makes it has no larger disk, and the
server has about an hour to read it, over IPv4. An app on App Service or on a virtual machine needs the
[task that reads its database](azure.md#the-data-task) first.

**If a run is cut off in the window,** your app stays stopped until you run the command again or
abort: both start it at the cloud first.

When the cloud can't start the app any more and the copy on the server is whole,
`npx opscrew retarget` goes on with that copy instead. If OpsCrew can't see whether the app at the
cloud is off, you confirm that in a terminal by typing the phrase it shows, such as
`<app> is off on AWS`.

**Only one side works on the data,** as on [the way to a
cloud](#moving-to-aws-azure-or-google-cloud). OpsCrew stops an app that was started again, by a
restart of the server, a deploy or a person. When it may have written something that the other side
doesn't have, you type the phrase it shows, such as `lose the newer data on AWS`, before that is
lost. A server's containers say when they last started. Of an app at the cloud OpsCrew sees only
whether it runs now, so if you start it there by hand and stop it again between two runs, copy what
it wrote yourself.

**Until you finish,** `npx opscrew retarget --abort` brings the app at the cloud back, also after
the switch, and removes what the move made: the server OpsCrew created, or only the app from your own.
What the app wrote on the server since the switch is lost then, so it asks for the app's name first.
With DNS elsewhere you point your domain back yourself, and OpsCrew waits for that. Nothing is deleted
until the app answers at the cloud. If it doesn't come up there while your domain still leads to the server,
OpsCrew starts the app on the server again.

**If the server is gone for good** (deleted, or its disk died), the app at the cloud can still come
back. `--abort` first tries to stop the app on the server. When nothing answers there at all, it asks
you to type `<app> is off on your new server` in a terminal, in the words it shows. If the app served
from there, you also type that its newer data is lost. A server that answers but can't be repaired has
to be deleted or switched off first. If such a server comes back later, stop the app there at once, or
delete the server: it could start by itself, beside the app at the cloud. When the server's
provider no longer has it, OpsCrew counts it as gone, whatever answers at its old address. A server
that OpsCrew made and that gives no answer is deleted by the abort with everything on it, also the data
of any other app there: OpsCrew couldn't look, and the approval says so. On your own server, OpsCrew
could remove nothing.

**`npx opscrew retarget --finish`** deletes the app's infrastructure at the cloud, its database included,
from a plan you approve. The app's bucket there stays with its files, also the ones that were copied:
the result names it and what it costs. Once your app shows its files and you need nothing in the old
bucket, delete it in the cloud's console. On AWS OpsCrew looks at the bucket once more before
`--finish` deletes anything. It stops when a file changed after the copy, and names it: copy what you
need of it to the new bucket, delete it in the old one, and run the command again.

**Addresses of files on AWS that your app saved.** If the app keeps whole addresses of the bucket or of
CloudFront in its data (`https://<bucket>.s3.<region>.amazonaws.com/…`), rather than the files' names,
they still lead to AWS after the switch, and stop working once `--finish` has deleted what is there.
Change them in the app's data first.

## Sites

A site on [Cloudflare's hosting](cloudflare-hosting.md) moves to [GitHub Pages](github-pages.md),
or the other way round, when design offers the new host for the app (GitHub Pages serves no
server-rendered pages, for example).

```bash
npx opscrew retarget --to github-pages
```

1. **Start:** the summary shows the steps and the new host's price.
2. **Deploy:** the new host is set up without your domain, from plans you approve by their hash.
   OpsCrew opens a pull request with the new deploy workflow; once you merge it, OpsCrew runs it
   and checks the site at its `github.io` address or on the Worker, while the old host still
   serves your domain. To GitHub Pages, OpsCrew also creates GitHub's domain verification record
   (`--pages-verification <value>` in a script; see [Verify your domain](github-pages.md#verify-your-domain)).
3. **The switch:** a site has no data, so there is no maintenance window. One Cloudflare plan,
   which you approve by its hash and the app's name, deletes the old host's DNS records and
   creates the new one's. The site is unreachable for the seconds between the two. On GitHub
   Pages, the certificate can take an hour or more to arrive: until then the site answers over HTTP
   only, and browsers that visited it on Cloudflare refuse HTTP.
4. **`--finish`** removes the old Worker or GitHub Pages site, after the app's name. GitHub's
   verification record stays, so your domain stays verified.

## Apps on several servers, and monitoring

For an app with [services on servers of their own](split-placement.md), only the app server moves.
An app with web or worker copies on other servers [can't move yet](#what-cant-move-yet).

The extra servers stay where they are, with their data. The new app server joins the app's
[private network](private-network.md), and the old one leaves it at `--finish` (or the new one at
`--abort`). The services on the app server move with their data.

When you move from your own server to a cloud provider where the app already has an extra server,
`--finish` shows you one more plan. It changes nothing in your cloud: it only records that the deploy
key your servers share there is now kept with the new app server.

[Self-hosted monitoring](monitoring.md) on the app server moves with its data, or starts empty
(`--empty monitoring`). On a server of its own it stays, and the new app server sends to it.

The [scheduled check](alerts.md) keeps watching every server of the app.

### To keep a service at the old provider

There is no special mode for it: place the service on an extra server first, then move. With the
app still on the old provider, add a server there and give the service its `server`
([Moving a service of a live app](split-placement.md#moving-a-service-of-a-live-app)), then run
`npx opscrew retarget`. The service stays on that server, and the new app server reaches it over
the private network.

## Without DNS on Cloudflare

When OpsCrew doesn't manage your DNS, it shows the records to change (or, without a domain, the new
side's address). Your confirmation is the switch: confirm only once you made the change, since
after it the move can't be aborted. OpsCrew then waits up to 5 minutes for your domain to point only
to the new side before checking the app; if it doesn't yet, run `npx opscrew retarget` again later
to check.

With data to copy, the app on the old side stays stopped from the maintenance window until your
change has reached your visitors, so the downtime is the window plus your DNS change. That is why a low TTL
matters.

## Behind Bunny.net, Gcore or Fastly

With [Bunny.net](bunny.md), [Gcore](gcore.md) or [Fastly](fastly.md) in front of the app, wherever the
domain's DNS is, no DNS record changes in a move: your domain keeps pointing at the edge, and the
switch gives the edge the new server as its origin server. This works between servers OpsCrew
creates at two cloud providers.

1. **Before the new server's deploy,** behind Bunny.net, the new server gets its own certificate
   through the domain's DNS, from a host plan you approve by its hash. That needs the same token as
   [`opscrew provision`](bunny.md#the-servers-certificate) (`OPSCREW_BUNNY_ACME_KEY`, for example), and
   the move doesn't start without it. A Bunny.net key that you limited to the old server's address
   doesn't work on the new one: OpsCrew shows the new address in the terminal before that plan, so you
   can [create a second key for it](bunny.md#moving-to-another-server). Keep the old key until
   `--finish`. Gcore and Fastly need nothing here.
2. **Right before the switch,** OpsCrew starts the new server's web server for a moment and checks on
   the server that it answers a request as the edge sends it, and refuses one without the edge's secret
   header. For Fastly it checks that a request without Fastly's client certificate is refused. If not,
   nothing is switched and the app on the old side runs again.
3. **The switch** changes the edge's origin server, from a plan you approve by its hash: an
   infrastructure plan for Bunny.net and Gcore, a change through Fastly's API for Fastly. If the
   infrastructure plan would change anything besides the origin server's address, such as a setting
   someone changed in the dashboard, OpsCrew names it and stops.
4. **After the switch,** OpsCrew sends a request through your domain and looks for it in the log of the
   app on the new server. When an edge doesn't pass on what that request is recognised by, OpsCrew
   checks that the app answers while the one on the old server is stopped. It never says the edge
   serves from the new server without one of these proofs, and `--finish` checks it again before it
   removes the old server. If the run ends while that app is stopped for the check, the next
   `npx opscrew retarget` or `--finish` on the same computer starts it before anything else. Another
   computer doesn't know that it was stopped: start it yourself then, as `deploy` on the old server, in
   the app's folder, with `docker compose up -d app`.

If the edge still sends visitors to the old server after 5 minutes, OpsCrew says so and keeps that
server: run `npx opscrew retarget` again later, which only checks again. If changing the origin server
itself failed, OpsCrew says that the edge may already send visitors to the new server; `npx opscrew
retarget` completes the switch, and `npx opscrew retarget --abort` points the edge back first.

With only the domain's **records** at Bunny.net or Gcore (`proxied: false`), the switch changes those
records, as it does on Cloudflare, and OpsCrew waits until the domain resolves to the new server.

## Finishing the move

Once the app runs on the new side and you are happy with it:

```bash
npx opscrew retarget --finish
```

OpsCrew first checks that the app answers on the new side through its URL; otherwise it keeps the
old side. Then it lists what it removes and asks you to type the app's name:

| Old side | What `--finish` removes |
|---|---|
| A cloud server | The server, after a snapshot when the database or backups lived there (`--snapshot` or `--no-snapshot` to choose); the snapshot is billed until you delete it in the provider's console |
| Your own server | Only the app and its data; never the server |
| Another app's server | Only the app's own parts; the proxy and the other apps stay |
| Your Portainer | Only the app's stacks, their volumes and the deploy branch; never Portainer or the environment |
| A site host | The old Worker or GitHub Pages site |

A bucket that moved is deleted next, after its own name (see [Buckets](#buckets)). OpsCrew forgets
the old server's host key and opens a pull request with the final infrastructure files: merge it,
so the repository describes the new deployment. The move is then done, and `opscrew provision` and
the other commands work as usual. With [restore drills](snapshots.md#restore-drills) on, a new server at a
cloud provider doesn't run them yet: the next `npx opscrew provision` schedules them, and the finish says so.

## Aborting the move

Until DNS switches, you can go back:

```bash
npx opscrew retarget --abort
```

OpsCrew starts the app on the old side again if it was stopped. After you type the app's name it
points the deploy secrets back to the old side, removes the new side (a new cloud server is deleted;
on your own server, your Portainer or another app's server only the app goes), deletes a new bucket
after its own name and restores your plan. Once you have typed the name, the move can only be aborted, not continued.
Pushes then deploy to the old side again, also those of an app with
[its server's own runner](runners.md#moving-to-another-server).

In a move to [AWS, Azure or Google Cloud](#moving-to-aws-azure-or-google-cloud), or
[from one](#moving-from-aws-azure-or-google-cloud-to-a-server), you can go back until `--finish`.
In any other move, `--abort` refuses after the switch: finish the move, then move back with
`npx opscrew retarget --to <the previous target>`. In a move off a lost server it refuses as soon as
the new server exists ([why](#going-on-finishing-and-aborting)).

## When a move stops

A move remembers each step in `opscrew/plan.yaml`. If it stops, because a step failed, you declined
an approval or the terminal closed, run `npx opscrew retarget` again: it continues from the last
completed step. If it stopped while copying the data before the maintenance window, the old side
kept serving, and the run copies again. If it stopped during the window before the copy was
complete, it first starts the app on the old side again.

If it stops after the window's copy, before the switch, the app stays offline: its data is already on the new
side. Run `npx opscrew retarget` soon to continue, or `npx opscrew retarget --abort` to start the
old app again. Don't start the app on the old side yourself, or what it saves won't reach the new
side.

While a move is in progress, `opscrew provision`, `design`, `dns`, `drift`, `destroy`, `rollback`,
`domain buy`, `domain connect` and the add-on commands stop and say how to continue, finish or abort
it. `opscrew status` shows where the move stands and the next command.

## In scripts

A run without a terminal stops at each plan, prints its hash and the command to continue with
`--approve <hash>`. Pass the flags of the first run again with each command. The other answers take
flags:

| Flag | What it does |
|---|---|
| `--option <id>` | The new cloud server, or the option on AWS, Azure or Google Cloud, to move to (the run lists the ids); without it, a script takes the recommended one |
| `--answers <file>` | Your own server's (`server.*`), another app's server (`server.shares*`) or your Portainer's (`portainer.*`) answers, as `opscrew interview --answers` takes them |
| `--host-key <fingerprint>` | Your new own server's SSH host key (`SHA256:…`), which you checked on the server |
| `--password-logins off\|keep` | Your new own server, when other users log in with a password: turn password logins off anyway, or keep them |
| `--portainer-address <ipv4[,ipv6]>` | The public address of your Portainer host, for example `203.0.113.10` |
| `--portainer-cert <fingerprint>` | Portainer's certificate fingerprint, trusted without a prompt |
| `--public-image` | Your Portainer pulls the app's public image without a registry entry |
| `--empty <service>` | Start that service's data empty (`app`, `monitoring`); repeat for each |
| `--server-lost app` | The app's own server is [gone for good](#when-the-old-server-is-lost): go on without it |
| `--confirm-off app` | With `--server-lost`: what answers at the old address isn't your server, or its provider no longer has it. OpsCrew says when it needs this |
| `--restore <id>` | In a move off a lost server: bring the data back from this copy instead of the newest |
| `--key-file <file>` | In a move off a lost server: your age key, which opens the copies. Give it on each run until the data is back |
| `--keep-bucket` | Keep the bucket at the provider being left |
| `--pages-verification <value>` | GitHub's domain verification value, for a site moving to GitHub Pages |
| `--approve <hash>` | Applies exactly the saved plan with this hash and continues |
| `--allow-downtime` | Allows the maintenance window |
| `--dns-switched` | You changed the DNS records (or the address) to the new side yourself |
| `--yes` | Approves storing the GitHub deploy secrets, moving the label of the server's runner, pausing the scheduled check, the push and the pull request |
| `--confirm <name>` | With `--finish` or `--abort`, the app's name instead of typing it; for a bucket's deletion, the bucket's name |
| `--engine <name>` | `tofu` or `terraform` |

For example, a move to your own server:

```yaml
# own.yaml
server.host: 203.0.113.20
server.port: 22
server.user: root
server.key: ~/.ssh/id_ed25519
server.reachable: true
server.serve: proxy
```

```bash
npx opscrew retarget --to own --answers own.yaml --host-key SHA256:... --empty cache --yes
# stops at the host plan and prints the command to continue, with its hash:
npx opscrew retarget --to own --answers own.yaml --host-key SHA256:... --empty cache --approve <hash> --allow-downtime --yes
# ... one run for each plan, up to the switch; later, once you are happy:
npx opscrew retarget --finish --approve <hash> --confirm example-app
```

A move onto another app's server, here the server `shop` runs on, takes its folder instead:

```yaml
# onto-shop.yaml
server.shares: /home/you/code/shop
server.shares-app: admin    # only when that repository has several apps
server.shares-env: prod     # only when it has several environments
```

```bash
npx opscrew retarget --to own --answers onto-shop.yaml --yes
```

When a bucket is deleted at `--finish` or `--abort`, its plan stops on its own, and the printed
command carries `--approve <its hash> --confirm <bucket name>`.

Without DNS on Cloudflare, pass `--allow-downtime --dns-switched` together only when the records are
ready to change right after the maintenance window: with `--allow-downtime` alone, the run stops
after the window, with the app offline, until you change them and run `npx opscrew retarget --dns-switched`.

## When the old server is lost

When the app's own server is gone for good (its provider deleted it, its disk broke, or nobody can
start it any more), a move can go on without it:

```bash
npx opscrew retarget --to hetzner --server-lost app --key-file ~/opscrew-shop-age-key.txt
```

It creates a new server, also at the same provider, or takes a server or a Portainer of yours, also
your old machine set up anew at the same address. It puts the app's data back from the newest
complete [copy off the server](snapshots.md#an-encrypted-copy-off-the-server), starts the app and points your
DNS records at the new server. Without such a copy, leave `--key-file` out: the app then starts with
no data, and you name each part that starts empty.

First try the way that loses nothing: if your provider has a backup or a snapshot of the whole
server, restore it in its console. Then you don't need this move. For
[another server of the app](split-placement.md#when-an-extra-server-is-lost) than its own, use
`npx opscrew provision --server-lost <name>` instead. If both are lost, run that first, then this
move: its plan also removes what the other server left at its provider.

A [preview](previews.md) environment, and an environment that takes [promotions](environments.md) but
never got one, has nothing to bring back. Run `npx opscrew provision --env <name>` there: its plan
puts a new, empty server in place of the lost one, and you type the environment's app name to approve
it. For any other app that had data, `provision` refuses and names this move.

### What must be true first

- **A server OpsCrew created must be deleted at its provider.** While the provider still lists it,
  also switched off, renamed or broken, the move is refused: such a server can be started again.
  Copy off it what you need, or take a snapshot that outlives it, then delete it in the provider's
  console (at Contabo, cancel it).
- **A server or Portainer of yours must not answer.** OpsCrew asks it over SSH, and asks the app at
  the server's own address, three times over about a minute. If the server still answers with the
  host key OpsCrew recorded, or the app does, the move is refused, also when you can't log in. To
  give up a server that still runs, switch it off first.
- **This computer needs the app's secrets.** Run the command on the computer that set the app up. On
  another one, bring them back with your
  [recovery copy](secrets-recovery.md#restoring-on-a-new-computer) first. The move names what is
  missing before it changes anything. That also goes for
  [secrets the lost server kept](server-secrets.md#when-the-server-is-lost).
- **A database with a [standby](databases.md#read-replicas-and-a-standby) on another server** moves
  there first, with `npx opscrew db promote <name>`. The standby has newer data than any copy.
- **Servers that OpsCrew made on demand** for the app would run on and cost money, as only the lost
  server deleted them. The move deletes them, and needs their pool's own token on this computer. The
  refusal names the variable to set, and how to delete them by hand without the token.
- **Public SSH must be open** on the app's other servers. The refusal says how to open it by hand.

**When OpsCrew can't tell** whether the server is gone, it stops and says what it saw. A machine that
isn't yours may have the old address by now, or the provider's look by id may fail. Check your
provider's console. When you know that it isn't your server, or that yours is gone, add
`--confirm-off app`. The flag never helps against the recorded host key, the app itself or a server
the provider still finds.

**What counts as deleted at a provider.** OpsCrew looks for the server by the id in its records, so
one that was renamed is found too. It counts as deleted only when that id is gone while your token
still sees something else of the app there, such as its firewall or SSH key. Otherwise your token may
be one of another account, so OpsCrew treats the server as one that doesn't answer: the move goes on,
but it also says what to do if the server comes back, and later runs ask it again. That is always so
at Kamatera and UpCloud, unless another server of the app is there too, since a server leaves nothing
else behind. When this computer's records have no id of the server, OpsCrew finds it only by its
name: make sure yourself that it wasn't renamed.

### What comes back, and what is lost

Before anything changes, one approval lists what OpsCrew asked and what answered, which data comes
back and from when, what is lost, and the passwords the lost server's disk held. You type `app` to
give the server up. Nothing is created before that. If the app has servers made on demand, the same
approval lists each one with its addresses, disks and cost. OpsCrew deletes them right after you
approve, before it creates anything. If that breaks off, no move has begun: run the same command
again, and it asks only for what is left.

| Part | Where it comes from |
|---|---|
| Databases, the app's own files | The copy off the server, as at the time it was made. Everything written after it is lost |
| Folders with [`snapshot: none`](snapshots.md#folders-a-database-writes-to) | Lost for good, as no copy has them. The approval names each one, and it starts empty |
| A database on another server of the app | It stays there, with its data |
| Your files in a [bucket](object-storage.md) | They stay in the bucket, which doesn't move |
| [Monitoring](monitoring.md) on the app's server | Not in the copies: it starts empty (`--empty monitoring`) |
| Other apps on that server | Lost too: this move brings back only this app |

- **The copy:** the newest complete one, or the one you name with `--restore <id>`. Copies exist only
  if you turned them on with `npx opscrew snapshot offsite on` before the server was lost. Your key
  stays on this computer, which needs [Docker](https://www.docker.com/) or
  [rclone](https://rclone.org/install/) for the download.
- **A part the copy doesn't have:** when another copy has it, the move stops and names that copy.
  Otherwise a terminal asks you to type the part's name to start it with no data, and a script stops
  and names the `--empty <part>` to add. OpsCrew never starts a part empty without your word.
- **The app stays off until all of its data is back.** If the restore breaks off, run
  `npx opscrew retarget --key-file <file>` again: it restores from the start. Add `--restore <id>` for
  another copy, or `--empty <part>` to go on without a part.
- **The version:** an app that deploys from a branch starts with the branch's latest version, and one
  that takes [promotions](environments.md) with the version that ran last. So does any app you move to
  your Portainer. An app you had [rolled back](rollback.md) starts with the version it went back to.
  With the [crash-loop rollback](rollback.md#automatic-rollback-on-a-crash-loop) on, the lost server
  may have gone back by itself from the version it ran last or was rolled back to, and nobody can ask
  it any more. The approval says so whenever the app starts with such a version. To run another one,
  finish the move, then choose it with `npx opscrew rollback --list` and
  `npx opscrew rollback --to <version>`.

### Going on, finishing and aborting

Each plan after that is approved by its hash, as in any move, and `npx opscrew retarget` continues
after a stop. The plan that creates the new server also removes what the lost one left at its
provider, such as its firewall and SSH key. It deletes no server, volume or snapshot. There is no
maintenance window.

- **`npx opscrew retarget --abort`** works until the new server exists: it gives back the plan you
  had. After that there is nothing to go back to: finish the move, then move again if you want
  another place.
- **`npx opscrew retarget --finish`** makes OpsCrew forget the old server. It deletes nothing there.

**In scripts**, the first run stops with a hash. Go on with `--approve <hash> --confirm app`.

### Behind the provider's load balancer

With [`scaling.loadBalancer.kind: provider`](scaling.md#managed-cloud-load-balancers-optional-ha) your
other web servers go on serving while `app` is replaced, with the release they have:

```bash
npx opscrew retarget --to <the same provider> --server-lost app
```

- **Your domain stays at the load balancer.** No DNS record changes. The plan that makes the new server
  puts it in the lost one's place behind the load balancer and touches no other server there. The new
  server gets visitors only once the app is healthy on it.
- **The same provider and location:** the private network and the load balancer are there, so OpsCrew
  refuses any other.
- **The version** is the one your other servers run, also for an app that deploys from a branch. When
  they don't all run the same one, the approval says which the new server starts with.
- **What was on the lost server:** a part of your app that needs its database or cache gives errors until
  it runs again on the new server. Then your other servers are deployed once more, to use it there.
- **Another web server lost too?** [Give it up](split-placement.md#when-an-extra-server-is-lost) first, then run
  this: the same plan takes it out of the load balancer.
- **While a canary runs,** the move is refused: run `npx opscrew canary abort` first.
- **When the load balancer was only being turned on,** or off, your domain still led to the lost server,
  so the move changes the DNS records as it does without a load balancer.

### After the move

- **Change the passwords and keys** that the approval listed if someone else may have the lost
  server's disk, the recovery key first (`npx opscrew rotate recovery-key`).
- **A standby that was on the lost server:** take `replica` out of that database in
  `opscrew/plan.yaml` before the move. Right after it, run `npx opscrew provision`. Until then the
  database keeps up to 10 GB of its log for that standby. The database may restart once more at the
  next deploy. Then put `replica` back and run `provision` again for a new standby.
- **Servers made on demand:** delete their pool's token at the provider. Otherwise the old server
  could make some again if it ever came back.
- **Other apps on the lost server** each need their own move.

### If the old server comes back

A server that is switched on again starts its old copy of the app. Visitors don't reach it, but it
can send mail and run scheduled jobs with old data. Keep it off, or wipe it. The approval lists the
commands that clear it by hand; run them before it gets network access.

While the move is open, each run asks the old server once more, unless its provider deleted it. If it
answers before the new server exists, the run stops and points to `--abort`. Afterwards the move goes
on, and OpsCrew offers to stop the app on a server of yours that answers. At `--finish`, a server of
yours that answers again is cleared of the app as in any move, after you type the app's name: copy off
what you need first.

### When something else was unfinished

| Unfinished on the lost server | What the move does |
|---|---|
| A [credential rotation](credential-rotation.md) begun on this computer | Finishes it: the new server starts with the new values, and the app's other servers get them too. A rotation of an add-on, or one you never approved, is forgotten |
| A [rollback](rollback.md) | Starts the app with the version it was rolled back to. An environment that deploys from a branch stays paused until `npx opscrew rollback --resume` |
| A restore of the whole server | Ends it when the app has no other server. Otherwise the refusal says what to check |
| [PostgreSQL maintenance](databases.md#add-vector-to-an-existing-database) | Refuses, and gives the steps to undo it by hand |
| A rotation or maintenance begun on another computer | Refuses: run the move there, or end the pause as the refusal says |
| A [move to another Cloudflare account](cloudflare-move.md#when-the-apps-server-is-lost) | Refuses until you end that move, which works without the server |

### When a server dies during a move

If the old server dies during an ordinary move, what helps depends on how far the move is:

| The move is at | Command |
|---|---|
| Before the data's copy in the maintenance window | `npx opscrew retarget --abort --server-lost app`, then start again with `--to <target> --server-lost app` |
| After that copy, before the switch | `npx opscrew retarget --server-lost app`: the new server has all the data, and the move goes on |
| After the switch | `npx opscrew retarget --finish --server-lost app` |

Each asks first whether the server is really gone, and you type `app` to give it up. A wrong one says
which to run. Read the abort's approval: when the window had begun, the new server may hold the last
copy of the data, and the abort removes it.

If you ran `--abort`, or a switch failed, after the data was copied, OpsCrew starts the app on the old
server again, and keeps the one on the new server stopped until the data is copied again. When the old
server is gone, the copy on the new one stays whole: `npx opscrew retarget --server-lost app` starts
the app there on that copy, and the move goes on. If that start fails, the app stays stopped there:
fix what the error names, then run the same command again.

- **On another computer:** only the computer that ran the move knows whether that copy is whole.
  Elsewhere OpsCrew says that it can't tell. Run the command on the computer that ran the move, or
  undo the move from where you are, which deletes that copy.
- **If the new server is gone as well,** the data copied there is lost with it.
  `npx opscrew retarget --abort --server-lost app` then ends the move. It first asks the new server in
  full, as it asks the old one, and refuses while the new one answers or its provider still has it.
  You type `app` once, for both. It removes only what the new server left at its provider, and gives
  back the plan you had. From there, start a move off the lost server as above, with your copy off it.

### What this version can't replace

The move is refused, with nothing changed and another way named, for:

- an app reached through a [Cloudflare Tunnel](https://www.cloudflare.com/products/tunnel/) on the
  lost server, or one with an add-on that is;
- [data encrypted at rest](encryption-at-rest.md), and a PostgreSQL that was moved to a newer version
  in place. The refusal says how to put the copy back by hand;
- a [mail server](mail-server.md), a game server, and an app without a web process;
- a [server at home](home-hosting.md), a [Docker Swarm](docker-swarm.md), and another app's server
  that this app shares;
- a server OpsCrew made or took over at a provider but sets up as
  [a server you own](own-server.md), as that provider's guide page says (for example
  [netcup](netcup.md) or [Proxmox VE](proxmox.md));
- an app behind your own proxy with Portainer and Cloudflare DNS;
- an app with copies on other servers, when its data comes back from a copy: the refusal says how to
  stop them first;
- a move from a lost Portainer into another one, and putting a copy back into a Portainer: move to a
  server first, then into the Portainer.

## What can't move yet

`opscrew retarget` stops before any change, and says why, in these cases. Each can be done by hand.
Where that means removing the app, `npx opscrew destroy` deletes its data on a server it created (it
offers a snapshot first), so back up your data first and restore it on the new target (see
[Backups](databases.md#backups)).

- **Away from Azure or Google Cloud with files in a bucket:** move the files to an S3-compatible
  bucket first, as [the move from a cloud](#moving-from-aws-azure-or-google-cloud-to-a-server) says, or copy the data out yourself, run
  `npx opscrew destroy`, then `interview`, `design` and `provision` for the new target, and put the
  data back there.
- **This computer** ([your own computer](localhost.md)) on either side: it runs a copy for trying
  changes, not a deployment. Remove that environment with `npx opscrew env remove <name>` and add
  one for the target you want with `npx opscrew env add <name>`.
- **A [preview](previews.md) environment:** its previews come and go with pull requests. Remove it
  (`npx opscrew destroy --env <name>`, then `npx opscrew env remove <name>`) and add it again with
  `npx opscrew env add <name> --previews --target <provider>`.
- **An environment whose server runs another environment's previews,** while they run: remove the
  previews first with `npx opscrew destroy --env <previews environment>` (it leaves the server as it
  is), move, then set the previews up again.
- **A [Cloudflare Tunnel](https://www.cloudflare.com/products/tunnel/) on either side:** an own server reached through one, Portainer's tunnel
  modes, or Portainer or [Beszel](https://beszel.dev/)'s hub on a subdomain through one. A move switches between address
  records only. First serve the app on a public address (`server.serve: proxy` or `dns-only` for
  your server; `portainer.web: caddy` with `portainer.redeploy: updater` for Portainer) with
  `npx opscrew interview`, `design` and `provision`, then move. Turn Portainer or Beszel on a
  subdomain off first (`npx opscrew portainer disable`, `npx opscrew addon disable beszel`), and on
  again afterwards. To use a tunnel on the new side, move first, then change its answers and run
  `design` and `provision`.
- **A domain you changed in `opscrew/plan.yaml` but haven't provisioned,** when OpsCrew writes the
  app's DNS records or its edge's settings: run `npx opscrew provision` first, then move. Off a lost
  server, put the domain before back, move, and change it after.
- **Portainer behind your own proxy, with Cloudflare DNS:** serve the app with the stack's Caddy
  first (`portainer.web: caddy`, then `interview`, `design` and `provision`), then move.
- **[Bunny.net](bunny.md), [Gcore](gcore.md) or [Fastly](fastly.md) in front of the app,** or the
  domain's records at Bunny.net or Gcore, to or from your own server or your Portainer: such a move
  works only [between servers OpsCrew creates](#behind-bunnynet-gcore-or-fastly). With the domain's DNS
  in [OpsCrew Managed DNS](managed-dns.md#moving-to-another-server) or with a provider of your own, take
  the edge off first, move, then put it back. Otherwise keep the app where it is for now.
- **Bunny.net in front, with `dns.provider: none`:** the new server could never get the certificate
  Bunny.net checks. Move the domain's DNS to Bunny.net or Gcore first (or to OpsCrew Managed DNS once it is available).
- **Fastly in front, with `security.httpAllowedFrom: any`:** OpsCrew then doesn't set Fastly's origin
  server. Set it to `edge`, run `npx opscrew provision` and the deploy, then move.
- **An Edge Agent environment in Portainer:** use an environment Portainer reaches through its
  Docker socket or the Portainer Agent, or a server. Otherwise remove the app with `destroy` and
  set it up there with `interview`, `design` and `provision`.
- **A server with [self-hosted Gitea](gitea-self-hosted.md) or self-hosted Headscale:** a move takes
  neither along. First copy out what you need (Gitea's repositories, Headscale's users and access
  policy), then turn them off with `npx opscrew addon disable gitea` or `headscale`, and move. Your
  own server keeps their data after that; a server OpsCrew created is deleted with it when the move
  finishes. On a new server of the app's own you can turn them on again, and they start empty.
- **Two Portainer environments,** in one Portainer or two (the app has one deploy branch and one
  Portainer token): move the app to a server first, then into the other environment; or remove it
  with `destroy` and set it up there with `provision`.
- **A [hosting account](hosting-accounts.md) on either side:** the app's whole design changes. Run
  `npx opscrew destroy` (it offers a final dump of the database, kept on the account), then
  `interview`, `design` and `provision` for the new target, and load the dump there.
- **A site to a server, or a server to a site host:** the app's whole design changes. Run
  `npx opscrew destroy`, then `interview`, `design` and `provision` for the new target.
- **A game in Docker with OpsCrew's [game agent](game-server-agent.md):** the agent keeps the
  game's world, backups, config recovery copies and action log in `/srv/apps/<app>`, which a move
  doesn't copy, and the old side's teardown deletes them. Copy `game-data` and `game-backups` off
  the server first (a snapshot stays on the same server unless it has an
  [off-site copy](snapshots.md)), then remove the app with `destroy` and set it up on the new
  target. A move started before this check can still be stopped with `opscrew retarget --abort`.
- **An app with `app.single: true`:** during a move both sides run for some minutes while the new
  server is checked and before DNS switches, which breaks the promise that the web process never
  runs twice. If that brief overlap during the move is acceptable, take `app.single` out of
  `opscrew/plan.yaml` (and `opscrew/declared.yaml` if set there), run the move, and set
  `app.single: true` again after `--finish`. Moving off a lost server (`--server-lost`) is still
  allowed because the old server is gone.
- **An app with [copies on other servers](scaling.md)** (`app.servers`, or a worker's `servers`):
  the maintenance window stops the app on its own server only, so the copies would keep writing
  while the data is copied, and those writes would be lost. Scale back first: in
  `opscrew/plan.yaml`, remove `app.servers`, each worker's `servers`, `scaling.autoscale`
  and `scaling.workerAutoscale`, and take each server that then runs nothing out of `servers`. Run
  `npx opscrew design` and
  `npx opscrew provision`, merge the pull request and wait for the deploy. Then move, and add the
  copies back afterwards. A move already in progress stops the same way: run
  `npx opscrew retarget --abort` first. The move doesn't start either while a server you took out
  of `servers` has not been removed by `npx opscrew provision` yet. The window also looks at the
  other servers, twice, and doesn't start while a copy still runs there. It looks once more after the
  copy, and rolls back if one started meanwhile.
- **An app in Portainer whose data a restore left partly changed:** the move would copy that data. Put
  it back first with the `npx opscrew restore` command the refusal names. The move looks at its start,
  before its first copy and once the maintenance window begins, and also stops when it can't read
  that. A move already in progress is undone first, with `npx opscrew retarget --abort`. When the
  move had stopped the app by then, `--abort` (or a failed window or switch) starts only its databases
  and other services there and names the restore: run it once the move is undone, then
  `npx opscrew restart`, which starts the app. When OpsCrew can't read whether the data is whole, the
  app stays stopped too, and `--abort` still finishes: run `npx opscrew status` once Portainer
  answers, then the restore it names, if any, and `npx opscrew restart`.
- **A move within one cloud provider,** unless [the old server is lost](#when-the-old-server-is-lost).
  For another size, see
  [Advice on size, cost and upkeep](advise.md#applying-a-proposal). For another location, back up
  the data, run `destroy`, then `interview` with the new location, `design` and `provision`, and
  restore the data; or move to another target and back.
