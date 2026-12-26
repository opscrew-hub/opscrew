# Tasks: 075 Docker Swarm and Swarm environments in Portainer

**Input:** [spec.md](spec.md), [plan.md](plan.md) (its "lead's decisions" are binding),
[research.md](research.md).

**Numbering:** T7501–T7599. `[USn]` names the spec's user story a task serves.

**Rules for every task:**
- **Test first:** write the failing tests named in Accept, then the code. Each guard's test must
  fail without the guard.
- **Offline:** no task reaches Portainer, a Swarm, a registry or GitHub. Portainer is
  `FakePortainer`, and the host's shell runs against a stubbed `docker` on `PATH`. Docker tests run
  only with `OPSCREW_DOCKER_TESTS=1`, and change no Swarm: `docker stack config` only, unless the
  task says otherwise. T7512 is the only live step.
- **No secret-shaped literal:** use `fakeSecret(kind)` or `{{FAKE:<kind>}}` fixtures.
- **Never edit:** `tasks.md`, `specs/**`, `docs/adr/**`, `AGENTS.md`, `CLAUDE.md`, root
  configuration, a `package.json`'s dependencies or the lockfile. T7505 alone edits
  `packages/plan-schema`.
- **Template revisions:** a task that changes a rendered output bumps its revision in
  `TEMPLATE_REVISIONS` and records `markers/__snapshots__/revisions.txt` again.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites run at once. Run
  ssh-host's real-shell tests in a node:24-bookworm container (as `node`, `NO_COLOR=1`, with
  `OPSCREW_TEST_TMP` outside `/home` and `/srv`) when Windows times out.

## Dependencies and waves

- **Wave 1:** T7501, done.
- **Wave 2:** T7502, T7503, T7504 and T7509, done in #257.
- **Wave 3:** T7505 and T7510, done in #297.
- **Wave 4:**
  - T7506, after T7505; its provision and destroy config steps after T7514 and T7515;
  - T7511, beside T7506;
  - T7514 and T7515, beside T7506; T7516 after T7515;
  - T7508, after T7506 and T7511;
  - T7512, last.
- **Next release:** T7513, then T7507.
- **#619:** T7517, then T7518, T7519 and T7520, then T7521.

## Wave 1: specification

- [x] T7501 Research, spec, plan and tasks (`specs/075-docker-swarm/`).

## Wave 2: the building blocks (#257)

