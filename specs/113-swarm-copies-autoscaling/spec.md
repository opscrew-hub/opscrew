# Specification: Copies and autoscaling on a Docker Swarm (113)

**Feature:** `113` · **Status:** planned for `0.2.18` · **Research:**
[research.md](research.md) · **Amends (Wave 4, approved 2026-12-28):**
[ADR 0042](../../docs/adr/0042-scaling-controllers.md),
[Constitution Principle I](../../.specify/memory/constitution.md)

**Input:** `specs/roadmap.md` (`113`, founder 2026-12-26 and 2026-12-27), `#505`, `#631` (service
password rotation on Swarm), and `#670` (the features 0.2.18 refuses on a Swarm).

## Goal

An app deployed to a Docker Swarm (the user's own Swarm over SSH or a Swarm environment in
Portainer) can run multiple stateless web copies, rotate backing-service passwords, use OpsCrew's
everyday operational features (snapshots, auth, previews, add-ons, alternative web servers,
public ports, and containerized game servers), and — once ADR 0042 and Constitution Principle I
are amended and approved by the founder — autoscale its web and worker copies within a
hash-approved, target-enforced recipe.

## User stories

**US1 (P1): Fixed web copies and overlay networking on a Swarm.** "My app is stateless. I set
`app.replicas: 3` on my Docker Swarm, OpsCrew checks stateless readiness and database pooling,
Swarm spreads the three web copies across my nodes with zero-downtime rolling updates, and overlay
encryption stays off unless I explicitly opt in after seeing the firewall and MTU requirements."

**US2 (P1): Rotate a backing service's password on a Swarm (`#631`).** "A database or cache
password leaked or grew old. I run `opscrew rotate db` on my own Swarm or Portainer Swarm, and
OpsCrew rotates it without losing data or taking my app down."

**US3 (P1): Everyday features on a Swarm (`#670`).** "On my Swarm I can take and restore
snapshots (including schedules and drills), turn on HTTP Basic Auth or Cloudflare Access, give
companions `tmpfs` folders, run add-ons (with a monitoring agent on every node) and Nginx or
OpenLiteSpeed in front of my app, have OpsCrew deploy pull-request previews, and on my own Swarm
create storage buckets and deploy tags. Features that belong to Swarm's nodes themselves (extra
servers, host firewall/SSH CIDRs, and `network`) stay refused with clear reasons."

**US4 (P1): Public ports and containerized game servers on a Swarm (`#670`).** "My game or mail
service needs public TCP/UDP ports with real client source IPs preserved. OpsCrew opens them on
Swarm using `mode: host` (with `stop-first` on the pinned data node) or `mode: ingress` when I
choose it, and lets me run containerized game servers on my Swarm."

**US5 (P2): Bounded web and worker autoscaling on a
Swarm.** "Under traffic spikes or growing job queues, OpsCrew scales my Swarm web and worker
services between my approved minimum and maximum replica counts, enforces every bound on the
Swarm manager without holding a Portainer API token or trusting CI-editable stack YAML, preserves
autoscaled counts across deploys, and records every action in `actions.log`, `opscrew status`,
the audit log, and alerts."

## Functional requirements

### Wave 1: Fixed web copies, overlay networking, and service password rotation (`#631`)

- **FR-11301 (fixed web copies):** A Swarm plan (Own Swarm or Portainer Swarm) accepts an optional
  integer `app.replicas` (`1..50`, default `1`). `renderSwarmStack` renders `deploy.replicas` on
  `services.app` with `update_config.order: "start-first"` when stateless and spreads tasks
  across eligible nodes (never forcing `max_replicas_per_node: 1` by default, so single-node
  Swarms and `replicas > nodes` still schedule). `app.replicas` is refused on non-Swarm targets.
