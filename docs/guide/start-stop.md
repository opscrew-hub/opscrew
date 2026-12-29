# Starting, stopping and restarting your app

When you need to take an environment offline for maintenance, pause a staging server without
deleting its data, or bounce a stuck worker without running a new deploy, use `opscrew start`,
`opscrew stop` and `opscrew restart`. To close an app for a while and show its visitors a page
instead, see [Closing your app for maintenance](maintenance.md).

```bash
npx opscrew stop                                # stop the whole app, keeping every volume
npx opscrew start                               # start the stopped app again
npx opscrew restart                             # stop and start the deployed containers

npx opscrew stop --env staging                  # target another environment
npx opscrew restart --app admin --env prod      # target another app in the same repository
npx opscrew restart --service worker            # restart one stateless service only
npx opscrew stop --service worker               # stop one stateless service only
npx opscrew start --service worker              # start one stopped service
```

Like every OpsCrew command, `--app <key>` chooses [another app](several-apps.md) and `--env <name>`
chooses [another environment](environments.md).

## What each command does

- **`opscrew stop`** stops the app's containers in order — the web process, workers, cron jobs and
  other stateless services first, then data services cleanly with a 120-second timeout — while
  leaving every data volume and file untouched. On a whole-app stop on a server, it writes a
  `.stopped` marker in the app's folder so OpsCrew's other parts know the stop was on purpose.
  Shared infrastructure on the server (the reverse proxy, OpsCrew's read-only server agent and any
  other apps sharing the server) keeps running.
- **`opscrew start`** starts the existing stopped containers in the reverse order — data services
  first, waiting until each is healthy, then the web process, workers and other stateless services —
  and removes `.stopped` on a whole-app start. Web and worker copies that the
  [autoscaler](scaling.md#bounded-autoscaling-version-1-kept-server-pool) had stopped stay off, for it
  to start when they are needed.
- **`opscrew restart`** stops and starts the currently deployed containers in place. On a whole-app
  restart it stops stateless services, stops data services cleanly, starts data services first and
  waits for them, then starts stateless services again.

### Doing the same with `docker compose` without OpsCrew

Everything OpsCrew runs is standard Docker Compose in the app's folder on the server
(`/srv/apps/<app>`):

```bash
# Stop stateless services, then data services cleanly (volumes stay untouched)
docker compose stop app worker
docker compose stop -t 120 db

# Start data services first and wait until healthy, then the rest
docker compose start --wait --wait-timeout 300 db
docker compose start app worker

# Restart one stateless service without recreating it
docker compose restart --no-deps worker
```

Using `opscrew stop` instead of running `docker compose stop` directly on the server has one extra
effect: it writes `.stopped` so OpsCrew's controllers, status view, uptime alerts, scheduled check
and scheduled snapshots all recognize that you stopped the app on purpose.

## Approval and running in GitHub Actions

Every `start`, `stop` and `restart` prints a plan first — listing the environment, target,
servers and current containers (their IDs, services, states, start times and images) — together
with a single-use SHA-256 plan hash.

- **Single-use hash:** the hash binds to the current containers (their IDs, services, states, start
  times and image IDs, or on Portainer the stack ID and status). Once the action runs, or if a
  deploy or container change happens before you approve, the hash no longer matches and OpsCrew
  refuses to apply it.
- **Typed confirmation for `stop`:** stopping an app or service takes traffic or work offline, so in
  a terminal OpsCrew asks you to type the app's name (`opscrew stop` only; `start` and `restart`
  need only the plan approval).
- **Two runs in GitHub Actions:** for automated or dashboard-driven runs
  ([Running OpsCrew in GitHub Actions](actions-runs.md)), run a plan first with `--plan-only` and
  then apply with `--approve <hash>` (and `--confirm <app>` for `stop`):

```bash
# 1. Plan run: mutates nothing, writes the plan hash into report.json
npx opscrew --report opscrew-report.json stop --env staging --plan-only

# 2. Apply run: verifies the live state still matches the hash, then stops the app
npx opscrew --report opscrew-report.json stop --env staging --approve <plan-hash> --confirm shop-staging
```

For `start` and `restart`, omit `--confirm`:

```bash
npx opscrew --report opscrew-report.json start --env staging --plan-only
npx opscrew --report opscrew-report.json start --env staging --approve <plan-hash>
```

## Where it works, and where it doesn't

