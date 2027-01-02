# Day-2 Workflows and Operations Reference

Read this reference before starting on a fresh machine or after the first deploy when helping with
domains, environments, previews, promotion, rollbacks, localhost, runner machines, monorepos,
Portainer add-on, split placement, private networks, teardown, retargeting, or Cloudflare moves.

## Preflight, drift, status, and recovery copy

- **Preflight.** On a fresh machine or clone, call `opscrew_init_check` first and help the user fix
  every item marked ✗ (tools to install, tokens to create). `npx opscrew init --fix` also adds
  `.opscrew/` to `.gitignore`.
- **Drift.** When the user asks whether anything changed, or after they worked in a cloud provider
  or Cloudflare console (or on their own server over SSH, or in Portainer), call `opscrew_drift`. It
  reports changes made outside OpsCrew (attribute names only; on their own server also its SSH,
  firewall, deploy user and runtime files; in their Portainer the app's stack file, environment
  keys, redeploy setting, registry entry and deploy branch, never a value), changes not applied yet
  and edited generated files, and changes nothing. Once the app was deployed on a server it also
  names a component of the plan with no container there, a container the plan no longer has and a
  stopped one. To undo drift the user runs `npx opscrew provision`; to keep a console change,
  `opscrew/plan.yaml` must be updated to match first.
- **Status.** `opscrew_status` shows the server's proxy, each certificate OpsCrew manages with its
  expiry (pass on any warning: fewer than 30 days left, or a failed renewal with its reason), and
  the recovery copy's state. It lists the app's components (web process, workers, cron jobs,
  services) and, once the app was deployed, whether each runs: read over SSH on a server, or through
  Portainer's API (with `PORTAINER_API_KEY`) in the user's Portainer. On the user's own server it
  reads them only after the SSH host key was confirmed once; otherwise ask the user to run
  `npx opscrew status` in a terminal.
- **Measuring a server.** When the user wants to know what a new server, or their own one before the
  first provision, can do, call `opscrew_benchmark`: they approve its plan in a dialog, its tests
  run for about five minutes or more while apps there answer more slowly, and everything it brought
  is removed. In a terminal it is `npx opscrew benchmark`. Pass `internet` only when the user asks
  for the internet speed: the result is published with the server's IP address.
- **App values (without full re-provisioning).** On an already-provisioned server or site
  deployment, do **not** re-run full `npx opscrew provision` just to change an environment variable
  or feature flag:
  - Call `opscrew_values_list` (or `npx opscrew values list`) to check every declared variable's
    `secret` flag, `source`, set/unset status (from the computer's local record), and current plain
    value when `secret: false` and `source: "user"` (secret, generated, and derived values are
    never returned).
  - For declared user-sourced **non-secret (`secret: false`)** variables, call `opscrew_values_set`
    (with `redeploy: true` when the user wants an immediate deploy) — OpsCrew asks the user in a
    dialog and updates CI secrets without wiping existing secrets. Targets whose values live
    outside CI secrets (previews, shared hosting, Portainer, localhost) are refused with guidance.
  - For **secret (`secret: true`)** or newly added variables, keep them strictly in the user's
    terminal: `npx opscrew values set <NAME>` (or `--from-file <file> --redeploy`) and
    `npx opscrew values unset <NAME>`.
- **The recovery copy.** `opscrew_secrets_status` shows when the copy was last updated, how many
  keys open it and whether it is behind. On a new computer, `opscrew_secrets_restore` rebuilds
  OpsCrew's files from it with the key file the user names (`keyFile`, a full path; never read it
  yourself). When files differ, it writes nothing and lists them by name: ask the user which side to
  keep and call it again with `onConflict`. `opscrew_secrets_rotate` makes a new key, written only
  to the `keyOut` file the user names, and proposes the re-encrypted copy in a pull request (dialogs
  approve each step); older commits stay readable with the old key. `opscrew_secrets_folder` sets a
  folder the copy is also written to, or stops it with `null`. In a terminal:
  `npx opscrew secrets status|restore|rotate|folder`.