- **FR-11302 (Swarm stateless checks):** `app.replicas > 1` is refused whenever any hard blocker
  is present: `storage.sqlite`, `storage.files`, `storage.volumes`, `deploy.strategy === "recreate"`,
  `app.single`, `app.healthCheck` (no web process), `gameServer`, or `publicPorts` published with
  `mode: host`. Unlike Compose multi-server, an enabled companion does **not** block
  `app.replicas > 1` on Swarm unless it shares a local volume with `app`, because every `app`
  replica reaches companions over the overlay network. Until Wave 3 adds `publishMode`, any
  `app.publicPorts` entry blocks copies. Soft warnings (`facts.statelessIssues`: `local-sessions`,
  `local-uploads`) are emitted during design just as in feature 033.
- **FR-11303 (database connection pooling):** `pgBouncerScaling` counts Swarm web replicas
  (`app.replicas`, and in Wave 4 `maxCopies`) alongside worker counts, so design turns PgBouncer on
  for several copies as it does on several servers. `checkPoolSize` keeps counting only direct
  connections (the release step and the workers): web copies reach PostgreSQL through PgBouncer, so
  they add none, on a Swarm as on several servers.
- **FR-11304 (opt-in overlay encryption):** Swarm overlay networks (`edge`, `internal`, `status`)
  keep encryption **OFF by default**. An explicit opt-in field `target.overlayEncrypted: true`
  (Swarm targets only; `false` refused) adds `driver_opts: { encrypted: "true" }` to the stack's
  overlay networks. Design and provision emit plain pre-flight warnings covering IP protocol 50
  (ESP) firewall rules between all nodes, Linux-only support (silent breakage on Windows nodes),
  CPU/MTU overhead, and brief network-recreation downtime when toggling on an existing stack.
  `docker stack deploy` silently ignores a changed option on a network that exists, so `provision`
  compares the field with the live networks and stops before changing anything when they differ,
  with the steps to take.
- **FR-11305 (compiled-image healthcheck note):** Design warns plainly when `app.replicas > 1` is
  used with a minimal/distroless image that omits an HTTP container healthcheck, explaining that
  Swarm gates rolling updates on `monitor: 30s` process liveness rather than HTTP 200.
- **FR-11306 (service password rotation on Swarm, `#631`):** `opscrew rotate <service>` works on
  both Own Swarm and Portainer Swarm for generated backing-service passwords and app secrets.
  Backing-service containers are located on `dataNodeId` by Swarm labels
  (`com.docker.stack.namespace=<stack>`, `com.docker.swarm.service.name=<stack>_<service>`,
  running), never Compose project labels.
