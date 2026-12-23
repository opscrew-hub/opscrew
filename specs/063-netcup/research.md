# 063 research: netcup cloud server provider

Read 2026-12-06 from official netcup sources only:
- Live SCP REST API v1 OpenAPI specification:
  `https://www.servercontrolpanel.de/scp-core/api/v1/openapi` (OpenAPI version `2026.1204.104211`)
- Live SCP OpenID Connect discovery document:
  `https://www.servercontrolpanel.de/realms/scp/.well-known/openid-configuration`
- Official product and pricing pages (embedded SSR product catalog read 2026-12-06):
  - `https://www.netcup.com/en/server/vps`
  - `https://www.netcup.com/en/server/arm-server`
  - `https://www.netcup.com/en/server/root-server`
  - `https://www.netcup.com/en/server/vps/vps-500-g12.5-iv-24m-eu`
  - `https://www.netcup.com/en/server/local-block-storage`
  - `https://www.netcup.com/en/server/storage-space`
- Official netcup Help Center references: `https://helpcenter.netcup.com/` (SCP REST API, Firewall, Snapshots).

Anything not directly verified against a live authenticated netcup account is marked `(unverified)`
and listed in R3 for the live pass. No netcup account was created and no authenticated API call was
made.

---

## R1. Official netcup facts

### 1. API scope and authentication

**Base URLs** (OpenAPI `servers` and OIDC discovery):
- SCP REST API base: `https://www.servercontrolpanel.de/scp-core` (64 endpoints under `/api/v1/...`,
  plus `/api/ping`)
- OIDC issuer: `https://www.servercontrolpanel.de/realms/scp`
- OIDC token endpoint:
  `https://www.servercontrolpanel.de/realms/scp/protocol/openid-connect/token`
- OIDC device authorization endpoint:
  `https://www.servercontrolpanel.de/realms/scp/protocol/openid-connect/auth/device`
- OIDC userinfo endpoint:
  `https://www.servercontrolpanel.de/realms/scp/protocol/openid-connect/userinfo` (standard OIDC
  endpoint on the Keycloak realm)

**Supported OAuth2 / OIDC grants and scopes** (OIDC discovery):
- Grants include `refresh_token` and `urn:ietf:params:oauth:grant-type:device_code` (with client
  id `scp`).
- Scopes include `openid` and `offline_access`.
- **Two user bases (OpenAPI `securitySchemes.Authorization.description`):**
  > "The netcup customer number originates from the Customer Control Panel (CCP). Server Control
  > Panel (SCP) maintains a separate user base. The CCP customer number is used as the SCP username
  > for authentication. The SCP `userId` is not equal to the CCP customer number; it is a unique
  > internal identifier assigned by SCP."
- **Programmatic authentication for OpsCrew:**
  - The user obtains an OIDC offline refresh token (`offline_access` scope) once via SCP's device
    flow or SCP settings and sets `NETCUP_SCP_REFRESH_TOKEN`.
  - OpsCrew exchanges the refresh token at `POST /realms/scp/protocol/openid-connect/token`
    (`grant_type=refresh_token`, `client_id=scp`) for a short-lived Bearer access token kept in
    memory only, never written to disk.
  - Because `userId` (an `int32` path parameter on `/api/v1/users/{userId}/ssh-keys` and
    `/api/v1/users/{userId}/firewall-policies`) is separate from the CCP customer number, OpsCrew
    resolves it from the OIDC token / `userinfo` response when present and accepts an optional
    `NETCUP_SCP_USER_ID` override if the token does not expose the numeric `userId` claim directly
    (`(unverified)`: exact claim name carrying the numeric SCP `userId` in the access token /
    `userinfo` payload).
  - Scope limitation: SCP OIDC tokens are bound to the SCP user and have no per-server or
    per-project scope. They therefore reach every server under that SCP login (like Contabo and
    Kamatera).

**Critical finding — servers CANNOT be ordered or cancelled through the API:**
- Inspecting all 64 paths in `/scp-core/api/v1/openapi` confirms:
  - **No `POST /api/v1/servers`** (no endpoint orders or creates a new server).
  - **No `DELETE /api/v1/servers/{serverId}`** (no endpoint cancels a server contract).
