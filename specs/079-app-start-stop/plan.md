# Implementation Plan: 079 Start, stop and restart an environment's app

**Feature**: `specs/079-app-start-stop/`
**Date**: 2026-12-11
**Related**: [research.md](research.md) R1-R7; feature 041 (the two runs, `report.json`, the
local-only rule); `opscrew reboot` (#200, the closest precedent); feature 058 and ADR 0042 (the
scaling controller, the crash-loop rollback); feature 046 (the uptime check); feature 013, 018,
033 (the app's folders, extra servers, copy servers); feature 012 (Portainer).

## Summary

Three top-level commands, `opscrew start`, `stop` and `restart`, make a plan of the containers they
change, bound by a SHA-256 hash over each container's id, state, start time and image, and act only
after an approval of that hash (with the app's name typed for a stop). On servers they act through a
new typed operation of the host adapter that runs fixed `docker compose` commands in the app's
project, under the deploy lock, after checking the containers again. On a standalone Portainer they
use the stack API. A whole-app stop writes a stopped marker that every deploy, start and restart
removes, and that keeps the controllers, `status` and the uptime check from reading the stop as an
outage.

## Technical Context

- **Language/Version:** TypeScript strict ESM, Node.js `>=22.9`. POSIX `sh` on the servers.
- **Primary dependencies:** none new.
- **Testing:** Vitest, offline: a fake `RemoteExec` for the host operation, the fake Portainer
  client, the CLI's fake approvals and `--report`. The host operation's script also runs under
  `sh` against a stub `docker` (as `workflow/__fixtures__/sh.ts` does for other scripts).
- **Packages:**
  - `@opscrew/connector-ssh-host`: a new `app-control.ts` (the read and the action, the marker's
    name and schema); `autoscale.ts` and `crash-loop.ts` (skip while stopped); `uptime-report.ts`
    (the marker as a report item).
  - `@opscrew/agents`: a new `src/app-control/` (selection, data services, order, refusals, hash,
    approval, the server and Portainer runs); `status/` (the stopped line).
  - `@opscrew/iac-templates`: the deploy's start script (`workflow/switch.ts` and the copy and
    extra servers' scripts) removes the marker; the uptime Worker (`uptime/worker.mjs`, regenerated
    into `src/generated/uptime.ts`).
  - `@opscrew/connector-cloudflare`: `uptime.ts`, only if its schema of the Worker's states needs
    `stopped`.
  - `opscrew` (CLI): a new `commands/app-control.ts`, `approval.ts` (the predicate), `deps.ts`
    (injectable services), `commands/index.ts` (registration).
- **Guide pages:** `docs/guide/start-stop.md` (new), `docs/guide/index.md`,
  `docs/guide/actions-runs.md`.
- **Shared files** (AGENTS.md): **none**, if the lead accepts Q2 (the approval reuses `remote-exec`
  as reboot's does). No contract, plan-schema, registry, root configuration or lockfile change.
  `specs/041-actions-runs/contracts/report-schema.md` lists `operate`'s ops as examples; adding
  `start`, `stop` and `restart` there is the lead's edit (specs are lead-only).

## Constitution Check

- **I (safety gate):** every start, stop and restart is `plan -> checks -> approval -> apply`. The
  approval is bound to the plan's SHA-256 hash; the host operation refuses on the target itself when
  the containers differ from the plan (FR-7905), so a changed app can't be acted on with an old
  approval. Stop takes the site offline, so it needs the app's name typed (`confirmPhrase`), in a
  script `--confirm <app name>` with `--approve <hash>`. Non-interactive runs name the hash; `--yes`
  grants nothing here. Every decision and change is audited. **This is Constitution I as written:
  no standing approval, no new kind of approval, no amendment.** Nothing is destroyed: volumes,
  data folders and settings stay, so `allowDestroy` is not involved.
- **II (user owns everything):** the commands are plain `docker compose` on the user's server; the
  guide shows the equivalent commands. The marker is a small JSON file in the app's folder.
- **III (dual engine):** no HCL.
- **IV (secrets):** plans, audits, messages and `report.json` hold service names, container and image
  ids, states, times and the run id, never a value or an address. User-visible text goes through
  the redactor.
- **V (deterministic):** no model is involved.
- **VI (contracts first):** no contract changes (Q2). The host operation is the host adapter's own
  export; agents use it through the package root.
- **VII (test first):** every task starts with failing tests; no network, no real server; the free
  live check (T7914) uses `localhost`.
- **VIII (typed adapters):** servers are changed only through the host adapter's new operation,
  Portainer only through its client.
- **IX (plain language):** each refusal says nothing was changed and what to do instead.
- **X (lean):** no dependency; Docker Compose's own `start`, `stop`, `restart`.

## What the code does today (checked 2026-12-11)

- **`opscrew reboot`** (`cli/src/commands/reboot.ts`, `agents/src/reboot/run.ts`): reads the live
  state (boot id, other apps), hashes it with `canonicalJson` and `sha256Hex`, asks a
  `remote-exec` approval whose details end with the binding line and `Plan hash: <hash>`, and
  `isServerRebootRequest` lets `NonInteractiveApprovalHandler` grant it by `--approve` only when the
  binding is there. `assertApprovedRemoteExec(hash)` is checked before acting. Its refusals per
  target (`noServerToReboot`) are the model for FR-7907. `requireNoDeployOrMove` refuses while a
  deploy or move runs.
- **The CLI's approvals** (`cli/src/approval.ts`): `APPROVE_BY_HASH_KINDS` has no `remote-exec`;
  reboot's and two PostgreSQL requests pass by predicate. `FlagConfirmation` answers a request with
  `confirmPhrase` from `--confirm` together with `--approve` and its hash, also when `allowDestroy`
  is not set; `checkConfirmName` checks `--confirm` before the run. The interactive handler asks for
  `confirmPhrase` typed whenever it is set.
- **041's report** (`cli/src/report.ts`): `needsConfirm` follows `confirmPhrase`;
  `checkActionsPlanFile` already refuses `localhost` and `target.home` plans in Actions.
  `operate`'s workflow is rendered by the dashboard, outside this repository; it passes `op` as the
  subcommand, so no template here lists ops.
- **Docker on servers** (`agents/src/status/servers.ts`): `serverShell` gives the login's shell and
  a `docker` shell that adds `sudo -n` where the user's own server needs it; servers OpsCrew created
  are reached as `deploy`, in the docker group. `localhost` runs through `localExec`
  (`connectors/ssh-host/src/local.ts`), with `OPSCREW_APPS_DIR` set.
- **The app's project:** `/srv/apps/<app>` (`appDirs`, `appDir`), Compose project name = the app's
  name; the server agent (`AGENT_SERVICES`) and the per-app proxy (`APP_KAMAL_PROXY_SERVICE`) are in
  the same project. `plannedComponents(plan)` (`agents/src/status/components.ts`) lists the plan's
  Compose services (web, workers, cron, companions, services and poolers) and `componentServer` says
  where each runs; standbys come from `replicasOn`. Every service uses `restart: unless-stopped`.
- **Data in services:** every catalog kind has a `dataDir`; Valkey, Redis and Dragonfly in cache
  mode keep nothing on disk (`redisModeArgs`, `--save "" --appendonly no`). Companions mount
  `storage.volumes` entries through `companions[].volumes`.
- **The deploy's script** (`iac-templates/src/workflow/switch.ts`): takes `.start.lock`
  (`startLock`), refuses while `.controllers/paused` (crash-loop) or `.snapshots/.held` (restore,
  rotation) exist, starts the steady services with `up -d --no-deps --wait` before the release, then
  switches the app. Crash-loop rollbacks and the autoscaler call the kept copy
  `.controllers/start.sh`.
- **The controllers** (`connectors/ssh-host/src/{autoscale,crash-loop}.ts`): root-owned, versioned
  scripts (`*_SCRIPT_VERSION`) installed by hash-approved host steps that never replace a newer
  copy. The autoscaler already skips while `.canary.active` or `.controllers/paused` exist
  (`autoscale.ts:378`). `.controllers/active-copies` lists the copies it keeps active.
- **The uptime check** (046): the Worker (`iac-templates/uptime/worker.mjs`, bundled into
  `src/generated/uptime.ts` by `gen:modules`) probes every 5 minutes; two failures make `down` and
  post. The server's `uptime-report.sh` (`UPTIME_REPORT_VERSION` 2) sends signed items (`disk`,
  `snapshot`, `drill`, `controller`, `certificate`) on a change and once a day, on a 5-minute timer.
- **Portainer** (`connectors/portainer/src/client.ts`): `startStack`, `stopStack`, `getStack`
  (status 1 active, 2 stopped, 3 deploying, 4 error), `listContainers`; `apply.ts`'s
  `waitForDeploy` waits for a start. `agents/src/snapshot/portainer.ts`'s `portainerPlace` and
  `stackContainers` find the app's stack and its containers. A Swarm target is `target.swarm`.
- **No run id** exists in OpsCrew today; Actions sets `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`.

## Key Design Decisions

### 1. The commands (FR-7901)

- `cli/src/commands/app-control.ts` registers `start`, `stop` and `restart` from one function, each
  with `addEnvOption` (`--env`, `--app`), `--service <name>`, `--plan-only`, `--approve <hash>`
  (`collect`), and for stop only `--confirm <name>`. `checkApproveFlags`,
  `refusePlanOnlyWithApprove`, `chooseEnvironment`, `createPhaseDeps({ ai: false, approveHashes,
  planOnly })`, `runApprovalPlanOnly` and `runPhaseCommand` as reboot's, so exit codes and
  `--plan-only` match.
- The stop's approval handler is wrapped in a `FlagConfirmation` (`kinds: ["remote-exec"]`,
  `names: --confirm`, `hashes: --approve`, `showInScript: true`), and `checkConfirmName(--confirm,
  plan.app.name, "the app's name", …)` runs before the plan.
