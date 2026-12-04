# Plan: Google Antigravity Plugin (051)

## Design Decisions

1. **Multi-tool manifest placement (`plugin/.antigravity-plugin/plugin.json`):** Per Antigravity's official Build Plugins specification, `.antigravity-plugin/plugin.json` coexists with `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` in `plugin/` while sharing the single `plugin/skills/` directory. Its `description` is kept concise (80–160 chars) for Marketplace cards.
2. **Bundled logo at `plugin/assets/logo.png`:** Copied from `plugin/.claude-plugin/icon.png` (512×512 PNG) so Antigravity Marketplace packaging (which excludes `.claude-plugin/`) keeps the icon intact.
3. **Manifest generation (`packages/cli/src/manifests.ts`):** `gen:manifests` (`pnpm gen:providers`) generates `keywords` in `plugin/.antigravity-plugin/plugin.json` and `mcpServers` in `plugin/mcp_config.json` alongside Claude Code and Codex so version bumps and new providers never drift.
4. **No `variables` in `plugin/mcp_config.json` & 30-minute timeout (`timeoutSeconds: 1800`):** Keeps read-only scanning/design enabled immediately on install without prompting for optional provider tokens, and prevents Antigravity's 180 s default tool-call timeout from cancelling `opscrew_apply`. Stdio env inheritance is marked unverified in `research.md` pending live `agy` check.
5. **Skill progressive disclosure (`plugin/skills/opscrew-deploy/`):** Split the ~50 KB `SKILL.md` into a <11 KB core `SKILL.md` plus four bundled reference files (`targets-and-providers.md`, `provisioning-plans.md`, `day2-and-operations.md`, `bug-reporting.md`), preserving verbatim safety wording for `destroy`, `retarget`, and `cloudflare move` while staying well under Antigravity's 24,000-byte UTF-8 body limit.
6. **Bug-reporting architecture (reusable by Feature 060):**
   - `@opscrew/core` (`packages/core/src/bug-report/` + `resolveOpsCrewHomeDir` in `paths.ts`): Zod validation matching `.github/ISSUE_TEMPLATE/bug-report.yml`, `computeReviewHash`, automatic personal redaction (`homedir`, repo root, git remote owner/repo, every BOM-tolerant `.opscrew/**/server.json` recursively walking `host`, `ipv4`, `ipv6`, `publicIpv4`, `publicIpv6`, `url`, `own.home.sshFrom` CIDRs/base addresses, `own.user`, and `own.shares.root`, plus replacing any remaining public IPv4/IPv6 address with `<ip>`), `redactBugReportQuery`, and atomic `<homeDir>/settings.json` persistence (username only, `z.looseObject` preserving unknown top-level keys; malformed files backed up to `settings.json.bak`).
   - `@opscrew/connector-github` (`packages/connectors/github/src/bug-report.ts`): All `gh` mutations/probes through `CommandRunner` (`gh auth status --json hosts`, `gh issue list`, `gh auth switch` with `finally` restoration of the user's previous active account, `gh api user` identity verification, `gh issue create` raising `OpsCrewError("COMMAND_FAILED")` on failure, and narrowed label-permission fallback with oversized URL warning).
   - `@opscrew/mcp-server` (`packages/mcp-server/src/tools/bug-report.ts`): `opscrew_bug_report_publish` MCP tool (`readOnlyHint: false`, `destructiveHint: false`, `openWorldHint: true`, destination fixed to `opscrew-hub/opscrew`) so AI agents publish only through the host app's native permission dialog showing exact `account`, `title`, `reviewHash`, and `draft`.
   - `opscrew` CLI (`packages/cli/src/commands/bug-report.ts`): `opscrew bug-report status|search|prepare|publish`, where `publish` requires an interactive terminal (`isInteractive`), refuses `--input -`, verifies `--approve <reviewHash>`, and prompts `[y/N]` (default no) before posting. Accepted residual risk: a pseudo-terminal (`script`, `winpty`, or an agent's TTY tool) can fake an interactive terminal, so the CLI `[y/N]` prompt is a guard for people, not agents; agents are constrained by the MCP tool's native permission dialog, the skill's rule never to run `publish` in a shell, and the host app's own approval for shell commands.
7. **CLI `--client antigravity`:** Reuses `jsonApp` in `packages/cli/src/mcp-clients/apps.ts` to manage `~/.gemini/config/mcp_config.json` with `antigravityEntry(version)`.
8. **Single source of validation truth (`plugin/validate.mjs`):** Exports `validatePlugin(repoRoot)` so Vitest executes the real validator on both the repo and mutated temp checkouts instead of duplicating validation rules.

## Verification Plan

- `pnpm --filter opscrew run gen:manifests` (verifies generated Antigravity manifest & MCP config stay fresh).
- `node plugin/validate.mjs`.
- `pnpm exec biome check` on all touched TS/JS/JSON files.
- `pnpm turbo run typecheck`.
- Vitest: `@opscrew/core` (`paths.test.ts`, `bug-report.test.ts`), `@opscrew/connector-github` (`bug-report.test.ts`), `opscrew` (`manifests.test.ts`, `src/mcp-clients/`, `src/commands/mcp.test.ts`, `src/commands/bug-report.test.ts`, `src/program.test.ts`).
- `pnpm --filter opscrew build`.
- Live checks (documented in PR for founder/user verification): `agy` token inheritance, real `gh` multi-account switch/restore, sign-out recovery, new-session account reuse, `GH_TOKEN` override pause, and `--label bug` fallback without push access.
