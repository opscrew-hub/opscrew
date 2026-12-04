# Implementation Plan: Gemini, a plugin, and Gemini and open models for the analysis

**Branch**: `052-gemini` | **Date**: 2026-11-28 | **Spec**: [spec.md](spec.md)
**Input**: [spec.md](spec.md), [research.md](research.md).

## Summary

Move 044's tool executors into `@opscrew/core`, add `@opscrew/runtime-gemini` on `@google/genai`,
add a Chat Completions runtime inside `@opscrew/runtime-openai` for open-model servers, wire the
selection in the CLI, and ship a Gemini CLI extension built from `plugin/` at each release.

**Dropped on 2026-12-03:** the Gemini CLI extension (decision 7, task T5206) was removed before it
was ever released. Google retired Gemini CLI for consumers on 2026-06-18 in favour of Antigravity CLI (Google Developers Blog, 2026-05-19, "An important update: Transitioning Gemini CLI to Antigravity CLI"); it keeps serving only paid API keys and Gemini Code Assist Standard/Enterprise licences. Antigravity CLI users get OpsCrew's Antigravity plugin (feature 051).

## Decisions (the lead, 2026-11-28, from research R5)

1. **Executors in core, not copied.** `packages/core/src/agent-tools.ts` holds the executors, the
   Bash resolution and the neutral tool schemas (name, description, JSON schema). Each runtime maps
   the schemas to its wire format (`FunctionTool` for Responses and Chat Completions,
   `FunctionDeclaration` for Gemini). Core already holds the policy, `isSecretPath` and
   `sanitizeAgentEnv`, so nothing new crosses a package boundary. No contract change.
2. **Chat Completions inside `runtime-openai`, not a new package.** The `openai` client already
   speaks Chat Completions to any base URL, and the pricing and redaction are there. A second loop
   file, `chat.ts`, exported as `OpenAICompatibleAgentRuntime`.
3. **Its own variables:** `OPSCREW_COMPATIBLE_BASE_URL` and `OPSCREW_COMPATIBLE_API_KEY`, and
   `OPSCREW_RUNTIME=openai-compatible`. `OPENAI_BASE_URL` keeps meaning a Responses gateway (044).
4. **Gemini is its own package** (`@opscrew/runtime-gemini`): its parts, thought signatures,
   `functionResponse` parts, usage fields and Application Default Credentials share nothing with
   Chat Completions.
5. **Local means loopback or a private range** (127.0.0.0/8, ::1, 10/8, 172.16/12, 192.168/16,
   fc00::/7, and `localhost`), decided from the URL's host without DNS. Local: USD 0, `priced:
   "local"`. Anything else without a price is unpriced: refused under `--max-budget`, as 044 does
   for an unknown model.
6. **No default open model and no model-name allow list.** The user names the model. `adapt` warns
   once on this runtime (research R4: no official ranking exists). A self-check before `adapt` waits
   until users report bad edits.
7. **Dropped on 2026-12-03 (see the Summary).** **The Gemini CLI extension is a release archive.** Gemini CLI wants the manifest at the root of a
   repository or of a release archive, and ours is a monorepo. `scripts/gemini-extension.mjs`
   builds `opscrew-gemini-extension.tar.gz` from `plugin/skills` plus a generated
   `gemini-extension.json` (`name`, `version`, `mcpServers.opscrew` =
   `npx -y opscrew@<version> mcp`, `contextFileName` only if a context file is needed), and the
   release step attaches it to the GitHub release.
8. **Antigravity after a docs check** (research R1 left its "Build plugins" page unread): a task
   reads it and runs `agy plugin validate`; if the layout fits, it adds the plugin, otherwise the
   guide gives the MCP server's settings by hand.
9. **Default Gemini models** from research R2 (`gemini-3.8-flash` for `analyze`,
   `gemini-4-hydrogen` for `adapt`), confirmed by the founder's live run before the release.

## Technical Context

- TypeScript strict ESM, Node >= 22.9, pnpm, Turborepo, Vitest, zod 4, Biome.
- **New dependency:** `@google/genai` (Apache-2.0) in `packages/runtime-gemini` and as a runtime
  dependency of `packages/cli` (external in `tsup`, like `openai`). The lead adds it and regenerates
  the lockfile.
- Tests use fake transports only. Live passes (Gemini key, Vertex, a local Ollama) are listed in
  tasks.md for the founder or the lead.

## Constitution Check

- **I. Safety gate:** every tool call goes through `ToolPolicy` and `ApprovalHandler` in every
  runtime; no hosted tools are declared (Gemini's code execution and search are never enabled). ✅
- **IV. Secrets never leak:** prompts, tool outputs, events and errors pass through `redact`; the new
  variables join `sanitizeAgentEnv`'s exclusions; fixtures use `fakeSecret()`. ✅
- **V. Deterministic first:** `--no-ai` bypasses all runtimes; outputs are zod-validated. ✅
- **VI. Contracts-first:** no contract change; the executors move inside core's public root. ✅
- **VII. Test-first:** each task has a `Verify:` command; no network in tests. ✅
- **X. Lean dependencies:** one official dependency, `@google/genai`. ✅
