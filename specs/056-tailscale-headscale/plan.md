# Implementation Plan: Tailscale and Headscale Private Mesh Network (Feature 056)

**Issue:** `#82` | **Zero new dependencies.**

## Scope Split (Approved by Core Lead)

- **PR 1 (this PR):**
  - Standalone mesh-only mode (`plan.network.mesh` without WireGuard `range`/`members`/`wireguard_port` or WireGuard host plans), plus additive mesh mode beside an existing WireGuard network.
  - Recording each joined server's private tailnet IPv4 (and optional MagicDNS name) in `plan.network.mesh.nodes`, so OpsCrew reaches servers (`privateReach`) and publishes private services (Portainer, extra-server databases, monitoring stack) on their tailnet addresses.
  - Host-side `network-filter` on `tailscale0` in mesh-only mode (same `DOCKER-USER` chain pattern as 018's `wg0` filter: lets only the app's own mesh nodes reach server-to-server ports and only OpsCrew-recorded devices reach operator ports), plus a Docker systemd drop-in (`/etc/systemd/system/docker.service.d/opscrew-tailscale.conf`) ordering Docker after `tailscaled` and waiting for `tailscale0`'s IPv4 address across reboots.
  - `opscrew secure --close-public-ssh` / `--open-public-ssh` on mesh-only apps (verifies this computer is connected to the tailnet, keeps SSH on `tailscale0`, connects over the tailnet address; in mixed mode WireGuard remains required), and refusing `opscrew vpn mesh --remove` while public SSH is closed or while extra servers / privately published services depend on the mesh as their only private network.
  - Merging, validating, and writing least-privilege ACLs (and removing OpsCrew's managed section on `--remove`):
    - **Tailscale:** Policy API v2 via OAuth client credentials scoped solely to `policy_file` (`GET /acl` + `ETag`, non-destructive HuJSON-aware merge preserving user rules and legacy `"ACLs"`/`"TagOwners"` casing, refusing conflicting user rules/owners, diffing against raw existing policy text, `POST /acl/validate`, SHA-256 hash-approved diff, `POST /acl` with `If-Match`).
    - **Headscale:** Explicit `groups["group:opscrew-admins"]` (never `autogroup:admin`), warning explicitly when writing the first policy to an empty allow-all Headscale, validated with `headscale policy check --file` and applied via `headscale policy set --file` or policy file + reload inside the hash-approved `tailscale-mesh` host step (normalizing trailing newlines on `headscale policy get` hash verify).
  - Read-only `tailscale` host inspection (`tailscale status --json --peers=false` + `tailscale debug prefs`) and `tailscale-mesh` drift detection (including detecting a server that left the mesh).
  - Pinned Headscale `v0.29.8` config/compose rendering and user documentation for running Headscale until PR 2 lands.
- **PR 2 (`T5609`, self-hosted Headscale coordinator add-on):**
  - Deploying and managing a hardened Headscale `v0.29.8` coordinator on the app's cloud or own server behind OpsCrew's edge proxy (`caddy`, `nginx`, or `openlitespeed`, sharing `renderAddonProxySite` with Gitea).
  - File-mode ACL policy (`config/policy.hujson`, seeded once from `initialPolicyJson` and reloaded via `SIGHUP`, never overwritten on re-enable or deleted on `--keep-data`).
  - Pinned version tracking in `opscrew/plan.yaml` (`plan.headscale.version`) and on the server (`$DIR/.version`, mode `0600`), with sequential minor-version enforcement in `@opscrew/plan-schema` (`checkHeadscaleUpgrade`) and on-host (`HEADSCALE_UPGRADE_GUARD_SH`).
  - Fail-closed pre-upgrade SQLite backup (`0600` under `$DIR/backups/`): stops Headscale to flush WAL, requires non-empty container id and non-empty `docker cp` of `db.sqlite`, and restarts the previous version + aborts if backup fails.
  - `--keep-data` teardown removes only `compose.yaml`, `config/config.yaml`, and `.owner`, leaving `backups/`, `config/policy.hujson`, `.version`, and the Docker volume intact so re-enabling keeps user ACLs and the downgrade/skip guard; `--delete-data` requires `allowDestroy` + typed hostname confirmation.
  - Refuses Cloudflare proxy (`dns.proxied: true`), Cloudflare Tunnel (`target.access: "tunnel"`), and `baseDomain` equal to or a parent of `hostname` in `checkHeadscale` (`@opscrew/plan-schema`).
  - Integrates with `shares/first-app.ts` hostname checks, `destroy/own.ts` and `destroy/run.ts` data-loss warnings, SecOps Headscale policies, CLI (`opscrew addon enable/disable headscale`), and MCP (`opscrew_addon_enable` / `opscrew_addon_disable` / `opscrew_addon_status`).

## Package-by-Package Changes

1. **`@opscrew/core` (`packages/core/src/mesh.ts`, `redact.ts`, `testing/fake-secrets.ts`):**
   - Single source of truth for `TAILSCALE_INTERFACE = "tailscale0"`, `MeshTagSchema`, and `MeshControlUrlSchema` (HTTPS only, refuses embedded credentials).
   - Redact both Tailscale (`tskey-*`) and Headscale (`hskey-*`) keys in `TOKEN_PATTERNS["tailscale-key"]`, and provide `fakeSecret("tailscale-key")` and `fakeSecret("headscale-key")` in `@opscrew/core/testing`.
2. **`@opscrew/plan-schema` (`packages/plan-schema/src/placement.ts`, `index.ts`, `schemas/plan.schema.json`):**
   - Re-export `TAILSCALE_INTERFACE`, `MeshTagSchema`, and `MeshControlUrlSchema` from `@opscrew/core`.
   - Allow mesh-only `NetworkSchema` (`range` optional, `members` default `[]`, `mesh.nodes` holding each joined server's private tailnet IPv4 and optional MagicDNS name; no unused `tailnet` or `version` fields).
   - Export `isMeshOnlyNetwork`, `networkMemberAddress`, and `networkSshInterface(network, member?)`.
   - Regenerate `schemas/plan.schema.json`.
3. **`@opscrew/iac-templates` (`packages/iac-templates/src/mesh/`, `runtime/network.ts`, `runbook/network.ts`):**
   - Pin `HEADSCALE_PINNED_VERSION = "v0.29.8"` and `HEADSCALE_IMAGE = "ghcr.io/juanfont/headscale:v0.29.8"`.
   - `buildMeshAclPolicy` / `renderMeshAclPolicy`: Tailscale uses `autogroup:admin`; Headscale uses explicit `groups["group:opscrew-admins"]` and never emits `autogroup:admin`.
   - `stripHujson`, `mergeMeshAclPolicy`, and `removeMeshAclPolicy`: preserves all user rules/sections and legacy `"ACLs"`/`"TagOwners"` casing, refuses conflicting user rules/owners, diffs against raw existing policy text so comment removal is visible in approvals, flags empty Headscale allow-all transitions, and cleanly removes OpsCrew's section on `--remove`.
   - Update `privateAddress` to resolve WireGuard members or mesh tailnet addresses (`networkMemberAddress`), and update `runbook/network.ts` for mesh-only mode.
4. **`@opscrew/connector-ssh-host` (`packages/connectors/ssh-host/src/tailscale.ts`, `network-filter.ts`, `facts.ts`, `inspect.ts`, `plan.ts`, `steps.ts`, `public-ssh.ts`):**
   - Reuse `TAILSCALE_INTERFACE`, `MeshTagSchema`, and `MeshControlUrlSchema` from `@opscrew/core`.
   - Allow `tailscale0` in `network-filter` (`FilterInterfaceSchema` + `planMeshNetworkFilter`), and install/remove `/etc/systemd/system/docker.service.d/opscrew-tailscale.conf` ordering Docker after `tailscaled` and waiting for `tailscale0` IPv4 on boot.
   - Check join state using `tailscale status --json --peers=false` + `tailscale debug prefs` verifying `BackendState == "Running"`, `Self.HostName`, `Self.Tags`, and `ControlURL`.
   - Fix removal UFW check to match `ufw status` (`<port>/tcp on tailscale0`) and `ufw show added`.
   - Support validated Headscale CLI policy apply/removal (`headscale policy check --file` + `headscale policy set --file` / reload, with trailing-newline normalization on `headscale policy get` verification) inside the `tailscale-mesh` host step, plus read-only `readHeadscalePolicy` and `TAILSCALE_INSPECT_SNIPPET`.
5. **`@opscrew/agents` (`network/tailscale-api.ts`, `network/steps.ts`, `network/host-plans.ts`, `network/apply.ts`, `vpn/mesh.ts`, `secure/public-ssh.ts`, `shared/server-address.ts`, `status/network.ts`, `drift/host.ts`, `drift/servers.ts`, `provision/*`):**
   - Mesh-only `vpnMesh` (no WireGuard allocation/keys; `provision`/`applyNetworkPlans` installs `network-filter` on `tailscale0` with zero WireGuard steps), reusable non-ephemeral tagged auth key guidance, tailnet node recording, Tailscale Policy API v2 merge/validate/write/remove, Headscale CLI policy apply/remove with empty-Headscale allow-all warning, and refused `--remove` while public SSH is closed or while extra servers / privately published services depend on the mesh as their only private network.
   - Mesh-only `secure --close-public-ssh` / `--open-public-ssh`, `privateReach`, `networkStatusLines` (no WireGuard range in mesh-only mode), and `tailscale-mesh` drift details.
6. **`opscrew` CLI (`packages/cli/src/commands/vpn.ts`) & Docs (`docs/guide/private-network.md`):**
   - Fix `--plan-only` help, align `--operator-tag` to `-operator`, add `--apply-policy` and `--admin-user`, support `--approve <hash>` for Tailscale ACL policy updates, and update user docs to `v0.29.8`, reusable non-ephemeral tagged keys, host-side `tailscale0` filter, Docker reboot drop-in, mixed-mode SSH rules, and `--remove` cleanup.
