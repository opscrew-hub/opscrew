# Feature Specification: Start, stop and restart an environment's app

**Feature Branch**: `lead/079-app-start-stop` (feature directory `specs/079-app-start-stop`)
**Created**: 2026-12-11
**Status**: Research done; specification, plan and tasks drafted for the lead's review
**Input**: the lead's decisions of 2026-12-11 (feature 079, for 0.2.15). Research:
[research.md](research.md); the decisions in [plan.md](plan.md) are binding once the lead approves
them.

## Why

A user can deploy, roll back, reboot a server and restore, but can't simply stop an environment's
app (a staging site nobody uses this month, a site under attack, a database that needs a quiet
moment), start it again, or restart it after a hang. Today they SSH in and run `docker compose`
themselves, which OpsCrew neither plans, approves nor records, and which the scaling controller,
the crash-loop rollback, the uptime check and `opscrew status` then read as an outage.

## Scope

**In:**
- `opscrew start`, `opscrew stop` and `opscrew restart`, top-level, for one environment's app or
  one of its services, through a plan approved by its SHA-256 hash.
- The same through 041's two runs in GitHub Actions (`operate` with `op` `start`, `stop` or
  `restart`), with `report.json`.
- Servers OpsCrew created, the user's own servers, home servers and `localhost` (from the CLI),
  through a new typed operation of the host adapter; a standalone Portainer through its stack API.
- The app's web copies on other servers and its services on extra servers, each server in order.
- The stopped marker, and what it changes: the scaling controller, the crash-loop rollback, the
  uptime check, `opscrew status` and every deploy.
- The guide page `docs/guide/start-stop.md`.

**Out:**
- Any other target: Docker Swarm in Portainer, hosting accounts, Cloudflare Workers or Pages,
  GitHub Pages and the managed clouds are refused before anything changes.
- Changing what runs: a restart never re-reads the Compose file, the image or the values (research
  R1). That stays the job of a deploy.
- A maintenance page while the app is stopped. The edge answers as it does for any app that isn't
  running.
- An MCP tool for these commands.
- A standing approval of any kind. Every start, stop and restart is approved by its plan's hash.
- Naming any dashboard or module: the hosted dashboard uses the commands through `operate` like any
  other caller.

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Stop and start an app from the terminal (Priority: P1)

**Why this priority**: it is the feature.

**Independent Test**: agents tests run the stop and start of a two-server app (web copy on a second
server, a database on an extra server) against a fake host shell, and read the commands, their
order, the marker and the audit.

**Acceptance Scenarios**:

1. **Given** a running app on a server OpsCrew created, **When** the user runs `opscrew stop --env
   staging`, **Then** OpsCrew shows a plan that lists each container it stops with its current
   state, its hash, and asks for the app's name to be typed; once typed, it stops the app and its
   stateless services, then its data services, writes the stopped marker, and says how to start it
   again.
2. **Given** that stopped app, **When** the user runs `opscrew start --env staging`, **Then** the plan
   lists each stopped container; once approved (yes or no, no typed name), OpsCrew starts the data
   services first, waits for them to be healthy, then the rest, removes the marker, and checks that
   the app answers.
3. **Given** a running app, **When** the user runs `opscrew restart`, **Then** OpsCrew stops it and
   starts it in the same orders, with one approval and no typed name.
4. **Given** an app with a web copy on a second server and Valkey on an extra server, **When** the
   user stops the whole app, **Then** OpsCrew stops the copy's server first, then the app's server,
   then the extra server; a start goes the other way.
5. **Given** a stopped app, **Then** every data volume is still there, untouched.

### User Story 2 - One service (Priority: P1)

**Acceptance Scenarios**:

1. **Given** a worker named `mailer`, **When** the user runs `opscrew restart --service mailer`,
   **Then** only `mailer` restarts, with no other service restarted (`--no-deps`), and no marker is
   written.
2. **Given** a PostgreSQL service `db`, **When** the user runs `opscrew stop --service db` or
   `opscrew restart --service db`, **Then** OpsCrew refuses before anything changes: "db keeps the
   app's data (PostgreSQL), so OpsCrew doesn't stop or restart it alone, nothing was changed: stop or
   restart the whole app instead."
3. **Given** `db` stopped, **When** the user runs `opscrew start --service db`, **Then** OpsCrew starts
   it.
4. **Given** `--service nope`, **Then** OpsCrew refuses: "nope is not a service of staging: its
   services are app, mailer, db and cache. Nothing was changed."
5. **Given** a one-service stop of `mailer`, **When** the user runs `opscrew status`, **Then** it shows
   `mailer` stopped and the app not stopped.

