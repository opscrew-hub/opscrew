# Deploy to a server you already have

OpsCrew can deploy your app to a server you already pay for or run yourself: a VPS or a dedicated
server rented from any hosting company, a machine at work, or a mini PC or Raspberry Pi at home.
You get the same result as on the servers OpsCrew creates for you: a hardened server, the app
deployed from [GitHub](https://github.com/) with TLS, health checks and rollback, and the `verify`, `secure` and `drift`
checks. To have OpsCrew create the server for you instead, see
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs).

OpsCrew never creates, reinstalls or deletes your server. It inspects it first, shows you every
change it would make, and changes nothing until you approve that exact list.

## What you need

- A server with Ubuntu 22.04, 24.04 or 26.04 LTS, or Debian 12 or 13, on amd64 (x86-64) or arm64
  (for example a Raspberry Pi with the 64-bit OS).
- SSH access with a key, as `root` or as a user that can run `sudo` without a password. OpsCrew
  never asks for a password or a passphrase: give it the path to your key file, or let it use your
  SSH agent (which also covers a key with a passphrase). A PuTTY key file (`.ppk`) works as it is
  when it has no passphrase. For one with a passphrase, load the key into your SSH agent and answer
  `agent`, or in PuTTYgen load it, clear the passphrase, choose **Conversions > Export OpenSSH key**
  and give that file's path.
  Some server images make you set a new
  password at the first login, and until then no command runs, even with a working key. OpsCrew
  says so and gives you the `ssh` command: set the password in your own terminal, then run the
  OpsCrew command again.
