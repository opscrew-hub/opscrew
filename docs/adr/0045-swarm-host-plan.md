# ADR 0045: The Swarm host plan for a user's own Docker Swarm over SSH

- **Status:** Accepted
- **Date:** 2026-12-14
- **Feature:** 075 (T7513, T7507), issue #256

## Context

On a standalone Linux server the user already owns (`target.provider: "own"`), OpsCrew prepares the
host and deploys with Docker Compose through `HostPlan` (ADR 0011). On a Portainer Swarm
environment (`target.provider: "portainer"`, `target.swarm: true`), OpsCrew deploys through
Portainer's API using `StackPlan` (ADR 0012 addendum).

When a user already runs a Docker Swarm on their own Linux server and connects OpsCrew over SSH
(`target.provider: "own"`, `target.swarm: true`), neither existing plan type fits:

- `HostPlan` (ADR 0011) mutates host-level services (Docker daemon, UFW, fail2ban, shared Caddy
  edge) and assumes standalone Compose projects.
- `StackPlan` (ADR 0012) speaks Portainer's HTTP API, which is absent over direct SSH.

## Decision

Introduce a second host-plan type in `@opscrew/connector-ssh-host` — **`SwarmHostPlan`** — for
deploying and removing an app's Docker Swarm stack over SSH on an existing Swarm manager.

1. **Hash-bound plan (`SwarmHostPlan`, `swarmPlanHash`, Constitution I):**
   - Every deploy (`action: "deploy"`) binds `schemaVersion`, `action`, `app`, `stackName`,
     `clusterId`, `dataNodeId`, `stackPath`, `stackSha256`, every `configs/<key>` file's SHA-256,
     and the sorted `envKeys` names (never secret values).
   - Every removal (`action: "remove"`) binds `clusterId`, `stackName`, `stackPath`, and requires
     `allowDestroy: true` plus typed confirmation of `stackName`.
   - `applySwarmPlan` refuses to run unless `approvedHash === swarmPlanHash(plan)`, every file's
     SHA-256 matches, and the exact `envKeys` match.
2. **Read-only inspection (`inspectSwarmHost`) and cluster guard (`SWARM_GUARD`):**
   - Inspection reads `docker info`, `docker stack ls`, and `docker service ls` only. OpsCrew never
     runs `docker swarm init`, `docker swarm join`, or `docker node update`.
   - Every mutating remote script starts with `SWARM_GUARD`: it verifies
     `LocalNodeState == active`, `ControlAvailable == true`, and `Cluster.ID == $CLUSTER_ID`,
     exiting with code `3` (no mutation) if the SSH target is no longer an active manager of the
     approved Swarm.
3. **Multi-manager Swarms and data-node pinning (L1):**
   - OpsCrew requires an active manager (`ControlAvailable == true`); worker nodes are refused.
   - Unlike Portainer CE (where a single API URL can hop across managers, so 0.2.15 refuses
     `managers > 1`), direct SSH connects to a specific manager host the user configured. OpsCrew
     therefore **allows Swarms with more than one manager (`managers >= 1`)**, pins every stateful
     service by `node.id == <dataNodeId>` (never by `node.role == manager`), and records
     `{ clusterId, dataNodeId }` in local state (`.opscrew/own-swarm.json`, no secrets) on the
     first deploy.
   - Any subsequent provision, drift, or destroy whose inspected `clusterId` or `nodeId` differs
     from `.opscrew/own-swarm.json` is refused before any change, so stateful services never start
     on empty volumes on another node. When `managers > 1`, design and provision note plainly that
     stateful services stay pinned to `dataNodeId` while stateless replicas may run on any node.
4. **Secrets on stdin only (Constitution IV):**
   - Stack files hold `${VAR}` placeholders only; `configs/<key>` holds non-secret settings files.
   - `applySwarmPlan` streams `KEY=base64` lines on stdin, decodes and exports them in memory for
     `docker stack deploy -c <path> --with-registry-auth --prune --resolve-image always <stack>`,
     refuses hijacking variable names (`PATH`, `DOCKER_*`, `LD_*`, etc.), and never writes
     `stack.env` to disk.
