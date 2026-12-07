# Deploy to netcup

OpsCrew can adopt and manage your app's server at [netcup](https://www.netcup.com/), on your own
account, alongside [the other cloud providers](index.md#where-your-app-runs). You get the same
result: a hardened server behind netcup's hypervisor firewall, the app deployed from
[GitHub](https://github.com/) with TLS, health checks and rollback, snapshots, and the `verify`,
`secure` and `drift` checks.

**What OpsCrew reaches:** `www.servercontrolpanel.de` (SCP REST API v1 and Keycloak OIDC token
exchange): servers, SSH keys, hypervisor firewalls, snapshots and power state. Prices come from a
dated list, since netcup has no public price API.

## When to choose netcup

- **Strong European price/performance (G12.5):** x86 VPS, ARM64 VPS and dedicated-vCore Root
  Servers in Nuremberg, Vienna, Amsterdam, Manassas (US East) and Singapore.
- **Portal-ordered, API-managed (ADR 0029 D14):** netcup has no API to order new servers or cancel
  billing contracts. You order the server once in netcup's Customer Control Panel (CCP), and
  OpsCrew adopts that exact server ID through the Server Control Panel (SCP) REST API to manage its
  deploy key, hypervisor firewall, snapshots and lifecycle.
- **Monthly contracts:** 1-month flexible contracts carry a one-time setup fee (€4.20 net / €5.00
  incl. 19% German VAT); 12-month and 24-month contracts have €0 setup fee. Prices are shown in EUR
  before VAT.
- **Copy-on-write snapshots included:** every netcup server plan includes copy-on-write snapshots
  managed via SCP (see [Snapshots and storage](#snapshots-and-storage)).

Choose one of [the hourly cloud providers](index.md#where-your-app-runs) instead when you want
OpsCrew to create and delete servers automatically by the hour via API without a portal order step.

## The credentials

netcup's Server Control Panel (SCP) authenticates via Keycloak OIDC offline refresh tokens
(`client_id=scp`, `scope=openid offline_access`):

| Variable | Required | Value |
|---|---|---|
| `NETCUP_SCP_REFRESH_TOKEN` | Yes | OIDC offline refresh token for `www.servercontrolpanel.de` |
| `NETCUP_SCP_USER_ID` | Optional | Numeric SCP user ID (only needed if your OIDC token does not carry a numeric `userId` claim) |

```bash
export NETCUP_SCP_REFRESH_TOKEN=…
```

- **Account-wide reach:** netcup SCP OIDC tokens are not scoped per server — a token can read and
  modify every server on your netcup account. Keep `NETCUP_SCP_REFRESH_TOKEN` strictly on the
  machine where OpsCrew runs; never copy it to servers, GitHub Actions, or your repository.
- **No plaintext token cache on disk:** OpsCrew exchanges the refresh token for short-lived access
  tokens in memory only, masks both refresh and access tokens in every log, error, audit entry and
  report, and never writes or prints tokens. If your netcup login rotates refresh tokens on use,
  OpsCrew reuses the rotated token only in memory for the current run and warns during credential
  verification (`opscrew init` / `verifyCredentials`) that later runs with the old
  `NETCUP_SCP_REFRESH_TOKEN` will fail — issue a non-rotating offline refresh token
  (`client_id=scp`, `scope=openid offline_access`) in SCP so repeated runs keep working.
- **Keep it out of your app:** `npx opscrew scan` warns if any `NETCUP_*` credential appears in
  your app's files or environment.

## Step by step

1. **Order your server in CCP:** order a G12.5 VPS or Root Server (Ubuntu 24.04) in netcup's
   [Customer Control Panel](https://www.customercontrolpanel.de/) in your chosen location (`NUE`,
   `VIE`, `AMS`, `MNZ`, `SIN`, or `EU`). Note its numeric server ID in the
   [Server Control Panel](https://www.servercontrolpanel.de/).
2. **`npx opscrew interview`:** choose **netcup**. In scripts, put `provider: netcup` in your
   answers file.
3. **`npx opscrew design`:** compares netcup's G12.5 plans with their net EUR monthly price, the
   date of the price list (`2026-12-06`), and the one-month setup fee.
4. **`npx opscrew adapt`:** prepares the app for container deployment, as on any other provider.
5. **`npx opscrew provision`:** shows the exact plan and — only after you approve its SHA-256 hash:
   - adopts the approved numeric server ID via SCP (registering your deploy SSH key and setting
     nickname `opscrew-app:<app>`; OpsCrew **never** wipes or reinstalls an existing server unless
     you explicitly opt in);
   - records the server and desired firewall rules in built-in `terraform_data` state (no
     third-party Terraform provider binary required);
   - applies the netcup hypervisor firewall through SCP (`:reapply` on all non-VLAN interfaces) so
     only your allowed SSH networks, web ports (80/443 when serving the web), ICMP and optional
     WireGuard port are reachable.
6. **`npx opscrew verify`, `npx opscrew secure` and `npx opscrew drift`:** check the running app,
   the live host hardening and the live netcup hypervisor firewall against your approved plan.

## Plans, locations and prices

Prices come from `netcup.com` read on **2026-12-06**, converted from 19% German VAT gross to net
EUR (excl. VAT) for 1-month flexible contracts (€4.20 net setup fee):

| Plan | Line | vCPU | RAM | Disk | `EU` (EUR/mo) | `NUE`/`VIE`/`AMS`/`MNZ` | `SIN` |
|---|---|---|---|---|---|---|---|
| `vps-500-g12.5` | VPS x86 | 2 shared | 4 GB | 64 GB | 6.29 | 7.29 | 13.61 |
| `vps-1000-g12.5` | VPS x86 | 4 shared | 8 GB | 128 GB | 11.35 | 13.12 | 25.51 |
| `vps-2000-g12.5` | VPS x86 | 8 shared | 16 GB | 256 GB | 21.44 | 24.71 | 43.94 |
| `vps-4000-g12.5` | VPS x86 | 12 shared | 32 GB | 512 GB | 36.41 | 41.94 | 72.40 |
| `vps-8000-g12.5` | VPS x86 | 16 shared | 64 GB | 1 TB | 54.07 | 62.25 | 102.45 |
| `vps-arm-1000-g12.5` | VPS ARM64 | 4 shared | 8 GB | 128 GB | 11.35 | 13.12 | — |
| `vps-arm-2000-g12.5` | VPS ARM64 | 8 shared | 16 GB | 256 GB | 21.44 | 24.71 | — |
| `rs-1000-g12.5` | Root Server | 4 dedicated | 8 GB | 256 GB | 15.10 | 16.79 | 27.95 |
| `rs-2000-g12.5` | Root Server | 8 dedicated | 16 GB | 512 GB | 27.64 | 31.83 | 52.81 |
| `rs-4000-g12.5` | Root Server | 12 dedicated | 32 GB | 1 TB | 49.55 | 57.10 | 94.75 |

- **Locations:** `NUE` (Nuremberg), `VIE` (Vienna), `AMS` (Amsterdam), `MNZ` (Manassas, US East),
  `SIN` (Singapore) and `EU` (netcup-chosen EU datacenter).
- **IPv4 and IPv6:** every plan includes one public IPv4 address and a `/64` IPv6 prefix.

## Hypervisor firewall

netcup's SCP hypervisor firewall enforces explicit ingress and egress policies per public network
interface (`vlanInterface: false`). OpsCrew manages the policy named `<app>-firewall`, creates
explicit egress allow rules so outbound updates and container pulls keep working, omits TCP/22
completely when public SSH is closed (`ssh_allowed_cidrs = []`), skips private VLAN interfaces, and
calls `:reapply` after every update so the active rules match the approved plan immediately.

## Snapshots and storage

- **Whole-server snapshots (`opscrew snapshot`):** copy-on-write snapshots are included in every
  plan (subject to your plan's slot limit in SCP) and managed directly via SCP. Cancelling a server
  contract in CCP deletes all netcup snapshots of that server, so enable OpsCrew's encrypted
  off-server backup copy (`opscrew snapshot`) for critical data.
- **Local Block Storage vs Storage Space vs object storage:** netcup's Local Block Storage attaches
  as a block disk to one server; netcup's Storage Space offers SFTP/WebDAV/SMB (not S3). For
  S3-compatible object storage or off-server encrypted backup copies, pair netcup with Cloudflare R2
  or another S3-compatible bucket.

## Resizing

netcup upgrades are ordered through the Customer Control Panel rather than via API, so OpsCrew does
not resize netcup servers in place. To move to a larger server with minimal downtime, order the new
server in CCP and use `opscrew retarget`.

## Removing the app

`npx opscrew destroy` requires `allowDestroy` and your typed confirmation of the app/environment
name. Because netcup's SCP API cannot cancel billing contracts:

1. OpsCrew removes its DNS records, deletes its hypervisor firewall policy, clears its
   `opscrew-app:<app>` nickname marker on the approved numeric server ID, and powers the server off
   gracefully via ACPI.
2. **Cancel billing in CCP:** log in to netcup's
   [Customer Control Panel](https://www.customercontrolpanel.de/) and cancel the server contract
   there to stop future billing. Remember that cancelling the server in CCP deletes all netcup
   snapshots of that server.
