# What OpsCrew can do, by what the user asks

Look here before you tell a user that OpsCrew can't do something. Each row names the tool to call, or the
command the user runs in their own terminal because it asks for a typed confirmation, a secret or a
key. Every guide is at `https://docs.opscrew.dev/<guide>/`, and `npx opscrew <command> --help` explains
a command's options. With several apps or environments, add `--app <key>` and `--env <name>`.

A feature may not cover every target: the guide says where it works, and a command that doesn't apply
refuses with the reason and changes nothing. When nothing here fits, say that you found no such feature
in OpsCrew's guides, not that it is impossible.

## The app's data

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Can you look something up in my production database?", "connect DBeaver" | `npx opscrew vpn add <name> --this-computer`, then `npx opscrew vpn grant <name> <service>`: a read-only login (the `opscrew-database-access` skill) | `database-access` |
| "Take that database access back", "I lost my laptop" | `npx opscrew vpn revoke <name> <service>`, `npx opscrew vpn remove <name>` | `database-access` |
| "Is my data backed up?", "restore yesterday's data" | `opscrew_snapshots`, `opscrew_restore`; `npx opscrew snapshot`, `npx opscrew snapshot list`, `npx opscrew restore <id>` (the `opscrew-snapshots` skill) | `snapshots` |
| "Back up every night", "keep a copy off the server" | `npx opscrew snapshot schedule on`, `npx opscrew snapshot offsite on --to <where>` | `snapshots` |
| "Prove that a backup restores", "delete an old backup" | `opscrew_restore` with `drill`; `npx opscrew snapshot drill schedule on`, `npx opscrew snapshot delete <id>` | `snapshots` |
| "Can I have a read replica, or a standby?", "switch to the standby" | `replica` in `opscrew/plan.yaml`; `opscrew_db_promote` or `npx opscrew db promote`, then `npx opscrew db replica rebuild` | `databases` |
| "Add pgvector or another extension", "remove the old database copy it left" | `opscrew/plan.yaml`, then `npx opscrew provision`; `npx opscrew db retire-source` | `databases` |
| "Can my data be encrypted on the disk?", "the app is locked after a restart" | `npx opscrew design --encrypt-data`; `npx opscrew unlock` | `encryption-at-rest` |
| "Where do uploads go?", "I need a bucket", "private download links" | the interview and `opscrew_design_options` (`objectStorage`) | `object-storage`, `signed-links` |
| "Run Kafka, RabbitMQ or a search engine for me" | the design's components | `brokers`, `search-and-analytics`, `components` |