- `approval.ts` lets `isAppControlRequest(request)` through beside `isServerRebootRequest`.
- After an ok run: `ctx.report?.addChange(...)` and next steps (`opscrew start<flags>` after a stop,
  `opscrew status<flags>` after a start or restart).
- **Why one file for three commands:** they share every option and differ only in the action word
  and stop's `--confirm`.

### 2. The selection, data services and order (FR-7908-FR-7910)

`agents/src/app-control/plan.ts`, pure functions over the plan and the containers read:

- **Services per server:** `plannedComponents(plan)` with `componentServer`, plus standbys
  (`replicasOn`), plus the game agent when the plan has one. The server agent and its proxy are
  never in the list (they keep running). Web copies (`webServers`) and worker copies
  (`workerServers`) add the app and those workers on copy servers.
- **`isDataService(plan, name)`:** FR-7909. A helper in agents, not plan-schema, because only this
  feature needs it. A Valkey, Redis or Dragonfly service is in cache mode unless `options.mode` is
  `"queue"`, the rule iac-templates' module-private `queueMode` uses; a test pins the two against
  each other through the rendered Compose command (`--appendonly no`), so no iac-templates change is
  needed.
- **`--service`:** must be one of the list (any server); refused otherwise with the list of names.
  A data service with stop or restart is refused (US2 2). The selection then is that one service on
  the server(s) it runs on (a worker with copies: each of its servers).