- **FR-11307 (3-phase rotation & undo):** Swarm service rotation executes the
  3-phase `begin` (`docker exec` into the `dataNodeId` task container with secrets on stdin/env
  only, never argv) → `switch` (hash-approved `SwarmHostPlan` on Own Swarm or `StackPlan` on
  Portainer Swarm, keeping `release` idle so migrations never re-run, and waiting until all `app`
  and worker tasks finish rolling onto the new spec) → `finish` (revoke old password once old
  tasks exit), while holding deploys paused/locked throughout. `opscrew rotate <service> --undo`
  recovers an interrupted rotation cleanly. Copies keep working throughout only where the service
  accepts both passwords at once (`dual` in the catalog). Where it takes one at a time (`swap`:
  PostgreSQL, MariaDB's app password, MongoDB and others), a copy not yet replaced can't open a new
  connection until Swarm has replaced it; the approval and the guide say so, with the expected time.
- **FR-11308 (remove obsolete warning):** Once `#631` lands for both Own Swarm and Portainer
  Swarm, `swarmPasswordLines` no longer warns that OpsCrew cannot rotate service passwords on a
  Swarm, and retains the ADR 0012 disclosure about Docker's `Service.PreviousSpec` / task history.

### Wave 2: Features 0.2.18 refuses on a Swarm (`#670`)

- **FR-11309 (snapshots & restore on Swarm):** `deploy.snapshots`, `deploy.snapshotStop`,
  `snapshots.*`, and `storage.volumes[].snapshot: "stopped"` are enabled on Own Swarm and
  Portainer Swarm. All snapshot storage (`<stack>_snapshots`) and dump/restore operations target
  `dataNodeId`. Online dumps execute without setting `attachable: true` on `internal` (using
  `docker exec` on the running backing-service task or a pinned Swarm task on `dataNodeId`; a
  service of a second stack joins `internal` as an external network, which needs no `attachable`).
- **FR-11310 (stop-only services scale to 0):** For cold/stop-only snapshots and restores on Swarm
  (SQLite, files volumes, `snapshotStop`, `volumes[].snapshot: "stopped"`), OpsCrew MUST scale
  the affected Swarm service(s) to `replicas: 0` (never `docker stop`, which Swarm immediately
  respawns), wait until all tasks reach a terminal state, copy/restore the volume on `dataNodeId`,
  and scale back to the previous replica count under the deploy/autoscaler lock. The recorded
  counts MUST be on disk before the first scale-down and put back on every exit; the next run or
  `--resume` finishes an interrupted one, so a crash never leaves an app at 0 copies.
- **FR-11311 (scheduled snapshots & restore drills on Swarm):** Scheduled snapshots and ADR 0034
  restore drills run on `dataNodeId` via a hash-approved systemd timer on Own Swarm, or a
  separate static (non-Git) `dataNodeId`-pinned stack on Portainer Swarm (holding no Portainer
  credential and no Docker socket, reaching only this app's `internal` network and snapshot
  volumes). Where a schedule would have to stop a service, it stays refused on Portainer Swarm.
- **FR-11312 (HTTP Basic Auth & `tmpfs` fix):** `security.basicAuth` works on Own Swarm and
  Portainer Swarm by passing `OPSCREW_BASIC_AUTH` via stack env / stdin (never in a Swarm
  config) and rendering the auth snippet at entrypoint into a long-syntax `type: tmpfs` volume,
  leaving `healthPath` and `/.well-known/opscrew-version` open. The top-level `tmpfs:` on Caddy
  and `swarm-status`, which `docker stack deploy` ignores (a bug on `main`), is fixed in Wave 1:
  both use long-syntax `volumes: [{ type: "tmpfs", target }]`.
- **FR-11313 (Cloudflare Access):** `security.cloudflareAccess` works on Portainer Swarm and Own
  Swarm. On Portainer Swarm, the Cloudflare Access configuration ensures
  `/.well-known/opscrew-version` remains readable for staged deploy checks (via bypass policy or
  configured rule). On Own Swarm, `provisionOwnSwarm` wires the optional Cloudflare IaC root when
  `dns.provider === "cloudflare"` and warns when `target.access === "public"` that the user must
  restrict origin firewall traffic to Cloudflare themselves.
- **FR-11314 (pull-request previews on Own Swarm):** `environment.previews` works on Own Swarm by
  deploying each PR as an isolated stack `opscrew-<app>-pr-<N>` (`replicas: 1`, `dataNodeId`-pinned
  stateful services) enforcing ADR 0026 recipe bounds on the target through a forced-command SSH
  helper (`opscrew-swarm-preview`). The helper renders the stack itself from the approved recipe and
  accepts only a pull request number and an image digest, never a stack file, an option or a path.
- **FR-11331 (pull-request previews on a Portainer Swarm):** `environment.previews` works on a Docker
  Swarm in the user's Portainer through a preview gate, a static stack OpsCrew creates there (ADR 0026,
  the amendment of 2026-12-30, approved by the founder). It enforces the same recipe with the same
  program as FR-11314, behind a token that works only at the gate:
  - GitHub holds no Portainer access token and no Docker access. The gate keeps only the token's hash.
  - It accepts `up` with a pull request number and an image digest, `down` with a number, and `list`,
    and refuses everything else.
  - It runs only on a Swarm without a production environment, and only with an approval that says that
    whoever breaks into the gate controls the whole Swarm.
  - It needs `target.web.mode: "tunnel"`. Previews on a standalone Docker environment in Portainer
    stay refused.
  - A private image needs `environment.previews.privateImage: true`, off by default. The gate then
    keeps a classic GitHub token with only `read:packages`, never reachable from GitHub; the setup and
    the approval warn that a break-in would expose every package that token's account can read.
- **FR-11315 (companion `tmpfs`):** `companions[].tmpfs` renders each declared path as a
  long-syntax Swarm mount `{ type: "tmpfs", target: path }`, with design warning that tmpfs usage
  counts against `deploy.resources.limits.memory`.
