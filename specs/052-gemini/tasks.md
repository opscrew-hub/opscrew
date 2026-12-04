# Tasks: Gemini, a plugin, and Gemini and open models for the analysis

**Input**: [spec.md](spec.md), [plan.md](plan.md), [research.md](research.md).

## Wave 1: Shared executors and the Gemini package

- [x] T5201 [US1] [US2] Move the tool executors and neutral tool schemas into `@opscrew/core`
  - **Owns:** `packages/core/src/agent-tools.ts`, `packages/core/src/agent-tools.test.ts`,
    `packages/core/src/index.ts`, `packages/runtime-openai/src/tools.ts`,
    `packages/runtime-openai/src/tools.test.ts`, `packages/runtime-openai/src/runtime.ts`
  - **Depends:** none
  - **Effort:** high
  - **Accept:** `executeBuiltinTool`, its context and result types, the Bash resolution and
    `builtinToolSchemas(builtins)` (name, description, JSON schema) are exported from
    `@opscrew/core`; `runtime-openai` maps them to `FunctionTool` and keeps no copy; the executor
    tests move with the code; every existing runtime-openai test passes unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/core --filter=@opscrew/runtime-openai`

- [x] T5202 [US1] Scaffold `packages/runtime-gemini` with its dated price table (lead adds `@google/genai`)
  - **Owns:** `packages/runtime-gemini/{package.json,tsconfig.json,vitest.config.ts}`,
    `packages/runtime-gemini/src/pricing.ts`, `packages/runtime-gemini/src/pricing.test.ts`
  - **Depends:** none (the dependency and lockfile are the lead's, before the task starts)
  - **Effort:** medium
  - **Accept:** research R2's prices per model id, with the dated steps on 2026-12-01 and 2027-01-01
    chosen by the run's date; cached input at its price; thinking tokens priced as output; an
    unknown model is unpriced.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/runtime-gemini`

## Wave 2: The two runtimes

- [x] T5203 [US1] `GeminiAgentRuntime` for the Gemini API and Vertex AI (test-first)
  - **Owns:** `packages/runtime-gemini/src/runtime.ts`, `packages/runtime-gemini/src/runtime.test.ts`,
    `packages/runtime-gemini/src/index.ts`
  - **Depends:** T5201, T5202
  - **Effort:** xhigh
  - **Accept:**
    - `isConfigured()` accepts `GEMINI_API_KEY` / `GOOGLE_API_KEY`, or the Vertex flag with project
      and location; plain-English reason and hint otherwise.
    - Own loop with `generateContent`, function declarations from `builtinToolSchemas`, automatic
      function calling off, the model's parts (thought signatures included) sent back unchanged.
    - Every tool call through `ToolPolicy` + `ApprovalHandler`, audited, outputs redacted.
    - JSON output with a schema, then zod; all `PhaseStopReason`s tested on a fake transport;
      401/403 mapped to a key error; cost from usage into `costLedger`; `defaultModelFor` per plan
      decision 9.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/runtime-gemini`

- [x] T5204 [US2] `OpenAICompatibleAgentRuntime`, a Chat Completions loop in `runtime-openai` (test-first)
  - **Owns:** `packages/runtime-openai/src/chat.ts`, `packages/runtime-openai/src/chat.test.ts`,
    `packages/runtime-openai/src/local-url.ts`, `packages/runtime-openai/src/local-url.test.ts`,
    `packages/runtime-openai/src/index.ts`
  - **Depends:** T5201
  - **Effort:** high
  - **Accept:**
    - `isConfigured()` needs `OPSCREW_COMPATIBLE_BASE_URL`; no model named fails with a
      plain-English error.
    - `tools` / `tool_calls` loop, `response_format` json_schema then zod, all stop reasons.
    - Plan decision 5: local hosts cost USD 0 with `priced: "local"`; other hosts unpriced and
      refused under `maxBudgetUsd`; `http://` to a non-private host warns.
    - Turn limit plus a total-token limit when the server reports usage.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/runtime-openai`

## Wave 3: Wiring, plugin, docs

- [x] T5213 [US1] [US2] One approval gate for every runtime, in `@opscrew/core` (test-first)
  - **Owns:** `packages/core/src/agent-tools.ts`, `packages/core/src/agent-tools.test.ts`,
    `packages/core/src/index.ts`, `packages/runtime-openai/src/loop-shared.ts`,
    `packages/runtime-openai/src/chat.ts`, `packages/runtime-openai/src/chat.test.ts`,
    `packages/runtime-gemini/src/runtime.ts`, `packages/runtime-gemini/src/runtime.test.ts`
  - **Depends:** T5203, T5204
  - **Effort:** high
  - **Accept:** (the lead, from the T5203/T5204 review, 2026-12-02)
    - The policy, approval, audit and redaction step around a built-in tool call lives once in
      core (e.g. `gateAndRunBuiltinTool`), used by `loop-shared.ts` and the Gemini runtime; no
      copy of constitution I's gate is left in either runtime.
    - Core tests for every gate path: allow, deny, `ask` without an approval handler (denied,
      audited, the tool never runs), `ask` approved (runs, audited as approved), approval refused
      or throwing, a tool not enabled for the profile, bad JSON arguments.
    - Gemini: under `maxBudgetUsd`, a response without `usageMetadata` fails the phase (fail
      closed), as the compatible runtime does for a remote server without `usage.cost`.
    - Compatible runtime: a reported `usage.cost` counts toward the budget even on a local URL
      (a local proxy may forward to a paid API); local without a reported cost stays USD 0.
    - Every existing runtime test passes unchanged except where these rules change the expectation.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/core --filter=@opscrew/runtime-openai --filter=@opscrew/runtime-gemini`

