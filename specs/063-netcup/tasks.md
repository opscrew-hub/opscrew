# Tasks: 063 More server providers, third wave — netcup

**Feature**: `specs/063-netcup/` (issue #216)
**Status**: Wave 1 complete on `feat/063-netcup-spec`

## Wave 1: Research, Specification, Plan & Contract Proposal

- [x] **T6301** Official-sources research from netcup SCP REST API v1 OpenAPI (`2026.1204.104211`),
  Keycloak OIDC discovery, and `netcup.com` G12.5 product & storage pages (`specs/063-netcup/research.md`).
- [x] **T6302** Write feature specification (`specs/063-netcup/spec.md`), implementation plan
  (`specs/063-netcup/plan.md`), and task breakdown (`specs/063-netcup/tasks.md`).
- [x] **T6303** Open shared-contract issue (#217) for proposed ADR 0029 D13 (portal-ordered /
  connector-adopted servers + built-in `terraform_data` modules) before editing `packages/contracts`
  or `packages/providers/registry`.

## Wave 2: `@opscrew/provider-netcup` Core Client, Firewall, Snapshots & Catalog (Test-First)

- [ ] **T6304** Implement Keycloak OIDC offline refresh-token auth + typed SCP REST API v1 client
  and async task poller (`packages/providers/netcup/src/client.ts` + `client.test.ts`), covering
  in-memory caching, token rotation handling, `userId` resolution, redaction of refresh & access
  tokens, and error mapping (401/403/404/422/429/5xx, task `ERROR`/`CANCELED`/`ROLLBACK`).
- [ ] **T6305** Implement `WantedFirewallOutput` <-> netcup `FirewallPolicySave` mapper and
  `firewalls` API (`sync`, `differences`, `remove`, `:reapply`) in `src/firewalls.ts` +
  `src/firewalls.test.ts`, explicitly testing:
  - closed SSH (`ssh_allowed_cidrs = []`) emits zero TCP/22 rules (never `sources: []`);
  - sentinel placeholders (`127.0.0.1/32`, `::1/128`) are stripped and never open the firewall;
  - mixed IPv4/IPv6 rules, port ranges, ICMP/ICMPv6, and explicit `EGRESS` allow rules;
  - VLAN interfaces (`vlanInterface: true`) are skipped.
- [ ] **T6306** Implement `servers` & snapshots API (`src/servers.ts` + `src/servers.test.ts`):
  `findAppServers` (matching `opscrew-app:<app>` nickname marker), `listAdoptableServers`,
  `adoptServer` (refusing disabled or already-claimed servers; never calling `POST /image` unless
  explicitly opted in), `cancelServer` (detach/delete firewall + key, clear nickname, power `OFF`),
  and snapshot CRUD + `revert` + `:dryrun`.
- [ ] **T6307** Implement verified G12.5 static pricing catalog (`src/static-prices.ts` +
  `src/static-prices.test.ts`) for x86 VPS, ARM64 VPS, and Root Server lines across `NUE`, `VIE`,
  `AMS`, `MNZ`, `SIN`, `EU` (1M flexible net EUR prices, `setupFee: 4.20`).
- [ ] **T6308** Implement `netcupConnector` (`src/connector.ts` + `src/connector.test.ts`)
  implementing `VpsConnector` (`check`, `offers`, `servers`, `firewalls`).

## Wave 3: ADR 0029 D13 Seam, Module, Registration & User Guide (after D13 approval)

- [ ] **T6309** Land ADR 0029 D13 additive contract seam in `docs/adr/0029-cloud-provider-contract.md`,
  `packages/contracts`, `packages/providers/registry`, `packages/iac-templates`, and `packages/agents`.
- [ ] **T6310** Add `packages/providers/netcup/declaration.json`, vendored `module/` HCL files,
  `src/definition.ts`, `src/definition.test.ts`, and `docs/guide/netcup.md` (covering CCP ordering,
  SCP OIDC refresh token setup, Local Block Storage, Storage Space vs external S3, and CCP teardown).
- [ ] **T6311** Run `pnpm gen:providers`, refresh Alloy snapshots if redaction rules are added,
  and verify `node scripts/provider-fixture-smoke.mjs` + `pnpm check` are 100% green.

## Wave 4: Live Pass (Founder-Gated)

- [ ] **T6312** Run live pass on a founder-approved netcup server verifying R3 items (OIDC `userId`
  claim, refresh token rotation behavior, Ubuntu 24.04 `imageFlavour`, `customScript`, firewall
  `:reapply`, and snapshot round-trip) and record in `docs/e2e-coverage.md`.