- **FR-11316 (Own Swarm OpsCrew-created buckets):** `storage.objectStorage` is enabled on Own
  Swarm by wiring `applyStorage` (the storage IaC root) into `provisionOwnSwarm` and streaming
  the derived S3 credentials on stdin, matching Portainer Swarm.
- **FR-11317 (Own Swarm deploy tags):** `cicd.deployTags` is enabled on Own Swarm: after
  `waitSwarmHealthy` confirms the deployed digest is live on the Swarm, `opscrew provision`
  creates the annotated deploy tag via the operator's GitHub token (never at CI build time).
- **FR-11318 (add-ons on Swarm):** `observability.monitoring`, `observability.beszel`,
  `observability.grafanaCloud`, `gitea`, `headscale`, and (on Own Swarm only) `portainer` deploy
  as their own dedicated Swarm stacks/services (`opscrew-<addon>`), separate from the app stack.
  Node monitoring agents (Alloy, Beszel agent) use `deploy.mode: global` (omitting `replicas`),
  `node.platform.os == linux`, and no `network_mode: host`; stateful hubs/UIs run `replicas: 1`,
  `order: stop-first`, pinned to `dataNodeId`. No add-on mounts the raw Docker socket, not even
  read-only: each agent reads Docker through the allowlist proxy, with only the calls it needs. A
  second app on the same Swarm reuses an add-on's stack, and the stack is never removed while another
  app uses it. The project that turned an add-on on owns its settings, recorded on the stack without an
  address or an account. Another project's `provision` leaves a stack with other settings as it is and
  says whose it is; it can bring newer versions, and takes the stack over once the owner's app no longer
  uses it. The plan names every other app that uses the add-on. On Portainer Swarm, design notes that host bind mounts require an Admin token or
  `AllowBindMountsForRegularUsers`, and `portainer` add-on stays refused on Portainer targets.
  `opscrew addon enable|disable` write only the plan there, and `opscrew provision` deploys, changes or
  removes each stack once its plan is approved by its hash. Refused on a Swarm: monitoring on a server
  of its own, Beszel on a subdomain, Gitea on PostgreSQL or connected to the app, deleting an add-on's
  data, and `rotate` of its passwords. Headscale's policy lets people on the VPN reach only the enabled
  `services` of the plan, on their ports, and nothing when there is none.
- **FR-11319 (non-Caddy web servers on Swarm):** `target.edge` values `nginx` and `openlitespeed`
  work on Own Swarm and Portainer Swarm as dedicated edge services/stacks in front of `app:<port>`
  on the `edge` overlay network. Nginx configures `resolver 127.0.0.11 valid=10s` for dynamic
  upstream resolution; OpenLiteSpeed uses ADR 0031's wrapper with `init: true`; both serve
  `/.well-known/opscrew-version` from `${VERSION_VOLUME}` without Basic Auth and support Tunnel,
  tmpfs Origin Cert, or `dataNodeId`-pinned `certbot` TLS.
- **FR-11320 (explicit refusals retained):** Extra servers (`servers`, `app.servers`,
  `workers[].servers`, `services[].server`, `services[].replica`), host firewall / SSH address
  limits (`security.sshAllowedCidrs`, `target.home`), and OpsCrew's private server mesh
  (`network`) stay refused on Swarm with plain-English messages explaining why (for `network`,
  explaining that Swarm already provides private overlay networks across nodes and noting opt-in
  `target.overlayEncrypted`).

### Wave 3: Public ports and containerized game servers on a Swarm

- **FR-11321 (public ports on Swarm):** `app.publicPorts` and `companions[].publicPorts` render
  as Compose v3.8 long-syntax `ports:` (`target`, `published`, `protocol`, `mode`) on Own Swarm
  and Portainer Swarm. An optional Swarm-only `publishMode: "host" | "ingress"` field on
  `PublicPortSchema` lets the user choose; when omitted on Swarm, it defaults to `"host"` so real
  client source IPs are preserved (avoiding Swarm ingress SNAT). `mode: host` services MUST pin
  to `dataNodeId` with `replicas: 1` and `update_config.order: "stop-first"`. `host_ip` is never
  emitted (Swarm ignores it).
