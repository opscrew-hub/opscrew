# Feature Specification: More server providers, third wave — netcup

**Feature Branch**: `feat/063-netcup-spec` (feature directory `specs/063-netcup`)
**Created**: 2026-12-06
**Status**: Research & specification drafted (issue #216)
**Input**: `specs/roadmap.md` ("063 More server providers, third wave: netcup", founder's request
and decisions of 2026-12-02). Research: [research.md](research.md).

## Why

netcup is one of the highest value-for-money European VPS and Root Server providers (Nuremberg,
Vienna, Amsterdam, Manassas, and Singapore), offering dedicated AMD EPYC Root Servers and x86/ARM64
VPS plans with included copy-on-write snapshots, a stateful hypervisor firewall, and zero-fee
12M/24M contracts. Many European developers already host on netcup or choose it for low-cost
dedicated cores.

netcup differs from hourly cloud providers in ways OpsCrew must surface plainly (research R1):
- **Servers cannot be ordered or cancelled through an API:** ordering and cancellation happen only
  in netcup's web store / Customer Control Panel (CCP). OpsCrew's Server Control Panel (SCP) REST
  API v1 manages servers that already exist under the user's account.
- **Monthly contracts and 1M setup fee:** plans are billed on 1-, 12-, or 24-month terms with no
  hourly billing. A 1-month flexible contract carries a `€4.20` net (`€5.00` incl. 19% VAT) setup
  fee; 12M/24M contracts have `€0` setup fee.
  **Correction (2026-12-23):** the 1-month contract has no setup fee any more, and the public IPv4
  address costs `€0.50` net a month beside the plan (research R1, section 3). This also replaces the
  setup fee and the catalogue date in US1's scenario 2 and in FR-6305.
- **No official Terraform/OpenTofu provider:** OpsCrew manages the adopted server, SSH key,
  hypervisor firewall policy, and snapshots through its own audited TypeScript SCP connector backed
  by hash-approved `terraform_data` descriptors (ADR 0029 D8, D10, and D14).
- **Snapshots are included but bound to the server:** copy-on-write snapshots are included in every
  plan and go away when the server contract ends; OpsCrew's encrypted off-site snapshots cover
  durable backups.
- **Scoped tokens are not available:** SCP OIDC offline refresh tokens reach every server under
  that SCP login, and the SCP `userId` is separate from the CCP customer number.
- **On-demand autoscaling is not eligible:** only pre-ordered kept copies are supported;
  `poolMode: "on-demand"` (ADR 0042 v2) is refused because netcup lacks hourly billing and
  programmatic server creation/deletion.

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Adopt and deploy an app on a netcup server (Priority: P1)

**Why this priority**: Core value of feature 063 — taking a portal-ordered netcup VPS or Root
Server and running the full hardened OpsCrew deployment lifecycle on it.

**Independent Test**: Verified end-to-end against deterministic fakes of the SCP REST API v1,
Keycloak OIDC token endpoint, and OpenTofu engine (plus a documented live pass once a netcup
account is available).

**Acceptance Scenarios**:

1. **Given** `NETCUP_SCP_REFRESH_TOKEN` (and optional `NETCUP_SCP_USER_ID`) in the environment,
   **When** the user runs `opscrew init` or `opscrew interview`, **Then** OpsCrew validates the
   refresh token against Keycloak OIDC, lists the user's existing netcup servers from SCP (without
   printing any token), and offers netcup alongside the other cloud providers with its regions
   (`NUE`, `VIE`, `AMS`, `MNZ`, `SIN`, `EU`).
