# Research: Tailscale and Headscale Private Mesh Network (Feature 056)

**Date:** 2026-12-03 | **Issue:** `#82` | **Scope:** Official-source research for adding Tailscale and self-hosted Headscale as opt-in private mesh network backends beside (and as a real alternative to) Feature `018` plain WireGuard.
**Honesty rule:** All technical facts are sourced from official Tailscale and Headscale documentation checked on **2026-12-03**. Items requiring live verification on real tailnets or mobile devices are explicitly marked **unverified**.

---

## R1. Tailscale: Auth Keys, Tags, Policy API v2, and Personal Plan Notice

### Auth keys & non-interactive server enrollment
- Tailscale auth keys (`tskey-auth-...`) allow headless Linux servers to join a tailnet non-interactively via `tailscale up`.
- **Safe secret delivery (`--auth-key=file:...`):** Tailscale CLI accepts `--auth-key=file:/path/to/key` so the auth key never appears in process arguments (`ps aux`), shell history, cloud-init user data, or Terraform state. OpsCrew delivers the auth key strictly over SSH stdin into a `0600` ephemeral file `/run/opscrew-tailscale.key`, passes `--auth-key=file:/run/opscrew-tailscale.key`, and removes the file immediately on exit (`trap cleanup_temp EXIT INT TERM`).
- **Key type required for OpsCrew servers:** Servers must use a **reusable, pre-authorised, non-ephemeral, tagged** auth key with a short expiry (maximum expiry is **90 days**):
  - **Reusable:** a single-use key fails on the second server in a multi-server app (`app` + `data`, etc.).
  - **Non-ephemeral:** ephemeral nodes are automatically removed from the tailnet when they go offline or reboot, which would break production connectivity.
  - **Pre-authorised & tagged:** pre-tagged auth keys (`--advertise-tags=tag:opscrew-<app>`) give the server a non-human service identity and require no manual device approval.

### Tags & ACL policy (`tagOwners`, `acls`)
- **ACL tags** (`tag:<name>`, e.g. `tag:opscrew-shop`) act as non-human service identities for servers and are available on **all Tailscale plans** (including Personal).
- Tags must be declared under `tagOwners` in the tailnet policy file before a node can advertise them.
- Least-privilege policy for an OpsCrew app restricts:
  - inter-server traffic to the app's server tag (`tag:opscrew-<app>`) on enabled self-hosted service ports published on each server's tailnet address;
  - operator traffic (`tag:opscrew-<app>-operator` or `autogroup:admin`) to SSH (`sshPort`, default `22`) and enabled private dashboards (Portainer `9443`, Beszel `8090`, Grafana `3000`) published on the app server's tailnet address, plus database/cache ports only when explicitly granted.

