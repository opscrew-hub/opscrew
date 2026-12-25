# Implementation Plan: Multi-container companion services from pinned images (Feature 070)

**Branch**: `feat/070-companions-w1` (Wave 1) | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

## Technical Decisions

1. **Dedicated schema module (`packages/plan-schema/src/companions.ts`):** Mirrors
   `public-ports.ts` and `storage-volumes.ts`. Keeps companion image pinning, capability allowlist,
   container-path validation, Constitution IV `env`/`envFrom` split, DFS cycle detection, cross-plan
   port conflict checks, and target/topology refusals in one testable module exported from the root
   of `@opscrew/plan-schema`.
2. **Combined public-port helper (`allPublicPortsOf`):** Exported from `public-ports.ts` /
   `@opscrew/plan-schema` so `067`'s `publicPortsOf(plan)` stays backward-compatible while
   `allPublicPortsOf(plan)` merges `app.publicPorts` and enabled `companions[*].publicPorts` for
   global conflict validation (Wave 1) and universal firewall/SecOps wiring across all 11 cloud
   providers + own servers (Wave 2).
3. **Single memory accounting choke point (`packages/agents/src/shared/memory.ts`):** Adding
   `companions?: DeployPlan["companions"]` to `AppMemoryInput` and including every enabled
   companion in `appMemoryLimits` ensures server sizing (`design/sizing.ts`), own-server fit checks
   (`provision/server-fit.ts`), and `advise` automatically sum companion RAM without duplication.
4. **Fail-closed Wave 1 rendering & provisioning guard:** Until Wave 2 renders companion containers
   and opens their firewall ports, `renderCompose`, `renderPortainerStack`, and `runProvision` throw
   `OpsCrewError("INVALID_INPUT")` on any plan with enabled `companions`, and `applyDeclared` notes
   that provisioning waits for Wave 2 so users are never misled or silently lose companion services.
5. **Wave split:**
   - **Wave 1 (this branch):** `specs/070-companions/*`, `specs/roadmap.md`, `packages/plan-schema`,
     `packages/agents` (memory, declared, design, environments, advise), and fail-closed Wave 1
     guards + tests.
   - **Wave 2:** `@opscrew/iac-templates` (Compose & Portainer companion rendering, `allPublicPortsOf`
     wiring across all cloud provider firewalls & own-server UFW) and `@opscrew/secops` companion
     security rules; removal of Wave 1 fail-closed guards.
   - **Wave 3:** `status`, `verify`, `logs`, `snapshot`/`restore`/`retarget` integration,
     multi-container mail-suite fixture tests, and `docs/guide/companions.md`.

## Constitution Check

- **Principle I (Hash-bound approvals):** Companion containers, their volume mounts, and their
  public firewall ports are declared in `plan.yaml` and applied only through hash-approved plans.
- **Principle IV (No secrets):** Strict split between non-secret `env` literals (secret-named keys
  and reserved keys refused) and `envFrom` referencing `app.env` entries stored via `048`
  `opscrew values`.
- **Principle VI (Contracts-first boundaries):** All schemas and helpers are exported from the root
  of `@opscrew/plan-schema`; no internal deep imports.
- **Principle VII (Test-first and verifiable):** Every schema rule, cycle check, secret-key guard,
  port collision check, sizing calculation, design/declared carry-through, and Wave 1 fail-closed
  guard is covered by deterministic unit tests.

## Apps that bring their own database (#617, 2026-12-25)

Decided by the lead. `T7010` to `T7013` in `tasks.md`.

1. **A drill starts the companions** in their `dependsOn` order, after the restored services and
   before the app, on the restored folders only. They get the drill's own network without a way out,
   and publish no port. One that doesn't get healthy makes the drill fail as `start`, and names it.
2. **A new folder gets the companion's owner.** Before the first start, a folder that is missing or
   empty gets the numeric `user` of the companion that mounts it read-write. A folder with content
   is never changed. When the app and companions share it, the present rule for the app's image wins.
3. **`storage.volumes[].snapshot`:** `live` (default, as today), `stopped` or `none`.
   - `stopped`: the containers that mount the folder stop for its copy and start again, also when the
     copy fails, with the way that parts with `online: false` already have. The approval of a
     snapshot and of a schedule says that the app isn't reachable meanwhile.
   - `none`: the folder isn't in snapshots nor in the copy off the server. A restore leaves the live
     one as it is, a drill starts with an empty one, a move still copies it, and the summaries say so.
   - `design` and `advise` name a companion whose image is a known database server and whose folder is
     copied `live`. No dump command of the user's own: a stopped copy covers every engine without one
     more command that runs with the database's password.
4. **`companions[].shmSizeMb`:** 64 to 4096, at most the companion's memory, as Compose's `shm_size`.
5. **`deploy.healthTimeoutSeconds`:** 60 to 900. Absent keeps today's 60 seconds, or 120 for PHP. It
   holds wherever a new copy is waited for: the deploy, a rollback, a canary, a copy the autoscaler
   adds, a drill and Swarm. With `deploy.strategy: recreate`, visitors may wait longer than an edge
   does (Cloudflare gives up after 100 seconds); the design's notes say so.

An app that uses none of the new fields renders the same bytes, except where 1 and 2 fix it.