2. **When** the user runs `opscrew design`, **Then** OpsCrew presents netcup's G12.5 VPS (x86 and
   ARM64) and Root Server options with:
   - monthly EUR pricing (1-month flexible baseline, clearly stating VAT handling and the `€4.20`
     net 1M setup fee vs `€0` on 12M/24M terms);
   - the static catalog date (`2026-12-06`);
   - plain guidance that the user orders the server in netcup's Customer Control Panel and OpsCrew
     adopts it by SCP server ID;
   - no provider automated backups (OpsCrew's own snapshots + off-site object storage recommended).
3. **When** the user runs `opscrew provision` targeting an ordered netcup server ID and approves
   the plan by its SHA-256 hash, **Then** OpsCrew:
   - verifies the server exists in SCP, is not disabled, and is not already tagged for another app;
   - records the adopted server and `wanted_firewall` in the plan so SecOps verifies SSH-key-only
     access and least-privilege firewall rules before approval;
   - uploads the deploy SSH key via `/api/v1/users/{userId}/ssh-keys`;
   - creates/updates the OpsCrew hypervisor firewall policy (`INGRESS` rules for SSH from allowed
     CIDRs, web 80/443 on web servers, WireGuard UDP when used, ICMP/ICMPv6, and explicit `EGRESS`
     allow) and attaches it with `active: true` (implicit `DROP_ALL`) via
     `/api/v1/servers/{serverId}/interfaces/{mac}/firewall` + `:reapply`;
   - never formats/reinstalls the server disk silently (clean Ubuntu 24.04 reinstall via
     `POST /api/v1/servers/{serverId}/image` runs only when explicitly opted in and approved);
   - marks the server's SCP nickname with `opscrew-app:<app>`.
4. **When** the user runs `opscrew verify`, `opscrew status`, `opscrew secure`, and `opscrew drift`,
   **Then** OpsCrew inspects the server's live state and firewall rules via SCP, detects manual
   firewall edits as drift, and reports zero leaked credentials.

### User Story 2 - Whole-server snapshots via SCP API (Priority: P2)

**Independent Test**: Covered by deterministic unit tests against fake SCP snapshot endpoints and
task polling.

**Acceptance Scenarios**:

1. **When** the user runs `opscrew snapshot create` (whole-server), **Then** OpsCrew calls
   `POST /api/v1/servers/{serverId}/snapshots` (`onlineSnapshot: true` by default, `false` with
   ACPI stop when `--stop` is chosen) and polls `GET /api/v1/tasks/{uuid}` until `FINISHED`.
2. **When** the user lists, deletes, or restores a whole-server snapshot (after hash-bound
   approval), **Then** OpsCrew calls `GET /snapshots`, `DELETE /snapshots/{name}`, or
   `POST /snapshots/{name}/revert` and clearly notes that netcup snapshots do not outlive a
   cancelled server.

### User Story 3 - Safe teardown (`opscrew destroy`) without surprise billing (Priority: P1)

**Independent Test**: Covered by deterministic destroy tests verifying `allowDestroy` + typed
resource-name confirmation **before** any power-off or SCP cleanup, SCP cleanup calls targeting the
approved server ID, and CCP cancellation instructions.

**Acceptance Scenarios**:

1. **Given** an adopted netcup server, **When** the user runs `opscrew destroy`, **Then** OpsCrew:
   - offers an OpsCrew data snapshot (encrypted off-site copy) first, plainly warning that netcup's
     included server snapshots disappear when the contract ends in CCP so OpsCrew's off-site
     snapshot is the only copy that survives;
   - requires `allowDestroy` and typed resource-name confirmation **before** powering off the server
     or modifying any SCP resource;
   - using the exact SCP `serverId` bound in the approved plan (never looking up by nickname alone),
     detaches and deletes OpsCrew's SCP firewall policy and deploy SSH key, clears the advisory
     `opscrew-app:<app>` nickname marker, and powers the server down (`PATCH /api/v1/servers/{id}`
     with `state: "OFF"`);
   - removes the resources from OpenTofu state;
   - prints a prominent reminder that SCP cannot cancel billing contracts and the user must cancel
     the server in netcup's Customer Control Panel (CCP) before the notice deadline (and that all
     netcup-side snapshots are deleted when that contract ends).

### User Story 4 - Clear boundaries on autoscaling and netcup storage (Priority: P2)

**Acceptance Scenarios**:

1. **Given** a plan targeting `netcup` with `scaling.autoscale.poolMode: "on-demand"`, **When**
   validated by `@opscrew/plan-schema`, **Then** it is refused cleanly because netcup does not
   declare `controllerToken` (monthly billing, setup fee, no create/delete API).
2. **When** a user reads `docs/guide/netcup.md`, **Then** the guide clearly documents:
   - how to obtain `NETCUP_SCP_REFRESH_TOKEN` and locate an existing server ID;
   - Local Block Storage (up to 8 TB) for expanding a server's data disk;
   - why netcup Storage Space (no S3 API, same provider/account) is not an off-site S3 target and
     how to pair netcup with an external S3 bucket (e.g. Cloudflare R2) for off-site backups.

---

## Functional Requirements

- **FR-6301 (Provider Package):** Add `packages/providers/netcup` (`@opscrew/provider-netcup`) with
  `declaration.json` (`contractVersion: 1`, `id: "netcup"`, `order: 110`, `defaultImage: "Ubuntu 24.04"`,
  `credentials.envPrefixes: ["NETCUP"]`, redaction rules for refresh/bearer tokens, agent policy
  blocking any netcup CLI/config).
- **FR-6302 (SCP REST API v1 Client & OIDC Auth):** Implement typed, injectable-`fetch` client for
  Keycloak OIDC refresh-token exchange (`client_id=scp`, in-memory access token cache with expiry
  skew, automatic redaction of both refresh and access tokens) and SCP v1 endpoints (`servers`,
  `tasks`, `ssh-keys`, `firewall-policies`, `interfaces/{mac}/firewall`, `snapshots`, `imageflavours`,
  `image`, `rdns`).