- [x] T7502 [US1] The Swarm stack renderer
  - **Owns:** `packages/iac-templates/src/swarm/**`; its line in `packages/iac-templates/src/index.ts`.
  - **Accept:**
    - FR-7501–FR-7509: `renderSwarmStack` returns the stack and its configs; data services are
      pinned by node id; there are two networks; workers get their `count`; and every refusal in
      FR-7509 has a test;
    - `swarmStackEnvKeys` reads the stack's variables;
    - `stack-config.docker.test.ts` runs `docker stack config` on every case, in both config
      modes;
    - L3: a SQLite plan with a worker and a companion with a volume shows their pins;
    - nits: no unused top-level volume, and no `attachable` on `internal`.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm && OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/swarm/stack-config.docker.test.ts`.

- [x] T7503 [US2] Portainer's Swarm client
  - **Owns:** `packages/connectors/portainer/src/client.ts`, `__fixtures__/fake-portainer.ts`.
  - **Accept:**
    - `swarmInfo`, `listSwarmServices`, `listSwarmConfigs`, `createSwarmConfig`,
      `createSwarmGitStack`, `createSwarmStringStack`, and `prune` on stack updates;
    - the fake lists outside Swarm services and stacks on their own.
  - **Verify:** `pnpm --filter @opscrew/connector-portainer exec vitest run`.

- [x] T7504 [US2] Portainer's Swarm inspection, plan and apply
  - **Owns:** `packages/connectors/portainer/src/{inspect,facts,findings,plan,apply,index}.ts`,
    `swarm.test.ts`.
  - **Accept:**
    - FR-7510's findings, each with a test: not a manager; more than one manager; a manager
      without a node id; ports 80 and 443 taken; an outside stack of the app's name; a config
      with other content; a refused read;
    - FR-7511: `swarmId` and the `swarm-configs` change are in the hash; apply refuses
      mismatched content before any call; configs are created before the stack; and the
      name-prefix check, the swarmId/create check and `DesiredStacksSchema`'s prefix refine
      are tested. (No separate setup check: apply refuses a teardown or drill plan before it.)
  - **Verify:** `pnpm --filter @opscrew/connector-portainer exec vitest run`.

- [x] T7509 [US3] The own Swarm's host plan (building block; wired by T7507)
  - **Owns:** `packages/connectors/ssh-host/src/swarm.ts`, `swarm.test.ts`; its lines in
    `packages/connectors/ssh-host/src/index.ts`.
  - **Accept:** FR-7512:
    - the inspection;
    - the plan binds the cluster id, node id, stack content, config SHA-256s and variable names;
    - an active manager with no node id is a finding;
    - every changing script checks the manager and the cluster first;
    - hijacking names are refused at plan and at apply;
    - previous-value variables are optional;
    - `files.size` is tested;
    - the real-shell tests use a stubbed `docker`.
  - **Verify:** `pnpm --filter @opscrew/connector-ssh-host exec vitest run src/swarm.test.ts` (in the
    container on Windows).

## Wave 3: the plan's field and the ADR (0.2.15)

- [x] T7505 [US4] `target.swarm` in the plan
  - **Owns:** `packages/plan-schema/src/plan.ts`'s `PortainerTargetSchema`, its tests, and the
    regenerated `packages/plan-schema/schemas/plan.schema.json`.
  - **Reads:** plan.md, "The target field".
  - **Accept:**
    - `swarm: z.literal(true).optional()` on the Portainer target, with a doc comment;
    - the JSON schema regenerated;
    - a plan without it parses as before, and `swarm: false` is refused (absent means standalone).
  - **Verify:** `pnpm --filter @opscrew/plan-schema gen:schemas && pnpm turbo run typecheck --filter=@opscrew/plan-schema && pnpm --filter @opscrew/plan-schema exec vitest run`.
  - **Effort:** medium.

- [x] T7510 ADR 0012 addendum: Swarm stack plans and their configs (lead)
  - **Owns:** `docs/adr/0012-portainer-target.md`.
  - **Accept:** the addendum records:
    - the `swarm-configs` change and its hash binding;
    - content-hashed config names;
    - the pin by node id, and the single-manager scope;
    - the refusals;
    - why configs are removed only once no service uses them.

## Wave 4: deploying to a Portainer Swarm (0.2.15)

- [x] T7506 [US4] The agents' wiring for a Portainer Swarm
  - **Owns:** `packages/agents/src/portainer/**`, and the Portainer branches of
    `packages/agents/src/{design,provision,verify,drift,destroy}/**`, with their tests.
    Extended (lead, 2026-12-11): `packages/agents/src/cloudflare-move/**`'s Swarm refusal; the
    interview's Portainer branch; `packages/agents/src/shared/{server-record,portainer-stacks}.ts`.
  - **Reads:** plan.md; ADR 0012 and its T7510 addendum; how the standalone Portainer path works.
  - **Depends:** T7505, T7510.
  - **Accept:**
    - **design:** sets `target.swarm: true` when the environment's Docker info is a Swarm, and
      calls `inspectPortainer` with `allowSwarm` only then;
    - **provision:** renders with `renderSwarmStack(…, { configs: "external", dataNodeId })`;
      passes `Env` with exactly the stack's variables; and binds the Git stack content into the
      plan;
    - **the pin never moves** (the review's L1): the data node is recorded at the first deploy
      (`.opscrew/`), and a later plan whose node differs is refused, saying how to move the data
      on purpose;
    - **old configs:** after a successful update, the app's `opscrew-<app>-` configs no service
      uses are removed; on destroy, all of them; both are in the plan;
    - **verify, drift and destroy** handle the Swarm stack and its services;
    - **added by the lead (2026-12-11, plan.md):** the interview records `swarm` and the
      architecture for a Portainer Swarm environment and design copies it into `target.swarm`;
      design sets `deploy.snapshots: false` on a Swarm; `inspectAudited` passes `allowSwarm` from
      the plan; provision hands the stack content and the configs to remove (T7514) to the plan;
      destroy removes all the app's configs;
    - a test for each.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/portainer src/design src/provision src/verify src/drift src/destroy`.
  - **Effort:** xhigh.

- [x] T7511 [US4] The Swarm variants of the updater and webhook stacks
  - **Owns:** the Swarm branches in `packages/iac-templates/src/portainer-target/deployment.ts` and
    its tests; the template revisions it bumps.
  - **Accept:**
    - with `target.swarm`, the updater and webhook stacks are Swarm stacks (`deploy.resources`, no
      `restart`, overlay), so `docker stack config` accepts them;
    - the standalone outputs are unchanged (snapshots);
    - an `OPSCREW_DOCKER_TESTS=1` test.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/portainer-target`.
  - **Effort:** high.

- [x] T7514 [US2] Portainer's Swarm cleanup and stack binding
  - **Owns:** `packages/connectors/portainer/src/**`.
  - **Reads:** plan.md, "Wave 4 decisions"; ADR 0012's addendum.
  - **Accept:**
    - the desired stack carries the stack file's SHA-256, in the hash; apply is given the content
      and refuses a mismatch before any call;
    - `removeSwarmConfig` in the client and the fake; the `swarm-configs` change gets a `remove`
      action, in the hash, with names checked against the `opscrew-<app>-` prefix at plan and
      apply;
    - an update removes the listed configs after the stack update; one still in use is left and
      reported, not an error; a teardown removes all the app's configs after the stack;
    - `listVolumes` counts `com.docker.stack.namespace` volumes as the stack's;
    - a test for each, each guard's test failing without it.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/connector-portainer && pnpm --filter @opscrew/connector-portainer exec vitest run`.
  - **Effort:** high.

- [x] T7515 [US4] The Swarm stack's version endpoint and placeholder
  - **Owns:** `packages/iac-templates/src/swarm/**`; the Swarm branch of the placeholder stack in
    `packages/iac-templates/src/portainer-target/**`; the template revisions it bumps.
  - **Accept:**
    - the Swarm stack serves `/.well-known/opscrew-version` as the standalone stack does;
    - with `target.swarm`, the placeholder stack has no `name:`, `restart` or other key
      `docker stack deploy` rejects;
    - the standalone outputs are unchanged (snapshots);
    - both pass `docker stack config` in an `OPSCREW_DOCKER_TESTS=1` test.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm src/portainer-target`.
  - **Effort:** high.

- [x] T7516 [US4] A failed Swarm rollout is never reported as deployed
  - **Owns:** `packages/iac-templates/src/swarm/**`; the Swarm branch of
    `packages/iac-templates/src/workflow/portainer.ts`'s wait; their tests and snapshots; the
    template revisions it bumps.
  - **Reads:** plan.md, "Wave 4 decisions"; `packages/iac-templates/src/addons/proxy.ts` (ADR 0036's
    read-only proxy).
  - **Accept:**
    - the `swarm-status` service and `status` network as plan.md says, its Caddyfile a content-hashed
      config; only it mounts `docker.sock`; `read_only`, `cap_drop: ALL`, no ports, pinned to the
      data node and `node.role == manager`;
    - its allow-list: GET/HEAD of `/services/<stack>_app` and of `/tasks` with exactly that
      service's running-task filter; anything else 403;
    - the stamp leaves `internal` for `status`, and its loop, run in a real shell against a stubbed
      `curl`: updating, mixed images and a stale rollback write nothing; completed with every task
      on the new image writes the version; `rollback_*` or `paused` after the new spec writes
      `failed <state>`;
    - the workflow's wait exits 1 at once on `failed …` with a plain message, and a standalone
      stack's wait is unchanged (snapshots);
    - `OPSCREW_DOCKER_TESTS=1`: `docker stack config` on every case, `caddy validate` on the
      proxy's Caddyfile, and a request test against the proxy showing POST, other paths and an
      unfiltered `/tasks` get 403.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm src/workflow src/portainer-target`.
  - **Effort:** xhigh.

- [x] T7508 [US4] The guide
  - **Owns:** `docs/guide/portainer-target.md`'s Swarm section; a new `docs/guide/docker-swarm.md`.
  - **Accept:** what's supported, each refusal and what to do instead, the single manager, how data
    stays on its node, and how to move it.
  - **Verify:** `pnpm lint`.
  - **Effort:** medium.

- [ ] T7512 The live pass (lead; no cost)
  - **Accept:** SC-7504 on a local Swarm and Portainer in Docker: deploy an app with Postgres, roll
    out a new image while a loop of requests sees no failure, destroy it, and check that no stack,
    service or config of the app's is left. The result goes in `docs/e2e-coverage.md`.

## Next release: the user's own Swarm over SSH

- [x] T7513 An ADR for a second host-plan type, the Swarm host plan (`docs/adr/0045-swarm-host-plan.md`)
- [x] T7507 [US3] The own Swarm's wiring
  - **Accept:**
    - interview, design, provision, verify, drift and destroy for `target.swarm` on an own
      server;
    - the data node recorded, and a plan whose node differs refused (L1);
    - more than one manager handled as T7513 decides.

## Release commands and one-time setups (#619)

The design is in `plan.md`, "Release commands and one-time setups (#619)"; the evidence in
`research.md`, R5.

- [ ] T7517 [US3] The own Swarm runs the app's image
  - **Accept:**
    - the environment's workflow builds, scans and pushes the image and has no login to the Swarm;
    - provision deploys the newest image by its digest, only when its own record says that this
      repository's workflow built it from the environment's branch;
    - the apply and the destroy are recorded; status, verify and drift compare the running image with
      the approved one; a private image is checked before the approval.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/provision/own-swarm`, with
    `OPSCREW_DOCKER_TESTS=1` for the container tests.
- [ ] T7518 [US1] The one-time setups on a Swarm
  - **Accept:** a new app gets PostgreSQL's two logins, extensions and MongoDB's replica set, as on a
    server, from `<service>-init`; it is safe to repeat; an app with one login keeps it and is told how
    to get two; a plan without a setup renders the same bytes as before.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm`.
- [ ] T7519 [US3] The release command on the own Swarm
  - **Accept:** one approval covers every stack file; the command runs once with the owner's login
    after the setups and before the new version; when it fails, the old version keeps serving and
    provision shows its output, redacted; the app never gets the owner's password; "Deployed" is said
    only once every service is healthy.
  - **Verify:** as T7517.
- [ ] T7520 [US2] The release command on a Swarm in Portainer
  - **Accept:** the deploy job sends the stages and learns their state from the site; `stamp` never
    writes, prints or stores an answer of Docker's; every wait and repeat is bounded; a rollback skips
    both stages; design refuses a release command without a site GitHub can reach; drift names a stack
    that rests between stages.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm src/workflow src/portainer-target`.
- [ ] T7521 The guide, the ADRs and the live checks
  - **Accept:** `docs/guide/docker-swarm.md`, ADR 0012 and ADR 0045 say what was built; what only a
    live run can show is in `docs/e2e-coverage.md`.
  - **Verify:** `pnpm lint`.
