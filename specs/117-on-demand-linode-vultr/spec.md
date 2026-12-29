# Specification: Servers on demand at Linode (117)

**Feature:** `117` · **Target release:** 0.2.18 · **Origin:** open part of
[#502](https://github.com/opscrew-hub/opscrew/issues/502) · **Research:**
[research.md](research.md) · **Contract:** [ADR 0042](../../docs/adr/0042-scaling-controllers.md)
(amendment of 2026-12-23)

## Goal

An app running on Akamai Cloud (Linode) — or on another cloud provider or an own server — can use
`poolMode: "on-demand"` with `scaling.pool.provider: linode` so OpsCrew's scaling controller
creates Linode instances when web load or worker queues rise and deletes them when load falls,
within bounds approved once by hash and with the pool's credential confined to a dedicated second
Akamai account. Note two operational requirements: (a) even when the app runs on another provider
or an own server, the isolation probe requires `LINODE_TOKEN` and a real Linode in the user's main
Akamai account (else `PHASE_PRECONDITION`, matching DigitalOcean); and (b) each pool (app +
environment) needs its own dedicated second Akamai account because the probe refuses any resource
without that pool's ID.

## Scope and founder decision (2026-12-28)

- **In scope for 0.2.18 — Akamai Cloud (Linode) only** (commit `a14695b83`): Akamai allows a
  customer to open a second account for the pool alone (research R6), and a Personal Access Token
  there with only **Linodes (Read/Write)** and **Firewalls (Read/Write)** cannot create users or
  tokens (research R7).
- **Deferred — Vultr:** stays out of 0.2.18 until a live test confirms that a Vultr service user
  without `account.user.Create` is refused on `POST /v2/apikeys` (research R17). Until then,
  `scaling.pool.provider: vultr` remains refused by the plan schema.

## What exists

- `@opscrew/provider-linode` already declares hourly billing (`counts: "started-hour"`,
  `setupFee: false`), immediate deletion (`removal.kind: "delete"`), Ubuntu 24.04 LTS
  (`linode/ubuntu24.04`), public pricing (`/v4/linode/types` with regional overrides and
  `/v4/regions/{region}/availability`), and Linode Cloud Firewalls.
- `@opscrew/contracts` (`ServerPoolApi`), `@opscrew/core` (`PoolClient`, `createOnce`,
  `DeleteSteps`, `OutsidePool`, `publicKeyOfNobody`, `requireAsked`), `@opscrew/plan-schema`,
  `@opscrew/controllers` (`pool-program.ts`, `gen-pool-bundle.ts`), `@opscrew/connector-ssh-host`,
  `@opscrew/agents`, and `@opscrew/cli` already wire every on-demand pool provider dynamically from
  `declaration.json` (`controllerToken`) and `definition.serverPool`, with zero hardcoded provider
  IDs in shared code.

## What is missing

- `packages/providers/linode/declaration.json` has no `controllerToken` block and
  `packages/providers/linode/src/definition.ts` has no `serverPool` implementation.
- `scripts/gen-providers.ts` (`PlaceSchema`) currently rejects vowel-initial `controllerToken.place`
  names such as `"account"`, and two agent phrases (`advise/rules/on-demand.ts` and
  `provision/autoscale-pool.ts`) plus `poolCredentialDisclosure` in `ssh-host` assume a
  consonant-initial place that isn't `"account"`.
- No Linode-specific `ServerPoolApi` implementation, generated pool bundle entry, CLI/agent test
  coverage, or user guide section exists yet.

## Functional requirements

### Provider declaration and place wording

- **FR-11701 (declaration):** `packages/providers/linode/declaration.json` declares
  `controllerToken` with `envVars: ["OPSCREW_CONTROLLER_LINODE_TOKEN"]`, `place: "account"`, and a
  plain-English `setup` explaining to open a second Akamai account for the pool alone and create a
  Personal Access Token with only Linodes and Firewalls Read/Write and an expiry to renew.
  `pnpm gen:providers` propagates it into `CLOUD_PROVIDER_DECLARATIONS`,
  `CLOUD_PROVIDER_POOL_TEXTS`, the pool controller bundle, the plan JSON schema, and the Codex
  plugin manifest.
- **FR-11702 (vowel-initial place grammar):** `scripts/gen-providers.ts` accepts short lower-case
  place names starting with any letter (including `"account"` and later `"organization"`). Every
  user-facing pool message in `@opscrew/agents` and `@opscrew/connector-ssh-host` uses grammatically
  correct `"an account"` (never `"a account"`) and avoids `"that account's or account's own limits"`
  (rendering `"that account's own limits"` when `place === "account"`), while keeping all existing
  texts for `"project"`, `"team"`, and `"data centre"` byte-identical.

### Pool lifecycle (`ServerPoolApi` at Linode)

- **FR-11703 (list):** `list()` reads every page of `GET /v4/linode/instances` with
  `OPSCREW_CONTROLLER_LINODE_TOKEN`, filters client-side to instances carrying the pool's id tag
  `opscrew-pool-id:<poolId>`, maps each to `CreatedServer` (copy name from `opscrew-copy:<name>`,
  UTC-normalized `createdAt`, `ready: status === "running"`, public `ipv4`), and returns the
  provider's clock (`readAt` from HTTP `Date`). Partial pagination never returns an incomplete list.
- **FR-11704 (create & firewall isolation):** `create(request)` is idempotent for a given copy name:
  - If an instance for `request.name` with `opscrew-pool-id:<poolId>` already exists, it validates
    that its `serverType` and `location` match (`requireAsked`) and returns it without creating a
    second server.
  - Otherwise it creates (or verifies) a per-copy deny-all Linode Cloud Firewall
    (`inbound_policy: "DROP"`, `outbound_policy: "ACCEPT"`, `inbound: []`) carrying a unique,
    3–32 character deterministic label derived from `poolId` and `request.name`, plus the pool tags.
    If that firewall already exists without an instance, it enforces the `NAME_HELD_MS` (15-minute)
    create lock so a lost-answer create never spawns a duplicate billable Linode; if an existing
    firewall was modified to allow inbound traffic or disabled, it refuses with a plain-English
    fix.
  - It creates the Linode (`POST /v4/linode/instances`) with `region: location`,
    `type: serverType`, `image: "linode/ubuntu24.04"`, `interface_generation: "legacy_config"`,
    `firewall_id` attached at creation (research R41), `backups_enabled: false`, `booted: true`,
    `private_ip: false`, a valid 3–64 character label (shortened deterministically with a hash
    suffix when `<app>-<env>-<poolId>-<name>` exceeds 64 chars or contains `--`, never lossily
    collapsing `--` so distinct names cannot collide), tags `managed-by:opscrew`,
    `opscrew-pool:<app>`, `opscrew-environment:<environment>`, `opscrew-pool-id:<poolId>`,
    `opscrew-copy:<name>` (never `opscrew-app:<app>`, each within 3–50 chars),
    `authorized_keys: [publicKeyOfNobody(...)]`, an ephemeral high-entropy `root_pass` (never
    logged), and `metadata.user_data` (base64-encoded, checked against Linode's 65,535-byte
    limit).
  - Immediately after `POST /v4/linode/instances` returns the created instance, `create()` verifies
    attachment via `GET /v4/linode/instances/{id}/firewalls` (research R41): if the copy's
    deny-all firewall is not attached, it deletes the newly created Linode immediately and stops
    with a plain-English error so no unprotected server ever remains running.
  - If `POST /v4/linode/instances` is cleanly refused (4xx), it removes the newly created firewall
    lock so the slot is immediately free; on a lost answer (timeout/5xx) it checks the list via
    `createOnce` and keeps the firewall lock for `NAME_HELD_MS` if still unseen.
- **FR-11705 (delete):** `delete(name)` deletes only instances carrying `opscrew-pool-id:<poolId>`
  and `opscrew-copy:<name>` (`DELETE /v4/linode/instances/{id}`), ignores 404, tolerates transient
  busy/cloning/provisioning refusals via `DeleteSteps`, removes the copy's deny-all firewall once
  no instance of that name remains (respecting `NAME_HELD_MS` if no instance was seen), and returns
  whatever of `name` the list still shows (`[]` when fully gone). Resources without
  `opscrew-pool-id:<poolId>` are never deleted.
- **FR-11706 (hourly price & region metadata):** `hourlyPrice(serverType)` reads live Akamai Cloud
  pricing (`GET /v4/linode/types` with regional `region_prices` overrides) and availability
  (`GET /v4/regions/{location}/availability` and `GET /v4/regions/{location}` `Metadata`
  capability), returning `{ amount, currency: "USD" }`. Missing/unavailable types, regions without
  `Metadata` capability, or missing hourly prices throw a clear `PROVIDER_ERROR`.

### Read-only isolation probe (ADR 0042 point 13)

- **FR-11707 (probe passes):** `probe(provisioning)` requires OpsCrew's own `LINODE_TOKEN` and
  succeeds (`{ ok: true }`) only when:
  1. `OPSCREW_CONTROLLER_LINODE_TOKEN` differs from `LINODE_TOKEN`.
  2. The pool token can list `/v4/linode/instances` and `/v4/networking/firewalls`, every listed
     instance and firewall carries `opscrew-pool-id:<poolId>`, and other listable compute
     resources visible to `linodes:read_write` (`/v4/placement/groups`, `/v4/networking/vlans`)
     are empty (or refused).
  3. `GET /v4/profile` returns a `username` different from `LINODE_TOKEN`'s profile username AND
     `restricted === false` (refusing a restricted sub-user inside the main account, research R45).
  4. A real Linode outside the pool, found with `LINODE_TOKEN` (and confirmed still present), is
     refused (`403` or `404`) when read by `OPSCREW_CONTROLLER_LINODE_TOKEN`
     (`GET /v4/linode/instances/{id}`).
  5. Every out-of-scope product endpoint (`account`, `users`, `volumes`, `nodebalancers`, `vpcs`,
     `domains`, `lke/clusters`, `databases/instances`, `object-storage/keys`, `account/events`,
     `longview/clients`, `networking/ips`, `profile/tokens`, `profile/sshkeys` — verified against
     Akamai's OpenAPI scope requirements) is refused (`401` or `403`) to the pool token.
- **FR-11708 (probe refusals & fail-closed):** `probe()` returns `{ ok: false, reason }` (with all
  secrets redacted) when the token equals `LINODE_TOKEN`, shares the profile username, lists any
  instance or firewall without `opscrew-pool-id:<poolId>` (calling out namesake app/environment
  resources separately), reads the outside Linode, or reads any out-of-scope product. It throws
  `CREDENTIALS_MISSING` when `LINODE_TOKEN` is absent, `PHASE_PRECONDITION` when `LINODE_TOKEN`'s
  account has no outside Linode to verify against, and `PROVIDER_ERROR` on unexpected API statuses.

### End-to-end wiring, CLI, and documentation

- **FR-11709 (CLI, agents, and bundles):** `opscrew credentials set/list`, `opscrew design`,
  `opscrew provision` (including `--plan-only` and rehearsal), `opscrew status`, `opscrew drift`,
  `opscrew rotate controller-token`, `opscrew advise`, and `opscrew destroy` all work with a Linode
  on-demand pool via the registry without adding any hardcoded `"linode"` branch to shared code.
  The bundled pool program (`packages/controllers/src/generated/pool-bundle.ts`) includes Linode and
  stays within its 2 MiB and allowed-import invariants (`node:crypto`, `node:path`, `node:process`).
- **FR-11710 (documentation):** `docs/guide/linode.md`, `docs/guide/scaling.md`,
  `docs/guide/provider-packages.md`, `docs/guide/credential-rotation.md`,
  `docs/guide/mcp-clients.md`, and `docs/e2e-coverage.md` document Linode servers on demand
  (including Akamai's second-account rules from research R6, the requirement of `LINODE_TOKEN` + a
  real Linode in the main account even when the app runs on another provider or own server, one
  dedicated second account per pool `(app, env)`, token scopes, what `probe` checks and cannot see,
  started-hour billing, labels/firewalls, and live test status), and clearly note that Vultr
  remains deferred pending a live test.

## Out of scope

- **Vultr on-demand server pool** (deferred until live test settles research R17).
- **Single-account Linode IAM scoping** (`account_linode_creator` in the main account; optional live
  research question 5, not used in 0.2.18).
- **Linode NodeBalancers or VPCs** (on-demand pools use WireGuard over public addresses, matching
  all other pool providers).
- Changes to the bounded scaling recipe schema, approval model, or Constitution Principle I.

## Success criteria

- **SC-11701:** `linodeServerPool` passes full unit coverage with injected `fetch` fakes for
  `list`, `create` (happy path, post-create `GET /v4/linode/instances/{id}/firewalls` attachment
  verification + automatic delete-and-fail when the copy's firewall is missing, idempotency,
  long-name and `--` hash-shortening without collision, base64 user-data limit, lost answer +
  15-min lock using HTTP `Date`, clean refusal unlock, tampered firewall refusal), `delete` (happy
  path, 404, transient busy, partial failure, firewall cleanup respecting lock), `hourlyPrice`
  (base, regional override, null monthly hourly-only plan, unavailable, no `Metadata` capability),
  and `probe` (all pass and refusal paths including `restricted: true` sub-user refusal and
  non-empty placement groups/VLANs, zero secret leaks in errors/reasons).
- **SC-11702:** `pnpm gen:providers` and bundle tests (`pool-bundle.test.ts`, `bundle.test.ts`,
  `provider-ids.test.ts`, `approvals-shown.test.ts`, `plan-fields.test.ts`) pass with Linode
  included and zero hardcoded provider IDs in shared code.
- **SC-11703:** `pool-place.test.ts` and `autoscale-pool.test.ts` verify every pool message renders
  clean English for `place: "account"` (no `"a account"`, no `"account's or account's"`) while
  preserving byte-identical wording for `"project"`, `"team"`, and `"data centre"`.
- **SC-11704:** Real CLI entry-point tests cover `credentials set/list`, `design`,
  `provision --plan-only`, and `rotate controller-token` with a Linode `scaling.pool` plan.
- **SC-11705:** `pnpm check` (`pnpm lint && pnpm typecheck && pnpm test`) passes completely.
