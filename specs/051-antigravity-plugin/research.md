# Research: Google Antigravity Plugin (Feature 051, Issue #77)

**Date:** 2026-11-29
**Sources (official only):**
- Google Antigravity Docs — Plugins (`https://antigravity.google/docs/plugins.md`)
- Google Antigravity Docs — Build plugins (`https://antigravity.google/docs/build-plugins.md`)
- Google Antigravity Docs — Model Context Protocol (`https://antigravity.google/docs/mcp.md`)
- Google Antigravity Official Plugin JSON Schema (`https://antigravity.google/schemas/v1/plugin.json`)

---

## 1. Plugin Directory & Multi-Tool Manifest Location

Per `https://antigravity.google/docs/build-plugins.md`:
- Standalone Antigravity plugins place `plugin.json` at `<plugin-root>/plugin.json`.
- **Multi-provider repositories** that already ship `.claude-plugin/plugin.json` or `.codex-plugin/plugin.json` place the Antigravity manifest at **`<plugin-root>/.antigravity-plugin/plugin.json`**, which takes precedence over a root `plugin.json` at runtime and is promoted to root `plugin.json` during Marketplace packaging.
- All component directories (`skills/`, `assets/`, `README.md`, `mcp_config.json`, `rules/`, `agents/`, `hooks.json`) live directly under `<plugin-root>`.
- In multi-tool repositories, Antigravity safely ignores `.mcp.json`, `.claude-plugin/`, `.codex-plugin/`, `package.json`, and `package-lock.json` (`agy plugin validate` emits non-fatal warnings for other-tool files while validating all Antigravity components).

This allows OpsCrew to keep **one single copy** of `plugin/skills/` shared across Claude Code, Codex, and Antigravity with zero duplication.

## 2. Official Manifest Schema (`plugin/.antigravity-plugin/plugin.json`)

The official JSON Schema (`https://antigravity.google/schemas/v1/plugin.json`) sets `"additionalProperties": false` and `"required": ["name"]`. Supported top-level fields:
- `$schema`: `"https://antigravity.google/schemas/v1/plugin.json"`
- `name`: lowercase kebab-case (`^[a-z0-9]+(-[a-z0-9]+)*$`), `"opscrew"` (must match Claude Code and Codex manifests)
- `displayName`: `"OpsCrew"`
- `description`: concise 1–2 sentence description (matched by Marketplace search)
- `version`: semver matching Claude Code, Codex, and `plugin/package.json`
- `logo`: relative path inside plugin (e.g. `"assets/logo.png"`), square asset (`.png`, `.svg`, `.jpg`, `.jpeg`, or `.webp`); absolute paths and URLs are silently rejected. Bundling at `plugin/assets/logo.png` (matching `plugin/.claude-plugin/icon.png`, 512×512 PNG) avoids referencing `.claude-plugin/` which packagers may exclude.
- `skills`: `"./skills/"` (or string/array of paths)
- `suggestedPrompts`: array of up to 3 non-empty starter prompt strings shown as chips in Antigravity UI
- `author`: string or `{ name, email?, url? }`
- `homepage`: `https://` URL
- `repository`: `https://` string URL
- `license`: SPDX string (`"Apache-2.0"`)
- `keywords`: string array
- `disabled`, `extensions`: optional

Unknown top-level fields are silently discarded by the loader and rejected by the schema.

## 3. MCP Server Configuration (`plugin/mcp_config.json` and Global Config)

Per `https://antigravity.google/docs/mcp.md` and `https://antigravity.google/docs/build-plugins.md`:
- Plugin MCP servers live at `<plugin-root>/mcp_config.json` under `"mcpServers"`.
- Global MCP servers across Antigravity App, Antigravity CLI (`agy`), and Antigravity IDE live at **`~/.gemini/config/mcp_config.json`** (and workspace-scoped at `<workspace>/.agents/mcp_config.json`).
- **Stdio transport properties:** `command` (required), `args` (optional `string[]`), `env` (optional object), `cwd`, `timeoutSeconds` (optional integer), `disabled`, `enabledTools`, `disabledTools`, `tools`.
- **Server command:** Because Antigravity does not run `npm install` from a plugin's `package.json`, the plugin pins the release with `npx -y opscrew@<version> mcp` (identical to Codex, no floating `@latest`).
- **Timeouts (`timeoutSeconds`):** Antigravity defaults to 300 s to connect and **180 s (3 minutes) per tool call**. Infrastructure `opscrew_plan` / `opscrew_apply` runs can exceed 3 minutes, so setting `"timeoutSeconds": 1800` (30 minutes, matching Codex's `tool_timeout_sec: 1800`) prevents premature cancellation.
- **Environment variable forwarding vs. `variables`:**
  - **Unverified:** Antigravity's official docs state that `env` entries in `mcp_config.json` are
    injected and `PLUGIN_ROOT` / `PLUGIN_DATA` are exported to plugin processes, but do **not**
    explicitly document whether a local `stdio` MCP server inherits all arbitrary variables from the
    user's shell or desktop environment. **Live verification step:** export a provider token (e.g.
    `HCLOUD_TOKEN`) in a shell, start `agy`, invoke an OpsCrew MCP tool that reads it (such as
    `opscrew_init_check`), and confirm whether the MCP server sees the variable without declaring it
    in `mcp_config.json`.
  - Declaring `mcpServers.opscrew.variables` leaves the plugin **disabled on install** until every variable is filled in. Because OpsCrew supports 10+ optional providers and read-only tools (`opscrew_scan`, `opscrew_detect`, `opscrew_design_options`) need zero tokens, `plugin/mcp_config.json` MUST NOT declare mandatory `variables` and MUST NOT store any secret values in `env`.

## 4. Installation, Discovery, and Validation

- **Antigravity CLI (`agy`):**
  - Validate: `agy plugin validate ./plugin` (or filter multi-tool `.mcp.json` warnings via `--json`).
  - Install from local directory: `agy plugin install ./plugin` (stages into `~/.gemini/config/plugins/opscrew/`).
  - Install from GitHub or Marketplace: `agy plugin install <source>` / `/plugin install`.
  - List / enable / disable / uninstall: `agy plugin list`, `agy plugin enable opscrew`, `agy plugin disable opscrew`, `agy plugin uninstall opscrew`.
- **Workspace & global manual discovery (App, CLI, IDE):**
  - Global plugins: `~/.gemini/config/plugins/<name>/`
  - Workspace plugins: `<workspace>/.agents/plugins/<name>/`
  - Global MCP config (for `opscrew mcp install --client antigravity`): `~/.gemini/config/mcp_config.json` (detected when `~/.gemini/config` or `~/.gemini/antigravity` exists).

## 5. Safety and Approvals

Every mutating MCP tool in `opscrew mcp` enforces OpsCrew's plan-hash-bound approval (MCP elicitation or terminal execution) inside the deterministic server/CLI regardless of Antigravity's `commandExecutionPolicy` or tool approval settings. Destroys (`opscrew destroy`) and secret entry (`opscrew provision`) remain in the user's terminal.
