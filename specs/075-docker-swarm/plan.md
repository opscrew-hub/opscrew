# Implementation Plan: 075 — Docker Swarm and Swarm Environments in Portainer

## Architecture & Package Ownership

### Wave 1 — Feature Specification (`specs/075-docker-swarm/`)
- `research.md`, `spec.md`, `plan.md`, `tasks.md` grounded in official Docker & Portainer docs.

### Wave 2 — Non-Shared Core Building Blocks (Zero shared-file edits)
1. **`packages/iac-templates/src/swarm/`** (`@opscrew/iac-templates`):
   - `stack.ts`:
     - `renderSwarmStack(plan, ctx, options)`: renders a complete Swarm v3.8 stack file for `app`, `workers`, `cron`, `companions`, backing `services`, and ingress (`caddy` / `cloudflared` / `proxy`) with:
       - `deploy.update_config.order: start-first`, `failure_action: rollback`, `deploy.rollback_config`
       - `deploy.resources.limits.memory`, `deploy.restart_policy`
       - `deploy.placement.constraints` for stateful services & SQLite/files apps
       - `overlay` networks (`edge`, `internal` with `internal: true`)
       - `healthcheck`, `logging`, `read_only`/`tmpfs`, `cap_drop` (no `security_opt`, `mem_limit`, `restart`, `depends_on`, `env_file`, `container_name`, `build`)
     - `validateSwarmStack(yaml)`: returns a list of Swarm incompatibility errors (empty when valid).
     - `renderSwarmDeployCommand(stackName, composePath)`: deterministic `docker stack deploy -c <path> --with-registry-auth --prune --resolve-image always <stackName>` helper.
   - `index.ts` & export from `packages/iac-templates/src/index.ts`.
   - `stack.test.ts`: comprehensive tests covering web apps, non-web apps, backing services (Postgres, Valkey, MySQL), SQLite recreate strategy, workers/cron, Caddy/proxy/tunnel ingress modes, placement constraint overrides, zero secret literals, and `validateSwarmStack` negative cases.

2. **`packages/connectors/portainer/src/`** (`@opscrew/connector-portainer`):
   - `client.ts`:
     - Parse `Swarm.Cluster.ID`, `Swarm.ControlAvailable`, `Swarm.Nodes`, `Swarm.Managers` in `dockerInfo`.
     - Add `swarmInfo(environmentId)`, `listSwarmServices(environmentId)`, `createSwarmGitStack(environmentId, swarmId, input)`, `createSwarmStringStack(environmentId, swarmId, input)`.
     - Add optional `prune?: boolean` to `updateGitStack`, `redeployGitStack`, `updateStringStack`.
   - `facts.ts`, `findings.ts`, `inspect.ts`:
     - Add optional `swarm?: { id: string; nodes?: number; managers?: number }` on `PortainerFacts["environment"]` and `swarmServices?: SwarmServiceSummary[]` on `PortainerFacts`.
     - Add `finding.swarmWorkerNode(name)` for non-manager Swarm endpoints.
     - Add `allowSwarm?: boolean` (default `false`) to `inspectPortainer`.
   - `plan.ts` & `apply.ts`:
     - Add optional `swarmId` to `StackPlanSchema` (included in `stackPlanHash`).
     - In `planStacks`: detect `facts.environment?.swarm`, inspect `facts.swarmServices` for port 80/443 conflicts and outside Swarm stacks, emit `swarmId` on `StackPlan`.
     - In `applyStackPlan`: when `plan.swarmId` is present, call `createSwarmGitStack` / `createSwarmStringStack` on create and pass `prune: true` on update.
   - `__fixtures__/fake-portainer.ts`: add Swarm routes (`/docker/swarm`, `/docker/services`, `/api/stacks/create/swarm/repository`, `/api/stacks/create/swarm/string`, manager/worker `Swarm` info).
   - `swarm.test.ts`: full unit & plan/apply tests for Swarm inspection, worker refusal, standalone backwards compatibility, Swarm stack creation/update/prune/teardown, hash-mismatch refusal, and secret redaction.

### Wave 3 — Shared-Schema Proposal (Requires Core Lead Review on `#256`)
Before editing `packages/plan-schema`:
- Propose adding optional `swarm?: boolean` (or `orchestrator?: "compose" | "swarm"`) on `PortainerTargetSchema` and `OwnTargetSchema` (plus optional `statefulNodeConstraint?: string`) in issue `#256`.

### Wave 4 — Agent, CLI, MCP, and User Docs Wiring (After Wave 3)
- Wire Portainer interview/design/provision/verify/drift/destroy for Swarm environments.
- Wire user's own Swarm manager SSH inspection & `docker stack deploy` in `@opscrew/connector-ssh-host` and `@opscrew/agents`.
- Add `docs/guide/docker-swarm.md` and update `docs/guide/portainer-target.md`.

## Safety & Verification
- Zero live cloud/Swarm calls in unit tests; all Portainer HTTP calls go through `FakePortainer` with pinned-TLS / redaction guarantees.
- `pnpm format`, `pnpm lint`, `pnpm turbo run typecheck --filter=@opscrew/iac-templates --filter=@opscrew/connector-portainer`, and full package test suites must pass with 0 failures.
