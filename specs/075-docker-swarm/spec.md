# Feature Specification: 075, Docker Swarm and Swarm environments in Portainer

**Feature branch:** `gemini/075-docker-swarm` (taken over by the core's lead, 2026-12-10)
**Issue:** #256 · **Pull request:** #257
**Scope (the founder, 2026-12-09, `specs/roadmap.md`):** 0.2.15 ships Swarm environments in
Portainer with a single manager, refusing every plan feature not yet supported. The user's own
Swarm over SSH has its building block here (US3), and its wiring and ADR follow in the next
release.

## Overview

Users who already run a Docker Swarm want OpsCrew to deploy their app as a Swarm stack, for
rolling updates without downtime (`deploy.update_config.order: start-first`), with the same
hash-bound approvals and secret handling as every other target. OpsCrew never creates a Swarm.

## User stories

### US1: a Swarm stack Docker accepts (`@opscrew/iac-templates`)
As a user deploying to a Swarm, I want OpsCrew to render a stack that `docker stack deploy` and
Portainer accept as is, keeps every database on the node that holds its data, and refuses any part
of my plan it can't deploy to a Swarm yet, rather than leaving it out.

### US2: a Swarm environment in Portainer (`@opscrew/connector-portainer`)
As a Portainer user with a Swarm environment, I want OpsCrew to inspect it, refuse what it can't
deploy to safely, and create, update and remove the app's Swarm stack and its settings files under
a plan bound by hash to that Swarm.

### US3: my own Swarm over SSH (`@opscrew/connector-ssh-host`; wiring in the next release)
As a user with my own Swarm manager, I want OpsCrew to deploy with `docker stack deploy` under a
hash-bound host plan that checks, before every change, that it is still talking to the plan's
Swarm.

### US4: deploying to a Portainer Swarm end to end (`@opscrew/agents`, 0.2.15)
As a Portainer user, I want `opscrew design`, `provision`, `verify`, `drift` and `destroy` to work
on a Swarm environment as they do on a standalone one, and the app's later deploys to reach it.

## Functional requirements

### The stack (US1)
- **FR-7501, the render:** `renderSwarmStack(plan, ctx, options)` returns the stack file
  (`version: "3.8"`) and its settings files (`configs`). `docker stack config` accepts every
  rendered stack (an `OPSCREW_DOCKER_TESTS=1` test).
- **FR-7502, rolling updates:** the app and its workers update with `order: start-first`,
  `parallelism: 1`, `delay: 10s`, `failure_action: rollback`, `monitor: 30s`, and roll back with
  `order: start-first`. An app with `deploy.strategy: recreate` (SQLite) uses `stop-first` and one
  replica. Workers get their plan's `count`.
- **FR-7503, limits and restarts:** every service sets `deploy.resources.limits.memory` and
  `deploy.restart_policy`; `mem_limit`, `memswap_limit` and `restart` are never emitted.
- **FR-7504, keys Swarm ignores:** no service has `depends_on`, `env_file`, `container_name`,
  `build` or `security_opt`.
- **FR-7505, networks:** two overlay networks. `edge` gives a way out and carries the app, its
  workers, cron, companions and the ingress (Caddy, cloudflared). `internal` (`internal: true`)
  carries the backing services and the services that talk to them. Neither is `attachable`.
- **FR-7506, data stays on its node:** every service that keeps data on its node (the backing
  services, and an app, worker or companion with a `sqlite` or `files` volume) runs one replica,
  updates `stop-first`, and is pinned with `node.id == <dataNodeId>`: the id of the node OpsCrew
  inspected, bound into the plan. A role or hostname is never used, since a second manager or a
  renamed node would move a database to an empty volume.
- **FR-7507, no secret in the stack:** values appear only as `${VAR}` references. The variables a
  stack needs are read from its rendered content (`swarmStackEnvKeys`). A plan refuses a stack
  whose `${VAR}` has no value, and a value the stack doesn't name, so a missing variable never
  becomes an empty password. A rotation's previous-value variables (`APP_PREVIOUS_KEYS`,
  `BETTER_AUTH_SECRETS`) are optional.
