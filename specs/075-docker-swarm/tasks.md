# Tasks: 075 — Docker Swarm and Swarm Environments in Portainer

## Wave 1 — Specification (Complete in this PR)
- [x] **T7501**: Official-source research (`specs/075-docker-swarm/research.md`), feature spec (`spec.md`), plan (`plan.md`), and task breakdown (`tasks.md`).

## Wave 2 — Non-Shared Building Blocks (Complete in this PR)
- [x] **T7502**: Swarm stack renderer & validator (`packages/iac-templates/src/swarm/{stack.ts,index.ts,stack.test.ts}`) exported from `@opscrew/iac-templates`.
- [x] **T7503**: Portainer Swarm client API (`swarmInfo`, `listSwarmServices`, `createSwarmGitStack`, `createSwarmStringStack`, `prune` option) + `FakePortainer` Swarm routes (`packages/connectors/portainer/src/`).
- [x] **T7504**: Portainer Swarm inspection (`allowSwarm: true`, manager check, `swarmId`, Swarm service port/name checks), `StackPlanSchema` `swarmId`, `planStacks` + `applyStackPlan` Swarm dispatch, and unit tests (`packages/connectors/portainer/src/swarm.test.ts`).

## Wave 3 — Shared Schema Proposal (Waits for Core Lead on `#256`)
- [ ] **T7505**: Open shared-file proposal on `#256` for `packages/plan-schema` (`target.swarm` / `statefulConstraint`) and implement once approved.

## Wave 4 — Agents, CLI, Own-Swarm SSH & Docs (After Wave 3)
- [ ] **T7506**: Wire Portainer Swarm environments in `@opscrew/agents` (`interview`, `design`, `provision`, `verify`, `drift`, `destroy`) and CLI/MCP.
- [ ] **T7507**: Wire user's own Docker Swarm manager over SSH (`@opscrew/connector-ssh-host` Swarm host plan + `docker stack deploy` workflow).
- [ ] **T7508**: User guide `docs/guide/docker-swarm.md` and `docs/guide/portainer-target.md` Swarm section.