- Room for the app: one server can hold several OpsCrew apps, each with its own components and
  folders (see [Several apps on one server](#several-apps-on-one-server)).
- On your computer: [Node.js](https://nodejs.org/) 22.9 or newer, [git](https://git-scm.com/), [OpenTofu](https://opentofu.org/) or [Terraform](https://developer.hashicorp.com/terraform), and a GitHub repository with
  your app, as for every OpsCrew deployment.
- A domain for your site. Its DNS can be anywhere when your server serves the site directly with
  DNS only (see [How visitors reach your server](#how-visitors-reach-your-server)). A domain on
  [Cloudflare](https://www.cloudflare.com/) and a Cloudflare API token (`CLOUDFLARE_API_TOKEN`) are needed only for the [Cloudflare
  Tunnel](https://www.cloudflare.com/products/tunnel/), for serving behind Cloudflare's proxy and for a [Portainer](portainer.md) subdomain. A
  server that the internet cannot reach (see [The Cloudflare Tunnel](#the-cloudflare-tunnel))
  uses the tunnel, so it needs them; a computer at home can also serve at your home's own address
  (see [Host your app at home](home-hosting.md)).

If your sudo user needs a password, OpsCrew stops and tells you how to allow passwordless sudo for
that user (a line in `/etc/sudoers.d/`), or connect as `root` instead. Keep it that way: when the
user loses `sudo` later and is only in the docker group, a change to the private network, public SSH
or self-hosted monitoring stops before it asks for approval, and says what to change.

## Step by step

1. `npx opscrew interview`: choose **A server you already have**. OpsCrew then asks for the server's
   address (IP address or host name), the SSH port this computer and [GitHub Actions](https://github.com/features/actions) connect to
   (usually 22; when a router forwards another port to the server, the forwarded one), the SSH
   user, which key to use (a path such as `~/.ssh/id_ed25519`, or `agent`), whether the server is
   at your home (see [Host your app at home](home-hosting.md)), whether the internet can reach the
   server and how your site is served
   (see [How visitors reach your server](#how-visitors-reach-your-server)).
   In scripts, put the same answers in a file and pass `--answers <file>`:

   ```yaml
   provider: own
   server.host: 203.0.113.20
   server.port: 22
   server.user: root
   server.key: ~/.ssh/id_ed25519
   server.home: no
   server.reachable: true
   server.serve: tunnel   # tunnel, proxy (behind Cloudflare's proxy) or dns-only (directly)
   ```

2. `npx opscrew design`: OpsCrew connects to the server for the first time and shows its SSH host
   key fingerprint. Check it against the server itself, for example in your provider's web console:
   `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. Approve only if they match. OpsCrew then
   reads the server's size, memory, disk and architecture (it changes nothing) and offers it as the
   one option. There is no server price, because you already pay for it. OpsCrew warns you when the
   server has less memory or free disk than the app needs, counting the memory limits of the other
   OpsCrew apps already on it, and stops when the app's components do not fit at all.
3. `npx opscrew adapt` prepares the app for a container, as for any other deployment. Merge its
   pull request.
4. `npx opscrew provision` shows up to three plans and asks for each separately:
   - the **Cloudflare plan**, when your domain is on Cloudflare: your app's hostnames in the rules
     OpsCrew keeps in your zone for all its apps (only the probe block in tunnel mode), and in
     tunnel mode the account's [Zero Trust](https://developers.cloudflare.com/cloudflare-one/) organization (see
     [Your domain on Cloudflare](cloudflare.md)), with its hash;
   - the **infrastructure plan**: the DNS records on Cloudflare, and the Cloudflare Tunnel with its
     access rules, when your site uses it, with its hash (with DNS somewhere else and DNS-only
     serving, you add the record yourself);
   - the **host plan**: every change OpsCrew would make on your server, each marked as already in
     place or to be changed, with its hash.

   It then stores the deploy secrets in GitHub and opens a pull request with the deploy workflow.
   Merging it runs the first deploy.
5. `npx opscrew verify` checks the live site and writes `opscrew/RUNBOOK.md`; `npx opscrew secure`
   checks the server's hardening.

Running `npx opscrew provision` again later shows what is still missing; on a prepared server the
plans show no changes and nothing on the server changes.

### In scripts

Without a terminal, nothing is approved for you:

```bash
npx opscrew design --host-key SHA256:...                  # the fingerprint you checked
npx opscrew provision --plan-only --yes                   # prints every hash and the command
npx opscrew provision --approve <Cloudflare plan hash> --approve <infrastructure hash> --approve <host plan hash> --yes
```

Each `--approve` names exactly one plan you reviewed. `--yes` only approves writing the files,
storing the GitHub secrets, pushing and opening the pull request; it never approves a plan.
The `--plan-only` run already writes those files to your checkout, because the plans are made from
them, and changes nothing else.

With the Cloudflare Tunnel, the host plan needs the tunnel's id, so its hash appears only after the
infrastructure plan is applied. The first `--plan-only` prints only the Cloudflare plan's and the
infrastructure plan's hashes. Apply those first, then plan again and approve the host plan in a
second run. The first applying run ends with an error that asks for the host plan's approval (and
prints its hash), so a script that stops on errors lets that one through:

```bash
npx opscrew provision --plan-only --yes                   # prints the Cloudflare and infrastructure hashes
npx opscrew provision --approve <Cloudflare plan hash> --approve <infrastructure hash> --yes || true   # applies them, then asks for the host plan
npx opscrew provision --plan-only --yes                   # now prints the host plan's hash
npx opscrew provision --approve <host plan hash> --yes
```

A switch between serving directly and the tunnel (after you change `server.serve` and run
`design` again) first removes the old DNS records, so `--plan-only` prints a command that also
needs the app's name. Run it, then plan and apply the new setup:

```bash
npx opscrew provision --plan-only --yes                   # prints the removal command
npx opscrew provision --approve <removal hash> --confirm <app> --yes
npx opscrew provision --plan-only --yes                   # prints the new setup's hashes
npx opscrew provision --approve <infrastructure hash> --approve <host plan hash> --yes
```

When the server changes too, the printed removal command also has `--approve <host plan hash>`;
keep it as printed. Without `--confirm` a script never removes anything.

## What OpsCrew changes on your server

The host plan lists these steps, and only the ones that are not in place yet are changed:

- **[Docker Engine](https://docs.docker.com/engine/) 28 or newer** and the [Compose](https://docs.docker.com/compose/) plugin from Docker's own repository (an older
  Docker from that repository is upgraded). Docker 28 keeps ports that are published only on the
  server itself really local. For a game in Docker, version 29.4.2 is upgraded too:
  [SteamCMD can't use the network in it](game-server-agent.md#docker-2942). The approval names the
  other OpsCrew apps whose containers may restart.
- **Docker settings** in `/etc/docker/daemon.json`: log rotation, no-new-privileges, live-restore.
  When the server already runs containers OpsCrew did not create, OpsCrew leaves Docker's daemon
  settings alone, so your containers keep behaving as before; OpsCrew's own services set their log
  rotation and no-new-privileges themselves.
- **A `deploy` user** with the project's deploy key and access to Docker. GitHub Actions, or
  your Git host's pipeline, deploys as this user. It has no password.
- **SSH hardening** in `/etc/ssh/sshd_config.d/10-opscrew.conf`, checked with `sshd -t` before
  SSH reloads:
  - password logins are turned off, unless other users on the server still log in with a password
    and have no key; then OpsCrew asks you to choose: `--password-logins off` turns them off
    anyway, `--password-logins keep` leaves them on;
  - if you connect as `root`, root keeps logging in with its key only (so you are never locked
    out); otherwise root logins are turned off. The stricter option is a sudo user and no root
    login;
  - only modern key exchanges, ciphers, MACs and host keys are offered, as on the servers OpsCrew
    creates (see [deeper checks](deeper-checks.md)).
- **The [ufw](https://launchpad.net/ufw) firewall**: incoming traffic is denied except SSH on the port your server really uses
  (never port 22 by assumption) and, when the server serves the web itself instead of through the
  tunnel, HTTP and HTTPS. When ufw is already on but lets everything in, OpsCrew sets it to deny
  incoming traffic except SSH, web traffic (when the server serves the web) and what your own ufw
  rules already allow; if a service other machines use has no rule, OpsCrew stops and names it.
  Undoing OpsCrew's host changes puts the old default back. OpsCrew does not add a second firewall
  when your server already uses [firewalld](https://firewalld.org/) or its own [nftables](https://netfilter.org/projects/nftables/) rules; it stops and explains instead.
- **The Cloudflare-only filter**, only when you chose to serve directly behind Cloudflare's proxy
  (see [How visitors reach your server](#how-visitors-reach-your-server)).
- **[fail2ban](https://github.com/fail2ban/fail2ban)** for SSH, and **automatic security updates**.
- **The shared folders** `/srv/edge` (the edge every app sits behind), `/srv/apps` and `/srv/data`,
  and **the app's own folders**: `/srv/apps/<app>` for its Compose project and settings, and
  `/srv/data/<app>` for its data.
- **The app's record** in `/etc/opscrew/apps/<app>.json`: its hostnames, folders and memory limits,
  which the next app's checks read.
- **The kernel setting `vm.max_map_count`** in `/etc/sysctl.d/90-opscrew.conf`, only when the app
  runs [OpenSearch](https://opensearch.org/) or [Elasticsearch](https://www.elastic.co/elasticsearch) (see [Search and analytics engines](search-and-analytics.md)).
- **The kernel settings you accepted** in the plan's `tuning`, and none without it (see
  [Tuning a server for its job](tuning.md)).

The host plan says which steps are shared with the other apps on the server and which are this
app's own. While other apps are there, a shared part that is in place stays as it is.

SSH and firewall changes run under a safety switch: before the change, the server schedules its own
undo; afterwards OpsCrew opens new SSH connections as `deploy` and as your own user, and only when
both work does it cancel the undo. If they do not work, the server puts the previous settings back
by itself, even if OpsCrew lost its connection.

A restart or reload of nftables (`systemctl restart nftables`, or `reload`) on a server whose
iptables runs on nftables, as Ubuntu 24.04's does by default, empties every iptables table, ufw's
included. OpsCrew's own tables come back by themselves, and with the Cloudflare-only filter Docker
restarts too, so its rules come back. ufw's rules don't: run `sudo ufw reload` after one.

OpsCrew changes nothing it did not list, never removes software, users, containers or files it did
not install, and records every change (and the value it replaced) in `/etc/opscrew/host.json` on
the server. If the connection drops while it works, the next `npx opscrew provision` shows only what
is still missing.

## When OpsCrew stops without changing anything

It names what it found and what you can do when:

- another web server or app already listens on ports 80 or 443 (free the ports, or use a
  Cloudflare Tunnel);
- another firewall manages the server (firewalld, or nftables rules of its own);
- Docker comes from [Snap](https://snapcraft.io/), from your distribution's package (`docker.io`) or is [Podman](https://podman.io/);
- the operating system is not one of the supported releases;
- your user needs a password for `sudo`;
- another OpsCrew app on the server already uses the app's name or one of its hostnames, or the
  apps would reach visitors in different ways (see
  [Several apps on one server](#several-apps-on-one-server));
- the app runs [MongoDB](https://www.mongodb.com/) and the server's x86 CPU lacks AVX, which MongoDB needs;
- the app runs MongoDB and the server's Linux kernel is one MongoDB doesn't start on, 6.19.0 to 7.0.13
  (see [Settings for small servers](databases.md#settings-for-small-servers));
- [encryption at rest](encryption-at-rest.md#swap) is turned on and the server has active
  unencrypted swap (turn swap off or switch to `zram`, or explicitly accept it with
  `unencryptedSwap: accepted` and type `<app>-swap`).

## Several apps on one server

You can deploy several OpsCrew apps, from different repositories, to the same server. Each is set
up by its own `npx opscrew provision`, and they share only what must be shared:

- **Each app has its own** Docker Compose project, named after the app, in `/srv/apps/<app>`, its
  own private `internal` Docker network and its own [kamal-proxy](https://github.com/basecamp/kamal-proxy)
  container (32 MB), its data in `/srv/data/<app>`, its deploy key, its record in
  `/etc/opscrew/apps/<app>.json`, its components with their memory limits, and, with the Cloudflare
  Tunnel, its own tunnel and tunnel connector (the Compose project `<app>-tunnel`). Because each
  app's containers join only its own `internal` network, a compromised container in one app cannot
  connect to another app's containers directly, cannot reach the front proxy on `opscrew-edge`, and
  cannot route to another app or forge `X-Forwarded-*` headers through its own `kamal-proxy`.
- **The front proxy is shared:** the server's reverse proxy ([Caddy](https://caddyserver.com/),
  [nginx](https://nginx.org/) with [certbot](https://certbot.eff.org/), or
  [OpenLiteSpeed](https://openlitespeed.org/); see [the reverse proxy](reverse-proxy.md)) in
  `/srv/edge` (the Compose project `opscrew-edge`) serves every app on its own hostnames, with one
  site file per app in `/srv/edge/sites/` forwarding to that app's own `kamal-proxy`. Each deploy
  brings the edge's files along and keeps the newer version, so a deploy never downgrades it, and
  only a changed edge is restarted.
- **The server's setup is shared:** Docker, the `deploy` user, SSH, the firewall, fail2ban and
  automatic updates. A later app's host plan finds them in place and changes nothing there.

Native LinuxGSM games can share the server too, with each other and with your other apps: see
[Several games on one server](game-server-agent.md#several-games-on-one-server).

A deploy or a change of one app never touches another app's containers or files, and
`npx opscrew drift` and `npx opscrew status` look only at the app of the repository you run them in.

Before any change, OpsCrew refuses an app when:

- another app on the server uses its name (or the name `opscrew-edge`, which the edge keeps);
- another app already serves one of its hostnames;
- one of them is a website with no domain (each website needs its own hostnames on a shared edge; an
  app without a website, such as a game, needs none);
- the apps would reach visitors in different ways: all websites on a server use the same one of the
  three ways below (the tunnel, behind Cloudflare's proxy with the filter, or DNS only). An app with
  [public ports](public-ports.md) needs DNS only beside it. An app with neither, such as a bot, fits
  beside all three. All apps are [at home](home-hosting.md#several-apps-on-one-server-at-home) or
  none;
- the app asks for a different proxy (`target.edge`) than the server runs. A server's proxy can be
  switched while it holds only one OpsCrew app.

Design checks the memory: the server's memory, minus the memory limits of the apps already there
(including 32 MB for each additional app's `kamal-proxy` and any tunnel connectors), OpsCrew's edge
(192 MB on Caddy) and the system (384 MB), must hold the new app's components. It warns when less
than 15% stays free. Provision runs the same check before it plans anything, so a memory limit
raised by hand in the plan that no longer fits beside the other apps is refused before any change.

All apps on the server run as the same `deploy` user, who can become root through Docker. So
whoever can change one app's deploy workflow or deploy key can reach the other apps' data and
secrets. Design warns about this whenever the server already holds another OpsCrew app, naming
each: share a server only between apps the same people may change.

A bot or a worker can come before or after a website. The website's own provision opens the web
ports, and behind Cloudflare's proxy it adds the filter. The bot's provision, removal and drift check
leave both alone while a website needs them. When the last website goes and other apps stay, its
removal closes the web ports in `ufw` and takes the filter away. A web server of your own on ports 80
or 443 keeps them open: the plan then says that OpsCrew's rules stay, and why.

When you remove an app, the others keep running. The edge goes with the last app, and when
multiple apps on the server use [Grafana Cloud](grafana-cloud.md) or
[self-hosted monitoring](monitoring.md), they share one Grafana Alloy instance (`conf.d/app-<app>.alloy`
per app, validated before it restarts) that also goes only with the last monitored app.

A further app doesn't need the server's login typed again: in its interview, choose
**A server another of your OpsCrew apps runs on** and name the folder of an app already there (see
[When the other app is on a server of yours](shared-server.md#when-the-other-app-is-on-a-server-of-yours)).
A server OpsCrew created for another app can take more apps too: see
[A second app on another app's server](shared-server.md).

## Several environments on your server

An app's [environments](environments.md) can share your server: `npx opscrew env add staging`
offers prod's server by default. Staging then runs beside prod exactly as a second app does, under
its own name `<app>-staging` (`/srv/apps/shop-staging`, `/srv/data/shop-staging`, its own record,
deploy key and hostname such as `staging.example.com`), behind the same edge. Its memory limits
count in design's check like any other app's, and there is no extra server cost.

Each environment has its own host plan, approved by its own hash; the server's shared setup is
already in place, so a second environment's plan changes only what is its own: its folders, its
record and its deploy key.
`npx opscrew destroy --env staging` removes only staging, and prod keeps running. An environment can
also go to another server of yours: answer its address when `env add` asks.

With the [server's runner](runners.md#the-servers-runner), the deploy job runs on your server
itself, so GitHub no longer reaches it over SSH.

## How visitors reach your server

The interview asks how your site is served. There are three ways:

1. **Through a Cloudflare Tunnel** (the default whenever your site is behind Cloudflare's proxy,
   also for a server with a public address, and the only way for a server the internet cannot
   reach). The server connects out to Cloudflare and opens no web port at all, so nobody can reach
   the app around Cloudflare. It needs Cloudflare Zero Trust turned on (free); see
   [The Cloudflare Tunnel](#the-cloudflare-tunnel) below. Pick this unless you have a
   reason not to.
2. **Directly behind Cloudflare's proxy, with a Cloudflare-only filter** (an explicit choice for a
   server with a public address and a domain on Cloudflare). Your domain points at the server
   through Cloudflare, and a filter lets only Cloudflare's addresses reach ports 80 and 443. The
   filter sits in Docker's own `DOCKER-USER` chain, because ports that Docker publishes bypass ufw
   and ufw rules could not limit them. It fails closed: if the filter cannot be installed when the
   server starts, Docker does not start either, so the site goes down instead of being open to
   everyone. On top of the filter, [origin protection](origin-protection.md) makes the server
   accept the app's hostnames only from Cloudflare acting for your own zone. Pick this when you
   cannot or do not want to use Cloudflare Zero Trust. When Cloudflare
   changes its address ranges, the next `npx opscrew provision` shows the update as a host plan
   change and `npx opscrew drift` reports it.
3. **Directly, DNS only** (no Cloudflare proxy, or your DNS somewhere else). The server answers
   everyone on ports 80 and 443, as any web server does, with no Cloudflare protection in front.
   Pick this only when you do not use Cloudflare. With another DNS provider you add the record
   yourself.

A computer at home can serve the site in the second or third way too, at your home connection's
own address, with your router's forwards: see [Host your app at home](home-hosting.md).

## The Cloudflare Tunnel

When the internet cannot reach your server (behind a router that doesn't forward to it), or when
you choose the tunnel for a server with a public address or at home, OpsCrew serves the app
through a **Cloudflare Tunnel**:
the server connects out to Cloudflare, and no inbound web port is opened. The firewall then allows
only SSH.

- You need a domain whose DNS is on your Cloudflare account.
- **Cloudflare Zero Trust must be turned on** for your account: open
  [one.dash.cloudflare.com](https://one.dash.cloudflare.com/), pick a team name and the Free plan.
  OpsCrew tells you when it is not on yet, and changes nothing until it is.
- The server must be allowed to connect out to Cloudflare on port 7844.
- GitHub Actions still deploys after every merge: it reaches your server's SSH through a separate
  hostname (for the app `shop` on `example.com`: `ssh-shop.example.com`) that [Cloudflare Access](https://www.cloudflare.com/zero-trust/products/access/)
  protects with a service token only your repository's deploy secrets hold. GitHub Actions gets
  only that hostname, never your server's address.
- Before you approve the infrastructure plan, OpsCrew checks it, and stops on a failure:
  - The tunnel's routes are exactly the ones OpsCrew renders for your plan (the app, SSH, and
    Portainer or Beszel when you serve them on a subdomain), each to its service on the server,
    and every other hostname gets a 404. Any other route, another tunnel, a hostname or private
    network route through a tunnel, or an origin rule that could send a request on to the SSH
    hostname, fails.
  - The only Access application on the SSH hostname, a wildcard one included, is OpsCrew's
    deploy application, and it has one policy, the deploy's: Service Auth, with the deploy's
    service token as its only include. A bypass, an "everyone" include, a second policy or a
    second application there fails.
  - The SSH hostname's DNS record is a proxied CNAME to the tunnel, never an address record.
  - Nothing in the tunnel, Access or DNS changes is left unknown until the plan is applied, but
    the ids of what the plan creates and a new server's address, and the plan forgets none of
    them (which would leave them in Cloudflare, unchecked).

  A plan that no automated check covers says so in its summary.
- The tunnel's own token (the one its connector on your server uses) stays only on your server
  and in OpsCrew's local state on your computer. Only the Access service token is in your
  repository's deploy secrets.
- While you run `npx opscrew provision`, your computer must reach the server directly (on the same
  network, or through your VPN).

Switching an existing deployment between serving directly and the tunnel runs as two applies:
OpsCrew first removes the old DNS records (you confirm with the app's name), then adds the new
ones. For the commands in a script, see [In scripts](#in-scripts).

### Cloudflare token permissions

Your `CLOUDFLARE_API_TOKEN` needs Zone → Zone → Read, Zone → DNS → Edit, Zone → Config Rules → Edit,
Zone → Zone WAF → Edit, Zone → SSL and Certificates → Edit and Zone → Zone Settings → Edit, as for
every OpsCrew deployment (the rules OpsCrew keeps in your zone, see
[Your domain on Cloudflare](cloudflare.md), then [origin protection](origin-protection.md) behind
Cloudflare's proxy and the [minimum TLS version](tls-and-caa.md#the-minimum-tls-version)). Tunnel
mode (and a Portainer subdomain) also needs:

- Account → Cloudflare Tunnel → Edit
- Account → Access: Apps and Policies → Edit
- Account → Access: Service Tokens → Edit
- Account → Access: Organizations, Identity Providers, and Groups → Edit

## The server's host key

The first time OpsCrew connects, you confirm the server's SSH host key fingerprint (or pass it
[in a script or job](#the-host-key-in-a-script-or-job)). OpsCrew pins it for this project. If the server ever presents a different
key, every command stops with a warning and changes nothing: someone may be intercepting the
connection. If you reinstalled the server or replaced its keys yourself, check the new fingerprint
on the server and run the command again with `--host-key` and that fingerprint.

### The host key in a script or job

Without a terminal nobody can confirm the key, so you give the fingerprint you checked. OpsCrew never
trusts a server only because it answered first. Read the fingerprint on the server itself, for
example in your provider's web console, and use the `SHA256:…` part:

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Then give it in one of two ways:

- **`OPSCREW_HOST_KEY`:** for every command of a job that connects to a server of yours.
- **`--host-key`:** for one command, where the command has that flag. It wins over the variable.

Both take one fingerprint for the app's server, or a comma-separated list when the app has
[extra servers](split-placement.md) of yours. An extra server's entry starts with its name in the plan:

```bash
export OPSCREW_HOST_KEY="SHA256:<app's server>,data=SHA256:<server data>"
```

The command reads the keys the server presents. When one has your fingerprint, OpsCrew logs in and
pins it. It stops, before it logs in and without changing anything, when:

- the server presents no key with that fingerprint (it names both);
- a key is pinned already and the variable names another one. A variable can outlive the server it was
  written for, so only `--host-key` replaces a pinned key;
- an entry is malformed, given twice, or names a server the plan doesn't have;
- the entry is for a server OpsCrew created: OpsCrew pins that key itself.

A complete GitHub Actions job on a fresh runner. The address, the user and the key are the job's
secrets, and the fingerprint is a repository variable. Don't commit the fingerprint: whoever can push
could then choose the server your job trusts.

```yaml
jobs:
  status:
    runs-on: ubuntu-latest
    env:
      OPSCREW_HOST_KEY: ${{ vars.OPSCREW_HOST_KEY }}
    steps:
      - uses: actions/checkout@v4
      - name: Say how to log in to the server
        env:
          SERVER_HOST: ${{ secrets.SERVER_HOST }}
          SERVER_USER: ${{ secrets.SERVER_USER }}
          SERVER_SSH_KEY: ${{ secrets.SERVER_SSH_KEY }}
        run: |
          mkdir -p ~/.ssh
          (umask 077; printf '%s\n' "$SERVER_SSH_KEY" > ~/.ssh/app_server)
          cat > "$RUNNER_TEMP/answers.yaml" <<EOF
          provider: own
          server.host: $SERVER_HOST
          server.port: 22
          server.user: $SERVER_USER
          server.key: ~/.ssh/app_server
          server.home: no
          server.reachable: true
          server.serve: proxy
          EOF
          npx opscrew interview --answers "$RUNNER_TEMP/answers.yaml"
      - run: npx opscrew status
```

Give the same `server.*` answers as on your computer ([Step by step](#step-by-step)).

The fingerprint replaces only the confirmation. These still need the
[recovery copy](secrets-recovery.md), restored with
`npx opscrew secrets restore --from-env --use-copy` instead of the interview step
([State across ephemeral runners](actions-runs.md#state-across-ephemeral-runners-opscrew_recovery_key)):

- commands that log in with the project's deploy key, such as `opscrew addon status`;
- commands that need the infrastructure state or the generated passwords, such as `opscrew provision`
  on an app that is already deployed;
- the logins of extra servers, which `opscrew design` asks for only in a terminal.

A recovery copy also has the keys pinned when it was made, so such a job needs the variable only for a
server added since.

## Where your server's address is kept

The address, SSH port, user, key path and the pinned host key are kept on your computer only, in
`.opscrew/server.json` (which `opscrew init --fix` adds to `.gitignore`). They never go into
`opscrew/plan.yaml`, other files in your repository, pull requests or commit messages. GitHub
Actions gets the address it deploys to as an encrypted deploy secret; with the Cloudflare Tunnel
it gets only the SSH hostname behind Cloudflare Access instead, never the server's address, and a
[server at home](home-hosting.md) gives GitHub no address at all. On Bitbucket, the pipeline file holds the server's address and host
key, so everyone who can read the repository sees them ([more](bitbucket.md)). If
`.opscrew/server.json` is damaged, fix it rather than deleting it: it holds the host key you
confirmed.

OpsCrew does not use records that came with the repository. If Git tracks files in `.opscrew/`,
commands that use them stop and say how to go on:

- **The app is yours:** `git rm -r --cached .opscrew` takes the files out of Git and keeps them on
  this computer; then run `npx opscrew init --fix` and commit. Git still deletes them on every other
  computer that pulls the commit, and `npx opscrew secrets restore` brings them back there from the
  [recovery copy](secrets-recovery.md). The earlier commits still hold them.
- **Someone you work with set it up:** ask them to do that. Don't delete the records yourself: your
  commit would delete them on their computer too.
- **It is a stranger's repository:** `git rm -r .opscrew` removes their records, and you start with
  `npx opscrew interview`.

Records that Git doesn't track can come from elsewhere too, a downloaded archive for example. When
they name a server, a Portainer, a Kubernetes cluster or a key (`server.json`, `recovery.json`,
`kubernetes.<environment>.json`, or a link), OpsCrew uses them only when it has run in the folder
before they were there, which it notes in `~/.opscrew/local-state`, or has a folder for the project
in `~/.opscrew/projects`. Otherwise it stops and says how to go on. In a Git repository, other
records that Git doesn't track, such as a saved plan, are used as they are; where Git can't say (no
repository), every record but a scan's needs the same. A CI job that brings its own saved
`.opscrew/` [says so](actions-runs.md#a-saved-opscrew-folder). In a Git checkout where Git can't
answer (Git isn't installed, or its index is damaged), records that name a server or an account
stop every time, because a pull may have brought them; `git status` there shows what to fix.

## Day to day

- `npx opscrew status` lists the app's components and whether each runs, the server's proxy, each
  certificate's expiry and the state of the [recovery copy](secrets-recovery.md).
- `npx opscrew drift` compares the server with what OpsCrew set up (SSH settings, firewall rules,
  the deploy user, runtime files and the app's components) and Cloudflare with the plan, and
  reports every difference without changing anything.
- `npx opscrew secure` checks the server's hardening and probes it from outside; `--deep` adds
  [Lynis, ssh-audit and testssl.sh](deeper-checks.md).
- `npx opscrew verify` checks the live site.
- `npx opscrew benchmark` [measures what the server can do](benchmark.md), also before the first
  provision: the interview offers it.
- `npx opscrew advise` also proposes a [kernel setting](tuning.md) when the server shows that it needs
  one.

## Backups

No provider backs up a server OpsCrew did not create, so OpsCrew takes
[snapshots of the app's data](snapshots.md) there: by hand with `npx opscrew snapshot`, on a
schedule with `npx opscrew snapshot schedule on`, and before each release. They stay in
`/srv/apps/<app>/.snapshots`, so keep an encrypted copy of each off the server too, with
`npx opscrew snapshot offsite on` (see
[An encrypted copy off the server](snapshots.md#an-encrypted-copy-off-the-server)). When the
interview says the data matters, design proposes both. The schedule needs cron on the server (on
Debian and Ubuntu: `apt install cron`).

`npx opscrew restore <id>` puts a snapshot back. A snapshot of the whole disk is refused here; your
provider's own backups or snapshots, if it has them, still cover the rest of the server.

## Removing the app, and undoing OpsCrew's changes

`npx opscrew destroy` removes only what OpsCrew set up for the app: its containers and runtime
files, its site on the edge, the deploy workflow's secrets, the DNS records or tunnel it created,
and the app's hostnames in OpsCrew's rules in your Cloudflare zone (other OpsCrew apps there keep
theirs; see [Removing an app](cloudflare.md#removing-an-app)). The other apps on the server keep
running; the shared edge goes with the last app. It asks you to type the app's name first, and
never deletes, rebuilds or reinstalls your server.

- The app's data (`/srv/data/<app>`, its snapshots in `/srv/apps/<app>/.snapshots`, a Docker game
  server's world, backups, config recovery copies and action log in `/srv/apps/<app>/game-data`,
  `game-backups`, `game-config-recovery` and `game-agent.audit.jsonl`, its Docker volumes and its
  bucket) stays unless you add
  `--delete-data`; deleting it needs the app's name typed as well. Its name stays reserved for the
  same project, which can take the kept data again.
- [Self-hosted Gitea](gitea-self-hosted.md) and self-hosted Headscale stay, also with
  `--delete-data`. While the app's plan has one of them, `destroy` stops before any change: turn it
  off first with `npx opscrew addon disable gitea` or `npx opscrew addon disable headscale` (each
  keeps its data unless you add `--delete-data`), then run `destroy` again. Data kept that way is
  named at the end, with the commands that remove it.
- `npx opscrew destroy --undo-host` also reverses OpsCrew's own changes to the server (the deploy
  user, its SSH and firewall settings, automatic updates, the runtime directories), from
  the record in `/etc/opscrew/host.json`, as a separate plan you approve. It deletes the deploy
  user OpsCrew created and its home directory, so it asks you to type the app's name again (the
  name you typed for removing the app does not count for it). Docker stays installed, because
  other software may use it. It also works after an earlier `destroy`, and only once no other
  OpsCrew app is set up on the server.
- In scripts: `npx opscrew destroy --confirm <app name>`; the undo plan then needs
  `--confirm <app name>` together with `--approve <its hash>`, which the run prints.

To move an app to or from your server (from a cloud provider, your Portainer or another server of
yours), use [`npx opscrew retarget`](retarget.md): at `--finish` it removes only the app from the
old server, never the server itself ([Your own server and your Portainer](retarget.md#your-own-server-and-your-portainer)).
A server at home is the exception: see
[Switching away from home, and removing the app](home-hosting.md#switching-away-from-home-and-removing-the-app).