### Tailscale Policy API v2 (OAuth `policy_file` scope)
- **OAuth token exchange:** `POST https://api.tailscale.com/api/v2/oauth/token` (`Content-Type: application/x-www-form-urlencoded`, body `grant_type=client_credentials&client_id=...&client_secret=...`). OpsCrew uses an OAuth client granted **only the `policy_file` scope** (never `all:write` or `auth_keys`), and registers both the client secret and issued access token with the redactor immediately.
- **Read current policy:** `GET https://api.tailscale.com/api/v2/tailnet/{tailnet}/acl` (`tailnet = "-"` targets the OAuth client's own tailnet). Returns the HuJSON/JSON policy and an `ETag` response header.
- **Validate without writing:** `POST https://api.tailscale.com/api/v2/tailnet/{tailnet}/acl/validate` checks syntax and semantics before OpsCrew asks the user to approve the diff.
- **Optimistic-lock write:** `POST https://api.tailscale.com/api/v2/tailnet/{tailnet}/acl` with `If-Match: <ETag>`. Returns `412 Precondition Failed` if the tailnet policy changed concurrently, preventing OpsCrew from overwriting another operator's edit.
- **Merge discipline:** OpsCrew parses HuJSON (stripping comments and trailing commas), updates only its own `tagOwners` entries and managed ACL rules for the app's server tags, and preserves all other user rules, groups, hosts, grants, SSH rules, and tests.

### Personal plan non-commercial notice
- Tailscale's free **Personal** plan is for **personal, non-commercial use only**. Commercial deployments require a paid Tailscale plan or self-hosted Headscale. OpsCrew surfaces this notice whenever a user configures or reads documentation for Tailscale.

### `tailscale status --json`
- Returns machine-readable daemon & peer state:
  - `BackendState`: `"Running"` when connected (`"NeedsLogin"`, `"Stopped"`, etc. otherwise);
  - `Self`: `{ HostName, DNSName, TailscaleIPs, Online, Tags? }`;
  - `Peer`: map of peers `{ HostName, DNSName, TailscaleIPs, Online, LastHandshake, Tags? }` (`"0001-01-01T00:00:00Z"` indicates no WireGuard handshake yet).

### Citations (R1)
- Tailscale Docs — Auth keys: https://tailscale.com/kb/1085/auth-keys (checked 2026-12-03)
- Tailscale Docs — Tags (`tagOwners`, `--advertise-tags`): https://tailscale.com/kb/1068/tags (checked 2026-12-03)
- Tailscale Docs — CLI `tailscale up` (`--auth-key=file:`, `--login-server`): https://tailscale.com/kb/1241/tailscale-up (checked 2026-12-03)
- Tailscale Docs — Access controls (ACLs & Grants): https://tailscale.com/kb/1018/acls (checked 2026-12-03)
- Tailscale Docs — OAuth clients (`policy_file` scope): https://tailscale.com/kb/1215/oauth-clients (checked 2026-12-03)
- Tailscale API v2 — Policy file (`GET/POST /acl`, `POST /acl/validate`, `ETag`/`If-Match`): https://tailscale.com/api (checked 2026-12-03)
- Tailscale Pricing & Terms (Personal plan non-commercial terms): https://tailscale.com/pricing (checked 2026-12-03)

---

## R2. Self-Hosted Headscale (BSD-3-Clause)

### License, version pinning (`v0.29.8`), and sequential upgrade policy
- **License:** **BSD-3-Clause** (`juanfont/headscale`), zero Tailscale account required.
- **Latest stable pinned release:** **`v0.29.8`** (released **2026-11-26**, image `ghcr.io/juanfont/headscale:v0.29.8`).
- **Sequential minor-version upgrade discipline:** Headscale does **not** support skipping minor versions during upgrades (e.g., `0.26 -> 0.27 -> 0.28 -> 0.29` must be performed one minor version at a time). Before every upgrade: back up the SQLite/PostgreSQL database, validate configuration via `headscale configtest` / `headscale check config` and policy via `headscale policy check --file <path>` (`cmd/headscale/cli/policy.go`), and never pin `:latest`.

### ACL / Policy support and the autogroup gap (Headscale vs Tailscale)
- Official policy reference moved to `https://headscale.net/stable/ref/policy/` (the older `/stable/ref/acls/` URL redirects there).
- Headscale supports HuJSON policy files in either **file mode** (`policy.mode: file`, `policy.path: /etc/headscale/policy.hujson`, reloaded via `systemctl reload headscale` / `SIGHUP`) or **database mode** (`policy.mode: database`, read via `headscale policy get` and updated via `headscale policy set --file <path>`).
- **Critical autogroup limitation compared to Tailscale:** Headscale supports ONLY six autogroups:
  - `autogroup:internet`
  - `autogroup:member`
  - `autogroup:tagged`
  - `autogroup:self`
  - `autogroup:nonroot`
  - `autogroup:danger-all`
- Headscale does **NOT** support Tailscale's `autogroup:admin`, `autogroup:owner`, `autogroup:network-admin`, `autogroup:it-admin`, `autogroup:billing-admin`, `autogroup:auditor`, or `autogroup:shared`. A policy referencing `autogroup:admin` fails validation and will not load on Headscale.
- **OpsCrew's fix:** For Headscale, OpsCrew **never** emits `autogroup:admin`. Instead, it defines an explicit `groups` block (`group:opscrew-admins`, defaulting to `["admin@"]` or `--admin-user` values) and assigns `tagOwners` and default operator rules to `group:opscrew-admins`.
- **Policy validation and apply via CLI:** `headscale policy check --file <path>` validates policy syntax and semantics before applying via `headscale policy set --file <path>` (database mode) or writing `policy.hujson` + reload (file mode). `headscale policy get` appends a trailing newline, so hash verification normalizes trailing newlines before hashing.
- An empty `{}` or missing policy file defaults to **Allow All**; an explicit policy is required for least-privilege isolation.

### Pre-auth keys (`hskey-auth-...`) & server join
- Starting with Headscale v0.28+, pre-auth keys use the structured `hskey-auth-<prefix>-<secret>` format (masked automatically by OpsCrew's redactor).
- Operators mint a **reusable, non-ephemeral** tagged pre-auth key on their Headscale server:
  ```bash
  headscale preauthkeys create --user <user> --reusable --expiration 1h --tags tag:opscrew-<app>
  ```
- Servers join with the exact same `tailscale` Linux client plus `--login-server=<https://headscale-url>`:
  ```bash
  tailscale up --login-server=https://hs.example.com --auth-key=file:/run/opscrew-tailscale.key --advertise-tags=tag:opscrew-<app> --accept-dns=false
  ```

### Official Tailscale desktop & mobile clients with custom login servers
- **Linux / macOS / Windows CLI:** `tailscale up --login-server=https://<headscale-host>` (macOS/Windows GUI also accept custom control servers via Accounts -> Add Account -> Alternate server).
- **Android (official Tailscale app):** Open app -> Settings / menu -> **Use an alternate server** -> enter `https://<headscale-host>`.
- **iOS (official Tailscale app):** Settings -> **Alternate Coordination Server** -> enter `https://<headscale-host>`. Exact iOS UI menu label across the latest App Store release is **unverified** live and noted in docs.

### Citations (R2)
- Headscale Releases (`v0.29.8`, 2026-11-26, BSD-3-Clause): https://github.com/juanfont/headscale/releases (checked 2026-12-03)
- Headscale Docs — Upgrading (sequential minor-version requirement): https://headscale.net/stable/setup/upgrade/ (checked 2026-12-03)
- Headscale Docs — Policy reference (`autogroup` list, `headscale policy check --file`, `policy get/set`): https://headscale.net/stable/ref/policy/ (checked 2026-12-03)
- Headscale Docs — Running Headscale in a container (`ghcr.io/juanfont/headscale`): https://headscale.net/stable/setup/install/container/ (checked 2026-12-03)
- Headscale Docs — Connecting Android & iOS clients: https://headscale.net/stable/usage/connect/android/ and https://headscale.net/stable/usage/connect/ios/ (checked 2026-12-03)

---

## R3. Self-Hosted Headscale Coordinator Add-On (PR 2 / T5609, checked 2026-12-06)

### Official GHCR OCI image manifest & distroless runtime (`v0.29.8`)
- **Multi-arch OCI index (`linux/amd64`, `linux/arm64`):** `ghcr.io/juanfont/headscale:v0.29.8@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0` (read directly from GHCR OCI v2 manifest API on 2026-12-06).
- **Distroless `ko` image:** `Entrypoint: ["/ko-app/headscale"]`, `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/ko-app`, no `/bin/sh`, `curl`, or `wget` inside the container.
- **Native container healthcheck:** `["CMD", "headscale", "health"]` executes `/ko-app/headscale health` directly without a shell and works with `docker compose up -d --wait`.
- **SQLite WAL & `v0.29.8` `config-example.yaml`:** Official `v0.29.8` enables `database.sqlite.write_ahead_log: true` and `wal_autocheckpoint: 1000`, `prefixes.allocation: sequential`, `derp.server.enabled: false` with Tailscale's public DERP map (`https://controlplane.tailscale.com/derpmap/default`), `trusted_proxies` for RFC1918/loopback reverse proxies, `tls_cert_path: ""` / `tls_key_path: ""` when TLS is terminated by the edge proxy, `unix_socket: /var/run/headscale/headscale.sock`, `logtail.enabled: false`, and `auto_update.enabled: false`.
- **Directory bind-mount for atomic policy reloads:** Mounting `./config:/etc/headscale:ro` (holding `config.yaml` and `policy.hujson`) avoids Docker's stale-inode bug when atomically renaming `policy.hujson` on the host, enabling live `SIGHUP` reloads (`docker compose -p opscrew-headscale kill -s HUP headscale`) after `docker compose -p opscrew-headscale exec -T headscale headscale policy check --file ...`.
- **Pre-upgrade SQLite backup on distroless containers:** Stopping the `headscale` container flushes SQLite WAL cleanly, and `docker cp <cid>:/var/lib/headscale/db.sqlite <backup>` extracts a `0600` backup working identically as both `root` and `deploy` without pulling an auxiliary container image.

### Citations (R3)
- Headscale `v0.29.8` official `config-example.yaml`: https://raw.githubusercontent.com/juanfont/headscale/v0.29.8/config-example.yaml (checked 2026-12-06)
- GHCR OCI manifest index for `ghcr.io/juanfont/headscale:v0.29.8`: `https://ghcr.io/v2/juanfont/headscale/manifests/v0.29.8` (checked 2026-12-06)
- Headscale Docs — Running behind a reverse proxy & container healthchecks: https://headscale.net/stable/ref/reverse-proxy/ and https://headscale.net/stable/setup/install/container/ (checked 2026-12-06)