- Ordering new servers and cancelling contracts happen exclusively in netcup's web store and
  Customer Control Panel (CCP, `https://www.customercontrolpanel.de/`).
- The founder's roadmap decision (2026-12-02) anticipates this exact case:
  > "If only the latter, the user orders the server by hand and OpsCrew adopts it like Contabo's
  > monthly servers."

### 2. What the SCP REST API v1 manages on existing servers

All mutating operations return HTTP `202` with a `TaskInfo` (`uuid`, `state`: `PENDING | RUNNING |
FINISHED | ERROR | WAITING_FOR_CANCEL | CANCELED | ROLLBACK`, `message`, `responseError`), polled
via `GET /api/v1/tasks/{uuid}`.

| Capability | SCP REST API v1 endpoints | Key schema details |
| --- | --- | --- |
| List servers | `GET /api/v1/servers` | Query filters: `name`, `ip`, `firewallPolicyId`, `q`, `limit`, `offset`, `sort`. Returns `ServerListMinimal` (`id`, `name`, `hostname`, `nickname`, `disabled`, `template`). |
| Inspect server | `GET /api/v1/servers/{serverId}?loadServerLiveInfo=true` | Returns `Server` (`id`, `name`, `hostname`, `nickname`, `disabled`, `ipv4Addresses`, `ipv6Addresses`, `site: { id, city }`, `architecture`, `snapshotAllowed`, `snapshotCount`, `exportCount`, `maxCpuCount`, `disksAvailableSpaceInMiB`, `serverLiveInfo` with `state`, `interfaces` (including `mac`, `ipv4Addresses`, `ipv6NetworkPrefixes`, `vlanInterface`), `disks`, `cpuCount`, `maxServerMemoryInMiB`, `backupTime`). |
| Power & metadata | `PATCH /api/v1/servers/{serverId}` | One patch schema per call: `ServerStatePatch` (`ON`, `OFF`, `SUSPENDED` + optional `stateOption`), `ServerNicknamePatch` (`nickname`), `ServerHostnamePatch` (`hostname`), `ServerBackupTimePatch` (`backupTime` RFC 3339 full-time with non-negative UTC offset). |
| OS image setup | `GET /api/v1/servers/{serverId}/imageflavours`, `POST /api/v1/servers/{serverId}/image` | **Destructive** (formats selected disk!). `ServerImageSetup`: `imageFlavourId`, `diskName`, `rootPartitionFullDiskSize`, `hostname`, `sshKeyIds`, `sshPasswordAuthentication: false`, `customScript`, `emailToExecutingUser`. `(unverified)`: exact flavour alias/name for Ubuntu 24.04 and whether `customScript` accepts cloud-config YAML or only a shell script. |
| SSH keys | `GET,POST /api/v1/users/{userId}/ssh-keys`, `DELETE /api/v1/users/{userId}/ssh-keys/{id}` | `SSHKey`: `id`, `name`, `key` (max 4096 chars). |
| Cloud firewall policies | `GET,POST /api/v1/users/{userId}/firewall-policies`, `GET,PUT,DELETE /api/v1/users/{userId}/firewall-policies/{id}` | `FirewallPolicySave`: `name`, `description`, `rules: FirewallRule[]`. Each rule has `direction` (`INGRESS | EGRESS`), `protocol` (`TCP | UDP | ICMP | ICMPv6`), `action` (`ACCEPT | DROP`), `sources` (IPv4/IPv6 addresses or CIDRs; empty/null = any), `destinationPorts` (single port or `start-end` range). |
| Interface firewall attachment | `GET,PUT /api/v1/servers/{serverId}/interfaces/{mac}/firewall`, `POST .../firewall:reapply` | `ServerFirewallSave`: `userPolicies: [{ id }]`, `copiedPolicies: [{ id }]`, `active: true`. Read model `ServerFirewall` exposes `ingressImplicitRule` / `egressImplicitRule` (`ACCEPT_ALL | DROP_ALL`), `consistent`, `active`. When active with a custom policy, netcup's hypervisor firewall drops all unmatched inbound traffic. |
| Snapshots | `GET,POST /api/v1/servers/{serverId}/snapshots`, `POST .../snapshots:dryrun`, `GET,DELETE .../snapshots/{name}`, `POST .../revert`, `POST .../export` | `ServerSnapshotCreate`: `name`, `description`, `diskName`, `onlineSnapshot` (`boolean`; `diskName` required when `onlineSnapshot: false`). Offline snapshots can be exported (`.raw.zst`). |
| Reverse DNS (PTR) | `POST,GET,DELETE /api/v1/rdns/ipv4/{ip}` & `/rdns/ipv6/{ip}` | Native API support for IPv4/IPv6 PTR records (useful for Feature 067 mail/custom-port workflows). |
| Metrics | `GET /api/v1/servers/{serverId}/metrics/{cpu,disk,network,network/packet}` | Read-only live metrics. |

