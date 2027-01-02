---
name: opscrew-capabilities
description: Everything OpsCrew can do for an app, by what the user asks, with the tool or terminal command and the guide for each. Use for any "can OpsCrew …?", "how do I …?" or "is it possible to …?" about an app OpsCrew deployed or will deploy when no other OpsCrew skill covers it, and always before you say that OpsCrew can't do something. For example "email me when the site is down", "restart a worker", "reboot the server", "add staging", "a link for every pull request", "run it on several servers", "autoscale", "canary", "encrypt the disk", "the app is locked after a restart", "add pgvector", "a second app on the same server", "buy a domain", "when does my domain expire?", "Tailscale", "a mail server", "finish my WordPress install", "Steam asks for a code", "invite a friend to my game server", "move to another provider", "my project isn't on GitHub", "use OpsCrew in another AI app".
---

# What OpsCrew can do, by what the user asks

Look here before you tell a user that OpsCrew can't do something. Each row names the tool to call, or the
command the user runs in their own terminal because it asks for a typed confirmation, a secret or a
key. A key such as `scaling.canary` is a setting in `opscrew/plan.yaml`: the user (or you, once they agree) changes
it there, then `npx opscrew design` checks and prices it and `npx opscrew provision` applies it once the
user approves.

Every guide is at `https://docs.opscrew.dev/<guide>/` (`index` is `https://docs.opscrew.dev/` itself), and
`npx opscrew <command> --help` explains a command's options. Read the guide before you explain more than
the row says. With several apps or environments, add `--app <key>` and `--env <name>`.

A feature may not cover every target: the guide says where it works, and a command that doesn't apply
refuses with the reason and changes nothing. When nothing here fits, say that you found no such feature
in OpsCrew's guides, not that it is impossible.

## The app's data

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Can you look something up in my production database?" | `npx opscrew vpn add <name> --this-computer`, then `npx opscrew vpn grant <name> <service> --login-file`: a read-only login for your queries (the `opscrew-database-access` skill) | `database-access` |
| "Connect DBeaver, TablePlus or psql" | the same without `--login-file`: the user's client needs the password, which the terminal shows once | `database-access` |
| "Take that database access back" | `npx opscrew vpn revoke <name> <service>`, then `npx opscrew vpn remove <name>` | `database-access` |
| "I deleted some rows an hour ago" | `npx opscrew restore --drill <id> --keep`: a copy to read them from, while the app keeps everything newer (the `opscrew-snapshots` skill, "A few rows back") | `snapshots` |
| "Is my data backed up?", "restore yesterday's data" | `opscrew_snapshots`, `opscrew_restore`; `npx opscrew snapshot`, `npx opscrew snapshot list`, `npx opscrew restore <id>`, which loses everything written since (the `opscrew-snapshots` skill) | `snapshots` |
| "Back up every night", "keep a copy off the server" | `npx opscrew snapshot schedule on`, `npx opscrew snapshot offsite on --to <where>` | `snapshots` |
| "Prove that a backup restores", "delete an old backup" | `opscrew_restore` with `drill`; `npx opscrew snapshot drill schedule on`, `npx opscrew snapshot delete <id>` | `snapshots` |
| "Can I have a read replica, or a standby?", "switch to the standby" | `replica` in `opscrew/plan.yaml`; `opscrew_db_promote` or `npx opscrew db promote`, then `npx opscrew db replica rebuild` | `databases` |
| "Add pgvector, PostGIS or another extension" | `options.extensions` on the PostgreSQL service, a list such as `[vector, pg_trgm]`; which ones an existing database can take is in the guide's "Adding extensions to an existing database" | `databases` |
| "Remove the old database copy" | after pgvector was added: `npx opscrew db retire-source`; after a service moved to another server: `npx opscrew provision --finish-move`; after the whole app moved: `npx opscrew retarget --finish` | `databases`, `split-placement`, `retarget` |
| "Can my data be encrypted on the disk?", "is it?" | `npx opscrew design --encrypt-data`, on a server; `opscrew_status` says so in its `Data:` line (encrypted, locked or unlocked, what is still outside); without `dataEncryption` in `opscrew/plan.yaml` it isn't encrypted by OpsCrew | `encryption-at-rest` |
| "The app is locked after a restart" | `npx opscrew unlock` | `encryption-at-rest` |
| "Where do uploads go?", "I need a bucket", "private download links" | the interview and `opscrew_design_options` (`objectStorage`) | `object-storage`, `signed-links` |
| "Run Kafka, RabbitMQ or a search engine for me" | the design's components | `brokers`, `search-and-analytics`, `components` |

