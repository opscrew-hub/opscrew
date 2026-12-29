# Tasks: Servers on demand at Linode (117)

Read `research.md`, `spec.md`, `plan.md`, and ADR 0042 (amendment of 2026-12-23) first. Scope is
**Akamai Cloud (Linode) only for 0.2.18** (founder decision `a14695b83`; Vultr waits for a live
test). One feature pull request into `main` on branch `antigravity/117-linode-pool`, after lead
sign-off on `[117]` for the four shared files in T11701. Build test-first.

## Shared files requiring lead sign-off on `[117]`

- `scripts/gen-providers.ts` (`PlaceSchema` allows vowel-initial place names such as `"account"`)
- `packages/providers/registry/src/generate.test.ts` (update `PlaceSchema` test assertions)
- `packages/contracts/src/provider.ts` (doc comment on `ProviderControllerTokenDeclaration.place`)
- `packages/contracts/src/server-pool.ts` (doc comment adding Linode to the provider summary list)

Generated files updated by `pnpm gen:providers` and `gen:bundle` are exempt per `AGENTS.md`:
`packages/contracts/src/generated/cloud-providers.ts`,
`packages/controllers/src/generated/{pool-bundle,bundle}.ts`,
`packages/server-agent/src/generated/bundle.ts`,
`packages/plan-schema/schemas/plan.schema.json`, and `plugin/.codex-plugin/plugin.json`.

---

## Wave 1: Vowel-initial `controllerToken.place` and `"account"` wording

- [ ] T11701 (shared: `scripts/gen-providers.ts`, `packages/providers/registry`, `packages/contracts`) Allow vowel-initial `controllerToken.place` and document Linode on `ServerPoolApi`
  - **Owns:** `scripts/gen-providers.ts`, `packages/providers/registry/src/generate.test.ts`,
    `packages/contracts/src/provider.ts`, `packages/contracts/src/server-pool.ts`
  - **Reads:** `specs/117-on-demand-linode-vultr/{spec,plan,research}.md`
  - **Depends:** lead sign-off on `[117]`
  - **Accept:** FR-11702, D2. `PlaceSchema` in `scripts/gen-providers.ts` accepts `"account"` and
    `"organization"` alongside `"team"`, `"sub-account"`, and `"data centre"`, while still refusing
    empty strings, capitals, punctuation/sentences, newlines, >24 chars, or >3 words.
    `packages/contracts/src/provider.ts` documents `a`/`an` for `place`, and
    `packages/contracts/src/server-pool.ts` documents Linode's credential, mark, resources, price,
    and deletion beside Hetzner, Scaleway, OVHcloud, and DigitalOcean.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/providers`
  - **Effort:** medium

- [ ] T11702 Vowel-article helper and `"account"` disclosure wording in `ssh-host` and `agents`
  - **Owns:** `packages/connectors/ssh-host/src/autoscale-pool.ts`,
    `packages/connectors/ssh-host/src/autoscale-pool.test.ts`,
    `packages/agents/src/shared/pool-place.ts`,
    `packages/agents/src/shared/pool-place.test.ts`,
    `packages/agents/src/advise/rules/on-demand.ts`,
    `packages/agents/src/provision/autoscale-pool.ts`
  - **Reads:** `packages/agents/src/shared/pool-place.test.ts`,
    `packages/connectors/ssh-host/src/autoscale-pool.ts`
  - **Depends:** T11701
  - **Accept:** FR-11702, D2, SC-11703. `aPoolPlace(provider)` returns `"an account"` for
    `place: "account"` and `"a project"` / `"a team"` / `"a data centre"` for consonant-initial
    places. `poolCredentialDisclosure("account")` renders `"that account's own limits"` (never
    `"that account's or account's own limits"`). `pool-place.test.ts` asserts every text in `TEXTS`
    for `place: "account"` has zero `"a account"` and zero `"account's or account's"`, while every
    existing `"project"`, `"team"`, and `"data centre"` assertion stays byte-identical.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-ssh-host --filter=@opscrew/agents`
  - **Effort:** medium

---

## Wave 2: Linode `ServerPoolApi` driver, declaration, and generated bundles

