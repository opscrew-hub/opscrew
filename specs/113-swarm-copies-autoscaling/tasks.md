# Tasks: Copies and autoscaling on a Docker Swarm (113)

Read [spec.md](spec.md), [plan.md](plan.md), and [research.md](research.md) first. For every task:

- **Test first (Constitution VII):** write failing unit/fake-adapter tests before implementing.
- **No silent Swarm field drops:** every plan field added or enabled on Swarm MUST be registered
  and tested in `packages/iac-templates/src/swarm/plan-fields.test.ts`.
- **No non-Swarm regressions:** existing non-Swarm plans and snapshots MUST stay byte-for-byte
  unchanged unless a task explicitly says otherwise.
- **Size:** S up to 200 changed lines, M up to 500, L up to 1,000, tests included.
- **Verify** is the command to run before committing; `pnpm check` runs once per pull request.

---

## Wave 1: Fixed web copies, opt-in overlay encryption, and service password rotation (`#631`)

Built one after another: `T11301` (shared `plan-schema`), `T11302`, `T11303`, then `T11304` and
`T11305`, which change files `T11303` also changes; `T11306` closes Wave 1.

- [x] T11301 (shared: `plan-schema`) Schema for `app.replicas`, `target.overlayEncrypted`, and Swarm stateless validation
  - **Owns:** `packages/plan-schema/src/{plan,declared,swarm-copies,swarm-copies.test}.ts`,
    `packages/plan-schema/schemas/{plan,declared}.schema.json`
  - **Reads:** `plan.md` D1, D2; `specs/113-swarm-copies-autoscaling/research.md` R2
  - **Depends:** nothing
  - **Accept:** FR-11301, FR-11302, FR-11304.
    - Given a Swarm plan (`own` or `portainer` with `swarm: true`), when `app.replicas` is `1..50`
      and no hard blocker (`storage.sqlite`, `storage.files`, `storage.volumes`, `deploy.strategy: "recreate"`,
      `app.single`, `app.healthCheck`, `gameServer`, `app.publicPorts`) is present, then
      `DeployPlanSchema` accepts it
      (including when enabled companions exist without shared local volumes).
    - Given `app.replicas` on a non-Swarm target, or `app.replicas > 1` with any hard blocker, then
      `DeployPlanSchema` refuses with a plain-English error naming the blocker and fix.
    - Given `target.overlayEncrypted: true` on a Swarm target, then `DeployPlanSchema` accepts it;
      given `target.overlayEncrypted: false` or `target.overlayEncrypted: true` on a non-Swarm
      target, then `DeployPlanSchema` refuses it.
    - `plan.schema.json` is regenerated and matches the schema; non-Swarm plans without these
      fields parse identically. A declared app names `replicas` as set by design (`declared.ts`).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`
  - **Effort:** high. **Size:** M.

- [x] T11302 Render fixed web copies, rolling updates, and opt-in overlay encryption in Swarm stacks, and fix the ignored `tmpfs:`
  - **Owns:** `packages/iac-templates/src/swarm/{stack,own,index,stack.test,plan-fields.test}.ts`
  - **Reads:** `plan.md` D1, D2, D5; `packages/iac-templates/src/swarm/stack.ts:539-572,940-1200`
  - **Depends:** T11301
  - **Accept:** FR-11301, FR-11304, FR-11312 (the `tmpfs` fix), FR-11330.
    - Given a stateless Swarm plan with `app.replicas: 3`, when `renderSwarmStack` runs, then
      `services.app.deploy.replicas === 3`, `update_config.order === "start-first"`,
      `rollback_config.order === "start-first"`, and `max_replicas_per_node` is NOT forced.
    - Given a Swarm plan without `target.overlayEncrypted`, when `renderSwarmStack` runs, then
      overlay networks (`edge`, `internal`, `status`) have NO `driver_opts.encrypted` (OFF by
      default), matching existing snapshots byte-for-byte.
    - Given `target.overlayEncrypted: true`, when `renderSwarmStack` runs, then every rendered
      overlay network carries `driver_opts: { encrypted: "true" }`.
    - Caddy (tunnel and proxy mode) and `swarm-status` mount `/data` and `/config` as long-syntax
      `volumes: [{ type: "tmpfs", target: ... }]`; no service has a top-level `tmpfs:`, which
      `docker stack deploy` ignores. `isSwarmStatusService` still recognises the status service of a
      stack deployed before the fix. The pull request names this fix.
    - `plan-fields.test.ts` registers and tests `app.replicas` and `target.overlayEncrypted` as
      `RENDERED`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`
  - **Effort:** high. **Size:** M.