`opscrew start`, `stop` and `restart` work on every Compose-backed target and on the three big clouds:

- A server OpsCrew created at a cloud server provider (single server, [split
  placement](split-placement.md), or [scaled copy servers](scaling.md));
- [A server you already have](own-server.md) without Docker Swarm, [a computer at home](home-hosting.md), or
  [a second app sharing another app's server](shared-server.md);
- [Your own computer (`localhost`)](localhost.md);
- [Standalone Docker Compose on Portainer](portainer-target.md) (whole-app `start`, `stop` and
  `restart`; `--service` is not offered on Portainer because Portainer's stack API acts on the
  whole stack);
- [AWS](aws.md), [Azure](azure.md) and [Google Cloud](gcp.md), for the whole app: see
  [below](#on-aws-azure-and-google-cloud).

On the other targets, OpsCrew refuses before changing anything
and tells you what to use instead:

| Target | Why it is refused | What to do instead |
|---|---|---|
| [Docker Swarm in Portainer](docker-swarm.md) | Portainer's stack stop/start API is for standalone Compose stacks, not Swarm services. | Stop or start the stack in Portainer (`Stacks -> <app>`), or scale its services there. |
| [Your own Docker Swarm](docker-swarm.md) over SSH | It has services, not a Compose stack. | On the manager, scale the app's services with `docker service scale` (0 stops them), or restart them with `docker service update --force`. The refusal names the whole command. |
| [Hosting accounts](hosting-accounts.md) (cPanel, Plesk, DirectAdmin, SFTP) | OpsCrew uploads releases and does not own the host's process manager. | Use your hosting panel's own controls for the app. |
| [Cloudflare Workers / Pages](cloudflare-hosting.md) | A serverless site has no long-running process to stop. | Remove its custom domain or route in Cloudflare's dashboard to take it offline. |
| [GitHub Pages](github-pages.md) | A static Pages site has no server process to stop. | Unpublish the site in the repository's **Settings -> Pages**. |

## On AWS, Azure and Google Cloud

The three commands act on the whole app: its web process, its [workers and scheduled
jobs](workers-and-cron.md) together. `--service` is refused there. Each plan lists every part with
its state, and works once.

- **`stop`** first turns off the scheduled jobs' times and ends the runs under way, then stops the web
  process and the workers.
- **`start`** gives the app back as `opscrew/plan.yaml` has it, in the version that was deployed last,
  then turns the jobs' times on and waits up to 5 minutes for the app to answer.
- **`restart`** does both, so the app doesn't answer in between.

| Where the app runs | How it is stopped | What you still pay for it |
|---|---|---|
| Amazon ECS | No copies run, and autoscaling is suspended | On EC2, the cluster's instances |
| AWS Lambda | The function may run 0 at a time | Nothing for running |
| Amazon Lightsail | The container service is disabled | The same as when it runs |
| Azure Container Apps | The app and its workers are stopped, its jobs suspended | Nothing for running |
| Azure App Service | The app is stopped | The App Service plan |
| Google Cloud Run | The service and the workers have 0 copies, the jobs' schedules are paused | Nothing for running |
| Azure VM, Compute Engine | The whole server is stopped, with everything on it | The disk and the address |

The data, the settings and the address stay. A database, a cache or a load balancer that the cloud
runs for the app goes on and costs the same.

There is no `.stopped` marker: the app counts as stopped when the cloud says that nothing of it is on,
also when you stopped it in the cloud's console. While it is stopped:

- `opscrew status` says so and names `opscrew start`.
- `opscrew provision` leaves it stopped, and says so in its approval. A plan made before a stop or a
  start is refused after it: make a new one. A plan that would start some of the app is refused too:
  a change of the autoscaling on Amazon ECS, or a new worker or job on Azure. Run `opscrew start`
  first, then `provision`, and stop the app again if you want.
- A deploy ends with an error and deploys nothing. After `opscrew start`, run the workflow again. On
  Lightsail the new version is sent, and runs once you start the app.

When a `stop` is cut off while a job's run is still under way, run it again: it asks once more, and ends
that run. It also gives back an Azure VM that was shut down from inside, which Azure bills as if it ran.

`start` and `restart` are refused while a database restore is unfinished.

## Data services

OpsCrew treats a service as a **data service** when it holds durable state:

- Every enabled catalog database, queue, broker, search engine or object store — **except** Valkey,
  Redis and Dragonfly running in cache mode (which are stateless; in `queue` mode they count as
  data services);
- Any PostgreSQL standby (which follows its primary);
- Any enabled [companion service](companions.md) that mounts one or more `storage.volumes`.

The web process (`app`), workers, `cron`, PgBouncer poolers, companions without mounted volumes,
and the game-server action agent are treated as stateless.

- **No single-service stop or restart of a data service:** `opscrew stop --service db` and
  `opscrew restart --service db` are refused. Stopping a database or queue while the web app and
  workers are still writing to it risks errors and partial writes. Stop or restart the whole app
  instead, so stateless services stop first and the data service shuts down cleanly.
- **Starting one data service is allowed:** `opscrew start --service db` works, so you can bring a
  stopped database back up by itself when needed.
- **Ordering and volumes:** on a whole-app `stop`, stateless services stop before data services
  (which get a 120-second graceful stop timeout). On a whole-app `start`, data services start first
  and OpsCrew waits until they are healthy before starting the web app and workers. Every named
  volume and bind-mounted data directory is kept untouched; `opscrew stop` never runs
  `docker compose down -v`.

## The `.stopped` marker and what changes while stopped

When you stop the whole app on a server with `opscrew stop`, OpsCrew writes `/srv/apps/<app>/.stopped`
with the UTC timestamp (`stoppedAt`) and run ID (`runId`). Stopping a single service with
`--service` does **not** write `.stopped`, because the rest of the app is still running.

While `.stopped` is present:

- **Autoscaling and crash-loop controllers** stay silent: neither tries to scale up, restart
  containers or trigger a crash-loop rollback while the app is stopped on purpose.
- **`opscrew status`** shows a plain stopped line — `The app: stopped (since <time>) on <servers>.
  Start it with \`opscrew start...\`.` — and notes that a failing HTTPS check is expected rather
  than a fault. On standalone Portainer, when Portainer reports the stack as stopped, `opscrew
  status` shows `stopped (Portainer reports the stack stopped)`. `--json` has it too:
  [below](#in-status---json).
- **Uptime alerts (Cloudflare Worker)** record the app as `stopped` instead of alerting `down`.
  Because the Worker probes your URL on its own timer while the server sends status reports every
  few minutes, there is a small window where a probe can notice the stop before the server's report
  arrives. In that rare race, the Worker posts one `down` message and then a single correction
  noting that the app was stopped on purpose as soon as the report arrives with a `stoppedAt` time
  before the failure. When the app starts again, it clears the stopped state.
- **The scheduled check (`opscrew-check.yml`)** sees `.stopped` through the server's read-only
  check key (including for additional environments sharing the same server), logs that the app is
  stopped on purpose (since `<time>`), skips the HTTPS health probe and opens no down issue. On
  self-hosted / own-runner checks where the GitHub-hosted HTTPS job cannot reach the server over
  SSH, pause the check (`opscrew check pause`) or rely on the Cloudflare uptime Worker's server
  reports instead.
- **Scheduled snapshots** write `skipped: the app is stopped` to `.snapshots/scheduled.log`, take
  no snapshot and exit cleanly without triggering a snapshot-failed alert in the scheduled check or
  uptime Worker.

### In `status --json`

While the app is stopped on purpose, `opscrew status --json` (and the `opscrew_status` tool) has:

```json
{ "stopped": { "since": "2026-12-24T10:00:00Z", "servers": ["app"] } }
```

- `since` is when `opscrew stop` ran, in UTC. In a Portainer OpsCrew has no time of it, so it is left out there.
- `servers` lists the servers with the mark. In a Portainer and on your own computer that is `app`.
- `stopped` is left out for an app that isn't stopped on purpose.

Only `opscrew stop` counts as on purpose. A database promotion and a
[move to another Cloudflare account](cloudflare-move.md) leave a `.stopped` marker too, so that nothing
else starts the app meanwhile. `stopped` is left out then, and `opscrew status` says what holds the app
and how to end it. Don't run `opscrew start` during such a move: the app would run on the old account's
settings. A marker that OpsCrew can't tell the origin of gets a line that says so.

What the containers say wins over the marker. `stopped` is left out, and `opscrew status` says what
it found instead, when:

- a web copy, a worker or cron runs on any server: `opscrew start --service` started that part alone,
  which leaves the marker, somebody started it with Docker, or `opscrew stop` or `start` ended on its
  way. A container that is paused or keeps restarting counts as running;
- a copy may still run on a [server made on demand](scaling.md): the autoscaler lets that server go
  within minutes, and `stopped` appears then;
- the app ran again after the stop and is down now: it crashed, was stopped by hand, or an
  `opscrew start` failed on its way;
- the containers, or the record of the servers made on demand, can't be read;
- the marker is missing on the app's own server.

The line names the command that puts it right. A database that runs alone changes
nothing, since the app is still down.

### What takes the marker away

| What happens | The marker |
|---|---|
| `opscrew start`, `opscrew restart` of the whole app | Goes on each server once its containers run. |
| A deploy, `opscrew rollback`, `opscrew promote` | Goes before the new version starts. If the deploy then fails, the app is down because of that, not on purpose. |
| `opscrew restore` | Goes once the restore starts the app, as its approval says. The marker of a promotion or a move stays. |
| `opscrew maintenance off` | Goes before the web copies start, if a stop had left one. |
| `opscrew stop` that fails on a server | Isn't written there, so the app doesn't count as stopped by it. |
| `docker compose start` by hand, a restart of the server | Stays. The containers win, as above. |

In a Portainer there is no marker: the stack itself is stopped or active, and starting it, a
`provision`, or a restore that starts it ends that state. It also reads as stopped when somebody
stopped the stack in Portainer.

If `.stopped` is corrupted or unreadable, OpsCrew treats the marker as invalid without printing its
raw contents and warns you in `opscrew status`.

> **Existing servers:** on an environment provisioned before these updates, the marker-aware
> controllers (v2), `uptime-report.sh` (v3) and the updated read-only check key take effect only
> after the next `opscrew provision`.

## Deploys start a stopped app (except canary rollouts and pushed deploys on Portainer)

Normal deploys wake a stopped app:

- On a server, the deploy script wakes stopped data services (leaving cache services and
  PostgreSQL standbys to their own rules), removes `.stopped`, and starts the new release. This
  applies to normal branch pushes as well as `opscrew provision`, `opscrew values set --redeploy`
  (immediately, or when its pull or merge request merges), `opscrew rollback` and `opscrew promote`.
- **Exception — canary rollouts:** starting a canary rollout (`mode: canary`) while the app is
  stopped is refused before any server is changed. Run `opscrew start` first before starting a
  canary rollout.
- **Exception — Portainer:** a pushed deploy to [Portainer](portainer-target.md) triggers
  Portainer's stack webhook, which updates a running stack's image but does **not** start a stack
  that Portainer has stopped. If your Portainer stack was stopped with `opscrew stop`, run
  `opscrew start` first before pushing a deploy (if you forget, the deploy job's health-check
  failure reminds you to run `opscrew start` first).

## Restart versus deploy, and Portainer's restart

`opscrew restart` is **not** a deploy:

- On a server, `opscrew restart` runs `docker compose stop` and `docker compose start` on the
  existing containers. It does **not** re-read `compose.yaml`, pull a newer image, apply changed
  environment variables, or run a release command. To apply new code, plan edits or changed values,
  run a deploy (`git push`, `opscrew values set --redeploy` — merging its pull or merge request if
  one is opened or open — or `opscrew provision`).
- On standalone **Portainer**, Portainer's stack stop/start API removes and re-creates the stack's
  containers from the Compose definition already stored in Portainer (preserving every volume). It
  still does not push new files from your repository or rebuild your app's image. While a failed
  restore's data is still partly changed, `restart` is refused and names the command that puts it
  back; `start` of a stopped stack starts only its databases, for that restore (see
  [When a restore fails](snapshots.md#when-a-restore-fails)). When a proxy in front of Portainer
  gives up before Portainer is done, OpsCrew watches the stack's status instead, for up to 10
  minutes.

## Server reboots keep a stopped app stopped

OpsCrew sets `restart: unless-stopped` on the app's containers. When you stop an app with
`opscrew stop`, Docker records that the containers were stopped manually, so rebooting the server —
whether through `opscrew reboot` or from your provider's console — does **not** start them again.

When `.stopped` is present, `opscrew reboot` also reads it during planning:

- Its approval plan states that the app is stopped (since `<time>`) and stays stopped after the
  reboot.
- After the server powers back on, `opscrew reboot` skips waiting for the app's HTTP health check.

When you are ready for the app to serve again, run `opscrew start`.
