# Provisioning Plans, Approvals, and Secrets (Step 7 Reference)

Read this reference during **Step 7 (Provision)** whenever the plan involves multiple approval
hashes, a hosting account, an own server, an existing Portainer, object storage, a recovery copy,
origin protection, or workers/cron jobs.

## PostgreSQL rebuild plans

When `opscrew_plan` returns `postgresRebuildPlanHash`, show its downtime, risks and recovery
options. Pass that hash alone to `opscrew_apply`. The user confirms the app name for the database
switch.

## On a hosting account

Provision runs only in the user's terminal (`npx opscrew provision`); `opscrew_apply` refuses it.
With a panel it has two hosting plans, each approved by its own hash (in scripts `--approve <hash>`;
`--yes` never approves one): plan A installs OpsCrew's agent on the account and its cron line (every
minute, as the account's user), and the agent's first report builds plan B, the app's part.
`opscrew_plan` shows plan A and the DNS plan, never applies them. GitHub gets no credential to the
account: GitHub Actions builds and signs each release and pushes it to the `opscrew/release/<env>`
branch, and the agent fetches it with its own read-only deploy key, checks the signature, switches
and checks the app, so a release is live within about a minute. An SFTP-only host has one hosting
plan, and GitHub Actions uploads each release over SFTP with a key kept as a deploy secret. The
app's secrets go from the user's computer to files on the account outside the web root; GitHub never
gets them.

## The recovery copy of the app's secrets

The first provision that generates secrets makes an encrypted copy of them, of the deploy key and of
the infrastructure state, committed as `opscrew/secrets.sops.json` with OpsCrew's pull request. Only
the user's age key opens it. In a terminal OpsCrew asks for the user's own age key or where to write
a new one. Through `opscrew_apply`, ask the user for a full path outside the repository (for example
in their home folder) and pass it as `keyOut`: OpsCrew writes the new key there once and never
returns it. Tell the user to move it into their password manager and delete the file. Never read
that file, and never ask for the key itself. Without `keyOut` no copy is made yet, and the result
says so. Through the tools, a public repository's copy is never committed: OpsCrew writes only the
folder copy, if one is set, and says to run `npx opscrew provision` (or
`npx opscrew rotate recovery-key`) in a terminal, which asks.

## Origin protection

For hostnames behind Cloudflare's proxy, OpsCrew serves a Cloudflare origin certificate and requires
a client certificate only the user's zone sends, so only Cloudflare acting for their zone reaches
the server. Its changes are in the Cloudflare plan. It needs **Zone → SSL and Certificates → Edit**
and **Zone → Zone Settings → Edit** on the Cloudflare token; without them the site keeps its current
protection and the result names the missing permission.

## Workers and cron jobs

Workers and cron jobs need nothing extra: the deploy starts the services first, then the new web
version, then the workers and the cron jobs with the same image. When a new worker does not stay up,
the deploy puts the app back on the previous version and names the worker and
`docker compose logs <worker>`.

## The other plans (`otherPlanHashes`)

Some plans have no input of their own: the host plans of the app's further servers, their private
network, a storage server or monitoring, a mail server's mailcow and DNS records, the scheduled
check's key, the Cloudflare uptime check and its report, a switch to separate PostgreSQL logins,
encryption at rest and the move of the data into it, the autoscaling controller, the crash-loop
rollback, a game server's agent, how the edge provider proves itself to the server, OpsCrew Managed
DNS records, the user's own Docker Swarm, and the like. `opscrew_plan` returns their
hashes as `otherPlanHashes` and names each in `plans`. Show each plan to the user and pass the list
to `opscrew_apply` as it is; each is approved in its own dialog. In a terminal script each hash is
one more `--approve <hash>`.

Without `OPSCREW_APP_ENV_FILE`, a switch to separate PostgreSQL logins on a server is not among them:
`terminalPlanHashes` names it, and the user makes it with `npx opscrew provision` in a terminal. On
the user's own Docker Swarm a plan always waits, because applying it deploys the stack again: when
nothing changed since the last deploy, go on with `opscrew_verify`.

## The storage key (`storagePlanHash`)

