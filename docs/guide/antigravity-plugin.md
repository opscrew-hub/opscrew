# OpsCrew in Google Antigravity: the plugin

The OpsCrew plugin lets you run OpsCrew from [Google Antigravity](https://antigravity.google/) — in
the Antigravity App, the Antigravity CLI (`agy`), Antigravity IDE, or the Antigravity VS Code
extension (`google.google-antigravity`): the security scan, the
interview, the design with live prices, the code changes and the deploy. Antigravity does the
reasoning and talks to you. OpsCrew's deterministic MCP server supplies the tools and never calls a
model itself, so the plugin needs no extra AI API key.

The plugin shares the same skills (`plugin/skills/`) and the same MCP tools as
[the Claude Code plugin](claude-code-plugin.md) and [the Codex plugin](codex-plugin.md). Every
infrastructure change still waits for your approval of its exact plan hash inside OpsCrew's server
or CLI, regardless of Antigravity's own command-execution policy.

> **Coming from Gemini CLI:** Google retired Gemini CLI in favor of Antigravity CLI (`agy`).
> Install the OpsCrew plugin in Antigravity with `agy plugin install` below instead.

## Install

### As an Antigravity plugin (skills + MCP server)

You need [Node.js](https://nodejs.org/) 22 or newer and npm on your `PATH`. Antigravity does not
install npm packages from a plugin's `package.json`, so the plugin starts OpsCrew's MCP server with
`npx`, pinned to the plugin's release:

```bash
npx -y opscrew@<version> mcp
```

Install the plugin from a local clone of `opscrew-hub/opscrew` with the Antigravity CLI (`agy`):

```bash
git clone https://github.com/opscrew-hub/opscrew.git
agy plugin validate ./opscrew/plugin
agy plugin install ./opscrew/plugin
agy plugin list
```

`agy plugin install` copies the plugin into `~/.gemini/config/plugins/opscrew/`, where it syncs
automatically across the Antigravity App, Antigravity CLI, Antigravity IDE, and the Antigravity VS
Code extension (`google.google-antigravity`). You can also place the `plugin/` folder directly
under `<workspace>/.agents/plugins/opscrew/` for a single workspace. A plugin folder must hold
**both** `plugin.json` (or `.antigravity-plugin/plugin.json`) and `mcp_config.json` — the VS Code
extension does not read a workspace `.agents/mcp_config.json` on its own; it reads only the global
`~/.gemini/config/mcp_config.json` or a plugin folder that contains both files. After installing
in VS Code, reload the VS Code window.

> **Multi-tool repository warnings:** Because `plugin/` also ships manifests for Claude Code
> (`.claude-plugin/plugin.json`, `.mcp.json`) and Codex (`.codex-plugin/plugin.json`),
> `agy plugin validate` prints a single expected non-fatal warning that `.mcp.json` is ignored in
> favor of `mcp_config.json`. Every skill's `SKILL.md` body stays within Antigravity's 24,000-byte
> UTF-8 limit (with longer deploy guidance in bundled `references/*.md` files), so no skill
> truncation warning should appear.

### MCP server only (`opscrew mcp install`)

If you want only OpsCrew's MCP tools in Antigravity's global `~/.gemini/config/mcp_config.json`:

```bash
npx opscrew mcp install --client antigravity
```

> **Use either the plugin or the global MCP entry, not both.** When you run `npx opscrew mcp install`
> with no `--client` flag and OpsCrew's Antigravity plugin is already installed in
> `~/.gemini/config/plugins/opscrew/`, OpsCrew automatically skips writing
> `~/.gemini/config/mcp_config.json` so Antigravity does not load two `opscrew` MCP servers. Passing
> `--client antigravity` explicitly while the plugin is installed prints a warning naming both files.
> Remove the global entry with `npx opscrew mcp uninstall --client antigravity` when using the
> plugin.

That adds (after showing the change and asking first):

```json
{
  "mcpServers": {
    "opscrew": {
      "command": "npx",
      "args": [
        "-y",
        "opscrew@<version>",
        "mcp"
      ],
      "timeoutSeconds": 1800
    }
  }
}
```

See [OpsCrew in other AI apps](mcp-clients.md) for backups, `--yes`, and manual edits.

## Upgrade and remove

- **Upgrade the plugin:** pull the latest release of `opscrew-hub/opscrew` and re-run
  `agy plugin install ./opscrew/plugin`. Each release pins its matching `opscrew@<version>` CLI.
- **Enable or disable:** `agy plugin disable opscrew` / `agy plugin enable opscrew` (or toggle it
  under **Customizations > Installed** in the Antigravity App).
- **Remove the plugin:** `agy plugin uninstall opscrew`.
- **Remove the global MCP entry:** `npx opscrew mcp uninstall --client antigravity`.

## The skills

| Skill | What it does |
|---|---|
| `opscrew-deploy` | The whole flow: scan, analyze, interview, design, prepare the code, provision and verify |
| `opscrew-scan` | The free security scan, with guided fixes |
| `opscrew-adapt` | Prepares the app's code for its deployment |
| `opscrew-troubleshoot` | Finds out why the app is failing or slow, and what it uses: its status, figures, alerts and logs, and [advice](advise.md) on what to change, read-only |
| `opscrew-snapshots` | Which snapshots of the app's data exist, read-only; taking, restoring and deleting them stay in your terminal |
| `opscrew-rotate` | Which credentials OpsCrew made and how old each is, read-only; rotating one stays in your terminal |
| `opscrew-capabilities` | Everything OpsCrew can do, by what you ask, with the tool or command and the guide for each; also what your AI app looks up before it says that OpsCrew can't do something |
| `opscrew-database-access` | Looks at your production database or cache through a [read-only login](database-access.md) you give this computer in your terminal |

Invoke a skill explicitly with `/<skill-name>` (for example `/opscrew-deploy` or `/opscrew-scan`),
click one of the plugin's starter prompts in **Customizations > Installed**, or simply ask in plain
English ("deploy my app", "scan my repo for security issues").

## Timeouts and tokens

- **Timeouts:** Antigravity's default per-tool-call timeout is 3 minutes (`180` seconds), which is
  shorter than a full Terraform/OpenTofu apply. Both `plugin/mcp_config.json` and
  `opscrew mcp install --client antigravity` set `"timeoutSeconds": 1800` (30 minutes).
- **Your tokens:** No token is ever written into `mcp_config.json`, and the plugin declares no
  mandatory `variables` prompt so free read-only tools (`opscrew_scan`, `opscrew_detect`,
  `opscrew_design_options`) work immediately on install. Set your cloud, DNS, or GitHub tokens
  (`HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`, `GITHUB_TOKEN`, and the others named in this guide) one
  of two ways:
  - **Without a restart:** run `npx opscrew credentials set <NAME>` in your terminal, paste the
    token at the hidden prompt, and ask Antigravity to try again. The next tool call uses it. See
    [Your provider tokens](tokens.md).
  - **In the environment Antigravity starts in:** in the **Antigravity CLI (`agy`)**, export them
    in the shell you start `agy` from; in the **Antigravity App / IDE on Windows**, set user
    environment variables and restart the app. The environment wins over the stored value.
  - **Never paste a token into the chat or into `mcp_config.json`.**

## How approvals work

- **OpsCrew's approval always runs:** every mutating tool computes its plan and its SHA-256 hash and
  waits for your explicit approval (via MCP elicitation dialog when supported, or in your terminal
  when not). No Antigravity setting or auto-execution policy can bypass OpsCrew's plan-hash approval.
- **Secrets stay in your terminal:** production app secrets are entered via `npx opscrew provision`
  in your own terminal and go directly to your CI platform's encrypted secret store.
- **Destructive removal stays in your terminal:** `npx opscrew destroy` requires typed confirmation
  of the server name in your terminal.

## Reporting an OpsCrew bug

When an OpsCrew command or tool points to a bug in OpsCrew, the plugin can draft a redacted report
for you to review and post. It works as in the other apps: see
[Reporting an OpsCrew bug from your AI app](bug-reports.md).

## Data and privacy

The MCP server runs locally on your computer, sends nothing to OpsCrew, and has no telemetry. It
talks only to the services your steps need using your own environment tokens: see
[Data and the services it talks to](https://github.com/opscrew-hub/opscrew/tree/main/plugin#data-and-the-services-it-talks-to)
and OpsCrew's [privacy policy](https://opscrew.dev/privacy/).