5. **Scope and refusals (FR-7509):**
   - `target.swarm: true` on `OwnTargetSchema` is incompatible with `shares`, `home`, `created`,
     `dataEncryption`, and `snapshots` (design sets `deploy.snapshots: false` and explains why).
   - Any plan feature unsupported by the Swarm stack renderer is refused upfront by
     `requireSwarmStackSupport`.
   - On an own Docker Swarm target over SSH, OpsCrew manages only the Swarm stack on the manager
     host via `SwarmHostPlan` (no separate Terraform/OpenTofu Cloudflare root). External DNS
     records (pointing to the Swarm ingress IP), external Cloudflare Tunnels (passed via
     `CLOUDFLARE_TUNNEL_TOKEN` before approval), and external HTTPS probes remain user-managed;
     `opscrew verify` checks Swarm manager state, the `.opscrew/own-swarm.json` pin, stack
     presence, and service replica health over SSH.

## Consequences

- Own-server Swarm deployments get the same Constitution I & IV guarantees as `HostPlan` and
  `StackPlan` without touching host firewall, systemd, or Swarm cluster membership.
- Moving an app's data to another Swarm node is explicit: stop the app, copy its
  `<stack>_*` volumes to the new node, remove `.opscrew/own-swarm.json`, and re-provision.

## Amendment (2026-12-26, #619): the app's image, release commands and one-time setups

- **The image.** The environment's workflow builds and pushes the app's image and tags it
  `opscrew-<environment>.next`. `opscrew provision` reads that tag's digest and, as `opscrew promote`
  does, the image's record of the run and branch that built it; it refuses another image. The digest
  is in the stack file, so the plan's hash binds it. GitHub gets no login to the Swarm.
- **A private image.** The nodes pull it with the login the manager's own Docker has
  (`--with-registry-auth`). OpsCrew makes, sees and stores none; before the approval it asks the
  manager whether it can read the image.
- **Stages.** With a release command or a one-time setup, one `SwarmHostPlan` binds up to three stack
  files, `stages` next to `stackSha256`, and one approval covers them. The details list each file and
  say that the command runs with the login that owns the database. The first two are partial files,
  sent without `--prune`: the data services with their setups, then the release command. The app
  isn't in them, so it goes on as it runs. The full file comes last, with `--prune`.
- **The companions the command needs** (`app.dependsOn`) are in the first stage when they are missing
  or stopped, with the label `opscrew.companion.new` on the service (not on its tasks, so taking it
  off restarts nothing). The full file has no such label: a companion that runs without it is in use
  by a version, stays out of the first stage and changes only with the full file. OpsCrew reads this
  before the approval (`swarmServiceUses`: image, count, volumes and label names, read-only). In a
  Portainer the workflow decides the same from the file on the deploy branch.
- **One folder, one writer.** Swarm starts a new service while a removed one still stops. A companion
  that would write to a folder where another one of the stack runs is refused before the approval, and
  in a Portainer before the workflow writes anything.
- **The deploy's number.** `OPSCREW_RUN` in the one-shot services is the highest one on the Swarm plus
  one. It is in the files, so in the hash, and Swarm runs a one-shot again on a new one. Before each
  step the read state must carry this deploy's number; another one stops the deploy.
- **Two deploys at once** plan the same number, so the approval alone doesn't tell them apart. Right
  after it, and again on the manager in each script that writes a file or deploys one, the highest
  number on the Swarm must be the one this deploy expects: the one it planned from before its first
  change, its own after it. Those scripts hold a lock on the app's folder, and the deploying one
  checks the SHA-256 of the files it reads. A script waits for the lock for a minute at most, so none
  goes on after its user was told that it failed. The values on its input count only once their last
  line came, so a connection that is cut never deploys empty ones. Before a deploy's first change, a
  `release` that holds a command and has no ended task of its present settings stops it too: sending
  any stage would end that command halfway.
- **Reads** (`swarmStackState`, `swarmTaskLogs`): the stack's services and tasks by name, with
  states, exit codes and `OPSCREW_RUN` only; and a finished task's last lines, redacted, when it
  failed.