## The running app

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Is it up?", "why is it failing?", "show me the logs" | `opscrew_status`, `opscrew_logs`, `opscrew_verify`; `npx opscrew status`, `npx opscrew logs --follow`, `npx opscrew verify` | `logs-and-status`, `when-a-deploy-fails` |
| "Stop the app", "restart a stuck worker" | `npx opscrew stop`, `npx opscrew start`, `npx opscrew restart` (`--service <name>` for one part) | `start-stop` |
| "Put up a maintenance page" | `opscrew_maintenance`; `npx opscrew maintenance on`, `npx opscrew maintenance off`, `npx opscrew maintenance page` | `maintenance` |
| "Undo the last release" | `opscrew_rollback`; `npx opscrew rollback` | `rollback` |
| "Reboot the server", "updates wait for a reboot" | `npx opscrew reboot` for a server OpsCrew created (`--server-name <name>` for an extra one); on the user's own server they run `sudo reboot` with their own login, and the app starts again by itself (encrypted data needs `npx opscrew unlock` after it) | `security` |
| "Change an environment variable" | `opscrew_values_list`, `opscrew_values_set`; `npx opscrew values list`, `npx opscrew values set <NAME>`, `npx opscrew values unset <NAME>` | `environments` |
| "Is the server too small?", "can it cost less?", "tune it" | `opscrew_advise`; `npx opscrew advise`, `npx opscrew advise --apply <id>` | `advise`, `sizing`, `tuning` |
| "How fast is my server?" | `opscrew_benchmark`; `npx opscrew benchmark` | `benchmark` |
| "Tell me when it goes down", "send me an email" | the scheduled check, on for prod by default (`observability.check.enabled` elsewhere). It runs in GitHub Actions and opens a GitHub issue, or as a Worker in the user's Cloudflare account, which posts to a webhook; `observability.check.webhook` is `slack`, `discord` or `ntfy`. OpsCrew sends no email of its own: GitHub emails the repository's watchers about the issue, as their notification settings say. On another Git host only the Worker works, and nothing checks an app on this computer | `alerts` |
| "Can I have dashboards?", "keep logs for weeks" | `opscrew_addon_enable`, `opscrew_addon_status`, `opscrew_addon_disable`; `npx opscrew addon enable <name>`, `npx opscrew addon status`, `npx opscrew addon open <name>`, `npx opscrew addon disable <name>`. Self-hosted monitoring (`monitoring`) runs on a new paid server by default: say its price first; `npx opscrew addon enable monitoring --on app` puts it on the app's server when that has room | `monitoring`, `beszel`, `grafana-cloud` |
| "Run my own Git server" | `npx opscrew addon enable gitea` | `gitea-self-hosted` |
| "A web page for my containers" | `opscrew_portainer_enable`, `opscrew_portainer_status`, `opscrew_portainer_disable`; `npx opscrew portainer enable`, `npx opscrew portainer status`, `npx opscrew portainer disable` | `portainer` |
| "Can the app run on several servers?" | web copies: each extra server under `servers`, its name in `app.servers`; worker copies: its name in that worker's `servers`; the app's own server spreads the visitors at no extra cost (`scaling.loadBalancer`). The app must keep no state of its own on a server: the guide's "stateless readiness" first | `scaling` |
| "Autoscale" | `scaling.autoscale` for web copies, `scaling.workerAutoscale` for workers on a queue; the first kind starts and stops copies on servers already paid for and saves nothing, the on-demand kind creates and deletes servers within a cap | `scaling` |
| "Put the database on its own server" | `opscrew_placement_estimate`, then `servers`, and `server` on the service | `split-placement` |
| "Send 10% of visitors to the new version" | on a server only, not behind a provider's load balancer: `scaling.canary.enabled: true` and a provision first. Then `npx opscrew canary start --image <image>@sha256:<digest> --percent 10`, with the image the app's own workflow built (the deploy run's summary names its digest, for example staging's), `npx opscrew canary set --percent <n>`, `npx opscrew canary status`, `npx opscrew canary promote`, `npx opscrew canary abort` | `scaling` |
| "How do live logs reach the hosted dashboard?" | OpsCrew's agent on the server, set up by provision | `server-agent` |

