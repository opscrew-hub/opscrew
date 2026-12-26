# Implementation Plan: OpsCrew in the AI Apps' Desktop and Editor Versions (`065`)

**Branch:** `feat/065-desktop-clients-spec` (Wave 1), `feat/065-desktop-clients` (Wave 2)  
**Spec:** `specs/065-desktop-clients/spec.md`  
**Research:** `specs/065-desktop-clients/research.md`

---

## Technical Decisions

1. **Zero-dependency deterministic `.mcpb` packager (`scripts/pack-mcpb.mjs`):**
   - Rather than adding an external npm dependency (`archiver`, `jszip`, or `@anthropic-ai/mcpb`), implement a minimal, self-contained, auditable ZIP writer in `scripts/pack-mcpb.mjs` using Node.js built-ins (`node:zlib` `deflateRawSync`, `node:crypto` `createHash`, standard CRC-32 + local/central ZIP headers).
   - Fixed DOS timestamp (`1980-01-01 00:00:00`), UTF-8 filenames sorted lexically with `/` separators, fixed external attributes (`0644` for files), and zero OS-specific metadata guarantee byte-for-byte reproducible `.mcpb` output across Windows, macOS, and Linux.
   - `scripts/pack-mcpb.mjs` exports `packMcpb(options)` and `readZipEntries(buffer)` (or a verification helper) so Vitest tests can run it directly in memory / temp dirs and assert both ZIP integrity and identical SHA-256 across repeated builds.

