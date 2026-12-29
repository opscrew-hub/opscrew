# Implementation plan: Servers on demand at Linode (117)

**Feature:** `117` · **Target release:** 0.2.18 · **Scope:** Linode only (founder decision
2026-12-28, `a14695b83`; Vultr deferred pending live test of research R17).

## Architecture & design decisions

### D1. Package-local capability, zero hardcoded provider IDs (ADR 0029 / 0041)

Everything Linode-specific lives in `packages/providers/linode/`:
- `declaration.json` adds `controllerToken`:
  ```json
  "controllerToken": {
    "envVars": ["OPSCREW_CONTROLLER_LINODE_TOKEN"],
    "place": "account",
    "setup": "Open a second Akamai account for them alone, and create a Personal Access Token with only Linodes and Firewalls set to Read and Write and an expiry you will renew."
  }
  ```
  Note: `SetupSchema` in `scripts/gen-providers.ts` forbids `/` (to block URLs), so `setup` uses
  `"Read and Write"` rather than `"Read/Write"`.
- `src/pool.ts` exports `linodeServerPool(options: ServerPoolOptions): ServerPoolApi`, built on the
  shared `@opscrew/core` pool primitives (`PoolClient`, `createOnce`, `DeleteSteps`, `OutsidePool`,
  `publicKeyOfNobody`, `requireAsked`, `inBatches`, `quietly`, `NAME_HELD_MS`).
- `src/definition.ts` wires `serverPool: linodeServerPool`.
- `pnpm gen:providers` automatically updates `packages/contracts/src/generated/cloud-providers.ts`,
  `packages/controllers/src/generated/pool-bundle.ts`, `plugin/.codex-plugin/plugin.json`, and
  `packages/plan-schema/schemas/plan.schema.json`. `pnpm --filter @opscrew/controllers gen:bundle`
  and `pnpm --filter @opscrew/server-agent gen:bundle` refresh their committed bundles if the
  embedded `cloud-providers.ts` bytes change.
- No changes are needed in `packages/plan-schema/src/`, `packages/iac-templates/src/`,
  `packages/agents/src/providers/`, or `packages/mcp-server/src/`: every one of them already reads
  `CLOUD_PROVIDER_DECLARATIONS` and `cloudProvider(id).serverPool`.

### D2. Widening `controllerToken.place` for vowel-initial words (`"account"`)

`scripts/gen-providers.ts` currently restricts `PlaceSchema` to consonant-initial words so `"a "`
could be prepended blindly (`packages/providers/registry/src/generate.test.ts` explicitly rejects
`"account"` today). Rather than inventing an awkward synonym for Akamai's own term "account":
1. Widen `PlaceSchema` in `scripts/gen-providers.ts` to `/^[a-z]+(?:[ -][a-z]+){0,2}$/` (which also
   prepares for `"organization"` if Vultr passes its live test later), and update
   `packages/contracts/src/provider.ts`'s doc comment and
   `packages/providers/registry/src/generate.test.ts`.
2. Add `aPoolPlace(provider: string | undefined): string` in
   `packages/agents/src/shared/pool-place.ts` returning `an ${place}` when `place` starts with a
   vowel (`^[aeiou]`), else `a ${place}`. Use it in the only two callers that prepend `"a "`
   directly before `poolPlace(...)`:
   - `packages/agents/src/advise/rules/on-demand.ts` (`Make ${aPoolPlace(pool.provider)} at …`)
   - `packages/agents/src/provision/autoscale-pool.ts` (`needs ${aPoolPlace(provider.id)} of its own`)
3. In `packages/connectors/ssh-host/src/autoscale-pool.ts` (`poolCredentialDisclosure`), render
   `that account's own limits` when `place === "account"`, instead of
   `that account's or account's own limits`, leaving all other places (`project`, `team`,
   `data centre`) byte-identical.

### D3. Linode labels, tags, and per-copy deny-all Cloud Firewall create lock