## Deploying and building

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Put my app online" | the `opscrew-deploy` skill: `opscrew_scan`, `opscrew_detect`, `opscrew_interview_questions`, `opscrew_save_requirements`, `opscrew_design_options`, `opscrew_select_design`, `opscrew_render`, `opscrew_plan`, `opscrew_apply` | `index` |
| "Do it all in my terminal" | `npx opscrew init`, `npx opscrew scan`, `npx opscrew analyze`, `npx opscrew interview`, `npx opscrew design`, `npx opscrew adapt`, `npx opscrew provision` | `index` |
| "Is this computer ready for OpsCrew?" | `opscrew_init_check`; `npx opscrew init --fix` | `tokens` |
| "Where can it run, and what does each need?" | `npx opscrew providers` | `index` |
| "Use my own server, or the one at home" | the interview (`own`) | `own-server`, `home-hosting` |
| "Use my NAS, my Portainer or a Docker Swarm" | the interview (`portainer`, `own`) | `portainer-target`, `docker-swarm` |
| "Use my Kubernetes cluster" | the interview (`kubernetes`) | `kubernetes` |
| "Use the web hosting I already pay for" | the interview (`hosting`) | `hosting-accounts`, `cpanel`, `plesk`, `directadmin`, `sftp` |
| "Host a static site for free" | the interview (`cloudflare-workers`, `github-pages`) | `cloudflare-hosting`, `github-pages` |
| "Deploy to AWS, Azure or Google Cloud" | the interview; `opscrew_plugins`, `npx opscrew plugin list`, `npx opscrew plugin add <id>`, `npx opscrew plugin remove <id>` | `aws`, `azure`, `gcp` |
| "Run it on my own computer as in production" | `opscrew_env_add` with `localhost`; `npx opscrew localhost trust`, `npx opscrew localhost untrust` | `localhost` |
| "My project isn't on GitHub yet" | `npx opscrew publish --to <host>` | `publish` |
| "I use GitLab, Bitbucket, Azure DevOps, Gitea or Forgejo" | the same commands: OpsCrew reads the repository's remote | `gitlab`, `bitbucket`, `azure-devops`, `gitea`, `forgejo` |
| "Add staging", "protect staging with a password" | `opscrew_env_add`, `opscrew_env_set`, `opscrew_env_list`, `opscrew_env_remove`; `npx opscrew env add <name>`, `npx opscrew env set <name>`, `npx opscrew env list`, `npx opscrew env remove <name>` | `environments` |
| "Move staging's version to prod" | `opscrew_promote`; `npx opscrew promote --to <env>` | `environments` |
| "A link for every pull request" | `npx opscrew env add preview --previews --domain <zone>`; `opscrew_preview_list`, `npx opscrew preview list`, `npx opscrew preview logs <n>`, `npx opscrew preview destroy <n>` | `previews` |
| "Several apps in one repository" | `opscrew_app_add`, `opscrew_app_list`, `opscrew_app_remove`; `npx opscrew app add`, `npx opscrew app list`, `npx opscrew app remove <key>` | `several-apps` |
| "Put a second app on the same server" | the second app's interview, with the first app's folder on this computer. Without it: the first app's owner runs `npx opscrew shares export` and hands over the file; the second app's owner answers the interview with it and runs `npx opscrew shares request`; the first owner approves with `npx opscrew shares join`, which shows the second app's repository and its key's fingerprint. Say first: whoever can deploy one app can reach the other's data and secrets | `shared-server` |
| "Build or deploy on my own machine" | `opscrew_runner_host_add`, `opscrew_runner_host_set`, `opscrew_runner_host_list`, `opscrew_runner_host_remove`; `npx opscrew runner start`, `npx opscrew runner host add`, `npx opscrew runner host set`, `npx opscrew runner host list`, `npx opscrew runner host remove` | `runners` |
| "Why did a push not deploy?", "deploy only when this folder changes" | `npx opscrew workflows update` after a change to `cicd.skipPaths` | `when-deploys-run` |
| "Is my deploy workflow up to date?" | `npx opscrew workflows check` | `workflow-updates` |
| "Can it deploy without downtime?" | yes on a server, unless the plan has `deploy.strategy: recreate`, which stops the old version first (under 1 GB of memory, an app on SQLite, a public port); `opscrew_status` shows which one it is | `zero-downtime` |
| "Run my migrations on each deploy", "run a one-time command" | `app.releaseCommand`, such as `prisma migrate deploy`: each deploy runs it in the new image before that version gets visitors, and stops when it fails. OpsCrew has no command for a one-time run: make it a migration | `zero-downtime`, `declared-app` |
| "Can my app send email?", "why does its email not arrive?", "set up DKIM and DMARC" | on AWS, the design offers Amazon SES once the app has a domain (`email`). Elsewhere the app uses the user's own mail provider: `npx opscrew values set <NAME>` for its key. `npx opscrew mail test` sends one email from the app's server through the app's SMTP settings and says where it stops, such as at a mail port the cloud closes; the provider's HTTPS API then still works. `npx opscrew mail dns` sets DKIM or DMARC for a mail server the user runs as an app, with its domain on Cloudflare | `app-mail`, `aws`, `environments` |
| "Workers, cron jobs, a bot without a web page" | the design's components | `workers-and-cron`, `apps-without-web`, `companions` |
| "Does it support my language or framework?" | `opscrew_detect` | `builders`, `js-runtimes`, `python-runtimes`, `php-runtimes`, `ruby-runtimes`, `elixir`, `compiled-runtimes` |
| "Finish my WordPress install" | `npx opscrew wordpress install` | `php-runtimes` |
| "Tell OpsCrew my app's settings myself" | `opscrew/declared.yaml`, which wins over what OpsCrew detects; the guide lists every field | `declared-app` |
| "Open another port" | `app.publicPorts` | `public-ports` |
| "Host a mail server" | mailcow, in a repository and on a server of its own (6 GiB of memory, outgoing port 25): `mailServer` in `opscrew/declared.yaml` with `runtime: mailcow`, `hostname`, `domain` and `timezone`, then the interview, design and provision | `mail-server` |
| "Run OpsCrew in GitHub Actions" | the same commands in a workflow | `actions-runs` |

