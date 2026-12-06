# Feature Specification: OpsCrew in the AI Apps' Desktop and Editor Versions (`065`)

**Feature Branch:** `feat/065-desktop-clients-spec` (Wave 1), `feat/065-desktop-clients` (Wave 2)  
**Tracking Issue:** `#220`  
**Status:** Draft (Wave 1)  
**Source:** `specs/roadmap.md` (`065`, founder 2026-12-02) and `specs/065-desktop-clients/research.md`

---

## Goal

OpsCrew's plugins and MCP setup already work in the command-line versions of Claude Code, Codex, and
Google Antigravity. Feature `065` brings the same tools, skills, and approval safety guarantees to
the desktop and editor versions of each AI app:

1. **Claude Desktop** via a reproducible Desktop Extension (`.mcpb`) bundle;
2. **Claude Code** desktop app, VS Code extension, and JetBrains plugin;
3. **Codex** desktop app and IDE extension (VS Code), including standalone skills beside `~/.codex/config.toml` until the IDE extension loads plugins natively;
4. **Google Antigravity** standalone IDE, CLI (`agy`), App, and VS Code extension, eliminating duplicate MCP server entries when the plugin is already installed.

---

## User Stories

### US1 — One-click Claude Desktop Extension (`.mcpb`) with safe approvals and OS-keychain token config
As a developer using **Claude Desktop**, I want to install a reproducible `opscrew-<version>.mcpb`
Desktop Extension instead of hand-editing `claude_desktop_config.json`, so that OpsCrew's MCP
server and workflow prompts load cleanly, free read-only tools work immediately with zero tokens,
optional credentials stay in my OS credential store (macOS Keychain / Windows DPAPI), and any
mutating action without supported approval dialogs safely refuses and gives me the exact terminal
command.

### US2 — Claude Code Desktop, VS Code, and JetBrains plugin parity
As a developer using **Claude Code** in its desktop app, VS Code extension, or JetBrains plugin, I
want clear setup, environment-variable, and approval guidance so I can run the same OpsCrew plugin,
skills, and hash-bound approval dialogs across terminal and IDE surfaces.

### US3 — Codex Desktop app and IDE extension (MCP + standalone skills)
As a developer using the **Codex IDE extension** (VS Code), which does not yet load `.codex-plugin`
packages, I want `opscrew mcp install --client codex` (and clear docs) to configure both
`~/.codex/config.toml` and OpsCrew's standalone skills where Codex reads them (`~/.agents/skills/`),
without touching any non-OpsCrew skills and with clean removal on `opscrew mcp uninstall`.

### US4 — Google Antigravity IDE, CLI, App, and VS Code extension without duplicate servers
As a developer using **Google Antigravity** (CLI `agy`, App, IDE, or VS Code extension), I want
`opscrew mcp install` to detect an already-installed Antigravity plugin
(`~/.gemini/config/plugins/opscrew/`) so it does not register a duplicate `opscrew` MCP server in
`~/.gemini/config/mcp_config.json`, and I want clear verification steps for every Antigravity
surface.

### US5 — Honest live-coverage tracking for every desktop and editor client
As an OpsCrew maintainer or user, I want `docs/e2e-coverage.md` and each client's guide page to
record exactly what has been verified automatically vs live in each desktop/editor client, including
whether approval dialogs (MCP elicitation) render natively or fall back to the terminal.

---

## Functional Requirements

