# Tasks: 097 Provider tokens a running MCP server can load

**Input:** [spec.md](spec.md), [plan.md](plan.md) ("D<n>" its decision n, "Q<n>" its open
question n), [research.md](research.md) ("R<n>" its section n). **Issue:** #493.

**Numbering:** T9701-T9799. `[P]` marks a task that can run beside the others of its wave.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline.** No task reaches a cloud, GitHub or a model.
- **No secret-shaped literal.** Token values in tests come from `fakeSecret(kind)`. Every test that
  renders output, a tool result, an audit entry or an error checks that no value appears there.
- **Shared files.** No task edits `packages/contracts`, `packages/plan-schema` or
  `packages/providers/registry`.
- **Never edit:** `tasks.md`, `specs/**`, `AGENTS.md`, `CLAUDE.md`, root configuration, a
  `package.json`'s dependencies or the lockfile.

**Spec coverage:** FR-9701, FR-9703, FR-9705: T9702. FR-9702: T9701, T9702. FR-9704: T9704.
FR-9706: T9703. FR-9707, FR-9708, FR-9709: T9704. FR-9710: T9705. SC-9701: T9704. SC-9702: every
task. SC-9703: T9702, T9703.

## Wave 1: the store

### T9701 One list of OpsCrew's token names
- **Owns:** the module the plugin's `env_vars` is generated from (find it: `scripts/gen-providers.ts`
  and what it reads), or a new `packages/core/src/token-names.ts` plus the generator reading it;
  their tests.
- **Reads:** R4, `plugin/.codex-plugin/plugin.json`, `plugin/validate.mjs`.
- **Accept:** an exported `OPSCREW_TOKEN_NAMES` (readonly, sorted, unique) from `@opscrew/core`
  equals the plugin's `env_vars` set; a test fails if they ever differ. Generated files unchanged.
- **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/core`
- **Effort:** medium

### T9702 The credentials store
- **Owns:** `packages/core/src/credentials.ts`, its test, `credentialsFile` in
  `packages/core/src/paths.ts`, and the Windows ACL helper per Q1 (moved to `core`, re-exported
  from `agents`, no behaviour change there).
- **Reads:** spec, plan D2–D5, R2, R3, R5.
- **Accept:**
  - `readStoredTokens(io)` returns allowed names only; other lines produce one warning each naming
    the line number only; refuses (an `OpsCrewError` with a fix hint) a file others can read
    (POSIX mode; Windows ACL through an injected checker); a missing file is empty.
  - `writeStoredToken` / `removeStoredToken` write atomically (temp file + rename in the folder),
    owner-only, keep comments and other lines, refuse empty or multi-line values and unknown names.
  - `tokenEnv(env, stored)` overlays: environment wins.
  - Values read are registered with a given redactor.
  - Tests cover each refusal's wording, both platforms' permission paths (injected), and no value
    in any error or warning.
- **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/core`
- **Effort:** high

## Wave 2: the commands and the lookups

### T9703 [P] `opscrew credentials set|remove|list`
- **Owns:** `packages/cli/src/commands/credentials.ts`, its test, its registration in the CLI's
  command list.
- **Reads:** spec US1–US2, FR-9706; `packages/cli/src/commands/values.ts` (hidden prompt and pipe).
- **Accept:** `set` reads a hidden prompt on a TTY or one stdin line from a pipe, never an argument;
  refuses with no TTY and no pipe; `list` shows every allowed name with `environment`, `file` or
  `missing`, never a value; `remove` deletes; each refusal says what to do next; no value in any
  output.
- **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/cli`
- **Effort:** medium

### T9704 [P] The MCP server and the CLI read through the store
- **Owns:** `packages/mcp-server/src/deps.ts`, `packages/mcp-server/src/server.ts` (instructions
  text), the CLI's token environment (`packages/cli/src/deps.ts` or `context.ts`), the shared
  missing-token hint, their tests.
- **Reads:** plan D1, D5, D6; FR-9704, FR-9707–FR-9709.
- **Accept:**
  - An in-process MCP server started without a token uses one written to the store before its next
    tool call (SC-9701); a removed one is missing at the next call; the environment wins.
  - The missing-token error names the variable and `npx opscrew credentials set <NAME>`.
  - The instructions mention `npx opscrew credentials set`; no tool's input schema accepts a token
    or a path to the store.
  - The repository's `.env` is never read for tokens (a test with a token only there).
  - No value in any tool result, audit entry or output.
- **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/mcp-server --filter=@opscrew/cli`
- **Effort:** high

### T9705 [P] The guide
- **Owns:** `docs/guide/credential-rotation.md` or a new `docs/guide/tokens.md`, the token sections
  of `docs/guide/codex-plugin.md`, `claude-code-plugin.md`, `antigravity-plugin.md`,
  `mcp-clients.md`.
- **Accept:** the file, its location and permissions, the three commands, the precedence, and the
  restart-free flow, one topic per page.
- **Verify:** `pnpm lint`
- **Effort:** medium
