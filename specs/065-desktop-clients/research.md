# 065 OpsCrew in the AI apps' desktop and editor versions: research

Status: initial notes gathered 2026-12-02 before the feature started; verified against official
vendor documentation on 2026-12-06. Live desktop-app GUI checks that require running desktop
binaries on the founder's machine are explicitly flagged below and tracked in
`docs/e2e-coverage.md`.

## Live checks (2026-12-02)

- **Claude Code 2.1.316 (CLI):** a per-run config works:
  `claude -p --mcp-config <file> --strict-mcp-config`, with built-in tools off and only the MCP
  tools allowed. It leaves the user's own `claude mcp` settings untouched.
- **Codex CLI 0.171 (shipped inside the ChatGPT/Codex desktop app):**
  - Where the binary is: on Windows the app's copy is under
    `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`, not on `PATH`.
  - The CLI, the desktop app and the VS Code extension share `~/.codex/config.toml`.
  - A per-run server works:
    `codex exec --ignore-user-config --ephemeral -s read-only -c mcp_servers.<name>.url=… -c mcp_servers.<name>.bearer_token_env_var=<VAR>`.
- **Environment variables in GUI apps:** an app started from the desktop doesn't see a shell
  session's variables, so a token it needs must be a user-level variable. On Windows that is
  plain text in `HKCU\Environment`, readable by every process of the user.
- **Antigravity CLI `agy` 1.5.22:** it reads a workspace `.agents/mcp_config.json`. A run in an
  empty temporary workspace leaves the global config untouched.
- **Antigravity's VS Code extension 1.13.0 (`google.google-antigravity`):**
  - **No workspace file:** unlike `agy`, it does not read a workspace `.agents/mcp_config.json`.
  - **Where it does read:** only the global `~/.gemini/config/mcp_config.json`, or a plugin
    folder (`<workspace>/.agents/plugins/<name>/` or `~/.gemini/config/plugins/<name>/`) that holds
    both `plugin.json` and `mcp_config.json`.
  - **Format that worked:**
    `{"mcpServers":{"<name>":{"serverUrl":"https://<host>/mcp","headers":{"Authorization":"Bearer <token>"}}}}`.
  - **After a change:** reload the window.
  - **Prompts:** name the server and its tools in the prompt, or the agent looks for a marketplace
    plugin instead.
- **Antigravity IDE (standalone):** the same global path, `~/.gemini/config/mcp_config.json`, per
  its current docs. `~/.gemini/antigravity/mcp_config.json` looks outdated.

## Verified official vendor sources (2026-12-06)

### R1. Claude Desktop Extensions (`.mcpb`)

- **Official specification:** `modelcontextprotocol/mcpb` (`https://github.com/modelcontextprotocol/mcpb`, `MANIFEST.md`), formerly Anthropic Desktop Extensions (DXT).
- **Archive format:** Standard ZIP archive with `.mcpb` extension containing `manifest.json` at the archive root, optional `icon.png`, and the bundled server entry point + dependencies.
- **Manifest schema (`manifest_version: "0.3"`):**
  - Required root fields: `manifest_version` (`"0.3"`), `name` (kebab-case), `version` (semver), `description`, `author` (`{ name }`), and `server`.
  - Optional metadata fields: `display_name`, `long_description`, `homepage`, `repository`, `license`, `icon`, `keywords`, `compatibility` (`platforms`, `runtimes`), `tools`, `prompts`, and `user_config`.
  - `server`: `{ type: "node", entry_point: "server/opscrew.js", mcp_config: { command: "node", args: ["${__dirname}/server/opscrew.js", "mcp"], env: { ... } } }`.
  - Variable substitutions: `${__dirname}` expands to the unpacked extension directory; `${user_config.<key>}` injects settings collected by Claude Desktop's extension settings UI; `${HOME}`, `${DESKTOP}`, and `${DOCUMENTS}` expand in defaults.
  - **Sensitive user configuration:** Fields in `user_config` with `"sensitive": true` are stored by Claude Desktop in the OS credential store (macOS Keychain / Windows DPAPI) rather than plain text in `claude_desktop_config.json` or `HKCU\Environment`, and passed only to the extension's spawned server environment.
  - **Design choice for OpsCrew:** Mark all optional token fields in `user_config` as `required: false` and `sensitive: true` (or allow zero configuration) so free read-only tools (`opscrew_scan`, `opscrew_detect`, `opscrew_design_options`) work immediately on install without requiring any credential, while users who want to run cloud calls from Claude Desktop can store tokens in OS Keychain / DPAPI instead of plain-text `HKCU\Environment`.
  - **Reproducible build & code signing (founder decision, 2026-12-06):** Build `.mcpb` from OpsCrew's single-file `packages/cli/dist/opscrew.js` bundle (`tsup`) + `plugin/mcpb/manifest.json` + `plugin/assets/logo.png` + `plugin/skills/**` using a deterministic Node.js ZIP writer (`scripts/pack-mcpb.mjs`, fixed DOS timestamp, sorted paths, built-in `node:zlib` DEFLATE, zero new npm dependencies) so two consecutive builds produce an identical SHA-256 checksum. Per `modelcontextprotocol/mcpb`, published `.mcpb` releases MUST be properly code-signed with an X.509 Code Signing certificate using the official PKCS#7 detached signature trailer appended after the ZIP end-of-central-directory record:
    `[ZIP bytes]MCPB_SIG_V1[4-byte LE uint32 DER length][DER-encoded PKCS#7 signature]MCPB_SIG_END`
    (verified with `mcpb verify <file>.mcpb` or `node scripts/pack-mcpb.mjs --verify <file>.mcpb`). OpsCrew does not ship unsigned `.mcpb` releases; unsigned archives are for local builds from source only.

