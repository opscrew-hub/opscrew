# The OpsCrew guide

One topic per page. Start with the [Quickstart](../../README.md#quickstart-deploy-from-git-to-production) if you have not deployed
an app yet.

## Where your app runs

### Cloud server providers

<!-- opscrew:generated guide-links -->
- [Deploy to Hetzner Cloud](hetzner.md)
- [Deploy to DigitalOcean](digitalocean.md)
- [Deploy to Contabo](contabo.md)
- [Deploy to OVHcloud](ovhcloud.md)
- [Deploy to Kamatera](kamatera.md)
- [Deploy to Akamai Cloud (Linode)](linode.md)
- [Deploy to Vultr](vultr.md)
- [Deploy to Scaleway](scaleway.md)
- [Deploy to UpCloud](upcloud.md)
- [Deploy to IONOS Cloud](ionos.md)
- [Deploy to netcup](netcup.md)
- [Deploy to Proxmox VE](proxmox.md)
- [Deploy to OVHcloud VPS](ovhcloudvps.md)
<!-- /opscrew:generated -->

### Managed clouds, your own servers, and sites

- [Deploy to Amazon Web Services (AWS)](aws.md)
- [Deploy to Microsoft Azure](azure.md)
- [Deploy to Google Cloud (GCP)](gcp.md)
- [Deploy to a server you already have](own-server.md)
- [Host your app at home](home-hosting.md)
- [Deploy to a Portainer you already run](portainer-target.md)
- [Deploy to a Docker Swarm in Portainer](docker-swarm.md)
- [Deploy to a Kubernetes cluster you already run](kubernetes.md)
- [Your app's production stack on your own computer](localhost.md)
- [Host your site on Cloudflare, with no server](cloudflare-hosting.md)
- [Publish your site on GitHub Pages](github-pages.md)
- [Deploy to a hosting account: cPanel, Plesk, DirectAdmin or SFTP](hosting-accounts.md)
  ([cPanel](cpanel.md), [Plesk](plesk.md), [DirectAdmin](directadmin.md), [SFTP](sftp.md))
- [Moving your app somewhere else](retarget.md)
- [Moving your app to another Cloudflare account](cloudflare-move.md)
- [dev, staging and prod: environments](environments.md)
- [Previews: a link for every pull request](previews.md)
- [Several apps in one repository](several-apps.md)
- [A second app on another app's server](shared-server.md)
- [A server of its own for a service: split placement](split-placement.md)
- [How OpsCrew sizes your server](sizing.md)
- [Scaling across servers: web and worker copies](scaling.md)
- [Your devices on the private network](private-network.md)
- [Portainer: a web UI for your containers](portainer.md)
- [Buying or connecting a domain](domains.md)
- [Your domain on Cloudflare, and several apps in one zone](cloudflare.md)
- [Bunny.net edge proxy and DNS](bunny.md)
- [Gcore edge proxy and DNS](gcore.md)
- [OpsCrew Managed DNS](managed-dns.md) (not available yet)
- [Fastly edge proxy](fastly.md)

### The providers, for tools

`npx opscrew providers` lists the cloud server providers, Cloudflare and the domain registrars
OpsCrew works with, one line each, with the variables each one needs. `npx opscrew providers --json`
prints them as a catalogue for tools, such as a guided start:

- **For each provider:** its kind, name, sign-up, console, pricing and guide pages, and its credentials: the
  variables, which ones are secrets, where to create them and how, in the words `npx opscrew init`
  uses.
- **For a cloud server provider:** its currency, how it bills, its locations, and its sizes with
  their prices from OpsCrew's dated built-in price list.
- **Its capabilities:** whether a size change resizes the server in place, deletion protection,
  provider backups, how snapshots are priced and whether they outlive the server, how a server
  is removed (deleted, or cancelled at the end of its term), where its firewall is (the provider's
  or on the server), and whether live prices are available. The catalogue's version is 2.
- **Suggestions:** the size design picks on each cloud provider for a small web app with
  PostgreSQL, and where it sends a static site.

It reads no token, no project and no network, so one OpsCrew version always prints the same
catalogue. Its schema is
[`provider-catalogue.schema.json`](../../packages/plan-schema/schemas/provider-catalogue.schema.json).

## How your app is built and shipped

- [Publishing your project to a Git host](publish.md)
- Repositories on [GitLab](gitlab.md), [Forgejo](forgejo.md), [Gitea](gitea.md), [Azure DevOps](azure-devops.md) and [Bitbucket](bitbucket.md)
- [Running OpsCrew in GitHub Actions](actions-runs.md)
- [Declaring your app: `opscrew/declared.yaml`](declared-app.md)
- [Apps without a web process](apps-without-web.md)
- [Public ports outside the web edge](public-ports.md)
- [How OpsCrew builds your app's image](builders.md)
- [PHP runtimes: FrankenPHP, Laravel Octane and PHP-FPM](php-runtimes.md)
- [Python runtimes: Gunicorn, Uvicorn, Granian, Hypercorn and Daphne](python-runtimes.md)
- [Ruby runtimes: Puma, Thruster and Falcon](ruby-runtimes.md)
- [JavaScript runtimes: Node.js, Bun and Deno](js-runtimes.md)
- [Elixir and Phoenix (Mix Releases)](elixir.md)
- [Compiled and JVM/CLR runtimes: Java/Kotlin, .NET, Go, and Rust](compiled-runtimes.md)
- [When a push deploys your app](when-deploys-run.md)
- [Deploys without downtime](zero-downtime.md)
- [Self-hosted runners and runner machines: where the deploy job and the build run](runners.md)
- [Release from your own computer, without a pipeline](releases-from-your-computer.md)
- [The image supply chain](supply-chain.md)
- [Keeping generated workflows up to date](workflow-updates.md)
- [The reverse proxy: Caddy, nginx or OpenLiteSpeed, and your own rules](reverse-proxy.md)

## What runs next to your app

- [What runs next to your app: components](components.md)
- [Companion services (multi-container apps)](companions.md)
- [A mail server on a server of its own: mailcow](mail-server.md)
- [Your app's email: a test, and DKIM and DMARC](app-mail.md)
- [Workers and cron jobs](workers-and-cron.md)
- [Databases](databases.md)
- [Object storage](object-storage.md), and [private download links](signed-links.md)
- [Message brokers and queues](brokers.md)
- [Search and analytics engines](search-and-analytics.md)

## Once your app runs

- [Your app's logs and resource figures](logs-and-status.md)
- [Starting, stopping and restarting your app](start-stop.md)
- [Closing your app for maintenance](maintenance.md)
- [OpsCrew's agent on the server: live logs for the dashboard](server-agent.md)
- [Game-server action agent: bounded day-to-day actions](game-server-agent.md)
- [Advice on size, cost and upkeep](advise.md)
- [Measuring a server: `opscrew benchmark`](benchmark.md)
- [Tuning a server for its job](tuning.md)
- [Alerts: the scheduled check](alerts.md)
- [When a deploy fails, and how to recover](when-a-deploy-fails.md)
- [Rolling back a release](rollback.md)
- [Snapshots and restores](snapshots.md)
- [Beszel: charts and history for your server](beszel.md)
- [Grafana Cloud: searchable logs and metrics, free](grafana-cloud.md)
- [Self-hosted monitoring: Prometheus, Loki and Grafana on your own server](monitoring.md)
- [Self-hosted Gitea: provisioning and app integration](gitea-self-hosted.md)

## Using OpsCrew

- [AI models: Anthropic, OpenAI, Gemini and open models](ai-models.md)
- [OpsCrew in Claude Code: the plugin](claude-code-plugin.md)
- [OpsCrew in Codex: the plugin](codex-plugin.md)
- [OpsCrew in Google Antigravity: the plugin](antigravity-plugin.md)
- [OpsCrew in other AI apps: Claude Desktop, Codex, Grok Build (formerly Cursor), VS Code and Antigravity](mcp-clients.md)
- [Your provider tokens](tokens.md)
- [Reporting an OpsCrew bug from your AI app](bug-reports.md)
- [Driving the CLI from a GUI: event mode](cli-events.md)

## Contributing

- [Adding a cloud server provider](provider-packages.md)

## Security

- [Security: what OpsCrew sets up and checks](security.md)
- [Only Cloudflare reaches your server: origin protection](origin-protection.md)
- [Close public SSH](public-ssh.md)
- [Your production database from your device](database-access.md)
- [Certificates, CAA records and the minimum TLS version](tls-and-caa.md)
- [The recovery copy of your app's secrets](secrets-recovery.md)
- [Deploy secrets that stay on your server](server-secrets.md)
- [Repositories with encrypted files](encrypted-files.md)
- [Encryption at rest for your app's data](encryption-at-rest.md)
- [Rotating your app's credentials](credential-rotation.md)
- [Deeper security checks](deeper-checks.md)

## What OpsCrew adds to your repository

Everything OpsCrew sets up is a plain file in your repository, which you can read, change and keep.
For an app deployed to a new server, the main ones are:

```text
your-app/
├── Dockerfile                          your app's image, when OpsCrew writes one
├── .github/
│   ├── workflows/opscrew-deploy.yml    the deploy workflow
│   ├── workflows/opscrew-check.yml     the scheduled check
│   └── dependabot.yml                  Dependabot's update proposals
└── opscrew/
    ├── architecture.json               what analyze found in your app
    ├── ARCHITECTURE.md                 the same, for people
    ├── plan.yaml                       the setup you chose
    ├── infra/prod/                     the server, firewall and DNS as OpenTofu code
    ├── runtime/compose.yaml            what runs on the server
    ├── secrets.sops.json               the recovery copy of your secrets, encrypted to your key
    ├── SECURITY_REPORT.md              the last security check
    └── RUNBOOK.md                      how to reach, back up and remove the deployment
```

Another environment keeps its own plan, runbook, security report, runtime files and recovery copy
under `opscrew/environments/<env>/`, and its infrastructure code under `opscrew/infra/<env>/`
([environments](environments.md)).

Commit the plan with the files that come from it: `npx opscrew drift` reports generated files whose
plan isn't committed. Keep the project in a folder that isn't temporary: `npx opscrew provision`
warns when it runs from the system's temporary folder, which the system may clear.

The plan records which OpsCrew version last wrote the generated files (`deployment.generatedBy`),
and `npx opscrew drift` shows it as a note. A build of OpsCrew between two releases names itself
`<version>-dev.<commit>`, so its files never pass for a release's. Generated pipeline files carry a
one-line marker with the generator version, template revision, and pin-normalized digest so OpsCrew
can preserve hand edits and flag advisories offline ([keeping generated workflows up to
date](workflow-updates.md)).