- **After a failure** the first stage is sent again, also when sending the release stage itself failed:
  `release` is idle, without the owner's password, and the app was never touched. When that fails too,
  the error says what may still run. `.opscrew/own-swarm.json` marks a deploy that hasn't come to its last
  file, which `status` and `drift` name.
- **Healthy, then "Deployed".** Provision waits until every service runs its present settings on
  every copy, in the same containers for 30 seconds. When one doesn't, the deploy is recorded, since
  it is on the Swarm, and the command fails and says what Docker says. An app without a web process,
  `cron` and the workers of an app that keeps files are updated with the old copy stopped first, as
  before, and Swarm goes back by itself when the new one fails.
- **`rotate`, `stop`, `start` and `restart`** are refused before any change: they work on the Compose
  project of a server, which a Swarm doesn't have. Each names the way that works.
- **Rollback and promotion** are refused: both start from GitHub, which doesn't know what this Swarm
  runs. The way back is an earlier image through `opscrew provision`.

## Amendment (2026-12-28, feature 113 T11309): snapshots, schedules, restore, and restore drills

The snapshot refusal in section 5 ends here for the user's own Docker Swarm:

- **Online dumps and restores without `attachable: true` or passwords on argv.** The stack's
  `internal` overlay network stays non-attachable. Online database and cache dumps and restores
  execute inside the running backing-service task container on `dataNodeId` (found by
  `com.docker.stack.namespace` and `com.docker.swarm.service.name`), reading credentials only from
  container environment variables (`PGPASSWORD`, `MYSQL_PWD`, `REDISCLI_AUTH`) or a mode-600
  temporary config file (`/tmp/opscrew-mongo.yaml`) — never command-line arguments — and writing
  atomically to `/srv/apps/<app>/.snapshots/<id>/` on `dataNodeId`.
- **Crash-safe scale-to-0 under `.swarm.lock` and `.snapshots/.held`.** OpsCrew never runs
  `docker stop` on a Swarm task container (Swarm immediately respawns it). Both manual commands
  (`opscrew snapshot`, `opscrew restore`) and the scheduled script acquire `.swarm.lock` (`flock`)
  and `.snapshots/.held` **first**, before inspecting `.snapshots/.swarm-scale`. They validate
  exact integer replica counts (never defaulting unreadable counts to `1`), write every affected
  service's desired count to `/srv/apps/<app>/.snapshots/.swarm-scale` (one canonical `# key=value`
  + `service=N` format shared by TypeScript and POSIX shell) **before** the first
  `docker service scale ...=0`, wait for all tasks to reach terminal states (failing closed on
  timeout), archive or restore each volume on `dataNodeId` with `--network none`, verify every
  service scales back to its recorded count, and only then clear `.swarm-scale` and release
  `.snapshots/.held`. Backups write to `.tmp`, verify archive integrity, and move atomically;
  restores verify archive integrity **before** emptying the volume and mark `# status=partial-restore`
  while keeping services at `0` if either emptying or extraction fails mid-restore. Snapshots and
  scheduled timers refuse to start services on a `# status=partial-restore` record; only a
  completed `opscrew restore` clears it and restores the original replica counts.
- **Scheduled snapshots and ADR 0034 restore drills.** Provision installs/updates (and removes when
  turned off in `plan.yaml`, as well as unconditionally on `destroy`) systemd service and timer
  units on `dataNodeId` (`opscrew-swarm-snapshot-<app>.*` and optional
  `opscrew-swarm-drill-<app>.*`) through a SHA-256 hash-bound `SwarmSnapshotSchedulePlan` (with
  `SWARM_GUARD` and `allowDestroy` + typed stack confirmation on removal). Both manual
  (`opscrew restore --drill`) and scheduled drills wait for database readiness inside isolated
  `--network none` throwaway containers (using pinned catalog images) on `dataNodeId`, verify
  database table/collection counts (and archive integrity for stop-only volumes, skipping `.rdb`
  cache parts), remove every throwaway container on exit, and record the outcome in
  `/srv/apps/<app>/.snapshots/drills.log` (`opscrew status` also checks `systemctl show -p Result`
  for failed service runs).


