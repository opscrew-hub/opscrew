# Deploy to netcup

OpsCrew can run your app on a server you order at [netcup](https://www.netcup.com/), on your own
account, alongside [the other cloud providers](index.md#where-your-app-runs). You order the server
in netcup's portal; OpsCrew adopts it by its id, puts netcup's hypervisor firewall in front of it,
and sets it up over SSH as [a server you own](own-server.md). You get the same result: a hardened
server, the app deployed from [GitHub](https://github.com/) with TLS, health checks and rollback,
and the `verify`, `secure` and `drift` checks.

**What OpsCrew reaches:** `www.servercontrolpanel.de` (SCP REST API v1 and Keycloak OIDC token
exchange): servers, SSH keys, hypervisor firewalls, snapshots and power state. Prices come from a
dated list, since netcup has no public price API.

## When to choose netcup

- **Strong European price/performance (G12.5):** x86 VPS and dedicated-vCore Root Servers in
  Nuremberg, Vienna, Amsterdam, Manassas (US East) and Singapore. OpsCrew sets up `amd64` servers
  only, so it never recommends netcup's ARM64 VPS.
- **Portal-ordered, set up over SSH (ADR 0029 D14 and D15):** netcup has no API to order new
  servers or cancel billing contracts. You order the server once in netcup's Customer Control Panel
  (CCP). OpsCrew adopts that exact server id through the Server Control Panel (SCP) REST API, never
  wiping or reinstalling it, and then sets it up over SSH as a server you own.
- **Monthly contracts:** OpsCrew shows the prices of netcup's 1-month contract, in EUR before VAT.
  It has no setup fee. The 12-month and 24-month contracts cost less a month.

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

1. **Order the server in CCP:** order an x86 G12.5 plan (see
   [Plans, locations and prices](#plans-locations-and-prices)) in netcup's
   [Customer Control Panel](https://www.customercontrolpanel.de/), with Ubuntu 24.04. Then make sure
   `root` logs in over SSH with your key: give SCP your SSH public key when you install the image,
   or add it to `/root/.ssh/authorized_keys` yourself. OpsCrew logs in as `root` with that key and
   never reinstalls the server to put a key on it. Note the server's numeric id in the
   [Server Control Panel](https://www.servercontrolpanel.de/).
2. **`npx opscrew interview`:** choose **A server you order at netcup** and answer where most of
   your users are. Then OpsCrew asks about the server:
   - `server.id`: the server's numeric id, as SCP shows it.
   - `server.key`: the private key whose public half logs in to the server as `root` (a path such
     as `~/.ssh/id_ed25519`, or `agent` for the key in your SSH agent). OpsCrew never asks for a
     password or a passphrase.
   - `server.serve`: how visitors reach it, as on [a server you own](own-server.md#how-visitors-reach-your-server).

   The id and the key's path stay on your computer, in `.opscrew/server.json`; only
   `provider: netcup` and the region go into `opscrew/requirements.yaml`. In scripts, put the same
   answers in a file and pass `--answers <file>`:

   ```yaml
   provider: netcup
   region: eu-central
   server.id: "123456"
   server.key: ~/.ssh/id_ed25519
   ```

3. **`npx opscrew design`:** recommends the smallest x86 G12.5 plan that fits your app, at the
   location for your users' region (below), with its monthly price in EUR before VAT from the dated
   list (`2026-12-23`), the public IPv4 address counted in, and records the plan and the location in
   `opscrew/plan.yaml`. It only prices the server: if it recommends a larger plan than the one you
   ordered, upgrade it in CCP.
4. **`npx opscrew adapt`:** prepares the app for container deployment, as on any other provider.
5. **`npx opscrew provision`:** in this order, and nothing changes before your first approval:
   1. **Reads, only:** checks the netcup credentials, then lists your account's servers. The id
      you answered must be there, enabled, with a public IPv4 address, and not tagged for another
      OpsCrew app; otherwise OpsCrew stops and says what to fix. It records the server's addresses
      in `.opscrew/server.json`. It also stops when another server is tagged for your app that the
      infrastructure state doesn't know. With `--approve <hash>`, for a plan `--plan-only` saved,
      it records nothing and stops when the server's IPv4 address changed since that plan: plan
      again.
   2. **Approval 1, the infrastructure plan:** the server's record and its firewall in built-in
      `terraform_data` state (no third-party Terraform provider), and the DNS records. You approve
      its SHA-256 hash; the approval names the server by its id and says OpsCrew never wipes or
      reinstalls it.
   3. **The adoption, after that approval only:** OpsCrew adopts the server by the id in the
      approved plan, never by a name: it adds your project's deploy key to SCP's SSH keys and sets
      the server's nickname to `opscrew-app:<app>`. It never wipes or reinstalls the server, and it
      stops when SCP reports another address than the one recorded in `.opscrew/server.json`.
   4. **The apply and the firewall:** OpsCrew applies the plan, then applies netcup's hypervisor
      firewall through SCP (below).
   5. **The first SSH contact:** OpsCrew waits up to five minutes for SSH on the server's IPv4
      address and pins `root`'s host key on first contact: you confirm its fingerprint, or pass it
      with `--host-key SHA256:…` in scripts (see
      [The server's host key](own-server.md#the-servers-host-key)).
   6. **Approval 2, the host plan:** OpsCrew sets the server up as
      [a server you own](own-server.md#what-opscrew-changes-on-your-server), after you approve
      the host plan's hash.

   A later `provision` finds the server in the infrastructure state and goes on as on a server you
   own, with no adoption.
6. **`npx opscrew verify`, `npx opscrew secure` and `npx opscrew drift`:** check the running app
   and the live host hardening. `drift` also compares netcup's hypervisor firewall with your
   approved plan and reads the server in SCP: it reports the server when it is gone from your
   account, no longer tagged for your app (or tagged for another), or disabled.

## Plans, locations and prices

Prices are in EUR a month before VAT on a 1-month contract, read on `netcup.com` on **2026-12-23**.
The public IPv4 address is €0.50 a month on top of each:

| Plan | Line | vCPU | RAM | Disk | `EU` | `NUE`/`VIE`/`MNZ` | `AMS` | `SIN` |
|---|---|---|---|---|---|---|---|---|
| `vps-500-g12.5` | VPS x86 | 2 shared | 4 GB | 64 GB | 7.48 | 8.68 | 8.68 | 16.20 |
| `vps-1000-g12.5` | VPS x86 | 4 shared | 8 GB | 128 GB | 13.51 | 15.61 | 15.61 | 30.36 |
| `vps-2000-g12.5` | VPS x86 | 8 shared | 16 GB | 256 GB | 25.51 | 29.41 | 29.41 | 52.29 |
| `vps-4000-g12.5` | VPS x86 | 12 shared | 32 GB | 512 GB | 43.33 | 49.91 | 49.91 | 86.16 |
| `vps-8000-g12.5` | VPS x86 | 16 shared | 64 GB | 1 TB | 64.34 | 74.08 | 74.08 | 121.91 |
| `vps-500-arm-g12.5` | VPS ARM64 | 2 shared | 4 GB | 64 GB | 7.48 | 8.68 | 8.68 | — |
| `vps-1000-arm-g12.5` | VPS ARM64 | 4 shared | 8 GB | 128 GB | 13.51 | 15.61 | 15.61 | — |
| `vps-2000-arm-g12.5` | VPS ARM64 | 8 shared | 16 GB | 256 GB | 25.51 | 29.41 | 29.41 | — |
| `rs-500-g12.5` | Root Server | 2 dedicated | 4 GB | 64 GB | 11.99 | 13.86 | — | 18.30 |
| `rs-1000-g12.5` | Root Server | 4 dedicated | 8 GB | 128 GB | 20.50 | 23.65 | — | 33.15 |
| `rs-2000-g12.5` | Root Server | 8 dedicated | 16 GB | 256 GB | 38.83 | 44.73 | — | 57.81 |
| `rs-4000-g12.5` | Root Server | 12 dedicated | 32 GB | 512 GB | 74.70 | 85.99 | — | 100.01 |
| `rs-8000-g12.5` | Root Server | 16 dedicated | 64 GB | 1 TB | 142.93 | 164.44 | — | 174.55 |

- **Locations:** `NUE` (Nuremberg), `VIE` (Vienna), `AMS` (Amsterdam), `MNZ` (Manassas, US East),
  `SIN` (Singapore) and `EU` (netcup-chosen EU datacenter).
- **Which location design prices:** the first for your users' region: `NUE` for Central Europe,
  `AMS` for Northern Europe, `MNZ` for the United States, and `SIN` for Southeast Asia.
- **IPv4 and IPv6:** every plan includes a `/64` IPv6 prefix. The public IPv4 address is an option
  that costs €0.50 a month before VAT. OpsCrew needs it, so choose it when you order; design counts
  it in the server's price.

## Hypervisor firewall

netcup's SCP hypervisor firewall enforces explicit ingress and egress policies per public network
interface (`vlanInterface: false`). OpsCrew manages the policy named `<app>-firewall`, creates
explicit egress allow rules so outbound updates and container pulls keep working, omits TCP/22
completely when public SSH is closed (`ssh_allowed_cidrs = []`), skips private VLAN interfaces, and
calls `:reapply` after every update so the active rules match the approved plan immediately. The
host plan's firewall inside the server applies as well, as on any server you own.

## Snapshots and storage

- **Whole-server snapshots (`opscrew snapshot --server`):** copy-on-write snapshots are included in
  every plan (subject to your plan's slot limit in SCP) and managed directly via SCP. Cancelling a
  server contract in CCP deletes all netcup snapshots of that server, so turn on OpsCrew's
  encrypted off-server copy (see [Snapshots](snapshots.md)) for critical data.
- **Local Block Storage vs Storage Space vs object storage:** netcup's Local Block Storage attaches
  as a block disk to one server; netcup's Storage Space offers SFTP/WebDAV/SMB (not S3). For
  S3-compatible object storage or off-server encrypted backup copies, pair netcup with Cloudflare R2
  or another S3-compatible bucket.

## Resizing

netcup upgrades are ordered through the Customer Control Panel rather than via API, so OpsCrew does
not resize netcup servers: the plan in `opscrew/plan.yaml` only prices the server. Once the app is
deployed, OpsCrew also never moves it to another netcup server on its own: `provision` stops when
the interview names another server than the one in the infrastructure state. To move, release the
current server with `opscrew destroy` (its data stays on its disk), answer the new server's id in
`opscrew interview`, and run `design` and `provision` again.

## Removing the app

`npx opscrew destroy` asks you to type the app's name and says the server is released, never
deleted: your data stays on its disk until you cancel it in CCP. Because netcup's SCP API cannot
cancel billing contracts, it then:

1. **Removes the app from the server** through a host plan you approve, as on any server you own.
2. **Releases the server** through the plan you approved with `allowDestroy`: OpsCrew clears its
   `opscrew-app:<app>` nickname on the approved numeric server id and powers it off gracefully, and
   never deletes it or wipes its disk. It changes nothing on a server tagged for another OpsCrew
   app, and stops. It then deletes the DNS records and its hypervisor firewall
   policy, and forgets the server's id and login in `.opscrew/server.json`.
3. **Cancel billing in CCP:** log in to netcup's
   [Customer Control Panel](https://www.customercontrolpanel.de/) and cancel the server contract
   there to stop future billing. Cancelling the server in CCP deletes everything on it and all
   netcup snapshots of that server.

`--undo-host` has nothing to undo: OpsCrew's changes on the server go with the release, and with the
server when you cancel it. Your project's deploy key stays in SCP's SSH keys; delete it there if you
no longer need it.