2. **Manifest source of truth (`plugin/mcpb/manifest.json`) & `pnpm gen:providers` (ADR 0041):**
   - Tracked in `plugin/mcpb/manifest.json` using `manifest_version: "0.3"` per `modelcontextprotocol/mcpb`.
   - `server.mcp_config.args` runs `["${__dirname}/server/opscrew.js", "mcp"]` using the bundled `packages/cli/dist/opscrew.js` (zero runtime `npx` download, works offline after extension install).
   - `pnpm gen:providers` (`scripts/gen-providers.ts`) generates `user_config` and `server.mcp_config.env` in `plugin/mcpb/manifest.json` from every cloud server provider's declared credential variables in `@opscrew/providers` (staying automatically in sync with new providers such as netcup) plus `CLOUDFLARE_API_TOKEN` and `GITHUB_TOKEN` (all `sensitive: true, required: false`) and `OPSCREW_APP_ENV_FILE` (`type: "file", sensitive: false, required: false`, since it is a path and the file it points to is read only by the tools that need it).
   - `prompts` lists all 6 OpsCrew skills (`opscrew-deploy`, `opscrew-scan`, `opscrew-adapt`, `opscrew-troubleshoot`, `opscrew-snapshots`, `opscrew-rotate`) matching `plugin/skills/`.
   - **Code-signed `.mcpb` releases (founder decision, 2026-12-06):** OpsCrew will **not** ship unsigned `.mcpb` releases. Published `.mcpb` bundles must be code-signed using an X.509 Code Signing certificate in `modelcontextprotocol/mcpb`'s official PKCS#7 detached signature trailer format (`MCPB_SIG_V1` + 4-byte LE uint32 DER length + DER PKCS#7 signature + `MCPB_SIG_END`). `scripts/pack-mcpb.mjs` implements `attachMcpbSignature`, `parseMcpbSignature`, `signMcpbFile` (`--sign-cert` / `--sign-key` / `--sign-intermediate` via `openssl cms -sign -binary -md sha256 -outform DER`), and `verifyMcpbFile` (`--verify` via `openssl cms -verify`), compatible with Anthropic's `mcpb sign` / `mcpb verify`. Unsigned `.mcpb` archives are strictly for local builds from source, and the release workflow gates `.mcpb` publication on a signed, verified artifact.
   - **Amended by the founder, 2026-12-26:** every GitHub release has the `.mcpb` attached, unsigned, with its SHA-256 checksum. The Release workflow packs it at the tag. Signing waits, because it has no effect or does harm today:
     - Claude Desktop reports every signed extension as unsigned: the check it uses was never implemented (modelcontextprotocol/mcpb#277, #305).
     - A signature appended without changing the ZIP's comment length makes Claude Desktop refuse the file (#278). `attachMcpbSignature` appends it that way too, so fix that before signing anything.
     - Certificates from a public authority come without a key file (#71), and `--sign-key` needs one.
   - **The CLI's npm packages are bundled in (2026-12-26):** the archive had only `dist/opscrew.js`, which npm's packages normally stand beside, so the extension stopped at its first import. `scripts/pack-mcpb.mjs` now bundles them with tsup's esbuild and adds their licenses, and `--check` starts the packed file alone in an empty folder.
   - **Version & drift validation:** `plugin/validate.mjs` enforces that `plugin/mcpb/manifest.json`'s `version` equals `plugin/.claude-plugin/plugin.json`'s `version`, that its generated `user_config` / `mcp_config.env` keys match every provider credential variable, and that `pnpm gen:providers --check` stays clean.

3. **Antigravity duplicate-plugin guard in `packages/cli/src/mcp-clients/`:**
   - In `packages/cli/src/mcp-clients/apps.ts` and `run.ts`, detect `~/.gemini/config/plugins/opscrew/` (checking `plugin.json` or `.antigravity-plugin/plugin.json` + `mcp_config.json`).
   - When auto-discovering (`--client` omitted) during `install`, skip writing `~/.gemini/config/mcp_config.json` and print: `Antigravity: OpsCrew's Antigravity plugin is already installed (...); skipping global mcp_config.json to avoid duplicate servers.`
   - When `--client antigravity` is passed explicitly while the plugin exists, proceed with the user's explicit request but prepend a clear warning noting both the plugin and `mcp_config.json` will register `opscrew`.

4. **Codex IDE extension standalone skills support (`packages/cli/src/mcp-clients/codex-skills.ts`):**
   - Add an optional `--skills` flag on `opscrew mcp install` / `opscrew mcp uninstall` (specifically for `codex`, installing OpsCrew's bundled skills into `~/.agents/skills/<skill>/` with a `.opscrew-managed` marker file, or removing only OpsCrew-marked folders on uninstall).
   - Refuses to overwrite any existing `~/.agents/skills/<skill>/` directory that lacks `.opscrew-managed` (fail-safe: prints why and leaves user's custom skill untouched).
   - Shows the exact list of folders to be created/updated/removed in the confirmation preview before writing anything.
   - Note: locates skills from the repository/package bundled `skills/` directory (injected cleanly for tests and resolved from the CLI package at runtime). Wait — let's check whether the published `opscrew` npm tarball includes `plugin/skills`! If `packages/cli/package.json` doesn't bundle `plugin/skills`, we should verify in Wave 2 before relying on runtime file paths (or embed/locate them cleanly with a clear fallback pointing to `plugin/skills`!).

5. **Claude Desktop fail-closed elicitation test in `packages/mcp-server/`:**
   - Add a targeted test in `packages/mcp-server/src/stdio.test.ts` (or `server.test.ts`) setting `OPSCREW_MCP_CLIENT: "claude-desktop"` with a client that does NOT declare `elicitation.form`, verifying read-only `opscrew_scan` succeeds while mutating tools refuse cleanly with the exact terminal command and zero side effects.

6. **Documentation & live coverage (`docs/guide/*.md`, `docs/e2e-coverage.md`):**
   - Update `docs/guide/mcp-clients.md`, `docs/guide/claude-code-plugin.md`, `docs/guide/codex-plugin.md`, `docs/guide/antigravity-plugin.md`, and `docs/e2e-coverage.md`.
   - Keep `AGENTS.md`, `packages/contracts`, `packages/plan-schema`, and `pnpm-lock.yaml` untouched (no shared-file changes or new dependencies needed!).

---

## Affected Areas (Wave 2)

| File | Change |
|---|---|
| `plugin/mcpb/manifest.json` | New MCPB v0.3 Desktop Extension manifest for Claude Desktop |
| `scripts/pack-mcpb.mjs` | New zero-dependency deterministic `.mcpb` ZIP packager & SHA-256 reporter |
| `plugin/validate.mjs` | Validate `plugin/mcpb/manifest.json` (version, schema, `sensitive: true`, prompts sync) |
| `packages/cli/src/mcp-clients/mcpb.test.ts` | Unit tests for `pack-mcpb.mjs` determinism, ZIP layout, manifest validation, zero secrets |
| `packages/cli/src/mcp-clients/apps.ts`, `run.ts`, `run.test.ts` | Antigravity duplicate-plugin guard + tests |
| `packages/cli/src/mcp-clients/codex-skills.ts`, `codex-skills.test.ts`, `commands/mcp.ts` | Codex standalone skills helper (`--skills`) + fail-safe unmanaged-dir tests |
| `packages/mcp-server/src/server.test.ts` | Claude Desktop (`OPSCREW_MCP_CLIENT=claude-desktop`) fail-closed elicitation test |
| `docs/guide/mcp-clients.md`, `claude-code-plugin.md`, `codex-plugin.md`, `antigravity-plugin.md` | Desktop & editor setup, approvals, tokens, and `.mcpb` sections |
| `docs/e2e-coverage.md` | Live test coverage rows for all 4 desktop/editor client families |

---

## Verification Plan

- `node plugin/validate.mjs`
- `pnpm --filter opscrew run build` followed by `node scripts/pack-mcpb.mjs` (twice, verifying identical SHA-256)
- `pnpm --filter opscrew test` (including new `mcpb.test.ts`, `codex-skills.test.ts`, and `run.test.ts`)
- `pnpm --filter @opscrew/mcp-server test`
- `pnpm lint` (`biome check --diagnostic-level=error .`) & `pnpm turbo run typecheck`
- Live desktop-GUI checklist documented in `docs/e2e-coverage.md` for the founder (Claude Desktop `.mcpb` load + elicitation probe, Claude Code Desktop/VS Code/JetBrains plugin load, Codex IDE extension skills + MCP load, Antigravity IDE/VS Code extension reload).