- **Order:** stop: copy servers (in `appCopyServers` order), the app's server, extra servers (in
  `plan.servers` order); within a server, stateless services in one `docker compose stop`, then data
  services in `docker compose stop -t 120`. Start: the reverse, data services with `docker compose
  start --wait --wait-timeout 300`, then the rest with `docker compose start`. Restart (whole app):
  the stop then the start, one approval, one hash. Restart (one service): `docker compose restart
  --no-deps <service>` (stateless only).
- **Copy servers and the autoscaler:** when the app's server has `.controllers/active-copies`, a
  whole-app start starts the app on the copy servers it lists only; the others stay as the
  autoscaler parked them, and the plan says so.

### 3. The host adapter's operation (FR-7905, FR-7906, FR-7911, FR-7912)

`connectors/ssh-host/src/app-control.ts`, exported from the package root:

- **`STOPPED_MARKER = ".stopped"`** and `StoppedMarkerSchema` (`stoppedAt`: UTC ISO-8601 to the
  second, `runId`: `^[A-Za-z0-9][A-Za-z0-9-]{0,63}$`), strict.
- **`readAppControl(docker, app)`**, read-only: one fixed script, the app name checked with
  `AppNameSchema`, that prints
  - one line per container of the project (`com.docker.compose.oneoff=False`): `<id>|<service>|<state>|<startedAt>|<image id>` from `docker inspect`;
  - the marker (at most 4 KiB, parsed with the schema; anything else is "unreadable", never printed);
  - whether `.start.lock` is held (a `flock -n` test that releases at once), and whether
    `.snapshots/.held` exists and who holds it;
  - `.controllers/active-copies` (server names, checked);
  - the version line of the installed crash-loop and autoscale scripts, when present.
  Returns `AppControlFacts`, validated with zod. Containers whose service isn't a valid Compose name
  are dropped.
