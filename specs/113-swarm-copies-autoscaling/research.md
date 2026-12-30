# Research: 113 — Copies and autoscaling on a Docker Swarm

**Feature:** 113 — Copies and autoscaling on a Docker Swarm (user's own Swarm over SSH and Swarm environments in Portainer)  
**Date:** 2026-12-27  
**Codebase baseline:** `main` at `dcd800607` (0.2.18, not yet released; this feature ships in it). No live Swarm cluster or Portainer instance was contacted in this pass; R7's points were checked on real ones on 2026-12-30 (T11326).  
**Sources:** Official documentation, official upstream source code (`docker/cli`, `moby/moby`, `portainer/portainer`), and OpsCrew's own codebase/ADRs only. Every external fact includes its exact official URL and read date (`2026-12-27`). Anything not directly confirmed from an official page, upstream source, or live test is marked **`UNVERIFIED`**.

---

## 0. What Matters Most

1. **Docker Swarm has no native per-service RBAC, and Portainer's API/RBAC cannot restrict a token to "replicas only".** Verified directly in `portainer/portainer` (`services.go` + `transport.go`): any Portainer token allowed to call `POST /endpoints/{id}/docker/services/{id}/update` can overwrite `Image`, `Command`, `Env`, `Ports`, and arbitrary `Replicas`, even as a non-admin user scoped to one stack's ResourceControl. Therefore, a Portainer API token MUST NOT be given to an autoscaler.
2. **Scoped target-enforced autoscaling requires a tiny, hash-approved scale-gate on the Swarm manager:**
   - **Own Swarm (SSH):** either a local systemd controller + root-owned recipe on the manager (modeled on ADR 0042 D1) or a forced-command SSH key (`restrict,command=...`, modeled on ADR 0044) invoking a root/docker-group helper that inspects `GET /services/{id}`, verifies `com.docker.stack.namespace == opscrew-<app>`, allowlisted service name, and `min <= replicas <= max`, and mutates **only** `Spec.Mode.Replicated.Replicas` with optimistic concurrency (`version=<Service.Version.Index>`).
   - **Portainer Swarm:** a **separate, static (string-created, non-Git, non-webhook) manager-pinned stack** holding a read-only-root scale-gate + immutable Swarm `config` recipe (bound by SHA-256 in `stackPlanHash`), holding **no `PORTAINER_API_KEY`**. Putting a Docker-socket-mounting scale-gate inside the Git-deployed app stack would let anyone who can push to `opscrew-deploy` rewrite the stack YAML and gain full Swarm manager rights.
3. **`docker stack deploy` silently resets autoscaled replica counts back to the YAML value (or `1` if omitted).** Verified in `docker/cli` (`cli/command/stack/deploy_composefile.go`) and `moby/moby` (`daemon/cluster/convert/service.go`): `deployServices` does not carry forward `svc.Spec.Mode.Replicated.Replicas`, and `ServiceSpecToGRPC` defaults `nil` replicas to `1`. Every deploy on an autoscaled Swarm stack must reconcile live replicas or let the autoscaler restore them cleanly without fighting a rolling deploy.
4. **`docker stats` on a Swarm manager only sees containers on that manager node — not worker-node tasks.** Multi-node CPU/memory autoscaling requires a `deploy.mode: global` metrics collector on an internal overlay network (or Portainer Agent `X-PortainerAgent-Target` fan-out, which requires a Portainer token). A single-node Swarm works with local stats; multi-node Swarms need a global collector.
5. **Do not force Swarm overlay encryption (`encrypted: "true"`) on by default.** Docker overlay encryption uses raw **IP protocol 50 (ESP)** over VXLAN (UDP 4789), imposes a documented non-negligible CPU/throughput penalty, reduces effective MTU, silently breaks Windows containers, and fails whenever node firewalls or NAT routers drop raw IP protocol 50. Make it opt-in with explicit firewall/MTU warnings.
6. **Public ports (`mode: ingress` vs `mode: host`) have a hard source-IP trade-off.** Swarm's default `ingress` routing mesh SNATs client traffic to the ingress network IP (breaking game IP bans, fail2ban, mail logs/allowlists, and multi-replica UDP affinity). `mode: host` preserves real client source IP for TCP and UDP, but binds directly on the task's host node (at most 1 replica per node for a fixed published port) — ideal for single-replica, `dataNodeId`-pinned game servers.
7. **Companion `tmpfs` works in `docker stack deploy` via long-syntax `volumes` (`type: tmpfs`), not top-level `tmpfs:`.** Verified in `docker/cli` (`cli/compose/convert/service.go` ignores `service.Tmpfs`, while `cli/compose/convert/volume.go` converts `type: tmpfs` mounts, mapping `SizeBytes` only — no `mode`/`uid`/`gid`). Since `companions[].tmpfs` in `packages/plan-schema/src/companions.ts:345` is an array of plain container paths, converting each to `{ type: "tmpfs", target }` enables it cleanly on Swarm.
8. **Service password rotation (`#631`) cannot rely on env-var redeploy alone.** Updating `POSTGRES_PASSWORD` in Swarm env does not change the password inside an existing database volume. Swarm rotation must keep the 3-phase `begin` (`docker exec` into the `dataNodeId` task container) → `switch` (redeploy stack with new env) → `finish` (revoke old password after old app tasks drain) flow, finding containers by `com.docker.swarm.service.name` instead of Compose labels.

---

## R1. Scoped Rights for Swarm Autoscaling (Priority #1)

### R1.1 Why Swarm scaling normally requires cluster-wide manager rights

- Scaling a Swarm service (`docker service scale <svc>=N` or `docker service update --replicas=N <svc>`) calls the Docker Engine API **`POST /services/{id}/update?version=<Index>`** on a Swarm manager node.
  - Verified in Docker Engine API v1.47 reference (read 2026-12-27): <https://docs.docker.com/reference/api/engine/version/v1.47/> (`ServiceUpdate` requires path `id`, query `version` matching `Service.Version.Index`, and the **complete** `ServiceSpec` JSON body — omitted fields reset to defaults).
  - Verified in `docker/cli` source `cli/command/service/scale.go` (`runServiceScale`, read 2026-12-27): <https://github.com/docker/cli/blob/master/cli/command/service/scale.go> — `docker service scale` performs `ServiceInspect` → mutates only `serviceMode.Replicated.Replicas = &scale` → calls `ServiceUpdate` with `Version: res.Service.Version` and the unchanged rest of `res.Service.Spec`.
- **Docker Engine / Swarm has NO native per-service RBAC.** Docker's default access model is all-or-nothing: any client reaching `/var/run/docker.sock` (or the manager Engine API) can create, inspect, update, exec into, or delete **every** stack, service, secret, config, and node on the entire Swarm.
  - Official Docker Engine authorization docs (read 2026-12-27): <https://docs.docker.com/engine/extend/plugins_authorization/>.
  - Commercial Mirantis Kubernetes Engine (formerly Docker Enterprise) added external RBAC, but standard Docker Engine / Moby Swarm has none.

### R1.2 Can Portainer API tokens / RBAC scope a caller to "replicas only"? **No.**

Verified directly in Portainer's upstream source (`portainer/portainer`, `develop` branch, read 2026-12-27) and official Portainer docs:

- **Portainer CE vs BE access model:**
  - Portainer CE has only two user roles (Administrator and standard user) plus per-resource ownership (`ResourceControl` attached to a stack, service, container, volume, etc.): <https://docs.portainer.io/admin/user/roles> and <https://docs.portainer.io/admin/user/teams> (read 2026-12-27).
  - Portainer API tokens inherit the permissions of the user who created them: <https://docs.portainer.io/api/access> (read 2026-12-27).
  - Even Portainer Business Edition (BE) built-in roles (Environment Administrator, Operator, Helpdesk, Read-Only User) have no "scale replicas only" action (`docs.portainer.io/admin/user/roles`, read 2026-12-27).
- **What Portainer's Docker proxy actually checks on `POST /api/endpoints/{id}/docker/services/{id}/update`:**
  - `api/http/proxy/factory/docker/transport.go` (`proxyServiceRequest`, read 2026-12-27): <https://github.com/portainer/portainer/blob/develop/api/http/proxy/factory/docker/transport.go> routes `/services/{id}/update` to `decorateServiceUpdateOperation(request, serviceID)`.
  - `api/http/proxy/factory/docker/services.go` (`decorateServiceUpdateOperation` and `CheckServiceBodyRestrictions`, read 2026-12-27): <https://github.com/portainer/portainer/blob/develop/api/http/proxy/factory/docker/services.go>:
    1. If `isAdminOrEndpointAdmin`, Portainer forwards the raw request directly to Docker with **no** body or resource-control checks.
    2. For a non-admin user, `CheckServiceBodyRestrictions` inspects **only** `CapabilityAdd`/`CapabilityDrop`, `Sysctls`, `Privileges.{Seccomp,AppArmor}`, and bind `Mounts` against `EndpointSecuritySettings`. It does **not** restrict `Image`, `Command`, `Args`, `Env`, `Secrets`, `Configs`, `EndpointSpec.Ports`, or `Replicas`.
    3. It then calls `restrictedResourceOperation(request, serviceID, serviceID, portainer.ServiceResourceControl, false)`, which checks only whether the user/team owns the service (or inherits ownership from the stack's `ResourceControl` via `com.docker.stack.namespace`, see `access_control.go`: <https://github.com/portainer/portainer/blob/develop/api/http/proxy/factory/docker/access_control.go>, read 2026-12-27).
- **Verdict:** A Portainer API token with rights to scale a service can replace the service's image/command/env, expose arbitrary ports, scale to any replica count (violating `[min, max]`), or delete the service. It fails Constitution Principle I's requirement that bounds be enforced on the target itself.

### R1.3 Comparison of enforceable scoping mechanisms

| Mechanism | Own Swarm (SSH) | Portainer Swarm | Enforces stack + service allowlist + `[min, max]` + replicas-only on target? | Touches host daemon / SSH? | Blast radius / who can exceed bounds |
|---|---|---|---|---|---|
| **A. Manager-side systemd controller + root-owned hashed recipe** (ADR 0042 D1 pattern) | **Best fit (local)** | No (ADR 0012 forbids SSH/host changes) | **Yes** — systemd unit verifies recipe SHA-256 against root-owned drop-in, runs decision bundle in `--network none --read-only` container, mutates only allowlisted `<stack>_<svc>` `Replicas` within `[min, max]` via `ServiceUpdate` + `Version.Index` | Host systemd unit on manager only (no `daemon.json` change) | Root or `docker` group on manager (deploy SSH user is in `docker` group). GitHub Actions has **no** login to own Swarm (ADR 0045). |
| **B. Forced-command SSH key + root/docker helper script** (`restrict,command="/usr/local/libexec/opscrew-swarm-scale <app>"`, ADR 0044 pattern) | **Viable** (when controller runs elsewhere, e.g. feature 112 HA controller) | No | **Yes** — OpenSSH `sshd(8)` (`restrict,command=...`, <https://man.openbsd.org/sshd.8>, read 2026-12-27) forces every invocation through the hash-approved helper; helper reads root-owned recipe and mutates only `Replicas` | Adds forced-command key + helper script on manager | Same host-root / `docker`-group disclosure; a stolen SSH key can **only** trigger bounded scale within `[min, max]` for this app. |
| **C. Separate static (non-Git, non-webhook) scale-gate stack on manager** (modeled on `swarm-status` in ADR 0012) | **Viable** (works identically without systemd!) | **Best fit** | **Yes** — pinned manager-only service (`node.id == <dataNodeId>`, `node.role == manager`), `read_only: true`, `cap_drop: ["ALL"]`, no published ports, `internal: true` network, mounting `/var/run/docker.sock`, holding immutable Swarm `config` recipe bound by SHA-256 in `stackPlanHash`. Holds **no** `PORTAINER_API_KEY`. | **No host edits**; pure Swarm stack | Manager root/`docker` group and Portainer admins (who can edit any stack). **Critically:** because it is a **separate string stack** (no Git repo, no webhook), CI / `opscrew-deploy` branch pushers **cannot** modify its image or recipe to gain Docker socket access. |
| **D. Scale-gate inside the app's own Git-deployed stack** | Viable (since CI doesn't deploy own Swarm) | **Unsafe on Portainer** | Target-enforced at runtime, **but bypassable via Git**: anyone who can push to `opscrew-deploy` / edit CI workflow can rewrite the stack YAML in Portainer's Git stack and hijack `/var/run/docker.sock` on the manager! | No | **Unacceptable on Portainer:** gives every repo writer full Swarm manager root over every stack in the cluster. |
| **E. Docker Engine `authz` plugin** (`daemon.json`) | **Rejected** | **Rejected** | Can inspect HTTP payloads, but requires enabling TLS client certs (`--tlsverify`) for identity, editing `/etc/docker/daemon.json` + restarting `dockerd` on every manager, and has recurring bypass CVEs (`docs.docker.com/engine/extend/plugins_authorization/`, read 2026-12-27; specific CVE bypass details in third-party advisories — **`UNVERIFIED`** against Moby GHSA directly) | Modifies `dockerd` + restarts daemon | High operational risk; violates ADR 0012 and ADR 0045 ("never changes host Docker daemon"). |
| **F. Portainer API token** (CE ResourceControl / BE RBAC) | N/A | **Rejected** | **No** (see R1.2: full `ServiceUpdate` body allowed; no replicas-only or `[min, max]` bound) | No | Compromised token can replace images/env/secrets or delete services in the stack (or all stacks if admin). |

**Recommended scoping architecture:**
- **Core invariant (both targets):** Never expose raw `/var/run/docker.sock` or `PORTAINER_API_KEY` to an untrusted or CI-editable workload. The only code touching Docker's `ServiceUpdate` is a small, audited, hash-approved **scale-gate** (either a root-owned helper / systemd unit on Own Swarm, or a separate static non-Git stack `opscrew-<app>-scaler` on Portainer Swarm) that:
  1. Verifies the SHA-256 of its recipe file (root-owned on Own Swarm; immutable content-hashed Swarm `config` on Portainer Swarm).
  2. Takes an exclusive lock + checks the on-target lease and `lastScaleAtMs` cooldown (same concurrency discipline as ADR 0042 D6).
  3. Inspects `GET /services/<stack>_<svc>`, asserts `Spec.Labels["com.docker.stack.namespace"] === "opscrew-<app>"` and `<svc>` is in the recipe's allowlist (`app` or named scalable workers), and asserts `Spec.Mode.Replicated !== null` (never touches `global` or one-shot services).
  4. Validates `Number.isInteger(target) && target >= minReplicas && target <= maxReplicas`, and refuses if the new count would exceed the recipe's budget/cap (kept Swarm = `billing: "kept"`, same as ADR 0042 decided point 3).
  5. Sends `POST /services/{id}/update?version=<Service.Version.Index>` carrying the **exact** inspected `Spec` with **only** `Spec.Mode.Replicated.Replicas = target` changed (retry once on HTTP 409 `update out of sequence` after re-inspecting, never blind-overwrite).
  6. Records every action/refusal in an append-only `actions.log` (volume on `dataNodeId` for Portainer Swarm; `/srv/apps/<app>/.controllers/actions.log` on Own Swarm).

### R1.4 Critical operational mechanics for Swarm autoscaling

1. **`docker stack deploy` replica-reset trap (verified in upstream source):**
   - `docker/cli` `cli/command/stack/deploy_composefile.go` (`deployServices`, read 2026-12-27): <https://github.com/docker/cli/blob/master/cli/command/stack/deploy_composefile.go> — on every `docker stack deploy`, the CLI builds a fresh `ServiceSpec` from the Compose file and calls `ServiceUpdate`. It preserves `ForceUpdate` and optionally `Image`, **never** `Mode.Replicated.Replicas`.
   - `moby/moby` `daemon/cluster/convert/service.go` (`ServiceSpecToGRPC`, read 2026-12-27): <https://github.com/moby/moby/blob/master/daemon/cluster/convert/service.go> — if `Mode.Replicated.Replicas == nil` (i.e., `deploy.replicas` omitted from the YAML), Moby sets `Replicas: 1`!
   - **Consequence:** A deploy (via `opscrew provision` on Own Swarm, or Portainer's webhook redeploy on Portainer Swarm) will overwrite an autoscaled replica count (e.g., `5`) back to the stack file's `deploy.replicas` (e.g., `minReplicas: 2`).
   - **Mitigations to choose in `plan.md`:**
     - On **Own Swarm**, `opscrew provision` already inspects live services before applying: it can read the current live replica count (clamped to `[min, max]`) and substitute `${OPSCREW_APP_REPLICAS}` into the stack env (or display it in the plan), while pausing the autoscaler during staged deploys (via `.swarm.lock` / hold marker).
     - On **Portainer Swarm**, Portainer deploys from the Git stack YAML (which has fixed `deploy.replicas: <min>`). Either the autoscaler detects `UpdateStatus.State == "updating"` and waits until the deploy finishes (then scales back up if load remains above threshold), or `minReplicas` is set to the baseline capacity expected during deploys (disclosed in the guide).
2. **Reading CPU/memory metrics across multi-node Swarms:**
   - Official Docker / Portainer Agent docs confirm that container-level `/containers/{id}/stats` and `docker stats` are **strictly node-local**: querying the manager daemon returns stats only for tasks running on that manager, not tasks scheduled on worker nodes (<https://docs.portainer.io/admin/environments/add/swarm/agent> and <https://github.com/portainer/agent>, read 2026-12-27).
   - **Ways to read cluster-wide task metrics without SSH to workers or a Portainer token:**
     - **Option 1 (recommended for multi-node Swarms):** Deploy a lightweight, read-only **`deploy.mode: global`** metrics agent (cAdvisor, or OpsCrew's monitoring add-on Alloy, or a minimal stats collector) on an `internal: true` overlay network, scraped by the autoscaler via Swarm's embedded DNS `tasks.<collector>` (every task IP on every node). Note: requires read-only `/sys/fs/cgroup` (or `/var/run/docker.sock`) bind mount on each Linux node.
     - **Option 2 (single-node Swarm fallback):** When `Swarm.Nodes === 1`, the manager's own `/containers/{id}/stats` sees 100% of tasks without any global service.
     - **Worker queue backlog triggers (feature 100):** The backlog command runs inside a short-lived container of the app's running image attached to `<stack>_internal` (so it reaches PostgreSQL/Valkey/RabbitMQ across the overlay network). Note: on Portainer Swarm, running a one-off container requires container create/start/wait/remove rights on `/var/run/docker.sock`, which the isolated scale-gate stack can perform strictly with `--read-only --cap-drop ALL --network <stack>_internal` using only the recipe's hashed command and the app's current running digest (never arbitrary images/commands).
3. **Draining before scale-in:**
   - Constitution Principle I requires draining a copy before removing it.
   - When Swarm scales down `Replicas` from `N` to `N-1`, SwarmKit removes the task from the overlay VIP / ingress IPVS table and sends `SIGTERM` to the container, waiting `stop_grace_period` before `SIGKILL` (`docs.docker.com/reference/compose-file/services/`, read 2026-12-27). OpsCrew already sets `stop_grace_period: "${appStopGraceSeconds(plan)}s"` on `app` (`packages/iac-templates/src/swarm/stack.ts:967`) and workers (`components.ts:1079`). **Measured (R7.1):** Swarm takes the copy out of the VIP first, waits 2 seconds, and only then sends `SIGTERM`, so no request fails; one still open when the stop time ends is cut off.

### R1.5 Constitution Principle I & ADR 0042 Governance Check

- **ADR 0042 needs an amendment (or companion ADR):** ADR 0042 D4 currently states *"The target is not a server: Portainer, a hosting account, this computer and the server-less hosts are out of scope"*, and `packages/plan-schema/src/controller-policies.ts:660` (`controllerInstallIssues`) enforces `onOneServer(plan.target.provider)` and rejects `statelessCopies` unless servers are listed in `app.servers`. Swarm autoscaling scales `deploy.replicas` on Swarm services rather than starting/stopping Compose containers across named `app.servers`, so both `plan-schema` (Swarm autoscaling policy shape) and ADR 0042 must be amended before implementation.
- **Constitution Principle I check — multi-app Swarm isolation (DECISION NEEDED FOR LEAD/FOUNDER):**
  - Principle I (lines 68–70) states: *"Each controller's credential MUST be isolated to the approved app and environment. It MUST have no access to another environment's servers, data or secrets. If the provider cannot enforce that isolation, the standing approval MUST be refused."*
  - Principle I (lines 42–46) also already establishes the on-target disclosure rule for servers and Portainer: *"Its credential is on the target, so anything with root there can exceed those bounds ... in a Portainer the program holds no Portainer credential, so it reaches only its own stack's services and volumes."*
  - On a **Swarm shared by multiple apps/stacks**: the scale-gate holds **no** external credential (no cloud/GitHub/Portainer token), and its exposed contract reaches only `opscrew-<app>`'s services within `[min, max]`. However, because Docker Engine has no per-service RBAC, the scale-gate process itself mounts `/var/run/docker.sock` on the manager (which technically has cluster-wide Docker authority if the scale-gate binary/config were subverted).
  - **Open governance question for the lead/founder:** Should Swarm autoscaling (a) be allowed on multi-app Swarms with the scale-gate boundary + plain disclosure (since the scale-gate is static/non-Git, hash-approved, and holds no Portainer/CI credential), OR (b) refuse Swarms with other stacks present until inspected? (Also check: installing a scaling recipe with `allowScaleInRemoval: true` still requires `allowDestroy` + typed `<app>-<env>` per Principle I.)

### R1.6 Research note: Adding nodes to a Swarm on demand (out of scope for v1)

Roadmap explicitly places on-demand Swarm nodes in **research only, not the first version**. Official Docker Swarm node lifecycle commands (read 2026-12-27):

- **Join a worker node:** `docker swarm join-token -q worker` on a manager returns `SWMTKN-1-<cluster-ca-hash>-<secret>` (<https://docs.docker.com/reference/cli/docker/swarm/join-token/>). A new host runs `docker swarm join --token <token> <manager-ip>:2377` (<https://docs.docker.com/engine/swarm/manage-nodes/>). Never issue a `manager` join token for an autoscale pool.
- **Drain before removal:** `docker node update --availability drain <node-id>` (<https://docs.docker.com/reference/cli/docker/node/update/>) stops tasks on the node cleanly and reschedules them elsewhere (wait until `docker node ps <node-id>` shows zero running tasks).
- **Leave and remove:** `docker swarm leave` on the worker, then `docker node rm <node-id>` on a manager (<https://docs.docker.com/reference/cli/docker/node/rm/>; `--force` only if the node is dead/unreachable).
- **Why manager/token scoping is hard (and why it stays out of v1):**
  1. **Join-token blast radius:** Anyone holding a valid `worker` join token can join a rogue node to the Swarm, receive overlay network keys and tasks (and any Swarm secrets/env vars scheduled onto workers) for **any** stack on the cluster without a placement constraint excluding it. Mitigating that requires node labels/constraints on every other stack (outside OpsCrew's control on an existing Swarm) and rotating the token (`docker swarm join-token --rotate worker`).
  2. **Node-management authority:** Draining and removing nodes (`POST /nodes/{id}/update`, `DELETE /nodes/{id}`) requires Swarm manager API rights; a helper would have to verify a pool-only node label (e.g., `opscrew.pool=<random-id>`, matching ADR 0042's 2026-12-24 pool-id rule) before draining/removing any node so it can never drain the user's pre-existing nodes or `dataNodeId`.
  3. **Cloud provider token + networking:** Creating/deleting node VMs additionally needs ADR 0042's isolated cloud `serverPool` token (`probe`), plus opening Swarm's node-to-node ports (TCP 2377, TCP/UDP 7946, UDP 4789, and IP protocol 50 if encrypted) over a private network or WireGuard mesh between the user's existing manager and the new cloud workers.

---

## R2. Fixed Web Copies, Rolling Updates, and Overlay Encryption on Swarm

### R2.1 How Swarm distributes `deploy.replicas` and rolls updates

Verified from official Docker docs (read 2026-12-27):
- Services & scheduling: <https://docs.docker.com/engine/swarm/how-swarm-mode-works/services/>
- Compose Deploy spec: <https://docs.docker.com/reference/compose-file/deploy/>
- `docker service update`: <https://docs.docker.com/reference/cli/docker/service/update/>

- **Replica placement:** For `mode: replicated` with `replicas: N` and no `node.id` constraint, SwarmKit's default **spread** strategy distributes tasks evenly across eligible active nodes (weighted by available resources and fewest tasks). Optional `deploy.placement.max_replicas_per_node` (supported in `docker/cli` `service.go`, verified above) or `placement.preferences: [{ spread: node.id }]` can further spread tasks, though forcing `max_replicas_per_node: 1` fails to schedule when `replicas > active nodes` (including single-node Swarms!), so **do not** force `max_replicas_per_node: 1` by default.
- **Load balancing across web copies:**
  - Inside the `edge` overlay network, Swarm gives the `app` service a **Virtual IP (VIP)** (`endpoint_mode: vip`, the default). Caddy (or Nginx/OpenLiteSpeed) proxies to `http://app:<port>`, and Swarm's kernel IPVS load balancer distributes connections across all healthy `app` tasks across all nodes (<https://docs.docker.com/engine/swarm/networking/>, read 2026-12-27).
  - Externally, Caddy publishes `80`/`443` via Swarm's ingress routing mesh (or `cloudflared` connects out to Cloudflare and proxies to `caddy:80` / `app:<port>`). Note: today `services.caddy` in `packages/iac-templates/src/swarm/stack.ts:1138` runs `replicas: 1` pinned to `dataNodeId` (because of `caddy_data` TLS certs and the `version` stamp volume). Incoming traffic hits any Swarm node's ingress port → routed to Caddy → IPVS VIP `app:<port>` → spread across all `N` `app` replicas on all nodes.
- **Rolling updates & healthcheck gating:**
  - `packages/iac-templates/src/swarm/stack.ts:539-572` already renders `update_config: { parallelism: 1, delay: "10s", failure_action: "rollback", monitor: "30s", order: "start-first" }` and `rollback_config: { parallelism: 1, order: "start-first" }` for stateless `app` services (and `stop-first` for `recreate` / local volumes / `app.single`).
  - With `replicas > 1` and `order: start-first`, Swarm starts 1 new task (Wait for `healthcheck` healthy + `monitor: 30s`), then stops 1 old task, delays `10s`, and repeats for each replica.
  - **Healthcheck gap for compiled OpsCrew images:** As `docs/guide/docker-swarm.md:50-54` notes, OpsCrew's own Go/Rust/Java/.NET distroless/minimal images have no shell (`wget`/`curl`), so `renderSwarmStack` omits `healthcheck` (`stack.ts:948`). Without a healthcheck, Swarm treats a task as healthy as soon as its process stays running for `monitor: 30s`, not when HTTP answers 200 — same behavior with 1 or N copies, worth noting in design warnings.
  - **Worker copies:** `packages/iac-templates/src/swarm/stack.ts:993` ALREADY renders `replicas: counts.get(name) ?? 1` from `plan.processes.workers[].count`! Only `services.app` (`stack.ts:972`) currently defaults `options.replicas ?? 1` with no plan field wired to it.

### R2.2 Mapping OpsCrew's stateless checks (feature 033) to Swarm

Inspected in 0.2.18 codebase (`packages/agents/src/advise/rules/stateless.ts:14-89`, `packages/agents/src/design/scaling.ts:61-145`):
- **Hard blockers (must refuse `webReplicas > 1` or web autoscaling on Swarm):**
  - `plan.storage?.sqlite !== undefined` (local SQLite file bound to `dataNodeId`).
  - `plan.storage?.files !== undefined` or `(plan.storage?.volumes?.length ?? 0) > 0` (node-local volumes bound to `dataNodeId`).
  - `plan.deploy.strategy === "recreate"` (implies single-instance replacement).
  - `plan.app.single === true` (must never run two copies).
  - `plan.app.healthCheck !== undefined` (no web process).
  - `plan.gameServer` (`linuxgsm` or `agent`, or any stateful single-world game).
  - `plan.app.publicPorts` when published with `mode: host` (cannot run >1 replica on the same node for a fixed port; even with `mode: ingress`, game/UDP protocols generally cannot run stateless web copies).
- **Important difference from Compose multi-server (`statelessBlockers` line 33):**
  - On standalone Compose multi-server, `statelessBlockers` blocks `app.servers` whenever any enabled companion exists (`stateless.ts:34-38`), because Compose companions run on a single host's private bridge. On **Docker Swarm**, a companion (even with node-local volumes pinned to `dataNodeId`) is reachable by every `app` replica on every node over the `edge`/`internal` **overlay** network! So a companion on Swarm does **not** automatically block multiple `app` replicas unless the app shares a local volume with it.
- **Soft warnings (`facts.statelessIssues`):**
  - `local-sessions` and `local-uploads` from `opscrew analyze` emit the exact same `statelessReadinessWarnings` (`packages/agents/src/design/scaling.ts:65-77`) when `webReplicas > 1` on Swarm.
- **Database connection pooling (`pgBouncerScaling` & `checkPoolSize`):**
  - `packages/agents/src/design/scaling.ts:89-135` (`pgBouncerScaling`) currently checks `appCopies(plan).length` (extra servers only). On Swarm with `webReplicas > 1` (or autoscaling `maxReplicas > 1`), multiple `app` replicas multiply PostgreSQL connections in the exact same way — `pgBouncerScaling` and `checkPoolSize` should count Swarm `maxReplicas` too!

### R2.3 Should Swarm's overlay networks be encrypted (`driver_opts: { encrypted: "true" }`)?

Verified from official Docker overlay networking docs (<https://docs.docker.com/engine/network/drivers/overlay/>, <https://docs.docker.com/engine/swarm/networking/>, <https://docs.docker.com/reference/compose-file/networks/>, <https://docs.docker.com/reference/cli/docker/network/create/>, read 2026-12-27):

- **How it works:**
  - Setting `driver_opts: { encrypted: "true" }` (equivalent to `docker network create --driver overlay --opt encrypted`) encrypts the VXLAN data path between nodes using Linux kernel **IPsec ESP (IP protocol 50)** in transport/tunnel mode with AES-GCM. The keys change every 12 hours (`DefaultKeyRotationInterval` in SwarmKit's `manager/keymanager/keymanager.go`, as vendored by `moby/moby` v28.5.2; read in the source, not watched live).
  - Swarm's control plane (management Raft traffic on TCP 2377 and gossip on TCP/UDP 7946) is already encrypted by default; only the container data plane (VXLAN UDP 4789) is unencrypted unless `encrypted: "true"` is set.
- **Required firewall ports/protocols between all Swarm nodes:**
  - TCP `2377` (cluster management)
  - TCP & UDP `7946` (node discovery/gossip)
  - UDP `4789` (VXLAN data plane)
  - **IP protocol `50` (ESP)** — **mandatory** when `encrypted: "true"` is set. If any firewall, security group, or router drops IP protocol 50, cross-node container traffic fails completely (often silently as timeouts).
- **Performance & MTU overhead:**
  - Docker's official docs explicitly state that overlay encryption imposes a **non-negligible performance penalty** (CPU cost for per-packet IPsec encryption/decryption, lower throughput, higher latency) and advise testing performance before production use (<https://docs.docker.com/engine/network/drivers/overlay/>, read 2026-12-27).
  - On a 1500-byte network Docker gives containers an MTU of 1450 without encryption (VXLAN takes 50 bytes) and 1424 with it (26 more), measured in R7.4. On standard 1500-byte Ethernet (or 1450-byte cloud VPCs / PPPoE home links), large packets risk fragmentation or PMTUD black holes if ICMP Fragmentation Needed is blocked.
- **Platform & network compatibility traps:**
  - **Windows nodes:** Official Docker docs explicitly warn: *"Overlay network encryption isn't supported on Windows. Swarm doesn't report an error when a Windows host attempts to connect to an encrypted overlay network, but networking for the Windows containers is affected"* (<https://docs.docker.com/engine/network/drivers/overlay/>, read 2026-12-27).
  - **Cloud firewalls & NAT:** Docker Swarm's overlay IPsec uses raw IP protocol 50 (ESP), not UDP-encapsulated NAT-T (UDP 4500) (no NAT-T fallback: `libnetwork/drivers/overlay/encryption.go` in `moby/moby` v28.5.2 sets up ESP states without any encapsulation, and R7.4 saw no packet on UDP 4500). Many consumer home NAT routers and cloud firewall UIs that only expose TCP/UDP/ICMP rules drop IP protocol 50 (**`UNVERIFIED`** per-provider firewall table — e.g., whether Hetzner Cloud Firewall or DigitalOcean Cloud Firewall allows custom IP protocol 50 rules was not checked against each provider's docs in this pass).
  - **Existing Swarms cannot change `encrypted` in place:** Docker refuses to recreate an existing overlay network in use by a running stack; toggling encryption requires removing/recreating the network (brief downtime).
- **Recommendation for 113:**
  - **Keep `encrypted` OFF by default** on existing user Swarms so OpsCrew never silently breaks clusters behind TCP/UDP-only firewalls, NAT, or mixed OS nodes, **and document plainly** in `docs/guide/docker-swarm.md` that multi-node Swarm traffic over untrusted networks (e.g., public IPs between VPSes) is unencrypted unless the user either runs Swarm over a private/WireGuard network or opts into encrypted overlay networks.
  - **Offer opt-in encryption** (e.g., for `internal` and `edge` overlays) with a pre-flight warning stating the IP protocol 50 (ESP), Linux-only, CPU, and MTU requirements. (Single-node Swarms have no cross-node traffic, so encryption has no effect there.)

---

## R3. Public Ports on a Docker Swarm (Games & Mail — `#670`)

### R3.1 `mode: ingress` vs `mode: host` (verified in Docker docs + `docker/cli`)

Verified from official Docker Swarm ingress docs (<https://docs.docker.com/engine/swarm/ingress/>, <https://docs.docker.com/reference/compose-file/services/>, read 2026-12-27) and `docker/cli` `cli/compose/convert/service.go` (`convertEndpointSpec`, read 2026-12-27: <https://github.com/docker/cli/blob/master/cli/compose/convert/service.go>):

`convertEndpointSpec` maps Compose v3.8 long-syntax `ports:` directly to `swarm.PortConfig`:
```yaml
ports:
  - target: 25565
    published: 25565
    protocol: tcp # or udp
    mode: host # or ingress (default)
```

| Property | `mode: ingress` (Swarm routing mesh, default) | `mode: host` (bypass routing mesh) |
|---|---|---|
| **Protocols** | TCP and UDP | TCP and UDP |
| **Where port listens** | Published on **every** node in the Swarm; IPVS routes to any active task | Published **only** on the node(s) actually running a task of the service |
| **Client source IP** | **LOST (SNAT):** traffic is NATed through the `ingress` overlay network; the container sees the ingress sandbox IP (`10.0.0.x`), never the real client IP | **PRESERVED:** traffic reaches the container directly via host interface without ingress SNAT; the container sees the real client IP |
| **Replicas per node (fixed `published` port)** | Unlimited (IPVS load-balances across tasks) | **At most 1 task per node** (static host port conflict prevents a second task on the same node) |
| **Rolling update (`start-first`) with fixed `published` port** | Works (`start-first` swaps IPVS backend) | **Fails on a single node / pinned `dataNodeId`** because the new task cannot bind the already-bound host port — **MUST use `order: stop-first`**! |
| **Best use cases** | Stateless multi-replica TCP services that don't need real client IP (or HTTP behind a proxy sending `X-Forwarded-For` / PROXY protocol) | **Game servers** (player IP bans, UDP session affinity, pinned to `dataNodeId`), **mail servers** (real client IP for SPF/rDNS/fail2ban/logs), global edge proxies (`mode: global` + `mode: host`) |

- **Note on `host_ip` in Swarm:** `convertEndpointSpec` in `docker/cli` `service.go` (read 2026-12-27) copies ONLY `Protocol`, `TargetPort`, `PublishedPort`, and `PublishMode` into `swarm.PortConfig` — **`host_ip` is NOT mapped by `docker stack deploy`!** Swarm always binds published ports on all interfaces (`0.0.0.0` / `::`).
- **Portainer Swarm stack support:** Portainer deploys Swarm stacks via `pkg/libstack/swarm` invoking Docker's Compose v3 stack converter (`docs.portainer.io`, `github.com/portainer/portainer`), so long-syntax `ports` (`target`, `published`, `protocol`, `mode`) is supported in Compose v3.8 YAML. Portainer 2.45.2 takes TCP and UDP on one port, with `mode: host` and `ingress` alike (R7.3).
- **Port-conflict inspection:** `packages/connectors/ssh-host/src/swarm.ts:242` (`parseSwarmPublishedPorts`) and `packages/connectors/portainer/src/inspect.ts` currently check published port conflicts for `[80, 443]`. Enabling `app.publicPorts` and `companions[].publicPorts` must include those TCP/UDP ports in conflict checks (distinguishing `tcp` vs `udp`, since a game server often binds the same port number on both `tcp` and `udp`!).

### R3.2 Implications for game servers on Swarm

- **Containerized game servers (supported after public ports work):**
  - Single replica (`replicas: 1`), `update_config.order: stop-first`, pinned to `node.id == <dataNodeId>` (world/save volume is node-local).
  - Every `app.publicPorts` / `companions[].publicPorts` entry rendered in long syntax with **`mode: host`** (preserving player source IPs, avoiding ingress UDP SNAT issues, and ensuring `stop-first` releases the host port cleanly before the replacement starts).
  - DNS/players connect directly to the IP of `dataNodeId` (since `mode: host` only listens on `dataNodeId`, not other Swarm nodes — design summary and guide must state this clearly when `nodes > 1`!).
  - **RCON:** stays inside the `internal` overlay network (never published publicly unless explicitly configured via feature 120).
- **What stays out / needs follow-up:**
  - `gameServer.runtime: "linuxgsm"` installs host OS packages/systemd units — cannot run as a Swarm stack (stays refused).
  - `gameServer.agent` (ADR 0043) currently installs as a host systemd service with host-local Docker access — running it on Swarm would require either a `dataNodeId`-pinned Swarm service (with the same Docker-socket scoping question as R1) or deferring `gameServer.agent` on Swarm to a follow-up.

---

## R4. Rotating a Service's Password on Swarm (`#631`)

### R4.1 How 0.2.18 refuses `rotate` on Swarm today

Inspected in codebase (`dcd800607`):
- **Portainer Swarm (`packages/agents/src/rotate/portainer.ts:142-149`):**
  - `if (swarm === true && options.undo !== true && !names.every(isAppName))` throws `PHASE_PRECONDITION`: *"runs on a Docker Swarm in your Portainer, where OpsCrew can't change a service's password yet."*
  - Notice: rotating **app-only** secrets (`names.every(isAppName)`) is already allowed on Portainer Swarm! Only backing-service rotations (`db`, `cache`, etc.) are blocked, because `containerOf` (`portainer.ts:183-185`) looks up containers by Compose labels (`c.project === stack && c.service === service`) instead of Swarm labels.
- **Own Swarm (`packages/agents/src/rotate/server.ts:1160-1164`):**
  - `refuseOnOwnSwarm(plan, "rotate a service's password or the app's own secrets", ...)` refuses **all** rotations (both services and app secrets), because `rotateServices` targets Compose `/srv/apps/<app>/compose.yaml` + `.env`.
- **Design warning (`packages/agents/src/own/swarm.ts:326-336`):** `swarmPasswordLines` warns during design whenever the plan has generated service passwords on Swarm.

### R4.2 Swarm secrets/configs immutability vs `environment:` variables

Verified from official Docker Swarm secrets & configs docs (<https://docs.docker.com/engine/swarm/secrets/>, <https://docs.docker.com/engine/swarm/configs/>, read 2026-12-27):

- **Swarm `secrets` and `configs` are strictly immutable:** you cannot change a secret's value in place, and Docker refuses `docker secret rm` while any running or rolling-out task references it. Rotating a Docker secret requires: create `<name>-<new-hash>` → update service spec to reference the new secret → wait for rollout → `docker secret rm <name>-<old-hash>` (identical to OpsCrew's existing content-hashed Swarm `configs` lifecycle in ADR 0012).
- **How OpsCrew passes passwords on Swarm today (`packages/iac-templates/src/swarm/stack.ts`):**
  - OpsCrew does **not** use Docker `secrets:` objects; it passes `${VAR}` placeholders in `environment:` (supplied via Portainer Stack `Env` on Portainer Swarm, and streamed via stdin on Own Swarm — never written to disk).
  - Updating an env var and redeploying (`docker stack deploy` or Portainer `PUT /stacks/{id}`) triggers a rolling update on every service whose resolved env changed.
  - **Exposure disclosure (already documented in ADR 0012's 2026-12-26 addendum):** Docker retains the previous `ServiceSpec` (including the old env var value) in `Service.PreviousSpec` until the **next** service update, and in exited task objects until Swarm's `task_history_limit` (default 5) prunes them. Only manager Docker access can read them. Moving from env vars to Swarm `secrets` would avoid env inspection, but requires every backing-service image to support `*_FILE` variants (not universal across OpsCrew's catalog) and is not required to fix `#631`.

### R4.3 How clean / zero-downtime password rotation works on Swarm

Updating a backing service's env var (`POSTGRES_PASSWORD`, `MYSQL_PASSWORD`, `REDIS_PASSWORD`, etc.) **does NOT** change the password inside an already-initialized data volume (Postgres/MySQL/MongoDB ignore initial password env vars when data exists; Redis/Valkey/RabbitMQ restart with the new config/env). Therefore, Swarm rotation must run the same 3-step `begin` → `switch` → `finish` flow as `rotateThroughDocker` (`packages/agents/src/rotate/portainer-localhost.ts`):

1. **Locate the backing service's running task container on `dataNodeId`:**
   - Every backing service is pinned to `node.id == <dataNodeId>` (`replicas: 1`).
   - Query containers filtered by Swarm labels: `com.docker.stack.namespace=<stack>` and `com.docker.swarm.service.name=<stack>_<service>` (plus `status=running`).
   - On **Own Swarm**: run directly on the manager (`dataNodeId`) over SSH (`docker ps --filter label=com.docker.swarm.service.name=...` + `docker exec` with secrets passed via stdin / env only, never argv).
   - On **Portainer Swarm**: via Portainer's Docker proxy (`listContainers` + `exec` on the matching Swarm container). Because 0.2.18 Portainer Swarm is single-manager (`managers === 1`) and `dataNodeId` is that manager, the container is on the manager directly; if multi-manager Portainer Swarm with Portainer Agent is supported later, pass `X-PortainerAgent-Target: <node-hostname>` (`docs.portainer.io/admin/environments/add/swarm/agent`, read 2026-12-27).
2. **`begin` phase (dual-password services like PostgreSQL/MySQL/MongoDB):**
   - Exec the catalog's `begin` command inside the running backing-service container to activate the new password (or temporary dual-login state) while keeping the old password valid so running `app` replicas keep serving with **zero downtime**.
   - Hold/lock deploys during rotation (GitHub `OPSCREW_DEPLOY_PAUSED` on Portainer; `.swarm.lock` + `.snapshots/.held` on Own Swarm).
3. **`switch` phase (redeploy stack with new env values):**
   - On **Own Swarm**: apply a hash-approved `SwarmHostPlan` streaming the new env values on stdin to `docker stack deploy` (with `release` idle so migrations never re-run!). Wait until `app` and worker services finish their `start-first` rolling updates (`UpdateStatus.State === "completed"` and all running tasks match the new spec).
   - On **Portainer Swarm**: apply the hash-approved `StackPlan` updating Portainer Stack `Env` (note: updating Stack `Env` via `PUT /stacks/{id}` or `POST /stacks/{id}/git` updates the stack with the resting idle `release` service — on Portainer 2.45.2 the settings alone deploy nothing, and the redeploy that follows rolls the new values out on the same commit, with the Git settings and every other value kept: R7.2).
   - For **restart-only services** (e.g., Valkey/Redis where password comes from command/config/env): changing the service's env/config in `switch` restarts the service on `dataNodeId` (`stop-first`) with the new password and rolls `app` onto the new password.
4. **`finish` phase:**
   - Only after every running `app`/worker task uses the new spec (and old tasks have exited), exec the catalog's `finish` command inside the backing-service container to revoke the old password.
   - Refresh the local recovery copy and clear the deploy pause/hold.
5. **Undo support:** If interrupted after `begin` and before `finish`, `opscrew rotate <service> --undo` replays the old values through the same `SwarmHostPlan`/`StackPlan` and runs the catalog's `undo` step (just like `rotateThroughDocker`).

---

## R5. Complete Inventory of 0.2.18 Swarm Refusals & Founder's 2026-12-27 Plan (`#670`)

Audited every Swarm refusal across `packages/plan-schema/src/`, `packages/iac-templates/src/`, and `packages/agents/src/` at `dcd800607` (cross-checked against the exhaustive field test `packages/iac-templates/src/swarm/plan-fields.test.ts`).

### R5.1 Master Audit Table (every refusal in 0.2.18)

| Feature / Plan Field | Exact 0.2.18 Refusal Location(s) | Targets Refused | 2026-12-27 Founder Decision (`specs/roadmap.md`) | Notes / Swarm Mechanics |
|---|---|---|---|---|
| **Web copies & autoscaling** (`scaling.*`: `autoscale`, `workerAutoscale`, `crashLoopRollback`, `loadBalancer`, `canary`, `pool`) | `iac-templates/src/swarm/ignored.ts:110-115`; `plan-schema/src/controller-policies.ts:660` | Own Swarm + Portainer Swarm | **Enable in 113** (fixed web copies + web/worker autoscaling; canary/provider-LB/crash-loop stay separate) | See R1 & R2. Needs Swarm `replicas` field + scoped scale-gate + ADR 0042 amendment. |
| **Public ports** (`app.publicPorts`, `companions[].publicPorts`) | `iac-templates/src/swarm/ignored.ts:61-75` | Own Swarm + Portainer Swarm | **Enable in 113** (`#670` gap) | See R3. Long-syntax `ports:` with `mode: host` (source IP preserved) or `mode: ingress`. |
| **Service password rotation** (`opscrew rotate <service>`) | `agents/src/rotate/portainer.ts:144-149`; `agents/src/rotate/server.ts:1160-1164`; warning `agents/src/own/swarm.ts:326-336` | Own Swarm (all) + Portainer Swarm (services) | **Enable in 113** (`#631` gap) | See R4. Swarm label lookup on `dataNodeId` + 3-phase `begin`/`switch`/`finish`. |
| **Snapshots, schedule & restore** (`deploy.snapshots`, `snapshots.*`, `deploy.snapshotStop`, `storage.volumes[].snapshot`) | `iac-templates/src/swarm/stack.ts:420-425`; `plan-schema/src/plan.ts:4368-4374`; `agents/src/design/snapshots.ts:83,114`; `agents/src/snapshot/portainer.ts:105` | Own Swarm + Portainer Swarm | **Enable in 113** | See R6.1 below. Runs on `dataNodeId`; stop-only services MUST `scale=0` instead of `docker stop`. |
| **HTTP Basic Auth** (`security.basicAuth`) | `iac-templates/src/swarm/stack.ts:408-413` | Own Swarm + Portainer Swarm | **Enable in 113** | See R6.2 below. Reuse Portainer standalone's `OPSCREW_BASIC_AUTH` entrypoint + `type: tmpfs` mount. |
| **Cloudflare Access** (`security.cloudflareAccess`) | `iac-templates/src/swarm/ignored.ts:83-89` | Own Swarm + Portainer Swarm | **Enable in 113** | See R6.3 below. Portainer already has Cloudflare IaC root; Own Swarm needs Cloudflare IaC root wired. |
| **PR Previews** (`environment.previews`) | `iac-templates/src/swarm/ignored.ts:123-129`; `agents/src/previews/host.ts:372-374` | Own Swarm + Portainer Swarm | **Enable in 113** | See R6.4 below. Isolated stack per PR + target-enforced preview bounds (ADR 0026). |
| **Companion `tmpfs`** (`companions[].tmpfs`) | `iac-templates/src/swarm/ignored.ts:76-82`; `iac-templates/src/runtime/components.ts:1043` | Own Swarm + Portainer Swarm | **Enable in 113** | See R6.5 below. Render as long-syntax `volumes: [{ type: "tmpfs", target }]`. |
| **OpsCrew-created buckets** (`storage.objectStorage`) | `iac-templates/src/swarm/ignored.ts:140-146` | Own Swarm only (Portainer Swarm already supports it!) | **Enable in 113** | Wire `applyStorage` (infra storage root) into `provisionOwnSwarm` just like `portainer-flow.ts:998`. |
| **Deploy tags** (`cicd.deployTags`) | `iac-templates/src/swarm/ignored.ts:147-153` | Own Swarm only | **Enable in 113** | See R6.6 below. Tag from `opscrew provision` after healthy deploy (since CI only builds). |
| **Game servers** (`gameServer.runtime`, `gameServer.agent`, `gameServer.linuxgsm`) | `iac-templates/src/swarm/ignored.ts:116-122`; `agents/src/design/game-runtime-switch.ts:198-205`; `agents/src/game-migrate/refusals.ts:146` | Own Swarm + Portainer Swarm | **Enable after public ports work** (containerized games) | See R3.2. `mode: host` ports + `dataNodeId` pin + `stop-first`. `linuxgsm` stays standalone-only; `gameServer.agent` needs Swarm form. |
| **Add-ons** (`observability.monitoring`, `observability.beszel`, `observability.grafanaCloud`, `portainer`, `gitea`, `headscale`) | `iac-templates/src/swarm/ignored.ts:97-103`; `agents/src/addons/settings.ts:54`; `agents/src/monitoring/settings.ts:33` | Own Swarm + Portainer Swarm | **Enable in 113, each as its own stack or service** (monitoring agents globally!) | See R6.7 below. Agents use `deploy.mode: global`; hubs/UIs run as pinned stacks on `dataNodeId`. |
| **Web server other than Caddy** (`target.edge`: `nginx`, `openlitespeed`) | `iac-templates/src/swarm/ignored.ts:130-136` | Own Swarm + Portainer Swarm | **Enable in 113, as its own stack or service** | See R6.8 below. Dynamic DNS (`resolver 127.0.0.11`), pinned TLS certs, `/.well-known/opscrew-version`. |
| **Extra servers** (`servers`, `app.servers`, `workers[].servers`, `services[].server`, `services[].replica`) | `iac-templates/src/swarm/stack.ts:401-407` | Own Swarm + Portainer Swarm | **Stays refused** (explain: nodes belong to the Swarm) | Clear refusal message already present. |
| **SSH address limits & host firewall** (`security.sshAllowedCidrs`, `target.home`) | `iac-templates/src/swarm/ignored.ts:90-96`; `plan-schema/src/plan.ts:385-391` | Own Swarm + Portainer Swarm | **Stays refused** (explain: firewall belongs to Swarm's own nodes) | Clear refusal message already present. |
| **Private server mesh** (`network`) | `iac-templates/src/swarm/ignored.ts:104-109` | Own Swarm + Portainer Swarm | **Stays refused** (explain: Swarm already has overlay networks across nodes) | Update message to mention Swarm's overlay network (and opt-in encryption from R2.3). |
| **Other structural/operational refusals in 0.2.18** (outside `#670`'s enable list, documented for completeness) | See exact list below | Various | **Keep refused unless scheduled in another feature** | Listed in R5.2 below so nothing is overlooked. |

### R5.2 Other 0.2.18 Swarm refusals (stay refused / separate scope)

- **Schema-level target incompatibilities (`packages/plan-schema/src/`):**
  - `target.shares` (`plan.ts:377-383`): shared created server is Compose-only.
  - `target.created` (`plan.ts:393-399`): OpsCrew never initializes a Swarm on a server it creates.
  - `dataEncryption` (`plan-schema/src/data-encryption.ts:93-96,139`; `agents/src/design/data-encryption.ts:152-158`): host LUKS2 volumes don't apply to Swarm-managed node volumes.
  - `mailServer` (`plan-schema/src/mail-server.ts:193`; `agents/src/design/mail-server.ts:133-134`): Mailcow requires standalone Compose + host setup.
  - `tuning` (`plan-schema/src/tuning.ts:194-200`) & backing services requiring host `sysctl` like OpenSearch/Elasticsearch (`stack.ts:380-388`): OpsCrew never modifies Swarm nodes' kernel parameters.
  - `app.healthCheck.installSeconds` (`plan-schema/src/health-check.ts:218-219`): no host-side install step.
- **Stack invariants (`packages/iac-templates/src/swarm/stack.ts`):**
  - `app.releaseCommand` on Portainer Swarm without an internet-reachable site (`stack.ts:369-378`, ADR 0012 addendum).
  - `web.mode === "caddy"` with Cloudflare origin TLS (`stack.ts:414-419`): tunnel mode recommended instead (or reusable once `type: tmpfs` cert rendering is wired like Basic Auth).
  - `app.single: true` with stop grace > 55 s (`stack.ts:434-442`): SwarmKit's hard 1-minute updater wait.
  - Non-GHCR / unpinned digest images (`stack.ts:443-449`) and reserved variable collisions (`stack.ts:427-433`).
  - Portainer multi-manager Swarms (`managers > 1`, `docs/guide/docker-swarm.md:363`, `packages/connectors/portainer/src/findings.ts`): stays single-manager until Portainer Swarm cluster binding is redesigned.
- **Command-level refusals (`packages/agents/src/`):**
  - `stop`/`start`/`restart` (`agents/src/app-control/plan.ts:509-536`) and `maintenance` (`agents/src/app-control/maintenance.ts:176-186`).
  - `cloudflare move` (`agents/src/cloudflare-move/prepare.ts:152-160`, `session.ts:219-223`), `retarget` (`agents/src/retarget/start.ts:265,1327,1355`, `managed.ts:498`, `lost-refusals.ts:154-164`).
  - `rollback` (`agents/src/rollback/run.ts:118-123`), `promote` (`agents/src/promote/run.ts:417-423`), `vpn` (`agents/src/vpn/servers.ts:83-87`), `advise` figures (`agents/src/advise/run.ts:218`), `shares` (`agents/src/shares/own-first-app.ts:97-101`), `check` scheduled workflow (`agents/src/check/settings.ts:93-97`), and non-GitHub / self-hosted runners on Own Swarm (`agents/src/own/swarm.ts:267-305`).

---

## R6. Technical Mechanics & Gotchas for Each Newly Enabled Swarm Feature

### R6.1 Snapshots, schedules, restore, and restore drills on Swarm

- **Volume placement:** Every stateful volume (`<stack>_<vol>`) lives on `dataNodeId` (`node.id == <dataNodeId>`). The snapshots volume (`<stack>_snapshots`) must also be created and mounted on `dataNodeId`.
- **Online dumps (PostgreSQL, MySQL, MariaDB, MongoDB, etc.):** Run a pinned one-off container on `dataNodeId` attached to the stack's `internal` overlay network — **Wait:** today `renderSwarmStack` renders `internal: { driver: "overlay", internal: true }` with `attachable` omitted (defaults to `false`, `docs/guide/docker-swarm.md:62`).
  - **CRITICAL GOTCHA (verified in Docker official networking docs, <https://docs.docker.com/reference/compose-file/networks/>, read 2026-12-27):** Standalone one-off containers (`docker run` / `POST /containers/create`, which `packages/agents/src/snapshot/portainer.ts` uses!) **CANNOT attach to a Swarm overlay network unless `attachable: true` is set!**
  - **Two clean solutions:**
    1. Run snapshots/restores as a pinned `dataNodeId` **Swarm service** (e.g., `opscrew-<app>-snapshot` or a one-shot/cron service on `internal`), which can attach to non-attachable `internal` overlay networks without weakening network isolation; OR
    2. Run `docker exec` inside the running backing service's task container on `dataNodeId` (streaming the dump out to the snapshots volume on `dataNodeId`, avoiding `attachable: true` altogether!).
- **Stop-only services (SQLite, files volumes, stop-consistency snapshots):**
  - **CRITICAL GOTCHA:** On Compose, OpsCrew runs `docker stop <container>` before tarring a volume (`packages/agents/src/snapshot/portainer.ts`). On **Docker Swarm**, stopping a task's container causes Swarm to **immediately schedule a replacement task** (corrupting a hot tar backup or racing with restore!).
  - On Swarm, stopping a service for a cold snapshot or restore MUST scale its Swarm service to `0` (`POST /services/{id}/update` with `Replicas: 0` / `docker service scale <stack>_<svc>=0`), wait until all tasks reach terminal state (`shutdown`/`complete`/`failed`), tar/restore the volume on `dataNodeId`, and then scale back to the previous replica count (under the autoscaler lock/hold so the autoscaler never fights it!).
- **Scheduled snapshots & restore drills (ADR 0034):**
  - On Own Swarm: systemd timer on `dataNodeId` (manager) OR a pinned Swarm service with cron on `dataNodeId`.
  - On Portainer Swarm: a separate static (non-Git) pinned stack on `dataNodeId` running the scheduled snapshot/drill loop (matching ADR 0034 + Constitution Principle I: holds no Portainer token and no Docker socket). Its service joins the app's `internal` network as an external one, which a Swarm service can do without `attachable`, and dumps with the database's own client. A schedule that would have to stop a service stays refused there (plan review, 2026-12-27).

### R6.2 HTTP Basic Auth (`security.basicAuth`) on Swarm

- **Already solved on Portainer standalone (`packages/iac-templates/src/portainer-target/stack.ts:623-665, 822-865`):**
  - Passes `OPSCREW_BASIC_AUTH` (`<username>:<bcrypt-hash>`) via stack `Env` (never in the Caddyfile/Swarm config!).
  - Caddy's entrypoint validates `OPSCREW_BASIC_AUTH` and renders a Caddyfile snippet using Caddy's `basic_auth` directive (<https://caddyserver.com/docs/caddyfile/directives/basic_auth>, read 2026-12-27) into a **tmpfs** directory, excluding the app's `healthPath` and `/.well-known/opscrew-version`.
- **On Swarm:** Reuse the exact same pattern, changing Caddy's tmpfs mount from top-level `tmpfs:` (which `docker stack deploy` ignores — see R6.5!) to long-syntax `volumes: [{ type: "tmpfs", target: "/run/opscrew-auth" }]` (and `/data`, `/config` when `read_only: true` in non-`caddy` web modes — note `stack.ts:1129` currently emits top-level `tmpfs: ["/data", "/config"]` on Caddy and `swarm-status`, which `docker stack deploy` actually ignores today! Converting those to `{ type: "tmpfs", target: ... }` fixes a latent bug too).
- On **Own Swarm**, `assembleOwnSwarmValues` must require and stream `OPSCREW_BASIC_AUTH` on stdin just like `portainer-flow.ts:532`.

### R6.3 Cloudflare Access (`security.cloudflareAccess`) on Swarm

- Cloudflare Access protects a hostname at Cloudflare's edge before traffic enters the Cloudflare Tunnel or reaches the origin (<https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/> and <https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/>, read 2026-12-27). It requires zero changes inside the Swarm containers.
- **Portainer Swarm:** `provision/portainer-flow.ts` already runs the Cloudflare Terraform/OpenTofu root (`cloudflare_zero_trust_access_application`, policies, tunnel). Enabling `security.cloudflareAccess` on Portainer Swarm needs removing the refusal in `ignored.ts:83` + verifying that `/.well-known/opscrew-version` has a Bypass policy (or service token) so GitHub Actions' deploy wait can still read the version file when `security.cloudflareAccess` is on!
  - **Gotcha:** Without bypassing `/.well-known/opscrew-version` (or using Cloudflare Access service-token headers), GitHub Actions cannot read `/.well-known/opscrew-version` during Portainer Swarm staged deploys — verify how standalone Portainer handles `cloudflareAccess` + `/.well-known/opscrew-version` when planning.
- **Own Swarm:** Today ADR 0045 skips the Cloudflare Terraform root (`provisionOwnSwarm` never runs IaC for DNS/Tunnel/Access). Enabling `security.cloudflareAccess` on Own Swarm requires wiring the optional Cloudflare IaC root (just like Portainer has) when `dns.provider === "cloudflare"`, and ensuring the user's origin is reachable only through Cloudflare (Tunnel mode or origin firewall warning, since OpsCrew does not edit Swarm node firewalls).

### R6.4 Pull-request previews (`environment.previews`) on Swarm

- On standalone Compose servers (ADR 0026), CI pushes each PR to a preview server via a forced-command SSH key bound to a target-enforced preview recipe (max previews, memory/TTL caps, isolated Compose project per PR).
- **On Swarm:** Each PR preview deploys as its own isolated Swarm stack `opscrew-<app>-pr-<N>` (with its own `edge`/`internal` overlay networks, `replicas: 1`, pinned to `dataNodeId` for any preview DB, routed via a preview Caddy/edge proxy).
- **Scoping & safety (ADR 0026 + Constitution I):**
  - On **Own Swarm**: a dedicated forced-command SSH key (`restrict,command="/usr/local/libexec/opscrew-swarm-preview <app>"`) on the preview Swarm's manager enforces the hashed preview recipe (max PR stacks, allowed stack prefix `opscrew-<app>-pr-`, memory limits, no touching production stacks) before calling `docker stack deploy` / `docker stack rm`. Never grant raw SSH/Docker access to CI.
  - On **Portainer Swarm**: Portainer's webhook API deploys a single pre-existing stack, not dynamic per-PR stacks — creating/deleting stacks per PR through Portainer's API would require a Portainer API token in CI (which violates ADR 0026/Constitution I because Portainer cannot enforce per-PR recipe bounds or isolate to preview stacks only). Therefore, Portainer Swarm previews need either a separate static, non-Git **preview-gate** service on the preview Swarm manager (with a dedicated bearer token scoped to the hashed preview recipe, never `PORTAINER_API_KEY`) or stay on Own Swarm / Compose preview servers. **Decided (plan review, 2026-12-27):** they stay refused on Portainer Swarm; the gate would hold the manager's Docker socket behind one token, a new standing right ADR 0026 doesn't cover, so it is held for the founder (T11327).

### R6.5 Companion `tmpfs` (`companions[].tmpfs`) on Swarm

- **Verified directly in `docker/cli` source (read 2026-12-27):**
  - `cli/compose/types/types.go` (<https://github.com/docker/cli/blob/master/cli/compose/types/types.go>) parses top-level `tmpfs:` on `ServiceConfig`, **but `cli/compose/convert/service.go` (<https://github.com/docker/cli/blob/master/cli/compose/convert/service.go>) never reads `service.Tmpfs`**, so `docker stack deploy` silently drops top-level `tmpfs:`.
  - `cli/compose/convert/volume.go` (`handleTmpfsToMount`, <https://github.com/docker/cli/blob/master/cli/compose/convert/volume.go>) **DOES** support long-syntax `volumes:` entries of `type: tmpfs`:
    ```yaml
    volumes:
      - type: tmpfs
        target: /tmp
        # optional: tmpfs: { size: 67108864 }
    ```
  - **Limitation confirmed in source:** `handleTmpfsToMount` maps **only** `SizeBytes: volume.Tmpfs.Size` into `mount.TmpfsOptions`. It does **not** pass `Mode`, `uid`, or `gid` (which is why runtime `phpTmpfs`/`elixirTmpfs` with custom `uid`/`mode` stay off on Swarm).
  - **Why companion `tmpfs` works cleanly:** `packages/plan-schema/src/companions.ts:345-350` defines `companions[].tmpfs` as `z.array(AbsContainerPathSchema)` — plain absolute paths with no uid/mode options! Rendering each path as `{ type: "tmpfs", target: path }` (matching how `stack.ts:1022` already renders `shmSizeMb` as `{ type: "tmpfs", target: "/dev/shm", tmpfs: { size: ... } }`) works natively in `docker stack deploy` and Portainer Swarm.
  - **Memory accounting caveat:** Tmpfs writes count toward the container's cgroup memory limit (`deploy.resources.limits.memory`, <https://docs.docker.com/engine/storage/tmpfs/>, read 2026-12-27); an unbounded tmpfs inside a tight memory limit can trigger OOM kills.

### R6.6 Own Swarm: OpsCrew-created buckets (`storage.objectStorage`) & deploy tags (`cicd.deployTags`)

- **Buckets (`storage.objectStorage`):** Portainer Swarm already provisions R2 / provider object storage buckets via the Terraform/OpenTofu storage root (`packages/agents/src/provision/portainer-flow.ts:998, 1234`). `provisionOwnSwarm` currently skips all IaC roots (ADR 0045). Wiring `applyStorage` + injecting the derived S3 env vars into `assembleOwnSwarmValues` removes the Own Swarm refusal cleanly.
- **Deploy tags (`cicd.deployTags`):** On Own Swarm, GitHub Actions only builds the image (`opscrew-<env>.next`) and never deploys (`docs/guide/docker-swarm.md:240`). Thus the workflow cannot create a deploy tag at build time (that would falsely tag un-deployed builds). Instead, `opscrew provision` on the operator's computer can create the annotated Git tag / release (via GitHub API or `git tag` + push, using the operator's existing GitHub token) **after** `waitSwarmHealthy` confirms the new digest is live on the Swarm.

### R6.7 Add-ons on Swarm (`monitoring`, `beszel`, `grafanaCloud`, `portainer`, `gitea`, `headscale`)

Founder's 2026-12-27 direction: *"each as a stack or service of its own: the add-ons (a monitoring agent on every node)"*.

- **Global monitoring agents (`deploy.mode: global`):**
  - Verified in Docker docs (<https://docs.docker.com/engine/swarm/how-swarm-mode-works/services/>, read 2026-12-27) and `docker/cli` `service.go` (`convertDeployMode`): setting `deploy.mode: global` (and omitting `replicas`, which is forbidden with `global`) runs exactly **one** agent task on every matching node in the Swarm, automatically starting one on any new worker node that joins.
  - Add placement constraint `node.platform.os == linux` so Linux host bind mounts (`/proc`, `/sys`, `/var/run/docker.sock`) never schedule onto Windows nodes.
  - **Grafana Alloy (`observability.grafanaCloud` and `observability.monitoring`):** Official Alloy docs confirm native Swarm discovery via `discovery.dockerswarm` (<https://grafana.com/docs/alloy/latest/reference/components/discovery/discovery.dockerswarm/>, read 2026-12-27; note: `discovery.dockerswarm` queries the Swarm manager API for `nodes`/`services`/`tasks`, while per-node container logs/metrics come from each global Alloy reading its own node's `/var/run/docker.sock` and `/proc`/`/sys`).
  - **Beszel (`observability.beszel`):** Official Beszel agent docs (<https://beszel.dev/guide/agent-installation>, read 2026-12-27) support running the agent on every host/node mounting `/var/run/docker.sock:ro` and connecting to the hub (WebSocket agent mode works cleanly across Swarm nodes without publishing per-node agent ports; hub runs as `replicas: 1`, `stop-first`, pinned to `dataNodeId`).
  - **Host-metrics caveat for `mode: global` agents:** On Docker Swarm, `network_mode: host` is unsupported in `docker stack deploy` (`cli/compose/types/types.go` lists `network_mode` in `UnsupportedProperties`, verified above!). Therefore, global agents cannot use `network_mode: host` for host-interface network metrics — they either scrape container/node metrics via bind-mounted `/proc`/`/sys`/`/rootfs` and `/var/run/docker.sock` (as cAdvisor/node-exporter do) or publish no ports and push metrics over the overlay network (Alloy remote_write, Beszel WebSocket). **Measured (R7.6):** without it Beszel gets the node's CPU, memory, disk and containers, but the network figures of the agent's own container.
- **Stateful hub / tool add-ons (`monitoring` Grafana+Prometheus+Loki, `beszel` hub, `gitea`, `headscale`, `portainer`):**
  - Deploy each as its own dedicated Swarm stack (`opscrew-monitoring`, `opscrew-beszel`, `opscrew-gitea`, `opscrew-headscale`, `opscrew-portainer`) with `replicas: 1`, `order: stop-first`, pinned to `node.id == <dataNodeId>` (keeping their volumes local to `dataNodeId` and preventing them from interfering with the app stack's redeploys).
  - **Portainer non-admin caveat:** On Portainer Swarm, deploying stacks with host bind mounts (`/var/run/docker.sock`, `/proc`, `/sys`) requires either an Admin token or `EndpointSecuritySettings.AllowBindMountsForRegularUsers: true` (verified in `portainer/portainer` `services.go` `CheckServiceBodyRestrictions` above!).
  - **Portainer add-on on a Portainer target:** `portainer` add-on stays nonsensical on `target.provider === "portainer"` (the user already runs Portainer); it applies only to Own Swarm.

- **Decided (plan review, 2026-12-27): no add-on mounts the raw Docker socket,** as the upstream setups above do. `:ro` on a socket doesn't limit what can be asked through it, so agents use an allowlist proxy (`addons/proxy.ts`, `swarm-status`) with only the read calls they need.

### R6.8 Web servers other than Caddy (`target.edge`: `nginx` or `openlitespeed`) on Swarm

Founder's 2026-12-27 direction: *"each as a stack or service of its own: ... a web server other than Caddy in front of the app."*

- **Swarm networking & upstream resolution:**
  - The edge service (`nginx` or `openlitespeed`) connects to the app's `edge` overlay network and proxies to `app:<port>` (Swarm VIP load-balances across all `app` replicas).
  - **Nginx (`nginx.org` official docs, read 2026-12-27):**
    - `ngx_http_core_module` (`resolver`, <https://nginx.org/en/docs/http/ngx_http_core_module.html>) and `ngx_http_upstream_module` (`server ... resolve` + `zone`, <https://nginx.org/en/docs/http/ngx_http_upstream_module.html>): Nginx resolves upstream hostnames once at startup by default. On Swarm, configure `resolver 127.0.0.11 valid=10s ipv6=off;` (Docker's embedded DNS) with either a variable in `proxy_pass http://$upstream;` or Nginx >= 1.27.3 `upstream app { zone app 64k; server app:<port> resolve; }` so a recreated service VIP or `dnsrr` backend never leaves Nginx caching a stale IP.
    - Supports HTTP Basic Auth (`auth_basic` / `auth_basic_user_file` rendered at entrypoint from `OPSCREW_BASIC_AUTH` into a `type: tmpfs` mount, bypassing `healthPath` and `/.well-known/opscrew-version`).
  - **OpenLiteSpeed (ADR 0031 & <https://docs.openlitespeed.org/installation/docker/>, read 2026-12-27):**
    - Resolves backend hostname once at load (ADR 0031 D3); safe while `app`'s Swarm VIP stays unchanged across rolling updates, when the `app` service is made again with a new VIP it answers 503 until it's restarted (R7.7).
    - Cannot run as PID 1 (needs `init: true` + OpsCrew's wrapper loop from ADR 0031 D1); image is ~1.1 GB; page cache stays off by default.
  - **TLS certificates on Swarm (both Nginx & OpenLiteSpeed):**
    - Unlike Caddy's built-in ACME, Nginx and OpenLiteSpeed rely on either Cloudflare Tunnel (HTTP between tunnel and edge — simplest!), Cloudflare Origin Certificates (mounted via tmpfs at startup from env, or Swarm secret/config), or `certbot` webroot renewals on a volume pinned to `dataNodeId` (a small `certbot` sidecar/cron service on `dataNodeId` sharing the certs volume, plus a reload signal to the edge container).
  - **`/.well-known/opscrew-version` compatibility:** Both Nginx and OpenLiteSpeed MUST mount `${VERSION_VOLUME}` read-only (pinned to `dataNodeId` alongside `stamp`) and serve `/.well-known/opscrew-version` without Basic Auth so Portainer's staged deploy workflow continues to work unchanged.
  - **Separate edge stack vs in-stack service:** Running a shared edge stack across multiple Swarm apps requires an `external` overlay network (e.g., `opscrew-edge`), whereas an in-stack edge service (like Caddy today) stays self-contained per app and avoids cross-app coupling — settle in `plan.md` whether Nginx/OpenLiteSpeed starts as a per-app Swarm service (like Caddy today) or a dedicated stack.

---

## R7. Summary of Unverified / Needs-Live-Verification Points

Checked on 2026-12-30 (T11326) on Swarms of `docker:28-dind` nodes, with Portainer CE 2.45.2 where it applies, and again with 2.45.6. The tests run only with `OPSCREW_DOCKER_TESTS=1`; the paths below are under `packages/`. What is still **`UNVERIFIED`** says so.

1. **SwarmKit scale-in drain (R1.4): verified** (`iac-templates/src/swarm/drain.docker.test.ts`). After `docker service scale` from 3 to 1 under load, the removed copies got their last new connection 1.2 s later and `SIGTERM` 3.2 s later. No request failed: 17,012 through Caddy and 16,820 straight to the service. SwarmKit takes a copy out of the VIP, waits 2 seconds (`defaultGossipConvergeDelay` in `moby/moby` v28.5.2, `daemon/cluster/executor/container/controller.go`), then stops it. A request still open when the stop time ends is cut off: with `drainSeconds: 10`, 15 s after `SIGTERM`.
2. **Portainer Git stack `Env` during a password rotation (R4.3): verified** (`connectors/portainer/src/proxy.docker.test.ts`). Saving the settings deploys nothing. The redeploy gives every copy the new password on the version that runs, and leaves the Git settings, the webhook and the other values as they were. The next deploy through the webhook brings the new version with the new password.
3. **Portainer long-syntax `ports` (R3.1): verified** (the same file). TCP and UDP on one port work with `mode: host` and `ingress`. With `host` the service sees the asker's address, with `ingress` one of the Swarm's own.
4. **Overlay encryption (R2.3): verified between nodes on one network** (`iac-templates/src/swarm/overlay.docker.test.ts`, `connectors/ssh-host/src/swarm.docker.test.ts` on Docker 26, 28 and 29). With the option every packet between the nodes is ESP: none on UDP 4789, none on UDP 4500 (no NAT-T, nor any in libnetwork's source). The containers' MTU is 1424 instead of 1450. When a firewall drops ESP the nodes' containers can't reach each other, and Swarm still shows every copy as healthy. A deploy never changes the option of a network that exists. **`UNVERIFIED`:** which cloud firewalls and NAT routers let IP protocol 50 through, since the test's nodes share one Docker network.
5. **IPsec key rotation interval (R2.3):** 12 hours, from SwarmKit's source (`DefaultKeyRotationInterval`). Not watched live.
6. **Beszel's agents without `network_mode: host` (R6.7): measured** once on 2026-12-30. While a node received about 20 MB a second, Beszel showed under 1% of it, the traffic of the agent's own container. The node's CPU, memory and disk and its containers are right. **Found and fixed:** the stack OpsCrew deployed left Beszel's hub without a single node. The agents presented a token and a hub key the hub was never given, and got HTTP 401. Now `provision` gives both, and every node shows up in hub and agent mode (`agents/src/addons/swarm-own.docker.test.ts`, `swarm-portainer.docker.test.ts`).
7. **OpenLiteSpeed after the `app` service is made again (R6.8): verified** (`iac-templates/src/swarm/edge-address.docker.test.ts`). With a new VIP it answered 503 for the 2 minutes watched, until `docker service update --force` restarted it. An update keeps the VIP and the site. Nginx follows the new address at once.
8. **Docker Engine AuthZ bypass CVE details:** Referenced only as a motivating factor against `authz` plugins; exact Moby GHSA commit ranges were not fetched directly (R1.3): still **`UNVERIFIED`**, and nothing OpsCrew does depends on it.

**Folders in memory** (`iac-templates/src/swarm/memory-folders.docker.test.ts`): `docker stack deploy` ignores `tmpfs:` without a word. The long-syntax mount is a tmpfs, starts empty with each container and counts toward the memory limit. It has the owner and rights of the image's folder of that name, or is root's with mode 755 where the image has none, as outside a Swarm.

**Also found by these tests:** `docker stack deploy` refuses `healthcheck.start_interval`, so no stack with Nginx or OpenLiteSpeed could be deployed, and the add-ons' Caddy lacked the capability its binary needs, so Grafana's and Beszel's pages never came up (both fixed with T11326). Fixed with it too: Nginx with `security.basicAuth` or an Origin Certificate never started, because its folder in memory was root's and it runs as user 101; OpenLiteSpeed stopped and started again until the version file existed; neither got a first certificate from certbot, which needs the running web server; Headscale's add-on never started (its policy file wasn't in the stack, and its image has no shell for the command that wrote its settings in a Portainer); Gitea had no administrator; and Alloy sent the logs without a label or a mask. `iac-templates/src/swarm/{edge-address,edge-https,memory-folders}.docker.test.ts` and the two files above prove each. Portainer's `GET /api/stacks` filtered by an environment leaves a Swarm's stacks out (`stack_list.go` 2.45.2 lists those by `SwarmID` only), so every `provision` after the first took the app's own stacks for ones deployed outside Portainer and stopped; OpsCrew now reads the list unfiltered and compares the environment itself.
