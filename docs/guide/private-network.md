# Your devices on the private network

Each OpsCrew app has a private [WireGuard](https://www.wireguard.com/) network that links its servers (see
[split placement](split-placement.md)). Your laptop and your phone can join it too. With the tunnel
on, you reach each server's SSH, and the dashboards of [Beszel](beszel.md) and
[Portainer](portainer.md), on the network's private addresses: no SSH tunnel, and no dashboard on the
internet. Once this computer is on it, you can also [close public SSH](public-ssh.md).

This works for an app on one server too: the first device creates the network. It works on servers
OpsCrew created at any of [the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs) and on
[servers you already have](own-server.md),
not on a Portainer, your computer or the server-less targets.

It costs nothing: WireGuard is free and open source, and OpsCrew needs no account and no third
party.

## Add a device

```bash
npx opscrew vpn add laptop --this-computer   # this computer
npx opscrew vpn add phone --qr               # a phone: shows a QR code to scan
```

OpsCrew:

1. makes the device's key on this computer;
2. shows the host plan for each server with a public address, which adds the device there, and
   applies it once you approve its hash;
3. writes the device's WireGuard configuration to a file only you can read:
   `~/.opscrew/projects/<project>/vpn/prod-laptop.conf` (another environment's in
   `~/.opscrew/projects/<project>/environments/<env>/vpn/<env>-<device>.conf`);
4. with `--qr`, also shows it as a QR code in the terminal.

The device's private key is only in that file (and in the QR code you asked for): never in a plan,
your repository, a log or OpsCrew's audit log. OpsCrew keeps only its public key and its address,
such as `10.200.4.100`, in `opscrew/plan.yaml`.

- **`--this-computer`** tells OpsCrew that this computer is that device, so its commands can reach
  the servers over the network, and point you to the private addresses of the dashboards.
- **A device's name** is up to 32 lower-case letters, digits or hyphens, such as `laptop` or
  `phone`.
- **The first device of an app on a server OpsCrew created:** the provider's firewall doesn't let
  the network's UDP port in yet. Run `npx opscrew provision`, which shows the plan that opens it,
  before you turn the tunnel on. Until then, `vpn add`, `vpn grant`, `vpn list` and `status` name
  each server whose port is still closed, with that command.

Each app and each [environment](environments.md) has its own network, so a device on staging can't
reach prod. A device that should reach several apps is added to each, with one tunnel per app.

## Turn the tunnel on