## The running app

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Is it up?", "why is it failing?", "show me the logs" | `opscrew_status`, `opscrew_logs`, `opscrew_verify`; `npx opscrew status`, `npx opscrew logs --follow`, `npx opscrew verify` | `logs-and-status`, `when-a-deploy-fails` |
| "Stop the app", "restart a stuck worker" | `npx opscrew stop`, `npx opscrew start`, `npx opscrew restart` (`--service <name>` for one) | `start-stop` |
| "Put up a maintenance page" | `opscrew_maintenance`; `npx opscrew maintenance on`, `npx opscrew maintenance off`, `npx opscrew maintenance page` | `maintenance` |
| "Undo the last release" | `opscrew_rollback`; `npx opscrew rollback` | `rollback` |
| "Reboot the server", "updates wait for a reboot" | `npx opscrew reboot` (a server OpsCrew created) | `security` |
| "Change an environment variable" | `opscrew_values_list`, `opscrew_values_set`; `npx opscrew values list`, `npx opscrew values set <NAME>`, `npx opscrew values unset <NAME>` | `environments` |
| "Is the server too small?", "can it cost less?", "tune it" | `opscrew_advise`; `npx opscrew advise`, `npx opscrew advise --apply <id>` | `advise`, `sizing`, `tuning` |
| "How fast is my server?" | `opscrew_benchmark`; `npx opscrew benchmark` | `benchmark` |
| "Tell me when it goes down" | the scheduled check, which provision sets up | `alerts` |
| "Can I have dashboards?", "keep logs for weeks" | `opscrew_addon_enable`, `opscrew_addon_status`, `opscrew_addon_disable`; `npx opscrew addon enable <name>`, `npx opscrew addon status`, `npx opscrew addon open <name>`, `npx opscrew addon disable <name>` | `monitoring`, `beszel`, `grafana-cloud` |
| "Run my own Git server" | `npx opscrew addon enable gitea` | `gitea-self-hosted` |
| "A web page for my containers" | `opscrew_portainer_enable`, `opscrew_portainer_status`, `opscrew_portainer_disable`; `npx opscrew portainer enable`, `npx opscrew portainer status`, `npx opscrew portainer disable` | `portainer` |
| "Can it run on several servers?", "autoscale" | `scaling` in `opscrew/plan.yaml`, then `npx opscrew provision` | `scaling` |
| "Put the database on its own server" | `opscrew_placement_estimate`, then `servers` in `opscrew/plan.yaml` | `split-placement` |
| "Send 10% of visitors to the new version" | `npx opscrew canary start --image <digest> --percent 10`, `npx opscrew canary set --percent <n>`, `npx opscrew canary status`, `npx opscrew canary promote`, `npx opscrew canary abort` | `scaling` |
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
| "Use my Kubernetes cluster" | `opscrew_design_options`, as the guide says | `kubernetes` |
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
| "Put a second app on the same server" | the interview; without the first app's folder `npx opscrew shares export`, `npx opscrew shares request`, `npx opscrew shares join` | `shared-server` |
| "Build or deploy on my own machine" | `opscrew_runner_host_add`, `opscrew_runner_host_set`, `opscrew_runner_host_list`, `opscrew_runner_host_remove`; `npx opscrew runner start`, `npx opscrew runner host add`, `npx opscrew runner host set`, `npx opscrew runner host list`, `npx opscrew runner host remove` | `runners` |
| "Why did a push not deploy?", "deploy only when this folder changes" | `npx opscrew workflows update` after a change to `cicd.skipPaths` | `when-deploys-run` |
| "Is my deploy workflow up to date?" | `npx opscrew workflows check` | `workflow-updates` |
| "Can it deploy without downtime?" | how every server deploy works | `zero-downtime` |
| "Workers, cron jobs, a bot without a web page" | the design's components | `workers-and-cron`, `apps-without-web`, `companions` |
| "Does it support my language or framework?" | `opscrew_detect` | `builders`, `js-runtimes`, `python-runtimes`, `php-runtimes`, `ruby-runtimes`, `elixir`, `compiled-runtimes` |
| "Finish my WordPress install" | `npx opscrew wordpress install` | `php-runtimes` |
| "Tell OpsCrew my app's settings myself" | `opscrew/declared.yaml` | `declared-app` |
| "Open another port" | `app.publicPorts` | `public-ports` |
| "Host a mail server" | `opscrew/declared.yaml`, then the design | `mail-server` |
| "Run OpsCrew in GitHub Actions" | the same commands in a workflow | `actions-runs` |

## Game servers

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Change my game server's settings", "let friends manage it" | `opscrew_game_settings`; `npx opscrew game settings` | `game-server-agent` |
| "Steam asks for a code" | `npx opscrew game steam-guard` | `game-server-agent` |
| "Move the game between Docker and native" | `npx opscrew game migrate` | `game-server-agent` |

## Domains and the edge

| The user asks, for example | Tool or terminal command | Guide |
|---|---|---|
| "Is this domain free?", "buy it" | `opscrew_domain_check`; `npx opscrew domain search <name>`, `npx opscrew domain buy <domain>` | `domains` |
| "Use a domain I own", "when does it expire?" | `npx opscrew domain connect <domain>`, `npx opscrew domain status`, `npx opscrew domain auto-renew on` | `domains` |
| "Point the domain at the server" | `npx opscrew dns` | `cloudflare` |
| "Move to another Cloudflare account" | `npx opscrew cloudflare move --to <account>` | `cloudflare-move` |
| "Use another CDN or DNS than Cloudflare" | the interview | `bunny`, `gcore`, `fastly`, `managed-dns` |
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
| "Where do my tokens go?" | `npx opscrew credentials set <NAME>`, `npx opscrew credentials list`, `npx opscrew credentials remove <NAME>` | `tokens` |
| "I have a new computer", "back up OpsCrew's secrets" | `opscrew_secrets_status`, `opscrew_secrets_restore`, `opscrew_secrets_rotate`, `opscrew_secrets_folder`; `npx opscrew secrets status`, `npx opscrew secrets restore`, `npx opscrew secrets folder <path>` | `secrets-recovery` |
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
| "This looks like an OpsCrew bug" | `opscrew_bug_report_publish`; `npx opscrew bug-report status`, `npx opscrew bug-report search <query>`, `npx opscrew bug-report prepare`, `npx opscrew bug-report publish` (`references/bug-reporting.md`) | `bug-reports` |
