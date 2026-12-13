<p align="center">
  <a href="https://app.opscrew.dev/start?plan=free"><img src="https://raw.githubusercontent.com/opscrew-hub/opscrew/main/.github/assets/opscrew-header.gif" alt="OpsCrew: open-source AI DevOps CLI and MCP server for zero-downtime deployments to Hetzner, AWS, GCP, Azure, DigitalOcean, Docker and your own VPS" width="100%"></a>
</p>

# OpsCrew: open-source AI DevOps CLI and MCP server

<p align="center">
  <a href="https://www.npmjs.com/package/opscrew"><img src="https://img.shields.io/npm/v/opscrew?label=npm" alt="OpsCrew on npm"></a>
  <a href="https://github.com/opscrew-hub/opscrew/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="Apache 2.0 License"></a>
  <a href="https://docs.opscrew.dev"><img src="https://img.shields.io/badge/docs-docs.opscrew.dev-2ea44f" alt="OpsCrew Documentation"></a>
  <a href="https://github.com/opscrew-hub/opscrew/wiki"><img src="https://img.shields.io/badge/wiki-OpsCrew%20Wiki-8A2BE2" alt="OpsCrew GitHub Wiki"></a>
  <a href="https://opscrew.dev/blog/"><img src="https://img.shields.io/badge/blog-opscrew.dev-informational" alt="OpsCrew Blog"></a>
</p>

OpsCrew takes a repository on GitHub, GitLab, Gitea, Forgejo, Bitbucket or Azure DevOps to a hardened production deployment with zero downtime, on your own cloud account or VPS. Everything it creates is a plain file committed to your repo: OpenTofu or Terraform, Docker, Caddy or nginx, and the CI/CD workflows.

> **Status: alpha.** Tested live on Hetzner Cloud and Contabo, a server you already own, an existing Portainer, Cloudflare, GitHub Pages, a cPanel account and an SFTP-only host. The other cloud server providers, Plesk and DirectAdmin are tested against fakes only so far. Expect breaking changes before 1.0.