### User Story 3 - The same from GitHub Actions in two runs (Priority: P1)

**Why this priority**: the hosted dashboard uses these commands only through 041's `operate` job.

**Independent Test**: CLI tests with `OPSCREW_ACTIONS_RUN=1`, `--report` and fakes: run 1 with
`--plan-only`, run 2 with `--approve`, and the refusals.

**Acceptance Scenarios**:

1. **Given** `op` `stop`, **When** run 1 runs `opscrew stop --env prod --plan-only --report <file>`,
   **Then** nothing changes and `report.json` has `status: "needs-approval"`, one plan with its
   `planHash`, `needsConfirm: true` and `confirmPhrase` the app's name, and the containers in its
   details.
2. **When** run 2 runs `opscrew stop --env prod --approve <hash> --confirm <app name> --report <file>`
   and nothing changed in between, **Then** OpsCrew stops the app and `report.json` has `status:
   "ok"`, the change, and the next step (`opscrew start`).
3. **Given** a deploy between run 1 and run 2, **Then** run 2 changes nothing and `report.json` has
   `status: "failed"`, `failure.code` `PLAN_HASH_MISMATCH`, a plain reason and the next step (make a
   new plan).
4. **Given** run 2 after a successful run 2 with the same hash, **Then** it fails the same way: the
   containers' states changed, so the approval works once.
5. **Given** a `localhost` environment or a home server, **When** the command runs in Actions,
   **Then** it is refused before anything changes, as 041's local-only rule says.
6. **Given** `op` `start` or `restart`, **Then** the plan has `needsConfirm: false`, and run 2 needs
   only `--approve <hash>`.

### User Story 4 - Portainer (Priority: P2)

**Acceptance Scenarios**:

1. **Given** an app in the user's standalone Portainer, **When** the user runs `opscrew stop`, **Then**
   the plan names the stack and its containers and their states; once approved with the typed name,
   OpsCrew stops the stack through Portainer's API. Its volumes stay.
2. **Given** a stopped stack, **When** the user runs `opscrew start`, **Then** OpsCrew starts the stack
   and waits until Portainer reports it active.
3. **When** the user runs `opscrew restart`, **Then** OpsCrew stops the stack and starts it again.
4. **Given** `--service`, **Then** OpsCrew refuses: "Portainer starts and stops a whole stack, so
   --service is not available on Portainer, nothing was changed. Run the command without --service."
5. **Given** Docker Swarm in Portainer (`target.swarm`), **Then** every action is refused before
   anything changes.

### User Story 5 - The stopped marker keeps the rest of OpsCrew quiet (Priority: P1)

**Why this priority**: without it, a stop on purpose looks like an outage, and the controllers act
on it.

**Acceptance Scenarios**:

1. **Given** a whole-app stop, **Then** each server it stopped has the marker in the app's folder,
   with the time and the run's id.
2. **Given** the marker, **When** the scaling controller's or the crash-loop rollback's timer runs,
   **Then** it does nothing and records nothing but a skip.
3. **Given** the marker, **When** the user runs `opscrew status`, **Then** the app's line says
   "stopped (since <time>)" and how to start it.
4. **Given** the marker, **When** the uptime check's probe fails, **Then** it records "stopped on
   purpose" and posts that once, not a down message; when the app answers again, it posts that it
   runs again.
5. **Given** the marker, **When** the user starts or restarts the whole app, or any deploy runs (a
   push, `provision`, `values set --redeploy`, `rollback`, `promote`), **Then** the marker is gone
   and the app runs.

### Edge Cases

- **Nothing to do:** a start with every container running, or a stop with every container stopped
  and the marker in place, ends with `status: "ok"`, no plan, and a line saying so. A whole-app stop
  whose containers are already stopped but with no marker plans only the marker.
- **A container that is gone** (removed by hand): start refuses for that server with "the app's
  containers on <server> are gone: run `opscrew provision` or push a commit to deploy them again",
  before changing anything anywhere.
- **A deploy, a move, a restore hold or a credential rotation in progress:** refused before anything
  changes, naming it, as `opscrew reboot` and `opscrew snapshot` do.
- **A server that can't be reached** while making the plan: refused, naming the server, nothing
  changed. During the change: OpsCrew stops at that server, says which servers were changed and
  which weren't, and how to go on (run the same command again: a new plan covers what's left).
- **A server shared with another app** (030): only this app's project changes; the plan says the
  other apps keep running.
- **OpsCrew's own agents on the server:** the read-only server agent (040) and its proxy keep running
  during a stop. The game-server action agent (ADR 0043) stops and starts with the app, so it can't
  start the game while the app is stopped.