## Addendum (2026-12-29, Feature 113 T11312): Pull-request previews on an Own Swarm

Pull-request previews (`environment.previews`, ADR 0026) on an Own Docker Swarm deploy each pull
request as an isolated stack `opscrew-<app>-pr-<N>` (`replicas: 1`, `dataNodeId`-pinned stateful
services, isolated `edge`/`internal` overlay networks, and external preview edge network attached
only to `app`). Provision installs the recipe, values, helper, forced-command key, and hourly GC
timer through a SHA-256 hash-bound `SwarmPreviewsHostPlan` (with `SWARM_GUARD`, `allowDestroy`,
typed `<app>` confirmation, and `values.env` streamed strictly on stdin — never in plans, argv, or
logs), refusing any Swarm that runs production's stack (`opscrew-<prodApp>`) or foreign stacks
outside an explicit non-prod opt-in per ADR 0026.

CI uses a dedicated forced-command SSH key
(`restrict,command="/usr/local/libexec/opscrew-swarm-preview <app>"`). On every invocation, the
root-owned helper verifies every recipe file's SHA-256 against the root-owned manifest
`/etc/opscrew/swarm-previews/<app>.sha256`, enforces `SWARM_GUARD`, renders the stack itself from
the approved recipe, and accepts only a pull request number and a pure `sha256:<64 hex>` image
digest for `up` (or a PR number for `down`, or `list`), refusing stack files (argument or stdin),
options/flags, paths, image tags, out-of-prefix stack names, tampered recipes, and requests
exceeding `CAP`, while never touching production stacks. Teardown revokes the forced-command key
first, disables the GC timer, removes only `opscrew-<app>-pr-<N>` stacks, and deletes the recipe
and manifest.


## Addendum (2026-12-29, Feature 113 T11313): Dedicated Swarm add-on stacks and global monitoring agents

Add-ons (`observability.monitoring`, `observability.beszel`, `observability.grafanaCloud`,
`gitea`, `headscale`, and `portainer`) run on an Own Docker Swarm as dedicated stacks
(`opscrew-<addon>`), separate from every app's own stack (`opscrew-<app>`), installed and removed
through a SHA-256 hash-bound `SwarmAddonPlan` (with `SWARM_GUARD`, stdin-only environment values,
and `allowDestroy` + typed `opscrew-<addon>` confirmation on removal):

- **Global monitoring agents with allowlist Docker socket proxy.** Grafana Alloy and the Beszel
  agent render with `deploy.mode: global` (no `replicas`), `node.platform.os == linux`, read-only
  `/proc` and `/sys` bind mounts, and no `network_mode: host`. Neither agent nor any other add-on
  service ever mounts `/var/run/docker.sock` (not even `:ro`); each node's agent reads Docker
  strictly through a global Linux allowlist proxy (`packages/iac-templates/src/addons/proxy.ts`)
  on an `internal: true` overlay network exposing only the read-only API calls that agent needs.
- **Pinned stateful hubs/UIs.** Stateful add-on hubs and UIs (`prometheus`, `loki`, `grafana`,
  `beszel`, `gitea`, `headscale`, and `portainer`) render with `replicas: 1`, `order: stop-first`,
  and placement pinned to `node.id == <dataNodeId>`.
- **Shared-stack reuse and safe teardown.** Each app stack labels its `app` service with
  `dev.opscrew.addon.<addon>: "true"` for every enabled add-on. A second app on the same Swarm
  reuses an already-deployed `opscrew-<addon>` stack without redeploying it, and disabling an
  add-on or destroying an app never removes `opscrew-<addon>` while any other app stack on the
  Swarm still carries `dev.opscrew.addon.<addon>`.
- **Settings have one owner (2026-12-30).** The project that turned an add-on on owns its settings; the
  stack's labels record it, without an address or an account. Another project leaves a stack with other
  settings as it is, can only move its versions on, and takes it over once the owner's app no longer
  uses it. The plan names every other app that uses the add-on, so its hash binds them. Only an app
  that used the add-on, or its owner, removes the stack.