When the plan keeps the app's files in a bucket on Cloudflare R2, DigitalOcean Spaces or Hetzner
Object Storage, the bucket has a plan of its own: `opscrew_plan` returns it as `storagePlanHash`,
with its changes and monthly price. Show it to the user and pass `storagePlanHash` to
`opscrew_apply` with the other hashes; it is approved in its own dialog, never with another plan. In
the user's Portainer, the stack plan follows once the bucket exists, in a dialog after that apply.
The app also needs a key the user creates in the provider's console: OpsCrew never creates one
(Spaces' and Hetzner's before the bucket, R2's after it, as a token limited to the bucket). It comes
only from the user's own terminal: `npx opscrew provision` shows the console steps and asks for it
there once, or the user sets `OPSCREW_STORAGE_ACCESS_KEY_ID` and
`OPSCREW_STORAGE_SECRET_ACCESS_KEY` in the MCP server's environment. When a tool stops because the
key is missing, pass on its steps. OpsCrew keeps the key on the user's computer like a provider
token, never in the repository or in infrastructure state. Never ask for the key in the chat. R2
also needs the Cloudflare token's **Account → Workers R2 Storage → Edit** permission. Garage, on the
user's own server or Portainer, needs no key from them: OpsCrew generates it.

## The Cloudflare plan comes first (`cloudflarePlanHash`)

When the app's domain is on Cloudflare, `opscrew_plan` also returns a Cloudflare plan with its own
hash (`cloudflarePlanHash`), approved on its own before the infrastructure plan. It lists what
OpsCrew changes in its two shared rules in the zone (the probe block for paths like `/.env` and the
strict TLS rule, each listing the hostnames of every OpsCrew app in the zone) and, when Cloudflare
Access is used, in the account's Zero Trust organization and one-time PIN login. Show it to the user
and say that the zone's other rules stay exactly as they are. Pass `cloudflarePlanHash` to
`opscrew_apply` with the other hashes (only it when `opscrew_plan` returned nothing else); without
it, the Cloudflare plan is refused. When the plan removes OpsCrew's rule (the last app's hostnames
leave it), the dialog asks the user to type the app's name. In a terminal script the Cloudflare
plan's hash is one more `--approve <hash>`, and `--yes` never approves it. When the plan stops
because a hostname is already in OpsCrew's rule for another app, pass on its explanation: OpsCrew
never takes a hostname from another app.

## On the user's own server (`hostPlanHash`)

There are two plans besides the Cloudflare plan, each approved on its own: the Cloudflare
infrastructure (DNS records, or the tunnel and Cloudflare Access in tunnel mode) and the host plan,
which lists every change OpsCrew would make on the server (Docker 28 or newer from Docker's
repository, a `deploy` user, SSH hardening, the ufw firewall, fail2ban, automatic security updates,
the shared folders `/srv/edge`, `/srv/apps` and `/srv/data`, the app's own `/srv/apps/<app>` and
`/srv/data/<app>` and its record in `/etc/opscrew/apps/<app>.json`, and `vm.max_map_count` when a
search engine needs it) and marks what is already in place. Several OpsCrew apps can share one
server: each has its own folders, and all sit behind one shared edge (Caddy and kamal-proxy in
`/srv/edge`), which goes with the last app; the host plan shows which parts are shared and which are
the app's own. Show both plans to the user. `opscrew_plan` returns `planHash` and `hostPlanHash`;
pass both to `opscrew_apply` (only `planHash` when it returned only a host plan). In a terminal the
user runs `npx opscrew provision`, or in scripts `npx opscrew provision --plan-only` and then
`--approve <infrastructure hash> --approve <host plan hash>`; `--yes` never approves either.

When other users on the server log in with a password and have no SSH key, OpsCrew stops until the
user chooses: ask them whether to turn password logins off anyway (`off`) or keep them (`keep`),
never choose for them, and pass their answer as `passwordLogins` to both `opscrew_plan` and
`opscrew_apply` (in a terminal: `--password-logins off|keep`). The host plan then shows the choice
in the dialog they approve. OpsCrew stops and changes nothing when the server already runs a web
server on ports 80/443, uses another firewall, has Docker from Snap, Podman or the distribution's
package, or when another OpsCrew app on the server already uses the app's name or one of its
hostnames; pass on its explanation. Tunnel mode and Portainer's subdomain need Cloudflare Zero Trust
turned on for the account (free plan, https://one.dash.cloudflare.com/).

## In the user's existing Portainer (`stackPlanHash`)

There are up to two plans besides the Cloudflare plan, each approved on its own: the Cloudflare
infrastructure (the tunnel, and Access in front of Portainer's webhook in `cloudflare` mode) and the
stack plan, which lists every change in Portainer (the app's stack, the updater or connector stack,
the registry entry and the repository access) and marks what is already in place. `opscrew_plan`
returns `planHash` and `stackPlanHash`; pass both to `opscrew_apply` (when it returned only a stack
plan, pass its `stackPlanHash` as `planHash`). With the Cloudflare Tunnel (web `tunnel`) or
Cloudflare redeploys (redeploy `cloudflare`) OpsCrew creates a tunnel, and the first stack plan
needs its token, which exists only after the Cloudflare plan is applied; so that stack plan is shown
in its own dialog after the Cloudflare apply. In a terminal: `npx opscrew provision`; in scripts
`--plan-only`, then `--approve <hash>` for each plan (with a new tunnel in either mode that takes
three runs); `--yes` never approves either.

- A private image needs a read-only registry token in `OPSCREW_GHCR_READ_TOKEN` and a private
  repository a read-only repository token in `OPSCREW_REPO_READ_TOKEN`, both in the user's shell. If
  the image is public, pass `publicImage: true` (`--public-image`) only when the user says so;
  `publicImage: false` (`--private-image`) switches back. After the user rotated one of those
  tokens, pass `replaceTokens` (`--replace-token repository|registry`) once.
- With a limited (non-admin) Portainer token and a private image, OpsCrew stops before any change
  and shows one-time steps (an administrator adds a `ghcr.io` registry entry, or the image is made
  public); pass them on and plan again afterwards.
- For `proxy` and `caddy` OpsCrew creates no DNS record: pass on the record it prints. Switching how
  visitors reach the app takes the site down until DNS or the proxy points at the new route.
- OpsCrew changes nothing it did not create: other stacks, volumes, registry entries and Portainer's
  own settings stay as they are.
