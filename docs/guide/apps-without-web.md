# Apps without a web process

OpsCrew can deploy apps that do not serve HTTP — such as chat bots, queue workers, stream
consumers, pollers, or background daemons — without setting up a domain, reverse proxy, or HTTP
health check.

Instead of `app.port` and `app.healthPath`, the plan sets `app.healthCheck`.

## Choosing a health check

OpsCrew supports two health checks for apps without a web process:

- **`kind: process`** — checks that the `app` container starts and keeps running for 30 seconds
  without restarting. Docker's own health check is disabled (`disable: true`). Best when the
  process exits on fatal errors.
- **`kind: command`** — runs a one-line command inside the container on Docker's health-check
  schedule (every 30 s, 10 s timeout, 3 retries, 2 s start interval, and a 60 s start period by
  default). Set optional `startPeriodSeconds` (`0`–`900`, whole seconds) for containers that need
  longer to warm up before failed checks count (for example downloading game-server files or
  generating a world on first boot). During a deploy, OpsCrew waits
  `startPeriodSeconds + 90` seconds (the start period plus `interval × retries`) for Docker to
  report `healthy` and then verifies the container stays running for 30 seconds without restarting.

> **Never put secrets in `app.healthCheck.command`.** The command is written into `compose.yaml`
> and committed in git. Read any token or password from environment variables inside the container
> instead.

### In `opscrew/declared.yaml`

Declare `app.healthCheck` in [`opscrew/declared.yaml`](declared-app.md) (never alongside
`app.port`, `app.healthPath`, or `app.maxBodyMb`):

```yaml
schemaVersion: 1
app:
  healthCheck:
    kind: process
```

Or with a custom command check:

```yaml
schemaVersion: 1
app:
  healthCheck:
    kind: command
    command: python -m bot.health
```

When `opscrew analyze` detects a worker-only repository (`appKind: worker`), `opscrew design`
proposes `app.healthCheck: { kind: process }` automatically. If the repository also serves HTTP,
set `app.port` in `opscrew/declared.yaml` to override worker detection.

### In `opscrew/plan.yaml`

A plan for an app without a web process sets `app.healthCheck`, omits `app.port` and
`app.healthPath`, uses `deploy.strategy: recreate`, sets `app.build.probe: none`, and leaves DNS
off:

```yaml
app:
  name: bot
  healthCheck:
    kind: process
  build:
    builder: generated-dockerfile
    probe: none
deploy:
  strategy: recreate
  reason: "the app has no web process, so a new version starts once the old one stopped: two copies would both run its work"
dns:
  provider: none
  proxied: false
```

For a command check, replace `healthCheck` with:

```yaml
  healthCheck:
    kind: command
    command: python -m bot.health
    # Optional: 0–900 seconds before failed checks count (default 60).
    startPeriodSeconds: 300
```

## Supported targets

Apps without a web process run on:

- **a server OpsCrew creates** on any supported cloud server provider, or
- **a server you already have** that is reachable directly over SSH (not behind a tunnel or at
  home).

Other targets — this computer, a container manager you already run, home servers, tunnel-only
servers, hosting accounts, server-less hosting, and managed clouds — are not offered because they
exist to serve web traffic or require an HTTP endpoint. `opscrew interview` omits them and skips
the domain and DNS questions; `opscrew design` refuses them plainly without writing a plan.

## What is left out, and why

Because there is no HTTP process to route traffic to:

- **No domain, edge proxy, or `kamal-proxy`:** `dns.provider` stays `none` (`domain` and `www`
  cannot be set), no `PORT` environment variable is injected, no shared edge Compose file or site
  config is rendered, and `opscrew dns` refuses cleanly.
- **`deploy.strategy: recreate`:** the old container stops before the new one starts so two copies
  of the bot or worker do not process the same messages or jobs at the same time.
- **No multi-server app scaling, HTTP protection, or preview environments:** `app.servers`,
  `scaling`, `security.basicAuth`, `security.cloudflareAccess`, and `environment.previews` are
  refused. Backing services, workers, cron jobs (using `command`, not HTTP `route`), snapshots,
  monitoring, and split service placement still work as usual.
- **`opscrew retarget` is refused:** moving a no-web app between servers with `opscrew retarget`
  is not supported yet.

## A bot with many connections

A bot that keeps many connections open, or opens new ones all the time, can run out of open files or
of ports for them. `npx opscrew advise` looks at both and proposes more for the bot's container when
it uses over 75% of either ([Tuning a server](tuning.md#the-settings-of-one-container)).

## Deploys, rollbacks, `verify`, and `status`

- **Deploy and rollback:** the deploy workflow skips the HTTP health and edge checks. On the
  server, the start script brings up `app` and checks either `healthy` + 30 s stability
  (`kind: command`) or 30 s stability (`kind: process`). If a check fails, OpsCrew saves the last
  500 log lines for `npx opscrew logs --failed`, removes the failed container, and automatically
  rolls back to the previous image (see [When a deploy fails](when-a-deploy-fails.md#an-app-without-a-web-process)).
- **On [your own Docker Swarm](docker-swarm.md)** `npx opscrew provision` asks for the same: a healthy
  container for `kind: command`, and for both the same container for 30 seconds. Docker first runs
  the command there after 30 seconds, not after 2. When a new version fails, Swarm stops it and
  starts the version before again, and `provision` says so.
- **Switching from web to no-web:** if the same app previously ran as a web app on the server, the
  first no-web deploy removes its old site file from the shared edge, reloads the edge, and drops
  its route from `kamal-proxy` after the new container passes its check.
- **`npx opscrew verify`:** skips the HTTP, DNS, TLS, and header checks ("Skipped: the app has no
  web process."), runs `The app's process runs` over SSH (`docker inspect`), keeps
  the deploy-run, server, and monitoring checks, writes `opscrew/RUNBOOK.md` without a URL, and
  records `deployment.firstDeployAt` with no `deployment.url`.
- **`npx opscrew status`:** lists `app` as `The app's process`, expects no `app-proxy`, and shows
  Docker's health status (`healthy`, `starting`, or `unhealthy`) when `kind: command` is set.