Akamai API v4 constraints (research R20–R25):
- **Tags** (3–50 chars, authoritative identity):
  - `managed-by:opscrew`
  - `opscrew-pool-id:<poolId>` (28 chars — the sole proof of pool ownership)
  - `opscrew-copy:<name>` (13 + copy name length; `ServerNameSchema` is 1–15 chars
    `/^[a-z][a-z0-9-]{0,14}$/` -> at most 28 chars)
  - `opscrew-pool:<app>` and `opscrew-environment:<environment>` (truncated safely to 50 chars if
    needed; never `opscrew-app:<app>` so `findAppServers` never confuses pool servers with kept app
    servers)
- **Instance label** (3–64 chars, `[A-Za-z0-9._-]`, no `--`):
  - Normal form: `${app}-${environment}-${poolId}-${name}` when `<= 64` chars and free of `--`.
  - If longer than 64 chars or containing `--`: deterministic shortened form replacing `--` runs
    with `-` AND appending an 8-char SHA-256 suffix of `${app}/${environment}/${name}` so it stays
    <= 64 chars, valid, collision-free (e.g. `web--2` and `web-2` never collide), and recognizable
    in Cloud Manager.
- **Per-copy deny-all Cloud Firewall as atomic create lock** (3–32 chars, documented unique per
  account in Akamai's OpenAPI spec, no `--`, free, research R44):
  - Unlike DigitalOcean/OVHcloud, a Linode pool token has no `account:read_write` scope to create
    profile SSH keys, and Linode does not officially document instance-label uniqueness (research
    R21, open question 4).
  - Instead, each copy gets its own deny-all Linode Cloud Firewall (`inbound_policy: "DROP"`,
    `outbound_policy: "ACCEPT"`, `inbound: []`, tags `[...appTags, poolTag, copyTag]`) with a
    unique deterministic 3–32 char label:
    - Because `ServerNameSchema` is 1–15 chars (`/^[a-z][a-z0-9-]{0,14}$/`), `op-${poolId}-${name}`
      is always at most `3 + 12 + 1 + 15 = 31` chars (`<= 32` chars). If `name` contains `--` (which
      Akamai forbids in firewall labels, R44), fall back to
      `op-${poolId}-${name.replace(/-+/g, "-").slice(0, 6).replace(/-+$/, "")}-${sha256(name).slice(0, 8)}`
      (`<= 31` chars, no `--`, collision-free).
  - `create()` creates this firewall first. Because Akamai enforces unique firewall labels and
    records a `created` timestamp on every firewall (measured against Akamai's HTTP `Date` response
    header, like DigitalOcean's `client.answeredAt`, never local wall clock `now`):
    - If the firewall already exists with no instance yet and is younger than `NAME_HELD_MS` (15
      minutes), `create()` stops (like DigitalOcean's `serverMayExist`) so a lost-answer create
      never spawns a second billable Linode.
    - If the firewall already exists with no instance and is older than `NAME_HELD_MS`, `create()`
      deletes the stale firewall and stops with a retryable message, freeing the slot.
    - If an existing firewall was altered (`inbound_policy !== "DROP"`, non-empty `inbound`, or
      `status !== "enabled"`), `create()` refuses with a clear remediation hint.
  - `POST /v4/linode/instances` passes `interface_generation: "legacy_config"` and attaches
    `firewall_id: firewall.id` at creation (zero exposed boot window, research R41), passes
    `authorized_keys: [publicKeyOfNobody(label)]`, an ephemeral high-entropy `root_pass`
    (registered with `redactor`, never logged; cloud-init disables root password SSH),
    `backups_enabled: false`, `booted: true`, `private_ip: false`, and
    `metadata: { user_data: base64(request.userData) }` (verified `<= 65_535` bytes before sending).
  - Immediately after create returns the instance ID, `create()` calls
    `GET /v4/linode/instances/{id}/firewalls` (research R41) to confirm `firewall.id` is attached;
    if not attached, it deletes the newly created Linode immediately and throws a clear
    `PROVIDER_ERROR` so no unprotected instance ever stays up.
  - Clean 4xx refusal on instance create deletes the firewall lock immediately (`quietly`); lost
    answers run `createOnce` lookup and leave the lock in place for `NAME_HELD_MS`.
  - `delete(name)` removes all matching pool instances first (via `DeleteSteps`, ignoring 404 and
    tolerating transient busy/cloning/provisioning states), then deletes the copy's firewall once
    no instance of `name` remains (only if an instance was seen or the firewall is older than
    `NAME_HELD_MS`).

### D4. Naive UTC timestamps and waiting times (R23)

- **Timestamps & lock clock:** Akamai API v4 returns naive UTC timestamps without a trailing `"Z"`
  (e.g. `"2026-12-28T10:00:00"`, research R42). `pool.ts` normalizes timestamps missing a timezone
  offset by appending `"Z"` before parsing, and measures `NAME_HELD_MS` (15-minute firewall lock
  age) against Akamai's HTTP `Date` response header (`client.answeredAt`), never local wall clock
  `now`, so clock skew or non-UTC local timezones never break lock timing.
- **Boot & rehearsal timeouts (research R23):** Akamai documents ~3 minutes for distribution image
  deployment. Existing timeouts already accommodate this with wide margin —
  `packages/controllers/src/pool.ts` uses `READY_WITHIN_SEC = 15 * 60` (15 min) and
  `packages/connectors/ssh-host/src/pool-rehearsal.ts` uses `MADE_WITHIN_SEC = 1500` (25 min) and
  `STARTED_WITHIN_SEC = 1500` (25 min) — so no controller or rehearsal timeout change is required.

### D5. Read-only `probe()` design (R32–R34)

`probe(provisioning)` uses `PoolClient` (with `redactor` masking both tokens) and checks:
1. `LINODE_TOKEN` present in `provisioning` (else `CREDENTIALS_MISSING`).
2. `poolToken !== ownToken` (else refuse).
3. Paginated `GET /v4/linode/instances` and `GET /v4/networking/firewalls` with pool token:
   every item must carry `opscrew-pool-id:<poolId>`; anything else goes into `OutsidePool`
   (flagging namesakes that carry `opscrew-pool:<app>` + `opscrew-environment:<environment>` or
   match `<app>-<environment>-<12-hex>-`). Also check other listable kinds visible under
   `linodes:read_write` (`/v4/placement/groups`, `/v4/networking/vlans`): if readable and non-empty,
   report them in `OutsidePool` (ADR 0042 point 13).
4. `GET /v4/profile` with both tokens: refuse if `poolProfile.username === ownProfile.username` OR
   if `poolProfile.restricted === true` (so a restricted sub-user inside the main account cannot
   pass as a separate account, research R45).
5. Paginated `GET /v4/linode/instances` with `ownClient`: pick an instance without
   `opscrew-pool-id:<poolId>`, confirm `client` is refused (`403`/`404`) on
   `GET /v4/linode/instances/{id}`, and confirm `ownClient` still sees it (not deleted mid-probe).
   If `ownClient` has no outside Linode, throw `PHASE_PRECONDITION`.
6. Out-of-scope product checks (`inBatches(..., 4)`): probe endpoints that Akamai's OpenAPI spec
   gates behind non-pool OAuth scopes — `/v4/account`, `/v4/account/users`, `/v4/profile/tokens`,
   `/v4/profile/sshkeys`, `/v4/volumes`, `/v4/nodebalancers`, `/v4/vpcs`, `/v4/domains`,
   `/v4/lke/clusters`, `/v4/databases/instances`, `/v4/object-storage/keys`, `/v4/account/events`,
   `/v4/longview/clients`, `/v4/networking/ips` — requiring `401`/`403` on each. Note: public
   `/v4/images` is NOT probed blindly because `GET /v4/images` is unauthenticated for public images
   and could return 200 with `[]` even without `images:read_only`; private-image scope probing is
   tracked in the live test (T11707).

### D6. Pricing & `advise` fixture update

- `hourlyPrice(serverType)` reads `GET /v4/linode/types/${encodeURIComponent(serverType)}` (or
  paginated `/v4/linode/types`), `GET /v4/regions/${encodeURIComponent(location)}` (checking
  `capabilities.includes("Metadata")`), and
  `GET /v4/regions/${encodeURIComponent(location)}/availability`. Regional `region_prices` override
  base `price.hourly` without leaking base rates when an override is null (matching `catalog.ts`).
- `packages/agents/src/advise/rules/__fixtures__/rule-readings.ts` currently uses `linodeTable` as
  its fixture for "a provider billed by the hour that has no servers on demand" in
  `packages/agents/src/advise/rules/on-demand.test.ts`. Once Linode supports on-demand pools, that
  fixture switches to `vultrTable("fra")` (Vultr is hourly without on-demand pools in 0.2.18), and
  `on-demand.test.ts` adds a Linode-native test verifying `"an account"` and
  `OPSCREW_CONTROLLER_LINODE_TOKEN`.

### D7. Shared files requiring lead sign-off vs exempt generated files

Per `AGENTS.md`:
- **Shared files requiring lead sign-off on `[117]`:**
  1. `scripts/gen-providers.ts` — widen `PlaceSchema` to accept vowel-initial place names
     (`"account"`).
  2. `packages/providers/registry/src/generate.test.ts` — update `PlaceSchema` test assertions.
  3. `packages/contracts/src/provider.ts` — doc comment on `ProviderControllerTokenDeclaration.place`
     (`a`/`an`; no type or runtime change).
  4. `packages/contracts/src/server-pool.ts` — doc comment listing Linode beside Hetzner, Scaleway,
     OVHcloud, and DigitalOcean (no type or runtime change).
- **Exempt generated files** (written by `pnpm gen:providers` and `gen:bundle`, never hand-edited):
  - `packages/contracts/src/generated/cloud-providers.ts`
  - `packages/controllers/src/generated/pool-bundle.ts`
  - `packages/controllers/src/generated/bundle.ts` (if bytes change)
  - `packages/server-agent/src/generated/bundle.ts` (if bytes change)
  - `packages/plan-schema/schemas/plan.schema.json` (if bytes change)
  - `plugin/.codex-plugin/plugin.json`
- **No changes** to `packages/plan-schema/src/`, `packages/providers/registry/src/{index,validate}.ts`,
  `packages/agents/src/providers/`, `pnpm-lock.yaml`, or root `package.json`.

## Constitution check

- **Principle I (Safety Gate on Every Mutation):** No change to the standing scaling recipe bounds,
  plan-hash approvals, destructive confirmations, or install rehearsal. Credential isolation is
  enforced at the Akamai account boundary (hard boundary) plus read-only `probe()` verifying
  separate account, outside-Linode refusal, and absence of unneeded scopes before any credential is
  written to `app`. Disclosure texts clearly state where `OPSCREW_CONTROLLER_LINODE_TOKEN` lives,
  what it can reach, and who on `app` can exceed the recipe's limits.
- **Principle II (User Owns Everything):** Plain `opscrew/plan.yaml` (`scaling.pool.provider: linode`),
  no proprietary runtime or hidden state.
- **Principle III (Dual IaC Engine):** Unchanged; on-demand pool servers are managed by the
  hash-approved pool controller, while static Terraform/OpenTofu modules stay untouched.
- **Principle IV (Secrets Never Leak):** `OPSCREW_CONTROLLER_LINODE_TOKEN`, `LINODE_TOKEN`,
  ephemeral `root_pass`, and first-boot `userData` (holding WireGuard private key) are registered
  with `redactor` and never logged, audited, or written to plans/fixtures. Tests use synthetic
  values (`fakeSecret` / `fakeToken`).
- **Principle V & VI (Deterministic First, Contracts-First):** Pure deterministic `ServerPoolApi`
  adapter behind `@opscrew/contracts`; zero deep imports; zero hardcoded provider IDs in shared
  code; `fetch`, `sleep`, and `now` injected for fully offline tests.
- **Principle VII (Test-First & Verifiable):** Every task names an exact `Verify:` command; unit
  tests use injected `fetch` fakes; live Akamai account verification is tracked separately in
  `T11707` and `docs/e2e-coverage.md`.
- **Principle X (Simplicity & Lean Dependencies):** Zero new runtime or dev dependencies; reuses
  `@opscrew/core`'s `PoolClient` and `node:crypto` only (satisfying `pool-bundle.test.ts`'s import
  allowlist and 2 MiB budget).

## Complexity tracking

No constitution violations or exceptions.
