# Research: 075 — Docker Swarm and Swarm Environments in Portainer

**Feature:** 075 — Docker Swarm (a Docker Swarm the user already runs, and Swarm environments in Portainer)  
**Date:** 2026-12-07  
**Roadmap decision:** Founder (2026-10-21), `specs/roadmap.md`: *"A Docker Swarm the user already runs, and Swarm environments in Portainer. Swarm gives true zero-downtime redeploys (`deploy.update_config.order: start-first`). It needs a Swarm variant of the stack: Portainer's swarm-stack API, `deploy.resources` for memory limits, overlay networks, no `depends_on` conditions, and no `env_file: stack.env`."*

All facts below are verified against official Docker Engine / Compose Deploy documentation (`docs.docker.com`) and Portainer CE/BE source & REST API documentation (`docs.portainer.io`, `github.com/portainer/portainer`).

---

## R1. `docker stack deploy` vs `docker compose` (Compose v3.8 / Deploy Specification)

Sources (official, checked 2026-12-11):
- [Deploy a stack to a swarm](https://docs.docker.com/engine/swarm/stack-deploy/) and the
  [Compose Deploy Specification](https://docs.docker.com/reference/compose-file/deploy/)
  (`update_config` with `order: start-first`, `failure_action: rollback`, `monitor`;
  `rollback_config`; `resources.limits.memory`; `restart_policy`; `placement.constraints`).
- [`docker service create`](https://docs.docker.com/reference/cli/docker/service/create/): the
  constraint fields, `node.id` among them, with `==` and `!=`.
- No docs page lists what Swarm ignores; the Docker CLI's stack loader does:
  [`types.go`](https://github.com/docker/cli/blob/master/cli/compose/types/types.go)
  (`UnsupportedProperties`, ignored with a warning: build, cgroup_parent, devices,
  external_links, links, network_mode, privileged, restart, security_opt, userns_mode and
  others; `DeprecatedProperties`: container_name, expose; `ForbiddenProperties`, which fail the
  load: mem_limit, memswap_limit and others),
  [`loader.go`](https://github.com/docker/cli/blob/master/cli/compose/loader/loader.go) and
  [`convert/service.go`](https://github.com/docker/cli/blob/master/cli/compose/convert/service.go)
  (`cap_add` and `cap_drop` become the service's `CapabilityAdd` and `CapabilityDrop`).
- [Store configuration data using Docker Configs](https://docs.docker.com/engine/swarm/configs/):
  configs are immutable; a changed one gets a new name.
  [`convert/compose.go`](https://github.com/docker/cli/blob/master/cli/compose/convert/compose.go)
  reads `file:` configs and skips `external` ones; `FileObjectConfig` has no `content` field, so
  inline `content:` doesn't work with `docker stack deploy`.
- [Networks top-level element](https://docs.docker.com/reference/compose-file/networks/):
  `internal` isolates a network from outside; `attachable` lets standalone containers join.

`docker stack deploy -c <file> --with-registry-auth --prune <stack>` parses a Compose file into Swarm Service specs (`ServiceSpec`). Several keys used in OpsCrew's standalone Compose renderer (`packages/iac-templates/src/portainer-target/stack.ts` and `runtime/`) are either **ignored** or **unsupported** in Swarm:

| Key / Feature | Standalone Compose | Docker Swarm (`docker stack deploy`) | 075 Decision |
|---|---|---|---|
| `version` | Optional (Compose Spec) | `version: "3.8"` widely accepted across Docker 20.10–28.x and Portainer 2.x Swarm stacks | Emit `version: "3.8"` |
| `mem_limit`, `memswap_limit` | Enforced | **Forbidden**: the stack fails to load | Move to `deploy.resources.limits.memory` |
| `restart: unless-stopped` | Enforced | **Ignored** | Move to `deploy.restart_policy` (`condition: any`, `delay: 5s`) |
| `depends_on` (long-form `condition: service_healthy`) | Enforced | No effect on start order | Omit `depends_on` entirely; rely on Swarm task restarts + `healthcheck` |
| `env_file: stack.env` | Supported | Read by the CLI and merged into `environment`; a Portainer stack has no `stack.env` beside it | Never emit `env_file`; pass explicit `${VAR}` references in `environment:` |
| `container_name` | Supported | **Not supported** (deprecated property, warned) | Never emit `container_name` |
| `build` | Supported | **Ignored** (Swarm schedules pre-built images) | Always emit pinned digest image references |
| `security_opt` (`no-new-privileges:true`) | Supported | **Ignored by `docker stack deploy`** (emits warning) | Omit `security_opt` in Swarm stacks; document clearly |
| `cap_add`, `cap_drop` | Supported | Supported: the service's `CapabilityAdd` and `CapabilityDrop` (`convert/service.go`); older Compose v3 references listed them as ignored | Keep `cap_drop: ["ALL"]` on hardened stateless services |
| `read_only` & `tmpfs` | Supported | Supported (`ReadOnly`, `Mounts` type `tmpfs`) | Keep `read_only: true` + `tmpfs` where used |
| `healthcheck` | Supported | **Supported**; Swarm gates rolling updates and rollbacks on task health | Always emit `healthcheck` on `app` and backing services |
| `logging` | Supported | **Supported** (`json-file` rotation options) | Keep `json-file` with `max-size: "10m"`, `max-file: "3"` |
| `networks` | Default `bridge` | **`driver: overlay`** required for cross-node routing; `internal: true` supported on overlay networks | Emit `edge` (`driver: overlay`, a way out) and `internal` (`driver: overlay`, `internal: true`); neither `attachable`, so no standalone container joins the database network |
| `configs` | Bind mounts | `file:` and `external: true` only; immutable | Content-hashed names; `file:` on the user's own Swarm, `external` in Portainer (plan.md) |
| `deploy.update_config` | Ignored by standalone Compose | **Native zero-downtime rolling updates**: `order: start-first`, `parallelism: 1`, `delay: 10s`, `failure_action: rollback`, `monitor: 30s` | Emit `order: start-first` + `failure_action: rollback` + `deploy.rollback_config` for stateless web/worker services; `order: stop-first` + `replicas: 1` for `strategy: recreate` (SQLite) and stateful services |
| `deploy.placement.constraints` | Ignored | Pins tasks to specific nodes (`node.id`, `node.hostname`, `node.role`, labels) | Pin every service with node-local data to `node.id == <the inspected node's id>`, bound into the plan; never by role or hostname (plan.md) |

---

## R2. Docker Engine API for Swarm Inspection

Source: the [Engine API reference](https://docs.docker.com/reference/api/engine/version/v1.47/#tag/System/operation/SystemInfo)
and its schema, [`api/swagger.yaml`](https://github.com/moby/moby/blob/master/api/swagger.yaml)
(`SystemInfo.Swarm` is `SwarmInfo`: `NodeID`, `NodeAddr`, `LocalNodeState`, `ControlAvailable`,
`Nodes`, `Managers`, `Cluster`).

1. **`GET /info` (`Swarm` object):**
   - `Swarm.LocalNodeState`: `"active"` | `"inactive"` | `"pending"` | `"locked"` | `"error"`.
   - `Swarm.ControlAvailable`: `boolean` — `true` only on a Swarm **manager** node. Deploying or managing Swarm stacks fails on worker nodes (`ControlAvailable: false`).
   - `Swarm.Cluster.ID`: string — the Swarm cluster identifier (`SwarmID` required by Portainer's Swarm stack API).
   - `Swarm.Nodes`: total registered nodes; `Swarm.Managers`: total managers.
2. **`GET /swarm`:**
   - Returns `{ "ID": "<cluster-id>", ... }` on a manager node; authoritative fallback when `/info` omits `Swarm.Cluster.ID`.
3. **`GET /services`:**
   - Returns Swarm services with:
     - `ID`: string
     - `Spec.Name`: string (typically `<stack>_<service>`)
     - `Spec.Labels["com.docker.stack.namespace"]`: stack name
     - `Spec.Mode.Replicated.Replicas`: desired replica count
     - `Spec.TaskTemplate.ContainerSpec.Image`: image ref
     - `Endpoint.Ports`: array of `{ PublishedPort, TargetPort, Protocol, PublishMode }` (used to detect host/ingress port conflicts on 80/443).
     - `UpdateStatus.State`: `"updating"` | `"paused"` | `"completed"` | `"rollback_started"` | `"rollback_completed"`.

---

## R3. Portainer Swarm Stack API

Source: Portainer's handlers,
[`create_swarm_stack.go`](https://github.com/portainer/portainer/blob/develop/api/http/handler/stacks/create_swarm_stack.go)
(`POST /stacks/create/swarm/repository` needs `Name`, `SwarmID` and `RepositoryURL`;
`POST /stacks/create/swarm/string` needs `Name`, `SwarmID` and `StackFileContent`) and
[`stack_update.go`](https://github.com/portainer/portainer/blob/develop/api/http/handler/stacks/stack_update.go)
(`PUT /stacks/{id}` with `StackFileContent`, `Env` and `Prune`, "Removes services that are no
longer referenced"; it applies to file-based stacks and detaches a Git stack's auto-update).

Portainer distinguishes Swarm stacks (`Type: 1`) from Standalone Compose stacks (`Type: 2`):

| Operation | Endpoint | Key Payload Fields |
|---|---|---|
| Get Swarm ID | `GET /api/endpoints/{id}/docker/info` (`Swarm.Cluster.ID`) or `GET /api/endpoints/{id}/docker/swarm` (`ID`) | Manager node required |
| Create Swarm stack from Git | `POST /api/stacks/create/swarm/repository?endpointId={id}` | `Name`, `SwarmID`, `RepositoryURL`, `RepositoryReferenceName`, `ComposeFile`, `AdditionalFiles`, `RepositoryAuthentication`, `RepositoryUsername`, `RepositoryPassword`, `AutoUpdate`, `Env`, `TLSSkipVerify: false`, `FromAppTemplate: false` |
| Create Swarm stack from string | `POST /api/stacks/create/swarm/string?endpointId={id}` | `Name`, `SwarmID`, `StackFileContent`, `Env`, `FromAppTemplate: false` |
| Update Git stack settings | `POST /api/stacks/{stackId}/git?endpointId={id}` | Same as standalone; set `Prune: true` for Swarm so removed services are pruned |
| Redeploy Git stack | `PUT /api/stacks/{stackId}/git/redeploy?endpointId={id}` | Same as standalone; set `Prune: true` for Swarm |
| Update string stack | `PUT /api/stacks/{stackId}?endpointId={id}` | `StackFileContent`, `Env`, `Prune: true`, `PullImage: false` |
| Delete stack | `DELETE /api/stacks/{stackId}?endpointId={id}` | Same endpoint as standalone |

**Important Swarm details in Portainer:**
- Every Swarm stack creation requires a non-empty `SwarmID`.
- Unlike standalone Compose where `Prune: false` keeps sidecars predictable, Swarm stack updates benefit from `Prune: true` so services removed from the plan do not linger as orphaned Swarm services.
- Stack `Env` entries are passed as `[{ name, value }]` (never written into `env_file` on disk), and Portainer interpolates `${VAR}` references in the Swarm stack YAML at deploy time.

---

## R4. Zero-Downtime Redeploys & Stateful Safety

- **Stateless `app` service (`deploy.strategy !== "recreate"`):**
  - `deploy.update_config.order: start-first` starts the new container task and waits for its `healthcheck` to report healthy (plus `monitor: 30s`) before routing traffic away from and stopping the old task.
  - `failure_action: rollback` with `deploy.rollback_config.order: start-first` automatically reverts to the previous healthy digest if the new image fails health checks.
- **Stateful services (databases, caches with persistence, SQLite/files apps):**
  - Docker Swarm named volumes are node-local by default (unless backed by a cluster storage driver): [Volumes](https://docs.docker.com/engine/storage/volumes/) says containers can't share data with the `local` driver. That a task rescheduled onto another node then mounts an empty volume follows from it; no official page states it in those words.
  - Therefore, OpsCrew pins every service with node-local data (backing services, and an app, worker or companion with a `sqlite` or `files` volume) to `node.id == <the inspected node's id>`, bound into the plan, with `replicas: 1` and `update_config.order: stop-first`. The first design pinned to `node.role == manager`, which a second manager breaks (the review of 8d831a37f, finding 2).
- **Scope boundary:** OpsCrew never initializes (`docker swarm init`) or creates Swarm clusters; it only targets a Docker Swarm the user already runs (directly over SSH or via a Swarm environment in Portainer). For OpsCrew-provisioned cloud servers, WireGuard + Compose (feature 018) remains the design.