## Getting or connecting a domain

When the user has no domain yet, call `opscrew_domain_check` with a name or a domain. It checks
availability live and returns the first-year and renewal prices with their currency, and a plain
reason for names that cannot be bought through the API (taken, premium, extensions sold only in a
registrar's dashboard). It asks Cloudflare Registrar by default; pass `registrar` (`porkbun`,
`namecheap` or `godaddy`) to ask another registrar, or `compare: true` to list the prices of every
registrar that is set up side by side, cheapest renewal first (sorted by price only, never by
anything else). Each registrar is set up with environment variables in the user's own shell or
`.env`:

- Cloudflare uses `CLOUDFLARE_API_TOKEN` with the optional Registrar permission.
- Porkbun uses `PORKBUN_API_KEY` and `PORKBUN_SECRET_API_KEY`; a domain the user already has at
  Porkbun also needs API access turned on for it in Porkbun's dashboard.
- Namecheap uses `NAMECHEAP_API_USER` and `NAMECHEAP_API_KEY`, and optionally `NAMECHEAP_USERNAME`
  and `NAMECHEAP_CLIENT_IP`. The machine's public IPv4 address must be on the API whitelist in
  Namecheap's dashboard, and Namecheap only enables API access for accounts with 20 domains, a $50
  balance or $50 spent.
- GoDaddy uses `GODADDY_API_TOKEN`, and optionally `GODADDY_PROFILE_ID` for a saved contact profile.

Buying and connecting are terminal-only on purpose; there is no tool for either. To buy, tell the
user to run `npx opscrew domain buy <domain>` in their own terminal (add `--registrar <id>` to buy
at Porkbun, Namecheap or GoDaddy): it shows the price and asks them to type the domain to confirm
(scripts need `--confirm` and `--max-price`). Afterwards OpsCrew creates the Cloudflare zone and
sets the domain in `opscrew/plan.yaml`; at Cloudflare it also turns on DNSSEC and leaves auto-renew
on, and a domain bought elsewhere still gets its DNS moved to Cloudflare (its nameservers are
switched). Both commands always end on Cloudflare: a user who wants to keep another DNS host uses
neither, and answers `dnsProvider: other` in the interview (or sets `dns.provider` for Bunny.net or Gcore). When the user already owns a domain, tell them to run
`npx opscrew domain connect <domain>`: it copies the current DNS records into a new Cloudflare zone
first, shows them for approval, then switches the nameservers. If old DNSSEC (DS) records are still
published, OpsCrew removes them through the registrar's API after approval (or the user removes them
in the registrar's dashboard when the API cannot), and the nameserver switch happens on a later
`npx opscrew domain connect <domain>` run, at least 24 hours after they are gone (the run says
when). When the user removes them by hand it can take up to three runs. Never ask the user for
tokens, API keys or contact details (name, address, email, phone): registrars use the account's own
contact, and OpsCrew never collects one.

## Environments

Beside prod, an app can have more environments (staging, dev, …), each with its own plan, state,
secrets and approvals, whose build and components follow the image: an environment built from a
branch has its own, and a promoted one copies its source's at each design; promote refuses a target
that lacks its source's services. `opscrew_env_list` shows them: where each runs, how it gets new
versions, where its deploy job runs and whether it is deployed. To add one, ask the user its few
questions (where it runs, the user's computer `localhost` included; its size; its hostname, answer
`domain`: when prod is behind Cloudflare's proxy the default is a name nobody can guess,
`<name>-<random>.<zone>`, and any other name works, also in another domain the Cloudflare token
covers, hidden only one level below its zone; a domain of its own keeps prod's cookies apart too;
whether it is built on each push to main or promoted from another environment; where its deploy job
runs: `github`, `server`, `local` or `host`, a runner machine with `runnerHost`; where its image is
built: `build` `github` or `runner`) and call `opscrew_env_add` with `name` and `answers`; it
designs it and returns its monthly cost. `opscrew_env_set` changes how it gets new versions (`from`:
`main` or another environment) and where its jobs run (`runner`, `runnerHost`, `build`). Nothing is
promoted into the user's Kubernetes cluster or out of it: such an environment follows a branch of
its own (`from: main` with `branch`).
When the user doesn't want the Git host to be able to change what runs, pass `runner` `none` with
`secrets` `server`: no pipeline deploys then, and merging deploys nothing. Each release, and each start
again (`--again`), is the user's own `npx opscrew release` in a terminal; no tool does it.
`opscrew_env_remove` removes an environment that is not deployed, only when the user asks. Every
deploy, status, drift, secrets and design tool takes `environment`: once the app has several, always
pass the one the user means (a call without it fails with the names), and in the terminal commands
you pass on add `--env <name>`, for example `npx opscrew provision --env staging`. Removing one
stays in the terminal: `npx opscrew destroy --env <name>`, then `opscrew_env_remove`.