- **`containersFingerprint(containers)`:** the SHA-256 of the sorted lines, the same bytes the script
  hashes with `LC_ALL=C sort | sha256sum`.
- **`applyAppControl(docker, { app, steps, expected, marker })`**: `steps` are
  `{ verb: "stop" | "start" | "restart", services: string[], timeoutSeconds?: 120, wait?: true }`,
  each service checked against the Compose-name pattern and against the facts' services by the
  caller (agents) and again here (the pattern). The script:
  1. `cd` into the app's folder; `exec 7> .start.lock; flock -n 7` or exit 75 (a deploy or a
     controller holds it; on `localhost` only where `flock` exists, as the deploy does);
  2. exit 76 while `.snapshots/.held` exists;
  3. lists the containers again, hashes them, exit 77 when the hash isn't `expected`;
  4. runs each step's fixed `docker compose` command with the names as separate words; on a failure
     prints `failed-step <n>` and exits 78;
  5. writes the marker (`mktemp` in the folder, then `mv`) or removes it (`rm -f`), as asked.
  Exit codes map to `PHASE_PRECONDITION` (75, 76), `PLAN_HASH_MISMATCH` (77) and `COMMAND_FAILED`
  (78, others), with plain messages; the script never prints Compose's output (it may quote
  values), only the step number.
- **Why a new operation and not `remote.run` from agents** (as the move does today): the lead's
  decision, and Constitution VIII: the fixed command, the lock and the on-target check live in the
  adapter, which is tested on its own.

### 4. The plan, the hash and the approval (FR-7902-FR-7905)

- The hash: `sha256Hex(canonicalJson({ action: "app-control", verb, app, environment, target: {
  provider, stackId? }, selection: service ?? null, servers: [{ name, containers: [{ id, service,
  state, startedAt, image }] }] }))`, servers in the plan's order, containers sorted.
- **Why the start time too:** the lead's list (id, state, image) doesn't change when a restart
  succeeds (same container, running before and after), so a restart's approval would work twice.
  The start time changes with every start. It counts as part of the state.
- The request: `remote-exec`, title `Stop the app <app> in <env>` (or `Start`, `Restart`, with
  `, service <name>` for one service), details: what happens, per server the containers (service,
  id's first 12 characters, state and since, image id's first 12), the other apps on a shared server,
  a line when a controller there predates the marker (design 6), then the binding line
  `- Containers: <n> on <m> servers. This approval works once: …` and `Plan hash: <hash>`.
  `confirmPhrase: plan.app.name` for stop. `isAppControlRequest` checks the kind, the title's start,
  the binding tail whose hash equals `planHash`, and no `allowDestroy`, as `isServerRebootRequest`.
- **`PLAN_HASH_MISMATCH` before asking:** the CLI passes the `--approve` values to the agents call
  (`approved`); in a non-interactive run with values and none equal to the new hash, agents throw
  `PLAN_HASH_MISMATCH` (FR-7905) before the request, so `report.json` gets that code rather than a
  generic refusal. The check on the server (exit 77) covers a change between the approval and the
  action.

### 5. Targets and refusals (FR-7906, FR-7907)

- `app-control/run.ts` dispatches on `plan.target`: a cloud server provider or `own` (with or without
  `home`) → servers; `localhost` → the same operation over `localExec`; `portainer` without `swarm`
  → Portainer; everything else → the refusal of FR-7907, before any read. The texts, modelled on
  `noServerToReboot`:
  - Swarm: "… is not available on Docker Swarm in Portainer, nothing was changed." Hint: "Stop or
    start the stack in Portainer (Stacks → <stack>), or scale its services there."
  - Hosting account: "… on a hosting account, …" Hint: "Use your hosting panel's own controls for the
    app."
  - Cloudflare Workers or Pages: "… on Cloudflare's hosting, …" Hint: "A site there has no process to
    stop. To take it offline, remove its custom domain or route in Cloudflare's dashboard."
  - GitHub Pages: hint "Unpublish the site in the repository's Settings → Pages."
  - AWS, Azure, Google Cloud: hint "Stop or scale the app's service in the provider's console."
- `requireNoDeployOrMove(run, "<verb> the app")` before reading the containers.
- A server whose containers can't be read: refused, naming it (no fallback to a terminal-only
  approval, unlike reboot: without the containers there is nothing to plan).

