# Tasks: OpsCrew in the AI Apps' Desktop and Editor Versions (`065`)

**Tracking Issue:** `#220`  
**Spec:** `specs/065-desktop-clients/spec.md`  
**Plan:** `specs/065-desktop-clients/plan.md`

---

## Wave 1 — Research, Spec, Plan, and Task Breakdown (`docs(065)`)

- [x] **T6501:** Refresh `specs/065-desktop-clients/research.md` with dated (2026-12-06) official vendor sources for `.mcpb` v0.3, Claude Desktop elicitation, Claude Code Desktop/VS Code/JetBrains, Codex Desktop/IDE/skills, and Antigravity IDE/CLI/VS Code.
- [x] **T6502:** Write `specs/065-desktop-clients/spec.md` covering US1–US5, FR-6501–FR-6508, SC-6501–SC-6506, and Constitution I/III/IV invariants.
- [x] **T6503:** Write `specs/065-desktop-clients/plan.md` detailing the zero-dependency deterministic `.mcpb` packager, validator rules, Antigravity duplicate-plugin guard, Codex standalone skills option, and verification matrix.
- [x] **T6504:** Write `specs/065-desktop-clients/tasks.md` and open the Wave 1 PR (`docs(065)`).

---

## Wave 2 — Implementation, Tests, and Documentation (`feat(065)`)

- [x] **T6505:** Author `plugin/mcpb/manifest.json` (`manifest_version: "0.3"`, pinned version matching `.claude-plugin/plugin.json`, `server/opscrew.js` entry point, `OPSCREW_MCP_CLIENT=claude-desktop`, optional `sensitive: true` `user_config` generated from `@opscrew/providers`, and `prompts` matching `plugin/skills/`).
- [x] **T6506:** Build zero-dependency deterministic `.mcpb` packager `scripts/pack-mcpb.mjs` (built-in `node:zlib`, fixed DOS timestamp, sorted entries, SHA-256 verification, plus `MCPB_SIG_V1` PKCS#7 code-signing and verification helpers) and extend `plugin/validate.mjs` to validate `plugin/mcpb/manifest.json`.
- [x] **T6507:** Write unit tests (`packages/cli/src/mcp-clients/mcpb.test.ts` and `plugin/validate.mjs` test coverage) verifying byte-identical reproducible `.mcpb` builds, archive contents, `MCPB_SIG_V1` PKCS#7 signing/verification/tamper-rejection round-trip, manifest validation failures (version skew, non-sensitive secret, missing prompt, `@latest`), and zero secrets in output.
- [x] **T6508:** Add Claude Desktop (`OPSCREW_MCP_CLIENT=claude-desktop`, no elicitation capability) fail-closed approval test in `packages/mcp-server/` proving read-only tools succeed while mutating tools refuse cleanly with the exact terminal command.
- [x] **T6509:** Implement Antigravity duplicate-plugin guard in `packages/cli/src/mcp-clients/` (detect `~/.gemini/config/plugins/opscrew/` during auto-discovery and warn on explicit `--client antigravity`) with unit tests in `desktop-clients.test.ts`.
- [x] **T6510:** Implement Codex IDE extension standalone skills support (`codex-skills.ts`, `--skills` flag on `opscrew mcp install|uninstall`, `.opscrew-managed` marker, fail-safe refusal to overwrite unmanaged folders) with unit tests.
- [x] **T6511:** Update `docs/guide/mcp-clients.md`, `docs/guide/claude-code-plugin.md`, `docs/guide/codex-plugin.md`, `docs/guide/antigravity-plugin.md`, and `docs/e2e-coverage.md` with desktop/editor sections and live-coverage rows.
- [x] **T6512:** Run full local verification (`node plugin/validate.mjs`, `pnpm --filter opscrew run build`, deterministic double-pack `node scripts/pack-mcpb.mjs`, `pnpm lint`, `pnpm turbo run typecheck`, `@opscrew/mcp-server` & `opscrew` tests) and open the Wave 2 PR (`feat(065)`).

---

## Live Desktop-GUI Checks (Founder Machine — Post-Merge / Release Gate)

- [ ] **T6513 (Live, founder):** Install the built `opscrew-<version>.mcpb` in Claude Desktop; verify read-only `opscrew_scan` works with zero tokens, inspect whether MCP elicitation renders or falls back cleanly to the terminal command on a mutating tool, and update `docs/e2e-coverage.md`.
- [ ] **T6514 (Live, founder):** Verify OpsCrew plugin load and approval dialog in Claude Code Desktop, VS Code extension, and JetBrains plugin, and update `docs/e2e-coverage.md`.
- [ ] **T6515 (Live, founder):** Verify OpsCrew MCP tools and `~/.agents/skills/` skills in the Codex VS Code extension, and update `docs/e2e-coverage.md`.
- [ ] **T6516 (Live, founder):** Verify OpsCrew plugin load across Antigravity CLI (`agy`), standalone IDE, and VS Code extension (`google.google-antigravity`), and update `docs/e2e-coverage.md`.
