# Deploys without downtime

When you merge a change, the deploy workflow builds a new image and switches your server to it.
Visitors keep being served during the switch, and a release that does not work never replaces one
that does. This works on a server OpsCrew creates at any of
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs) and on a server you already have.

## How a deploy switches

1. **Migrations first.** When the app has a release command (`app.releaseCommand` in
   `opscrew/plan.yaml`, such as `prisma migrate deploy`), it runs in a one-off container of the new
   image. If it fails, the deploy stops and the running version keeps serving.
2. **A new copy starts** next to the running one. The database, the cache and the proxy keep
   running; a deploy never restarts them, unless their own image or settings changed (for example
   a [Dependabot](https://docs.github.com/en/code-security/dependabot) update), which restarts them once.
3. **The health check.** A small proxy in front of the app, [kamal-proxy](https://github.com/basecamp/kamal-proxy),
   asks the new copy for its health route. Only when it answers does the proxy send it traffic.
4. **The drain.** The old copy gets no new requests and has 30 seconds to finish the ones it has.
5. **The old copy is removed.**
6. **A last check** from outside, through your domain when the app has one. If the app does not
   answer there, OpsCrew switches the server back to the previous version and the run fails.

[Caddy](https://caddyserver.com/) stays in front and passes every request to kamal-proxy.

## A broken release never gets traffic

The new copy has 60 seconds to pass its health check (120 on a PHP runtime, or [as long as you
give it](#an-app-that-starts-slowly)). When it does not, it is removed without ever
receiving a request, the old copy keeps serving, and the run fails with a message that says what to
check: the app must listen on the port in its `PORT` variable and answer its health route. The
message also names the builder that made the image and the setting that switches to another one
(see [How OpsCrew builds your app's image](builders.md)).

## Limits

- **Migrations must work with the running version.** The migration runs while the old version still
  serves visitors, and for a moment both versions run side by side. Add columns and tables in one
  release and remove the old ones in a later release, after nothing uses them.
- **WebSockets are cut at the switch.** Open WebSocket connections stay on the old copy and close
  when the drain ends at the latest. Your app's clients should reconnect.
- **Requests longer than 300 seconds are cut.** This includes slow uploads and downloads.
- **The drain time** is 30 seconds by default. Change it with `deploy.drainSeconds` (5 to 300) in
  `opscrew/plan.yaml`, then run `npx opscrew provision`. On a server that restarts the app instead
  (`recreate`, below), a drain longer than 90 seconds can make the requests waiting for the new
  version time out.

## Environments

Each of an app's [environments](environments.md) switches the same way, with its own workflow and
its own drain time and strategy. Deploys of one environment never run at the same time: a deploy
waits for the running one, and if several wait, [GitHub](https://github.com/) keeps only the newest and cancels the older
waiting ones. A running deploy is never cancelled. Different environments may deploy at once, also
when they share a server: each switches only its own app (`shop` or `shop-staging`) behind the
shared edge.

A promoted environment builds nothing: its deploy starts from the image the source environment
runs and switches to it the same way. A promotion started while that environment is still deploying
waits like any other deploy. On [your computer](localhost.md) the switch is the production one
too, run by the same scripts.

## Small servers restart the app instead

Two copies of the app run during a switch. On a server with less than 1 GB of memory, OpsCrew
records `deploy.strategy: recreate` in `opscrew/plan.yaml` and says why: each deploy stops the old
version before the new one starts. An app that keeps its data in [SQLite](https://www.sqlite.org/) deploys this way on every
server. kamal-proxy holds the requests meanwhile: the old version first finishes the requests it
has, and requests that arrive during the switch wait, for up to 90 seconds, until the new version
passes its health check and answers them. Visitors see a short pause, not an error.

A broken release is still caught, but it costs more than in a rolling deploy, because the old
version is already stopped. When the new version fails its health check, the requests that waited
for it get an error, and so do new ones until OpsCrew has switched back to the previous version.
The switch back starts right away, and requests wait again while the previous version starts.

On a small server you can switch anyway: set `deploy.strategy: rolling` in `opscrew/plan.yaml` and
run `npx opscrew provision`. An app on SQLite always recreates, whatever the server. You can also set `recreate` on a larger server. `npx opscrew design` keeps
your choice while the server type stays the same. On a server you already have, it reads the
memory again each time, and below 1 GB it goes back to `recreate`. `npx opscrew status` shows the
strategy in use.

## An app that starts slowly

An app that migrates its database or loads a model at its first start can need more than a minute.
Give each new copy more time in `opscrew/plan.yaml`, from 60 to 900 seconds:

```yaml
deploy:
  healthTimeoutSeconds: 300
```

Then run `npx opscrew provision` and merge its pull request. A repository that declares its app in
[`opscrew/declared.yaml`](declared-app.md) sets the same as `app.healthTimeoutSeconds`. It holds wherever OpsCrew waits for a
new copy: a deploy, a rollback, a canary, a copy the [autoscaler](scaling.md) adds, a
[restore drill](snapshots.md#restore-drills), your Portainer and a Docker Swarm.

In a rolling deploy visitors notice nothing: the old copy serves until the new one is healthy. With
`deploy.strategy: recreate` the old copy has already stopped, so **visitors wait as long as the new
one takes**. kamal-proxy holds their requests for that time, but an edge in front of the app gives
up sooner: [Cloudflare](https://www.cloudflare.com/) shows an error after 100 seconds.

Only a target where OpsCrew starts containers takes it: a server, your computer or your Portainer.
On a hosting account, a site host, a managed cloud, a [mail server](mail-server.md) or a game that
runs without a container, the plan refuses it.

## In your Portainer

In a [Portainer](https://www.portainer.io/) you already run, Portainer itself redeploys the app's stack. Standalone [Docker](https://www.docker.com/) cannot
start the new copy before it stops the old one, so the app restarts in place. Caddy keeps running
through the redeploy and holds each request for up to 30 seconds until the new version answers, so
visitors see a short pause instead of an error. Only the app's own containers restart; the database,
the cache and Caddy stay up. OpsCrew says so at design and records `deploy.strategy: recreate`.

The deploy workflow waits until the site serves the new version and its health route answers. If
the new version does not answer in time, it writes the previous version back.

A [Docker Swarm](https://docs.docker.com/engine/swarm/) environment in Portainer gives true
rolling updates, with the new copy started before the old one stops and a rollback when it doesn't
become healthy (see [Docker Swarm](docker-swarm.md)).

## An app whose web process must never run twice (`app.single`)

Some web apps cannot safely run two copies of their web process at the same time — not even for a
few seconds during a rolling switch (for example, an app holding an exclusive lock on a file or
volume, running an in-process scheduler, or owning a single external session).

Set `app.single: true` in `opscrew/declared.yaml` or `opscrew/plan.yaml`. Only `true` is accepted;
leave the field out when two copies may briefly overlap.

- **Stop before start everywhere:** OpsCrew sets `deploy.strategy: recreate` on every server,
  Portainer, Docker Swarm and localhost, keeps it across re-designs and promotions, and renders
  `stop_grace_period` so the old container has time to finish stopping cleanly before the new one
  starts. On a server, kamal-proxy holds requests during the switch (visitors see a short pause); on
  a Google Cloud Compute Engine server there is no proxy holding requests, so visitors get an error
  for that moment. On a multi-node Docker Swarm, if the data node becomes unreachable and then
  returns, Swarm does not wait for the old task on a down node, so the returning node can briefly
  run both tasks at once (no stack setting prevents this; a single-node Swarm is not affected).
- **Its workers and scheduled jobs stop first:** such an app often upgrades its own files and
  tables when the new version starts, and the old version's jobs must not use them meanwhile. See
  [below](#workers-and-scheduled-jobs-of-such-an-app).
- **Overlapping features are refused:** `deploy.strategy: rolling`, `app.servers`,
  `scaling.loadBalancer`, `scaling.canary.enabled: true`, `scaling.autoscale`, `opscrew retarget`
  (except off a lost server), managed cloud computes that can start a second copy (ECS, Lambda,
  Lightsail, Container Apps, App Service, Cloud Run), hosting accounts and site hosts are all
  refused with a plain message. An app without a web process (`app.healthCheck`) also refuses
  `app.single` because its container never runs twice anyway.
- **What stays allowed and why:**
  - **Restore drills (`opscrew restore --drill`):** a drill starts against a restored snapshot copy
    on an isolated network with no outside access and no production volumes or database, so it never
    touches production state or locks.
  - **Preview environments:** each pull request runs in its own separate environment with its own
    database and volumes, isolated from production.
  - **The release command (`app.releaseCommand`):** runs as a short-lived one-off container for
    migrations or setup before the switch, not as a second copy of the web process serving traffic.

### Workers and scheduled jobs of such an app

On a server, on this computer and on an app's own server at AWS, Azure or Google Cloud, a deploy of
an app with `app.single: true` goes in this order:

1. The release command runs, while the old version still serves and its jobs still run.
2. The workers and the scheduled jobs stop. Each has its usual time to finish a job
   (`stopGraceSeconds`); one that needs longer is ended, as in any deploy.
3. The new version of the web process replaces the old one.
4. Once it answers its health check, the workers and scheduled jobs start on the new version, and
   must keep running for 30 seconds.

When step 3 or 4 fails, or the run is cancelled, what happens depends on where the deploy runs. In
each case only the workers and scheduled jobs that ran before start again:

- **GitHub, Forgejo, Gitea, GitLab, Bitbucket, Azure Pipelines, previews and this computer:** the
  run's rollback step (an `after_script` on GitLab, `after-script` on Bitbucket, and a
  `or(failed(), canceled())` step on Azure Pipelines) brings the old version's web process back
  first, then its workers and scheduled jobs, when the switch fails, when the job is cancelled
  (GitLab and Azure Pipelines), or when the SSH connection drops and comes back. If the CI host ends
  the job before rollback can run (for example, a manual stop on Bitbucket Pipelines or a Force
  Cancel on GitLab), the next deploy puts the app and its jobs right; to restore the previous
  version by hand right away, start the host's rollback pipeline with the digest of the image tagged
  `opscrew-<env>` (the last one that deployed cleanly), or connect to the server (see
  `opscrew/RUNBOOK.md`) and restore `/srv/apps/<app>/.env.previous` (see
  [When a deploy fails](when-a-deploy-fails.md)).
- **The app's own server at Azure or Google Cloud:** the program that deploys there brings the old
  version back itself, the web process first, and the job says so when a part of it doesn't start. A
  run that is cancelled from step 2 on goes on to its end on the server.

`opscrew rollback` and `opscrew promote` go in the same order.

- **The release command runs beside the old version.** Its web process serves until step 3, so a
  migration there must fit the old version anyway, and stopping only the jobs would not change that.
  It would also leave you without jobs for as long as the command runs. Leave a change that nothing
  may see half done to the new version's own start.
- **When the server restarts, or can't be reached, between steps 2 and 4,** the workers and scheduled
  jobs can stay stopped: Docker doesn't start again what was stopped on purpose. Where the run has a
  rollback step, that starts them when it reaches the server. Otherwise run the deploy again: it
  starts them.
- **`opscrew restore` starts the web process and the jobs together,** on the version that ran. With
  a snapshot from an older version of the app, the web process upgrades the restored files and
  tables while the jobs already use them. Before such a restore, stop each worker and the scheduled
  jobs with `opscrew stop --service <name>` (`cron` for the scheduled jobs): the restore starts only
  those that ran. Start them with `opscrew start --service <name>` once the app has upgraded itself.
  A worker in `scaling.workerAutoscale` can't be stopped alone, since the autoscaler would start it
  again: take it out of there and run `opscrew provision` first.
- **In a Portainer (standalone Docker),** Docker Compose stops the old web process, workers and jobs
  before it starts anything new, the release command included. The new workers and jobs then start
  together with the new web process and don't wait for its health check. If a job must not run while
  the app upgrades itself, let the job check for that and end.
- **On a Docker Swarm,** each service is updated on its own and Swarm keeps no order between them, so
  an old worker can still run while the new web process starts. Before a version that upgrades its
  data, turn the workers and jobs off (`enabled: false`) in a deploy of their own, and on again after
  it.
- **A worker's copies on other servers** (`processes.workers[].servers`) are replaced only after the
  app's server, so their old version runs until then. Run the worker on the app's server alone if it
  uses what the app upgrades.

## When the connection to the server is lost

A deploy runs on your server over SSH, and so do a restore, `opscrew maintenance` and moving data into
or out of encryption. If that connection is lost, or the job is cancelled:

- **Before the switch begins,** a deploy ends and the running version stays as it is. The job's log
  has the line "The switch begins" at that point.
- **From then on,** the server finishes the switch by itself, so the app never stays stopped half way.
  The run's rollback step may then bring the old version back.
- **A restore, a move into or out of encryption, or a maintenance step** goes on to its end on the server.
  OpsCrew couldn't see the result, so run the command again: it says where things stand.