- **FR-7508, settings files as Swarm configs:** the Caddyfile, the crontab and the services' files
  are Swarm configs named `opscrew-<app>-<key>-<12 hex of their SHA-256>`, so a changed file is a
  new config and a config is never changed in place. On the user's own Swarm, they are `file:`
  configs next to the stack file. In Portainer, they are `external` configs OpsCrew creates before
  the stack, with each name and SHA-256 bound into the plan. A config of the same name with other
  content is a finding.
- **FR-7509, refusals:** a plan is refused, in one plain-English message naming each feature and
  what to change, when it uses: a release command; a service's one-time setup; a kernel setting a
  service needs; `security.basicAuth` (never left out, since that would open the app); Cloudflare
  origin TLS to the stack's Caddy; snapshots (`deploy.snapshots`, `snapshots`); variables with the
  reserved `OPSCREW_` or `COMPOSE_` prefixes; or an image that isn't a GHCR image pinned by digest.

### Portainer (US2)
- **FR-7510, inspection:** `inspectPortainer` with `allowSwarm: true` reads the environment's
  Swarm: its cluster id, its node and manager counts, the inspected node's id, its services and
  their published ports, its stacks and its configs. Blocking findings:
  - the endpoint isn't a manager (`ControlAvailable` false);
  - the Swarm has more than one manager (0.2.15's scope);
  - a manager reports no node id;
  - ports 80 or 443 are published by a service outside the app's stack;
  - a stack of the app's name exists outside Portainer (deployed with `docker stack deploy`);
  - a config of a planned name has other content;
  - a list Portainer refuses to OpsCrew (a refused read is a finding, never "nothing there").
  Without `allowSwarm` (the default), a Swarm environment is refused as before.
- **FR-7511, hash-bound stack plans:** a Swarm stack plan carries `swarmId` and a
  `swarm-configs` change listing each config's name and SHA-256, all covered by `stackPlanHash`.
  Apply refuses a hash mismatch, refuses a config whose content differs from its bound SHA-256
  before any call, creates the configs before the stack, creates the stack through Portainer's
  Swarm endpoints (`/api/stacks/create/swarm/repository`, `/api/stacks/create/swarm/string`), and
  updates it with `Prune: true`.

### The user's own Swarm over SSH (US3)
- **FR-7512, the host plan (built; wired in the next release):** `inspectSwarmHost` reads the
  manager's Swarm. `planSwarmDeploy` refuses a node that isn't an active manager, binds the cluster
  id, the node id, the stack's content, each config file's SHA-256 and the names of the variables,
  and refuses a stack pinned to another node. `applySwarmPlan` checks first, in every script that
  changes anything, that the node is still an active manager of the plan's cluster. Values reach
  `docker stack deploy` on stdin; names that could take over the deploy (`PATH`, `IFS`,
  `DOCKER_*`, `LD_*`, proxies, the script's own names) are refused at plan and at apply.

### Deploying end to end (US4, 0.2.15)
- **FR-7513, the target:** a Portainer target says it is a Swarm (`target.swarm: true`, set by
  design from the environment's Docker info). The Swarm stack, its configs and the Swarm variants
  of the updater and webhook stacks are rendered for it.
- **FR-7514, the phases:** design, provision, verify, drift and destroy handle a Swarm
  environment. The node holding the app's data is recorded at the first deploy, and a later plan
  whose node differs is refused (the pin never moves). Configs no stack references any more are
  removed after a successful update and on destroy. The Portainer plan binds the Git stack content
  it deploys.
- **FR-7515, non-goals:** OpsCrew never runs `docker swarm init` or creates a Swarm, and never
  changes how it builds its own multi-server apps (feature 018, WireGuard and Compose).

## Success criteria
- **SC-7501:** every stack the tests render passes `docker stack config` (Docker 29).
- **SC-7502:** each refusal in FR-7509 and each finding in FR-7510 has a test that fails without
  its guard.
- **SC-7503:** no rendered file, plan, log line or audit entry holds a secret value.
- **SC-7504:** the live pass, a local Swarm with Portainer in Docker at no cost, deploys an app with
  Postgres, rolls out a new image without a failed request, and destroys it, leaving no stack,
  service or config of the app's.