### 3. Billing, contract terms, setup fees and locations

> **Correction (2026-12-23, for release 0.2.18).** The prices, the setup fee and the IPv4 address
> below are wrong or out of date; the catalogue (`packages/providers/netcup/src/static-prices.ts`)
> has the right ones.
>
> - **The "gross" prices are net.** The product pages' own data names them `netPrice` (7.48 for a
>   VPS 500 G12.5 in `EU`, with `price` 8.90 beside it). The total a page shows is EUR 9.50 incl. 19%
>   VAT, which is (7.48 + 0.50) x 1.19. Dividing by 1.19 again made every price about 16% too low:
>   take the "1M Gross" column as the price before VAT, and ignore "1M Net".
> - **The public IPv4 address is not in the plan's price.** It is an option at EUR 0.50 a month
>   before VAT, and OpsCrew needs it.
> - **The 1-month contract has no setup fee any more** (`netSetup_costs: 0` for VPS 500 and RS 1000,
>   in every location), so `offering.billing.setupFee` is `false`.

Verified directly from `netcup.com` SSR product catalog on 2026-12-06 (displayed prices default to
19% German VAT; net prices are `gross / 1.19`, and EU reverse-charge / non-EU customers pay 0% VAT):

- **Billing model:** Prepaid **monthly contracts only** — no hourly billing. Available minimum
  contract periods are **1 month**, **12 months**, or **24 months** (with ~13% discount on 12M and
  ~26% on 24M vs 1M).
- **Setup fee:**
  - **1-month flexible contract:** `€4.20` net (`€5.00` incl. 19% VAT) one-time setup fee (verified
    on `vps-500-g12.5-iv-24m-eu` product detail payload: `|gross(4.2)|`).
  - **12-month / 24-month contracts:** `€0.00` setup fee (`|gross(0)|`).
  - Therefore `offering.billing` is `{ model: "monthly", setupFee: true }` (modeling the 1-month
    flexible term, matching Contabo).
- **Locations (verified codes in G12.5 catalog):**

  | Location code | City / Region | OpsCrew region mapping | Coordinates | Available lines |
  | --- | --- | --- | --- | --- |
  | `NUE` | Nuremberg, Germany | `eu-central` (primary) | `[49.4521, 11.0767]` | VPS x86, VPS ARM64, Root Server |
  | `VIE` | Vienna, Austria | `eu-central` | `[48.2082, 16.3738]` | VPS x86, VPS ARM64, Root Server |
  | `AMS` | Amsterdam, Netherlands | `eu-central`, `eu-north` (nearest, noted) | `[52.3676, 4.9041]` | VPS x86, VPS ARM64 |
  | `MNZ` | Manassas, Virginia, USA | `us-east`, `us-west` (nearest, noted) | `[38.7509, -77.4753]` | VPS x86, VPS ARM64, Root Server |
  | `SIN` | Singapore | `ap-southeast` | `[1.3521, 103.8198]` | VPS x86, Root Server (500–8000) |
  | `EU` | Automatic Europe (netcup picks EU site) | `eu-central` (lowest-cost order option) | `[49.4521, 11.0767]` | VPS x86, VPS ARM64, Root Server |

  *(Note: pinning a named location adds a small monthly surcharge vs `EU` on `netcup.com`; e.g.,
  `VPS 500 G12.5 1M` is `€7.48` gross / `€6.29` net in `EU`, `€8.68` gross / `€7.29` net in
  `NUE`/`VIE`/`MNZ`/`AMS`, and `€16.20` gross / `€13.61` net in `SIN`.)*