Documentation is at [docs.opscrew.dev](https://docs.opscrew.dev), with the [GitHub Wiki](https://github.com/opscrew-hub/opscrew/wiki) and guides and benchmarks on [opscrew.dev/blog](https://opscrew.dev/blog/).

<p align="center">
  <img src="https://raw.githubusercontent.com/opscrew-hub/opscrew/main/.github/assets/opscrew-architecture.jpg" alt="OpsCrew architecture: from GitHub, GitLab, Gitea or Forgejo through the OpsCrew CLI, Claude Code, Codex and MCP (scan, analyze, design, adapt, provision, verify, secure) to Hetzner, AWS, GCP, Azure, DigitalOcean or your own VPS" width="100%">
</p>

## What OpsCrew does

OpsCrew is a CLI, a Claude Code plugin, an OpenAI Codex plugin, a Google Antigravity plugin and an
MCP server. For your app it:

- reads how the app is built: its frameworks, services and environment variables;
- asks only what it can't work out (traffic, budget, region, cloud provider and domain);
- proposes architectures with an estimated monthly cost before it creates anything;
- opens pull or merge requests that add the Dockerfiles, OpenTofu or Terraform, CI/CD workflows, a security report and a runbook to your repo;
- provisions, hardens and checks the server, domain, TLS and CI/CD, and only after you approve the exact plan.

There's no control-plane server to run and no proprietary runtime. If you stop using OpsCrew, your deployment keeps running as it is.

`npx opscrew scan` is a free security scanner that needs no AI. It checks your repository for leaked secrets, exposed Supabase or Firebase data and risky configuration.

## Hosted dashboard (optional)

The CLI is free and open source (Apache-2.0). OpsCrew also offers a hosted dashboard, a shared web UI across projects and teams with an overview, alerts, drift and security checks, approvals and cloud spend forecasts ([pricing and plans](https://opscrew.dev/pricing/)).

https://github.com/user-attachments/assets/fdc8e119-b5ca-4db2-8d8d-fbdfdefa5ec2

## Supported clouds, Git platforms and edge proxies

### Cloud servers and managed clouds

- Cloud server providers, built in: <!-- opscrew:generated readme-clouds -->[Hetzner Cloud](https://docs.opscrew.dev/hetzner/), [DigitalOcean](https://docs.opscrew.dev/digitalocean/), [Contabo](https://docs.opscrew.dev/contabo/), [OVHcloud](https://docs.opscrew.dev/ovhcloud/), [Kamatera](https://docs.opscrew.dev/kamatera/), [Akamai Cloud (Linode)](https://docs.opscrew.dev/linode/), [Vultr](https://docs.opscrew.dev/vultr/), [Scaleway](https://docs.opscrew.dev/scaleway/), [UpCloud](https://docs.opscrew.dev/upcloud/), [IONOS Cloud](https://docs.opscrew.dev/ionos/), [netcup](https://docs.opscrew.dev/netcup/), [Proxmox VE](https://docs.opscrew.dev/proxmox/), and [OVHcloud VPS](https://docs.opscrew.dev/ovhcloudvps/)<!-- /opscrew:generated -->.
- [AWS](https://docs.opscrew.dev/aws/), [Google Cloud](https://docs.opscrew.dev/gcp/) and [Microsoft Azure](https://docs.opscrew.dev/azure/), through official provider plugins (`npx opscrew plugin add aws`, `gcp` or `azure`) that design with each cloud's managed services. On AWS that means Lambda web functions, Lightsail containers, ECS on Fargate or EC2, EC2 with Docker Compose, RDS, ElastiCache Valkey, S3 with CloudFront and CloudWatch.
- Servers you run yourself: [a VPS you already own](https://docs.opscrew.dev/own-server/), [a computer at home](https://docs.opscrew.dev/home-hosting/), [an existing Portainer](https://docs.opscrew.dev/portainer-target/) (or a [Portainer OpsCrew installs](https://docs.opscrew.dev/portainer/)), and [your own computer's Docker](https://docs.opscrew.dev/localhost/).
- Serverless, static and shared hosting: [Cloudflare](https://docs.opscrew.dev/cloudflare-hosting/), [GitHub Pages](https://docs.opscrew.dev/github-pages/), and [cPanel, Plesk, DirectAdmin or SFTP-only](https://docs.opscrew.dev/hosting-accounts/) hosting accounts.
- `npx opscrew providers --json` prints the providers, regions, server sizes and built-in prices as JSON.

### Git platforms and CI/CD

- [GitHub](https://docs.opscrew.dev/when-deploys-run/): GitHub Actions, GHCR and pull request previews.
- [GitLab](https://docs.opscrew.dev/gitlab/), on GitLab.com or self-managed: `.gitlab-ci.yml`, the GitLab Container Registry, merge request previews and self-hosted GitLab Runners.
- [Gitea](https://docs.opscrew.dev/gitea/), including a [Gitea OpsCrew sets up for you](https://docs.opscrew.dev/gitea-self-hosted/), and [Forgejo](https://docs.opscrew.dev/forgejo/).
- [Bitbucket Cloud](https://docs.opscrew.dev/bitbucket/), with Bitbucket Pipelines.
- [Azure DevOps](https://docs.opscrew.dev/azure-devops/), Services or Server, with Azure Pipelines and your own container registry.
- Optional [self-hosted runners](https://docs.opscrew.dev/runners/) that build and deploy on your own server or workstation.

### Edge proxies and DNS

- [Cloudflare](https://docs.opscrew.dev/cloudflare/): DNS, several apps in one zone, origin protection and [moving to another account](https://docs.opscrew.dev/cloudflare-move/).
- [Bunny.net](https://docs.opscrew.dev/bunny/), [Gcore](https://docs.opscrew.dev/gcore/) and [Fastly](https://docs.opscrew.dev/fastly/) as edge proxies and DNS.

## Features

### Deploys with zero downtime, and rollbacks

<p align="center">
  <img src="https://raw.githubusercontent.com/opscrew-hub/opscrew/main/.github/assets/opscrew-zero-downtime-deploy-flow.jpg" alt="OpsCrew's deploy flow with kamal-proxy behind Caddy: one-off database migrations, a 60-second health check on the new copy, 30 seconds of draining for the old copy, and a check from outside with rollback by image digest" width="100%">
</p>

- [Deploys with zero downtime](https://docs.opscrew.dev/zero-downtime/): `kamal-proxy` behind Caddy, nginx or OpenLiteSpeed switches traffic only to a healthy release, after one-off migrations, and a check from outside confirms the domain answers.
- [Rollbacks](https://docs.opscrew.dev/rollback/): `npx opscrew rollback` puts the previous image back by digest, with no rebuild, and pauses deploys until you resume them.
- [Container builds](https://docs.opscrew.dev/builders/): non-root, pinned images from OpsCrew's Dockerfiles, Buildpacks, Railpack or your own Dockerfile.
- [Image supply chain](https://docs.opscrew.dev/supply-chain/): SBOM, provenance, optional signing, Dependabot and deploy tags.
- [Reverse proxy](https://docs.opscrew.dev/reverse-proxy/): Caddy, nginx or OpenLiteSpeed, with your own rules.

### Scaling, monorepos and environments

- [Scaling across servers](https://docs.opscrew.dev/scaling/): run web and worker copies on several servers.
- [Split placement](https://docs.opscrew.dev/split-placement/): put a database or a heavy service on a server of its own.
- [Several apps](https://docs.opscrew.dev/several-apps/) from one repository, or [a second app on another app's server](https://docs.opscrew.dev/shared-server/).
- [Environments](https://docs.opscrew.dev/environments/): promote the same tested image from `dev` to `staging` to `prod`, with [pull request previews](https://docs.opscrew.dev/previews/).

### Server hardening, private networking and security

- [Hardening](https://docs.opscrew.dev/security/): firewall, SSH settings, security reports and [deeper checks](https://docs.opscrew.dev/deeper-checks/).
- [A private network](https://docs.opscrew.dev/private-network/) for your servers and devices: [close public SSH](https://docs.opscrew.dev/public-ssh/) and [reach the production database from your device](https://docs.opscrew.dev/database-access/).
- [Cloudflare origin protection](https://docs.opscrew.dev/origin-protection/) and [TLS certificates and CAA](https://docs.opscrew.dev/tls-and-caa/).
- [An encrypted recovery copy of your secrets](https://docs.opscrew.dev/secrets-recovery/) (`secrets.sops.json`) and [credential rotation](https://docs.opscrew.dev/credential-rotation/) (`npx opscrew rotate`).

### Databases, queues, monitoring and backups

- [Databases](https://docs.opscrew.dev/databases/): PostgreSQL, MySQL, MariaDB, MongoDB and SQLite, plus [object storage](https://docs.opscrew.dev/object-storage/) (Cloudflare R2, your cloud provider's own object storage where OpsCrew offers it, or Garage).
- [Workers, brokers and search](https://docs.opscrew.dev/components/): [workers and cron jobs](https://docs.opscrew.dev/workers-and-cron/); [Valkey, Redis 8, Dragonfly, RabbitMQ, NATS, Kafka and Redpanda](https://docs.opscrew.dev/brokers/); [OpenSearch, Elasticsearch, Meilisearch, Typesense, ClickHouse and Neo4j](https://docs.opscrew.dev/search-and-analytics/).
- [Monitoring on your own servers](https://docs.opscrew.dev/monitoring/) with Prometheus, Loki and Grafana, or free [Grafana Cloud](https://docs.opscrew.dev/grafana-cloud/) and [Beszel](https://docs.opscrew.dev/beszel/), with [scheduled alerts](https://docs.opscrew.dev/alerts/) to Slack, Discord or ntfy and the [OpsCrew server agent](https://docs.opscrew.dev/server-agent/) for live logs in the dashboard.
- [Snapshots and restores](https://docs.opscrew.dev/snapshots/) of your servers, from OpsCrew.

<a id="quickstart"></a>

## Quickstart: deploy from Git to production

You need Node.js 22.9 or later (24.15 or later for post-quantum recovery keys), `git`, OpenTofu or Terraform, a Git repository on one of the platforms above, and your cloud provider's API token. For a custom domain's DNS add `CLOUDFLARE_API_TOKEN`, plus a Git token (`GITHUB_TOKEN` or `gh`, or `GITLAB_TOKEN` or `glab`). An AI model key is optional: [`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`, or an open model on your own server](https://docs.opscrew.dev/ai-models/). Without one, pass `--no-ai` to `analyze` and `adapt`, and everything runs free.

Run these in your app's repository, in order:

```bash
npx opscrew init       # Check tools/tokens and add .opscrew/ to .gitignore (free)
npx opscrew analyze    # Detect frameworks, services, and env vars (free with --no-ai)
npx opscrew interview  # Answer traffic, budget, region, provider, and domain questions (free)
npx opscrew design     # Propose architectures with estimated monthly cloud cost (free)
npx opscrew adapt      # Open a PR/MR preparing Dockerfile, .dockerignore, .env.example & /api/health
# Merge the adapt PR/MR, then: git checkout main && git pull
npx opscrew provision  # Approve the exact infra plan, create the server, and open the deploy PR/MR
npx opscrew verify     # Check that the app is up, healthy, and served over TLS (free)
npx opscrew secure     # Audit server hardening and write the security report (free)
```

To install it once instead of fetching it with `npx` each time, run `npm install -g opscrew`, then `opscrew init`, `opscrew analyze` and so on.

### What OpsCrew adds to your repository

Every file OpsCrew generates is plain text you can read, edit and keep:

```text
your-app/
├── Dockerfile                          # Your app's image, when OpsCrew writes one
├── .github/workflows/                  # (or .gitlab-ci.yml / Gitea / Forgejo workflows)
│   ├── opscrew-deploy.yml              # Zero-downtime deploy workflow
│   └── opscrew-check.yml               # Scheduled uptime, TLS & disk check
└── opscrew/
    ├── architecture.json               # Detected stack & services (ARCHITECTURE.md for humans)
    ├── plan.yaml                       # The deployment plan you approved
    ├── infra/prod/                     # Server, firewall & DNS as OpenTofu code
    ├── runtime/compose.yaml            # Production containers & reverse proxy
    ├── secrets.sops.json               # Encrypted recovery copy of your secrets
    ├── SECURITY_REPORT.md              # Latest hardening & security audit
    └── RUNBOOK.md                      # How to reach, back up & remove the deployment
```

## OpsCrew in Claude Code, OpenAI Codex, Google Antigravity, Grok Build (formerly Cursor) and VS Code

The same workflow, with the same approvals, runs inside your AI coding assistant.

Claude Code plugin ([guide](https://docs.opscrew.dev/claude-code-plugin/), [plugin README](https://github.com/opscrew-hub/opscrew/tree/main/plugin)):

```text
/plugin marketplace add opscrew-hub/opscrew
/plugin install opscrew@opscrew
```

OpenAI Codex plugin, for the Codex CLI and the ChatGPT desktop app ([guide](https://docs.opscrew.dev/codex-plugin/)):

```bash
codex plugin marketplace add opscrew-hub/opscrew
codex plugin add opscrew@opscrew
```

Google Antigravity plugin, for the Antigravity App, CLI, IDE and VS Code extension ([guide](https://docs.opscrew.dev/antigravity-plugin/)):

```bash
agy plugin install ./opscrew/plugin
```

The MCP server, for Claude Code, Claude Desktop, Codex, Grok Build, VS Code and Google Antigravity in one step ([OpsCrew in other AI apps](https://docs.opscrew.dev/mcp-clients/)):

```bash
npx opscrew mcp install
```

## How OpsCrew compares

| Capability | OpsCrew | Coolify / Dokploy | Kamal | Vercel / Render |
| --- | --- | --- | --- | --- |
| Control-plane server required | No (runs locally or in CI) | Yes (an always-on UI server) | No (CLI over SSH) | Run by the vendor |
| Plain IaC and CI/CD in your repo | Yes (OpenTofu and CI workflows) | Kept in the panel's database | Config YAML only | Managed by the platform |
| Clouds and Git platforms | 11 cloud server providers, AWS, Google Cloud and Azure; GitHub, GitLab, Gitea, Forgejo, Bitbucket and Azure DevOps | Any VPS and Git | Any VPS | The vendor's cloud |
| Deploys with zero downtime | Built in (`kamal-proxy` with Caddy or nginx) | Built in | Built in (`kamal-proxy`) | Built in |
| Server hardening and secret scan | Built in (`opscrew scan` and `secure`) | Basic | Manual | Managed |
| Claude Code, Codex and MCP | Yes (plugins and an MCP server) | Yes (official MCP servers) | No | Yes (official MCP servers and agent plugins) |
| Lock-in if you stop using it | None (your infrastructure keeps running) | Medium (the panel manages the stack) | Low | High |

The Wiki has the full comparison: [OpsCrew vs Coolify, Dokploy, Kamal, Vercel and Heroku](https://github.com/opscrew-hub/opscrew/wiki/OpsCrew-vs-Coolify-Dokploy-Kamal-and-Vercel).

## After the first deploy

- Logs and resource figures: `npx opscrew logs --follow` and `npx opscrew status` ([guide](https://docs.opscrew.dev/logs-and-status/)).
- Drift: `npx opscrew drift` checks whether the generated infrastructure files still match your committed `plan.yaml`.
- Size, cost and upkeep: `npx opscrew advise` checks whether your servers are the right size and what could cost less ([guide](https://docs.opscrew.dev/advise/)).
- One value: `npx opscrew values set --env <env> NAME` changes a value from stdin without a full provision ([guide](https://docs.opscrew.dev/environments/#changing-one-value)).
- Another cloud provider: `npx opscrew retarget --to <provider>` builds the new server beside the old one, copies the database and switches DNS. The old server goes only when you run `opscrew retarget --finish` ([guide](https://docs.opscrew.dev/retarget/)).
- Domains and Cloudflare: `npx opscrew domain buy <domain>` and `npx opscrew domain connect <domain>` ([domains guide](https://docs.opscrew.dev/domains/)), several apps under one domain ([Cloudflare guide](https://docs.opscrew.dev/cloudflare/)), and `npx opscrew cloudflare move --to <account>` ([account move guide](https://docs.opscrew.dev/cloudflare-move/)).
- Removal: `npx opscrew destroy` deletes the deployment's infrastructure once you confirm, and can take a snapshot first.
- A failed deploy: [when a deploy fails, and how to recover](https://docs.opscrew.dev/when-a-deploy-fails/).

## Wiki, guides and tutorials

### The OpsCrew Wiki

- [Wiki home](https://github.com/opscrew-hub/opscrew/wiki): the architecture and an index.
- [Getting started and the CLI reference](https://github.com/opscrew-hub/opscrew/wiki/Getting-Started-and-CLI-Reference): the seven steps, every CLI command and the repository layout.
- [Cloud providers and hosting targets](https://github.com/opscrew-hub/opscrew/wiki/Cloud-Providers-and-Hosting-Targets): cloud server providers, AWS, Google Cloud and Azure, your own VPS, home hosting and Portainer.
- [Git platforms, CI/CD and edge proxies](https://github.com/opscrew-hub/opscrew/wiki/Git-Platforms-CI-CD-and-Edge-Proxies): the Git platforms, runners, and Cloudflare, Bunny, Gcore and Fastly.
- [Deploys with zero downtime and rollbacks](https://github.com/opscrew-hub/opscrew/wiki/Zero-Downtime-Deployments-and-Rollbacks): the `kamal-proxy` switch behind Caddy or nginx, migrations and rollbacks by digest.
- [Security hardening and private networking](https://github.com/opscrew-hub/opscrew/wiki/Security-Hardening-and-Private-Networking): `opscrew scan`, SSH and `fail2ban`, WireGuard, SOPS and credential rotation.
- [AI assistants: Claude Code, Codex and MCP](https://github.com/opscrew-hub/opscrew/wiki/AI-Assistants-Claude-Code-Codex-and-MCP): the plugins, and `npx opscrew mcp install` for Claude, Codex, Grok Build and VS Code.
- [Scaling, databases and monitoring](https://github.com/opscrew-hub/opscrew/wiki/Scaling-Databases-and-Self-Hosted-Monitoring): scaling across servers, split placement, Prometheus, Loki and Grafana, and snapshots.
- [OpsCrew vs Coolify, Dokploy, Kamal and Vercel](https://github.com/opscrew-hub/opscrew/wiki/OpsCrew-vs-Coolify-Dokploy-Kamal-and-Vercel): how they differ and how to move.
- [FAQ and troubleshooting](https://github.com/opscrew-hub/opscrew/wiki/FAQ-and-Troubleshooting): `--no-ai`, lock-in, drift checks and failed deploys.

### Blog and documentation

- [How to deploy a web app to a VPS: the complete guide](https://opscrew.dev/blog/deploy-web-app-to-a-vps/)
- [Zero-downtime deployment with Docker Compose (tested)](https://opscrew.dev/blog/zero-downtime-deployment-docker-compose/)
- [Deploy Next.js to a VPS with Docker and HTTPS](https://opscrew.dev/blog/deploy-nextjs-to-a-vps/)
- [Migrate a Heroku app and its Postgres database to a VPS](https://opscrew.dev/blog/migrate-heroku-app-to-a-vps/)
- [The full documentation index](https://docs.opscrew.dev/)

## Frequently asked questions

**Can I use OpsCrew without an AI API key?**  
Yes. `npx opscrew scan`, `init`, `interview`, `design`, `provision`, `verify`, `secure`, `logs`, `status`, `drift` and `rollback` need no model key. Pass `--no-ai` to `analyze` and `adapt` to run them without one.

**What happens if I uninstall OpsCrew?**  
Nothing breaks. The OpenTofu or Terraform files, the Docker and Caddy or nginx configuration and the CI/CD workflows are plain files in your repository, and the infrastructure is on your own cloud account.

**Does OpsCrew work with GitLab, Gitea, Bitbucket or AWS, Google Cloud and Azure?**  
Yes. GitHub, GitLab (cloud and self-managed), Gitea, Forgejo, Bitbucket Cloud and Azure DevOps (Services and Server) are supported directly, and AWS, Google Cloud and Azure through official provider plugins (`npx opscrew plugin add aws|gcp|azure`).

**Is OpsCrew a self-hosted PaaS like Coolify or Dokploy?**  
No. Instead of running a management server all the time, OpsCrew writes standard infrastructure as code and CI/CD workflows into your Git repository, and deploys with `kamal-proxy` behind Caddy or nginx.

## Development

You need the tools from the quickstart, plus `pnpm` 10 or later.

```bash
pnpm install
pnpm check                     # lint + typecheck + test
node scripts/pack-smoke.mjs    # build, pack the CLI and run the tarball with npx in an empty folder
```

The specifications are in `specs/`, and the project constitution is in `.specify/memory/constitution.md`.

## License

Apache-2.0 (see [`LICENSE`](LICENSE)). Anything mainly useful to an individual developer stays free.

OpsCrew can be operated through Claude and Claude Code (Anthropic), Codex and ChatGPT (OpenAI),
Gemini and Antigravity (Google), Grok Build, VS Code, or an open model on your own server.
