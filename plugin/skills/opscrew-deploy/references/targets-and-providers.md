# Targets, Providers, Components, and Proxies (Steps 3–4 Reference)

Read this reference during **Step 3 (Interview)** and **Step 4 (Design)** when deploying to a
specific target or cloud provider, or when configuring components, builders, reverse proxies, or
object storage.

## Step 3: Target-specific interview rules

### Cloud server providers

The default provider is the one whose credentials are already set in the environment
(`HCLOUD_TOKEN`, `DIGITALOCEAN_TOKEN`, all four of Contabo's `CNTB_OAUTH2_CLIENT_ID`,
`CNTB_OAUTH2_CLIENT_SECRET`, `CNTB_OAUTH2_USER` and `CNTB_OAUTH2_PASS`, all four of OVHcloud's
`OVH_ENDPOINT`, `OVH_CLIENT_ID`, `OVH_CLIENT_SECRET` and `OVH_CLOUD_PROJECT_SERVICE`, both of
Kamatera's `KAMATERA_API_CLIENT_ID` and `KAMATERA_API_SECRET`, Linode's `LINODE_TOKEN`, or
Vultr's `VULTR_API_KEY`), otherwise Hetzner Cloud; let the user choose.

### Own server (`own`)

Ask the returned server questions and pass them with the `server.` answer ids they return (address,
SSH port, user, key, whether the internet reaches the server and how the site is served):

- The key is a path to the private key file, or `agent` for the SSH agent (which also covers a key
  with a passphrase). A PuTTY key file (`.ppk`) without a passphrase works as it is. Never ask for a
  password, a passphrase or the key itself.
- The address stays on the user's computer (`.opscrew/server.json`); tool results say "your server"
  instead. Never write the address into a file, a commit or a pull request.
- How visitors reach the server, in plain words:
  - **(a)** through a Cloudflare Tunnel, the default behind Cloudflare's proxy and the only way for
    a server the internet cannot reach (no web ports open; needs Cloudflare Zero Trust, free);
  - **(b)** directly behind Cloudflare's proxy with a filter that lets only Cloudflare reach ports
    80/443, for a server with a public address (if the filter cannot load, Docker and the site stay
    down rather than open);
  - **(c)** directly with DNS only, open to everyone on 80/443 and without Cloudflare's protection.
  Recommend (a) unless the user has a reason against it. Both Cloudflare ways need a domain on the
  user's Cloudflare account.
- A server at home (`server.home`: yes by default for a private or local address): see
  **Hosting at home** below.

### What runs next to the app

- `workerCommands.<name>`: a background-job library OpsCrew found has no conventional start command
  (BullMQ, asynq, river). Ask the user for the command that starts that worker from the app's code
  (for example `node dist/worker.js`); never guess one.
- `keepExternalServices.<kind>`: the app already uses a hosted service (a hosted MongoDB,
  PlanetScale, Upstash, Neon and the like). Ask whether to keep it or let OpsCrew run one on the
  server, and pass on what running it there adds (its memory on the server, and its data on the
  server's disk). Without an answer, OpsCrew keeps the hosted one.
- `keepExternalServices.s3` and `objectStorage`: the app stores files through an S3 client. Ask
  whether to keep the storage it uses now (named when it is a known host such as Amazon S3,
  Cloudflare R2 or Supabase Storage) or let OpsCrew create a bucket (`false`), and if so where, from
  the `objectStorage` choices with their prices. Each choice says where it is offered: offer only
  those that fit the provider the user picks. Garage keeps the files on the app's server; on a cloud
  server it is offered only as the user's choice, so say that the files then live only on that
  server. Never replace the app's storage unasked: without an answer OpsCrew keeps it and plans no
  bucket. On AWS and Google Cloud there is no `objectStorage` to choose: `false` makes a private
  bucket there, which the app signs in to without keys (an S3 client on Google Cloud gets a key that
  OpsCrew makes for that bucket alone), and a new app that names no storage of its own gets one without an
  answer too. Before a deployed app gets `false`, tell the user that it looks for its files in that
  new, empty bucket, and that new copies of the version that runs may do so right after
  `opscrew provision`: they provision when nobody uploads files, copy the files as soon as the bucket
  is there (before the provision, if it is there already), then deploy, and after the deploy copy once more what is
  missing in the bucket, without overwriting what is there. An answer never moves a bucket the plan already has; moving it is a change of
  `storage.objectStorage.provider` in `opscrew/plan.yaml`, and the user moves the files.

### Existing Portainer (`portainer`)

For a Portainer the user already runs (often on a NAS such as Synology, Unraid or TrueNAS), ask the
returned `portainer.` questions instead: Portainer's HTTPS address, the environment, how new
versions reach Portainer and how visitors reach the app.

- The access token comes only from `PORTAINER_API_KEY` in the MCP server's environment. Never ask
  for it, a Portainer password or any other token in the chat; tell the user to create the token in
  Portainer (My account → Access tokens) and set it in their shell.
- When OpsCrew connects the first time (or the certificate changed), the user confirms Portainer's
  certificate fingerprint in a dialog. Never confirm it for them and never pass a fingerprint
  yourself. If the client cannot show the dialog, ask them to run `npx opscrew interview` in a
  terminal once, then continue.
- The address stays on the user's computer; tool results say "your Portainer" instead. Never write
  it into a file, a commit or a pull request.
- New versions: `updater` (recommended: a tiny updater stack asks Portainer once a minute over the
  local network; nothing opened to the internet) or `cloudflare` (GitHub Actions calls Portainer
  through Cloudflare Access at once; needs the domain on Cloudflare and Zero Trust).
- Visitors: `tunnel` (recommended with a domain on Cloudflare; no port opened), `proxy` (the user's
  own reverse proxy on a host port they choose; OpsCrew prints the DNS record and the route to set
  up and does not manage the certificate) or `caddy` (Caddy on ports 80 and 443, only when they are
  free; OpsCrew prints the DNS record to create).

### Kubernetes cluster (`kubernetes`)

For a cluster the user already runs (EKS, GKE, AKS, DOKS, k3s or another, Kubernetes 1.27 or newer),
ask the returned `kubernetes.` questions: the kubeconfig context, the one namespace the app gets,
and how visitors reach the app. Only web apps fit, with their workers and cron jobs; OpsCrew runs no
database there, so the user needs a hosted one. It never creates a cluster.

- The login comes only from the user's kubeconfig or `OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA` and
  `OPSCREW_K8S_TOKEN` in the MCP server's environment. Never ask for a token, a certificate or the
  kubeconfig's text in the chat.
- Suggest a namespace of its own for the app, never one Argo CD or Flux manages: OpsCrew refuses it.
- Visitors: `ingress` (the cluster's Ingress controller; the user points the domain at it) or
  `tunnel` (a Cloudflare Tunnel the user creates; needs the domain on Cloudflare).

### Shared hosting account (`hosting`)

For a shared hosting account the user already pays for (with cPanel, Plesk or DirectAdmin, or a host
reached only over SFTP), ask the returned `hosting.` questions. The choice is offered only when the
MCP server's environment has `OPSCREW_HOSTING_URL`, `OPSCREW_HOSTING_USER` and
`OPSCREW_HOSTING_TOKEN`, or `OPSCREW_SFTP_HOST`, `OPSCREW_SFTP_USER` and `OPSCREW_SFTP_KEY` (the
path to the key file). The panel's token reaches the whole account, every site and mailbox on it
(cPanel can't limit a token), so it stays in the user's environment: never ask for it, a password or
the SFTP key in the chat, and never write it into a file. The panel's address and user stay on the
user's computer (`.opscrew/hosting.json`).

## Step 4: Design details

### Components

Both `opscrew_design_options` and `opscrew_select_design` list what runs next to the web process:
workers (with their command and number of copies), cron jobs (in UTC), the services OpsCrew runs as
containers (databases, Valkey, or Redis 8 or Dragonfly when the app needs one, brokers, search and
analytics engines, each with its version and memory limit), SQLite on a persistent volume, and
object storage with each option's monthly price. Each option shows every component's memory limit
and its share of the server's monthly price. Pass on the licence sentences in plain words (MongoDB's
SSPL, MySQL's GPL, Redpanda's BSL and so on): they restrict offering that software as a service, not
running it for the user's own app. The user changes counts, memory, versions or the storage
provider, or turns a component off, in `opscrew/plan.yaml`; then call `opscrew_select_design` again
(it keeps those edits and checks that everything fits the server).

### Builder and deploys

`opscrew_select_design` returns who builds the image (OpsCrew's Dockerfile for Node and Python,
Buildpacks for Go, Java, .NET and Ruby, Railpack for Bun projects and the rest, or the repository's
own Dockerfile), how deploys switch, and the signing, deploy tag and image retention settings, each
with its reason; pass them on. Deploys have no downtime: the new version gets traffic only once its
health check passes. Servers under 1 GB and Portainer restart the app instead: requests wait
meanwhile, so visitors see a short pause, not an error. Tell the user that migrations must keep
working with the version still running. They change these settings in `opscrew/plan.yaml` (the
builder needs `app.build.chosen: user`); then call `opscrew_select_design` again.

### Reverse proxy (`caddy`, `nginx`, `openlitespeed`)

The server's proxy is Caddy (the default), nginx with certbot or OpenLiteSpeed with certbot
(`target.edge` in `opscrew/plan.yaml`); all three give visitors the same TLS and headers. Every app
on one server uses the same proxy, so OpsCrew refuses a different one while other OpsCrew apps are
there; with one app the switch is planned, with a short interruption it states. The user's own rules
for the app go in `opscrew/proxy/additions.caddy`, `.nginx` or `.openlitespeed`; OpsCrew checks them
before they go live and refuses unsafe ones. For an app leaving Vercel, design writes the
`vercel.json` routing rules it can translate into that file (none for OpenLiteSpeed) and lists the
ones it left out: pass that list on. A Portainer stack and previews always use Caddy, and a
Portainer stack does not use additions yet.

Caddy gets 128 MB of memory unless `target.caddyMemoryMb` in `opscrew/plan.yaml` sets another value (a whole number of MB from 64 to 4096; refused with nginx and OpenLiteSpeed). Design writes 64 for a small site alone on its server (sized for under 1,000 users) and keeps any other value the user sets. Suggest more for a busy server or one with many apps: when Caddy runs out, every site on the server goes down at once. The apps on one server share its Caddy, which keeps the largest value among them; a deploy of an app with a smaller value never lowers it while other apps are there.

Before the user picks OpenLiteSpeed, say what differs: a hostname the server doesn't serve gets a
403 page instead of a closed connection; a deploy, a rollback or a certificate renewal ends
WebSockets open longer than five minutes; every app on the server shares one request time limit
(300 s) and one request size limit; its page cache stays off unless the app opts its pages in with
`X-LiteSpeed-Cache-Control` (each deploy and rollback empties it); and its image is about 1.1 GB.

### Currencies

When the user's budget is in another currency than the provider's prices, OpsCrew converts with a
fixed approximate rate. If the user wants exact numbers, search the web for today's exchange rate,
recalculate the monthly costs with it and say which rate and date you used.

### Own server (design)

OpsCrew connects over SSH and inspects the server read-only first. The first time, the user confirms
the server's SSH host key in a dialog: tell them to compare the fingerprint with the one on the
server itself (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` in their provider's web console),
never approve it for them. If the client cannot show the dialog, ask them to run
`npx opscrew design` in a terminal once. There is one option and no price (they already pay for the
server); pass on every warning (too little memory or disk, a tunnel without a Cloudflare domain).
There is no provider backup there: OpsCrew backs up the app's data with its snapshots instead, and
for data that matters design proposes scheduled snapshots with an encrypted copy off the server
(`snapshots.schedule` and `snapshots.offsite` in the plan; see the `opscrew-snapshots` skill).
Backing up the server itself stays their responsibility.

### Existing Portainer (design)

There is one option, without a price or sizes: the app and its components as stacks in the chosen
environment, built for its architecture, with the data in named volumes. Say that OpsCrew does not
change the host (its firewall, SSH and Portainer's own security stay theirs) and that it checks
nothing about the host's memory or disk. The app's data is backed up by OpsCrew's snapshots, in the
stack's own snapshots volume; for data that matters design proposes scheduled snapshots (only the
services copied while they run) with an encrypted copy off the host (see the `opscrew-snapshots`
skill). Backing up the Portainer host itself stays their responsibility. OpenSearch and
Elasticsearch need a kernel setting on the Docker host (`vm.max_map_count`), which a stack cannot
make, so OpsCrew does not run them in Portainer: design keeps the app's own (for example a hosted
one), and a plan that asks for one stops before any change, saying how to make the setting and run
the engine by hand next to Portainer.

### Kubernetes cluster (design)

There is one option, without a price or sizes. Design reads the namespace and what the login may do,
and changes nothing. Pass on what it says:

- A login that can change the whole cluster is refused: design writes
  `opscrew/k8s/bootstrap-rbac.yaml` and no plan. The user applies that file once with their
  administrator login, gives OpsCrew the restricted login it creates, and you call design again.
- The repository must be on GitHub or GitLab. Provision opens the pull request with the pipeline, which
  builds each image, the first one too. With the domain on Cloudflare it also creates the DNS record or
  the tunnel; at another DNS provider the user adds the record it shows.
- Provision stops before any change until these are in its environment (its message says how to make
  each): a login the pods pull a private image with, and the pipeline's own login to the namespace, a
  token (`OPSCREW_K8S_CI_TOKEN`) or on EKS, GKE and AKS the cloud identity's name. Never ask for them in
  the chat.
- An app without a web process works, with `app.healthCheck`: its health is its pods and cron jobs, not
  an address.
- An app that keeps SQLite or uploaded files on disk does not fit: offer a server instead.

### Provider caveats before paying

- **Contabo:**
  - Needs all four `CNTB_OAUTH2_*` credentials (client id, client secret, API user, API password),
    and they reach the whole Contabo account: Contabo has no scoped keys.
  - Servers are bought on monthly contracts, from a dated price list (no price API). Cloud VPS 4
    has a one-time setup fee that is not in OpsCrew's price: the user checks it on Contabo's order
    page.
  - Removing the server only cancels it: Contabo bills it to the end of its term, OpsCrew shuts it
    down at once and shows the end date.
  - A plan size can't change in place. Two ways: `npx opscrew retarget --to <provider>` to another
    provider, with a short maintenance window for the data; or a new Contabo server, with downtime:
    a data snapshot with its copy off the server, `npx opscrew destroy`, design and provision the
    new size, then `npx opscrew restore <id> --from offsite --key-file <path>`.
  - No provider backups (OpsCrew's data snapshots cover the data) and no Contabo object storage (the
    bucket is Garage on the server, or Cloudflare R2).
- **OVHcloud:**
  - Needs all four `OVH_*` values: `OVH_ENDPOINT=ovh-eu` (OVHcloud Europe accounts only), a service
    account's `OVH_CLIENT_ID` and `OVH_CLIENT_SECRET`, limited by an IAM policy to the user's Public
    Cloud project, and that project's id in `OVH_CLOUD_PROJECT_SERVICE`.
  - First the user creates the Public Cloud project and activates the regions the app uses
    (Settings → Quota & Regions in the control panel): OpsCrew never activates a region.
  - Servers are billed by the hour (per second, with a one-minute minimum); deleting one stops its
    billing at once. Its snapshots outlive the server and keep billing per GB until deleted in the
    control panel.
  - No provider backups (OpsCrew's data snapshots cover the data), no resize (same two ways as
    Contabo) and no delete protection (deleting the server in the control panel deletes its disk at
    once: use `npx opscrew destroy`).
- **Kamatera:**
  - Needs `KAMATERA_API_CLIENT_ID` and `KAMATERA_API_SECRET`, an API key from the console
    (API → Keys). A key can't be limited: it reaches the whole account, so recommend a separate
    Kamatera account for OpsCrew.
  - No cloud firewall: the plan says "cloud firewall: none; server firewall: on". The server's own
    nftables firewall is the first step of its startup script (Kamatera takes a startup script, not
    cloud-init), so it applies a few seconds after the server starts, and `opscrew secure` checks it
    on the server.
  - Billed by the hour, counted by the minute, in USD. A stopped server still bills (its address and
    disk): only `npx opscrew destroy`, which terminates it, ends the cost. Whole-server snapshots
    bill per GB a month and may outlive the server.
  - No provider backups (OpsCrew's data snapshots cover the data), no resize (same two ways as
    Contabo) and no delete protection. A duplicate server Kamatera names `<name>(1)` stops OpsCrew
    until the user terminates it in the console.
- **Shared hosting account:**
  - One option, the account, without a price, with what the app gets there (hostname, PHP version,
    database, cron jobs).
  - Serves requests and runs cron jobs, nothing in between: no workers, queues, Redis, WebSockets
    served from PHP or containers.
  - An SFTP-only host takes static sites and plain PHP apps only, without a database.
  - OpsCrew never changes the account's PHP version, which every site on it shares. Where the panel
    allows it, the app's hostname gets its own version; otherwise provision stops and names the ways
    out.
  - On LiteSpeed, each release restarts every PHP process of the account for a moment, other sites'
    included.
  - Commands that need a server (`retarget`, previews, runner machines, the private network,
    Portainer and the add-ons) refuse a hosting account and say what to use instead.

## Sites with no server (`cloudflare-workers` and `github-pages`)

A static site, or a server-rendered app with a Cloudflare adapter, can run on Cloudflare's hosting
(`cloudflare-workers`, Workers with static assets) or, static only, on GitHub Pages (`github-pages`).
Both need the domain's DNS on Cloudflare, and neither takes databases, workers, cron jobs or other
server parts: design says why when a target does not fit. `opscrew_design_options` offers one option
with the provider's published price and limits; pass the limits on (and for GitHub Pages GitHub's
terms: no commercial use, the site is public, no security headers).

- **Cloudflare's hosting:** needs a second Cloudflare token holding only **Account → Workers Scripts
  → Edit**, set as `OPSCREW_CLOUDFLARE_DEPLOY_TOKEN` in the user's shell (never in chat):
  `opscrew provision` stores it as a GitHub secret for the deploy workflow. `opscrew_plan` returns
  the Worker and its custom domains as `planHash`, and the `www` redirect in the Cloudflare plan.
  `adapt` adds the framework's Cloudflare adapter when the app needs one.
- **GitHub Pages:** needs the user's GitHub token with Pages and Administration, both Read and
  write. `opscrew_plan` returns the Pages plan (`pagesPlanHash`: Pages published by the workflow and
  the custom domain, set before any DNS record points at GitHub), the site's DNS-only records
  (`planHash`) and GitHub's domain verification record (`pagesVerificationPlanHash`); pass each to
  `opscrew_apply`, which shows each in its own dialog (a Pages plan with another hash is refused).
  When OpsCrew stops for the verification value, the user adds the domain in their GitHub account's
  Pages settings, copies the TXT record's value and you pass it as `pagesVerification` (in a
  terminal `--pages-verification <value>`); it is public in DNS. Afterwards pass on the one manual
  step OpsCrew prints: clicking Verify on that page. HTTPS is enforced by a later
  `npx opscrew provision` once GitHub has issued the certificate (`opscrew_status` says when).
- **Day 2:** `opscrew_status` shows the version running, the one before and the rollback command. A
  rollback is `opscrew_rollback`, approved by the user in a dialog (without dialogs,
  `npx opscrew rollback` in the user's terminal): on Cloudflare's hosting an earlier
  Worker version with no build, on GitHub Pages a re-run of an earlier run, which rebuilds that
  commit and which GitHub allows for 30 days. On Cloudflare a promoted environment gets its source's
  exact build; GitHub Pages refuses promotion (prod only). `opscrew_secure` says that GitHub Pages
  cannot set security headers and that Cloudflare can.

## Hosting at home (`provider: own` with `server.home: true`)

A Raspberry Pi (64-bit OS), a mini PC or another Linux machine at the user's home, reached on the
home network with an SSH key, can serve the app from the home's own internet address. Before the
user chooses it:

- Say that many home internet plans restrict running servers (they check their provider's terms),
  and that videos or large downloads must not go through Cloudflare's proxy.
- How visitors reach it: `proxy` (recommended with a domain on Cloudflare: the router forwards TCP
  80 and 443, and a filter lets only Cloudflare in, so nobody sees the home's address), `dns-only`
  (the only choice without a domain on Cloudflare, and then only with a fixed address) or `tunnel`
  (no forwards, works on any connection, also without a public IPv4). Don't ask `server.reachable`
  for it. `server.sshFrom` (space-separated networks that may reach SSH) is optional: pass it only
  when the user names them, for example their VPN's network beside the home network.
- An address updater on the server keeps the site's records at the home's address every 2 minutes,
  with a Cloudflare token of its own: the user makes it at
  https://dash.cloudflare.com/profile/api-tokens with only Zone → DNS → Edit on that one zone and
  sets it as `OPSCREW_DNS_UPDATER_TOKEN` before provision. Never ask for it in chat. It goes only to
  the server, readable by root alone; say plainly that it can change any record of the zone and that
  anything with root on the server can use it, the deploy runner included.
- Design names what to set on the router: forwards of TCP 80 and 443 to the server's address on the
  home network, a DHCP reservation for it, never a forward for SSH, and, when an AAAA record is
  published, inbound TCP 80 and 443 in the router's IPv6 firewall. Pass these on; the home's public
  address is never shown behind the proxy. When design warns that the connection looks like it has
  no public IPv4 (carrier-grade NAT), offer the tunnel, or IPv6 behind the proxy
  (`target.home.ipv4: false` in `opscrew/plan.yaml`, then design again).
- SSH answers only on the home network, so provision, status and the server's checks work from
  there; away from home, `opscrew_status` says so and shows the last outside check.
- `opscrew_verify` starts the outside check on GitHub's machines (the `opscrew-outside-check.yml`
  workflow provision's pull request brings): it says which port didn't answer from outside and what
  to forward, and offers the tunnel. Only `opscrew_verify` starts it.
- New updater token: set `OPSCREW_DNS_UPDATER_TOKEN` and run `npx opscrew rotate dns-updater` in a
  terminal, then delete the old one. Destroying the app, or switching it away from home, deletes the
  records the updater kept after the user types the app's name (`--approve <hash> --confirm <app>`
  in a script); the token itself stays until they delete it at Cloudflare. A move to another
  Cloudflare account takes the new account's updater token from `OPSCREW_NEW_DNS_UPDATER_TOKEN` (the
  terminal asks for it, hidden, when unset).