- [ ] T11703 Implement `linodeServerPool` (`ServerPoolApi`) and unit tests
  - **Owns:** `packages/providers/linode/src/pool.ts`, `packages/providers/linode/src/pool.test.ts`,
    `packages/providers/linode/src/client.ts` (only if exporting a small shared helper)
  - **Reads:** `packages/providers/digitalocean/src/pool.ts`,
    `packages/providers/digitalocean/src/pool.test.ts`,
    `packages/core/src/pool-provider.ts`,
    `packages/providers/linode/src/{client,catalog,servers,definition}.ts`,
    `specs/117-on-demand-linode-vultr/{research,spec,plan}.md`
  - **Depends:** T11701
  - **Accept:** FR-11703 to FR-11708, D3 to D6, SC-11701.
    - Uses only `node:crypto` (no forbidden Node built-ins for `pool-bundle.test.ts`), `@opscrew/core`
      `PoolClient`/`createOnce`/`DeleteSteps`/`OutsidePool`/`publicKeyOfNobody`/`requireAsked`, and
      injected `fetch`/`sleep`/`now`.
    - `list()`: full pagination across `GET /v4/linode/instances`, client-side `opscrew-pool-id:<poolId>`
      filter, UTC normalization for naive Akamai timestamps without `"Z"`, `ready: status === "running"`,
      public IPv4, `readAt` from HTTP `Date`.
    - `create()`: idempotent lookup + `requireAsked`; per-copy deny-all Cloud Firewall
      (`inbound_policy: "DROP"`, `outbound_policy: "ACCEPT"`, `inbound: []`, unique 3–32 char label
      with `--` hash fallback, tampered/disabled firewall refusal, `NAME_HELD_MS` create lock
      measured against HTTP `Date` on unseen server, immediate unlock on clean 4xx refusal); valid
      3–64 char instance label with deterministic hash-shortening for >64 chars or `--`; tags
      within 3–50 chars (no `opscrew-app:<app>`); `interface_generation: "legacy_config"` +
      `firewall_id` attached at create + post-create verification via
      `GET /v4/linode/instances/{id}/firewalls` (deleting server and failing if unattached);
      `publicKeyOfNobody` + ephemeral redacted `root_pass`; base64 `metadata.user_data` checked
      against 65,535-byte limit.
    - `delete()`: deletes only instances tagged `opscrew-pool-id:<poolId>` and `opscrew-copy:<name>`,
      ignores 404, tolerates busy/cloning/provisioning states via `DeleteSteps`, removes the copy's
      firewall once no instance remains (respecting `NAME_HELD_MS` via HTTP `Date`), returns
      remaining resources.
    - `hourlyPrice()`: live `/v4/linode/types` (regional `region_prices` override without leaking
      base rates), `/v4/regions/{location}` `Metadata` capability check, and
      `/v4/regions/{location}/availability`, returning `{ amount, currency: "USD" }`.
    - `probe()`: requires `LINODE_TOKEN`; refuses same token, same profile username,
      `restricted === true` sub-user, any instance or firewall without `opscrew-pool-id:<poolId>`
      (naming namesakes separately), non-empty placement groups or VLANs, readable outside Linode,
      or any readable out-of-scope product endpoint; throws `PHASE_PRECONDITION` when no outside
      Linode exists; leaks zero secrets (`OPSCREW_CONTROLLER_LINODE_TOKEN`, `LINODE_TOKEN`,
      `root_pass`, `userData`) in errors or reasons.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-linode`
  - **Effort:** xhigh

- [ ] T11704 Declare `controllerToken`, wire `definition.serverPool`, and regenerate provider lists & bundles
  - **Owns:** `packages/providers/linode/declaration.json`,
    `packages/providers/linode/src/definition.ts`,
    `packages/providers/linode/src/declaration.test.ts`,
    `packages/providers/linode/src/definition.test.ts`,
    and the exempt generated outputs of `pnpm gen:providers` and `gen:bundle`:
    `packages/contracts/src/generated/cloud-providers.ts`,
    `packages/controllers/src/generated/{pool-bundle,bundle}.ts`,
    `packages/server-agent/src/generated/bundle.ts`,
    `packages/plan-schema/schemas/plan.schema.json`,
    `plugin/.codex-plugin/plugin.json`
  - **Reads:** `packages/providers/digitalocean/declaration.json`,
    `packages/providers/digitalocean/src/{declaration,definition}.test.ts`
  - **Depends:** T11701, T11703
  - **Accept:** FR-11701, FR-11709, D1, SC-11702. `declaration.json` has `controllerToken` with
    `OPSCREW_CONTROLLER_LINODE_TOKEN`, `place: "account"`, and `SetupSchema`-valid `setup`.
    `definition.serverPool === linodeServerPool`. `pnpm gen:providers` (plus `gen:bundle` for
    `@opscrew/controllers` and `@opscrew/server-agent` if needed) succeeds cleanly, and
    `pool-bundle.test.ts`, `bundle.test.ts`, `validate.test.ts`, `generate.test.ts`,
    `provider-ids.test.ts`, `approvals-shown.test.ts`, and `plan-fields.test.ts` all pass.
  - **Verify:** `pnpm gen:providers && pnpm turbo run typecheck test --filter=@opscrew/provider-linode --filter=@opscrew/providers --filter=@opscrew/plan-schema --filter=@opscrew/controllers --filter=@opscrew/server-agent --filter=@opscrew/iac-templates`
  - **Effort:** high

---

## Wave 3: Agent tests, real CLI entry-point tests, and documentation

- [ ] T11705 Agent & real CLI entry-point tests for Linode on-demand pools
  - **Owns:** `packages/agents/src/advise/rules/__fixtures__/rule-readings.ts`,
    `packages/agents/src/advise/rules/on-demand.test.ts`,
    `packages/agents/src/drift/pool.test.ts`,
    `packages/cli/src/mcp-clients/entry.test.ts`,
    `packages/cli/src/commands/credentials.test.ts` (and/or a focused Linode on-demand pool test
    in `packages/cli/src/commands/`)
  - **Reads:** `packages/agents/src/advise/rules/on-demand.test.ts`,
    `packages/agents/src/provision/autoscale-pool.test.ts`,
    `packages/cli/src/commands/{credentials,provision,rotate}.test.ts`
  - **Depends:** T11702, T11704
  - **Accept:** FR-11709, D6, SC-11704, SC-11705.
    - `rule-readings.ts` adds `vultrTable("fra")` and replaces `linodeTable` with it for the
      "elsewhere (no on-demand pool)" test in `on-demand.test.ts`, and `on-demand.test.ts` adds a
      Linode-native test asserting `createsOnDemand("linode") === true`, `"an account"`, and
      `OPSCREW_CONTROLLER_LINODE_TOKEN`.
    - `drift/pool.test.ts` asserts `place: "account"` phrasing.
    - Real CLI entry-point tests confirm: `opscrew credentials list` / `credentials set` accept
      `OPSCREW_CONTROLLER_LINODE_TOKEN`; `CREDENTIAL_VARIABLES` includes it; `opscrew design` and
      `opscrew provision --plan-only` / `opscrew rotate controller-token` handle a Linode
      `scaling.pool` plan with `"account"` wording and `OPSCREW_CONTROLLER_LINODE_TOKEN` (and
      refuse missing/unisolated tokens without changing anything).
    - Full `pnpm check` passes green.
  - **Verify:** `pnpm check`
  - **Effort:** high

- [ ] T11706 Documentation and E2E coverage table
  - **Owns:** `docs/guide/linode.md`, `docs/guide/scaling.md`,
    `docs/guide/provider-packages.md`, `docs/guide/credential-rotation.md`,
    `docs/guide/mcp-clients.md`, `docs/e2e-coverage.md`
  - **Reads:** `docs/guide/digitalocean.md` (`## Servers on demand`), `specs/117-on-demand-linode-vultr/research.md`
  - **Depends:** T11704
  - **Accept:** FR-11710.
    - `docs/guide/linode.md` adds `## Servers on demand` covering Akamai's second-account rules
      (honest details, same card allowed, separate invoice, no second promo code, manual review
      possible, never for bypassing limits), Personal Access Token scopes (**Linodes: Read/Write**,
      **Firewalls: Read/Write**, expiry), `OPSCREW_CONTROLLER_LINODE_TOKEN`, what `probe` checks
      and cannot see, started-hour billing, labels/tags, per-copy deny-all Cloud Firewall, and
      lost-answer lock cleanup.
    - `docs/guide/scaling.md` adds Linode to the supported providers list, started-hour list, and
      setup table, notes that at Linode an **account** takes the place of the project, and updates
      the excluded-providers note so Vultr alone waits on its live test.
    - `docs/guide/provider-packages.md` updates `controllerToken.place` for `a`/`an`.
    - `docs/guide/credential-rotation.md`, `docs/guide/mcp-clients.md`, and `docs/e2e-coverage.md`
      include Linode's `OPSCREW_CONTROLLER_LINODE_TOKEN` and live-test row.
  - **Verify:** `pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`
  - **Effort:** medium

---

## Later, after the release

- [ ] T11707 (live, the founder) Live Linode on-demand pool pass on a second Akamai account
  - **Accept:** Using a second Akamai account with a minimal token (`linodes:read_write`,
    `firewall:read_write`) and a real app Linode in the main account (`LINODE_TOKEN`), verify:
    1. Refusal status codes on `GET /v4/linode/instances/{outsideId}` and every `NEEDLESS` endpoint
       (including `/v4/profile/tokens` and private `/v4/images` scope behaviour);
    2. Tokens that are too wide (extra scope, same account, read-only, `restricted: true` sub-user)
       are refused;
    3. `interface_generation: "legacy_config"` + `firewall_id` attachment and post-create
       `GET /v4/linode/instances/{id}/firewalls` verification on a new Akamai account;
    4. Per-copy firewall unique-label lock, lost-answer recovery, and create-to-ready time;
    5. Install rehearsal, scale-out under load, deletion removing the ordinary IPv4 and firewall,
       default instance limit of a new account, and billed amount against `hourlyPrice`.
    Record results in `docs/e2e-coverage.md`.