## Game servers

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Change my game server's settings" | `opscrew_game_settings`; `npx opscrew game settings` lists them and the grants to add to the plan | `game-server-agent` |
| "Let a friend manage it" | OpsCrew's agent on the server does only the actions the plan lists (`gameServer.agent.allowedActions`), and its address and token go to the user's own dashboard: a friend gets access there, never by a deploy key or a server login, which reach everything. The guide's "Where the agent's address and token go" and "What the agent can do" | `game-server-agent` |
| "Invite a friend to play" | they join with the server's address and its public port (`npx opscrew status` in the terminal shows the address); a password or a list of allowed players is one of the game's own settings | `game-server-agent`, `public-ports` |
| "Steam asks for a code" | `npx opscrew game steam-guard` | `game-server-agent` |
| "Move the game between Docker and native" | `npx opscrew game migrate` | `game-server-agent` |

## Domains and the edge

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Is this domain free?", "buy it" | `opscrew_domain_check`; `npx opscrew domain search <name>`, `npx opscrew domain buy <domain>` | `domains` |
| "Use a domain I own", "when does it expire?" | `npx opscrew domain connect <domain>`, `npx opscrew domain status`, `npx opscrew domain auto-renew on` | `domains` |
| "Point the domain at the server" | `npx opscrew dns` | `cloudflare` |
| "Move to another Cloudflare account" | `npx opscrew cloudflare move --to <account>` | `cloudflare-move` |
| "Use another CDN or DNS than Cloudflare" | yes: `dnsProvider: other` in the interview keeps the DNS where it is, and the user adds the records OpsCrew prints. For Bunny.net, Gcore or Fastly, `dns.provider` and `dns.edge`, as their guides say. Only `npx opscrew domain buy` and `npx opscrew domain connect` move a domain's DNS to Cloudflare, so don't suggest those then (OpsCrew's own Managed DNS isn't available yet) | `bunny`, `gcore`, `fastly`, `managed-dns` |
| "Use nginx", "add my own proxy rules" | the design (`edge`) | `reverse-proxy` |
| "HTTPS, certificates" | `opscrew_status` | `tls-and-caa` |

