# Plan: Copies and autoscaling on a Docker Swarm (113)

**Feature:** `113` · **Baseline:** `main` (`dcd800607`, OpsCrew 0.2.18) · **Research:**
[research.md](research.md)

## Constitution check

- **I (safety gate on every mutation):**
  - Waves 1–3 introduce **no** new standing approval beyond existing ADR 0026 (previews on an own
    Swarm) and ADR 0034 (scheduled restore drills), both enforced on the Swarm target and installed by
    hash-approved `SwarmHostPlan` / `StackPlan` with `allowDestroy` + typed confirmation where
    data or copies are removed.
  - **Wave 4:** a standing approval of its own, allowed by the amendments of 2026-12-28 to ADR 0042
    and Principle I (Docker Engine has no per-service access control, so the scale-gate and what it
    can reach are named there).
  - **Wave 5:** previews on a Portainer Swarm use ADR 0026's standing approval through a preview gate
    (the amendment of 2026-12-30, approved by the founder). Principle I names the gate and its limits
    since `1.19.0`, since it reaches the manager's Docker socket.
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
  CLI/API, and fake Portainer HTTP clients. The live Docker Swarm and Portainer 2.45.2 checks of
  `research.md` R7 (`T11326`) and the fixes of what they found are part of release `0.2.18`.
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
  - Preview stacks are never allowed on a Swarm that runs a production environment. Another named
    environment's Swarm needs ADR 0026's opt-in.
- **Portainer Swarm: a preview gate (approved by the founder, 2026-12-30; Wave 5, `T11327`–`T11333`).**
  Portainer's stack webhook can only redeploy one pre-existing stack, and creating per-PR stacks from
  CI would need a `PORTAINER_API_KEY` there. The gate takes the forced command's place, under the
  terms of ADR 0026's amendment of 2026-12-30.

#### The gate stack

One static stack, `opscrew-<app>-preview-gate`, string-created in Portainer. Everything in it is
pinned to `node.id == <dataNodeId>`, the Swarm's one manager.

| Service | What it does | What it can reach |
|---|---|---|
| `cloudflared` | Dials out to Cloudflare | Caddy, on the `tunnel` network |
| `caddy` | Serves `pr-<n>-<random>.<domain>` and `gate.<domain>` | The previews, on `opscrew-<app>-preview-edge`; the front, on the internal `gate` network |
| `gate` | The front: checks the token, the size, the rate and the request's form | Two small folders it shares with the runner. **No Docker socket**, no internet |
| `runner` | Runs the approved recipe's program for each request, and hourly for idle previews | The manager's Docker socket. Its one network, `alone`, has nothing else on it and no way out (`internal`); no port |

- **Why two halves.** The part that reads bytes from the internet has no Docker access, and the part
  with Docker access can't be reached from a network and can't reach one. A request crosses as one
  file of at most 128 bytes in a folder only the front writes; the answer comes back in a folder only
  the runner writes. The runner treats the front as hostile: it checks the request again, with the
  same program as on an own Swarm. A bug in the front's HTTP handling therefore gives an attacker the
  gate's three requests, not the Swarm.
- **Why the runner has a network of its own.** Docker Swarm starts no service without one: it refuses
  Docker's `none` ("network none not found", seen on Docker 28 with Portainer 2.45.2, 2026-12-30). The
  container test tries the internet, the manager and the front from it, and reaches none.
- **One source for the rules.** The runner runs `opscrew-swarm-preview`, the own Swarm's helper,
  unchanged in form: same grammar, bounds, recipe manifest, cap, lifetime and cleanup. What the gate
  needs and the helper lacked goes into the shared helper, so an own Swarm gets it too:
  - every service and volume of a preview carries `dev.opscrew.preview=<app>`, and the helper refuses
    to update or remove a stack or volume of that name without it (`refused label`);
  - every request is recorded, `list` and the refused ones included. What a refused request said is
    never written, only why it was refused. The front records what it refuses itself: a wrong token, path,
    method, size or form. Wrong tokens beyond 60 a minute get `429` and no line each, so that guessing
    can't fill the record;
  - a preview is `removed` only when its data is gone. After `docker stack rm` the helper waits as long as
    the recipe lets a container stop, and 30 seconds more, for the stack's containers and labelled
    volumes to go. When something is left it keeps the preview's record and answers `failed remove`, and
    the hourly cleanup tries again. The own Swarm's removal by `opscrew destroy` waits the same way;
  - a removal is recorded first (`.remove-<n>`), before anything waits. The `up` that still runs for that
    pull request sees it between its stages and removes the preview at its end. A `down` that can't wait
    for it answers `removing <n>`, and the pull request's comment says that the preview will be removed;
  - each pull request has a lock of its own, removed with its preview. The hourly cleanup skips a preview
    whose lock is held, instead of waiting for it.