- [x] T11303 Design, stateless warnings, PgBouncer, and overlay encryption warnings and check for Swarm
  - **Owns:** `packages/agents/src/design/{scaling,placement,strategy,plan,run}.ts` and their tests
    (`portainer.test.ts` and `own.test.ts` in the same folder included),
    `packages/agents/src/own/{swarm,swarm.test}.ts`,
    `packages/agents/src/provision/{own-swarm,own-swarm.test,portainer-flow,portainer.test}.ts`,
    `packages/agents/src/portainer/__fixtures__/swarm.ts`,
    `packages/connectors/ssh-host/src/{swarm,swarm.test,index}.ts`,
    `packages/connectors/portainer/src/{client,client.test}.ts`
  - **Reads:** `plan.md` D1, D2; `research.md` R2.2, R2.3
  - **Depends:** T11302
  - **Accept:** FR-11302, FR-11303, FR-11304, FR-11305.
    - Given a Swarm plan with `app.replicas > 1` and `facts.statelessIssues` (`local-sessions` or
      `local-uploads`), when design runs, then `statelessReadinessWarnings` emits the warnings.
    - Given a Swarm plan with `app.replicas > 1` and PostgreSQL, when design runs, then
      `pgBouncerScaling` counts the web replicas and enables PgBouncer just like multi-server
      Compose; `checkPoolSize` keeps counting only direct connections (release step and workers).
    - Given a plan whose user set `app.replicas` or `target.overlayEncrypted`, when design runs again
      on a Swarm, then both stay; on another target they are left out and design says so.
    - Given a Swarm in Portainer, design writes `deploy.strategy: "rolling"` unless SQLite or
      `app.single` needs one copy at a time; Portainer standalone keeps `recreate`.
    - Given `app.replicas > 1` with a minimal/compiled image lacking an HTTP container healthcheck,
      design emits the `monitor: 30s` liveness warning (FR-11305).
    - Given `target.overlayEncrypted: true`, design and provision emit pre-flight warnings naming
      IP protocol 50 (ESP), Linux-only support, CPU/MTU overhead, and network-recreation downtime.
    - Given a running stack whose live overlay networks differ from `target.overlayEncrypted`,
      `opscrew provision` stops before changing anything, on both targets, with the steps to take.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-ssh-host --filter=@opscrew/connector-portainer && pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/design src/own/swarm src/provision/own-swarm src/provision/portainer`
  - **Effort:** high. **Size:** M.

- [x] T11304 Service password rotation (`#631`) on Portainer Swarm
  - **Owns:** `packages/connectors/portainer/src/{docker,docker.test,inspect,inspect.test}.ts`,
    `packages/agents/src/rotate/{portainer,portainer.test}.ts`;
    `packages/connectors/portainer/src/{client,client.test,index,names}.ts` (what a stack's services
    run and which copies still have earlier settings);
    `packages/agents/src/rotate/{swarm-switch,swarm-switch.test}.ts`,
    `packages/agents/src/rotate/__fixtures__/swarm-stack.ts` (the switch in rounds, which T11305
    shares, and a fake Swarm to stop it in);
    `packages/agents/src/rotate/portainer-localhost.ts` (takes one stack plan per round);
    `packages/agents/src/own/swarm-stages.ts`, `packages/agents/src/provision/own-swarm.ts` (the
    wait for replaced copies, shared with a Portainer's Swarm);
    `packages/agents/src/move/deploys.ts` (a refusal under the deploy hold releases it);
    `packages/agents/src/own/swarm.test.ts` (the test of that wait);
    `packages/agents/src/provision/{portainer-flow,portainer.test}.ts`,
    `packages/agents/src/portainer/__fixtures__/swarm.ts` (provision refuses while a rotation is
    unfinished, on any computer, and once one changed the stack after its plan; it says how an app
    starts again whose networks were removed)
  - **Reads:** `plan.md` D3; `research.md` R4
  - **Depends:** T11303
  - **Accept:** FR-11306, FR-11307.
    - Given a Portainer Swarm stack, when `opscrew rotate <service>` runs for a generated backing
      service password (PostgreSQL, MySQL, Valkey/Redis, MongoDB), then the Swarm refusal at
      `rotate/portainer.ts:144` is gone, `containerOf` finds the running task container on
      `dataNodeId` by `com.docker.stack.namespace` + `com.docker.swarm.service.name`, pauses
      deploys, executes `begin` → hash-approved `StackPlan` `switch` (with `release` idle,
      waiting for service rolling update completion) → `finish`, and refreshes local recovery
      values.
    - Given an interrupted rotation, `opscrew rotate <service> --undo` reverts cleanly.
    - No secret appears in argv, logs, plans, or Swarm configs.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-portainer && pnpm --filter @opscrew/agents exec vitest run src/rotate/portainer`
  - **Effort:** xhigh. **Size:** L.

- [x] T11305 Service password rotation (`#631`) on Own Swarm and remove obsolete warning
  - **Owns:** `packages/connectors/ssh-host/src/{swarm,swarm.test}.ts`,
    `packages/agents/src/rotate/{server,server.test,own-swarm,own-swarm.test}.ts`,
    `packages/agents/src/own/swarm.ts`;
    `packages/connectors/ssh-host/src/index.ts` (exports);
    `packages/agents/src/provision/{own-swarm.ts,own-swarm-run.test.ts}` (no deploy during a
    rotation, and the previous values a rotation kept);
    `packages/agents/src/rotate/{portainer-localhost,values,values-pending}.ts` (the shared flow with
    an undo that plans, a stack's app values, the new target);
    `packages/agents/src/rotate/{portainer,portainer.test,swarm-switch,swarm-switch.test}.ts`,
    `packages/agents/src/rotate/__fixtures__/swarm-stack.ts` (an undo sends only what the rotation
    switched, on both kinds of Swarm);
    `packages/agents/src/design/run.ts`, `packages/agents/src/design/portainer.test.ts` (the warning
    is gone)
  - **Reads:** `plan.md` D3; `research.md` R4; ADR 0045
  - **Depends:** T11304
  - **Accept:** FR-11306, FR-11307, FR-11308.
    - Given an Own Swarm app, when `opscrew rotate <service>` or `opscrew rotate <app-secret>`
      runs, then `rotate/server.ts` dispatches to Own Swarm rotation instead of calling
      `refuseOnOwnSwarm`: verifies `SWARM_GUARD` and `.opscrew/own-swarm.json`, holds
      `.swarm.lock` + `.snapshots/.held` (`rotation <hash>`), finds the running `dataNodeId` task
      container by Swarm labels, runs `begin` (secrets on stdin/env only, never argv) →
      hash-approved `SwarmHostPlan` `switch` (with `release` idle, waiting for all `app`/worker
      tasks to converge) → `finish`, and clears the hold.
    - `opscrew rotate <service> --undo` recovers an interrupted rotation.
    - `swarmPasswordLines` no longer emits the "can't change the password of a service on a Docker
      Swarm yet" warning.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/agents exec vitest run src/rotate/server src/rotate/own-swarm src/own/swarm`
  - **Effort:** xhigh. **Size:** L.

- [x] T11306 Wave 1 documentation and runbook updates
  - **Owns:** `docs/guide/docker-swarm.md`, `packages/iac-templates/src/runbook/own.ts`;
    `docs/guide/credential-rotation.md` (it says that a rotation refuses on a Swarm)
  - **Reads:** `plan.md` D1–D3; `research.md` R2, R4
  - **Depends:** T11303, T11304, T11305
  - **Accept:** FR-11304, FR-11308.
    - `docs/guide/docker-swarm.md` documents `app.replicas`, Swarm stateless checks, opt-in
      `target.overlayEncrypted` (explicitly stating OFF by default, IP protocol 50 ESP,
      Linux-only, CPU/MTU overhead, and unencrypted cross-node default), and service password
      rotation (`opscrew rotate <service>`, including Docker `Service.PreviousSpec` / task
      history disclosure).
    - `pnpm lint` and `shared-prose.test.ts` pass.
  - **Verify:** `pnpm lint && pnpm --filter @opscrew/cli exec vitest run src/shared-prose.test.ts && pnpm turbo run typecheck test --filter=@opscrew/iac-templates`
  - **Effort:** medium. **Size:** S.

---

## Wave 2: Features 0.2.18 refuses on a Swarm (`#670`)

Two pull requests: `T11307`–`T11311`, then `T11312`–`T11315`. Built one after another, in order:
most tasks change `swarm/ignored.ts`, and several `swarm/stack.ts` and `provision/own-swarm.ts`.
`T11315` closes Wave 2.

- [x] T11307 (shared: `plan-schema`) Enable snapshots fields and `PortainerTargetSchema.edge` on Swarm
  - **Owns:** `packages/plan-schema/src/plan.ts`, `packages/plan-schema/src/plan.test.ts`,
    `packages/plan-schema/schemas/plan.schema.json`
  - **Reads:** `plan.md` D4, D9; `packages/plan-schema/src/plan.ts:489-535,4350-4390`
  - **Depends:** Wave 1 merged
  - **Accept:** FR-11309, FR-11319.
    - Given a Swarm plan (`own` or `portainer` with `swarm: true`), `deploy.snapshots`,
      `deploy.snapshotStop`, `snapshots.*`, and `storage.volumes[].snapshot: "stopped"` are
      accepted by `DeployPlanSchema`, while Portainer **standalone** (`swarm` absent) keeps its
      existing refusals intact.
    - Given `target.provider === "portainer"` with `swarm: true`, `target.edge` (`caddy`,
      `nginx`, `openlitespeed`) is accepted (defaulting to `"caddy"` when absent); `target.edge`
      is refused on Portainer standalone.
    - `plan.schema.json` is regenerated.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`
  - **Effort:** high. **Size:** M.

- [x] T11308 Companion `tmpfs` and HTTP Basic Auth (`security.basicAuth`) on Swarm
  - **Owns:** `packages/iac-templates/src/swarm/{stack,ignored,variables,stack.test,variables.test}.ts`,
    `packages/agents/src/own/{swarm,swarm.test}.ts`,
    `packages/agents/src/provision/{own-swarm,portainer-flow}.ts`
  - **Reads:** `plan.md` D5, D8; `research.md` R6.2, R6.5; `packages/iac-templates/src/portainer-target/stack.ts:623-665`
  - **Depends:** T11307
  - **Accept:** FR-11312, FR-11315.
    - Given a companion with `tmpfs: ["/tmp", "/var/cache"]`, `renderSwarmStack` emits long-syntax
      `volumes: [{ type: "tmpfs", target: "/tmp" }, { type: "tmpfs", target: "/var/cache" }]`
      (never top-level `tmpfs:`), and `ignored.ts` no longer refuses `companions[].tmpfs`.
    - Given `security.basicAuth`, `renderSwarmStack` passes `OPSCREW_BASIC_AUTH` via env (never
      in Swarm `configs:`), renders Caddy's auth include into `{ type: "tmpfs", target: "/run/opscrew-auth" }`,
      and exempts `app.healthPath` and `/.well-known/opscrew-version`; `assembleOwnSwarmValues`
      streams `OPSCREW_BASIC_AUTH` on stdin.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents exec vitest run src/own/swarm src/provision/portainer-flow`
  - **Effort:** high. **Size:** M.

- [x] T11309 Snapshots, schedules, restore, and restore drills on Own Swarm and Portainer Swarm
  - **Owns:** `packages/iac-templates/src/swarm/{stack,snapshots,snapshots.test}.ts`,
    `packages/connectors/ssh-host/src/{swarm-snapshots,swarm-snapshots.test}.ts`,
    `packages/connectors/portainer/src/{drill,drill.test,plan,plan.test}.ts`,
    `packages/agents/src/design/{snapshots,snapshots.test}.ts`,
    `packages/agents/src/snapshot/{portainer,portainer.test,swarm,swarm.test,drill}.ts`,
    `docs/adr/0045-swarm-host-plan.md`, `docs/adr/0012-portainer-target.md` (addendum)
  - **Reads:** `plan.md` D4; `research.md` R6.1; ADR 0034
  - **Depends:** T11308
  - **Accept:** FR-11309, FR-11310, FR-11311.
    - Online dumps on Swarm run on `dataNodeId` via exec or pinned Swarm task without setting
      `attachable: true` on `internal`.
    - Stop-only snapshots and restores on Swarm scale affected services to `replicas: 0` (never
      `docker stop`), wait for all tasks to reach terminal state, tar/restore on `dataNodeId`,
      and scale back to recorded replicas under lock/hold.
    - The recorded counts are on disk before the first scale-down and put back on every exit; the
      next run or `--resume` finishes an interrupted one. A test stops the run after each step and
      checks that no service stays at 0.
    - Scheduled snapshots and ADR 0034 restore drills install via hash-approved systemd timer on
      Own Swarm and separate static non-Git `dataNodeId`-pinned stack (no `PORTAINER_API_KEY`, no
      Docker socket) on Portainer Swarm, whose service joins the app's `internal` network as an
      external one and dumps with the database's own client. A schedule that would have to stop a
      service stays refused on Portainer Swarm, with what to do instead.
    - ADR 0045 and ADR 0012's addendum record what this changes on each target.
    - Unit tests cover online dump, stop-only `scale=0` → wait → restore → scale-back, and drill
      isolation on fake SSH and fake Portainer adapters.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host --filter=@opscrew/connector-portainer && pnpm --filter @opscrew/agents exec vitest run src/design/snapshots src/snapshot`
  - **Effort:** xhigh. **Size:** L.

- [x] T11310 Cloudflare Access (`security.cloudflareAccess`) on Own Swarm and Portainer Swarm
  - **Owns:** `packages/iac-templates/src/swarm/ignored.ts`,
    `packages/agents/src/provision/{own-swarm,own-swarm.test,portainer-flow,portainer-flow.test}.ts`,
    `packages/agents/src/destroy/{own-swarm,own-swarm.test}.ts`,
    `packages/agents/src/design/run.ts`
  - **Reads:** `plan.md` D6; `research.md` R6.3
  - **Depends:** T11309
  - **Accept:** FR-11313.
    - `ignored.ts` no longer refuses `security.cloudflareAccess` on Swarm.
    - On Portainer Swarm, staged deploy version checks (`/.well-known/opscrew-version`) stay
      reachable with `security.cloudflareAccess` enabled (tested via rendered Cloudflare root).
    - On Own Swarm, `provisionOwnSwarm` (and `destroyOwnSwarm`) applies/destroys the optional
      Cloudflare IaC root when `dns.provider === "cloudflare"` and `security.cloudflareAccess` is
      set, and emits a plain warning when `target.access === "public"` that Swarm node firewalls
      must restrict origin ports 80/443 to Cloudflare IPs.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm && pnpm --filter @opscrew/agents exec vitest run src/provision/own-swarm src/provision/portainer-flow src/destroy/own-swarm`
  - **Effort:** high. **Size:** M.

- [x] T11311 Own Swarm OpsCrew-created buckets (`storage.objectStorage`) and deploy tags (`cicd.deployTags`)
  - **Owns:** `packages/iac-templates/src/swarm/ignored.ts`,
    `packages/agents/src/provision/{own-swarm,own-swarm.test}.ts`,
    `packages/agents/src/destroy/{own-swarm,own-swarm.test}.ts`,
    `packages/agents/src/own/{swarm,swarm.test}.ts`
  - **Reads:** `plan.md` D8; `research.md` R6.6; `packages/agents/src/provision/portainer-flow.ts:998,1234`
  - **Depends:** T11310
  - **Accept:** FR-11316, FR-11317.
    - Given an Own Swarm plan with `storage.objectStorage`, `provisionOwnSwarm` runs
      `applyStorage` (and `destroyOwnSwarm` tears it down when requested), streams derived S3
      variables on stdin, and `ignored.ts` no longer refuses `storage.objectStorage`.
    - Given an Own Swarm plan with `cicd.deployTags.enabled: true`, `opscrew provision` creates
      the annotated deploy tag via the operator's GitHub token **only after** `waitSwarmHealthy`
      succeeds (never during failed deploys and never in the build-only CI workflow), and
      `ignored.ts` no longer refuses `cicd.deployTags`.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm && pnpm --filter @opscrew/agents exec vitest run src/provision/own-swarm src/destroy/own-swarm src/own/swarm`
  - **Effort:** high. **Size:** M.

- [x] T11312 Pull-request previews (`environment.previews`) on Own Swarm
  - **Owns:** `packages/iac-templates/src/swarm/{previews,previews.test,ignored}.ts`,
    `packages/connectors/ssh-host/src/{swarm-previews,swarm-previews.test}.ts`,
    `packages/agents/src/previews/{host,host.test,swarm,swarm.test}.ts`,
    `docs/adr/0045-swarm-host-plan.md`, `docs/adr/0012-portainer-target.md` (addendum)
  - **Reads:** `plan.md` D7; `research.md` R6.4; ADR 0026
  - **Depends:** T11311
  - **Accept:** FR-11314.
    - Each PR preview deploys as isolated Swarm stack `opscrew-<app>-pr-<N>` (`replicas: 1`,
      `dataNodeId`-pinned stateful services).
    - On Own Swarm, CI uses a dedicated forced-command SSH key (`opscrew-swarm-preview <app>`)
      enforcing the hashed ADR 0026 preview recipe (max previews, strict prefix, memory/TTL caps,
      never touching production stacks).
    - The forced command renders the stack itself from the approved recipe and accepts only a pull
      request number and an image digest. Tests give it a stack file, an option, a path and a tag, and
      each is refused.
    - On Portainer Swarm, previews stay refused in this task, and the message says why and what to
      use instead (Wave 5 builds the gate there).
    - ADR 0045 and ADR 0012's addendum record what this changes on each target.
    - Tests verify out-of-prefix stack names, exceeding max previews, and tampered recipes are
      refused on the target.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host && pnpm --filter @opscrew/agents exec vitest run src/previews`
  - **Effort:** xhigh. **Size:** L.

- [x] T11313 Add-ons on Swarm as dedicated stacks/services with global monitoring agents
  - **Owns:** `packages/iac-templates/src/swarm/{addons,addons.test,ignored}.ts`,
    `packages/connectors/ssh-host/src/{swarm,swarm.test}.ts`,
    `packages/connectors/portainer/src/{plan,plan.test}.ts`,
    `packages/agents/src/addons/{settings,settings.test}.ts`,
    `packages/agents/src/monitoring/{settings,settings.test}.ts`,
    `packages/agents/src/provision/{own-swarm,portainer-flow}.ts`,
    `docs/adr/0045-swarm-host-plan.md`, `docs/adr/0012-portainer-target.md` (addendum)
  - **Reads:** `plan.md` D9; `research.md` R6.7; `packages/iac-templates/src/addons/proxy.ts`
  - **Depends:** T11312
  - **Accept:** FR-11318.
    - `observability.monitoring`, `observability.beszel`, `observability.grafanaCloud`, `gitea`,
      `headscale`, and (Own Swarm only) `portainer` render as dedicated Swarm stacks
      (`opscrew-<addon>`), separate from the app stack.
    - Alloy and Beszel monitoring agents render `deploy.mode: global` (no `replicas`),
      `node.platform.os == linux`, read-only `/proc`/`/sys`, and **no** `network_mode: host`.
    - No add-on service mounts the raw Docker socket, not even `:ro`: agents read Docker through the
      allowlist proxy, with only the read calls each one needs (tested per agent).
    - A second app on the same Swarm reuses an add-on's stack, and turning the add-on off or
      destroying an app never removes a stack another app still uses.
    - Stateful add-on hubs/UIs render `replicas: 1`, `order: stop-first`, pinned to `dataNodeId`.
    - `portainer` add-on stays refused on `target.provider === "portainer"`, and Portainer Swarm
      design warns about `AllowBindMountsForRegularUsers` / Admin token for host bind mounts.
    - ADR 0045 and ADR 0012's addendum record what this changes on each target.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host --filter=@opscrew/connector-portainer && pnpm --filter @opscrew/agents exec vitest run src/addons src/monitoring src/provision/own-swarm src/provision/portainer-flow`
  - **Effort:** xhigh. **Size:** L.

- [x] T11314 Non-Caddy web servers (`target.edge`: `nginx`, `openlitespeed`) on Swarm
  - **Owns:** `packages/iac-templates/src/swarm/{edge,edge.test,stack,stack.test,ignored}.ts`,
    `packages/agents/src/provision/{own-swarm,portainer-flow}.ts`
  - **Reads:** `plan.md` D9; `research.md` R6.8; ADR 0031
  - **Depends:** T11313
  - **Accept:** FR-11319.
    - Given `target.edge: "nginx"` on Own Swarm or Portainer Swarm, `renderSwarmStack` renders a
      dedicated Nginx edge service on `edge` with `resolver 127.0.0.11 valid=10s ipv6=off;`,
      dynamic upstream proxy to `app:<port>`, tmpfs Basic Auth when enabled, and
      `/.well-known/opscrew-version` served from `${VERSION_VOLUME}:ro` without Basic Auth.
    - Given `target.edge: "openlitespeed"`, renders OpenLiteSpeed with ADR 0031's PID-1 wrapper,
      `init: true`, page cache off, Basic Auth support, and `/.well-known/opscrew-version`.
    - Both support Cloudflare Tunnel, tmpfs Origin Cert, and `dataNodeId`-pinned `certbot` TLS
      sidecar.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents exec vitest run src/provision/own-swarm src/provision/portainer-flow`
  - **Effort:** xhigh. **Size:** L.

- [x] T11315 Remaining refusal messages, exhaustive `plan-fields.test.ts` sweep, and Wave 2 docs
  - **Owns:** `packages/iac-templates/src/swarm/{ignored,plan-fields.test}.ts`,
    `docs/guide/docker-swarm.md`
  - **Reads:** `plan.md` D12; `research.md` R5
  - **Depends:** T11308, T11309, T11310, T11311, T11312, T11313, T11314
  - **Accept:** FR-11320, FR-11330.
    - `servers`, `security.sshAllowedCidrs`, `target.home`, and `network` stay refused on Swarm
      with clear messages (`network` explains Swarm's built-in overlay networks and opt-in
      `target.overlayEncrypted`).
    - `plan-fields.test.ts` moves every Wave 2 field out of `REFUSED` into `RENDERED` (or
      documented explanation) and passes with zero unclassified fields.
    - `docs/guide/docker-swarm.md` documents every Wave 2 capability and every remaining refusal.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm lint && pnpm --filter @opscrew/cli exec vitest run src/shared-prose.test.ts`
  - **Effort:** medium. **Size:** M.

---

## Wave 3: Public ports and containerized game servers on a Swarm

- [x] T11316 (shared: `plan-schema`) Swarm `publishMode` (`host` | `ingress`) on `PublicPortSchema` and containerized game server validation
  - **Owns:** `packages/plan-schema/src/{public-ports,public-ports.test,plan,plan.test}.ts`,
    `packages/plan-schema/schemas/plan.schema.json`
  - **Reads:** `plan.md` D10; `research.md` R3
  - **Depends:** Wave 2 merged
  - **Accept:** FR-11321, FR-11323.
    - `PublicPortSchema` adds optional `publishMode: z.enum(["host", "ingress"])`, accepted only
      on Swarm targets and refused on non-Swarm targets.
    - On Swarm, `app.replicas > 1` is refused whenever any `app.publicPorts` entry uses
      `publishMode: "host"` (or omits `publishMode`, which defaults to `"host"` on Swarm).
    - Containerized `gameServer` plans (without `runtime: "linuxgsm"` and without
      `gameServer.agent.enabled`) pass schema validation on Swarm targets; `linuxgsm` stays
      refused.
    - `plan.schema.json` is regenerated.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`
  - **Effort:** medium. **Size:** M.

- [x] T11317 Render Swarm public ports (`mode: host` / `mode: ingress`) and TCP/UDP-aware port conflict inspection
  - **Owns:** `packages/iac-templates/src/swarm/{stack,ignored,stack.test,plan-fields.test}.ts`,
    `packages/connectors/ssh-host/src/{swarm,swarm.test}.ts`,
    `packages/connectors/portainer/src/{inspect,inspect.test,findings}.ts`
  - **Reads:** `plan.md` D10; `research.md` R3.1
  - **Depends:** T11316
  - **Accept:** FR-11321, FR-11322, FR-11330.
    - Given `app.publicPorts` or `companions[].publicPorts`, `renderSwarmStack` renders Compose
      v3.8 long-syntax `ports:` (`target`, `published`, `protocol`, `mode: host | ingress`) with
      NO `host_ip`.
    - Any service with a `mode: host` port renders `replicas: 1`, `pinned: true` (`dataNodeId`),
      and `update_config.order: "stop-first"`.
    - `parseSwarmPublishedPorts` (SSH) and Portainer Swarm inspection detect conflicts across all
      declared `publicPorts`, distinguishing `tcp` vs `udp` so the same port number may open on
      both protocols simultaneously.
    - `ignored.ts` no longer refuses `app.publicPorts` or `companions[].publicPorts`, and
      `plan-fields.test.ts` passes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host --filter=@opscrew/connector-portainer`
  - **Effort:** high. **Size:** M.

- [x] T11318 Containerized game servers on Swarm and Wave 3 docs
  - **Owns:** `packages/iac-templates/src/swarm/{ignored,stack,stack.test,plan-fields.test}.ts`,
    `packages/agents/src/design/{game-runtime-switch,game-runtime-switch.test,run}.ts`,
    `packages/agents/src/game-migrate/{refusals,refusals.test}.ts`,
    `docs/guide/docker-swarm.md`
  - **Reads:** `plan.md` D10; `research.md` R3.2
  - **Depends:** T11317
  - **Accept:** FR-11323, FR-11330.
    - Containerized game servers deploy on Own Swarm and Portainer Swarm with `replicas: 1`,
      `dataNodeId` pin, `stop-first`, `mode: host` public ports, and internal-only RCON.
    - `gameServer.runtime: "linuxgsm"` and `gameServer.agent.enabled: true` stay refused on Swarm
      with plain-English messages and next steps.
    - Design summary and `docs/guide/docker-swarm.md` state plainly that `mode: host` listens on
      `dataNodeId` only (so multi-node Swarm DNS points to `dataNodeId`), and explain `mode: host`
      vs `mode: ingress` source-IP trade-offs.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents exec vitest run src/design/game-runtime-switch src/game-migrate/refusals && pnpm lint`
  - **Effort:** high. **Size:** M.

---

## Wave 4: Bounded Swarm autoscaler

The founder approved it on 2026-12-28, also for a Swarm that has other stacks. It comes after waves 2 and 3.

- [x] T11319 (lead; shared: `docs/adr/`, `.specify/memory/constitution.md`) Merge founder-approved ADR 0042 Swarm amendment and Constitution Principle I amendment (`1.18.0`)
  - **Owns:** `docs/adr/0042-scaling-controllers.md`, `.specify/memory/constitution.md`
  - **Reads:** `plan.md` "Proposed ADR 0042 & Constitution Principle I Amendments"
  - **Depends:** nothing
  - **Accept:** ADR 0042 includes the Swarm autoscaling amendment; `.specify/memory/constitution.md`
    bumps to `1.18.0` with the founder-approved Principle I wording (Option B).
  - **Verify:** `pnpm lint`
  - **Effort:** low. **Size:** S.

- [x] T11320 (shared: `plan-schema`, `controllers`) `SwarmAutoscalePolicySchema`, `controllerInstallIssues` Swarm rules, and `evaluateSwarmAutoscaleDecision` bundle
  - **Owns:** `packages/plan-schema/src/{controller-policies,controller-policies.test,plan,plan.test}.ts`,
    `packages/plan-schema/schemas/plan.schema.json`,
    `packages/controllers/src/{swarm-autoscale,swarm-autoscale.test,decision-cli,index}.ts`,
    `packages/controllers/src/generated/bundle.ts`
  - **Reads:** `plan.md` D11; merged ADR 0042 Swarm amendment (T11319)
  - **Depends:** T11319, Wave 3 merged
  - **Accept:** FR-11324, FR-11326.
    - `SwarmAutoscalePolicySchema` (`scaling.swarmAutoscale`) validates web and/or worker recipes
      on Swarm targets, enforces `billing: "kept"`, refuses single-instance / `recreate` / local
      volume / `mode: host` services, and refuses `scaling.swarmAutoscale` on non-Swarm targets.
    - `controllerInstallIssues` enforces the approved ADR 0042 / Principle I Swarm isolation and
      alert-path rules.
    - `evaluateSwarmAutoscaleDecision` handles web CPU/memory + worker queue backlog with
      sustained windows, cooldowns, leases, and `minCopies..maxCopies`, and `bundle.ts` is
      regenerated with all existing Compose controller tests unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema --filter=@opscrew/controllers`
  - **Effort:** xhigh. **Size:** L.

- [x] T11321 Global Swarm metrics collector and target-enforced scale-gate runtime
  - **Owns:** `packages/iac-templates/src/swarm/{scaler,scaler.test}.ts`,
    `packages/controllers/src/{swarm-gate,swarm-gate.test}.ts`
  - **Reads:** `plan.md` D11; `research.md` R1.3, R1.4
  - **Depends:** T11320
  - **Accept:** FR-11325, FR-11326, FR-11327, FR-11329.
    - Scale-gate verifies recipe SHA-256, acquires lock + lease, writes `lastScaleAtMs` before
      mutating, inspects `GET /services/<stack>_<svc>`, asserts `com.docker.stack.namespace === "opscrew-<app>"`,
      allowlisted service name, `Replicated !== null`, and `min <= target <= max`, and calls
      `POST /services/{id}/update?version=<Index>` changing **only** `Replicas` (single 409 retry
      after re-inspecting).
    - Tampered recipe, out-of-stack service, non-allowlisted service, `global` service, or
      out-of-bounds target is refused and recorded to `actions.log`.
    - Multi-node Swarms render a read-only `deploy.mode: global` (`node.platform.os == linux`)
      metrics collector on an `internal: true` overlay network; single-node Swarms read local
      manager stats directly.
    - Worker backlog command executes in `--read-only --cap-drop ALL --network <stack>_internal`
      with timeout and 64-byte cap, never logging raw stdout/stderr.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/controllers --filter=@opscrew/iac-templates`
  - **Effort:** xhigh. **Size:** L.

- [x] T11322 [P] Own Swarm autoscaler installer and deploy replica preservation
  - **Owns:** `packages/connectors/ssh-host/src/{swarm-autoscale,swarm-autoscale.test,swarm}.ts`,
    `packages/iac-templates/src/swarm/stack.ts`,
    `packages/agents/src/provision/{own-swarm,own-swarm.test}.ts`
  - **Reads:** `plan.md` D11; `research.md` R1.3, R1.4; ADR 0045
  - **Depends:** T11321
  - **Accept:** FR-11324, FR-11325, FR-11328.
    - Installs `opscrew-swarm-autoscale@<app>` systemd unit + root-owned recipe + root-owned
      SHA-256 drop-in (and optional forced-command helper `opscrew-swarm-scale <app>`) via
      hash-approved `SwarmHostPlan` with typed `<app>-<env>` and `allowDestroy: true` when
      `allowScaleInRemoval` is true; teardown removes units/recipe cleanly.
    - `opscrew provision` holds `.swarm.lock`, reads live service replica counts (clamped to
      `[minCopies, maxCopies]`), and streams `${OPSCREW_APP_REPLICAS}` / worker replica vars on
      stdin so `docker stack deploy` preserves autoscaled counts.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-ssh-host --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents exec vitest run src/provision/own-swarm`
  - **Effort:** xhigh. **Size:** L.

- [x] T11323 [P] Portainer Swarm static non-Git autoscaler stack installer
  - **Owns:** `packages/connectors/portainer/src/{plan,plan.test,apply,apply.test,names}.ts`,
    `packages/agents/src/provision/{portainer-flow,portainer-flow.test}.ts`
  - **Reads:** `plan.md` D11; `research.md` R1.2, R1.3, R1.4; ADR 0012
  - **Depends:** T11321
  - **Accept:** FR-11324, FR-11325, FR-11328.
    - Installs `opscrew-<app>-scaler` as a **separate static (string-created, non-Git,
      non-webhook) stack** pinned to `node.id == <dataNodeId>` and `node.role == manager`,
      `read_only: true`, `cap_drop: ["ALL"]`, no published ports, `internal: true` network,
      immutable content-hashed Swarm `config` recipe bound into `stackPlanHash`, and **NO
      `PORTAINER_API_KEY`**.
    - Approval requires typed `<app>-<env>` and `allowDestroy: true` when `allowScaleInRemoval`
      is true; removal deletes the static stack cleanly.
    - Scale-gate yields while `UpdateStatus.State === "updating"` on the app stack and reconciles
      once the rolling update finishes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-portainer && pnpm --filter @opscrew/agents exec vitest run src/provision/portainer-flow`
  - **Effort:** xhigh. **Size:** L.

- [x] T11324 Status, audit log, alerts, design wiring, and `plan-fields.test.ts` for Swarm autoscaling
  - **Owns:** `packages/agents/src/status/{own-swarm,portainer,resources}.ts`,
    `packages/agents/src/design/{scaling,scaling.test}.ts`,
    `packages/iac-templates/src/swarm/{ignored,plan-fields.test}.ts`
  - **Reads:** `plan.md` D11, D12; ADR 0042 D9
  - **Depends:** T11322, T11323
  - **Accept:** FR-11303, FR-11329, FR-11330.
    - `opscrew status` reads `actions.log` on Own Swarm and Portainer Swarm, copies new entries
      once into the user's audit log, and displays armed/paused state, installed recipe hash vs
      approved hash, current replicas, cooldown, last five actions, and open alerts.
    - `pgBouncerScaling` counts Swarm autoscaler `maxCopies`; `checkPoolSize` counts the workers'.
    - Design summary includes the mandatory ADR 0042 / Principle I disclosure text and Portainer
      Git redeploy baseline note.
    - `plan-fields.test.ts` registers `scaling.swarmAutoscale.**` and passes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents exec vitest run src/status src/design/scaling`
  - **Effort:** high. **Size:** M.

- [x] T11325 Wave 4 documentation and runbook updates
  - **Owns:** `docs/guide/docker-swarm.md`, `docs/guide/scaling.md`
  - **Reads:** `plan.md` D11; merged ADR 0042 Swarm amendment
  - **Depends:** T11324
  - **Accept:** FR-11328, FR-11329.
    - Both guides document Swarm web & worker autoscaling, the exact ADR 0042 / Principle I
      credential & manager-socket disclosure text, Portainer Git redeploy `minCopies` reset
      behaviour, and note that adding Swarm nodes on demand is not in v1.
  - **Verify:** `pnpm lint && pnpm --filter @opscrew/cli exec vitest run src/shared-prose.test.ts`
  - **Effort:** medium. **Size:** S.

---

## Wave 5: pull-request previews on a Portainer Swarm (in `0.2.18`, approved by the founder, 2026-12-30)

One pull request. "Term n" is a numbered term of ADR 0026's amendment of 2026-12-30.

- [x] T11327 Decision, ADRs and plan rules for the preview gate
  - **Owns:** `docs/adr/{0012-portainer-target,0026-preview-environments}.md`,
    `.specify/memory/constitution.md` (the one sentence), `specs/113-swarm-copies-autoscaling/**`,
    `packages/plan-schema/src/{plan,previews.test}.ts`, `packages/plan-schema/schemas/plan.schema.json`
  - **Reads:** `plan.md` D7; `research.md` R6.4; ADR 0026; ADR 0042 (the amendment of 2026-12-28)
  - **Depends:** the founder's approval (2026-12-30), T11312
  - **Accept:** FR-11331.
    - A plan with `environment.previews` is valid with `target.provider: "portainer"` only with
      `swarm: true`, `web.mode: "tunnel"` and `redeploy: "updater"`; each other combination is refused
      with what to set. `previews.server` is allowed there, never naming `prod`.
      `previews.privateImage` is valid only there.
    - Every other target's plans validate as before.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema && pnpm lint`
  - **Effort:** high. **Size:** M.

- [x] T11328 The gate stack, its front and runner, and the shared helper's own label and records
  - **Owns:** `packages/iac-templates/src/swarm/{previews,preview-gate,ignored,index}.ts` and their tests,
    `packages/iac-templates/src/swarm/plan-fields.test.ts`,
    `packages/iac-templates/src/infra/{portainer,cloudflare}.ts`,
    `packages/iac-templates/modules/cloudflare-access/**`
  - **Reads:** `plan.md` D7; `packages/iac-templates/src/swarm/scaler.ts`
  - **Depends:** T11327
  - **Accept:** terms 1, 2, 3, 4.
    - The rendered stack: static, every service pinned to the manager, read-only, `cap_drop: ALL`; only
      the runner has the Docker socket, and it is alone on a network that leads nowhere; the front has
      neither socket nor internet; no secret and no token in the stack file or a config, only the
      token's SHA-256.
    - The front refuses, with tests that run it: no token, a wrong one, one of another length, a body
      over 128 bytes, another method or path, a request over the rate, and each request that is not
      exactly `up <n> sha256:<64 hex>`, `down <n>` or `list`. A refused token can't use up the rate of a
      good one.
    - The runner refuses a request file that is a link, a pipe, too long or badly named.
    - The shared helper refuses to change a stack or volume without `dev.opscrew.preview=<app>`, and
      records every request without its content. An own Swarm gets both.
    - A preview is `removed` only when its containers and volumes are gone; else the answer is
      `failed remove`, its record stays and the hourly cleanup tries again. A `down` while an `up` runs is
      recorded and carried out at that `up`'s end (`removing <n>`). The cleanup skips a busy preview.
    - A real container test (`OPSCREW_DOCKER_TESTS=1`, `docker:28-dind` Swarm): `up`, an update, the cap,
      `down`, the idle cleanup, hostile requests over HTTP, a foreign stack with a preview's name, and
      a second stack left untouched (T11330's test).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`
  - **Effort:** xhigh. **Size:** L.

- [x] T11329 The GitHub workflow that asks the gate
  - **Owns:** `packages/iac-templates/src/swarm/{previews,previews.test}.ts`,
    `packages/iac-templates/src/workflow/shared.ts`
  - **Reads:** `plan.md` D7; ADR 0026
  - **Depends:** T11328
  - **Accept:** terms 2, 3, 7.
    - One renderer for both Swarms; only the way the request travels differs. Both comment the
      preview's address on the pull request and end its deployments, with the standalone previews' own
      steps; the standalone workflow stays byte-identical.
    - The gate's token comes from the preview environment's secrets, never in an argument or a log. No
      Portainer or registry credential is in the file. `pull_request` only, never
      `pull_request_target`; forks and Dependabot get no preview.
    - An answer that isn't one of the known ones is an error, never text for a shell.
    - Its jobs end on their own (`timeout-minutes`), after the longest the recipe lets a preview take.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/swarm/previews src/workflow`
  - **Effort:** high. **Size:** M.

- [x] T11330 The Portainer connector's preview-gate plan, apply and removal
  - **Owns:** `packages/connectors/portainer/src/{preview-gate,preview-gate.test,client,names,index}.ts`,
    `packages/connectors/portainer/src/*.docker.test.ts`
  - **Reads:** `plan.md` D7; ADR 0012; `packages/connectors/portainer/src/{plan,apply}.ts` (the scaler)
  - **Depends:** T11328
  - **Accept:** terms 1, 5.
    - A plan object with a hash over the stack file, each config, the token's hash, the values'
      fingerprints and the Swarm it was made for. Apply refuses another hash, a missing `allowDestroy`,
      another typed name, a changed file, and a stack or config of that name that isn't OpsCrew's.
    - Removal closes the runner, which takes no more requests and removes the previews, then removes
      the stack, its volumes and its configs, and touches nothing without OpsCrew's label.
    - The client lists a Swarm's stacks: Portainer leaves them out when it is asked by environment only.
    - A real container test (`OPSCREW_DOCKER_TESTS=1`, `docker:28-dind` with Portainer CE 2.45.2)
      installs the gate through Portainer, runs a preview over HTTP and removes everything
      (`packages/agents/src/previews/portainer-swarm.docker.test.ts`, one test for T11328, T11330 and
      T11331, through `opscrew provision` itself).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-portainer`
  - **Effort:** xhigh. **Size:** L.

- [x] T11331 Provision, destroy, status, drift and `opscrew preview` on a Portainer Swarm
  - **Owns:** `packages/agents/src/previews/**`, `packages/agents/src/environments/{add,previews}.ts`,
    `packages/agents/src/design/{previews,run}.ts`, `packages/agents/src/provision/{run,portainer-flow}.ts`,
    `packages/agents/src/destroy/{run,previews}.ts`, `packages/agents/src/drift/**`,
    `packages/agents/src/status/run.ts`, `packages/cli/src/commands/{env,preview}.ts`, and their tests
  - **Reads:** `plan.md` D7; the own Swarm's `packages/agents/src/previews/swarm.ts`
  - **Depends:** T11329, T11330
  - **Accept:** terms 5, 6, 7.
    - `opscrew env add preview --previews --target portainer`, `design` and `provision` work end to end
      against fakes. The approval names the bounds and says that whoever breaks into the gate controls
      the whole Swarm, every other stack included.
    - Provision refuses a Swarm with production, with a stack it doesn't know, or with another
      environment without `previews.server`; and refuses production on a Swarm with a preview gate, also
      by OpsCrew's own record when the Portainer token can't see that stack.
    - With the previews taken out of the plan by hand while the gate is there, `provision` and `destroy`
      stop and say how to remove it.
    - `opscrew preview list|logs|destroy`, `status`, `drift` and `destroy` work without SSH.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/previews src/provision src/destroy src/drift src/status src/environments src/design && pnpm turbo run typecheck --filter=@opscrew/agents --filter=@opscrew/cli --filter=@opscrew/mcp-server`
  - **Effort:** xhigh. **Size:** L.

- [x] T11333 Private images: the gate's opt-in, read-only package token
  - **Owns:** the files of T11328, T11330 and T11331, `packages/agents/src/rotate/**`,
    `packages/connectors/github/src/github.ts`
  - **Reads:** `plan.md` D7 "Private images"
  - **Depends:** T11331
  - **Accept:** term 8.
    - Without `previews.privateImage` nothing of the stack names the token, and provision refuses a
      private image with both ways out.
    - The token comes from `OPSCREW_GHCR_READ_TOKEN` through OpsCrew's own prompts. It is refused when
      GitHub lists a scope besides `read:packages`, or lists none. It is in no plan, log, audit entry,
      repository file or GitHub secret, and only in the runner's environment.
    - The setup and the approval say that whoever breaks into the gate can read every package that
      token's account can read, and that OpsCrew can't check which those are.
    - `opscrew rotate` replaces it, and removal takes it out. The approval, the rotation and turning the
      option off say that running previews keep the old one, and to revoke it on GitHub.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/previews src/rotate && pnpm --filter @opscrew/iac-templates exec vitest run src/swarm`
  - **Effort:** high. **Size:** M.

- [x] T11332 Guide pages for previews on a Portainer Swarm
  - **Owns:** `docs/guide/{docker-swarm,previews,portainer-target,credential-rotation,environments}.md`,
    `plugin/skills/opscrew-rotate/SKILL.md`, `docs/e2e-coverage.md`
  - **Reads:** `plan.md` D7
  - **Depends:** T11331, T11333
  - **Accept:** FR-11331.
    - The pages say how to set it up, what the gate can reach, where it is refused, what a private
      image needs and exposes, and how to replace each token, as built.
  - **Verify:** `pnpm lint && pnpm --filter @opscrew/cli exec vitest run src/shared-prose.test.ts`
  - **Effort:** medium. **Size:** S.

---

## Live Swarm & Portainer verification (in `0.2.18`, the founder, 2026-12-30)

- [x] T11326 Live `OPSCREW_DOCKER_TESTS=1` verification of `research.md` R7 `UNVERIFIED` items
  - **Owns:** `packages/iac-templates/src/swarm/*.docker.test.ts`,
    `packages/connectors/ssh-host/src/swarm.docker.test.ts`,
    `packages/connectors/portainer/src/proxy.docker.test.ts`,
    `specs/113-swarm-copies-autoscaling/research.md`, `docs/e2e-coverage.md`
  - **Reads:** `research.md` R7 (items 1–7)
  - **Depends:** Waves 1–4 as each lands (run on GitHub with `docker-tests.yml`)
  - **Accept:** Each live test runs only under `OPSCREW_DOCKER_TESTS=1`, tears down cleanly, and
    verifies against real `docker:28-dind` Swarm + Portainer CE 2.45.2:
    1. Portainer 2.45.2 Git stack `Env` update during `#631` password rotation (confirming Git
       auto-update stays intact and rolling update triggers).
    2. Portainer 2.45.2 Compose v3.8 long-syntax `ports` with `mode: host` + simultaneous TCP/UDP
       on the same port.
    3. SwarmKit scale-in IPVS drain timing under live HTTP traffic (`stop_grace_period` /
       `drainSeconds`).
    4. Overlay `encrypted: "true"` behaviour across multi-node Swarm.
    5. Beszel global agent metrics without `network_mode: host`.
    6. OpenLiteSpeed VIP re-resolution after `app` service recreation.
    7. Long-syntax `type: tmpfs` mounts, and the live `encrypted` network option as `provision` reads
       it.
    Verified findings replace `UNVERIFIED` markers in `research.md`, and `docs/e2e-coverage.md` has a
    row for these tests in "At a glance".
    Added by the lead on 2026-12-30, for the same pull request (`plan.md` D9, "After the live checks"):
    8. Nginx starts with a login and with an Origin Certificate, whose file and key only its own user
       reads; OpenLiteSpeed starts on a first deploy and serves the version once it is written.
    9. Every add-on works through `addon enable` and `provision` on both kinds of Swarm: Beszel shows
       each node with figures in both modes, and Headscale's policy opens the plan's services only.
    10. The plan schema takes the add-ons on a Portainer Swarm; `status`, `drift` and `destroy` know them.
    11. The project that turned an add-on on owns its settings (`plan.md` D9, "Whose settings"), on both
        kinds of Swarm: another project's settings, a version update, a takeover and a removal.
  - **Verify:** `OPSCREW_DOCKER_TESTS=1 pnpm turbo run test --filter=@opscrew/iac-templates --filter=@opscrew/connector-ssh-host --filter=@opscrew/connector-portainer --filter=@opscrew/agents`
  - **Effort:** high. **Size:** M.
