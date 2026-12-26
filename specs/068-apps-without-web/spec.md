# Feature Specification: Apps without a web process

**Feature Branch**: `068-apps-without-web`

**Created**: 2026-12-04

**Status**: Ready (the founder's roadmap entry of 2026-12-03; the design is the lead's, decided 2026-12-04)

**Input**: `specs/roadmap.md`, "068 Apps without a web process". Facts and decisions:
[research.md](research.md). Depends on 066 (`DeclaredAppSchema` is on `main`; its wiring in
analyse, interview and design is PR #140).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A chat bot runs on a server with no domain (Priority: P1)

A user has a chat bot: a long-running process that calls a chat platform's API and serves nothing
over HTTP. They write `opscrew/declared.yaml` with `app.healthCheck: { kind: process }`, or set it
in `opscrew/plan.yaml`, and choose a server OpsCrew creates or their own server. The deploy builds
the image, starts the bot, checks that it keeps running and rolls back when it doesn't. Nothing
asks for a domain, and no edge, site or DNS record is created.

**Why this priority**: it is the feature, and the control-plane team's bot module is built against
it.

**Independent Test**: with a fixture plan that has `healthCheck: { kind: process }` and no
`port`, the rendered Compose file has `app` without `PORT`, `app-proxy` or an edge network; the
runtime files have no site; the start script starts `app` the way it starts a worker and checks it
for 30 seconds; the workflow has no HTTP health step.

**Acceptance Scenarios**:

1. **Given** a plan with `app.healthCheck: { kind: process }`, no `app.port` and
   `dns.provider: none`, **When** the deploy runs and the bot keeps running, **Then** the start
   step passes and the run has no step that requests a URL.
2. **Given** the same plan, **When** the new version exits or restarts within 30 seconds of its
   start, **Then** the deploy fails with "The app container did not keep running for 30 seconds
   after it started with the new version…", keeps its last lines, and the previous version runs
   again.
3. **Given** a plan with `app.healthCheck: { kind: command, command: "python -m bot.health" }`,
   **When** the command exits 0 within the start period, **Then** the deploy passes; **When** it
   doesn't, **Then** the deploy fails naming the command and the previous version runs again.
4. **Given** a deployed web app whose plan changes to no web process, **When** the deploy runs,
   **Then** the app's site leaves the server's shared edge and another app's site on that server
   keeps serving.

### User Story 2 - verify and status show the process, not a site (Priority: P1)

After the deploy, `opscrew verify` checks that the app's container runs (and, with a command
check, is healthy) and that the last deploy run passed. The site checks are skipped with one
reason. `opscrew status` lists "the app's process" and doesn't report a missing proxy.

**Independent Test**: with a fake shell, verify passes for a running container, fails for an
exited or restarting one, warns when it restarted since the deploy, and fails for an unhealthy one
with a command check; status's component lines for such a plan.

### User Story 3 - A plan that can't run is refused with what to do (Priority: P1)

A plan with no web process on a target that can't run it (the user's Portainer, this computer, a
hosting account, a server-less or managed-cloud target, a server at home or behind a tunnel), or
with a domain, web copies, scaling or previews, is refused when it is read. The message names the
field and what to change.

**Independent Test**: each refusal of FR-6803 gives its message for a fixture plan.

### User Story 4 - Design proposes it for a detected worker (Priority: P2)

Analyse finds a repository with a job library and no web framework (`appKind: worker`). Design
writes a plan without a web process, with the process check, instead of inventing port 3000.

**Independent Test**: design on a fixture repository with only Celery gives `healthCheck:
{ kind: process }`, no port, `dns.provider: none` and `deploy.strategy: recreate`.

### Edge Cases

- **Workers and cron beside the bot:** they run as today, started after `app`, with the same
  30-second check.
- **Services (a database, a queue):** as today. A snapshot before the release and the database
  rollback stop and start the app as today; they hold no requests, since there are none.
- **The image's own `HEALTHCHECK`:** with the process check it is turned off
  (`healthcheck: disable`), so a probe of a port the bot doesn't open never reports it unhealthy.
  With the command check, the command replaces it.
- **A server shared with another app (030):** this app adds nothing to the shared edge and leaves
  the other app's site alone.
- **A restore drill:** with the command check the drill waits for Docker's health; with the process
  check it requires the app to still run, as for an image without a probe today.
- **The scheduled check:** it fetches no URL and still checks the server's disk, certificates and
  snapshots.
- **The firewall:** ports 80 and 443 stay as the server's module opens them (067 decides closing
  them).
- **`opscrew dns` or `opscrew retarget`:** refused with a plain message.
- **No `healthCheck` and no `port`:** refused, saying to set one of them.

## Requirements *(mandatory)*