## Previews of pull requests

Suggest them when a team reviews pull requests and the app runs on a server: each pull request from
a branch of the repository gets its own copy of the app at an address nobody can guess,
`https://pr-<number>-<random>.<domain>`, built and deployed by GitHub Actions on a small server of
its own, and removed with its data when the pull request closes. Previews need a domain of their
own: a Cloudflare zone used only for previews, never the app's (`npx opscrew domain buy <name>` buys
one, about $10 a year), behind Cloudflare's proxy with one wildcard record and one Cloudflare Origin
CA certificate, so no public certificate names a preview, there is no weekly certificate limit, and
the server's web ports accept only Cloudflare. Setup is in the user's terminal:
`npx opscrew env add preview --previews --domain <zone>` (no default; optional `--cap <n>` or
`--size <type>`, `--lifetime <days>`, `--seed <command>` or `--no-seed`, `--target own` for a server
they have with nothing else on it) designs it and shows its monthly cost; then
`npx opscrew provision --env preview`, where the user approves the plans by their hashes and types
`<app>-preview`: a standing approval for GitHub Actions to create, update and delete previews within
the recipe's bounds without asking again. The deploy-setup pull request adds the preview workflow.
The app's values for previews come from `.env.preview`: test keys only, since anyone who can push a
branch can read them. `opscrew_preview_list` with `environment` lists the previews (read-only);
their logs are `npx opscrew preview logs <n>`, removing one is `npx opscrew preview destroy <n>`
(the user types `pr-<n>`), and removing them all with their server is
`npx opscrew destroy --env preview`. The pull request's comment reports status (running, seed
failed, step failed, cap reached, recipe refusal, busy, unreachable, health timeout, build failure,
or removed). Previews never run for forks or Dependabot and have no login in front of them; each
runs its own empty databases (seeded when there is a seed), never prod's data.

