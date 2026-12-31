# OpsCrew in Claude Code: the plugin

The OpsCrew plugin lets you run OpsCrew from a [Claude Code](https://claude.com/product/claude-code) chat: the security scan, the interview,
the design with real prices, the code changes and the deploy. Your Claude Code session does the
reasoning and talks to you. OpsCrew's MCP server supplies safe, deterministic tools and never calls
a model itself, so the plugin needs no extra API key.

Every change still waits for your approval of its exact plan, in a dialog that only you can answer.

## Install

Inside a Claude Code session:

```text
/plugin marketplace add opscrew-hub/opscrew
/plugin install opscrew@opscrew
```

Or from your shell:

```bash
claude plugin marketplace add opscrew-hub/opscrew
claude plugin install opscrew@opscrew
```

The first command adds OpsCrew's plugin marketplace, the `opscrew-hub/opscrew` repository on [GitHub](https://github.com/).
The second installs the `opscrew` plugin from it.
`npx opscrew mcp install` runs both for you, and adds OpsCrew to your other AI apps too: see [OpsCrew in other AI apps](mcp-clients.md).

## Desktop app, VS Code, and JetBrains

The same installed plugin works across Claude Code's desktop and editor surfaces — you do not need a
separate MCP configuration file:

- **Claude Code desktop app:** loads the same user-scoped plugin and MCP approval dialogs as the
  CLI. Because apps launched from the desktop do not inherit exports from an interactive terminal
  session, store cloud tokens with `npx opscrew credentials set <NAME>` in your terminal (no
  restart; see [Your provider tokens](tokens.md)), or set them in your OS user environment
  variables and restart the app.
- **VS Code extension:** runs its own bundled copy of the Claude Code CLI behind a native VS Code
  panel, sharing your installed `opscrew@opscrew` plugin, skills, and MCP elicitation approval
  prompts. Reload VS Code after installing or updating the plugin.
- **JetBrains plugin (IntelliJ, PyCharm, WebStorm, GoLand, and others):** launches the standalone
  `claude` CLI inside the IDE's integrated terminal and connects IDE context over a local `ide` MCP
  bridge. Installing `opscrew@opscrew` via `claude plugin install` makes every OpsCrew skill, tool,
  and approval dialog available inside JetBrains sessions.

## What it runs

When Claude Code installs the plugin, it also installs the OpsCrew CLI at the plugin's version
(`opscrew` from [npm](https://www.npmjs.com/)) and its dependencies, exactly as the plugin's `package-lock.json` pins them,
with npm and without running any install script. The plugin then starts OpsCrew's MCP server on
your computer from that copy:

```bash
node ${CLAUDE_PLUGIN_ROOT}/node_modules/opscrew/dist/opscrew.js mcp
```

You need [Node.js](https://nodejs.org/) 22 or newer and npm on your `PATH`. The installed plugin takes about 100 MB on disk. The MCP server
never calls a model, so it needs none of the Claude Agent SDK that the CLI's own AI steps install
once, when you first run one.

The server runs with your shell's environment, so it reads the same tokens as the CLI
(`HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`, `GITHUB_TOKEN` and the others the guide's pages name).
Set them before you start Claude Code, or store one at any time with
`npx opscrew credentials set <NAME>` in your terminal: the next tool call uses it, with no restart.
The environment wins over the stored value. See [Your provider tokens](tokens.md). Tool results
never contain a token or a secret.

## The skills

| Skill | What it does |
|---|---|
| `/opscrew:opscrew-deploy` | The whole flow: scan, analyze, interview, design, prepare the code, provision and verify |
| `/opscrew:opscrew-scan` | The free security scan, with guided fixes |
| `/opscrew:opscrew-adapt` | Prepares the app's code for its deployment |
| `/opscrew:opscrew-troubleshoot` | Finds out why the app is failing or slow, and what it uses: its status, figures, alerts and logs, and [advice](advise.md) on what to change, read-only |
| `/opscrew:opscrew-capabilities` | Everything OpsCrew can do, by what you ask, with the tool or command and the guide for each; also what your AI app looks up before it says that OpsCrew can't do something |
| `/opscrew:opscrew-database-access` | Looks at your production database or cache through a [read-only login](database-access.md) you give this computer in your terminal |

Claude also uses them on its own when you ask things like "deploy my app", "is my app secure?" or
"why is my app failing?".
Every target works from the chat: a cloud server, [a server you already have](own-server.md),
[your Portainer](portainer-target.md), [your own computer](localhost.md),
[Cloudflare's hosting](cloudflare-hosting.md) and [GitHub Pages](github-pages.md).

## Logs, figures and add-ons

- **`opscrew_status`** includes the [resource figures and the scheduled check's state and open
  alerts](logs-and-status.md).
- **`opscrew_advise`** gives [advise's proposals](advise.md) on size, cost and upkeep, read-only.
  Applying one stays in your terminal: `npx opscrew advise --apply <id>`, then
  `npx opscrew provision`.
- **`opscrew_benchmark`** [measures what the server can do](benchmark.md): you approve its plan in a
  dialog, and it removes everything it brought.
- **`opscrew_logs`** reads the app's latest lines, read-only and masked: at most 500 lines and
  64 KiB, and it never follows. For more, or `--follow`, run `npx opscrew logs` in your terminal.
- **`opscrew_game_settings`** lists the settings files of a [game server](game-server-agent.md) and the
  settings in one, by name and type and never with a value. Letting the dashboard edit some stays in your
  terminal, with `--allow` on `npx opscrew game settings`. Names without a value are only counted here; that command
  lists them with `--show-empty`.
- **`opscrew_addon_status`, `opscrew_addon_enable` and `opscrew_addon_disable`** show, turn on and
  turn off [Beszel](beszel.md) and [Grafana Cloud](grafana-cloud.md), each plan approved by you in
  a dialog. Their tokens come only from `OPSCREW_BESZEL_TOKEN` and `OPSCREW_GRAFANA_CLOUD_TOKEN` in
  the MCP server's environment, never from the chat, so Claude never sees them. Turning Beszel off
  from the chat keeps its history; deleting it, and opening Beszel's dashboard, stay in your
  terminal (`npx opscrew addon disable beszel`, `npx opscrew addon open beszel`).

## How approvals work

- **Only you approve.** A tool that changes something shows its plan, its hash and what it costs in
  a dialog (MCP elicitation). Claude cannot answer the dialog for you, and Claude Code asks your
  permission before every such tool call, even in its auto modes.
- **Destroying plans** need you to type the resource's name in the dialog.
- **A client without dialogs** changes nothing: the tool stops and names the command to run in your
  terminal instead.
- **Your app's secrets** never pass through the chat. You enter them in your own terminal
  (`npx opscrew provision`), or OpsCrew reads them from the file `OPSCREW_APP_ENV_FILE` names.
  Never paste a token or a secret into the chat.
- **First connections:** an SSH host key or a Portainer certificate is confirmed by you in a
  dialog, never by Claude.
- **Removing an app** (`npx opscrew destroy`) stays in your terminal.

## Data and privacy

The MCP server runs on your computer, sends nothing to OpsCrew and has no telemetry. It talks only
to the services your steps need, with your own tokens: see
[Data and the services it talks to](https://github.com/opscrew-hub/opscrew/tree/main/plugin#data-and-the-services-it-talks-to)
in the plugin's README, and OpsCrew's [privacy policy](https://opscrew.dev/privacy/).

## From the chat or from the terminal

Both work on the same files in your repository, so you can switch at any point: answer the
interview in a terminal with `npx opscrew interview` (it keeps addresses you type out of the chat),
then continue in Claude Code, or the other way round.

The plugin's own page, with the files it ships, is
[the plugin's README](https://github.com/opscrew-hub/opscrew/tree/main/plugin).