- **FR-6801**: The plan's `app` gets `healthCheck` (optional): `{ kind: "process" }` or
  `{ kind: "command", command }`, `command` a `CommandLineSchema` string, or (#650)
  `{ kind: "linuxgsm", installSeconds? }` (300 to 5400, default 1800) for a game in LinuxGSM's
  image, built from the user's own Dockerfile. `app.port` and `app.healthPath` become optional, and the plan's transform fills `healthPath: /health` when
  `port` is set.
- **FR-6802**: Exactly one of `app.port` and `app.healthCheck` is set; `app.healthPath` only with
  `app.port`. A plan with neither or both is refused with the field and the fix.
- **FR-6803**: With `app.healthCheck`, the plan is refused unless: the target is a server OpsCrew
  creates, or the user's own server with `access: public` and no `home`; `dns.provider` is
  `none`, with no `domain`, no `edge` and `www` false; `deploy.strategy` is `recreate`; and it has
  no `app.servers`, no `scaling` and no `environment.previews`. Each refusal says what to do.
- **FR-6804**: `webProcessOf(plan)` returns the port and health route, or `undefined` for an app
  without a web process; `requireWebProcess(plan, what)` returns them or throws `INTERNAL`. Every
  reader of `app.port` and `app.healthPath` goes through one of them.
- **FR-6805**: `DeclaredAppSchema`'s `app` accepts `healthCheck`, and refuses it together with
  `port`, `healthPath` or `maxBodyMb`. `declared.schema.json` is regenerated.
- **FR-6806**: Without a web process, the Compose file's `app` has no `PORT`, no `app-proxy`, no
  `kamal-proxy-config` volume and no edge network. Its health check is `disable: true` for
  `process`, and the command (exec form for plain words, else the image's shell, through the
  Buildpacks launcher where it applies) for `command`. For `linuxgsm` it is OpsCrew's own read-only
  check of the game's tmux session, which prints `running`, `working`, `stopped` or `down`. The runtime files hold no site and no edge
  Compose file.
- **FR-6807**: The start script starts `app` with `docker compose up -d --no-deps --remove-orphans
  app` and checks it as it checks a worker (running, restart count unchanged, 30 seconds); with
  `command` it first waits for `healthy` within the deploy timeout. It installs no edge. The
  holds that pause the proxy hold nothing. A failure keeps the container's last lines and says
  which check failed; the workflow's rollback puts the previous version back the same way.
- **FR-6808**: When a server has the app's site from an earlier web deploy, the start script
  removes it from the shared edge under the edge's lock, reloads the edge and drops the app's
  route from the shared proxy.
- **FR-6809**: The deploy workflow (GitHub Actions, GitLab CI, Forgejo and Gitea Actions,
  Bitbucket Pipelines, Azure Pipelines) has no HTTP health step and no edge check for such an app,
  and its rollback still runs when the start step fails.
- **FR-6810**: `verify` skips the site checks with the reason "the app has no web process", adds
  the check "The app's process runs" over the deploy user's shell, keeps the deploy-run, server
  and monitoring checks, and commits no URL. For every kind it warns, instead of failing, about a
  container someone stopped, and fails when OpsCrew holds the app or its encrypted data is locked.
  With `linuxgsm` it also warns while LinuxGSM works on the game or after its `stop`, and fails when
  the game is down (#650).
- **FR-6811**: `status` names `app` "the app's process", expects no `app-proxy`, and with
  `command` or `linuxgsm` shows Docker's health status.
- **FR-6812**: The server operations that wait for the app (a service's move between servers,
  a standby's promotion) wait for its process check instead of its HTTP route. `opscrew
  retarget` and `opscrew dns` refuse such an app with a plain message.
- **FR-6813**: Design writes such a plan when the fragment or the previous plan has
  `healthCheck`, or detection says `appKind: worker`: no port, no health route, no `health-endpoint`
  or `port-config` code change, `dns.provider: none`, `deploy.strategy: recreate` with its reason,
  `app.build.probe: none`, and sizing without the edge. A later design keeps the user's
  `healthCheck`. The interview doesn't ask for a domain, its DNS or how the user's server is
  served, and offers only the targets of FR-6803.
- **FR-6814**: A guide page documents both checks, the targets, what is left out (domain, edge,
  previews, scaling) and the declared form, linked from the guide index; the plan file guide and
  "When a deploy fails" mention it.

## Success Criteria *(mandatory)*

- **SC-6801**: Every existing snapshot and plan fixture of a web app stays byte for byte.
- **SC-6802**: A fixture plan without a web process renders, deploys (the start script in the
  Docker tests), fails and rolls back with each check kind.
- **SC-6803**: No generated file of such a plan names a domain, a site, kamal-proxy or `PORT`.
- **SC-6804**: Each refusal of FR-6802 and FR-6803 has a test with its message.

## Out of scope

A non-HTTP check for an app with a web process; this computer, the user's Portainer, home servers,
tunnels, hosting accounts, server-less and managed-cloud targets (research R8, L1); detecting chat
bot libraries; closing ports 80 and 443 (067); retargeting such an app; user-set check timings.
