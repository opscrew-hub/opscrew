# Tasks: 063 More server providers, third wave — netcup

**Feature**: `specs/063-netcup/` (issue #216)
**Status**: Wave 1 complete on `feat/063-netcup-spec`

## Wave 1: Research, Specification, Plan & Contract Proposal

- [x] **T6301** Official-sources research from netcup SCP REST API v1 OpenAPI (`2026.1204.104211`),
  Keycloak OIDC discovery, and `netcup.com` G12.5 product & storage pages (`specs/063-netcup/research.md`).
- [x] **T6302** Write feature specification (`specs/063-netcup/spec.md`), implementation plan
  (`specs/063-netcup/plan.md`), and task breakdown (`specs/063-netcup/tasks.md`).
- [x] **T6303** Open shared-contract issue (#217) for proposed ADR 0029 D14 (portal-ordered /
  connector-adopted servers + built-in `terraform_data` modules) before editing `packages/contracts`
  or `packages/providers/registry`.

## Wave 2: `@opscrew/provider-netcup` Core Client, Firewall, Snapshots & Catalog (Test-First)

- [x] **T6304** Implement Keycloak OIDC offline refresh-token auth + typed SCP REST API v1 client
  and async task poller (`packages/providers/netcup/src/client.ts` + `client.test.ts`), covering
  in-memory caching, **refresh-token rotation detection & in-memory reuse without plaintext disk
  cache** (with dedicated rotation unit test per FR-6307), `userId` resolution, redaction of
  refresh & access tokens, and error mapping (401/403/404/422/429/5xx, task
  `ERROR`/`CANCELED`/`ROLLBACK`).
- [x] **T6305** Implement `WantedFirewallOutput` <-> netcup `FirewallPolicySave` mapper and
  `firewalls` API (`sync`, `differences`, `remove`, `:reapply`) in `src/firewalls.ts` +
  `src/firewalls.test.ts`, explicitly testing:
  - closed SSH (`ssh_allowed_cidrs = []`) emits zero TCP/22 rules (never `sources: []`);
  - sentinel placeholders (`127.0.0.1/32`, `::1/128`) are stripped and never open the firewall;
  - mixed IPv4/IPv6 rules, port ranges, ICMP/ICMPv6, and explicit `EGRESS` allow rules;
  - VLAN interfaces (`vlanInterface: true`) are skipped.
- [x] **T6306** Implement `servers` & snapshots API (`src/servers.ts` + `src/servers.test.ts`):
  `findAppServers` (advisory discovery only), `listAdoptableServers`, `adoptServer` (refusing
  disabled or already-claimed servers; never calling `POST /image` unless explicitly opted in),
  `releaseServer` / `cancelServer` (targeting ONLY the approved numeric `serverId`, never resolving
  mutation targets by nickname per FR-6308; requiring `allowDestroy` + typed confirmation before
  power-off; reminding that CCP cancellation ends netcup snapshots), and snapshot CRUD + `revert`.
- [x] **T6307** Implement verified G12.5 static pricing catalog (`src/static-prices.ts` +
  `src/static-prices.test.ts`) for x86 VPS, ARM64 VPS, and Root Server lines across `NUE`, `VIE`,
  `AMS`, `MNZ`, `SIN`, `EU` (1M flexible net EUR prices, `setupFee: 4.20`).
- [x] **T6308** Implement `netcupConnector` (`src/connector.ts`, `src/catalog.ts`, `src/definition.test.ts`)
  implementing `VpsConnector` (`check`, `offers`, `servers`, `firewalls`, `adoption`).

## Wave 3: ADR 0029 D14 Seam, Module, Registration & User Guide (Approved in #217)

- [x] **T6309** Land ADR 0029 D14 additive contract seam in
  `docs/adr/0029-cloud-provider-contract.md`, `packages/contracts`, `packages/providers/registry`,
  `packages/secops`, `packages/iac-templates`, and `packages/agents`.
- [x] **T6310** Add `packages/providers/netcup/declaration.json`, vendored
  `module/` HCL files, `src/definition.ts`, `src/definition.test.ts`, and `docs/guide/netcup.md`
  (covering CCP ordering, SCP OIDC refresh token setup + account-wide token reach disclosure per
  FR-6308, Local Block Storage, Storage Space vs external S3, and CCP teardown + snapshot loss).
- [x] **T6311** Run `pnpm gen:providers`, verify `node scripts/provider-fixture-smoke.mjs`,
  `OPSCREW_IT=1` `tofu validate`/`terraform validate` on `netcup`, and `pnpm check` are 100% green.

## Wave 4: Live Pass (Founder-Gated)

- [ ] **T6312** Run live pass on a founder-approved netcup server verifying R3 items (OIDC `userId`
  claim, refresh token rotation behavior, Ubuntu 24.04 `imageFlavour`, `customScript`, firewall
  `:reapply`, and snapshot round-trip) and record in `docs/e2e-coverage.md`.

## Wave 5: adoption wired into the flow (found 2026-12-10)

The lead found on 2026-12-10 that nothing outside the netcup package calls the connector's
`adoption` API (ADR 0029 D14), and nothing passes the module its `server_id`. So `opscrew
provision` can't adopt the portal-ordered server the guide describes. T6304-T6311 built the parts;
this task connects them.

- [x] **T6313** Adopt the portal-ordered server in the flow
  - **Owns:**
    - the interview's question for the server's numeric id (netcup only);
    - where the plan records it (the lead approves a plan-schema field if one is needed: report
      first);
    - provision's call to `adoption` after the hash-bound approval, and the module's `server_id`
      and address from its result;
    - drift and destroy's release through `adoption`;
    - `docs/guide/netcup.md`, so it says exactly what is built.
  - **Reads:**
    - ADR 0029 D14, `packages/contracts/src/connector.ts` (`ServerAdoptionApi`) and
      `packages/providers/netcup/src`;
    - `packages/agents/src/shared/connector-removal.ts`, which already reads
      `connectorServerAdoption`;
    - how a created server (074, `provision/created.ts`) records its id and address.
  - **Accept:**
    - **The approval:** a test with fakes shows provision lists the account's servers, refuses an id
      that isn't there or is tagged for another app, and adopts the approved id only after the
      approval. The plan's text names the server and says it is never wiped.
    - **The module:** it gets `server_id`, and the firewall then applies (a test).
    - **The address:** the host steps reach the server through the address the adoption reports
      (a test).
    - **The rest of the flow:** drift reads the server, and destroy releases it without deleting it
      (tests).
    - **First boot (the lead, 2026-12-10):** netcup can't run OpsCrew's first boot on a server it
      doesn't reinstall, so the adopted server is set up the way ADR 0029 D15 sets up a Proxmox VE
      VM: by the own-server host plans over the root login netcup gives a new server, approved by
      hash, with its host key pinned. No reinstall. A test with fakes shows the hand-off runs only
      after the adoption and `readyNewServer` never waits for a first boot. Decided (route A, ADR
      0029 D14 amended in 430ddc52a): netcup declares `serverSetup: "host-plan"` and is an own
      target with `created: { provider: netcup, serverType, location? }`; the registry's
      `checkHostPlan` and plan-schema's `created` and requirements change as that amendment says.
    - **The guide:** it matches the code, step by step.
    - **No live call:** T6312 stays the live pass.
  - **Effort:** xhigh.
