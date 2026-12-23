# Tasks: 080 The cheapest server that runs the app

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." is the plan's Key Design Decision
N), [research.md](research.md).

**Numbering**: T8001-T8099.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline:** no task reaches a provider's API; use each package's fixtures and fakes. T8008 is
  the only live step.
- **Scope:** build only what Accept asks for. Report anything else as a finding.
- **Shared files:** only T8005's contract fields (design 6). Never edit `tasks.md`, `specs/**`,
  `packages/plan-schema`, root configuration, a `package.json`'s dependencies or the lockfile.
- **Generated files:** run `pnpm gen:providers` after a provider's sizes or declaration change, and
  commit what it writes.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites run at once;
  `--maxWorkers=2`.

**Lanes:** T8001 first (one implementer). T8002, T8003, T8004 [P] (a second implementer). T8005
after T8001. T8006 after T8002–T8005. T8007 last.

## Wave 1: the sizing table

- [x] **T8001** Lower the rows for under 1,000 users (design 1–3, FR-8001, FR-8002) (`Effort: high`)
  - **Owns:** `packages/agents/src/design/sizing.ts` and its tests; the design, catalogue and CLI
    tests and snapshots whose expected sizes change (`packages/agents/src/design/**`,
    `packages/agents/src/providers/catalogue*.ts`, `packages/cli/**` tests); `docs/guide/` pages that
    quote the old sizes.
  - **Accept:**
    - `sizeFor` gives 1 vCPU, 2 GB and 30 GB for a small app with PostgreSQL, and 1 vCPU, 20 GB and
      the memory floor for one without. The rows for 1k users and above are unchanged (tests for
      each scale).
    - The memory floor still wins: a test whose memory limits add up to more than 2 GB gets a bigger
      size.
    - A deployed server's type is kept when it still meets the need (an existing test, run again).
    - The catalogue's `suggestions.serverWithDatabase` picks, per provider, the cheapest size of at
      least 1 vCPU, 2 GB and 30 GB in its catalogue today (a test lists every provider's pick).
    - Every changed expectation in other tests is a size or price only; any other change is
      reported.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents --filter=opscrew`
    (the agents run one folder at a time: `src/design`, `src/providers`).

## Wave 2: the cheaper lines

- [x] **T8002** UpCloud Starter plans (design 4, FR-8004) (`Effort: medium`)
  - **Owns:** `packages/providers/upcloud/**`.
  - **Accept:** the Starter plans with 2 GB or more (research, UpCloud) are in the static catalogue
    with their included disk and EUR prices, and are read from the live plan list when available.
    Design can pick `STARTER-2xCPU-2GB` for a small app. The server module takes a Starter plan
    unchanged. The tests cover a Starter offer and the module's input.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-upcloud`, then
    `node scripts/provider-fixture-smoke.mjs`.
- [x] **T8003** IONOS Cloud Cubes (design 5, FR-8005) (`Effort: high`)
  - **Owns:** `packages/providers/ionos/**`; the design text that names a Cube's limits, if it
    lives in `packages/agents/src/design/` (report the file first).
  - **Accept:**
    - `cube-xs`, `cube-s` and `cube-m` are in the catalogue with their disk and prices.
    - The module creates a Cube with `type = "CUBE"` and the template read by name. A vCPU size
      renders exactly as before (a snapshot proves it).
    - Design says a Cube can't be resized and its disk can't be snapshotted. A larger size for a
      deployed Cube goes through the existing "can't change its size" path.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-ionos`, then
    `node scripts/provider-fixture-smoke.mjs`.
- [x] **T8004** Contabo's and Hetzner's prices (design 7, FR-8007) (`Effort: medium`)
  - **Owns:** `packages/providers/contabo/src/static-prices.ts`,
    `packages/providers/hetzner/src/**` (catalogue and prices) and their tests;
    `specs/080-cheapest-sizes/research.md` is the lead's, so report the IPv4 finding instead of
    editing it.
  - **Accept:** the static prices match the research's figures, with the date read. Hetzner's HEL1
    prices are separate where they're lower. Whether the primary IPv4 is in the price is said in the
    report, with its official source.
    **Contabo (the lead, 2026-12-12):** its page shows only the first-24-months prices, so the
    monthly-term prices and Cloud VPS 4's setup fee are re-read at a checkout before the release
    (the lead), and the table changes only then.
  - **Status:** Hetzner's part merged in #329. Contabo's prices were re-read on 2026-12-23: all
    four had risen, and its location fee outside the EU was missing (research.md, "Contabo").
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-contabo --filter=@opscrew/provider-hetzner`.
- [x] **T8005** OVHcloud VPS (design 6, FR-8006) (`Effort: xhigh`)
  - **Owns:** the new `packages/providers/ovhcloudvps/**` (design 6, revised 2026-12-13: its own
    package, `"serverSetup": "host-plan"`, as netcup); `packages/providers/ovhcloud/src/static-prices.ts`
    and its test (`d2-2` only); in `packages/contracts`, only the `confirm-by-email` removal kind;
    destroy's and status's handling of that kind in `packages/agents/src/destroy/**` and
    `packages/agents/src/status/**`; what `pnpm gen:providers` writes, and the lockfile's entry
    for the new package. Added by the lead on 2026-12-13 (#327): `confirm-by-email` in
    `packages/providers/registry/src/validate.ts`; one registry helper that tells a host-plan
    provider whose servers are ordered in its locations (priced, with a public address) from one on
    the user's own hardware, read from the definition's declared locations and never from an id; and
    that ordered path in `packages/iac-templates/src/infra/servers.ts` (`createdServerCall`,
    `createdServerVariables`), `packages/agents/src/design/created.ts`,
    `packages/agents/src/interview/{answers,run}.ts` and `packages/agents/src/provision/created.ts`.
    Also (#327): `"confirm-by-email"` in `packages/plan-schema/src/catalogue.ts`'s `removal` enum
    (the JSON schema `pnpm gen:providers` refreshes), and the controllers' and server-agent's
    `gen:bundle` output after the generated provider list changes. The id is `ovhcloudvps`, with no
    hyphen, as ADR 0041 D3's id rule asks.
    Also (#343's review): `packages/agents/src/interview/own-server.ts`, `provision/own.ts`,
    `shared/server-record.ts` (the address optional only for a provider that orders in a location),
    `packages/iac-templates/src/infra/own.ts`, and `docs/guide/ovhcloudvps.md` (the provider's page;
    T8006 links it).
  - **Accept:**
    - `vps-2027-model1` to `model4` are the `ovhcloudvps` provider's offers, with
      `billing: "monthly"`. The `ovhcloud` provider's flavours are unchanged.
    - An `ovhcloudvps` server in an own target's `created` takes a location and has a price.
      Design shows the price, the interview asks for no LAN address or gateway, and provision
      reads the public address OVHcloud gives it. Proxmox and netcup render and behave exactly as
      before (their tests and snapshots unchanged).
    - A VPS renders the `ovh_vps` module (plan code, `P1M`, `pricing_mode = "default"`, the SSH key
      with `image_id`; design 6 says where `image_id` comes from). The host plan sets it up as it
      does a netcup server. A Public Cloud flavour renders exactly as before (a snapshot proves it).
    - The package's credentials are `OVH_ENDPOINT`, `OVH_APPLICATION_KEY`,
      `OVH_APPLICATION_SECRET` and `OVH_CONSUMER_KEY`. Provision refuses a consumer key without the
      order and `/vps` routes, before any plan, naming the routes.
    - Destroy runs the termination and says the email must be confirmed. Status shows the VPS
      awaiting it. Tests use the fake client.
    - The approval stays bound to the plan's hash, as for every server.
    - The Public Cloud flavour `d2-2` (1 vCPU, 2 GB, 25 GB) is added to `static-prices.ts`, with its
      source and read date: its comment's reason for leaving it out (every app needs 40 GB or more)
      stopped being true with T8001, and a plain small app (20 GB) fits it (#335's review, L3).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-ovhcloudvps --filter=@opscrew/provider-ovhcloud --filter=@opscrew/contracts`,
    then `packages/agents` `src/destroy` and `src/status` one folder at a time, then
    `node scripts/provider-fixture-smoke.mjs`.

## Wave 3: the guide and the pin

- [x] **T8006** The guide (FR-8008) (`Effort: medium`)
  - **Owns:** `docs/guide/` provider pages and the sizing page.
  - **Accept:** each provider page names the cheapest line OpsCrew creates and its price. The
    sizing page shows the new rows. The IONOS page says the hosting VPS (S+ to XL+) can't be
    created and points to "a server you already have". The OVHcloud page explains the VPS line's
    monthly billing and its emailed termination.
    The IONOS page says a Basic Cube's disk can't be snapshotted, so at `destroy` the user declines
    the whole-server snapshot and relies on OpsCrew's data snapshots and off-site copies (#327, wave 2).
    No page still says what T8002 and T8003 changed: `upcloud.md`'s "Only Premium plans" and
    `ionos.md`'s "No Cubes" go (T8001's report). From 1,000 users with PostgreSQL, design picks
    `cube-m` on IONOS (T8001's #335 fixes); the page says so once it lists the Cubes.
  - **Verify:** `pnpm lint`.
- [x] **T8007** The catalogue pin across providers (FR-8003) (`Effort: medium`)
  - **Owns:** `packages/agents/src/providers/catalogue*.test.ts`.
  - **Accept:** a test pins each provider's small-app pick with the new lines (Hetzner cx23,
    OVHcloud vps-2027-model1, UpCloud STARTER-2xCPU-2GB, IONOS cube-xs, and the cheapest 2 GB size
    elsewhere), so a catalogue change that raises a pick fails.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents` (`src/providers` only).
- [ ] **T8008** (Live, founder) One OVHcloud VPS ordered, deployed to and destroyed, to settle
  research Q1: does `tofu destroy` finish without the emailed token, and when does billing stop?
  Costs one month of `vps-2027-model1` (EUR 4.49), so it needs the founder's go-ahead.
  Also, on IONOS (no cost beyond minutes of a Cube): the Cube templates' API names ("Basic Cube XS",
  …), cores, memory (MB) and disk (GB); whether a Cube's reserved IPv4 is billed apart; what a
  whole-server snapshot of a Cube does; that after `opscrew reboot` on a Cube (suspend, then resume)
  `/proc/sys/kernel/random/boot_id` changes, since the reboot approval is bound to it; and that a Cube
  shut down from inside its system (`SHUTOFF`) comes back with `resume` (#329 re-review).
  The IONOS live pass (`packages/cli/test/live/ionos.test.ts`) stays pinned to `vcpu-2-4`, since it
  proves whole-server snapshots and restores, which a Cube can't take; a Cube's deploy, data
  snapshot and destroy are covered here instead (T8001's report).
  And on UpCloud (minutes of a Starter server): which zones offer the Starter plans, since the plan
  list isn't per zone (#329 L5).