- **Representative G12.5 1-month flexible prices (`netcup.com`, 2026-12-06, `NUE` pinned location,
  net excl. 19% VAT = `gross / 1.19` rounded to 2 decimals):**

  | Plan ID | Line | CPU | RAM | Disk | 1M Gross (19% VAT) | 1M Net (excl. VAT) |
  | --- | --- | --- | --- | --- | --- | --- |
  | `vps-500-g12.5` | VPS x86 | 2 shared vCore | 4 GB | 64 GB SSD | €8.68 | €7.29 |
  | `vps-1000-g12.5` | VPS x86 | 4 shared vCore | 8 GB | 128 GB SSD | €15.61 | €13.12 |
  | `vps-2000-g12.5` | VPS x86 | 8 shared vCore | 16 GB | 256 GB SSD | €29.41 | €24.71 |
  | `vps-4000-g12.5` | VPS x86 | 12 shared vCore | 32 GB | 512 GB SSD | €49.91 | €41.94 |
  | `vps-8000-g12.5` | VPS x86 | 16 shared vCore | 64 GB | 1 TB SSD | €74.08 | €62.25 |
  | `vps-500-arm-g12.5` | VPS ARM64 | 2 ARM64 vCore | 4 GB | 64 GB NVMe | €8.68 | €7.29 |
  | `vps-1000-arm-g12.5` | VPS ARM64 | 4 ARM64 vCore | 8 GB | 128 GB NVMe | €15.61 | €13.12 |
  | `vps-2000-arm-g12.5` | VPS ARM64 | 8 ARM64 vCore | 16 GB | 256 GB NVMe | €29.41 | €24.71 |
  | `rs-500-g12.5` | Root Server | 2 dedicated EPYC | 4 GB | 64 GB NVMe | €13.86 | €11.65 |
  | `rs-1000-g12.5` | Root Server | 4 dedicated EPYC | 8 GB | 128 GB NVMe | €23.65 | €19.87 |
  | `rs-2000-g12.5` | Root Server | 8 dedicated EPYC | 16 GB | 256 GB NVMe | €44.73 | €37.59 |
  | `rs-4000-g12.5` | Root Server | 12 dedicated EPYC | 32 GB | 512 GB NVMe | €85.99 | €72.26 |
  | `rs-8000-g12.5` | Root Server | 16 dedicated EPYC | 64 GB | 1 TB NVMe | €164.44 | €138.18 |

- **Traffic:** Included traffic flat rate (throttling thresholds apply on sustained heavy transfers;
  e.g. `VPS 500 G12.5` specifies 2 TB/24h average -> temporary 200 Mbps throttle on G12.5, or 1 TB/mo
  on Lite/entry tiers).
- **Snapshots & backups:**
  - Copy-on-write snapshots are included in every VPS and Root Server plan (`snapshots: { kind: "included" }`),
    stored on netcup's server storage pool and removed when the server contract ends
    (`serverSnapshotsOutliveServer: false`).
  - SCP exposes a `backupTime` field (`ServerBackupTimePatch`), but netcup does not sell an
    API-toggled provider automated off-server backup add-on matching Hetzner/DigitalOcean
    (`providerBackups: false`, `backupsOutliveServer: false`). OpsCrew's own encrypted snapshots
    with off-site object storage cover durable backups.