### 6. The stopped marker and its readers (FR-7912-FR-7916)

- **Written:** by `applyAppControl` at the end of each server's whole-app stop, with `stoppedAt` from
  `deps.clock` and the run id (`GITHUB_RUN_ID-GITHUB_RUN_ATTEMPT` when `OPSCREW_ACTIONS_RUN`, else
  `local-<12 hex>` from an injectable random source).
- **Removed:** by a whole-app start or restart, on each server once its containers run; by every
  deploy (design 7).
- **Controllers:** `autoscale.sh` adds `[ -f "$APP_DIR/.stopped" ]` to its existing skip;
  `crash-loop.sh` returns at the same point as for a canary, before its lease. Both versions go up
  (`AUTOSCALE_SCRIPT_VERSION`, `CRASH_LOOP_SCRIPT_VERSION`); the next approved `opscrew provision`
  installs them. Until then an older script ignores the marker: the stop plan says so when the
  read op finds an older version there ("run `opscrew provision` first so the controller skips a
  stopped app"), and still proceeds.
- **Status:** `agents/src/status/stopped.ts` reads the marker through `readAppControl` (or a smaller
  read of the same file) on each server and prints "The app: stopped (since <time>) on <servers>.
  Start it with `opscrew start<flags>`." The site check's failure is then reported as expected, not
  as a fault. On Portainer, stack status 2 gives "stopped (Portainer reports the stack stopped)".
- **The uptime check:** design 7.
- **Equality of the name:** iac-templates can't import the host adapter (no dependency), so it keeps
  its own `STOPPED_MARKER` beside `CONTROLLER_PAUSED_FILE`; an agents test checks both are equal.

### 7. Deploys and the uptime check

- **Deploys (FR-7913):** the start script, after `startLock` and the paused and held refusals: when
  the marker is there, `docker compose start --wait` of the data services on that server, then
  `rm -f .stopped`, then the deploy as today (its `up -d` starts the rest). The copy and extra
  servers' scripts remove it the same way. **Why start the data services first:** the pre-release
  snapshot and the release command need the databases running. A template revision bump and
  `revisions.txt` record the change.
- **The uptime report:** `uptime-report.sh` (version 3) adds an item `app` with status `stopped`
  and `since` (from the marker's `stoppedAt`, validated) or `running`. A change of it sends a report,
  as for any item.
- **The Worker:** an `app: stopped` report stores `stopped:<entry>` with its time. While it is
  there, a failing probe of the entry's hostnames writes state `stopped` and posts "<app> (<env>) is
  stopped on purpose (since <time>)" once; a success from `stopped` clears it and posts "<app>
  (<env>) runs again". An `app: stopped` report reaching a hostname already `down` whose failure
  began at or after `stoppedAt` posts one correction ("the down message at <time> was this stop")
  and switches it to `stopped`. An `app: running` report clears `stopped:<entry>`.
- **Why a correction and not a guarantee:** the Worker and the report timer both run every 5
  minutes, and the Worker needs two failures, so the report nearly always arrives first. A systemd
  path unit could remove the race but adds units to a hash-approved step for a rare case (research
  R7). The guide says a stop can, rarely, post a down message followed by the correction.

### 8. Portainer (FR-7906, US4)

- `app-control/portainer.ts`: `portainerPlace`, `getStack`, `stackContainers`; the plan lists the
  stack (id, status) and its containers; the hash covers the stack id and status and the containers.
- Stop: `stopStack`, then wait until `getStack` reports status 2. Start: `startStack`, then
  `waitForDeploy`'s rule (a start leaves status 2; status 1 succeeds, 4 fails with Portainer's
  message). Restart: stop then start.
- A stop of a stopped stack or a start of an active one has nothing to do (research R5: Portainer
  answers 400 and 409 there).
- `--service` is refused before any call (US4 4).

### 9. Audit and the report (FR-7917, FR-7918)

- Audit entries, kind `remote-exec` (Portainer: `provider-call`), actor `opscrew`: the plan
  (`plan app <verb>`, decision `ask`), each server's change (`<verb> app on <server>`, decision
  `approved`, detail `env <env>; services <names>; plan <hash>; run <id>`), and each refusal.
- `report.json` comes from 041's existing recorder: the approval request is the plan; `changes`
  gets one line per server; `failure` gets the error's code and its first line; `nextSteps` the hint.

## Risks

