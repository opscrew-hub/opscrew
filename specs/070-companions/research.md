# Research: Multi-container companion services from pinned images (Feature 070)

**Feature:** `070-companions` | **Date:** 2026-12-06
**Sources:** this repository at `444343f21` (`packages/plan-schema`, `packages/agents`,
`packages/iac-templates`, `packages/secops`), GitHub issue [#226](https://github.com/opscrew-hub/opscrew/issues/226)
and Engineering Lead audit (`issuecomment-7456840838`), Feature 066 (`specs/066-declared-app`),
Feature 067 (`specs/067-public-ports`), Feature 068 (`specs/068-apps-without-web`), Feature 069
(`specs/069-storage-volumes`), and the official OpsCrew template catalog blocker `G6`.

---

## R1. What exists today and blocker `G6`

Today an OpsCrew plan runs only:
1. One application image (`app`, plus optional `workers` and `cron` sharing that image), and
2. Backing services chosen from OpsCrew's fixed service catalog (`postgres`, `mariadb`, `valkey`,
   `redis`, `dragonfly`, `mongodb`, `nats`, `rabbitmq`, `kafka`, `redpanda`, `opensearch`,
   `meilisearch`, `clickhouse`, `garage`).

Self-hosted suites that ship multiple distinct container images beside the main app — including
**mailcow** (`mailcow-dockerized`, up to 17 companion containers: `postfix`, `dovecot`, `rspamd`,
`clamd`, `sogo`, `php-fpm`, `unbound`, `memcached`, `ofelia`, etc.), **Immich**
(`immich-machine-learning`), and **Paperless-ngx** (`gotenberg`, `tika`) — currently hit catalog
blocker **`G6`**:

> `The core's plan runs no container from another image: workers run the app's image and backing services come only from its service catalog; this template's other image(s) ... would each run as a container of their own.`

Feature 070 removes blocker `G6` additively on top of `067` (public ports) and `069` (multiple
persistent volumes) while enforcing every OpsCrew supply-chain, isolation, and Constitution I/IV
guarantee.

## R2. Schema design (`companions`) and Engineering Lead security invariants

1. **Cardinality & naming:**
   - Optional `companions?: CompanionService[]` (1–24 entries; covers mailcow's 17 companions with
     headroom) on both `DeployPlanSchema` and `DeclaredAppSchema`.
   - Each `name` uses `ComponentNameSchema` (`/^[a-z][a-z0-9-]*$/`, refusing OpsCrew's reserved
     names `app`, `release`, `cron`, `proxy`, `caddy`, `sysctl`, `stamp`) and must be unique across
     `processes.workers`, `services`, and `companions`.
   - Optional `enabled` (default `true`, matching `WorkerSchema` and `PlanServiceSchema`).

2. **Supply-chain digest pinning (`CompanionImageSchema`):**
   - Structured `{ repository, tag, digest }` where `digest` strictly matches `/^sha256:[0-9a-f]{64}$/`.
   - Floating tags without a SHA-256 digest are refused at schema validation time.
   - `companionImageRef(image)` renders `${image.repository}:${image.tag}@${image.digest}`.

3. **Strict Constitution IV secret separation (`env` vs `envFrom`):**
   - `env?: Record<string, string>` holds **non-secret literal configuration only**:
     - Keys must match `EnvVarNameSchema` (`/^[A-Z_][A-Z0-9_]*$/`).
     - Refuses reserved/dangerous keys (`OPSCREW_*`, `COMPOSE_*`, `DOCKER_HOST`, `LD_PRELOAD`,
       `LD_LIBRARY_PATH`, `PATH`).
     - Refuses secret-named keys (`*_SECRET`, `*_PASSWORD`, `*_PASSWD`, `*_TOKEN`, `*_API_KEY`,
       `*_PRIVATE_KEY`, `*_DSN`, `DATABASE_URL`, `REDIS_URL`, etc.) so credentials can never leak
       into `plan.yaml`, `declared.yaml`, or Git.
     - Values must be single-line strings without null bytes (`max 1024`).
   - `envFrom?: string[]` lists unique `EnvVarNameSchema` names referencing declared `app.env`
     entries whose actual secret values live solely in `.env` on the server via `opscrew values`
     (Feature 048) — never in `plan.yaml` or Git.

4. **Exec-form commands and healthchecks:**
   - `command?: string[]` and `entrypoint?: string[]` are strictly exec-form argv arrays (never
     shell strings), preventing unintended `/bin/sh -c` evaluation during rendering.
   - `healthCheck?: CompanionHealthCheckSchema` uses an exec-form `command: string[]` (`min 1`)
     with bounded `intervalSeconds` (`5..300`, default `30`), `timeoutSeconds` (`2..60`, default
     `5`), `retries` (`1..20`, default `3`), and `startPeriodSeconds` (`0..600`, default `15`).

