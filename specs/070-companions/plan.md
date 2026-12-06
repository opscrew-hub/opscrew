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