Use the official WireGuard app, from [wireguard.com/install](https://www.wireguard.com/install/):

- **Windows and macOS:** open the app, choose **Import tunnel(s) from file**, pick the `.conf` file,
  and turn the tunnel on.
- **iPhone and Android:** add a tunnel, choose to scan a QR code, and scan the one
  `npx opscrew vpn add phone --qr` shows. Close the terminal afterwards: the code holds the phone's
  key.
- **Linux:** install `wireguard-tools`, copy the file to `/etc/wireguard/` under a short name (such
  as `opscrew.conf`), and run `sudo wg-quick up opscrew`.

Only the network's addresses go through the tunnel; the rest of your traffic doesn't change. With
the tunnel on:

```bash
ssh deploy@10.200.4.1          # the app's server; its private address is in opscrew/plan.yaml
```

Moving a configuration to another device: keep it off email and chat, since it holds the device's
key. Better, run `vpn add` for each device, with `--qr` for phones.

## The dashboards

After the first device joins, Beszel's dashboard and Portainer's web UI can answer on the app's
server's private address too, for your devices only. OpsCrew says what to run to put them there:
`npx opscrew addon enable beszel` again for Beszel, and `npx opscrew portainer enable` again for
Portainer (`npx opscrew provision` on a server you already have). From then on,
`npx opscrew addon open beszel` and `npx opscrew portainer status` give you the private address to
open instead of starting an SSH tunnel, when this computer is on the network and the app's server
is one OpsCrew created.

With [self-hosted monitoring](monitoring.md) on, `npx opscrew addon open monitoring` likewise gives
you [Grafana](https://grafana.com/oss/grafana/)'s private address on the monitoring server. When that
server belongs to another environment and OpsCrew created it, the command opens an SSH tunnel instead:
its firewall lets in only [that environment's devices](monitoring.md#several-apps-and-environments-one-monitoring-server).

A device reaches the servers' SSH and these dashboards, nothing else: the app's databases and
caches answer a device only when you [grant it access](database-access.md), and an app's own admin
page only when you [open it to that device](#an-apps-own-admin-page).

## An app's own admin page

Some apps and games have a page for their admins on a port of its own, such as 7 Days to Die's
dashboard. By default OpsCrew opens such a page only to the devices you choose over the private
network, and to nobody else. When you explicitly ask to make a page public, OpsCrew puts it behind
HTTPS on a hostname of its own with either Cloudflare Access or an IP allowlist — never plain HTTP,
never a bare IP, never open to everyone, and never HTTP Basic Auth — while keeping the page's own
port closed to the internet.

**1. List the page** in `opscrew/plan.yaml`, with a name of your choice and the TCP port the page
listens on:

```yaml
adminPorts:
  - { name: dashboard, port: 8080 }
  - { name: mail-admin, port: 8025, companion: mailer } # a companion container's page
```

Listing a page without `public` opens nothing. `opscrew design` keeps it and says who may open it.
OpsCrew refuses a port that is public too, a port the server needs itself (22, 80 and 443), a
game's console (RCON or Telnet), and a name a service has. A page needs a server OpsCrew created or
[one you already have](own-server.md), without Docker Swarm. For a page in the app's own container,
also set `deploy.strategy` to `recreate` in the same file: two copies can't hold the page's port at
once, so each deploy stops the old version before it starts the new one.

### Making an admin page public (HTTPS + gate)

If you want to reach an admin page from a browser without turning on the WireGuard tunnel, add
`public` to its entry in `adminPorts`:

```yaml
adminPorts:
  - name: dashboard
    port: 8080
    public:
      hostname: admin.example.com
      cloudflareAccess:
        allowedEmails: [you@example.com]
  # Or restrict by IPv4/IPv6 CIDR allowlist (wildcard /0 ranges are refused):
  - name: mail-admin
    port: 8025
    companion: mailer
    public:
      hostname: mail-admin.example.com
      allowedCidrs: [203.0.113.10/32, 2001:db8::/32]
```

- **The floor (nothing weaker):** a public admin page requires a domain in the plan (`dns.domain`
  or, for a game without a website, `dns.zone`), HTTPS on its own hostname distinct from the app's
  domain and other add-ons, and **either** `cloudflareAccess` (one-time PIN for listed emails,
  requiring Cloudflare proxying with `security.httpAllowedFrom: edge` or a Cloudflare Tunnel so
  nobody can bypass Access by calling the server IP directly) **or** `allowedCidrs` (specific
  IPv4 (`/16` to `/32`) or IPv6 (`/32` to `/128`) CIDR ranges; broader ranges and
  wildcards are refused). HTTP Basic Auth is not accepted here because admin pages may use the
  `Authorization` header for their own login.
- **Behind Cloudflare's proxy** the site of a page with `cloudflareAccess` also asks for Cloudflare's
  client certificate, as your app's does, so another Cloudflare account can't send requests to it
  past Access.
- **Port stays closed around the edge:** the page's own TCP port (such as `8080`) is never opened
  in the server's cloud firewall or public `ufw` rules. For a Docker app or companion, the container
  stays isolated on its own `internal` network and traffic flows through the app's own
  `kamal-proxy` (`app-proxy`), never directly onto `opscrew-edge` and with no published host port.
  For a native LinuxGSM game, OpsCrew installs its edge proxy on the game host, attaches only the
  edge proxy (on OpenLiteSpeed also its relay, for WebSockets) to a dedicated fixed-subnet Docker
  network (`opscrew-edge-host`, `172.30.254.0/28`), and allows only that subnet (never other
  containers and never the internet) to reach that TCP port in `ufw`. The relay sends only
  OpenLiteSpeed's own requests there, and answers 404 to any other container that asks for it.
- **Changing a gate or hostname takes two steps:** to switch a public page between
  `cloudflareAccess` and `allowedCidrs` (or to change its hostname), remove `public`, run
  `npx opscrew provision` and let the deploy finish, then add `public` back with the new gate or
  hostname. OpsCrew refuses switching in one step so Cloudflare Access is never removed before the
  server's edge site enforces the address list.
- **Design and approvals:** `opscrew design` and every provisioning approval name the page as an
  admin page, its HTTPS hostname, its gate, and that its login is the app's own, not one from
  OpsCrew.

**2. Set the page's admin password.** OpsCrew makes no login for a page: you sign in with the app's
own. For the games OpsCrew knows, the guide says
[how to turn the page on and set the first login](game-server-agent.md#a-games-admin-page).

**3. Open it to a device** that is [on the network](#add-a-device):

```bash
npx opscrew vpn grant laptop dashboard
```

OpsCrew asks whether the page has an admin password of your own. Without a terminal, add
`--password-set` to say that it has. For some games it reads the game's settings on the server
instead, and stops while the password is empty or the one the game ships with. Then it shows the
host plan, which names the page and the device, and changes the server only after you approve it. It
prints the address, such as `http://10.200.4.1:8080`.

- **"Not secure" in the browser:** the address is plain HTTP, but the VPN encrypts everything
  between your device and the server. Some browser features work only over HTTPS, so parts of a page
  may not work.
- **A page in a container** answers after the next deploy: run `npx opscrew provision`, and let the
  deploy of its pull request run. A game that runs without Docker answers once the host plan is
  applied.
- **A game without Docker** listens on every address of the server, so only the server's firewall
  keeps others out. The grant stops before any change unless
  [ufw](https://help.ubuntu.com/community/UFW) is on and denies incoming traffic, and also when a
  rule of yours opens the page's port to anyone, even only to your home network or another VPN.
  OpsCrew names that rule and never removes it. A Tailscale you installed yourself with its default
  settings [may accept its own traffic before ufw sees it](https://tailscale.com/kb/1593/netfilter-modes),
  so its machines may reach the page, and OpsCrew's check can't see that.

Close the page to the device again with

```bash
npx opscrew vpn revoke laptop dashboard
```

It removes only the rule OpsCrew added for that device. A connection that is already open goes on
until it closes. When you no longer trust the device, take it off the network, which ends it at once:
`npx opscrew vpn remove laptop`. Closing works also while the firewall is off or has a rule OpsCrew
can't read: OpsCrew's rule goes, but the page of a game without Docker stays open to others until you
fix the firewall. The command then warns you and says what to fix.

`npx opscrew status` lists who may open each page. `npx opscrew secure` checks that a container's
page answers only on the private address. `npx opscrew drift` names the page of a game without Docker
whose firewall rule was changed.

An app that has only a [mesh network](#optional-mesh-network-tailscale-and-self-hosted-headscale)
needs the device on OpsCrew's own network first.

## List and remove devices

```bash
npx opscrew vpn list
```

shows each device with its address and when it last connected to each server, and the network's
address range.

```bash
npx opscrew vpn remove phone
```

takes the device off every server through a host plan you approve. Its tunnel can't connect to any
server afterwards. Remove a lost or stolen device this way at once. A device that still has a
[database login](database-access.md) or an [admin page](#an-apps-own-admin-page) is refused until you
revoke it.

While `opscrew retarget` moves the app to another server, no device can be added, removed or given a
login or a page: finish the move (`npx opscrew retarget --finish`) or call it off
(`npx opscrew retarget --abort`) first.

## When a server is added

A device's configuration lists the servers the app had when it was written. After a new server
joins, `npx opscrew vpn list` says which connected devices don't reach it. Write a new configuration for such a
device:

```bash
npx opscrew vpn add laptop --again
```

It makes a new key, so import the new file (or scan the new QR code with `--qr`) and delete the old
tunnel. Running `vpn add` for a device that exists, without `--again`, writes no new configuration:
OpsCrew keeps no copy of a device's key, so it can't show an old configuration again.

## Post-quantum hardening (preshared keys)

WireGuard adds an optional symmetric 256-bit `PresharedKey` on top of Curve25519 handshakes to
protect recorded traffic against future quantum decryption ("harvest now, decrypt later").

- **Per-peer-pair keys:** OpsCrew generates a unique 256-bit preshared key for every pair of peers
  (each server-to-server link and each server-to-device link), never a single shared network key.
- **Zero secrets in plans or git:** preshared keys are stored only in your local `0600`
  `generated_values.json` (and included in your encrypted [recovery copy](secrets-recovery.md)), in
  root-only `0600` files under `/etc/wireguard/<interface>.psk/` on each server (delivered over SSH
  standard input after hash approval, never in host plans, `opscrew/plan.yaml`, logs, or audit
  entries), and as `PresharedKey` inside each device's `0600` `.conf` file.
- **Rotation and upgrading older networks:** `npx opscrew rotate network` generates fresh WireGuard
  keys and fresh per-pair preshared keys for every server and device, approving every server's host
  plan before applying any of them so links stay symmetric. Existing networks created before
  preshared keys keep working without interruption; `npx opscrew status` and `npx opscrew drift`
  note when peers have no preshared key yet and advise running `npx opscrew rotate network` (or
  `npx opscrew vpn add <device> --again` for a single device) to upgrade them.
- **Keep every provisioning CLI up to date together:** once a network uses preshared keys, update
  every CLI and CI workflow that provisions that network to the same version before running
  `npx opscrew provision`. An older CLI predating preshared keys does not know about them and would
  rewrite WireGuard configurations without them; a current CLI without the local keys refuses
  instead and points you to `npx opscrew secrets restore` or `npx opscrew rotate network`.

## What can go wrong

- **The tunnel is on, but nothing answers:** `npx opscrew vpn list` shows when the device last
  connected to each server. No handshake usually means the network's UDP port is blocked: by the
  provider's firewall (run `npx opscrew provision` after adding the first device), by a firewall in
  front of a server you already have, or by the network you are on.
- **The address range clashes with your own network:** if your home or office network uses the
  same range, change `network.range` in `opscrew/plan.yaml` before the first provision (see
  [split placement](split-placement.md#what-can-go-wrong)).
- **The app's server has no public address** (a server of yours reached through a [Cloudflare
  Tunnel](https://www.cloudflare.com/products/tunnel/)): devices connect only to servers the internet reaches, so `vpn add` refuses when the app
  has no such server.

## Optional mesh network: Tailscale and self-hosted Headscale

If your servers sit behind NAT/CGNAT or you already manage laptops and phones in a Tailscale
tailnet or a self-hosted [Headscale](https://headscale.net/) (`v0.29.9`, BSD-3-Clause) control
plane, OpsCrew can use that mesh as a standalone private network (with no WireGuard port or keys)
or add it beside an existing WireGuard network:

```bash
# Tailscale (export a reusable, pre-authorised, non-ephemeral tagged auth key first)
export OPSCREW_MESH_AUTHKEY="tskey-auth-..."
# Optional: let OpsCrew merge, validate, and apply ACLs via Tailscale Policy API v2
# (create an OAuth client with ONLY the `policy_file` scope)
export OPSCREW_TAILSCALE_OAUTH_CLIENT_ID="..."
export OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET="tskey-client-..."
npx opscrew vpn mesh tailscale --policy

# Self-hosted Headscale (no third-party SaaS account)
export OPSCREW_MESH_AUTHKEY="hskey-auth-..."
npx opscrew vpn mesh headscale --control-url https://headscale.example.com --policy --headscale-config
```

- **Mesh-only mode (no WireGuard):** running `npx opscrew vpn mesh` on an app without a WireGuard
  network keeps your app mesh-only — OpsCrew opens no WireGuard UDP port and runs no WireGuard
  host plans. Servers join with `--netfilter-mode=off` so Tailscale does not insert its own
  `ts-forward`/`ts-input` firewall chains ahead of `DOCKER-USER` and `ufw`; the host's own rules
  (`ufw` for SSH on `tailscale0` and OpsCrew's `network-filter` on `tailscale0`) are the only ones.
  Services on extra servers bind to their private tailnet address only after the host-side
  `network-filter` on `tailscale0` is applied (so there is no unfiltered exposure window between
  joining and provisioning). Dashboards (Portainer and Beszel) stay on loopback (`127.0.0.1`) in
  mesh-only mode and are reached through their SSH tunnels (which run over the tailnet once public
  SSH is closed). OpsCrew also installs a Docker drop-in
  (`/etc/systemd/system/docker.service.d/opscrew-tailscale.conf`) so Docker waits up to 30 seconds
  for `tailscaled` and `tailscale0` after a reboot; if the control server cannot be reached at boot,
  Docker starts after the 30-second wait and publishing on the tailnet address fails until the
  tailnet comes up. An app that already has a WireGuard network keeps it and adds the mesh beside it.
- **Reusable, pre-authorised, non-ephemeral tagged auth keys:** always create a short-lived key
  that is **reusable**, **pre-authorised**, **non-ephemeral**, and tagged with your app's server
  tag (`tag:opscrew-<app>`). A single-use key fails on the second server of a multi-server app, and
  an ephemeral key removes a server from the tailnet whenever it restarts or goes offline.
- **Tailscale Personal plan notice:** Tailscale's free Personal plan is for non-commercial use only.
  Commercial or team deployments require a paid Tailscale plan or self-hosted Headscale.
- **Automatic least-privilege ACLs:**
  - **Tailscale:** when `OPSCREW_TAILSCALE_OAUTH_CLIENT_ID` and
    `OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET` (scoped only to `policy_file`) are set, OpsCrew reads
    your existing tailnet policy, merges only OpsCrew's `tagOwners` and tagged rules without
    overwriting or deleting conflicting user rules (conflicts are refused naming the conflicting
    entry), preserves legacy `"ACLs"`/`"TagOwners"` casing, validates the result via Tailscale's
    API, shows the exact diff against your raw policy for hash approval, and writes it with
    `If-Match` concurrency protection.
  - **Headscale:** Headscale does not support Tailscale's `autogroup:admin` (it supports only
    `internet`, `member`, `tagged`, `self`, `nonroot`, and `danger-all`), so OpsCrew renders an
    explicit `group:opscrew-admins` group (customize with `--admin-user`) and applies the merged
    policy through Headscale's CLI (`headscale policy check --file` + `headscale policy set` /
    reload) inside the hash-approved host plan when `headscale` is present on the server (or with
    `--apply-policy`). Writing the first policy to an empty Headscale tailnet explicitly warns that
    it switches the whole tailnet from allow-all to only the approved rules. When Headscale's
    current policy can't be read, the command stops instead of taking it for an empty one.
- **Self-hosted Headscale coordinator add-on (`v0.29.9`, BSD-3-Clause):** OpsCrew can deploy and
  manage a hardened Headscale coordinator right on your server behind OpsCrew's HTTPS reverse proxy
  (`opscrew-edge`: Caddy, nginx, or OpenLiteSpeed), pinned by image digest with SQLite WAL storage,
  loopback-only gRPC and metrics, zero public container ports, and tracked version in
  `opscrew/plan.yaml`:

  ```bash
  # Deploy self-hosted Headscale behind your server's HTTPS edge proxy (hash-approved host plan)
  npx opscrew addon enable headscale --hostname hs.example.com

  # Create a user and mint a reusable, non-ephemeral tagged pre-auth key on the server
  docker compose -p opscrew-headscale exec headscale headscale users create ops
  docker compose -p opscrew-headscale exec headscale headscale preauthkeys create \
    --user ops --reusable --expiration 1h --tags tag:opscrew-<app>

  # Join servers and apply merged least-privilege ACLs directly against the coordinator
  export OPSCREW_MESH_AUTHKEY="hskey-auth-..."
  npx opscrew vpn mesh headscale --control-url https://hs.example.com --apply-policy
  ```

  - **No edge proxy or tunnel in front:** Headscale does not work behind an edge proxy
    (`dns.proxied: true`, whether Cloudflare, Bunny.net, Gcore or Fastly) or Cloudflare Tunnel
    (`target.access: "tunnel"`), because both break Tailscale's `/ts2021` Noise upgrade (and a
    proxied server's firewall lets only the edge reach ports 80/443). OpsCrew refuses enabling
    self-hosted Headscale on such plans: use direct public DNS (`dns.proxied: false` /
    `target.access: "public"`) so your server's own proxy terminates TLS directly.
  - **Sequential minor-version upgrades:** Headscale does not support skipping minor versions
    (for example `0.28` -> `0.30`). OpsCrew tracks the pinned version in `plan.yaml` and on the
    server, refuses skipped minors or downgrades both at plan time and on the host, automatically
    stops Headscale to take a `0600` pre-upgrade SQLite backup before starting the new release, and
    verifies `headscale health`. Upgrade one minor release at a time with
    `npx opscrew addon enable headscale --headscale-version <next-version>`.
  - **Connecting desktop and mobile clients:** use the official Tailscale apps with your custom
    login server (`tailscale up --login-server=https://hs.example.com`, or **Use an alternate
    server** / **Alternate Coordination Server** on Android and iOS).
  - **Removing the coordinator:** run `npx opscrew addon disable headscale` (keeps the SQLite
    database and Noise key volume, the pre-upgrade backups in `backups/`, your ACL policy in
    `config/policy.hujson` and the version marker by default; enable the same version again
    before upgrading; add `--delete-data` to permanently delete them with
    typed hostname confirmation). OpsCrew refuses disabling the coordinator while `network.mesh`
    still points to it — run `npx opscrew vpn mesh headscale --remove` first.
  - To print standalone templates without deploying the add-on, run `npx opscrew vpn mesh headscale
    --control-url https://headscale.example.com --headscale-config --plan-only`.
- **Auth key hygiene:** OpsCrew never accepts an auth key or OAuth secret as a CLI flag and never
  writes them to `opscrew/plan.yaml`, cloud-init, Terraform state, host plans, or logs. The auth
  key is read from `OPSCREW_MESH_AUTHKEY`, `TS_AUTHKEY`, or a hidden prompt only after you approve
  the host plan hash, delivered over SSH stdin into a root-only temporary file
  (`/run/opscrew-tailscale.key`), passed via `tailscale up --auth-key=file:...`, and deleted
  immediately on exit.
- **Closing public SSH:** in **mesh-only mode**, once your servers are on `tailscale0` and this
  computer is connected to the same tailnet, `npx opscrew secure --close-public-ssh` checks this
  computer's tailnet connection, keeps SSH open on `tailscale0`, closes public SSH ports, and
  connects OpsCrew to each server's tailnet address. In **mixed mode** (WireGuard plus mesh),
  closing public SSH still requires this computer to be on the WireGuard network.
- **Leaving the mesh:** run `npx opscrew vpn mesh tailscale --remove` (or `headscale --remove`) to
  run a hash-approved removal plan, take OpsCrew's managed section back out of the tailnet ACL
  policy (when Tailscale OAuth or Headscale CLI is available), remove the Docker drop-in and ufw
  rule, and clear `network.mesh` from `opscrew/plan.yaml`. In mesh-only mode, OpsCrew refuses
  removal while public SSH is closed (open it first with `npx opscrew secure --open-public-ssh`) or
  while extra servers or privately published services still depend on the mesh as their only
  private network.

## From your AI app

The [OpsCrew plugin](index.md#using-opscrew) can list the network's devices with their addresses.
Adding a device makes a private key, so it stays a command you run in your terminal: the plugin
tells you to run `npx opscrew vpn add`, and never handles the key.
