# Feature Specification: Gemini, a plugin, and Gemini and open models for the analysis

**Feature Branch**: `052-gemini` (feature directory `specs/052-gemini`)
**Created**: 2026-11-28
**Status**: In progress (ships in 0.2.14)
**Input**: Roadmap entry `052 Gemini: a plugin, and Gemini and open models for the analysis` (the
founder, 2026-11-28) and [research.md](research.md).

## Why

OpsCrew's AI phases (`analyze`, read-only, and `adapt`, which edits the repository) run on Anthropic
or OpenAI today (044). Users of Google's tools have no plugin, users with a Gemini key or a Google
Cloud project can't use it for the analysis, and users who run open models on their own machine or
server (Ollama, vLLM, LM Studio, llama.cpp) can't point OpsCrew at them, because those servers speak
Chat Completions, not the Responses API that 044 uses.

## User Scenarios & Testing

### User Story 1 - Analyze and adapt on Gemini (Priority: P1)

**Independent Test**: against a fake Gemini transport (no network, no key), `GeminiAgentRuntime`
runs a multi-turn tool loop with the same tool policy, approvals, redaction, zod-validated output
and cost ledger as the other runtimes.

**Acceptance Scenarios**:

1. **Given** `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) is set and no Anthropic or OpenAI key, **When**
   the user runs `opscrew analyze` or `opscrew adapt`, **Then** OpsCrew uses the Gemini runtime with
   its default model for the phase, unless `--model` or `OPSCREW_MODEL` names another.
2. **Given** `GOOGLE_GENAI_USE_VERTEXAI=true`, `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`
   with Application Default Credentials, **When** a phase runs, **Then** it goes through Vertex AI
   and OpsCrew never reads or writes the credentials file.
3. **Given** several credentials are set and `OPSCREW_RUNTIME` is unset, **Then** the order is
   Anthropic, OpenAI, Gemini, then an OpenAI-compatible server; `OPSCREW_RUNTIME=gemini` forces
   Gemini; `--no-ai` beats everything.
4. **Given** the model returns tool calls with thought signatures, **When** the loop sends the
   results back, **Then** the model's parts are returned unchanged, so multi-turn calls keep working.
5. **Given** a missing or rejected key, **Then** the error is plain English, names the variable to
   set, and never prints the key.

### User Story 2 - Analyze and adapt on an open model through an OpenAI-compatible server (Priority: P1)

**Acceptance Scenarios**:

1. **Given** `OPSCREW_COMPATIBLE_BASE_URL` (for example `http://localhost:11434/v1`) and a model
   (`--model` or `OPSCREW_MODEL`), **When** a phase runs, **Then** OpsCrew uses Chat Completions with
   `tools` and `response_format`, through the same tool policy, approvals and redaction.
2. **Given** `OPSCREW_COMPATIBLE_API_KEY` is unset, **Then** requests go without a real key (local
   servers ignore it); when set, it is sent and never printed.
3. **Given** the base URL is a loopback or private address, **Then** each phase costs USD 0 in the
   cost ledger, marked as a local model, and the phase still stops at its turn and token limits.
   **Given** any other address and `--max-budget` set, **Then** the phase continues only while the
   server's responses carry a cost (`usage.cost`); the first response without one stops it before
   any tool runs, saying why. (A gateway can only report cost in a response, so one request goes
   out first; the lead, 2026-12-02.)
4. **Given** the base URL is `http://` to a non-private address, **Then** OpsCrew warns that code
   and tool results travel unencrypted.
5. **Given** no model is named, **Then** OpsCrew stops with a plain-English error asking for
   `--model` or `OPSCREW_MODEL` (there is no default open model).
6. **Given** `adapt` runs on this runtime, **Then** OpsCrew warns once that small open models can
   make wrong edits, and every edit still needs the same approvals.

### User Story 3 - OpsCrew in Gemini CLI (Priority: P2)

**Dropped on 2026-12-03, before any release:** Google retired Gemini CLI for consumers on 2026-06-18 in favour of Antigravity CLI (Google Developers Blog, 2026-05-19, "An important update: Transitioning Gemini CLI to Antigravity CLI"); it keeps serving only paid API keys and Gemini Code Assist Standard/Enterprise licences. The extension, its checks, its
release step and its guide page were removed; Antigravity CLI users get OpsCrew's Antigravity plugin
(feature 051). Scenarios 1 and 2 no longer apply.

**Acceptance Scenarios**:

1. **Given** a release, **When** the user runs
   `gemini extensions install https://github.com/opscrew-hub/opscrew --ref v<version>`, **Then**
   Gemini CLI installs the release's extension archive: OpsCrew's skills and its MCP server
   (`npx -y opscrew@<version> mcp`), pinned to that version.
2. **Given** `node plugin/validate.mjs`, **Then** it also checks the Gemini extension's manifest,
   and a test fails when its version or server differs from the Claude plugin's.
3. **Given** Antigravity's own plugin format, **Then** OpsCrew ships an Antigravity plugin only if
   its official docs and `agy plugin validate` confirm the layout; otherwise the guide says how to
   add the MCP server by hand.

### User Story 4 - Documentation (Priority: P2)

1. `docs/guide/ai-models.md` covers Gemini (API key and Vertex) and OpenAI-compatible servers
   (Ollama, vLLM, LM Studio, llama.cpp), the order of choice, `OPSCREW_RUNTIME`, and how cost is
   shown for local models.
2. ~~`docs/guide/gemini-cli.md` covers installing the extension (and Antigravity as far as it goes).~~
   Dropped on 2026-12-03 with the extension (User Story 3).

## Functional Requirements

- **FR-001**: The local tool executors (`Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash`) and their
  neutral JSON schemas move from `@opscrew/runtime-openai` to `@opscrew/core`, so every runtime uses
  one copy; 044's behaviour is unchanged.
- **FR-002**: New package `@opscrew/runtime-gemini` (`id = "gemini"`) on `@google/genai`, with its
  own loop (no automatic function calling), the Gemini API and Vertex AI, a dated price table, all
  `PhaseStopReason`s, zod validation and the cost ledger.
- **FR-003**: `@opscrew/runtime-openai` gains `OpenAICompatibleAgentRuntime`
  (`id = "openai-compatible"`), a Chat Completions loop with the shared executors, the local/priced
  rule of US2 and the turn and token limits.
- **FR-004**: `packages/cli/src/deps.ts` selects among the four runtimes as US1.3 says; Gemini and
  compatible-server variables are kept out of child processes (`sanitizeAgentEnv`); `opscrew init`
  recognises them.
- **FR-005**: ~~A Gemini CLI extension built from `plugin/` into a release archive, attached to the
  GitHub release, version-checked with the other plugins.~~ Dropped on 2026-12-03: Google retired
  Gemini CLI for consumers in favour of Antigravity CLI (User Story 3).
- **FR-006**: The guide pages of US4.