## Security and access

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Is my app secure?" | `opscrew_scan`, `opscrew_secure`; `npx opscrew secure`, `npx opscrew secure --deep` | `security`, `deeper-checks` |
| "Reach the server or a dashboard privately", "add my phone" | `npx opscrew vpn add <name>`, `npx opscrew vpn list` | `private-network` |
| "Open an admin page only for me" | `npx opscrew vpn grant <name> <page>` | `private-network` |
| "Use Tailscale" | `npx opscrew vpn mesh tailscale` | `private-network` |
| "Close SSH to the internet" | `npx opscrew secure --close-public-ssh` | `public-ssh` |
| "Hide the server behind Cloudflare" | the design | `origin-protection` |
| "A key leaked", "rotate the password" | `opscrew_credentials`; `npx opscrew rotate <name>` (the `opscrew-rotate` skill) | `credential-rotation` |
| "My laptop was stolen", "I lost my phone" | cut the device off first (`npx opscrew vpn revoke <name> <service>`, `npx opscrew vpn remove <name>`), then replace the tokens, keys and passwords it held: the `opscrew-rotate` skill, "A lost or stolen computer" | `credential-rotation`, `private-network` |
| "Where do my tokens go?" | `npx opscrew credentials set <NAME>`, `npx opscrew credentials list`, `npx opscrew credentials remove <NAME>` | `tokens` |
| "I have a new computer", "back up OpsCrew's secrets" | `opscrew_secrets_status`, `opscrew_secrets_restore`, `opscrew_secrets_rotate`, `opscrew_secrets_folder`; `npx opscrew secrets status`, `npx opscrew secrets restore`, `npx opscrew secrets folder <path>` | `secrets-recovery` |
| "Release from my own computer, not through GitHub", "GitHub must not be able to change my server" | `opscrew_env_set` with `runner` `none` and `secrets` `server`, then `npx opscrew provision`; each release is `npx opscrew release` (`--plan-only` to see it first) | `releases-from-your-computer` |
| "Let the server take only releases I signed", "my signing key was stolen" | `npx opscrew release keys --add <name>`, then `npx opscrew provision`; a stolen key goes with `npx opscrew release keys --remove <name> --add <new name>`, in the user's terminal | `releases-from-your-computer` |
| "Keep my app's secrets off GitHub" | `npx opscrew env set <env> --runner server --secrets server`, then `npx opscrew provision` | `server-secrets` |
| "My repository has encrypted files" | the scan and the design read their names only | `encrypted-files` |
| "Sign the images", "what is in my image?" | the design (`supplyChain`) | `supply-chain` |

## Changing or leaving

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Did anything change outside OpsCrew?" | `opscrew_drift`; `npx opscrew drift` | `workflow-updates` |
| "Move to another provider", "the server is gone" | `npx opscrew retarget --to <target>` | `retarget` |
| "Delete everything" | `npx opscrew destroy` | `retarget` |

## OpsCrew itself

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Use OpsCrew in another AI app" | `npx opscrew mcp install`, `npx opscrew mcp uninstall` | `mcp-clients`, `claude-code-plugin`, `codex-plugin`, `antigravity-plugin` |
| "Which AI model does it use?" | the CLI's own AI steps; the tools here use none | `ai-models` |
| "This looks like an OpsCrew bug" | `opscrew_bug_report_publish`; `npx opscrew bug-report status`, `npx opscrew bug-report search <query>`, `npx opscrew bug-report prepare`, `npx opscrew bug-report publish` (the `opscrew-deploy` skill's bug-reporting reference) | `bug-reports` |