**Opt-ins with fewer servers or one domain (only by the user's choice).** A server and a domain of
their own stay the default: suggest neither opt-in, and when the user asks, say what it risks before
they choose. `--share-server <env>` (for example `dev`) runs previews on that environment's server,
adding no server to the cost: anyone who can push a branch then runs code beside that environment's
data and secrets, and reaches what its server serves on its web ports, so only for an environment
with test data and test keys. It is refused for prod or a server prod runs on, a server with other
apps, without public SSH, with nginx or OpenLiteSpeed, on a private network, not yet provisioned, or
with a cap that doesn't fit. While previews run there, that environment's `destroy`, `retarget`,
proxy switch and `env remove` are refused, and `npx opscrew destroy --env preview` removes the
previews, recipe and wildcard but never the server. `--app-zone` with
`--domain previews.<app's domain>` puts previews below the app's own domain: it needs Cloudflare's
Advanced Certificate Manager on that domain (a paid add-on turned on in Cloudflare's dashboard; name
no figure) and Total TLS off, and cookies the app sets for the whole domain reach previews (and
previews can set such cookies too). It is refused without ACM, with Total TLS on, with records at or
below the domain, or for an app/environment hostname or parent. `destroy --env preview` removes the
advanced certificate; ACM stays on (and billed) until turned off in the dashboard.

## Promotion and rolling back

- **Promotion.** An environment promoted from another (for example prod from staging) gets no build
  of its own: `opscrew_promote` with `to` deploys exactly the image its source runs. To roll it
  back, call `opscrew_rollback` with that environment (without dialogs, the user runs
  `npx opscrew rollback --env <name>` in their terminal), not a promotion.
  OpsCrew checks where the image was built and that nothing waits for provision, then the user
  approves the promotion's hash in a dialog; you never approve it, and a client without dialogs gets
  the terminal command (`npx opscrew promote --to <env>`). Call `opscrew_verify` with that
  environment afterwards. Without image signing (`supplyChain.sign`) the provenance check is a
  consistency check, not a security gate: say so if the user relies on it.
- **Rolling back.** Snapshots exist only where `deploy.snapshots` is on (every environment but
  previews, prod included, by default; `deploy.keepSnapshots` versions are kept), and need this
  computer to reach the server. The snapshot taken before each release holds every service with
  data, the app's SQLite files and the databases on other servers; of the services that must stop
  for their copy, ClickHouse and Neo4j when `deploy.snapshotStop` is absent, and when it is set, the
  ones it names (Kafka, RabbitMQ, a search engine…). Uploads in object storage are never in a
  snapshot. To put data back without changing the version, or to take a snapshot before a risky
  change, follow the `opscrew-snapshots` skill.

## Closing the app for maintenance

- `opscrew_maintenance` with `action: "on"` closes an environment's app before a risky change: visitors
  get a page, and the web copies, workers and cron stop while the databases keep running. Only
  `action: "off"` opens it again; a deploy, a restore or a restart of the server leaves it closed. The
  user approves both in a dialog and types the app's name to close it. Without dialogs, the user runs
  `npx opscrew maintenance on` or `off` in their terminal.
- `action: "page"` writes `opscrew/maintenance.html` for the user to change, once, and changes nothing
  on a server. Everything it shows must be inside that one file.

## Localhost and runner machines

- **This computer (`localhost`).** Runs in Docker at `https://<app>.localhost`. Two steps stay in
  the terminal: `npx opscrew localhost trust` (shows the command that trusts OpsCrew's local CA and
  asks first; `untrust` takes it back) and, when the deploy job runs locally,
  `npx opscrew runner start --env <name>` (keeps GitHub's runner in the foreground until Ctrl+C and
  then removes it from GitHub). Such an environment has no DNS: never call `npx opscrew dns` for it.
  `opscrew_plan` returns its local plan with `localPlanHash`; pass that hash to `opscrew_apply` as
  `planHash`.
- **Runner machines.** A machine of the user's (home server, spare PC, VM with Ubuntu or Debian) can
  run environments' deploy jobs, and with `build` `runner` their builds, if its CPU matches the
  server's (x86-64). `opscrew_runner_host_add` with `name`, `user`, `host` and, unless the key is in
  the SSH agent, `keyFile` (ask the user; never a password, never read the key file): the user
  confirms its host key and approves its host plan in dialogs. `opscrew_runner_host_list` names the
  machines, never their address. Then `opscrew_env_set` with `runner` `host` and `runnerHost`, and
  `opscrew_plan` returns `runnerHostPlanHashes`, which `opscrew_apply` takes as they are. The
  production server never builds: with `runner` `server`, `build` stays `github`.
  `opscrew_runner_host_remove` only when the user asks (typed machine name in dialog; refused while
  an environment's deploy job runs there).
- **Hardening a runner machine.** Off by default: offer only when the user asks.
  `opscrew_runner_host_add` takes `harden` (`ssh`, `firewall`) and `sshFrom`;
  `opscrew_runner_host_set` takes `harden`, `noHarden` and `sshFrom`. `ssh` means key-only SSH
  logins with no passwords or root; `firewall` is OpsCrew's own nftables table that lets only
  `sshFrom` reach SSH. `sshFrom` must come from the user (never guess it; it replaces earlier
  sources). Each change goes through the host plan's dialog, and OpsCrew refuses a firewall that
  leaves out the address it connects from. `noHarden` removes only that part, and
  `opscrew_runner_host_remove` takes both off.

## Monorepos and several apps in one repository

- **Monorepos.** When the repository has several deployable folders, `opscrew_interview_questions`
  asks which one the first app is (`appDir`); ask the user, never guess.
- **An app of another repository on the same server.** The second app's interview takes the first app's
  folder; without it, `npx opscrew shares export`, `shares request` and `shares join` in the two owners'
  terminals (https://docs.opscrew.dev/shared-server/). Say that whoever can deploy one app can reach the
  other's data.
- **Several apps.** Each further app gets a key and its own folder: `opscrew_app_add` with `key` and
  `dir` (for example `docs` and `sites/docs`) checks that the folder holds an app and that none of
  the names clash, then the app has its own plans, environments, workflows, deploy secrets, state
  and approvals. `opscrew_app_list` names the apps, their folders and whether each is deployed.
  Every planning, deploy, status, drift, secrets, environment and design tool takes `app`: once the
  repository has several, always pass the one the user means (a further app's key, or `.` for the
  first app), and in terminal commands add `--app <key>`. Further apps live under
  `opscrew/apps/<key>/`. The security scan covers the whole repository. Removing a further app stays
  in the terminal first: `npx opscrew destroy --app <key>`, then `opscrew_app_remove` only when the
  user asks (typed key in dialog).

## Portainer add-on, split placement, and private network

- **Portainer add-on.** Off by default, on any server OpsCrew deploys to. `opscrew_portainer_enable`
  installs it (listening only on the server itself, reached through an SSH tunnel; an admin password
  generated on the user's computer) after the user approves the plan in a dialog; `subdomain` and
  `allowEmails` opt in to a subdomain behind Cloudflare Access. `opscrew_portainer_status` tells
  where the password file is; never read that file or print the password. To open Portainer the user
  runs `npx opscrew portainer status` in a terminal and starts the SSH tunnel it prints. Warn them
  that Portainer controls Docker (equivalent to root on the server), so keep it local unless they
  need the subdomain. `opscrew_portainer_disable` removes it and keeps its data; deleting data stays
  in the terminal (`npx opscrew portainer disable --delete-data` with typed app name).
- **A service on a server of its own (split placement).** On a cloud server or the user's own
  server, any service (database, cache, broker) can run on its own server at the same or another
  provider, or another owned server with a public address. That moves the service alone: the web process,
  workers, cron jobs and add-ons stay on the app's server. Copies of the web process and the workers on
  further servers are another feature, scaling (`app.servers` and a worker's `servers`; the guide is
  https://docs.opscrew.dev/scaling/). Call `opscrew_placement_estimate` first with service, provider, location and
  optional server type: pass on the new server's price, new monthly total and query delay (plus what
  it adds to 20 queries; say so when it warns). The user adds the server under `servers` in
  `opscrew/plan.yaml` and sets `server` on the service; `opscrew_select_design` (or
  `npx opscrew design`) checks and prices it. Servers are joined by WireGuard; services answer only
  there. Moving a live Postgres copies data in a short maintenance window (`npx opscrew provision`,
  scripts add `--allow-downtime`), and `npx opscrew provision --finish-move` deletes the old copy
  after typing the service name (`npx opscrew db retire-source` is another thing: it removes what adding
  pgvector to a database left). A Kafka or Redpanda without `login: true` has no login: say only
  the app's servers reach it.
- **A PostgreSQL standby.** A PostgreSQL can have `replica: { server }`, a standby on another
  server of the private network that the app may read from (`DATABASE_REPLICA_URL`). Only when the
  user asks to switch the app to it, call `opscrew_db_promote` (with `db` only when several
  databases have a replica): without `planHash` it returns the plan and its hash and changes
  nothing; show it to the user. Called again with that `planHash`, it promotes only after the USER
  types the standby's server name (and the old server's, when it can't be reached) in a dialog.
  Afterwards the user runs `npx opscrew provision`, merges its pull request and runs it again to
  resume the deploys; `npx opscrew db replica rebuild` in their terminal makes the old primary the
  standby again.
- **Devices on the private network.** Terminal-only on purpose (private keys never pass through
  chat, a model or a log): `npx opscrew vpn add <name>` (`--this-computer`, `--qr`),
  `npx opscrew vpn grant <device> <service>` (the device's own read-only login to a production
  database or cache; follow the `opscrew-database-access` skill, which adds `--login-file` when you are to
  query; the user's own client goes without it),
  `vpn revoke`, `vpn remove`, and `npx opscrew secure --close-public-ssh` / `--open-public-ssh`.
  An app in a Tailscale or Headscale network uses `npx opscrew vpn mesh tailscale` (or `headscale`).
  `opscrew_status` lists devices and grants; never ask for or read a device's configuration file.

## Tearing down, retargeting, and moving Cloudflare accounts

- **Tearing down.** There is no tool for it on purpose. Tell the user to run `npx opscrew destroy`
  in their own terminal: it offers a snapshot first (the database is deleted with the server), asks
  them to type the server name and removes the deploy secrets from GitHub. On Contabo it cancels
  the server instead: billed to the end of its term, shut down at once, its end date shown. On
  OVHcloud the server's billing stops, but its snapshots stay and keep billing per GB until the
  user deletes them in the control panel. On Kamatera it terminates the server, which alone ends
  its billing (a stopped server still bills); delete unwanted whole-server snapshots before it, as
  OpsCrew reaches them only through the server. The app's bucket stays, with its files, unless they
  add `--delete-data`. On their own server it never deletes or reinstalls the server: it removes
  the app and its Cloudflare records after they type the app's name, keeps the app's data unless
  they add `--delete-data`, and reverses OpsCrew's own changes to the server only with
  `--undo-host` (a separate plan they approve). OpsCrew's snapshots of the app's data stay there
  too unless they add `--delete-data`. On every target, the encrypted copies off the server stay in
  their bucket, which OpsCrew never deletes (`npx opscrew snapshot offsite off` only stops new
  uploads). In their existing Portainer it removes only what OpsCrew created (the app's stacks, its
  registry entry, the deploy secrets and the Cloudflare resources) after they type the app's name,
  never Portainer itself or another stack, and keeps the app's data volumes unless they add
  `--delete-data`. A site on Cloudflare's hosting or GitHub Pages is removed after they type the
  app's name (on GitHub Pages its DNS records first, then the site, so nobody can take the domain
  over); GitHub's domain verification record stays unless they add `--delete-verification`. On a
  hosting account it removes only what OpsCrew made there after they type the hostname; what the
  panel can't remove through its API is a step it names for the panel. On every target it also
  removes the app's hostnames from OpsCrew's shared Cloudflare rules (deleting a rule only when no
  other OpsCrew app is in it), and the account's Zero Trust organization and one-time PIN login
  stay for the other apps.
- **Moving the app somewhere else.** Moving a live app to another cloud provider, to a server the
  user owns or into their Portainer (and from any of these to another, or to AWS, Azure or Google Cloud) is
  terminal-only on purpose;
  there is no tool for it, and you must not try to perform its steps yourself. Tell the user to run
  `npx opscrew retarget --to <target>` (the server's instructions list the targets)
  in their own terminal (`npx opscrew retarget --help` explains the flags). For their own server or
  Portainer it asks the same questions as the interview (how to reach the server; Portainer's
  address, certificate and environment, and its host's public address). It prepares the new side
  next to the old one and deploys the app there, then copies the app's data in a maintenance
  window: it shows each data mount's size and the expected minutes first, and asks for each service
  whether to copy its data or start it empty (`--empty <service>` in scripts). Then it switches
  DNS. After checking the app, the user runs `npx opscrew retarget --finish` to remove the old side
  (it asks them to type the app name): an old server OpsCrew created is deleted, and from their own
  server or Portainer only the app and its data are removed, never the server or Portainer itself.
  `npx opscrew retarget --abort` restores the old deployment, but only before the DNS switch (a move to or from AWS, Azure or Google Cloud can be aborted until
  `--finish`, and loses what the app wrote there since the switch). A move to AWS, Azure or Google Cloud takes
  one PostgreSQL or MySQL database, a cache that starts empty and files in a bucket; it lists GitHub
  repository variables for the user to add before they merge its pull request. On Azure the
  domain has no HTTPS for some minutes after the switch, until a second plan that they approve binds
  it. An app moves from AWS, Azure or Google Cloud to a server too, with its database. Its files
  come along from AWS when the server's design has a bucket (`objectStorage` in the interview). On Google
  Cloud an app with a key for its bucket (an S3 client) keeps using that bucket. An app that reaches files with
  Azure's or Google Cloud's own library is refused. The bucket at the cloud stays after `--finish`, for the user
  to delete. A server at a cloud provider is billed until the move is finished. `opscrew_status` (or
  `npx opscrew status`) shows where a move stands; while it is in progress, design, provision and
  drift stop with the commands to continue, finish or abort it, so pass those on to the user.
- **A server that is gone for good.** Terminal-only too. First ask whether the provider has a backup or
  a snapshot of the whole server: restoring that in its console loses the least. Otherwise the user
  runs `npx opscrew retarget --to <target> --server-lost app` (the same provider is fine), with
  `--key-file <age key file>` when the app has encrypted copies off the server: it sets the app up on
  a new server and brings the newest copy back. A server OpsCrew created must be deleted in its
  provider's console first; one that still answers is refused. Without a copy, each part starts
  empty, and the user names each with `--empty <part>`: never suggest that before saying the data is
  lost for good. A database with a standby on another server moves there first
  (`npx opscrew db promote`). For another server of the app than its own, the user takes it out of
  `opscrew/plan.yaml` and runs `npx opscrew provision --server-lost <name>`. Never add
  `--confirm-off <name>` yourself: it is the user's word that a machine isn't theirs any more.
- **Moving the app to another Cloudflare account.** When the user wants the app's zone in another
  Cloudflare account (a new account of their own, or a company's), the app stays where it runs and
  only its Cloudflare pieces move. It is terminal-only on purpose, with no tool: every approval and
  every typed name happens in the user's own terminal, so never approve, type or pass one yourself.
  They first make the new account and its token, set it as `OPSCREW_NEW_CLOUDFLARE_API_TOKEN`
  (`CLOUDFLARE_API_TOKEN` stays the current account's), and commit what `npx opscrew provision`
  brings up to date. Then, in order:
  1. `npx opscrew cloudflare move --to <account id or exact name>` in each repository whose app is
     in the zone: it prepares the app in the new account while the current one keeps serving and
     shows each plan to approve.
  2. `npx opscrew cloudflare move --switch` once, from any of them: it asks for the domain to be
     typed. With the registrar's API keys set (`PORKBUN_API_KEY` and `PORKBUN_SECRET_API_KEY`,
     `NAMECHEAP_API_USER` and `NAMECHEAP_API_KEY`, or `GODADDY_API_TOKEN`) it changes the
     nameservers itself; at Cloudflare Registrar or another registrar it prints what to do there
     and goes on when run again. With DNSSEC on, the first run removes the DS record (Porkbun) or
     says where to turn DNSSEC off, and stops: the user runs it again after the time it prints and
     approves again. HTTPS fails until the new account's certificate is issued, usually within
     minutes; the switch shows that gap before it is approved.
  3. `npx opscrew cloudflare move --finish` in each repository: a short maintenance window when the
     app has an R2 bucket, then the current account's pieces are removed after the user types the
     app's and each bucket's name. Its last line names the files to commit and push.
  `npx opscrew cloudflare move --abort` undoes a prepare, but only before the switch changed
  anything. `opscrew_status` shows each environment's step (and the apps prepared, when the new
  token is set) and names the command to run next: pass it on to the user.