- **The autoscaler's parked copies** (058): a whole-app start starts on the copy servers only the
  copies the autoscaler last had active (`.controllers/active-copies`), so the pool keeps its size.
- **A one-service start or restart while the marker is there:** the marker stays; the app is still
  stopped on purpose until a whole-app start, restart or deploy.
- **Restart doesn't apply changes:** restarting brings back the containers the last deploy made, with
  its image and values (research R1). The command's description and the guide say to deploy for a
  change.
- **Portainer's restart** re-creates the stack's containers from the stack file Portainer stores
  (research R5), which is the last deployed one.
- **Portainer and a pushed deploy:** Portainer skips the redeploy of a stopped stack (research R6);
  see plan Q1.
- **`opscrew reboot` of a stopped app's server:** the containers stay stopped (research R4); see plan
  Q4.
- **Secrets:** no value, address or token appears in the plan, the audit, a message or
  `report.json`; container ids and image ids are not secret.

---

## Functional Requirements

- **FR-7901 (Commands):** `opscrew start`, `opscrew stop` and `opscrew restart`, top-level, each with
  `--env <name>`, `--app <key>`, `--service <name>`, `--plan-only`, `--approve <hash>` (repeatable,
  as reboot's) and the global `--report <path>`; `opscrew stop` also takes `--confirm <app name>`.
  Exit codes as `opscrew reboot`'s: 0 done (or `--plan-only`), 1 refused or not approved, 2 error.
- **FR-7902 (The plan):** lists, server by server in the order they change, each container that
  changes: its service, its id (first 12 characters), its current state and since when, and its
  image id (shortened). It says what the action does, that volumes stay (stop), that a restart
  applies no change (restart), and which other apps share the server.
- **FR-7903 (The hash):** the plan's hash is the SHA-256 of the canonical JSON of: the app, the
  environment, the target (provider, and Portainer's stack id), the action, the service selection
  (or the whole app), and for each server, each container's id, service, state, start time and image
  id. An approval works once: a start, stop, restart or deploy changes a container's id, state or
  start time, and so the hash.
- **FR-7904 (The approval):** a `remote-exec` request whose details end with the binding line and
  the plan hash, as reboot's. Stop has `confirmPhrase` the app's name, so `needsConfirm` is true;
  start and restart have none. In a terminal, the interactive approval asks (the typed name for
  stop). In a script, `--approve <hash>` grants it (with `--confirm <app name>` for stop); `--yes`
  never does.
- **FR-7905 (A changed app):** in a run with `--approve`, when no given hash matches the new plan's,
  OpsCrew stops before asking with `PLAN_HASH_MISMATCH`: "The app changed since that plan was made
  (a deploy, a start, a stop or a restart), so nothing was changed." and the hint to make a new plan.
  On the server, the operation checks the containers again under the deploy lock right before it
  acts, and stops with the same code when they differ.
- **FR-7906 (Where it runs):** servers OpsCrew created, the user's own servers and home servers
  (`own` with `target.home`), through the host adapter's new operation over the deploy login (with
  `sudo -n` where the own server's login needs it, as `status` does); `localhost` through the same
  operation run on this computer; a standalone Portainer through its stack API.
- **FR-7907 (Refused targets):** before anything changes, each with "<Starting|Stopping|Restarting>
  the app is not available on <target>, nothing was changed." and what to do instead: Docker Swarm in
  Portainer, a hosting account, Cloudflare Workers or Pages, GitHub Pages, AWS, Azure and Google
  Cloud. In GitHub Actions, `localhost` and home servers are refused by 041's existing rule.
- **FR-7908 (Service names):** `--service` must name one of the environment's planned Compose
  services (the web process, a worker, `cron`, a companion, a service, a pooler, a standby). The
  name is checked against the plan and the containers read, and only names from that list reach the
  server, as separate words of a fixed command. Input is never interpolated.
- **FR-7909 (Data services):** a data service is a service of `plan.services` (every catalog kind,
  except Valkey, Redis and Dragonfly in cache mode, which keep nothing on disk), a PostgreSQL
  standby, and a companion that mounts a `storage.volumes` entry. Stopping or restarting one alone is
  refused with the message in US2 2; starting one alone is allowed. A pooler, the web process,
  workers, cron and companions without volumes are stateless.
- **FR-7910 (Order):** a whole-app stop stops the stateless services, then the data services (with
  120 seconds to stop cleanly), server by server: copy servers, then the app's server, then extra
  servers. A start goes the other way: data services with `start --wait`, then the rest; extra
  servers, the app's server, then copy servers. A restart is a stop then a start, one approval. A
  one-service restart uses `restart --no-deps`.
- **FR-7911 (Volumes):** no action removes, recreates or changes a volume, a data folder or a
  container's settings. Start uses `docker compose start`, which only starts existing containers.
- **FR-7912 (The stopped marker):** a whole-app stop writes `.stopped` in the app's folder on each
  server it stopped, after its containers stopped: JSON with `stoppedAt` (UTC) and `runId`
  (`GITHUB_RUN_ID-GITHUB_RUN_ATTEMPT` in Actions, else a random id OpsCrew makes). A whole-app start
  or restart removes it on each server once its containers run. Every deploy removes it (FR-7913).
  A one-service action neither writes nor removes it. On Portainer, the stack's own stopped state
  is the marker.
- **FR-7913 (Deploys):** every deploy on a server (the deploy workflow's start script, on the app's
  server, copy servers and extra servers, including rollback and promote) starts a stopped app's data
  services before the release and its pre-release snapshot, removes the marker after taking the
  deploy lock and passing its refusals, and then deploys as usual. `opscrew provision` on Portainer
  already starts a stopped stack.
- **FR-7914 (Controllers):** while the marker is in the app's folder, the autoscaling controller and
  the crash-loop rollback (058, ADR 0042) skip their run, as they skip during a canary; the
  crash-loop rollback writes no pause marker and no action. Their scripts' versions go up, so the
  next approved `opscrew provision` installs them.
- **FR-7915 (Status):** `opscrew status` reads the marker over its existing read-only path and shows
  the app as "stopped (since <time>)" with `opscrew start<flags>` as the way back, instead of a
  failing site. On Portainer it shows "stopped (Portainer reports the stack stopped)". A one-service
  stop shows that service stopped, as today.
- **FR-7916 (The uptime check):** the server's uptime report (046) carries the marker as a status
  item. The Worker, while an environment's latest report says stopped, records a failing probe as
  `stopped` and posts "<app> (<env>) is stopped on purpose (since <time>)" once, never "down"; the
  first success after posts "<app> (<env>) runs again". A stopped report arriving after a down
  message posted for a failure that began after the stop posts one correction saying the down was
  the stop.
- **FR-7917 (Audit):** each plan, approval, server change and refusal is audited with ids only: the
  environment, the action, the services, the servers' names, the plan hash and the run id. No
  value, address or command output.
- **FR-7918 (report.json):** run 1 writes `needs-approval` with the plan; run 2 writes `ok` with the
  change and next steps, or `failed` with the error's code, a plain reason and next steps. Nothing
  secret, per 041.
- **FR-7919 (Guide):** `docs/guide/start-stop.md` explains the three commands, the targets and the
  refusals, data services, the order, the marker and what it changes, that a deploy starts a stopped
  app (and Portainer's exception), restart versus deploy, and the two runs in Actions;
  `docs/guide/index.md` links it under "Once your app runs"; `docs/guide/actions-runs.md` lists the
  three ops.

## Success Criteria

- **SC-7901:** for each target in FR-7907, each action is refused with its message and no fake
  records a call.
- **SC-7902:** a stop then a start of the test app runs, in the fake shell, exactly the commands of
  FR-7910 in that order, and no command contains a name that isn't in the plan.
- **SC-7903:** the hash test changes one field at a time (a container's id, state, start time,
  image, the action, the selection, the environment) and gets a different hash each time.
- **SC-7904:** run 2 after a fake deploy fails with `PLAN_HASH_MISMATCH` and the fakes record no
  change; run 2 twice with one hash changes once.
- **SC-7905:** `report.json` from every outcome parses with `RunReportSchema`, and a `fakeSecret`
  value placed in the app's `.env` appears in no report, audit line or message.
- **SC-7906:** the controllers' and the deploy script's tests show the skip and the marker's removal
  with the marker present, and no change with it absent.
- **SC-7907 (free):** on the lead's computer, `opscrew stop`, `start` and `restart` of an example app
  on `localhost`, with real Docker.

## Security & Trust Boundaries

- **Constitution I, as written:** every start, stop and restart is a plan approved by its SHA-256
  hash, the operation refuses a changed plan on the target itself, stop needs the typed name, and
  every change is audited. No standing approval, no amendment.
- **Typed adapter only:** the host adapter's new operation runs a fixed command with validated
  names; Portainer is reached only through its client. No ad-hoc shell.
- **Constitution IV:** no secret enters the plan, the audit, messages or `report.json`.
- **Nothing destroyed:** volumes, data folders and settings stay; Portainer's stop keeps named
  volumes (research R5).
