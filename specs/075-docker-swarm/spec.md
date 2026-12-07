# Feature Specification: 075 — Docker Swarm and Swarm Environments in Portainer

**Feature Branch:** `gemini/075-docker-swarm`  
**Tracking Issue:** `#256`  
**Status:** In Progress (Wave 1 + Wave 2)

## Overview

Users who already operate a Docker Swarm cluster—either directly on their own Swarm manager or managed through a Swarm environment in Portainer—want OpsCrew to deploy their applications as native Docker Swarm stacks with zero-downtime rolling updates (`deploy.update_config.order: start-first`), overlay network isolation, memory limits under `deploy.resources`, and the same hash-bound approval and secret-redaction guarantees OpsCrew enforces on every other target.

## User Stories

### US1 — Render a Swarm-compatible stack file (`@opscrew/iac-templates`)
As an operator deploying to Docker Swarm, I want OpsCrew to render a Swarm-valid Compose v3.8 stack file with `deploy.update_config.order: start-first`, `deploy.rollback_config`, `deploy.resources.limits.memory`, `deploy.restart_policy`, `overlay` networks (`internal: true` for backing services), `healthcheck`, `logging`, and no unsupported standalone Compose options (`mem_limit`, `restart`, `depends_on`, `env_file`, `container_name`, `build`, `security_opt`).

### US2 — Inspect and deploy to a Swarm environment in Portainer (`@opscrew/connector-portainer`)
As a Portainer user with a Docker Swarm environment, I want OpsCrew to inspect my Swarm environment (verifying manager control and cluster ID, listing existing stacks and Swarm services, checking for port 80/443 collisions), build a SHA-256 hash-bound stack plan bound to that Swarm ID, and create/update/remove Swarm stacks through Portainer's Swarm stack API (`/api/stacks/create/swarm/repository`, `/api/stacks/create/swarm/string`, `Prune: true`).

### US3 — Deploy to a user's own Docker Swarm manager over SSH (Wave 3–4, after shared schema approval)
As a user with my own Docker Swarm cluster (without Portainer), I want OpsCrew to detect an active Swarm manager during host inspection and deploy via `docker stack deploy -c ... --with-registry-auth --prune` under a hash-bound host plan.

## Functional Requirements

- **FR-7501 (Swarm stack YAML):** `renderSwarmStack(plan, ctx, options)` emits a `version: "3.8"` YAML document valid for `docker stack deploy` and Portainer Swarm stacks.
- **FR-7502 (Zero-downtime rolling updates):** Stateless `app` (and workers) emit `deploy.update_config` with `order: start-first`, `parallelism: 1`, `delay: 10s`, `failure_action: rollback`, `monitor: 30s`, and `deploy.rollback_config` with `order: start-first`. Apps with `deploy.strategy === "recreate"` (e.g. SQLite) emit `order: stop-first` and `replicas: 1`.
- **FR-7503 (Swarm resource & restart specs):** Every service sets memory limits under `deploy.resources.limits.memory` and restart policy under `deploy.restart_policy`; top-level `mem_limit` and `restart` are never emitted.
- **FR-7504 (No unsupported Compose keys):** Rendered Swarm stacks never contain `depends_on`, `env_file`, `container_name`, `build`, or `security_opt`. `validateSwarmStack(yaml)` deterministically verifies these invariants.
- **FR-7505 (Overlay networks):** Top-level networks use `driver: overlay` with `attachable: true`; the backend network (`internal`) sets `internal: true`.
- **FR-7506 (Stateful pinning):** Backing services and apps with local persistent volumes (`sqlite`/`files`) set `deploy.placement.constraints` (default `["node.role == manager"]`, configurable) and `replicas: 1` with `order: stop-first`.
- **FR-7507 (Zero secrets in YAML):** All app and service secrets appear only as `${VAR}` references in `environment:`; no secret values are ever written into the rendered file.
- **FR-7508 (Portainer Swarm inspection):** `inspectPortainer` with `allowSwarm: true` inspects active Swarm manager endpoints (`Swarm.ControlAvailable === true`), records `swarm.id` (from `/docker/info` or `/docker/swarm`), node/manager counts, and Swarm services (`GET /docker/services`). Worker-only endpoints (`ControlAvailable !== true`) produce a blocking finding. Default `allowSwarm: false` preserves existing standalone-only refusal behavior.
- **FR-7509 (Portainer Swarm stack API):** `PortainerClient` exposes `swarmInfo`, `listSwarmServices`, `createSwarmGitStack` (`POST /api/stacks/create/swarm/repository`), and `createSwarmStringStack` (`POST /api/stacks/create/swarm/string`), and supports `prune: true` on stack updates.
- **FR-7510 (Hash-bound Swarm stack plans):** `StackPlanSchema` carries optional `swarmId` covered by `stackPlanHash`. `applyStackPlan` refuses hash mismatches, dispatches Swarm stack creation endpoints when `swarmId` is set, and prunes removed services on update.
- **FR-7511 (Non-goals):** OpsCrew never runs `docker swarm init` or creates Swarm clusters, and never changes OpsCrew's own cloud-server multi-server architecture (feature 018 WireGuard + Compose).