- [x] T5205 [US1] [US2] Select the four runtimes in the CLI and keep their variables out of child processes (test-first)
  - **Owns:** `packages/cli/package.json`, `packages/cli/tsup.config.ts`, `packages/cli/src/deps.ts`,
    `packages/cli/src/deps.test.ts`, `packages/cli/src/commands/{analyze,adapt}.ts`,
    `packages/core/src/env.ts`, `packages/core/src/env.test.ts`, `packages/agents/src/init/checks.ts`,
    `packages/agents/src/init/init.test.ts`, `packages/agents/src/adapt/run.ts`,
    `packages/agents/src/adapt/run.test.ts`, `packages/agents/src/analyze/run.ts`,
    `packages/agents/src/analyze/analyze.test.ts`, `packages/contracts/src/runtime.ts`,
    `packages/runtime-openai/src/chat.ts`, `packages/runtime-openai/src/chat.test.ts`,
    `packages/cli/src/ui/output.ts`, `packages/cli/src/ui/ui.test.ts`
  - **Depends:** T5203, T5204, T5213 (both own `chat.ts`)
  - **Effort:** high
  - **Accept:** the order of spec US1.3; `OPSCREW_RUNTIME` accepts `claude`, `openai`, `gemini`,
    `openai-compatible`; Gemini, Vertex and compatible variables absent from `sanitizeAgentEnv`'s
    output; `init`'s hint names them; `adapt` warns once on `openai-compatible`;
    `pnpm --filter opscrew build` succeeds. Local spend reaches the CLI's cost line (the lead,
    2026-12-02): an optional `priced?: "local"` on `PhaseResult` (additive contract field), set by
    the compatible runtime and passed through by `analyze` and `adapt` into their cost-ledger
    entries, so a local run prints "local model, no charge" (replacing `printCosts`'s guess from the
    last ledger entry), and an unpriced remote run prints "price unknown" instead of $0. From the
    T5203/T5204 review (the lead, 2026-12-02): the compatible runtime's `http://` warning reaches the
    user (show the runtime's "Warning:" status events in `analyze` and `adapt`, or warn at
    selection with `isLocalUrl`); a missing model is caught at selection or in `isConfigured`, not
    by `defaultModelFor` throwing before `adapt`'s deterministic steps; and the compatible
    runtime gets no default budget in `analyze`/`adapt` unless `--max-budget` is given (spec
    US2.3), so a remote server without `usage.cost` isn't refused by a budget the user never set.
  - **Verify:** `pnpm turbo run typecheck test build --filter=opscrew --filter=@opscrew/core --filter=@opscrew/agents`