- **FR-6501 (`.mcpb` Manifest):** Ship `plugin/mcpb/manifest.json` targeting `manifest_version: "0.3"` with:
  - `name: "opscrew"`, `display_name: "OpsCrew"`, `version` pinned strictly to `plugin/.claude-plugin/plugin.json` (no floating `@latest`), `description`, `author`, `homepage`, `repository`, `license`, `icon: "icon.png"`, `compatibility` (`darwin`, `win32`, `linux`, `node >=22.0.0`);
  - `server`: `{ type: "node", entry_point: "server/opscrew.js", mcp_config: { command: "node", args: ["${__dirname}/server/opscrew.js", "mcp"], env: { OPSCREW_MCP_CLIENT: "claude-desktop", ... } } }`;
  - `prompts`: generated/synced entries corresponding to every skill in `plugin/skills/` so Claude Desktop exposes OpsCrew's core workflows;
  - `user_config`: optional (`required: false`), `sensitive: true` entries for common credentials (`HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`, `GITHUB_TOKEN`, `OPSCREW_APP_ENV_FILE`) so read-only tools work with zero setup and optional tokens live in macOS Keychain / Windows DPAPI rather than plain text;
  - zero secret literals, zero install scripts, zero network downloads at runtime.
- **FR-6502 (Reproducible `.mcpb` Packager):** Ship `scripts/pack-mcpb.mjs` (zero new npm dependencies, using built-in `node:zlib`) that packages `plugin/mcpb/manifest.json`, `plugin/assets/logo.png` (as `icon.png`), built `packages/cli/dist/opscrew.js` (as `server/opscrew.js`), `plugin/skills/**`, and `LICENSE` into a byte-for-byte deterministic `.mcpb` ZIP archive (sorted entries, fixed `1980-01-01T00:00:00Z` DOS timestamp, normalized permissions) and prints its SHA-256 hash.
- **FR-6503 (Plugin Validator Integration):** Extend `plugin/validate.mjs` to validate `plugin/mcpb/manifest.json`:
  - `manifest_version === "0.3"`, matching `version` with `.claude-plugin/plugin.json` and `package.json`;
  - valid `server.type === "node"`, `entry_point`, `${__dirname}` arg, `OPSCREW_MCP_CLIENT: "claude-desktop"`;
  - every `user_config` secret key has `sensitive: true` and `required: false` (no mandatory credential blocking free read-only tools);
  - every skill in `plugin/skills/` has a matching prompt entry in `manifest.json` (no drift between shared skills and `.mcpb` prompts);
  - no secret-shaped literals or floating `@latest` references.
- **FR-6504 (Claude Desktop Fail-Closed Approvals):** Verify via unit tests in `@opscrew/mcp-server` that when `OPSCREW_MCP_CLIENT=claude-desktop` and the client does not advertise MCP form elicitation, every mutating tool refuses cleanly without changing anything and prints the exact terminal command to run instead, while read-only tools (`opscrew_scan`, `opscrew_detect`, `opscrew_status`, `opscrew_advise`, etc.) succeed normally.
- **FR-6505 (Codex IDE Standalone Skills Option):** Support installing/removing OpsCrew's bundled skills into Codex's standalone skills folder (`~/.agents/skills/opscrew-*` or `$CODEX_HOME`-adjacent path — specifically `~/.agents/skills/` per OpenAI Codex docs) when setting up Codex for the IDE extension via `opscrew mcp install --client codex --skills` (and cleanly removing only OpsCrew-managed skill folders marked with `.opscrew-managed` on `opscrew mcp uninstall`), while keeping non-OpsCrew skills untouched and showing every planned folder change before asking for confirmation.
- **FR-6506 (Antigravity Duplicate-Plugin Guard):** In `opscrew mcp install`, check whether `~/.gemini/config/plugins/opscrew/` already exists:
  - During auto-discovery (`opscrew mcp install` with no `--client`), skip adding `~/.gemini/config/mcp_config.json` and report plainly that the Antigravity plugin is already installed (preventing duplicate `opscrew` MCP servers);
  - When `--client antigravity` is passed explicitly while the plugin is installed, warn clearly in the preview that both the plugin and global `mcp_config.json` would register `opscrew`, naming `opscrew mcp uninstall --client antigravity` or `agy plugin uninstall opscrew`.