5. **Non-negotiable container hardening:**
   - `privileged: true`, `network_mode: host`, `pid: host`, and raw `/var/run/docker.sock` bind
     mounts are structurally impossible in `CompanionServiceSchema` (`strictObject`).
   - `capAdd?: CompanionCapability[]` accepts only a strict allowlist of non-root/minimal Linux
     capabilities (`CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE`, `NET_BIND_SERVICE`, `FOWNER`,
     `FSETID`, `KILL`) — never `SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE`, or `ALL`.
   - `readOnlyRoot?: boolean` (default `false`) with optional `tmpfs?: string[]` (safe absolute
     container paths such as `["/tmp", "/run"]`) so hardened images can write runtime pid/socket
     files without a writable root filesystem.
   - Every companion joins only the app's isolated Docker network (049), sets
     `security_opt: [no-new-privileges:true]`, `cap_drop: [ALL]`, explicit `mem_limit` /
     `memswap_limit`, `restart: unless-stopped`, and bounded `json-file` logging (`max-size: 10m`,
     `max-file: 3`).

6. **Shared & companion-only `storage.volumes` (069 integration):**
   - `companions[*].volumes?: Array<{ volume, target, readOnly? }>` references declared
     `storage.volumes[*].name` entries from Feature 069.
   - Every `target` must be an absolute POSIX container path with no `..` traversal, never `/`, and
     never a sensitive host/system path (`/etc`, `/proc`, `/sys`, `/dev`, `/var/run`,
     `/run/docker.sock`, or anything under `/proc/`, `/sys/`, `/dev/`, `/var/run/`).
   - Mount targets within one companion must be unique and non-overlapping.
   - Multiple companions (and `app`) may mount the same `storage.volumes` entry (for example
     `postfix` and `dovecot` sharing `vmail`).

7. **Dependencies, public ports, and deploy strategy:**
   - `dependsOn?: ComponentNameSchema[]` lists unique names referencing declared `services` or
     other `companions`; validated for existence (enabled) and **acyclic** dependency graph via
     DFS cycle detection.
   - `publicPorts?: PublicPortsSchema` reuses Feature 067's `PublicPortsSchema`.
   - `allPublicPortsOf(plan)` returns the combined public ports of `app.publicPorts` and all
     enabled `companions[*].publicPorts`, feeding directly into `067`'s `CLOUD_PROVIDERS` firewall
     and SecOps wiring with zero hardcoded provider list (all 11 cloud providers + own server).
   - Global uniqueness enforced across `app.publicPorts`, every enabled companion's `publicPorts`,
     SSH (`22/tcp`), web edge (`80/tcp`, `443/tcp`, `443/udp`), and WireGuard ports.
   - When any enabled companion exposes `publicPorts`, `deploy.strategy` must be `"recreate"`
     (matching `067` `app.publicPorts`, because two copies cannot bind the same host port).

## R3. Target, scaling, preview, and memory accounting rules

- **Supported targets:** created cloud servers (`isCloudTarget`), user's own server (`own`),
  Portainer (`portainer`), and `localhost` (`local-compose`). Works with both standard web apps
  and `068` worker-only apps (`app.healthCheck`).
- **Refused targets & topologies:**
  - Serverless/static sites (`cloudflare-workers`, `github-pages`),
  - Shared hosting accounts (`hosting`),
  - Managed cloud targets (`aws`, `azure`, `gcp` — single-host Compose/Portainer v1 scope),
  - Multi-server web copies (`app.servers`), worker copies on extra servers
    (`processes.workers[*].servers`), autoscaling (`scaling.autoscale` and
    `checkAutoscalePolicyForPlan`), and `environment.previews`.
- **Memory accounting:** `appMemoryLimits` (`packages/agents/src/shared/memory.ts`) includes every
  enabled companion's `memoryMb`, automatically flowing into server sizing (`design/sizing.ts`),
  own-server fit checks (`provision/server-fit.ts`), and `advise`.

## R4. Wave split and fail-closed sequencing

- **Wave 1 (this branch):** `specs/070-companions/*`, `specs/roadmap.md`, `packages/plan-schema`
  (`companions.ts`, `plan.ts`, `declared.ts`, `public-ports.ts`, `placement.ts`,
  `controller-policies.ts`, `index.ts`, regenerated JSON schemas, unit tests), `packages/agents`
  (`shared/memory.ts`, `declared/{apply,target}.ts`, `design/{components,kept-edits,run,sizing}.ts`,
  `environments/shared-parts.ts`, `advise/rules/scaling.ts`), plus **fail-closed Wave 1 guards**
  in `renderCompose`, `renderPortainerStack`, and `runProvision` refusing `companions` until
  Wave 2 renders them.
- **Wave 2:** Compose & Portainer rendering (`@opscrew/iac-templates`), `allPublicPortsOf(plan)`
  firewall wiring across all cloud providers + `server-firewall.sh.tftpl` + own-server UFW, and
  SecOps rules (`@opscrew/secops`).
- **Wave 3:** `status`, `verify`, `logs`, `snapshot`/`restore`/`retarget`, end-to-end multi-container
  fixture tests, and `docs/guide/companions.md`.