- **FR-6303 (Hypervisor Firewall Sync & Drift):** Implement `firewalls.sync`, `firewalls.differences`,
  and `firewalls.remove` mapping OpsCrew's `WantedFirewallOutput` cleanly onto netcup's
  `FirewallPolicySave` (`INGRESS` `ACCEPT` rules per protocol/port/CIDR + `EGRESS` allow) and
  interface attachment (`active: true`, `:reapply`). Verify that empty IPv4/IPv6 CIDR sets never
  turn into open-to-world rules (netcup treats empty `sources` as ANY!).
- **FR-6304 (Adopted Server Safety):** Never silently reinstall/format an existing server; refuse
  to adopt a server that is `disabled` or already claimed by another OpsCrew app; enforce full
  hash-bound approval for every mutation and `allowDestroy` + typed confirmation on teardown.
- **FR-6305 (Static Catalog & Pricing):** Provide verified G12.5 x86 VPS, ARM64 VPS, and Root
  Server static catalog (`pricesAsOf: "2026-12-06"`, EUR net excl. VAT, 1M flexible baseline,
  `setupFee: 4.20`, locations `NUE`, `VIE`, `AMS`, `MNZ`, `SIN`, `EU`). **Correction (2026-12-23):**
  `pricesAsOf: "2026-12-23"`, no `setupFee`, and `ipv4Monthly: 0.50` in the extras.
- **FR-6306 (Generated Artifacts & Guide):** Add `docs/guide/netcup.md`, run `pnpm gen:providers`,
  update Alloy masking snapshots if redaction patterns are added, and pass
  `node scripts/provider-fixture-smoke.mjs` and `pnpm check`.
- **FR-6307 (No Secrets Leaked & Refresh-Token Rotation Policy):** Never write OIDC refresh tokens,
  access tokens, or SCP user credentials into plans, Terraform state, logs, audit trails, plaintext
  cache files, or test fixtures (`fakeToken` only). Short-lived access tokens are held in memory
  only. If Keycloak returns a rotated `refresh_token` differing from `NETCUP_SCP_REFRESH_TOKEN`,
  OpsCrew registers the new token with `ProviderRedactor`, uses it in memory for any remaining
  requests in the current run, never writes it to a plaintext cache file, and surfaces a plain
  non-secret notice (`refreshTokenRotated`) instructing the user to update `NETCUP_SCP_REFRESH_TOKEN`
  (or, if R3 confirms netcup enforces rotation on every exchange, refusing headless CI runs until
  an encrypted secret-store write-back path is approved rather than silently failing on the next run).
- **FR-6308 (Approved Server ID Authority & Account-Wide Token Disclosure):** Because SCP OIDC
  tokens reach every server under the SCP login and server nicknames are editable in SCP by anyone
  with that login, the **authoritative server identity is the numeric SCP `serverId` recorded at
  adoption and bound into the hash-approved plan**. Every mutating operation (firewall sync,
  snapshot create/delete/revert, power-off/release at destroy, optional reinstall) MUST target that
  approved `serverId` directly and verify it before mutating; the `opscrew-app:<app>` nickname is
  strictly an advisory hint during discovery/adoption and MUST NEVER be used alone to select a
  mutation target. Both the plan's approval summary and `docs/guide/netcup.md` MUST explicitly
  disclose that `NETCUP_SCP_REFRESH_TOKEN` reaches every server under the SCP login (mirroring ADR
  0042 D5).

---

## Security & Trust Boundaries

- **Account-wide token + mutable nickname boundary (CRITICAL):** Because `NETCUP_SCP_REFRESH_TOKEN`
  has account-wide reach across all servers under the SCP login and nicknames can be renamed or
  duplicated in SCP, no mutation may ever resolve its target solely from `opscrew-app:<app>`. All
  mutations MUST act only on the numeric `serverId` approved by the plan's SHA-256 hash (FR-6308).
- **Firewall empty-source trap (CRITICAL):** In netcup's `FirewallRule`, `sources: []` or `null`
  means **allow from ANY IP** (`0.0.0.0/0` and `::/0`). If `ssh_allowed_cidrs` or
  `http_allowed_cidrs` has zero CIDRs for a family, the netcup connector MUST omit that rule/family
  (never emit `sources: []` for a restricted port!), and unit tests MUST explicitly assert that
  closed SSH (`ssh_allowed_cidrs: []`) emits zero TCP/22 rules.
- **Destructive image setup guard:** `POST /api/v1/servers/{serverId}/image` formats the disk.
  OpsCrew MUST never invoke it automatically during adoption unless explicitly requested and
  approved by plan hash.
- **Token lifecycle & rotation:** Access tokens are held only in memory and registered with
  `ProviderRedactor`; no plaintext token cache file is ever written to disk. Refresh-token rotation
  is explicitly detected, redacted, kept in memory for the current run, and surfaced to the user
  (FR-6307).
- **Shared contract coordination:** Any additive change to `packages/contracts` or
  `packages/providers/registry` for ADR 0029 D14 (portal-ordered server adoption, #217) requires an
  issue and review before merging.