- **FR-6507 (Guide Documentation):** Update:
  - `docs/guide/mcp-clients.md` (Claude Desktop `.mcpb` section + updated capability matrix across desktop & editor clients);
  - `docs/guide/claude-code-plugin.md` (dedicated section for Claude Code Desktop app, VS Code extension, and JetBrains plugin: plugin loading, approvals, and GUI environment variables);
  - `docs/guide/codex-plugin.md` (updated Codex Desktop app + Codex IDE extension section covering `~/.codex/config.toml` + standalone skills in `~/.agents/skills/`);
  - `docs/guide/antigravity-plugin.md` (clarified CLI vs App vs standalone IDE vs VS Code extension matrix + duplicate-server guard behavior).
- **FR-6508 (Live Coverage Matrix):** Add dedicated rows to `docs/e2e-coverage.md` for Claude Desktop (`.mcpb`), Claude Code Desktop/VS Code/JetBrains, Codex Desktop/IDE extension, and Antigravity IDE/CLI/VS Code extension, honestly distinguishing automated unit/packaging checks from live desktop-GUI passes pending on the founder's machine.

---

## Security & Safety Invariants (Constitution I, III, IV)

- **No approval bypass:** No desktop extension, editor plugin, or client configuration may bypass OpsCrew's hash-bound plan approval. When a desktop client cannot show MCP elicitation forms, mutating tools MUST refuse and return the exact terminal command.
- **No plaintext token writes:** `opscrew mcp install` continues to write zero tokens to any config file. `.mcpb` `user_config` marks all credential inputs `sensitive: true` and `required: false` so Claude Desktop stores them in macOS Keychain / Windows DPAPI.
- **Zero-trust packaging:** `.mcpb` bundles only pinned, audited workspace output (`packages/cli/dist/opscrew.js`) + repo-tracked `plugin/` assets with deterministic ZIP output and reproducible SHA-256 verification.
- **Non-destructive user-dir edits:** Any skill installation in `~/.agents/skills/` writes a marker file (`.opscrew-managed`) inside each OpsCrew skill folder, refuses to overwrite an unmanaged folder of the same name, and uninstalls only OpsCrew-marked folders.

---

## Success Criteria

- **SC-6501:** `node scripts/pack-mcpb.mjs` produces a valid `.mcpb` ZIP archive from `packages/cli/dist/opscrew.js` and `plugin/`, and two consecutive runs produce byte-identical output (identical SHA-256).
- **SC-6502:** `node plugin/validate.mjs` validates `plugin/mcpb/manifest.json` alongside Claude Code, Codex, and Antigravity manifests, catching version skew, missing `sensitive: true`, missing skills/prompts, and malformed `mcp_config`.
- **SC-6503:** Automated `@opscrew/mcp-server` test proves `OPSCREW_MCP_CLIENT=claude-desktop` without form elicitation allows read-only tools and fails closed on mutating tools with the exact terminal command.
- **SC-6504:** Automated CLI `mcp-clients` tests prove: (a) Antigravity auto-discovery skips global `mcp_config.json` when `~/.gemini/config/plugins/opscrew/` exists, and (b) Codex standalone skills install/uninstall respects unmanaged directories and `--yes` / preview confirmation.
- **SC-6505:** All four client guides (`mcp-clients.md`, `claude-code-plugin.md`, `codex-plugin.md`, `antigravity-plugin.md`) and `docs/e2e-coverage.md` are updated and consistent.
- **SC-6506:** `pnpm check` (lint, typecheck, tests) and `pnpm --filter opscrew run build` pass cleanly with zero new npm dependencies.

---

## Out of Scope

- Hosting a remote MCP server or `claude.ai` custom connector (local stdio only).
- Automating proprietary desktop GUI clicks (Claude Desktop, VS Code, JetBrains, Antigravity IDE) inside headless CI; live GUI verification checklists are documented in `docs/e2e-coverage.md` for the founder.
- Changing any existing MCP tool contract or approval hash format.