- [x] T5206 [US3] The Gemini CLI extension archive, its checks and the release step
  - **Owns:** `scripts/gemini-extension.mjs`, `scripts/gemini-extension.test.mjs`,
    `plugin/validate.mjs`, `packages/cli/src/mcp-clients/gemini-extension.test.ts`,
    `.github/workflows/release.yml`, `docs/releasing.md`
  - **Depends:** none
  - **Effort:** high
  - **Accept:** plan decision 7; the archive's root holds `gemini-extension.json` and `skills/`;
    `validate.mjs` checks the generated manifest; a test fails when its version or MCP server
    differs from the Claude plugin's; release.yml builds the archive and keeps it as an artifact;
    `docs/releasing.md` step 5 attaches it to the GitHub release.
  - **Verify:** `node plugin/validate.mjs && npx vitest run --root packages/cli src/mcp-clients/gemini-extension.test.ts && node --test scripts/gemini-extension.test.mjs`
  - **Dropped on 2026-12-03:** built, then removed before any release. Google retired Gemini CLI for consumers on 2026-06-18 in favour of Antigravity CLI (Google Developers Blog, 2026-05-19, "An important update: Transitioning Gemini CLI to Antigravity CLI"); it keeps serving only paid API keys and Gemini Code Assist Standard/Enterprise licences. The
    script, both tests, `validate.mjs`'s checks, the release step and `docs/releasing.md`'s steps
    are gone.

- [ ] T5207 [US3] Antigravity: confirm its plugin layout from its official docs, then add it or document the manual setup
  - **Owns:** `plugin/.antigravity-plugin/**` (only if the layout fits), `specs/052-gemini/research.md` (lead appends the finding)
  - **Depends:** T5206
  - **Effort:** medium
  - **Accept:** the finding and its sources recorded; either a plugin that passes `agy plugin validate`
    or the manual MCP settings in T5208's guide page.
  - **Verify:** `node plugin/validate.mjs`

- [x] T5208 [US4] Guide pages for Gemini, open models and Gemini CLI
  - **Owns:** `docs/guide/ai-models.md`, `docs/guide/gemini-cli.md`, `docs/guide/index.md`, `README.md`
  - **Depends:** T5205, T5206, T5207
  - **Effort:** medium
  - **Accept:** spec US4; every variable and command named matches the code.
  - **Verify:** `pnpm lint`
  - **Dropped on 2026-12-03:** `docs/guide/gemini-cli.md`, its index link and the README's install
    lines were removed with the extension (T5206); the README points Gemini CLI users to
    Antigravity CLI and its plugin. The Gemini and open-model parts of `ai-models.md` stay.

## Live passes (before the release)

- [ ] T5209 Gemini API key: `analyze` and `adapt` on an example app, cost line checked (founder's key); also confirm a bad key's error shape, and that the tool-less retry (a history with `functionCall` parts and no `tools`) is accepted; if not, keep `tools` with `functionCallingConfig.mode: NONE`
- [ ] T5210 Vertex AI with Application Default Credentials (founder's project, if he has one)
- [ ] T5211 Ollama on this machine with a tool-calling model: `analyze`, and `adapt` with its warning (free; the lead runs it)
- [ ] T5212 **Dropped on 2026-12-03 with the extension (T5206); not run.** `gemini extensions install` from the release archive in a clean Gemini CLI, `opscrew` tools listed (lead); also check that a provider token set in the shell (e.g. HCLOUD_TOKEN) reaches the MCP server: Gemini CLI passes only variables an extension declares as `settings`, and ours declares none. If it doesn't, declare the tokens OpsCrew reads as `settings` in the generated manifest
