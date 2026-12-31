# OpsCrew plugin for Claude Code

Use OpsCrew from inside Claude Code: security scans, deployment planning with real prices, code
preparation and deploys to your own cloud. Your Claude Code session does the reasoning; OpsCrew's MCP
server provides safe, deterministic tools and never calls a model itself, so no extra API key is
needed for the plugin.

## Install

```bash
claude plugin marketplace add opscrew-hub/opscrew
claude plugin install opscrew@opscrew
```

Or inside a Claude Code session: `/plugin marketplace add opscrew-hub/opscrew`, then
`/plugin install opscrew@opscrew`.

### In Codex

This folder is also a plugin for OpenAI's Codex (the CLI and the ChatGPT desktop app), with the same
skills: `.codex-plugin/plugin.json` is its manifest, and `.agents/plugins/marketplace.json` at the
repository's root lists it.

```bash
codex plugin marketplace add opscrew-hub/opscrew
codex plugin add opscrew@opscrew
```

Codex installs no npm package for a plugin, so its manifest starts the MCP server with
`npx -y opscrew@<version> mcp`, at the plugin's version. The settings Codex needs are on
[the Codex plugin's guide page](../docs/guide/codex-plugin.md).

### In Google Antigravity

This folder is also a plugin for Google Antigravity (the App, the `agy` CLI, and Antigravity IDE),
sharing the same `skills/` directory: `.antigravity-plugin/plugin.json` is its manifest and
`mcp_config.json` starts the pinned `npx -y opscrew@<version> mcp` server with a 30-minute timeout.

```bash
agy plugin validate ./plugin
agy plugin install ./plugin
```

See [the Antigravity plugin's guide page](../docs/guide/antigravity-plugin.md).

When Claude Code installs the plugin, it also installs the OpsCrew CLI at the plugin's version
(`opscrew` from npm) and its dependencies, exactly as `package-lock.json` pins them, with npm
and without running any install script. The plugin's MCP server then runs that copy:
`node ${CLAUDE_PLUGIN_ROOT}/node_modules/opscrew/dist/opscrew.js mcp`. You need Node.js 22+ and npm
on your PATH. The installed plugin takes about 100 MB on disk. The MCP server never calls a model, so it needs none of
the Claude Agent SDK that the CLI's own AI steps install once, when you first run one.

## Skills

| Skill | What it does |
|---|---|
| `/opscrew:opscrew-deploy` | The full flow: scan → analyze → interview → design → prepare code → provision → verify |
| `/opscrew:opscrew-scan` | Free security scan and guided fixes |
| `/opscrew:opscrew-adapt` | Prepare the code for container deployment |
| `/opscrew:opscrew-troubleshoot` | Why the app is failing or slow, and what it uses: status, figures, alerts and logs, read-only; a rollback in the terminal when a release is the cause |
| `/opscrew:opscrew-snapshots` | Which snapshots of the app's data exist, read-only; taking, restoring and deleting them, scheduled snapshots and an encrypted copy off the server, all in the terminal |
| `/opscrew:opscrew-capabilities` | Everything OpsCrew can do, by what you ask, with the tool or terminal command and the guide for each |
| `/opscrew:opscrew-database-access` | Looking at the production database or cache through a read-only login the user gives this computer in the terminal |

Claude also uses these skills on its own when you ask things like "deploy my app", "is my app
secure?" or "why is my app failing?".

## Safety

Infrastructure changes always go through an OpsCrew plan that you approve. Production secrets are
entered in your own terminal (`npx opscrew provision`) and go straight to GitHub's encrypted secret
store; they never pass through the chat.

On a server you already have, the changes OpsCrew makes on the server are a plan of their own that
you approve in a dialog, and you confirm the server's SSH host key the first time. OpsCrew never asks
for a password or passphrase. Your server's address is kept on your computer and never appears in
the tools' results, in files or in pull requests: the tools show "your server" instead. An address
you type into the chat during the interview does reach Claude, though; to keep it out of the chat,
answer the interview in a terminal with `npx opscrew interview`, then continue in Claude Code.

In a Portainer you already run, the changes OpsCrew makes there are a stack plan of their own that
you approve in a dialog, and you confirm Portainer's certificate fingerprint in a dialog the first
time (Claude never confirms it for you). The access token comes only from `PORTAINER_API_KEY` in your
shell, and the tools show "your Portainer" instead of its address. Removing the app and deleting its
data stay in your terminal (`npx opscrew destroy`). See
[An existing Portainer as a deploy target](../docs/guide/portainer-target.md).

On a hosting account (cPanel, Plesk, DirectAdmin or SFTP), the panel's token or SFTP key comes only
from `OPSCREW_HOSTING_TOKEN` or the file `OPSCREW_SFTP_KEY` names in your shell, never from the chat,
and the account is set up only in your terminal (`npx opscrew provision`), where you approve each
plan by its hash.

The add-ons (Beszel and Grafana Cloud) are turned on and off through plans you approve in a dialog.
Their tokens come only from `OPSCREW_BESZEL_TOKEN` and `OPSCREW_GRAFANA_CLOUD_TOKEN` in the MCP
server's environment, never from the chat, so Claude never sees them. Opening Beszel's dashboard and
deleting its history stay in your terminal (`npx opscrew addon open beszel`,
`npx opscrew addon disable beszel`).

When a command points to a bug in OpsCrew, the plugin can draft a redacted report for
`opscrew-hub/opscrew`, which you review and approve before it is posted with your GitHub CLI. See
[Reporting an OpsCrew bug from your AI app](../docs/guide/bug-reports.md).

## Data and the services it talks to

The MCP server runs on your computer. It never calls a model and sends nothing to OpsCrew: there is
no OpsCrew service and no telemetry. What it writes stays in your repository (`opscrew/`) and in
the local state folder `.opscrew/`, which `opscrew init` offers to add to `.gitignore`.

**Personal data:** the interview can ask for a contact email for certificates and alerts. It is
stored in `opscrew/requirements.yaml` in your repository and given to your server's certificate
setup. Domain registrars use your account's own contact; OpsCrew never collects registrant details.

It talks to these services, with the tokens you set in your own environment, and only for the
steps you run:

- **GitHub** (api.github.com): your repository, pull requests, Actions secrets and workflows.
- **The cloud provider you chose** (its page in [the guide](https://docs.opscrew.dev/) lists its API
  hosts): servers, firewalls, SSH keys, snapshots, and prices for the cost estimates.
- **Cloudflare:** DNS records, TLS settings, rules and Workers; DNS-over-HTTPS lookups
  (cloudflare-dns.com) when it checks a site.
- **Porkbun, Namecheap and GoDaddy**, only in the `domain` steps: availability, prices, purchases
  and nameservers.
- **Your own servers** over SSH, **your Portainer** through its API, and **your hosting account**
  through its panel (cPanel, Plesk, DirectAdmin) or over SFTP, when you deploy there.
- **OSV** (api.osv.dev): the scan sends your dependencies' names and versions to look up known
  vulnerabilities.
- **npm and container registries** (Docker Hub, ghcr.io and others), read anonymously for the
  package and image versions OpsCrew pins.
- **Your live site:** `verify` and `secure` send it HTTP requests and connect to its ports.

## Privacy

OpsCrew's privacy policy: [opscrew.dev/privacy](https://opscrew.dev/privacy/).

## Local development

With `claude --plugin-dir ./plugin`, Claude Code loads the folder in place and doesn't install its
dependencies: run `npm ci --ignore-scripts` in `plugin/` first. Or build the CLI
(`pnpm --filter opscrew build`) and point the MCP config at it:

```json
{ "mcpServers": { "opscrew": { "command": "node", "args": ["/path/to/opscrew/packages/cli/dist/opscrew.js", "mcp"] } } }
```

Then run `claude --plugin-dir ./plugin` from the repository root, and `node plugin/validate.mjs` to
check the plugin files.
