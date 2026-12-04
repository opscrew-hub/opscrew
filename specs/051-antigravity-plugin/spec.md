# Specification: Google Antigravity Plugin (051)

## Goal

Ship an official Google Antigravity plugin alongside OpsCrew's Claude Code and Codex plugins, sharing the single copy of `plugin/skills/` (kept within Antigravity's 24,000-byte UTF-8 skill body budget) and the deterministic `opscrew mcp` server, with manifest generation, validator coverage, lockstep unit tests, `opscrew mcp install|uninstall --client antigravity` support, an Antigravity-first user-reviewed bug-reporting workflow reusable by Feature 060, and user documentation.

## Requirements

1. **Manifest & assets (`plugin/.antigravity-plugin/plugin.json`, `plugin/assets/logo.png`):**
   - Strictly conform to `https://antigravity.google/schemas/v1/plugin.json` (`additionalProperties: false`).
   - Share `name`, `version`, `keywords`, and `skills: "./skills/"` in lockstep with `plugin/.claude-plugin/plugin.json` and `plugin/.codex-plugin/plugin.json`, with a concise 80–160-character `description`.
   - Bundle a square 512×512 PNG logo at `plugin/assets/logo.png` and include 3 concise `suggestedPrompts`.
2. **Plugin MCP server config (`plugin/mcp_config.json`) & manifest generation (`packages/cli/src/manifests.ts`):**
   - Define only `mcpServers.opscrew` using `npx -y opscrew@<version> mcp` (exact release pin, no `@latest`) and `timeoutSeconds: 1800`.
   - Generate `plugin/.antigravity-plugin/plugin.json`'s `keywords` and `plugin/mcp_config.json`'s `mcpServers` via `pnpm gen:providers` (`gen:manifests`).
   - Contain zero token values and no mandatory `variables` prompts so read-only tools work immediately on install.
3. **Skill body budget & progressive disclosure (`plugin/skills/opscrew-deploy/`):**
   - Keep every `plugin/skills/*/SKILL.md` UTF-8 body at or below Antigravity's 24,000-byte limit while preserving all core workflow and safety guidance in bundled `references/*.md` files.
   - Scope bug-reporting guidance (`references/bug-reporting.md`) strictly to Google Antigravity for this first rollout (*"Only in Google Antigravity; in any other app, don't offer a public report."*).
4. **Reusable user-reviewed bug reporting (`opscrew_bug_report_publish` MCP tool + `opscrew bug-report status|search|prepare|publish`):**
   - Pure form validation, redaction, `reviewHash` computation, and per-user settings (`<homeDir>/settings.json`, username-only, loose top-level schema preserving unknown plugin keys, malformed file backed up to `settings.json.bak`) live in `@opscrew/core`.
   - All GitHub CLI (`gh`) interactions (probe, duplicate search, account switch + restoration, effective identity verification, issue creation throwing `OpsCrewError("COMMAND_FAILED")` on error, narrowed label-permission fallback) live in `@opscrew/connector-github`.
   - Automatically redact secrets plus local personal details (`homedir`, repo root, git remote owner/repo, and every `server.json` under `.opscrew/` at any depth, walking all `host`, `ipv4`, `ipv6`, `publicIpv4`, `publicIpv6`, and `url` fields including `deployment` and `retarget`) in `prepare`, `publish`, and `search` without requiring `--private`.
   - Only the app's native tool-permission form (`opscrew_bug_report_publish` MCP tool, fixed destination `opscrew-hub/opscrew`, `readOnlyHint: false`, `destructiveHint: false`, `openWorldHint: true`) or an interactive human terminal (`opscrew bug-report publish` refusing non-interactive runs and `--input -`, and prompting `[y/N]` defaulting to no) may post; agents publish only via `opscrew_bug_report_publish` and never invoke `opscrew bug-report publish` in a shell.
   - Bind publishing to the exact user-reviewed content via `reviewHash` (`sha256(account + "\n" + title + "\n" + body)`), refusing without calling `gh` if the draft, `privateValues`, or account changed.
   - Restore the user's previously active `gh` account in a `finally` block whenever `publish` switched accounts, and fall back to the prefilled `bug-report.yml` URL (with paste-body guidance when URL exceeds 7,500 chars) only on label-application errors.
   - Design the core/connector/MCP/CLI layers to be reused directly by Feature 060 across Claude Code, Codex, and other harnesses.
5. **Validator & unit tests (`plugin/validate.mjs`, `packages/cli/src/mcp-clients/antigravity-plugin.test.ts`):**
   - Export `validatePlugin(repoRoot)` from `plugin/validate.mjs` covering the Antigravity manifest, description length, logo asset, `mcp_config.json`, 24,000-byte UTF-8 skill budget, bundled reference files, and lockstep versions/skills across Claude Code, Codex, and Antigravity.
   - Run `validatePlugin` in Vitest against both the live repo and mutated temp checkouts (no duplicated validator logic).
6. **CLI install/uninstall (`opscrew mcp install|uninstall --client antigravity`):**
   - Detect Antigravity via `~/.gemini/config` or `~/.gemini/antigravity`.
   - Manage `mcpServers.opscrew` in `~/.gemini/config/mcp_config.json` with atomic writes and `.opscrew-backup` preservation, writing no secrets.
7. **Documentation:**
   - Add `docs/guide/antigravity-plugin.md`, link it from `docs/guide/index.md`, `docs/guide/mcp-clients.md`, `plugin/README.md`, `README.md`, and update `docs/releasing.md` step 6.