- **Older controllers ignore the marker** until the next provision; the plan says so (design 6).
- **A deploy on a stopped app on Portainer** doesn't start it (research R6, Q1).
- **The uptime race** (design 7): a rare down message, then a correction.
- **A container removed by hand** can't be started by `docker compose start`; the refusal sends the
  user to a deploy.
- **Shell script correctness:** the fingerprint must be byte-identical between the script and the
  TypeScript; a test runs the script under `sh` with a stub `docker` and compares.

## Test Strategy

- **Host adapter:** the script's text for each step kind; a run under `sh` with a stub `docker` for
  the read, the fingerprint, each exit code, the marker's write and removal, and names that fail the
  pattern; no unvalidated name reaches the script.
- **Agents:** the selection, data services, order and refusals as tables over fixture plans (one
  server; copies; extra servers; companions with and without volumes; a cache and a queue Valkey; a
  standby; a game agent); the hash's fields one by one (SC-7903); the run against a fake shell per
  server and the fake Portainer, with the audit and the partial failure.
- **CLI:** the three commands, `--plan-only`, `--approve`, `--confirm`, the interactive prompts, the
  exit codes; with `OPSCREW_ACTIONS_RUN=1` and `--report`, the two runs, `PLAN_HASH_MISMATCH`, the
  local-only refusals, and the `fakeSecret` check.
- **Marker readers:** the controllers' scripts, the deploy script, the uptime script and Worker, and
  status, each with and without the marker.

## Delivery Waves

- **Wave 1, the operation and the plan:** T7901 (host adapter) and T7902 (agents' plan model) in
  parallel.
- **Wave 2, the runs and the commands:** T7903 (servers and `localhost`) and T7904 (Portainer) in
  parallel, then T7905 (CLI).
- **Wave 3, `operate` and the report:** T7906.
- **Wave 4, the marker's readers:** T7907 (controllers), T7908 (deploys), T7909 (uptime) in
  parallel, then T7910 (status), then T7911.
- **Wave 5, the guide:** T7912.
- **Wave 6, the lead:** T7913 (review, `/simplify`, gate) and T7914 (free live check on `localhost`).
- **One pull request** for the feature (AGENTS.md): no wave changes a shared file (Q2).

## Lead decisions (2026-12-11)

Every question below is decided as its recommendation says: Q1 (the guide and the Portainer
health-failure line, in T7908), Q2 (reuse `remote-exec`; no contract change), Q3 and Q4 (T7911 is
kept), Q5 (a whole-app stop is refused while the on-demand pool has a copy), Q6 (only a whole-app
start or restart, or a deploy, removes the marker) and Q7 (the web process and workers are
stateless even with uploads). Decision 2's hash also covers each container's start time, so a
restart's approval works once.

The questions as asked:

- **Q1, Portainer's pushed deploys (contradicts decision 6 for Portainer):** Portainer skips the
  webhook's and the updater's redeploy of a stopped stack (research R6), so on Portainer "a deploy
  starts a stopped app" holds for `opscrew provision` only; a push fails its health check.
  Recommendation: the guide says so, and the Portainer deploy job's health-failure message adds one
  line ("if the app was stopped with `opscrew stop`, run `opscrew start` first") — a template change
  with a revision bump, in T7908. The CI side has no Portainer API credential, so it can't start the
  stack itself.
- **Q2, the approval's kind:** reuse `remote-exec` with `isAppControlRequest`, as reboot does (no
  contract change, `report.json`'s `plans[].kind` is `remote-exec` and the dashboard tells the ops
  apart by `op`), or add an `app-control` kind to `APPROVAL_KINDS` (a shared file, `@opscrew/contracts`,
  and a new enum value in `report.json` v1). Recommendation: reuse.
- **Q3, other readers that would see an outage:** the scheduled check in GitHub Actions (017,
  `check.mjs`) probes the health path and opens an alert while the app is stopped, and the scheduled
  snapshot of a stopped database fails (its online dump needs the service running). Recommendation:
  T7911 has the check key's command print the marker (a host step update, approved with the next
  provision) so `check.mjs` reports "stopped on purpose" and skips the health probe, and the
  scheduled snapshot skips a stopped app and records "skipped: the app is stopped". Drop T7911 to
  leave them as they are, with the guide saying so.
