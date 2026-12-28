# Plan: Copies and autoscaling on a Docker Swarm (113)

**Feature:** `113` · **Baseline:** `main` (`dcd800607`, OpsCrew 0.2.18) · **Research:**
[research.md](research.md)

## Constitution check

- **I (safety gate on every mutation):**
  - Waves 1–3 introduce **no** new standing approval beyond existing ADR 0026 (previews, Own Swarm
    only) and ADR 0034 (scheduled restore drills), both enforced on the Swarm target and installed by
    hash-approved `SwarmHostPlan` / `StackPlan` with `allowDestroy` + typed confirmation where
    data or copies are removed.
  - **Wave 4 (HOLD — BLOCKED):** Swarm autoscaling requires amending ADR 0042 (whose D4 currently
    excludes Portainer and Swarm) and clarifying Constitution Principle I's isolation clause for
    a Swarm manager scale-gate (Docker Engine has no per-service RBAC). Exact proposed wording
    for both amendments is included in [Proposed ADR 0042 & Constitution Principle I Amendments](#proposed-adr-0042--constitution-principle-i-amendments-wave-4-gate)
    below. **Nobody starts Wave 4 until the founder (Mihailo) approves that wording and it is
    merged.**
- **II (the user owns everything):** every stack file, helper script, Swarm config, and guide
  update lives in plain files in the user's repo (`opscrew/`) and on their own Swarm/Portainer.
  Deleting OpsCrew leaves a working Swarm deployment.
- **III (dual IaC engine):** Own Swarm optional Cloudflare Access and object storage roots reuse
  the existing vendored Terraform/OpenTofu roots unchanged.
- **IV (secrets never leak):** rotation passwords, `OPSCREW_BASIC_AUTH`, origin TLS certs, S3
  keys, and preview tokens flow only on stdin (Own Swarm) or Portainer Stack `Env` (Portainer
  Swarm) — never in Swarm `configs:`, stack YAML, argv, plans, or logs. Backlog command output is
  never logged.
- **VI (contracts first):** no cross-package deep imports; shared schema additions are isolated
  in dedicated tasks and listed explicitly in [Shared files](#shared-files).
- **VII (test-first):** every wave is verified offline against fake `RemoteExec`, fake Docker
  CLI/API, and fake Portainer HTTP clients. Live Docker Swarm / Portainer 2.45.2 checks for the
  `research.md` R7 `UNVERIFIED` items are tracked explicitly as **Later** tasks and do not block
  release `0.2.18`.
- **IX (plain language & honest UX):** every new field lands with the code that acts on it;
  remaining refusals (`servers`, `sshAllowedCidrs`, `home`, `network`, `linuxgsm`,
  `gameServer.agent`) explain clearly why and what to do next.
- **X (simplicity & lean dependencies):** zero new runtime or workspace dependencies;
  `pnpm-lock.yaml` does not change.

---

## Decisions

### D1. Fixed web copies (`app.replicas`), stateless checks, and pooling (Wave 1)

- **Schema:** add optional `app.replicas: z.int().min(1).max(50).optional()` on `DeployPlanSchema`
  (`packages/plan-schema/src/plan.ts`). Absent means `1` (preserving byte-for-byte output for all
  existing plans). Refused on any non-Swarm target (`!onSwarm(plan)`).
- **Hard blockers for `app.replicas > 1` on Swarm** (enforced in `plan-schema`; `advise` is refused
  on a Swarm, so its stateless rule needs no copy of them):
  - `storage.sqlite`, `storage.files`, or `storage.volumes.length > 0`;
  - `deploy.strategy === "recreate"`;
  - `app.single === true`;
  - `app.healthCheck !== undefined` (no web process);
  - `gameServer !== undefined`;
  - any `app.publicPorts` entry whose Swarm publish mode is `"host"` (cannot bind two replicas to
    the same host port on one node). `publishMode` comes with Wave 3, so until then any
    `app.publicPorts` entry blocks.
- **Companions do NOT block `app.replicas > 1` on Swarm:** unlike Compose multi-server
  (`stateless.ts:34-38`), a companion pinned to `dataNodeId` is reachable from every `app` task
  on every node over the stack's `edge`/`internal` overlay network. Only a shared local volume
  blocks multiple web copies.
- **Rendering (`packages/iac-templates/src/swarm/stack.ts`):** pass `plan.app.replicas ?? 1` into
  `services.app` `deploy.replicas`, in place of the renderer's `replicas` option, which only its
  tests ever passed. Keep `update_config: { parallelism: 1, delay: "10s", failure_action: "rollback",
  monitor: "30s", order: "start-first" }` and `rollback_config`. Do **not** set
  `max_replicas_per_node: 1` by default (it breaks single-node Swarms and `replicas > nodes`).
- **Design checks (`packages/agents/src/design/scaling.ts`):**
  - Emit `statelessReadinessWarnings` (`local-sessions`, `local-uploads`) whenever
    `(plan.app.replicas ?? 1) > 1`.
  - Update `pgBouncerScaling` to count `app.replicas` (and in Wave 4
    `scaling.swarmAutoscale.web.maxCopies`) plus worker counts. `checkPoolSize` doesn't change: it
    counts direct connections, and web copies reach PostgreSQL through PgBouncer, on a Swarm as on
    several servers.
  - Both are called in `design/placement.ts`, which returns early without named servers, so the
    early return runs them too. A plan with one copy gets the same output as before.
  - Design rebuilds the plan from the chosen option, so `design/run.ts` must keep the user's
    `app.replicas` and `target.overlayEncrypted` on a design run again (and say so when a new target
    is no Swarm).
  - `design/strategy.ts` always writes `recreate` for Portainer, also on its Swarm, which would
    refuse `app.replicas > 1` there. A Swarm in Portainer gets `rolling`, as the guide already says,
    except where a rule asks for one copy at a time (SQLite, `app.single`).
  - Emit a plain warning when `app.replicas > 1` and `renderSwarmStack` omits an HTTP healthcheck
    (compiled/distroless images without shell/`wget`/`curl`), noting that Swarm gates rolling
    updates on `monitor: 30s` process liveness.

### D2. Overlay networking & opt-in encryption (`target.overlayEncrypted`, Wave 1)

- **OFF by default:** keep `edge`, `internal`, and `status` overlay networks unencrypted unless
  the user explicitly sets `target.overlayEncrypted: true` on `OwnTargetSchema` or
  `PortainerTargetSchema` (valid only when `target.swarm === true`; `false` refused, matching
  `swarm: z.literal(true).optional()`).
- **When enabled:** `renderSwarmStack` adds `driver_opts: { encrypted: "true" }` to every overlay
  network it renders (`edge`, `internal`, `status`).
- **Pre-flight warnings (design & provision):** whenever `target.overlayEncrypted === true`, print
  a clear warning listing:
  1. Every Swarm node firewall/security group must allow **IP protocol 50 (ESP)** in addition to
     TCP `2377`, TCP/UDP `7946`, and UDP `4789` (raw ESP often fails across NAT or TCP/UDP-only
     cloud firewalls).
  2. Linux nodes only — Docker Swarm silently breaks container networking on Windows nodes joined
     to an encrypted overlay.
  3. Non-negligible CPU/throughput overhead and reduced effective MTU (~100–110 bytes overhead for
     VXLAN + ESP).
  4. Toggling encryption on an existing stack requires removing/recreating the overlay networks
     (brief downtime).
- **Changing it on a running stack:** `docker stack deploy` leaves a network that exists as it is
  and says nothing, so a warning isn't enough. `opscrew provision` reads the stack's live networks
  (a read-only call over SSH, or Portainer's network inspect), compares them with
  `target.overlayEncrypted`, and when they differ stops before changing anything, with the steps:
  remove the stack (its volumes stay), then provision again, or put the field back.
- **When off on multi-node Swarms:** `docs/guide/docker-swarm.md` states plainly that cross-node
  container traffic is unencrypted unless nodes run over a private/WireGuard network or
  `target.overlayEncrypted: true` is enabled.

### D3. Service password rotation on Swarm (`#631`, Wave 1)

- **Root cause in 0.2.18:** `rotate/portainer.ts:144` refuses Swarm backing-service rotations
  because `containerOf` searches by Compose labels (`c.project === stack && c.service === service`),
  and `rotate/server.ts:1160` refuses all Own Swarm rotations.
- **Swarm container lookup on `dataNodeId`:**
  - Every backing service is `replicas: 1` pinned to `dataNodeId`.
  - Add Swarm label filtering (`com.docker.stack.namespace=<stack>` and
    `com.docker.swarm.service.name=<stack>_<service>`, state `running`) to both:
    - `@opscrew/connector-portainer` (`listContainers` / container metadata exposing Swarm labels
      so `rotate/portainer.ts` matches Swarm task containers directly);
    - `@opscrew/connector-ssh-host` (`execSwarmService` / `findSwarmTaskContainer` over SSH on
      `dataNodeId`, running `SWARM_GUARD` first and passing all secret inputs on stdin/env only,
      never argv).
- **3-phase flow (both Own Swarm & Portainer Swarm):**
  1. **Check & pause:** verify Swarm cluster/node pin, acquire deploy hold (`.swarm.lock` +
     `.snapshots/.held` with `rotation <hash>` on Own Swarm; `OPSCREW_DEPLOY_PAUSED` on
     Portainer Swarm).
  2. **`begin`:** exec the service catalog's `begin` command inside the running `dataNodeId` task
     container. As built, it follows the catalog's mode: `dual` keeps both passwords valid until
     `finish`; `swap` (PostgreSQL, MariaDB's app password, MongoDB and others) changes the one
     password, so copies not yet replaced can't open new connections until the `switch` reaches
     them. Two valid passwords on PostgreSQL would take a second login role, which isn't worth it for
     that window; the approval and the guide give its length.
  3. **`switch`:** apply the hash-approved `SwarmHostPlan` (Own Swarm, streaming new env on stdin)
     or `StackPlan` (Portainer Swarm, updating Stack `Env`) with `release` kept **idle** (no
     migrations re-run). Wait until every affected service completes its rolling update
     (`UpdateStatus.State !== "updating"` and all running tasks match the new spec; old `app`
     tasks exited). For restart-only engines (Valkey/Redis), `switch` restarts the service on
     `dataNodeId` (`stop-first`) and rolls `app`.
  4. **`finish`:** exec the catalog's `finish` command inside the `dataNodeId` task container to
     revoke the old password, update local recovery values, and clear the deploy pause/hold.
  5. **`--undo`:** replay old values through `SwarmHostPlan` / `StackPlan` and run the catalog's
     `undo` step if interrupted between `begin` and `finish`.
- **Clean up warning:** remove the "cannot rotate" refusal sentence from `swarmPasswordLines`
  (`packages/agents/src/own/swarm.ts:326`), keeping a short note in `docs/guide/docker-swarm.md`
  about Docker's `Service.PreviousSpec` / `task_history_limit` retention (ADR 0012 addendum).

### D4. Snapshots, schedules, restore, and restore drills on Swarm (Wave 2)

- **Lift refusals:** remove the Swarm blocks in `packages/plan-schema/src/plan.ts:4368-4374`,
  `packages/iac-templates/src/swarm/stack.ts:420-425`, `packages/agents/src/design/snapshots.ts`,
  and `packages/agents/src/snapshot/portainer.ts:105` (keep Portainer **standalone**'s refusal of
  `snapshotStop` / `volumes[].snapshot: "stopped"` unchanged unless Swarm is active).
- **No `attachable: true` weakening:** keep `internal: { driver: "overlay", internal: true }`
  non-attachable. Run online dumps (PostgreSQL, MySQL, MariaDB, MongoDB, etc.) by executing the
  dump inside the running backing-service task container on `dataNodeId` (streaming into
  `<stack>_snapshots` mounted via a pinned helper container on `dataNodeId` or piped over SSH/exec)
  or via a pinned one-shot Swarm service on `dataNodeId` attached to `internal`.
- **Stop-only services MUST scale to `0`:** never run `docker stop` on a Swarm task container
  (Swarm immediately respawns it). For SQLite, `storage.files`, `storage.volumes[].snapshot:
  "stopped"`, `deploy.snapshotStop`, and restores:
  1. Acquire `.swarm.lock` / `.snapshots/.held` (pausing deploys and Wave 4 autoscaling).
  2. Record current replica counts of each affected Swarm service and scale them to `0`
     (`POST /services/{id}/update` with `Replicas: 0` or `docker service scale <svc>=0`). The counts
     are written to disk before the first scale-down (next to the hold marker on Own Swarm; in the
     user's `.opscrew/` on Portainer Swarm, whose snapshots run from the user's computer).
  3. Wait until `docker service ps` / task list shows zero non-terminal tasks for those services.
  4. Tar/restore the `<stack>_<vol>` volume on `dataNodeId` into/from `<stack>_snapshots`.
  5. Scale every service back to its recorded replica count, on every exit (success, failure or
     signal), then remove the record and release the hold. A run that finds a record left by a crash
     restores those counts first; `--resume` does the same. A new run never writes its own record
     over one that is still there. Tests stop the run after each step and check that the next one
     recovers.
- **Schedules & restore drills (ADR 0034):**
  - Own Swarm: systemd timer + root/deploy-user script on `dataNodeId` (manager), installed by
    `SwarmHostPlan` with `SWARM_GUARD` and hash-bound schedule/drill recipe.
  - Portainer Swarm: a separate static (non-Git) `dataNodeId`-pinned stack (`opscrew-<app>-drill`
    / schedule stack), holding **no** `PORTAINER_API_KEY` and **no Docker socket**, bound into
    `StackPlan` by hash. Its service joins the app's `internal` network as an `external` one (a
    Swarm service can, without `attachable`) and dumps with the database's own client. A schedule
    that would have to stop a service (SQLite, files, `snapshotStop`, `snapshot: "stopped"`) stays
    refused on Portainer Swarm, and the message says to take that snapshot by hand.

### D5. HTTP Basic Auth (`security.basicAuth`, Wave 2) & fixing `tmpfs:` mounts (Wave 1)

- **Fix the `tmpfs:` bug in `renderSwarmStack` (Wave 1, `T11302`; a bug on `main`, named in the pull
  request):** `packages/iac-templates/src/swarm/stack.ts:1129`
  currently renders top-level `tmpfs: ["/data", "/config"]` on Caddy (and `statusService`), which
  `docker stack deploy` silently ignores (`docker/cli` `cli/compose/convert/service.go`). Convert
  all Swarm tmpfs entries to long-syntax `volumes: [{ type: "tmpfs", target: ... }]`.
  `isSwarmStatusService` keeps recognising the status service of a stack deployed before the fix.
- **Basic Auth on Swarm:** reuse Portainer standalone's `OPSCREW_BASIC_AUTH` (`<user>:<bcrypt>`)
  entrypoint pattern (`packages/iac-templates/src/portainer-target/stack.ts:623-665`):
  - Pass `OPSCREW_BASIC_AUTH` via stack `Env` (Portainer Swarm) or stdin stream in
    `assembleOwnSwarmValues` (Own Swarm) — never in Swarm `configs:`.
  - Render the Caddyfile (or Nginx/OpenLiteSpeed) auth include at container startup into a
    long-syntax `{ type: "tmpfs", target: "/run/opscrew-auth" }` mount, exempting `app.healthPath`
    and `/.well-known/opscrew-version`.
  - Remove the refusal in `packages/iac-templates/src/swarm/stack.ts:408-413`.

### D6. Cloudflare Access (`security.cloudflareAccess`) on Swarm (Wave 2)

- **Portainer Swarm:** `provision/portainer-flow.ts` already runs the Cloudflare IaC root. Remove
  the refusal in `ignored.ts:83-89`, and ensure the rendered Cloudflare Access application rules
  include the same `/.well-known/opscrew-version` bypass (matching standalone Portainer) so
  GitHub Actions' staged deploy check continues to read the version endpoint when Cloudflare
  Access is enabled.
- **Own Swarm:** wire the optional Cloudflare Terraform/OpenTofu root into `provisionOwnSwarm`
  (and `destroyOwnSwarm`) when `dns.provider === "cloudflare"` and `security.cloudflareAccess` is
  set (reusing the same Cloudflare root renderer as Portainer). When `target.access === "public"`,
  emit a clear design/provision warning that OpsCrew does not edit Swarm node firewalls, so the
  user must block direct origin access on ports 80/443 outside Cloudflare IPs (or use Tunnel
  mode).

### D7. Pull-request previews (`environment.previews`) on Own Swarm (Wave 2)

- **Per-PR isolated Swarm stack:** each pull request deploys as `opscrew-<app>-pr-<N>` with its
  own `edge`/`internal` overlay networks, `replicas: 1`, and `dataNodeId`-pinned preview database
  / stateful services, routed through the preview Swarm's edge proxy.
- **Target-enforced ADR 0026 bounds (no raw Docker/Portainer credentials in CI):**
  - **Own Swarm:** a dedicated forced-command SSH key
    (`restrict,command="/usr/local/libexec/opscrew-swarm-preview <app>"`) on the preview Swarm
    manager verifies the hashed preview recipe (max concurrent PR stacks, strict `opscrew-<app>-pr-<N>`
    stack prefix, memory cap, TTL cleanup, refusal to touch non-preview stacks) before running
    `docker stack deploy` / `docker stack rm`. The helper renders the stack file itself from the
    approved recipe. From CI it accepts only a pull request number and an image digest, and refuses
    anything else: a stack file, an option, a path.
  - Preview stacks are never allowed on a production environment's Swarm unless explicitly opted in
    per ADR 0026.
- **Portainer Swarm: refused for now, on hold for the founder (`T11327`).** Portainer's stack webhook
  can only redeploy one pre-existing stack, and creating per-PR stacks from CI would need a
  `PORTAINER_API_KEY` there, which ADR 0026 and Principle I forbid. The alternative, a static
  preview-gate service on the manager, would hold the manager's Docker socket behind one bearer
  token: a new standing right ADR 0026 doesn't cover. The refusal says so and points to previews on
  an own Swarm or a server.

### D8. Companion `tmpfs`, Own Swarm buckets, and Own Swarm deploy tags (Wave 2)

- **Companion `tmpfs` (`companions[].tmpfs`):** `packages/plan-schema/src/companions.ts:345`
  declares plain container paths without `uid`/`mode`. In `renderSwarmStack`
  (`packages/iac-templates/src/swarm/stack.ts:1016-1030`), map each entry to
  `{ type: "tmpfs", target: path }` alongside the existing `/dev/shm` `shmSizeMb` tmpfs mount,
  remove the refusal in `ignored.ts:76-82`, and note in design that tmpfs usage counts toward the
  companion's `memoryMb` cgroup limit.
- **Own Swarm OpsCrew-created buckets (`storage.objectStorage`):** wire `applyStorage` (and
  teardown in `destroyOwnSwarm`) into `packages/agents/src/provision/own-swarm.ts` (matching
  `portainer-flow.ts:998, 1234`), inject the derived S3 env vars into `assembleOwnSwarmValues`
  (streamed on stdin), and remove the Own Swarm refusal in `ignored.ts:140-146`.
- **Own Swarm deploy tags (`cicd.deployTags`):** because Own Swarm's CI workflow only builds
  `opscrew-<env>.next` and never deploys, create the annotated Git deploy tag (via GitHub API
  using the operator's existing GitHub token) in `opscrew provision` **immediately after**
  `waitSwarmHealthy` confirms the new digest is running cleanly. Remove the refusal in
  `ignored.ts:147-153`.

### D9. Add-ons and non-Caddy web servers on Swarm (Wave 2)

- **Dedicated stacks/services for add-ons:**
  - Each enabled add-on deploys in its own Swarm stack (`opscrew-monitoring`, `opscrew-beszel`,
    `opscrew-grafana-cloud`, `opscrew-gitea`, `opscrew-headscale`, and on Own Swarm only
    `opscrew-portainer`) so add-on lifecycle never disrupts app deploys.
  - **Global monitoring agents:** Grafana Alloy (`observability.monitoring`,
    `observability.grafanaCloud`) and Beszel agent (`observability.beszel`) run with
    `deploy.mode: global` (omitting `replicas`), placement constraint `node.platform.os == linux`,
    read-only `/proc` and `/sys` bind mounts, and **no** `network_mode: host` (unsupported by
    `docker stack deploy`). Alloy uses `discovery.dockerswarm` on the manager + per-node scraping;
    Beszel agent connects via WebSocket to the hub over the add-on's overlay network.
  - **Never the raw Docker socket, not even `:ro`:** a read-only mount doesn't limit what can be asked
    through a socket. Each agent reads Docker through an allowlist proxy, as `addons/proxy.ts` and
    `swarm-status` do, with only the read calls that agent needs. The proxy is the one service that
    mounts the socket, runs on each node beside the agent and publishes no port.
  - **A second app on the same Swarm:** an add-on's stack belongs to the Swarm, not to one app. An app
    that turns the add-on on puts the label `dev.opscrew.addon.<addon>` on its own `app` service. When
    the stack is there already, provision reuses it as it is. Turning the add-on off, or destroying
    an app, removes the stack only when no other stack's service has that label; otherwise it stays,
    and the plan says which apps use it.
  - **Stateful hubs/UIs:** Grafana/Prometheus/Loki, Beszel hub, Gitea, Headscale, and Portainer
    (Own Swarm only) run `replicas: 1`, `order: stop-first`, pinned to `dataNodeId`.
  - **Portainer Swarm caveats:** `portainer` add-on stays refused on `target.provider === "portainer"`
    (user already runs Portainer); design notes that stacks with host bind mounts (`/proc`,
    `/sys`, the proxy's `/var/run/docker.sock`) require a Portainer Admin token or
    `AllowBindMountsForRegularUsers`.
- **Non-Caddy web servers (`target.edge`: `nginx` | `openlitespeed`):**
  - Add optional `edge: EdgeSchema.optional()` to `PortainerTargetSchema` (valid only when
    `target.swarm === true`; defaults to `"caddy"` when absent so existing plans stay unchanged).
    `OwnTargetSchema` already has `edge: EdgeSchema`.
  - Render the selected edge (`nginx` or `openlitespeed`) as a dedicated Swarm edge service on the
    `edge` overlay network (or separate edge stack `opscrew-<app>-edge` attached to an `external`
    overlay when shared — default to a dedicated per-app edge service/stack with zero cross-app
    coupling so each app's `/.well-known/opscrew-version` volume and TLS certs stay isolated to
    that app's `dataNodeId`).
  - **Nginx:** renders `resolver 127.0.0.11 valid=10s ipv6=off;` with variable-based `proxy_pass`
    (or `upstream` `resolve`), `auth_basic` from tmpfs when `security.basicAuth` is set, and
    serves `/.well-known/opscrew-version` from `${VERSION_VOLUME}:ro` without Basic Auth.
  - **OpenLiteSpeed:** reuses ADR 0031's PID-1 wrapper with `init: true`, page cache off by
    default, serves `/.well-known/opscrew-version` from `${VERSION_VOLUME}:ro`, and documents
    graceful reload on stack redeploy.
  - **TLS for Nginx & OpenLiteSpeed:** supports Cloudflare Tunnel (HTTP on `edge`), Cloudflare
    Origin Certificate (rendered from env into a `type: tmpfs` mount at startup), or a
    `dataNodeId`-pinned `certbot` webroot renewal sidecar sharing the certs volume with reload
    signalling.

### D10. Public ports and containerized game servers on Swarm (Wave 3)

- **Schema (`packages/plan-schema/src/public-ports.ts`):** add optional
  `publishMode: z.enum(["host", "ingress"]).optional()` to `PublicPortSchema`. Refused on
  non-Swarm targets. On Swarm targets, omitted `publishMode` defaults to `"host"` (preserving real
  client source IPs for games and mail).
- **Rendering (`packages/iac-templates/src/swarm/stack.ts`):**
  - Render `app.publicPorts` and `companions[].publicPorts` in Compose v3.8 long syntax:
    `{ target: containerPort ?? port, published: port, protocol, mode: publishMode ?? "host" }`.
    Never emit `host_ip` (Docker Swarm ignores it).
  - Any service (`app` or companion) with a `mode: host` port MUST be rendered with `replicas: 1`,
    `pinned: true` (`node.id == <dataNodeId>`), and `stopFirst: true` (`order: "stop-first"`) so
    rolling updates release the host port before the replacement task binds it.
  - Services with only `mode: ingress` ports may keep `start-first` and multiple replicas (when
    otherwise stateless), with a design note that client source IP is SNATed by Swarm's routing
    mesh.
- **Port conflict inspection:** extend `parseSwarmPublishedPorts`
  (`packages/connectors/ssh-host/src/swarm.ts`) and Portainer inspection
  (`packages/connectors/portainer/src/inspect.ts`) to inspect every declared `(port, protocol)`
  pair across `app.publicPorts` and `companions[].publicPorts`, distinguishing `tcp` from `udp`.
- **Containerized game servers on Swarm:**
  - Lift the Swarm refusal for containerized `gameServer` plans (`gameServer.runtime` != `"linuxgsm"`
    and `gameServer.agent?.enabled !== true`) once public ports are wired.
  - Enforce `replicas: 1`, `dataNodeId` pin, `stop-first`, `mode: host` on all game public ports,
    and internal-only RCON (`internal` overlay).
  - Design summary and `docs/guide/docker-swarm.md` state plainly that on multi-node Swarms,
    `mode: host` listens only on `dataNodeId`, so game DNS records must point to `dataNodeId`.
  - Keep `gameServer.runtime: "linuxgsm"` refused (requires host OS packages/systemd) and keep
    `gameServer.agent` refused on Swarm with a plain explanation (host systemd/Docker-socket
    scoping is follow-up work after Wave 4's scale-gate pattern is approved).

### D11. Swarm autoscaling architecture (Wave 4 — HOLD)

> **BLOCKED:** Implementation of D11 (`T11319`–`T11325`) is on **HOLD** until the founder
> approves the ADR 0042 amendment and Constitution Principle I wording below.

- **Policy schema (`packages/plan-schema/src/controller-policies.ts`):** add
  `SwarmAutoscalePolicySchema` wired to `scaling.swarmAutoscale` on `DeployPlanSchema` (valid only
  on Swarm targets; reuses `MetricTriggerSchema` and `WorkerBacklogTriggerSchema` while omitting
  server-name lists `statelessCopies`/`copies`):
  - `app`, `environment`, `billing: z.literal("kept")`, `monthlyBudgetCap`;
  - optional `web`: `{ minCopies, maxCopies, cooldownSeconds, triggers, allowScaleInRemoval }`;
  - optional `workers`: array of `{ worker, minCopies (0..50), maxCopies, cooldownSeconds,
    backlog, allowScaleInRemoval }`;
  - at least one of `web` or `workers` required; single-instance services (`app.single`,
    `worker.single`, `cron`, `recreate`, local volumes, `mode: host` ports) refused.
  - Keep Compose server `AutoscalePolicySchema` and `WorkerAutoscalePolicySchema` 100% strict and
    unchanged (refused on Swarm targets with a hint pointing to `scaling.swarmAutoscale`).
- **Decision evaluator (`packages/controllers/src/swarm-autoscale.ts`):** pure function
  `evaluateSwarmAutoscaleDecision` reusing ADR 0042's sustained-window, cooldown, lease, and
  budget math, bundled into `@opscrew/controllers` (`decision-cli.ts` / `bundle.ts`) and run in a
  no-network `--read-only` container (Own Swarm) or embedded in the read-only scale-gate image
  (Portainer Swarm).
- **Target-enforced scale-gate (both targets):**
  - **Own Swarm:** systemd service + timer (`opscrew-swarm-autoscale@<app>`) + root-owned recipe
    JSON + root-owned SHA-256 drop-in on the manager (`dataNodeId`), installed by `SwarmHostPlan`
    (with optional forced-command helper `opscrew-swarm-scale <app>` when invoked remotely). Holds
    no cloud, registry, or GitHub token.
  - **Portainer Swarm:** a **separate static (string-created, non-Git, non-webhook) stack**
    `opscrew-<app>-scaler` pinned strictly to `node.id == <dataNodeId>` and `node.role == manager`,
    `read_only: true`, `cap_drop: ["ALL"]`, no published ports, `internal: true` network, holding
    an immutable content-hashed Swarm `config` recipe bound into `stackPlanHash`, and holding
    **NO `PORTAINER_API_KEY`**. Because it is not Git-deployed and has no webhook, pushing to the
    repository or `opscrew-deploy` branch cannot alter its image, code, or recipe.
  - **Strict mutation invariant:** on every tick, the scale-gate verifies recipe SHA-256, takes
    the exclusive lock + on-target lease, writes `lastScaleAtMs` before mutating, inspects
    `GET /services/<stack>_<svc>`, asserts `Spec.Labels["com.docker.stack.namespace"] === "opscrew-<app>"`,
    service in recipe allowlist, `Spec.Mode.Replicated !== null`, and `minCopies <= target <= maxCopies`,
    then calls `POST /services/{id}/update?version=<Service.Version.Index>` modifying **only**
    `Spec.Mode.Replicated.Replicas` (single retry on HTTP 409 after re-inspecting).
- **Cluster-wide metrics & worker backlog:**
  - Multi-node Swarm (`Swarm.Nodes > 1`): deploy a read-only `deploy.mode: global`
    (`node.platform.os == linux`) metrics collector service on an `internal: true` overlay network;
    the scale-gate scrapes all task IPs via Swarm embedded DNS `tasks.<collector>` and filters
    strictly to `com.docker.stack.namespace == opscrew-<app>`.
  - Single-node Swarm (`Swarm.Nodes === 1`): read local manager `/containers/{id}/stats` directly
    without deploying a global collector.
  - Worker queue backlog: run the recipe's hashed backlog command in a short-lived container of
    the app's currently running digest (`--read-only --cap-drop ALL --network <stack>_internal`,
    timeout `5..30s`, max 64 bytes stdout, stderr dropped, raw output never logged).
- **Preserving autoscaled replicas across `docker stack deploy`:**
  - **Own Swarm:** `renderSwarmStack` uses `${OPSCREW_APP_REPLICAS}` (and
    `${OPSCREW_WORKER_<NAME>_REPLICAS}`) when `scaling.swarmAutoscale` is enabled. During
    `opscrew provision`, OpsCrew acquires `.swarm.lock`, reads live service replica counts from
    Swarm, clamps each to `[minCopies, maxCopies]`, shows them in the plan summary, and streams
    them on stdin so deploys preserve current scale without fighting the autoscaler.
  - **Portainer Swarm:** Portainer redeploys from the Git stack YAML (which carries `minCopies`).
    The scale-gate detects `UpdateStatus.State === "updating"` (or a hold marker) and yields
    until the deploy settles, then scales back up if load remains above threshold. Design and the
    guide state plainly that Portainer Git redeploys briefly return to `minCopies` during rollouts.
- **Audit, status, and alerts:** every action/refusal appends a JSON line to `actions.log`
  (`/srv/apps/<app>/.controllers/actions.log` on Own Swarm; `<stack>_scaler_state` volume on
  Portainer Swarm, readable via `swarm-status`), ingested once into the user's audit log by
  `opscrew status` and alerted through the existing scheduled check / uptime report channels.

### D12. Remaining refusals & exhaustive `plan-fields.test.ts`

- Keep explicit refusals in `packages/iac-templates/src/swarm/ignored.ts` and `stack.ts` for:
  - `servers` / `app.servers` / `workers[].servers` / `services[].server` / `services[].replica`
    ("nodes belong to the Swarm");
  - `security.sshAllowedCidrs` & `target.home` ("firewall and SSH rules belong to the Swarm's own
    nodes");
  - `network` (updated message: "a Docker Swarm already provides private overlay networks across
    all its nodes; set `target.overlayEncrypted: true` if you want IPsec encryption across nodes");
  - `gameServer.runtime: "linuxgsm"` and `gameServer.agent`;
  - non-Swarm `scaling.*` fields (`loadBalancer`, `canary`, `crashLoopRollback`, `autoscale`,
    `workerAutoscale`, `pool`).
- Every wave updates `packages/iac-templates/src/swarm/plan-fields.test.ts` so every field in
  `plan.schema.json` for Swarm targets is explicitly classified and tested.

---

## Shared files

Per `AGENTS.md`, every change to a shared file is listed below before implementation starts.
**`pnpm-lock.yaml` requires NO changes** (no new external or workspace dependencies).

| Shared file / package | Wave & Task | Exact change |
|---|---|---|
| `packages/plan-schema/src/plan.ts` | Wave 1 (`T11301`) | Add optional `app.replicas` (`1..50`, Swarm-only + stateless cross-checks) and optional `target.overlayEncrypted: z.literal(true)` on `OwnTargetSchema` and `PortainerTargetSchema` (Swarm-only). |
| `packages/plan-schema/src/plan.ts` | Wave 2 (`T11307`) | Lift Swarm refusal of `storage.volumes[].snapshot: "stopped"` and `deploy.snapshotStop` / `snapshots`; add optional `edge: EdgeSchema.optional()` on `PortainerTargetSchema` (Swarm-only, defaults to `"caddy"`). |
| `packages/plan-schema/src/public-ports.ts` & `plan.ts` | Wave 3 (`T11316`) | Add optional `publishMode: z.enum(["host", "ingress"])` on `PublicPortSchema` (Swarm-only; default `"host"` on Swarm); allow `publicPorts` + containerized `gameServer` on Swarm targets. |
| `packages/plan-schema/src/controller-policies.ts` & `plan.ts` | Wave 4 — HOLD (`T11320`) | Add `SwarmAutoscalePolicySchema` and `scaling.swarmAutoscale` on `ScalingSchema` (Swarm-only); extend `controllerInstallIssues` for Swarm targets under the approved ADR 0042 amendment. |
| `packages/plan-schema/schemas/plan.schema.json` | Waves 1, 2, 3, 4 (`T11301`, `T11307`, `T11316`, `T11320`) | Regenerated from `plan-schema` (`pnpm --filter @opscrew/plan-schema run generate` / schema sync test). |
| `packages/controllers/src/generated/bundle.ts` | Wave 4 — HOLD (`T11320`) | Regenerated decision bundle adding `evaluateSwarmAutoscaleDecision` and `SwarmAutoscalePolicySchema` (existing Compose decisions byte-identical). |
| `docs/adr/0045-swarm-host-plan.md` (Own Swarm) & `docs/adr/0012-portainer-target.md` addendum (Portainer) | Wave 2 (`T11309`, `T11312`, `T11313`) | Each records what its decision changes there: snapshots and drills, previews (Own Swarm; why Portainer Swarm stays refused), add-ons and their Docker proxy. |
| `packages/contracts/` | None | **No changes required** (existing `RemoteExec` and `ApprovalGate` contracts suffice). |
| `packages/providers/registry/` | None | **No changes required.** |
| `pnpm-lock.yaml` | None | **No changes required** (no new dependencies or workspace links). |
| `docs/adr/0042-scaling-controllers.md` & `.specify/memory/constitution.md` | Wave 4 — HOLD (`T11319`, lead) | Proposed amendments below; **must be approved by Mihailo before Wave 4 starts.** |

---

## Proposed ADR 0042 & Constitution Principle I Amendments (Wave 4 Gate)

> **HOLD:** Wave 4 (`T11319`–`T11325`) is **BLOCKED** until the founder (Mihailo) reviews and
> approves the exact wording below (including the single isolation choice in the Constitution
> amendment) and `T11319` lands on `main`.

### 1. Proposed Amendment to `docs/adr/0042-scaling-controllers.md`

```markdown
## Amendment: Bounded autoscaling on a Docker Swarm (2026-12-XX, feature 113; approved by the founder, 2026-12-XX)

D4 placed Portainer and Docker Swarm outside version 1's scope because version 1 starts and stops
Docker Compose containers on named `app.servers`. A Docker Swarm manages copies natively through
`deploy.replicas` on its services, without named extra servers. This amendment extends the
bounded autoscaling controller to a user's own Docker Swarm (ADR 0045) and a Swarm environment
in Portainer (ADR 0012 addendum), keeping every Principle I guarantee intact.

1. **Why neither a Portainer API token nor the app's Git stack may scale services.**
   - Docker Engine / Swarm has no per-service RBAC, and Portainer's Docker proxy
     (`POST /endpoints/{id}/docker/services/{id}/update`) allows any caller who can scale a
     service to overwrite its image, command, environment, secrets, ports, or arbitrary replica
     counts. A Portainer API token therefore cannot enforce a recipe's bounds and is NEVER given
     to the autoscaler.
   - Placing a container that mounts `/var/run/docker.sock` inside a Git-deployed or
     webhook-updatable app stack would let anyone who can push to the deploy branch rewrite the
     stack YAML and gain Swarm manager authority. That is forbidden.
2. **Where the Swarm autoscaler runs (target-enforced scale-gate).**
   - **Own Swarm (SSH):** a local systemd service and timer (`opscrew-swarm-autoscale@<app>`) on
     the Swarm manager (`dataNodeId`), installed by a hash-approved `SwarmHostPlan`, with a
     root-owned recipe file and root-owned SHA-256 drop-in (matching D1 and D6). Where triggered
     remotely, a forced-command SSH key (`restrict,command="/usr/local/libexec/opscrew-swarm-scale <app>"`)
     runs only that helper. It holds no cloud, registry, or GitHub credential.
   - **Portainer Swarm:** a **separate static (string-created, non-Git, non-webhook) stack**
     `opscrew-<app>-scaler`, pinned to `node.id == <dataNodeId>` and `node.role == manager`,
     running `read_only: true` with `cap_drop: ["ALL"]`, no published ports, an `internal: true`
     network, and an immutable content-hashed Swarm `config` recipe bound into `stackPlanHash`.
     It holds **no `PORTAINER_API_KEY`** and no external credential.
3. **Strict replicas-only mutation and concurrency.**
   - Every run checks the recipe's SHA-256, acquires the exclusive lock and on-target lease,
     writes `lastScaleAtMs` before acting, inspects `GET /services/<stack>_<svc>`, asserts
     `Spec.Labels["com.docker.stack.namespace"] === "opscrew-<app>"`, allowlisted service name,
     `Spec.Mode.Replicated !== null`, and `minCopies <= target <= maxCopies`, and sends
     `POST /services/{id}/update?version=<Service.Version.Index>` changing **only**
     `Spec.Mode.Replicated.Replicas` (retrying once on HTTP 409 after re-inspecting).
   - It never modifies images, commands, env, secrets, ports, placements, or services outside
     `opscrew-<app>`.
   - Single-instance services (`app.single`, `worker.single`, `cron`, `recreate`, local volumes,
     `mode: host` public ports) are refused.
4. **Metrics and worker backlogs.**
   - On multi-node Swarms (`Swarm.Nodes > 1`), a read-only `deploy.mode: global`
     (`node.platform.os == linux`) metrics collector on an `internal: true` overlay network
     exposes container CPU/memory stats across all nodes (scraped via `tasks.<collector>` and
     filtered to `com.docker.stack.namespace == opscrew-<app>`). Single-node Swarms read local
     manager stats directly.
   - Worker backlog commands (feature 100) run in a short-lived `--read-only --cap-drop ALL`
     container of the app's currently running digest attached to `<stack>_internal` with a
     5–30 s timeout and 64-byte output cap; raw output is never logged.
5. **Deploys and draining.**
   - On Own Swarm, `opscrew provision` holds `.swarm.lock`, reads current live replicas (clamped
     to `[minCopies, maxCopies]`), and passes them into `docker stack deploy` so deploys preserve
     autoscaled counts.
   - On Portainer Swarm, the scale-gate yields while `UpdateStatus.State === "updating"` and
     reconciles once the rolling update finishes; the guide and design summary state plainly that
     Portainer Git redeploys briefly reset to the stack YAML baseline (`minCopies`) until the
     next evaluation tick.
   - Scale-in relies on SwarmKit endpoint removal plus `stop_grace_period` (`deploy.drainSeconds`
     for web; `stopGraceSeconds` for workers).
6. **Budget, approval, records, and alerts.**
   - Swarm autoscaling runs with `billing: "kept"` (scaling containers on existing Swarm nodes
     changes no server bill; adding Swarm nodes on demand is out of scope).
   - Installing or changing any bound requires a hash-approved `SwarmHostPlan` or `StackPlan`
     with typed `<app>-<env>`, and `allowDestroy: true` whenever `allowScaleInRemoval` is true.
   - Actions and refusals append to `actions.log`, are copied once into the user's audit log by
     `opscrew status`, and alert through the existing check/report channels.
7. **Isolation and mandatory disclosure.**
   - [Pending founder decision on Option A vs Option B in Constitution Principle I below.]
   - The plan, design summary, and guide state plainly:
     > The Swarm autoscaler runs on your Swarm manager (`dataNodeId`) as [a local systemd service /
     > a separate static non-Git Portainer stack `opscrew-<app>-scaler`]. It holds no Portainer,
     > cloud, GitHub, or registry credential, checks its hashed recipe on every run, and changes
     > only the replica counts of `opscrew-<app>`'s allowlisted services within `[min, max]`.
     > Because Docker Swarm has no per-service access control, the scale-gate uses the manager's
     > Docker socket (`/var/run/docker.sock`); anyone with root on the Swarm manager, in its
     > `docker` group, or with Portainer administrator access can exceed the recipe's limits or
     > reach other stacks on the Swarm. With worker queue triggers, whoever can change the app's
     > image can change what the backlog command prints, and so when it scales, but never past
     > the approved counts.
```

### 2. Proposed Amendment to `.specify/memory/constitution.md` (Principle I — Version `1.18.0`, MINOR)

Add the following paragraph directly after the existing scaling-controller isolation paragraph in
Principle I (after line 75 of `.specify/memory/constitution.md`), settling one explicit founder
choice between **Option A** and **Option B**:

> **Founder decision needed before merging `1.18.0`:**
> - **Option A (strictest — mirrors ADR 0042 D4's shared-server refusal):** Refuse installing
>   the Swarm autoscaler if inspection finds any other stack on the Swarm (`otherStacks.length > 0`).
> - **Option B (recommended for real-world Portainer/Own Swarms):** Allow multi-stack Swarms
>   when the scale-gate holds no external/Portainer credential, is deployed outside any
>   Git/webhook-updatable stack with an immutable hash-approved recipe, enforces namespace +
>   allowlist + `[min, max]` + replicas-only mutations on the target, and discloses plainly that
>   the manager Docker socket is reachable by manager root / `docker` group / Portainer admins.

Proposed text (shown for **Option B**, with the single-sentence swap for **Option A** noted):

```markdown
- On a Docker Swarm the user already runs (over SSH or in Portainer), a standing scaling recipe
  MAY scale the approved app's allowlisted replicated web and worker services within its approved
  minimum and maximum replica counts through a dedicated, hash-approved scale-gate on the Swarm
  manager (a local systemd unit or forced-command helper on an own Swarm, or a separate static,
  non-Git, non-webhook stack on Portainer). The scale-gate MUST hold no Portainer, cloud, GitHub
  or registry credential, MUST verify its immutable recipe hash on every run, and MUST mutate
  only `Replicas` on allowlisted services carrying `com.docker.stack.namespace = opscrew-<app>`
  within `[min, max]`. Because Docker Engine has no per-service access control, the scale-gate
  reaches the manager's Docker socket; [Option B: it MUST NEVER run inside a Git-deployed or
  webhook-updatable stack, and the plan, design summary and guide MUST state plainly that anyone
  with root on the Swarm manager, in its `docker` group or with Portainer administrator access
  can use that socket beyond the recipe's limits and across other stacks on the Swarm.]
  [Option A alternative: installation MUST be refused when any other stack is present on the
  Swarm, and the plan, design summary and guide MUST state plainly that anyone with root on the
  Swarm manager, in its `docker` group or with Portainer administrator access can exceed the
  recipe's limits.]
```

---

## Wave order and pull requests

| Wave | Scope | Pull request strategy | Status |
|---|---|---|---|
| **Wave 1** | Fixed web copies, opt-in overlay encryption, the `tmpfs:` fix, `#631` service password rotation | One PR (`T11301`–`T11306`) | In progress |
| **Wave 2** | `#670` features (snapshots/schedule/restore, Basic Auth, Cloudflare Access, Own Swarm PR previews, companion `tmpfs`, Own Swarm buckets & deploy tags, add-ons with global monitoring agents, Nginx/OpenLiteSpeed, remaining refusals) | Two PRs: `T11307`–`T11311`, then `T11312`–`T11315` | After Wave 1 |
| **Wave 3** | Public ports (`mode: host` / `mode: ingress`) + containerized game servers | One PR (`T11316`–`T11318`) | After Wave 2 |
| **Wave 4** | Swarm autoscaler (web + worker queue, global metrics collector, deploy replica preservation) | **HOLD** — `T11319` (ADR + Constitution PR by lead) first, then one PR (`T11320`–`T11325`) | **BLOCKED on ADR 0042 amendment & Mihailo's approval** |
| **Held** | Pull-request previews on a Portainer Swarm (`T11327`) | None until the founder decides | **HOLD** |
| **Later** | Live `OPSCREW_DOCKER_TESTS=1` verification of `research.md` R7 `UNVERIFIED` items | Follow-up verification PR (`T11326`) — **does NOT hold up `0.2.18`** | Later |