### R2. Claude Desktop MCP elicitation (approval dialogs)

- **Official specification:** MCP Elicitation (`https://modelcontextprotocol.io`, `elicitation/create` form & URL modes; client capabilities advertised via `_meta.io.modelcontextprotocol/clientCapabilities`).
- **Status:** While Claude Code (CLI) implements full MCP elicitation form dialogs, Claude Desktop's official documentation does not guarantee full mid-workflow MCP form elicitation across all releases.
- **Safety guarantee (Constitution I):** OpsCrew's MCP server (`packages/mcp-server/src/tools/dialog-tool.ts`) already checks `supportsForms` from the client's advertised capabilities on every mutating tool call and fails closed — changing nothing and printing the exact `npx opscrew ...` terminal command whenever the client cannot render OpsCrew's approval form.
- **Live check required:** Verify on the founder's Claude Desktop build whether a mutating tool (`opscrew_apply` / `opscrew_plan` + approval dialog) renders the form dialog or falls back cleanly to the terminal command, and record the observed version and result in `docs/e2e-coverage.md`.

### R3. Claude Code Desktop app, VS Code extension, and JetBrains plugin

- **Official docs:** `https://code.claude.com` (IDE integrations, permissions, MCP elicitation) and `https://www.jetbrains.com` (JetBrains AI / MCP Server integration).
- **VS Code extension:** Provides a native graphical panel in VS Code and bundles its own Claude Code CLI internally; it shares installed Claude Code plugins (`claude plugin marketplace add opscrew-hub/opscrew` / `claude plugin install opscrew@opscrew`) and renders MCP elicitation approval prompts in its panel.
- **JetBrains plugin (IntelliJ, PyCharm, WebStorm, GoLand, etc.):** Bridges to the standalone `claude` CLI in the IDE's integrated terminal over a local socket/pipe and exposes IDE context through a local `ide` MCP server. Installing the OpsCrew plugin via `claude plugin install opscrew@opscrew` makes all OpsCrew skills and MCP tools available inside JetBrains sessions with the same CLI approval prompts.
- **Desktop app (Claude Code Desktop):** Shares the same plugin registry and MCP approval flow; GUI-launched sessions inherit desktop user environment variables rather than interactive shell exports (so tokens must be set in user env or terminal steps run in a shell).
- **Live check required:** Verify plugin load and approval dialog in Claude Code Desktop, VS Code extension, and JetBrains plugin on a desktop machine with those apps installed, and record in `docs/e2e-coverage.md`.

### R4. OpenAI Codex Desktop app and IDE extension (VS Code)

- **Official docs:** `https://developers.openai.com/codex` (Configuration `config.toml`, Agent Skills, Plugins).
- **Unified configuration:** Codex CLI, the ChatGPT/Codex desktop app, and the Codex VS Code extension all read `~/.codex/config.toml` (and trusted repo-local `.codex/config.toml`).
- **Skills discovery in IDE extension:** Codex IDE extension does not yet load marketplace plugins (`plugin/.codex-plugin/plugin.json`), so `opscrew mcp install --client codex` registers the `[mcp_servers.opscrew]` table in `~/.codex/config.toml`. However, Codex discovers standalone Agent Skills from `~/.agents/skills/<skill>/SKILL.md` (and workspace `.codex/skills/`).
- **Design choice for OpsCrew:** Add an opt-in / documented path (and optional `--codex-skills` or `opscrew mcp install --client codex` guidance / helper) so Codex IDE extension users get **both** OpsCrew's MCP server in `~/.codex/config.toml` **and** OpsCrew's `plugin/skills/` skills in `~/.agents/skills/opscrew-*` (with clean backup/uninstall and zero mutation of non-OpsCrew skills) until the Codex IDE extension loads `.codex-plugin` natively!

### R5. Google Antigravity (App, CLI `agy`, IDE, VS Code extension)

- **Official docs & 2026-12-02 live check:**
  - `agy plugin install ./opscrew/plugin` installs into `~/.gemini/config/plugins/opscrew/`, syncing across the Antigravity App, CLI (`agy`), standalone IDE, and VS Code extension (`google.google-antigravity`).
  - The VS Code extension does **not** read workspace `.agents/mcp_config.json`; it reads only global `~/.gemini/config/mcp_config.json` or a plugin folder containing **both** `plugin.json` (or `.antigravity-plugin/plugin.json`) and `mcp_config.json`, and requires reloading the VS Code window.
  - **Duplicate-server hazard:** Running `opscrew mcp install` (all clients) on a machine that already has the Antigravity plugin installed in `~/.gemini/config/plugins/opscrew/` currently writes `~/.gemini/config/mcp_config.json` too, causing Antigravity to load two `opscrew` MCP servers. Fix this in `opscrew mcp install` by detecting `~/.gemini/config/plugins/opscrew/` and skipping the redundant global `mcp_config.json` write (unless `--client antigravity` is passed explicitly, in which case print a clear warning naming both files).

### R6. claude.ai custom connectors (out of scope)

- Custom connectors use a fixed `Authorization: Bearer …` header shared across Team/Enterprise seats and sent from Anthropic's servers. OpsCrew's MCP server runs strictly locally on the user's machine with zero hosted server and zero shared credentials, so remote custom connectors are explicitly out of scope.