- **The recipe** travels in Swarm configs named by their content (`sha256`), so the approved plan's
  hash binds each byte; the runner unpacks it into memory and the helper checks it against its
  manifest before each request. The preview environment's own values reach only the runner, as the
  stack's environment in Portainer, never a config or the stack file.
- **Lost work.** A request is safe to repeat: `up` with the same digest and `down` of a preview that is
  gone both end the same way. The two folders are memory only. A request whose work a restart of the
  runner cut off starts again, as long as its folder stands.
- **Four at once.** The runner works on up to 4 requests, so that one long `up` holds nobody else up;
  the helper's lock per pull request keeps two for the same one apart. The front lets 8 wait.
- **Caddy keeps one capability,** `NET_BIND_SERVICE`: its program carries it and doesn't start without.
- **The record** (`previews.log` in the runner's volume, one line a request, without values or
  addresses) is printed in the runner's container log too: `opscrew logs --service runner` shows it.
- **Closing.** `opscrew destroy` first has the runner close: it takes no more requests and removes
  every preview with its data. Then the stack goes. The front isn't stopped on its own before that: a
  request it still hands over stays unanswered.

#### How GitHub reaches it

`https://gate.<preview domain>/v1/previews`, a `POST` with `Authorization: Bearer <token>` and one line
of text (`up 12 sha256:…`, `down 12` or `list`): GitHub → Cloudflare → the Cloudflare Tunnel → Caddy →
the front.

- **Only through the tunnel:** `target.web.mode` must be `"tunnel"` with previews. Previews already
  need Cloudflare's proxy, and with the tunnel the Swarm opens no port and publishes no address, so
  nothing reaches the gate around Cloudflare. The other web modes are refused with that reason.
  secops' tunnel policy knows the gate's two routes (`gate.<domain>` and `*.<domain>` to Caddy) and
  still blocks any other.
- **A long `up`:** Cloudflare ends a request that is silent for about 100 seconds, so the front sends
  an empty line every 10 seconds until the runner has answered. The last line is the exit code.
- **Cloudflare Access** on the previews (`security.cloudflareAccess`) would stop GitHub at the login
  page, so `gate.<domain>` gets a bypass and stays protected by its token.

#### Threats

| Threat | What limits it |
|---|---|
| Someone finds the gate's address | It isn't secret. Without the token every request gets the same `401` before its body is read, and refused tokens have a rate limit of their own, so guessing can't use up GitHub's |
| The token leaks, or someone who can push a branch reads it | They can start, replace or remove previews within the recipe, with an image that is already in this repository's package. No other stack, no other image, no Docker or Portainer access. `opscrew rotate preview-token` makes a new one, with a new approval |
| Cloudflare, which ends TLS, sees the token | As with every app behind Cloudflare. The token's reach is the row above |
| A preview's code attacks the gate from inside | Previews join only `opscrew-<app>-preview-edge`. The front, the runner and the tunnel's traffic are on networks no preview is on, so a preview can't read the token on its way; it can ask Caddy for the gate's address like anyone else |
| The front is broken into | Three requests, one file at a time, each checked again by the runner |
| The runner is broken into, or its socket reached | **The whole Swarm, every other stack and its secrets.** The approval says so. Hence no way in or out by network, no port, a read-only root, no capability, pinned images, and never a Swarm that runs production |
| A flood of requests | 128 bytes, 30 requests a minute (60 for refused tokens), 8 waiting, 4 at once; more get `429` or `503`, after which the workflow asks again for about ten minutes |
| An app value has the name of one of the helper's own variables, such as `STACK_NAME` | Provision refuses those names on both Swarms (one list, in `@opscrew/core`), and the helper has its own values in arguments before it reads an app's |
| A preview's name is taken by a stack OpsCrew didn't make | The own label: the helper refuses it |
| A preview's code reaches ports the manager itself publishes, such as Portainer's or SSH | It can, as a container on any Docker host can. Those ports' own logins; only code of people who can push to this repository; and never a Swarm that runs production |
| A preview's code reads the cloud provider's metadata address, `169.254.169.254`, of the node it runs on | It can too, on both Swarms: OpsCrew doesn't own the servers' firewall there. Only code of people who can push to this repository. The guide says to keep secrets out of the nodes' user data and to give the nodes no cloud role |
| Someone with Portainer or Docker rights on the Swarm changes the gate | They already control the Swarm. `opscrew drift` shows it |