- **FR-11322 (TCP/UDP port conflict inspection):** Swarm host and Portainer inspection check all
  declared `app.publicPorts` and `companions[].publicPorts` for conflicts on Swarm, distinguishing
  `tcp` from `udp` so the same port number may be opened on both protocols.
- **FR-11323 (containerized game servers on Swarm):** Once public ports work, containerized game
  servers (`gameServer` without `runtime: "linuxgsm"` and without `gameServer.agent.enabled`) are
  enabled on Own Swarm and Portainer Swarm with `replicas: 1`, `dataNodeId` pin, `stop-first`,
  `mode: host` public ports, internal-only RCON, and a plain design/guide note that players
  connect to `dataNodeId`'s address on multi-node Swarms. `gameServer.runtime: "linuxgsm"` and
  `gameServer.agent` remain clearly refused on Swarm with next steps.

### Wave 4: Swarm autoscaler

The founder approved ADR 0042's amendment and the constitution's wording on 2026-12-28.

- **FR-11324 (Swarm autoscaling policy & approval):** A Swarm plan opts into autoscaling via
  `scaling.swarmAutoscale` naming web (`minCopies`, `maxCopies`, `cooldownSeconds`, `triggers`:
  `cpu_percent` / `memory_percent`, `allowScaleInRemoval`) and/or scalable workers (`worker`,
  `minCopies` including `0`, `maxCopies`, `cooldownSeconds`, `backlog` command trigger,
  `allowScaleInRemoval`), `billing: "kept"`, and `monthlyBudgetCap`. Single-instance services
  (`app.single`, `worker.single`, `cron`, `recreate`, local volumes, `mode: host` public ports)
  are refused. Installing or changing any bound requires a hash-approved plan with typed
  `<app>-<env>`, and `allowDestroy: true` whenever `allowScaleInRemoval` is true.
- **FR-11325 (target-enforced scale-gate, no Portainer API token):** Swarm autoscaling NEVER
  holds a `PORTAINER_API_KEY`, cloud token, or GitHub token, and NEVER runs inside a Git-deployed
  or webhook-updatable stack.
  - On **Own Swarm**: installed via `SwarmHostPlan` as a local systemd controller + root-owned
    hashed recipe (or forced-command SSH helper), verifying recipe SHA-256 on every run.
  - On **Portainer Swarm**: installed via `StackPlan` as a **separate static (string-created,
    non-Git, non-webhook) manager-pinned stack** (`opscrew-<app>-scaler`) with `read_only: true`,
    `cap_drop: ["ALL"]`, no published ports, `internal: true` network, and an immutable
    content-hashed Swarm `config` recipe bound into `stackPlanHash`.
- **FR-11326 (strict replicas-only mutation & concurrency):** The scale-gate verifies the recipe
  SHA-256, acquires an exclusive lock + on-target lease and `lastScaleAtMs` cooldown, inspects
  `GET /services/<stack>_<svc>`, asserts `Spec.Labels["com.docker.stack.namespace"] === "opscrew-<app>"`,
  allowlisted service name, `Spec.Mode.Replicated !== null`, and `minCopies <= target <= maxCopies`,
  and calls `POST /services/{id}/update?version=<Service.Version.Index>` mutating **only**
  `Spec.Mode.Replicated.Replicas` (retrying once on HTTP 409 after re-inspecting).
- **FR-11327 (cluster-wide metrics & queue readings):** On multi-node Swarms, a read-only
  `deploy.mode: global` (`node.platform.os == linux`) metrics collector on an `internal: true`
  overlay network exposes container CPU/memory stats across all nodes (discovered via Swarm DNS
  `tasks.<collector>`); single-node Swarms fall back to local manager stats without deploying a
  global collector. Worker backlog commands run in short-lived `--read-only --cap-drop ALL`
  containers of the app's running digest attached to `<stack>_internal` with timeout and 64-byte
  output cap, never logging raw output.