- **No live resize via API:** Plan upgrades happen through CCP; `offering.resize: false`.
- **Implications for `destroy` and scaling copies:**
  - **`destroy`:** SCP cannot cancel the contract. After hash-bound approval + typed resource-name
    confirmation (and optional snapshot), OpsCrew removes the SCP firewall policy and deploy SSH
    key, clears the OpsCrew nickname tag, shuts the server down (`PATCH /servers/{id}` -> `OFF`),
    removes the server from OpenTofu state, and instructs the user to cancel the contract in CCP
    before the notice deadline (`removal: { kind: "cancel-at-term-end", minimumTermMonths: 1 }`).
  - **Scaling copies:** Only **pre-ordered kept copies** (ordered in CCP by the user and adopted
    into the plan) are supported. On-demand cloud autoscaling (`poolMode: "on-demand"`, ADR 0042 v2)
    is **not supported** because netcup has monthly contracts, a 1M setup fee, and no server
    create/delete API (`controllerToken` is intentionally omitted).

### 4. Terraform / OpenTofu provider status

- **No official netcup Terraform/OpenTofu provider exists.**
- Community providers exist on the Terraform Registry (`rixlhq/netcup`, `hornc-greedy/netcup`,
  `IbiliAze/netcup`), wrapping the SCP REST API and CloudDNS. None of them can create or cancel a
  server because the SCP API does not expose those endpoints.
- Relying on a small unverified third-party Go binary in every user's `tofu init` introduces
  unnecessary supply-chain risk when OpsCrew's own typed TypeScript connector already talks directly
  to the official SCP REST API (just like ADR 0029 D8 `connectorFirewall` and D10 `connectorRemoval`
  for Contabo).

### 5. Netcup storage options (founder's 2026-12-02 question)

Verified from `https://www.netcup.com/en/server/local-block-storage` and
`https://www.netcup.com/en/server/storage-space`:

1. **Local Block Storage:**
   - Extra block volume attached directly to an existing VPS (x86/ARM64 G12.5) or Root Server (G9+),
     up to **8 TB** (2–4 TB on selected older/Lite plans), billed flexibly with no fixed term from
     ~`€0.01`–`€0.014/GB/month` (~`€10`–`€14/TB/month`), any Linux filesystem (`ext4`/`xfs`).
   - **Fit:** Strong fit as a **large data disk on an app or database server** (ordered in CCP,
     mounted via `/etc/fstab` with `nofail` for large databases or uploads). **Not** an off-site
     backup or state destination because it is tied to the same server/host.
2. **Storage Space (network storage):**
   - Separate cluster storage booked per server in CCP (`1 TB` to `10 TB` tiers, `€0` setup fee,
     base tariffs from `€5.11`–`€15.32/mo` net plus per-GB consumption from `€0.020/GB` net),
     reached via IP activation (NFS/network share — **no S3-compatible object API**).
   - **Fit:** Cannot plug directly into OpsCrew's existing S3 off-site backup/OpenTofu-state backend
     without building a separate non-S3 (NFS/SFTP) storage driver, and it lives in the same netcup
     account/datacenter. For true off-site encrypted snapshots and state, an external S3-compatible
     bucket (such as Cloudflare R2) remains the right default. Supporting netcup Storage Space via
     an SFTP/NFS off-site backend is cleanly deferred as a separate follow-up if users ask.
3. **High-capacity Root Servers / VPS + Local Block Storage:**
   - Root Servers scale up to 2 TB built-in NVMe (plus up to 8 TB Local Block Storage) and work
     immediately as an adopted database or storage server in multi-server OpsCrew plans.

---

## R2. Architectural decision for 063

### Portal-ordered server adoption behind ADR 0029

Because netcup has **no server-order API** and **no official Terraform provider**, there are two
possible ways to wire `packages/providers/netcup`:

1. **Option A — Connector-backed adoption with `terraform_data` (Recommended, ADR 0029 D14):**
   - The vendored `netcup-vps` OpenTofu module uses only OpenTofu's built-in `terraform_data`
     resources (zero unverified third-party provider binaries; zero external binary download on
     `tofu init`):
     - `terraform_data.server` records the adopted SCP `server_id`, `location`, `server_type`,
       `app_tag`, `ssh_public_key`, and optional `reinstall_image` flag (default `false` — never
       formats an existing server unless explicitly requested).
     - `terraform_data.firewall` records `wanted_firewall` (`connectorFirewall: true`, ADR 0029 D8).
   - After hash-bound plan approval, OpsCrew's audited TypeScript `@opscrew/provider-netcup`
     connector:
     1. Verifies the target `serverId` exists in SCP, is not disabled, and is not claimed by another
        OpsCrew app.
     2. Syncs the deploy SSH key via `/api/v1/users/{userId}/ssh-keys`.
     3. Syncs and activates the hypervisor firewall policy via
        `/api/v1/users/{userId}/firewall-policies` +
        `/api/v1/servers/{serverId}/interfaces/{mac}/firewall` (`active: true`).
     4. Optionally runs `POST /api/v1/servers/{serverId}/image` (Ubuntu 24.04 + deploy SSH key +
        `sshPasswordAuthentication: false` + first-boot hardening script) **only** when the user
        explicitly opts in to a clean reinstall on a fresh server and approves the destructive
        warning; otherwise configures the server in place without wiping its disk.
     5. Sets the server's SCP nickname to include `opscrew-app:<app>` (so `findAppServers` locates
        all adopted servers deterministically).
   - On `opscrew destroy`, after hash-bound approval + typed name confirmation (`connectorRemoval: true`,
     ADR 0029 D10), the connector removes the OpsCrew firewall policy and deploy key, clears the
     OpsCrew nickname marker, powers the server `OFF` via `PATCH /api/v1/servers/{serverId}`, and
     prints the CCP cancellation reminder.
   - **Shared contract impact (minimal, additive):** Requires a small additive ADR 0029 D14 seam
     for `adoptedServer` / `connectorServerAdoption` (plus allowing built-in-only `terraform_data`
     modules with no third-party `required_providers` entry, or an explicit `builtin` provider
     marker) so `provision` can prompt/resolve an existing SCP server ID before planning and hand
     the adopted server descriptor to the connector after approval. Per `AGENTS.md`, this shared
     contract amendment is proposed in a dedicated issue before modifying `packages/contracts` or
     `packages/providers/registry`.

2. **Option B — Community Terraform provider (`rixlhq/netcup`) with `import` blocks:**
   - Still cannot create or destroy servers (would still require portal ordering and a server-ID
     adoption prompt in core!).
   - Adds a third-party unverified Go provider binary as a runtime dependency of every netcup user.
   - Still cannot solve `destroy` cancellation or avoid core adoption wiring.

**Decision:** **Option A (ADR 0029 D14)** — strictly safer, zero third-party provider binary
dependency, full hash-bound plan coverage via `terraform_data` + SecOps firewall/SSH validation,
and reuses the exact D8 (`connectorFirewall`) and D10 (`connectorRemoval`) patterns already proven
by Contabo.

---

## R3. Open items for the live pass (unverified without a netcup account)

1. Exact OIDC JWT / `/userinfo` claim carrying the numeric SCP `userId` (fallback: `NETCUP_SCP_USER_ID`).
2. Whether `POST /realms/scp/protocol/openid-connect/token` with `grant_type=refresh_token` rotates
   the offline refresh token or leaves the original offline token reusable.
3. Exact `imageFlavour` name/alias for Ubuntu 24.04 LTS from `GET /api/v1/servers/{serverId}/imageflavours`.
4. Whether `ServerImageSetup.customScript` runs as a POSIX/bash shell script or cloud-init YAML,
   and whether `cloudinitAttached` is active on Ubuntu 24.04 installs.
5. Exact SCP error wording when a server is busy (task already running), disabled, or out of
   snapshot slots.
6. Confirming that updating a `FirewallPolicy` via `PUT /api/v1/users/{userId}/firewall-policies/{id}`
   triggers `consistent: false` until `POST /api/v1/servers/{serverId}/interfaces/{mac}/firewall:reapply`
   is called (and verifying reapply behavior across server reboots).