#### Where it may run

- Provision reads every stack and service of the Swarm and refuses when any belongs to production or
  to something OpsCrew doesn't know. Allowed: the gate stack, this environment's previews, Portainer's
  own stack, and, with `previews.server.environment`, that named environment's stacks.
- Only what is set up counts, on both sides: another environment that was only designed, or was
  destroyed with its data, holds up nothing, and neither does a gate that is gone. `opscrew destroy`
  keeps the data by default, and production's data never lies beside the gate either: the refusal says
  so and names `opscrew destroy --delete-data`, or another Swarm for the previews.
- Provisioning **production** on a Swarm that has a preview gate is refused too: by what Portainer
  shows, and by what this computer recorded of the repository's previews. Portainer may hide a stack from
  a token that isn't an administrator's, so such a run warns that another repository's gate could be there.
- The gate goes only with the previews in the plan. When someone takes `environment.previews` out of
  it by hand, `opscrew provision` and `opscrew destroy` stop while this computer still has the gate's token
  and its tunnel's state, or the gate's stack is on the Swarm. They say to put the block back and run
  `opscrew destroy` first, on the computer that has both. A gate that was only planned holds up nothing.
  When the gate itself is gone already, they name the file to delete instead.
- Plain containers on the manager, outside any stack, don't stop it: OpsCrew can't tell whose they are
  (Portainer's own is one). The approval names them.
- The Swarm can change after the check. The apply repeats it right before the change, and `opscrew
  drift` and `opscrew secure` whenever they run.

#### What is not offered

- **A registry token from GitHub,** as the own Swarm's workflow sends on stdin: the gate accepts a
  number and a digest only.
- **More than one manager,** and a standalone Docker environment in Portainer.

#### Private images (`environment.previews.privateImage`, approved by the founder, 2026-12-30)

Off by default: the app's image has to be public on GitHub Container Registry, and provision says so.
With `privateImage: true` the runner keeps a package token of the user's:

- **Which token** ([GitHub's docs](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry),
  read 2026-12-30): "GitHub Packages only supports authentication using a personal access token
  (classic)", and `read:packages` is the scope "to download container images and read their metadata".
  So it is `OPSCREW_GHCR_READ_TOKEN`, the variable OpsCrew already uses for a private image in
  Portainer.
- **What OpsCrew checks before it uses it:** that GitHub accepts it, and that its scopes are exactly
  `read:packages`. GitHub's API lists a classic token's scopes in the `X-OAuth-Scopes` header
  ([docs](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)). A
  token with any other scope is refused, and so is one whose scopes GitHub doesn't list, such as a
  fine-grained token.
- **What can't be checked:** which packages it reads. A classic token reads every package its account
  can read, now and later, and GitHub offers no way to list or narrow that. The setup and the approval
  say so, and suggest a separate GitHub account that can read only this app's package.
- **Where it is:** in the stack's environment in Portainer and in the runner. For each `up` the runner
  passes it to the shared helper on stdin, as the own Swarm's SSH login does. Docker Swarm then keeps it
  with the preview's services, to pull their image; its API never shows it. It stays there until that
  preview is updated or removed, also after a new token is set or the option is turned off.
- **Changing it:** `opscrew rotate` replaces it; `opscrew destroy`, or turning the option off, removes
  it from the gate's stack. What running previews keep only GitHub can end, so the approval, provision and
  the rotation all say to revoke the old token there.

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
    `docker stack deploy`). Alloy reads its own node's containers and figures, no manager's API;
    Beszel agent connects via WebSocket to the hub over the add-on's overlay network.
  - **Never the raw Docker socket, not even `:ro`:** a read-only mount doesn't limit what can be asked
    through a socket. Each agent reads Docker through an allowlist proxy, as `addons/proxy.ts` and
    `swarm-status` do, with only the read calls that agent needs. The proxy is the one service that
    mounts the socket, runs on each node beside the agent and publishes no port.
  - **A second app on the same Swarm:** an add-on's stack belongs to the Swarm, not to one app. An app
    that turns the add-on on puts the label `dev.opscrew.addon.<addon>` on its own `app` service. When
    the same stack is there already, provision reuses it as it is; "Whose settings" below says what
    happens to one that differs. Turning the add-on off, or destroying an app, removes the stack only
    when no other stack's service has that label; otherwise it stays, and the plan says which apps use it.
  - **Stateful hubs/UIs:** Grafana/Prometheus/Loki, Beszel hub, Gitea, Headscale, and Portainer
    (Own Swarm only) run `replicas: 1`, `order: stop-first`, pinned to `dataNodeId`.
  - **Portainer Swarm caveats:** `portainer` add-on stays refused on `target.provider === "portainer"`
    (user already runs Portainer); design notes that stacks with host bind mounts (`/proc`,
    `/sys`, the proxy's `/var/run/docker.sock`) require a Portainer Admin token or
    `AllowBindMountsForRegularUsers`.
- **After the live checks (T11326, the lead's decisions of 2026-12-30):**
  - **Whose settings.** The project that turned an add-on on owns its settings. Its stack records it in
    two labels: `dev.opscrew.addon-owner` (the app's stack name) and `dev.opscrew.addon-settings-sha256`
    (a hash of the plan's settings for the add-on without its versions), so no address or account.
    `swarmAddonChange` decides, in this order:
    - the same stack: reused;
    - any image older than the one that runs, in anybody's run, the owner's and a takeover included: the
      stack stays, with the version that runs and what to set. The data may be of that version;
    - a Headscale version that `checkHeadscaleUpgrade` doesn't allow from the one that runs: it stays;
    - the owner's run: changes the settings;
    - another project's run: swaps newer images into the stack file that is there and keeps the owner,
      its settings and its values. A stack with other settings stays as it is, with whose it is and what
      to do;
    - the owner's app no longer has the label on a running service: the next user's run takes it over.

    The plan names every other app that uses the add-on, and says when it is a version update or a
    takeover, so its hash binds that. A password the add-on's data was made with keeps the value the
    running stack has: on the own Swarm the manager reads it from the service and it never leaves it, in
    a Portainer the client reads the stack's variables again as it saves them. When one isn't found (the
    add-on is stopped), the stack stays as it is: never this project's own value instead. A removal needs this
    app's own label on a running service, or this project as the owner, and never follows a failed read.
  - **A deployed add-on is watched for up to 3 minutes** (`warnOfDownSwarmAddons`), until each service runs
    its new settings with the same tasks for 30 seconds. One that doesn't is a warning, not an error: the
    app doesn't need it, and Headscale restarts in its first seconds.
  - **The plan takes them on a Portainer Swarm.** The schema refused every add-on on
    `target.provider: portainer`. `runsAddons(target)` now allows them on a server, the user's own
    Swarm and a Swarm in Portainer. A Portainer without a Swarm stays refused, and `portainer` on
    every Portainer target. Headscale is also taken beside an app behind Cloudflare's proxy or tunnel
    there: on a Portainer Swarm the app's way in never carries it.
  - **`addon enable` and `disable` only write the plan on a Swarm.** `provision` deploys, changes and
    removes the stacks, each by the hash of its own plan. No second way to approve a change.
    `status` and `drift` read the stacks. What a stack can't do (a server of its own, a subdomain,
    PostgreSQL, `appIntegration`, deleting data, `rotate`) is refused with what to do instead.
  - **Beszel gets what its hub expects at provision.** The password, the token and the hub's key are
    made on this computer, kept with the add-on's other secrets and passed as Swarm secrets. The plan
    names each secret it makes or removes, by a name with 12 digits of the value's SHA-256, never a
    value. The hub starts with that key, a small container beside it makes the user and registers the
    token through the hub's API, and each agent takes its node's id as its fingerprint. Gitea's
    administrator is made the same way.
  - **Headscale's policy comes from the plan and is narrower than a single server's.** People in
    `headscale.adminUsers` reach the app's tag on the ports of the enabled `services`, and nothing else.
    No service: no rule. Not taken from the single server's policy: SSH, the ports of the dashboards,
    the rule from one tagged server to another, and the operator's tag. In a Portainer, which gives a
    stack no files, the already pinned Caddy image writes the settings to a volume Headscale reads.
  - **The gateway to those services is the user's to add** (`docs/guide/docker-swarm.md`): no device is on
    the app's network otherwise. OpsCrew deploys no VPN client on a Swarm.
  - **Nginx's login and key** are in a folder in memory that only its own user reads. Nginx and
    OpenLiteSpeed start before there is a version or a certificate.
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

### D11. Swarm autoscaling architecture (Wave 4)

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
| `packages/plan-schema/src/controller-policies.ts` & `plan.ts` | Wave 4 (`T11320`) | Add `SwarmAutoscalePolicySchema` and `scaling.swarmAutoscale` on `ScalingSchema` (Swarm-only); extend `controllerInstallIssues` for Swarm targets under the approved ADR 0042 amendment. |
| `packages/plan-schema/src/plan.ts` | Wave 5 (`T11327`) | `checkPreviews`: allow `environment.previews` (and `previews.server`) with `target.provider: "portainer"` and `swarm: true`, which then needs `web.mode: "tunnel"` and `redeploy: "updater"`. New optional `environment.previews.privateImage: true`, for a Portainer Swarm only; `plan.schema.json` is regenerated for it. |
| `docs/adr/0026-preview-environments.md`, `docs/adr/0012-portainer-target.md` addendum & `.specify/memory/constitution.md` (`1.19.0`) | Wave 5 (`T11327`) | The preview gate and its opt-in package token, approved by the founder on 2026-12-30. |
| `packages/plan-schema/schemas/plan.schema.json` | Waves 1, 2, 3, 4 (`T11301`, `T11307`, `T11316`, `T11320`) | Regenerated from `plan-schema` (`pnpm --filter @opscrew/plan-schema run generate` / schema sync test). |
| `packages/controllers/src/generated/bundle.ts` | Wave 4 (`T11320`) | Regenerated decision bundle adding `evaluateSwarmAutoscaleDecision` and `SwarmAutoscalePolicySchema` (existing Compose decisions byte-identical). |
| `docs/adr/0045-swarm-host-plan.md` (Own Swarm) & `docs/adr/0012-portainer-target.md` addendum (Portainer) | Wave 2 (`T11309`, `T11312`, `T11313`) | Each records what its decision changes there: snapshots and drills, previews (on an own Swarm), add-ons and their Docker proxy. |
| `packages/contracts/` | None | **No changes required** (existing `RemoteExec` and `ApprovalGate` contracts suffice). |
| `packages/providers/registry/` | None | **No changes required.** |
| `pnpm-lock.yaml` | None | **No changes required** (no new dependencies or workspace links). |
| `docs/adr/0042-scaling-controllers.md` & `.specify/memory/constitution.md` | Wave 4 (`T11319`, lead) | Amended on 2026-12-28. |

---

## ADR 0042 and constitution amendments (Wave 4)

Approved by the founder on 2026-12-28 with **Option B**: the autoscaler may run on a Swarm that also has other
stacks. The texts are in `docs/adr/0042-scaling-controllers.md` (the amendment of 2026-12-28) and in Principle I
of the constitution (`1.18.0`).

---

## Wave order and pull requests

| Wave | Scope | Pull request strategy | Status |
|---|---|---|---|
| **Wave 1** | Fixed web copies, opt-in overlay encryption, the `tmpfs:` fix, `#631` service password rotation | One PR (`T11301`–`T11306`) | In progress |
| **Wave 2** | `#670` features (snapshots/schedule/restore, Basic Auth, Cloudflare Access, Own Swarm PR previews, companion `tmpfs`, Own Swarm buckets & deploy tags, add-ons with global monitoring agents, Nginx/OpenLiteSpeed, remaining refusals) | Two PRs: `T11307`–`T11311`, then `T11312`–`T11315` | After Wave 1 |
| **Wave 3** | Public ports (`mode: host` / `mode: ingress`) + containerized game servers | One PR (`T11316`–`T11318`) | After Wave 2 |
| **Wave 4** | Swarm autoscaler (web + worker queue, global metrics collector, deploy replica preservation) | One PR (`T11320`–`T11325`), after waves 2 and 3 | Ready (`T11319` done) |
| **Wave 5** | Pull-request previews on a Portainer Swarm through a preview gate | One PR (`T11327`–`T11333`), in 0.2.18 | In progress |
| **Live checks** | Live `OPSCREW_DOCKER_TESTS=1` verification of `research.md` R7, and the fixes of what it found (D9's "After the live checks") | One PR (`T11326`, #739), in `0.2.18` | Done |