- **FR-11328 (preserving autoscaled replicas across deploys):**
  - On **Own Swarm**: `opscrew provision` pauses the autoscaler via `.swarm.lock` / hold, reads
    live replica counts (clamped to `[minCopies, maxCopies]`), and feeds `${OPSCREW_APP_REPLICAS}`
    (and worker counts) into the stack deploy so deploys never snap scaled services back to `min`.
  - On **Portainer Swarm**: the autoscaler yields while `UpdateStatus.State === "updating"` (or a
    hold is active) and reconciles cleanly after the rolling update completes; design and guide
    disclose plainly that Portainer Git redeploys briefly reset to the stack YAML's baseline
    (`minCopies`) until the next evaluation cycle.
- **FR-11329 (draining, audit log, status, alerts & disclosures):** Scale-in respects
  `stop_grace_period` / `deploy.drainSeconds`. Every action and refusal appends a JSON line to
  `actions.log` (read into `opscrew status` and copied once into the user's audit log), and
  failures/refusals alert through the existing check/report channels. The plan, design summary,
  and guide state plainly where the scale-gate runs, what it can reach, and who on the Swarm
  manager can exceed its bounds.
- **FR-11330 (exhaustive plan-field coverage):** Every new plan field in Waves 1–4 is registered
  and tested in `packages/iac-templates/src/swarm/plan-fields.test.ts` so no Swarm plan field is
  ever silently ignored.

## Success criteria

- **SC-11301:** A stateless app on Own Swarm and Portainer Swarm renders `deploy.replicas: N`
  (`N > 1`), passes PgBouncer/pool checks, refuses stateful blockers, and keeps overlay
  encryption off unless `target.overlayEncrypted: true` is set.
- **SC-11302:** `opscrew rotate <service>` rotates PostgreSQL/MySQL/Valkey passwords with zero
  downtime (and supports `--undo`) on both Own Swarm and Portainer Swarm in unit/fake-Docker
  tests, leaving `release` idle.
- **SC-11303:** Every `#670` feature in Wave 2 (snapshots/schedule/restore/drills with `scale=0`,
  Basic Auth, Cloudflare Access, companion `tmpfs`, Own Swarm PR previews, buckets & deploy tags,
  add-ons with global monitoring agents, Nginx/OpenLiteSpeed) renders, validates, and provisions
  cleanly against fake hosts/Portainer APIs; extra servers, host firewall/SSH CIDRs, and `network`
  remain refused with clear messages.
- **SC-11304:** `app.publicPorts` and `companions[].publicPorts` render long-syntax `ports:` with
  `mode: host` (default, pinned `stop-first`) or `mode: ingress`, detect TCP vs UDP conflicts
  accurately, and unlock containerized game servers on Swarm.
- **SC-11305 (Wave 4):** Swarm autoscaling scales web and worker services
  within `[minCopies, maxCopies]` across overlapping/crashed runs, refuses tampered recipes or
  out-of-stack services, holds no `PORTAINER_API_KEY`, preserves replicas across Own Swarm
  deploys, and updates `opscrew status` and the audit log.
- **SC-11306:** `packages/iac-templates/src/swarm/plan-fields.test.ts` and `pnpm check` are green;
  existing non-Swarm plans render byte-for-byte unchanged.

## Not in this feature

- **Adding or removing Swarm worker nodes on demand:** covered in research only
  ([research.md R1.6](research.md)); out of scope for v1.
- **Portainer multi-manager Swarms (`managers > 1`):** stays single-manager until Portainer Swarm
  cluster binding is redesigned.
- **Host-level Swarm features:** `gameServer.runtime: "linuxgsm"`, `gameServer.agent` (follow-up
  once Swarm socket scoping settles), `dataEncryption`, `mailServer` (Mailcow), `tuning` /
  `sysctl`-requiring backing services (OpenSearch/Elasticsearch), `target.shares`, `target.home`,
  `target.created`.
- **Other 0.2.18 command refusals outside `#631`/`#670`:** `stop`/`start`/`restart`,
  `maintenance`, `cloudflare move`, `retarget`, `rollback`, `promote`, `vpn`, `advise` figures,
  `shares`, and non-GitHub / self-hosted runners on Own Swarm.