- **Q4, `opscrew reboot` of a stopped app's server:** the containers stay stopped after the reboot
  (research R4), so reboot's health wait fails. Recommendation (in T7911): reboot's plan says "the
  app is stopped (since <time>) and stays stopped" and skips the health wait.
- **Q5, the autoscaler's on-demand cloud pool (ADR 0042 v2):** its copies are outside `plan.servers`,
  and the app's server's edge would keep sending requests to them. Recommendation: a whole-app stop
  is refused while the on-demand pool has a copy, saying to wait for the pool to scale in or to
  remove the recipe; kept-pool copies (v1) are ordinary copy servers and are stopped.
- **Q6, a one-service start or restart while the marker is there:** decision 6 says start and
  restart remove the marker. This plan removes it only for a whole-app start or restart: starting
  one database of a stopped app doesn't make the app run. Confirm.
- **Q7, "any service with a data volume":** this plan counts the app's web process and workers as
  stateless even when they mount uploads (`storage.files`, `storage.volumes`), since stopping them
  alone loses nothing; only `plan.services`, standbys and companions with volumes are data services.
  Confirm.

## Amendment (2026-12-25, #590): `status` says for every app that it was stopped on purpose

The marker of design 6 already said so in `status`'s text, but not in its JSON, and nobody checked it
against the containers. No second mechanism, no new file on a server, no change to a rendered file.

1. **Where the mark lives:** as before. `.stopped` in the app's folder on each server OpsCrew created
   or the user owns, and on this computer; in a standalone Portainer the stack's own status 2. Hosting
   accounts, Cloudflare, GitHub Pages, Docker Swarm in Portainer and the managed clouds have no
   `opscrew stop` (design 5), so nothing to say.
2. **The field:** `stopped: { since?, servers }` in `status --json` and `opscrew_status`, shaped like
   feature 107's `closed`, and left out unless the app is stopped on purpose now. `since` is the
   marker's `stoppedAt`; OpsCrew reads no time of a stop from Portainer, so it has none there. Nothing
   says who stopped it.
   **Whose marker it is** decides, by its `runId`. Only the ids `opscrew stop` writes
   (`local-<12 hex>`, `<run>-<attempt>`) set the field. A promotion's (`promotion-…`) and a Cloudflare
   move's (`move-cloudflare`) get a line that says what holds the app and how to end it. Any other
   (`local-lost`, a lost server that answered again) gets a neutral line. A move leaves the marker that
   `opscrew stop` wrote before it, so its own window record on this computer counts as well.
3. **The containers win.** When a marker of `opscrew stop` is found, `status` also reads the
   containers with `readAppControl` (one more read-only command per server, only then). The field is
   left out, and the text says why:
   - when a web copy, worker, cron or canary runs on any server; paused and restarting ones count as
     running, for `opscrew stop` too, which took them for stopped before;
   - when one of them started after the marker was written, although it is down now (it was started by
     hand or by an `opscrew start` that failed, then crashed or was stopped);
   - when the app's own server has no marker;
   - when an on-demand server is `ready` in the pool's record, so a copy may run there until the
     pool's next rounds let it go. One that is `down` is off, so it doesn't count;
   - when the containers or that record can't be read.

   Databases don't count: a stop leaves them for last, and a snapshot may start one alone.
4. **By the server's own clock:** the marker file's time is compared with Docker's `StartedAt`, not
   `stoppedAt`, which the computer that ran the stop wrote. `stoppedAt` is used only where the
   file's time can't be read.
5. **Who clears it:** a whole-app start or restart, each deploy (so rollback and promote too) and
   `maintenance off`, as before. New: `opscrew restore`, whose resume starts the app and left the
   marker there, so the controllers and alerts took a running app for stopped. It does it from the
   command, not from the rendered `snapshot.sh`, says so in its approval and its audit log, and leaves
   the marker while the app is closed for maintenance, while a Cloudflare move's window is open, and
   when anything but `opscrew stop` wrote it.
   Containers started by hand don't clear it: `status` says so and names `opscrew start`.
6. **A stop that fails** writes the marker on a server only after its steps there, the app's own
   server first. One cut before that leaves none; one cut after it, with a copy still running, falls
   under 3. `opscrew stop` of an app that ran since its marker and is down writes a new marker instead
   of saying "already stopped"; its plan names the marker `invalid`, so its approval works once.
7. **Left as is:** the scheduled check, the uptime Worker, the controllers and scheduled snapshots go
   by the marker alone, as they did. `advise` doesn't read whether the app runs.
