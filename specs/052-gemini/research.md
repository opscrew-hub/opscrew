# 052 Gemini: a plugin, and Gemini and open models for the analysis: research

Read 2026-11-28 from official sources only: Google's Gemini CLI repository docs, Antigravity's docs, the
Gemini API docs (ai.google.dev now redirects to aistudio.google.com/docs), the `@google/genai` README,
Google Cloud's Vertex AI docs, and each model server's own docs. Repository facts come from
`specs/032-codex-plugin/research.md`, `specs/044-openai-runtime/research.md`, `plugin/` and
`packages/cli/src/deps.ts`. "Not confirmed" means the pages read don't say; check before building on it.

## R1. A plugin for Gemini CLI and Antigravity

### Gemini CLI extensions

**Dropped on 2026-12-03:** Google retired Gemini CLI for consumers on 2026-06-18 in favour of Antigravity CLI (Google Developers Blog, 2026-05-19, "An important update: Transitioning Gemini CLI to Antigravity CLI"); it keeps serving only paid API keys and Gemini Code Assist Standard/Enterprise licences. OpsCrew's extension was removed before any release;
what follows is kept as the record of what was read on 2026-11-28.

- **What an extension bundles:** prompts, MCP servers, custom commands, themes, hooks, sub-agents and
  agent skills.
  [extensions/index.md](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/extensions/index.md), read 2026-11-28.
- **Manifest:** `gemini-extension.json` at the extension's root. Fields: `name` (lowercase letters,
  digits, dashes; should match the folder), `version`, `description`, `mcpServers`, `contextFileName`
  (default `GEMINI.md` if present), `excludeTools`, `settings` (each with `name`, `description`,
  `envVar`, `sensitive`; sensitive values go to the system keychain, the rest to a `.env` in the
  extension folder, and only declared env vars reach the extension), `themes`, `migratedTo`,
  `plan.directory`.
  [extensions/reference.md](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/extensions/reference.md), read 2026-11-28.
- **`mcpServers`:** same shape as the CLI's own settings, with `command` and `args` separate; the
  `trust` option is not supported; a server of the same name in the user's `settings.json` wins.
  Variables `${extensionPath}`, `${workspacePath}` and `${/}` work in the manifest and in
  `hooks/hooks.json`. (Same page.)
- **Layout:** `commands/*.toml` (`commands/gcs/sync.toml` becomes `/gcs:sync`), **`skills/<name>/SKILL.md`**,
  `agents/*.md` (preview), `hooks/hooks.json`, `policies/*.toml`, and the context file. So Gemini CLI
  does read Agent Skills inside an extension, not only its own TOML commands. (Same page.)
- **Install:** `gemini extensions install <github-url-or-local-path> [--ref <branch|tag|commit>]
  [--auto-update] [--pre-release] [--consent] [--skip-settings]`. It needs `git`. The install is a
  copy. (Same page.)
- **Releases and pinning:** with no `--ref`, `HEAD` is the latest. A GitHub Release marked "Latest"
  is downloaded as one archive instead of cloning, `--ref <tag>` pins one, `--pre-release` takes the
  newest even if not marked Latest. Archives can be attached to a release, one per platform, named
  `{platform}.{arch}.{name}.{tar.gz|zip}` (platform `darwin`, `linux`, `win32`; arch `x64`, `arm64`).
  [extensions/releasing.md](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/extensions/releasing.md), read 2026-11-28.
- **Root requirement:** `gemini-extension.json` must be at the root of the repository or of the release
  archive. **A subfolder or monorepo path install is not documented: not confirmed**, and the install
  syntax has no path option.
- **Updates:** `gemini extensions update <name>|--all`; the user is asked again when hooks, context,
  skills, commands, MCP entries or settings change; a change to `version` alone does not prompt;
  changes take effect after a restart. (reference.md.)
- **Marketplace:** none like Codex's or Claude's. Extensions are found by their GitHub URL and the
  gallery site (publishing guide not read).

**What this means for OpsCrew.** `plugin/` is not at the repository root, and Gemini CLI wants the
manifest at the root of the repo or of a release archive. Three ways, smallest first:
1. A **release archive** attached to each GitHub Release (`opscrew-gemini-extension.tar.gz`, one generic
   asset, the fallback pattern), holding `gemini-extension.json`, `skills/`, `GEMINI.md`. Install:
   `gemini extensions install https://github.com/opscrew-hub/opscrew --ref v0.2.14`. This pins to the
   release like the other plugins. The release step builds it from `plugin/` (a copy of skills plus
   one new manifest), so there is still one copy of the skills in the source tree.
2. A **separate small repository** with the manifest at its root, filled by the release. Adds a repo
   to maintain; not recommended.
3. A root-level `gemini-extension.json` in the main repo, with `skills` pointing... not possible: the
   skills must sit in `skills/` beside the manifest (no path field documented), so this would need a
   second copy or a symlink. Rejected.
- **MCP server command:** like Codex's manifest, `npx -y opscrew@<version> mcp` (an extension install
  runs no `npm install`; not confirmed whether it does, so the `npx` form is the safe choice), with
  `env` limited to the `settings` the manifest declares. Because only declared `envVar`s reach the
  extension, the manifest must list every credential variable the MCP server may read (the same list
  as the Codex manifest's `env_vars`) as `settings` entries with `sensitive: true`; that makes Gemini
  CLI prompt for each at install, so mark them optional or use `--skip-settings` in the guide. Whether
  a setting can be left empty: not confirmed.
- **Decision:** release-archive extension, `gemini-extension.json` built from one template at release
  time, version = release version. Its `version` is bumped in `docs/releasing.md` step 6. Test the
  archive install end to end once on a real Gemini CLI before release (not confirmed that skills inside
  a release archive behave the same as from a clone).

### Antigravity
- **Its own format, not Gemini CLI's.** A plugin is a folder with `plugin.json` (also accepted at
  `.antigravity-plugin/plugin.json`), fields `$schema`, `name`, `displayName`, `version`, `description`,
  `logo`, `suggestedPrompts`; optional `mcp_config.json`, `hooks.json`, `skills/`, `agents/`, `rules/`.
  [antigravity.google/docs/plugins](https://antigravity.google/docs/plugins?tab=cli), read 2026-11-28.
- **Install:** `agy plugin install <marketplace-name | GitHub repository URL | local dir>`, or
  `/plugin install <name>@antigravity-plugins-official|antigravity-plugins-partners`, or copy the folder to
  `.agents/plugins/` (workspace) or `~/.gemini/config/plugins/` (all). Installed plugins are staged in
  `~/.gemini/config/plugins/<name>/`. Validate with `agy plugin validate`. Version pinning/update policy:
  not documented. [Marketplace page](https://antigravity.google/docs/marketplace/), read 2026-11-28:
  GitHub-URL installs exist; the curated marketplace needs an interest form (a founder decision, outward-facing).
- **Skills and MCP:** `skills/<name>/SKILL.md` and `mcp_config.json`, in `.agents/` or `~/.gemini/config/`;
  the CLI also reads `~/.gemini/skills/`. Bundled MCP servers are namespaced `<plugin>_<server>`.
  [customization-discovery](https://antigravity.google/docs/customization-discovery/), via search result, read 2026-11-28.
  The `mcp_config.json` format and plugin-root variable expansion: **not confirmed** (the MCP and
  Build plugins pages were not read).
- **Same extensions?** `agy plugin import gemini` migrates extensions from `~/.gemini/extensions/` (and
  `agy plugin import claude` from `~/.claude/plugins/`). Whether Antigravity loads a Gemini CLI
  extension directly: **not confirmed**, apparently not.
- **Decision:** the same release archive can also carry a `plugin.json` (Antigravity's manifest) next to
  `gemini-extension.json`, because both use `skills/<name>/SKILL.md` and an MCP server entry; a user
  runs `agy plugin install <repo URL>` or the import command. Second-priority: build the Gemini CLI
  extension first, add `plugin.json` only after reading Antigravity's Build plugins and MCP pages and
  testing `agy plugin validate`. Does `agy plugin install <repo URL>` need the manifest at the repo
  root: not confirmed, which is the same root problem.

## R2. The Gemini API for our own agent loop

- **SDK:** `@google/genai` (npm), Node.js 22 or later (matches OpsCrew). Gemini Developer API:
  `new GoogleGenAI({ apiKey })`; the README quickstart reads `GEMINI_API_KEY`, its env section names
  `GOOGLE_API_KEY` (discrepancy; accept both, `GEMINI_API_KEY` first).
  [js-genai README](https://raw.githubusercontent.com/googleapis/js-genai/main/README.md), read 2026-11-28.
- **Two call styles.** (a) `ai.models.generateContent` with `tools: [{ functionDeclarations: [{ name,
  description, parametersJsonSchema }] }]` and `toolConfig.functionCallingConfig` (`mode` `ANY` with
  `allowedFunctionNames` forces a call); results in `response.functionCalls`; send back a
  `FunctionResponse`. The README warns that automatic function calling from direct `generateContent`
  goes away in the next major version (use `Chats`; pin `< 3.0.0`). We run our own loop and do not use
  automatic calling, so this does not affect us. (b) The newer **Interactions API**
  (`ai.interactions.create`, `function_call`/`function_result` steps, `tool_choice` `auto|any|none|validated`,
  `previous_interaction_id`; stateless with `store=false` by resending all steps, thought steps included).
  [function calling](https://aistudio.google.com/docs/function-calling) (first 100k chars read), 2026-11-28.
  The README gives no stability status for Interactions: **not confirmed**.
- **Parallel calls:** the model may return several `function_call`s in one turn; return one result each.
  Same page.
- **Thought signatures:** Gemini 3 and later reasoning models attach thought signatures to calls; the SDKs
  handle them, but in a hand-rolled stateless loop the model's parts must be sent back unchanged. Same
  page. This is the main loop trap (like 044's encrypted reasoning items): replay the model's content
  parts exactly, only redact tool-result text we add.
- **Structured JSON output:** the docs now show `response_format` with `mime_type: application/json` and a
  `schema` (Interactions). The `generateContent` fields (`responseMimeType`, `responseJsonSchema`) are
  **not confirmed** on the pages read. Supported JSON Schema: object (`properties`, `required`,
  `additionalProperties`), string (`enum`, `format`), number (`minimum`, `maximum`), array (`items`,
  `minItems`, `maxItems` enforced). **Ignored:** `minLength`, `maxLength`, `minProperties`, `uniqueItems`
  and others; they are stripped, not rejected. Too complex a schema returns `400 INVALID_ARGUMENT`.
  [structured output](https://aistudio.google.com/docs/structured-output), read 2026-11-28.
  Combining structured output with function calling is "preview, Gemini 4 and 3 only".
  **Decision:** like 044: do not rely on the server to enforce the schema; ask for JSON, then validate
  with zod, `invalid_output` on mismatch. Use the schema only as a hint, or use a final no-tools turn
  for the JSON so tools and schema are never combined.
- **Thinking/effort:** `thinking_level` (Interactions; `thinkingLevel` in `generateContent` is **not
  confirmed**). Per model: `gemini-4-neon` and `-hydrogen` low, medium, high, xhigh (default high);
  `gemini-4-carbon` and `-argon` low, medium, high (default medium); `gemini-3.8-flash` low, medium, high
  (default medium); Flash-Lite lines minimal to high (default minimal). `xhigh` only on Neon and Hydrogen.
  Thinking cannot be turned fully off on the new models. `max_output_tokens` includes thinking tokens, and
  thinking tokens are billed as output. [thinking](https://aistudio.google.com/docs/thinking), read
  2026-11-28. OpsCrew's `Effort` (`low|medium|high|xhigh|max`) maps: low to low, medium to medium,
  high to high, xhigh to xhigh where supported else high, max to xhigh/high. Always map by a per-model
  table, as 044 did.
- **Token usage:** Interactions usage object: `total_input_tokens`, `total_output_tokens`,
  `total_thought_tokens`, `total_cached_tokens`, `total_tool_use_tokens`, `total_tokens`.
  [tokens](https://aistudio.google.com/docs/tokens), read 2026-11-28. Whether thought tokens are inside
  the output total, and the `generateContent` `usageMetadata` field names: **not confirmed** (the page
  does not say). Rule for the ledger until confirmed: bill thoughts as output, and when the fields are
  ambiguous, fail closed (over-count) rather than under-count. A live test with a real key must settle this.
- **Models and list prices** (standard tier, USD per 1M tokens, input / output including thinking / cached
  input; [pricing](https://aistudio.google.com/docs/pricing) and [models](https://aistudio.google.com/docs/models), read 2026-11-28):

  | Model id | Input | Output | Cached | Notes |
  |---|---|---|---|---|
  | `gemini-4-carbon` | 2.00 | 10.00 | 0.10 | "strongest, complex software engineering"; **doubles on 2026-12-01** to 4.00 / 20.00 |
  | `gemini-4-argon` | 2.00 | 10.00 | 0.10 | efficient, less token spend per turn; doubles on 2026-12-01 |
  | `gemini-4-neon` | 3.00 | 15.00 | 0.15 | frontier, software engineering |
  | `gemini-4-hydrogen` | 1.50 | 7.50 | 0.075 | lowest cost, "everyday coding and agentic"; free tier exists (data may be used by Google) |
  | `gemini-3.8-flash` (stable) | 0.75 | 3.75 | 0.075 | **rises to 1.50 / 7.50 / 0.15 on 2027-01-01** |
  | `gemini-3.5-flash-lite` (stable) | 0.30 | 2.50 | 0.03 | |
  | `gemini-3.1-flash-lite` (stable) | 0.25 | 1.50 | 0.025 | |
  | `gemini-3.1-pro-preview` | 2.00 / 4.00 over 200k | 12.00 / 18.00 | 0.20 / 0.40 | preview |

  `gemini-2.5-*` are deprecated (routed to newer models on 2026-12-01). All Gemini 4 models: 1M context,
  up to 64K output. The Gemini 4 model ids are stated by the models page without a stable/preview badge.
  Prices change on known dates (the page states them), so the pricing table needs a dated entry per
  price, or the ledger must say which price it used.
  **Recommendation:** `analyze` default `gemini-3.8-flash` (cheap, stable, built for software engineering
  and agents; the stable badge matters); `adapt` default `gemini-4-hydrogen` (the page's coding/agentic
  budget pick, inside the 3.00 USD cap) with `gemini-4-argon` as the dearer alternative. Not confirmed:
  any benchmark of these on OpsCrew's tool loop, so a live run decides the defaults before release.
- **Vertex AI** (named "Gemini Enterprise Agent Platform" in newer docs). The same SDK:
  `new GoogleGenAI({ enterprise: true, project, location })` (the old `vertexai: true` still works), or
  env vars `GOOGLE_GENAI_USE_ENTERPRISE=true` (the old `GOOGLE_GENAI_USE_VERTEXAI=true` still works),
  `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` (`global` or a region such as `us-central1`).
  [js-genai README](https://raw.githubusercontent.com/googleapis/js-genai/main/README.md);
  [Google Cloud SDK overview](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/sdks/overview)
  (via search summary, page itself not read), 2026-11-28.
  Auth is Application Default Credentials: `gcloud auth application-default login` locally;
  `GOOGLE_APPLICATION_CREDENTIALS` (service-account key file); or an attached service account / Workload
  Identity on Google Cloud runtimes. With Vertex the API key is not used (an "Express Mode" uses
  `GOOGLE_API_KEY` with the Vertex flag). The page's claim of Workload Identity Federation from GitHub
  Actions: **not confirmed** (the authentication page was not read). Vertex prices and model availability
  per location: **not confirmed**; assume the same model ids and list the prices as the Gemini API's.
- **OpenAI-compatible endpoint:** `https://generativelanguage.googleapis.com/v1beta/openai/` with the Gemini
  API key. Supports chat completions (streaming, function calling, structured output via
  `response_format`), embeddings, batch, models. **No Responses API mentioned: not confirmed.** Still
  **beta**. `reasoning_effort` maps to thinking levels (`xhigh` only on Neon and Hydrogen; cannot be
  combined with `thinking_level`/`thinking_budget`; "none" only on 2.5). Thought signatures and Vertex
  are not covered there: not confirmed.
  [OpenAI compatibility](https://aistudio.google.com/docs/openai), read 2026-11-28.
  Limits against native: beta, not Vertex-ADC (an API key only), extra features only through
  `extra_body`, silently ignored unknown parameters.
- **Decision (Q2):** use the native SDK `@google/genai` with `generateContent`, our own loop, never
  automatic function calling, no Google built-in tools (search, code execution, URL context) declared,
  so nothing bypasses `DefaultToolPolicy`. The OpenAI-compatible endpoint is allowed as a fallback only
  through the generic Chat Completions runtime (R3) for users who prefer it; it is not the Gemini path
  because it lacks Vertex/ADC auth and is beta.

### Confirmed from the installed SDK (`@google/genai` 3.6.1 types and source, 2026-12-02, T5203)
- `usageMetadata`: `promptTokenCount` (includes cached), `cachedContentTokenCount`,
  `candidatesTokenCount`, `thoughtsTokenCount`, `toolUsePromptTokenCount`, `totalTokenCount`; the
  total is prompt + candidates + toolUse + thoughts, so thinking tokens are separate from candidates
  and are added as output.
- Structured output: `responseMimeType` + `responseJsonSchema`. Thinking: `thinkingConfig.thinkingLevel`
  (MINIMAL, LOW, MEDIUM, HIGH, XHIGH).
- Automatic function calling runs only with callable tools; `automaticFunctionCalling: { disable: true }`
  is set anyway. Thought signatures arrive as `Part.thoughtSignature` (base64), thought text as parts
  with `thought: true`; both go back unchanged.
- `automaticContinuation` (on by default) re-sends on finish reason `CONTINUATION` and sums the usage.
- Errors are `ApiError` with `status`; retries only with `retryOptions`. The key travels in the
  `x-goog-api-key` header. The constructor reads `process.env` as a fallback; OpsCrew passes explicit
  values, so its own resolution wins.
- Still to confirm live (T5209): a bad key's response shape (assumed HTTP 400 `API_KEY_INVALID`
  besides 401/403) and the summed cost of continued requests.

## R3. Open models: which servers speak what

| Server | Chat Completions tools + `response_format` | Responses API | Anthropic Messages | Default port / auth |
|---|---|---|---|---|
| **Ollama** | Yes: streaming, JSON mode, `response_format`, tools; **no `tool_choice`**, no `logprobs`, no `n`; whether the JSON schema is enforced: not stated | Yes, stateless only (function tools, reasoning summaries) | Yes, a subset at `/v1/messages`; no `tool_choice`, no prompt caching, no `count_tokens`; tools, tool results and thinking work | `11434`; local key is ignored (any string); cloud `https://ollama.com/v1` with `OLLAMA_API_KEY` |
| **vLLM** | Yes: needs `--enable-auto-tool-choice --tool-call-parser <name>`; `tool_choice` auto, none, required, named; JSON schema via `response_format` | Yes (listed) | Yes ("Anthropic-style messages") | docs examples use `8000`; `--api-key` |
| **LM Studio** | Yes, endpoint listed; tool use and `response_format` pages not read: not confirmed | Yes (`/v1/responses` listed) | Yes, `/v1/messages`; tools via it: not confirmed | docs examples `1234`; optional "Require Authentication" (Bearer or `x-api-key`) |
| **llama.cpp `llama-server`** | Yes: function calling with `--jinja` (documented as default on), `response_format` `json_schema`, `parallel_tool_calls` only on some models, `tool_choice` not covered | Named in the feature list, no detail | "Anthropic Messages API compatible" completions | docs say `9931` (examples map 8080; **not confirmed**, the number looks odd, read `--port` default at build time or always require a base URL); `--api-key`, `LLAMA_API_KEY` |

Sources, all read 2026-11-28: Ollama
[OpenAI compatibility](https://raw.githubusercontent.com/ollama/ollama/main/docs/api/openai-compatibility.mdx) and
[Anthropic compatibility](https://docs.ollama.com/api/anthropic-compatibility); vLLM
[OpenAI-compatible server](https://docs.vllm.ai/en/latest/serving/openai_compatible_server/) and
[tool calling](https://docs.vllm.ai/en/latest/features/tool_calling/); LM Studio
[OpenAI compat](https://lmstudio.ai/docs/developer/openai-compat) and
[Anthropic compat](https://lmstudio.ai/docs/developer/anthropic-compat); llama.cpp
[server README](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/tools/server/README.md)
(first 100k of 145k chars read) and [function calling](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/docs/function-calling.md).

- **Ollama native `/api/chat`:** `tools` array of `{ type: "function", function: { name, description,
  parameters } }`; the reply's `message.tool_calls[].function` has `index`, `name`, and `arguments` as a JSON
  **object** (not a string, unlike OpenAI); results go back as `{ role: "tool", tool_name, content }`;
  several calls per turn allowed; streaming chunks carry partial `thinking`, `content` and `tool_calls`.
  [tool calling](https://docs.ollama.com/capabilities/tool-calling), read 2026-11-28.
  Ollama's OpenAI layer lacks `tool_choice` and its docs do not say JSON Schema is enforced. We do not
  need `tool_choice` (the loop lets the model decide), and zod validates the final JSON anyway, so
  **Chat Completions is enough; no native Ollama runtime**.
- **The OpenAI Chat Completions reference** ([developers.openai.com](https://developers.openai.com/api/reference/resources/chat),
  first 100k of 228k chars read, 2026-11-28) defines `tools` (`type: "function"`), `tool_choice`,
  `response_format` (`json_schema`), `max_completion_tokens`, usage fields and the `tool` role with
  `tool_call_id`. It is **not marked legacy**, but the page recommends Responses for new projects.
  Exact usage field names (`prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`)
  match the reference as read in summary; field-by-field confirmation: not confirmed.
- **Why a Chat Completions runtime rather than 044's Responses one:** only Ollama and vLLM clearly list
  Responses with function tools; LM Studio lists it; llama.cpp only names it. Chat Completions is the
  common denominator, and also what gateways and Gemini's compatibility layer implement. 044's runtime
  with `OPENAI_BASE_URL` still works against servers with Responses (Ollama, vLLM, LM Studio).
- **Anthropic Messages** (Ollama, vLLM, LM Studio, llama.cpp all say they offer it) means the existing
  Claude runtime could run against a local server with `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`,
  already, with no new code. But the Claude Agent SDK expects Claude's full behaviour (prompt caching,
  `tool_choice`, token counting) which Ollama says it lacks; so this is not the supported path.
  **Decision:** mention it in the guide as untested; do not build on it.

## R4. Open model families the docs say do tool calling

Only what official docs state (no benchmarks):
- **vLLM** lists parsers for these families, each built for the model's own tool format:
  Hermes 2 Pro/3, Qwen2.5, QwQ-32B (`hermes`); Qwen3-Coder (`qwen3_xml`); Llama 3.1/3.2/4
  (`llama3_json`, `llama4_pythonic`); Mistral-7B-Instruct-v0.3 and compatible (`mistral`); DeepSeek-V3-0324,
  R1-0528, V3.1; gpt-oss-20b/120b (`openai`); Kimi-K2-Instruct; GLM-4.5/4.6/4.7; Granite 3, 4;
  Command A; and others. [tool calling](https://docs.vllm.ai/en/latest/features/tool_calling/), 2026-11-28.
- **vLLM states weaknesses:** smaller Llama models "struggle to use tools" (pythonic parser); Llama 3 has no
  parallel tool calls and may serialise arrays as strings; Mistral 7B struggles with parallel calls; Hermes 2
  Theta degraded; InternLM2 unstable; with `tool_choice: auto` malformed arguments can occur unless the tool
  is `strict: true`. Same page.
- **llama.cpp** has native tool-call formats for Llama 3.1/3.2/3.3, Functionary v3.1/v3.2, Hermes 2/3,
  Qwen 2.5 and Qwen 2.5 Coder, Mistral Nemo, Firefunction v2, Command R7B, DeepSeek R1 (work in progress,
  "reluctant to call tools"), GPT-OSS; others fall back to a generic format that costs more tokens. Extreme
  KV-cache quantisation (`-ctk q4_0`) "can substantially degrade" tool calling. [function-calling.md](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/docs/function-calling.md), 2026-11-28.
- **Ollama** has a "tools" tag filter on its library (families listed 2026-11-28 include Qwen3.8,
  DeepSeek-V4.1, GLM-5.3, Kimi-K3.1, Mimo, Nemotron; the page is a catalogue, not a quality claim).
  [ollama.com/search?c=tools](https://ollama.com/search?c=tools). Its native tool docs use `qwen3`.
- **No official source I read ranks models for a multi-step code-editing loop. Not confirmed.**
- **Design consequence (for the roadmap's "refuse or warn for a model too weak"):** the model's name
  cannot be trusted, so:
  1. **`analyze`** (read-only, JSON out) may run on any model with tool calling; if the output fails zod
     twice, stop with `invalid_output` and a plain message that the model is too weak, with `--no-ai`.
  2. **`adapt`** (writes files) runs only when the user sets `OPSCREW_MODEL` explicitly and confirms
     with a warning that local models are unverified, or after a built-in self-check: one throwaway tool
     loop in a temp folder (read a file, edit it, return a schema-valid report) that must pass before the
     real run. That is testable offline with the fake server and live with Ollama. Recommendation: build
     the self-check; it is small and gives the "refuse" a factual basis, not a model-name list that
     would go stale.
  3. List no model by name as "supported" in the guide beyond "tested with: X" lines filled in from live
     runs.

## R5. Recommendation

### One runtime package or two
**Two runtime packages**, both behind the same `AgentRuntime` contract and sharing OpsCrew's tool executors
(`tools.ts` of 044 holds `Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash` with the `realpath` and
`isSecretPath` guards, the policy call, the audit entries and the redaction):
1. `@opscrew/runtime-gemini`: the Gemini API and Vertex, with `@google/genai`. Its wire format (function
   declarations, thought signatures, `functionResponse` parts, `usageMetadata`) shares nothing with Chat
   Completions, and its auth (ADC) is its own.
2. `@opscrew/runtime-openai-compatible` (name to decide in the plan; alternative: add a `chat` mode to
   `@opscrew/runtime-openai`, which already has the client, the pricing and the tool executors). The
   smaller solution is likely **a second loop file inside `runtime-openai`** (`chat.ts`) reusing its
   tools, redaction and pricing, selected by a switch, and no new package; the lead decides in the plan
   after reading the 044 runtime code, which I only skimmed (tools, pricing and runtime files exist).
   Note one dependency, `openai` (already there), covers Chat Completions to any base URL.

   The shared tool executors should be moved to one place if the Gemini package needs them too
   (`packages/core`, as the contract is there) rather than copied: a contract change, so the lead's.

### Env vars and precedence (extend `packages/cli/src/deps.ts`, which today knows `claude` and `openai`)
- `OPSCREW_RUNTIME` gains `gemini` and `openai-compatible` (name to decide), beside `claude` and `openai`.
- **Gemini API:** `GEMINI_API_KEY` (or `GOOGLE_API_KEY`). **Vertex:** `GOOGLE_GENAI_USE_VERTEXAI=true` (or the
  newer `GOOGLE_GENAI_USE_ENTERPRISE`) with `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`, ADC from the
  environment. OpsCrew never reads or writes the ADC file; child shell commands run without these variables
  (add all of them to the sanitized-env exclusion list, as with `OPENAI_API_KEY`).
- **Chat Completions:** `OPSCREW_OPENAI_COMPATIBLE_BASE_URL` (name to decide; not `OPENAI_BASE_URL`, which
  already means "Responses gateway" for 044, so reusing it would break a Responses user) and an optional
  `OPSCREW_OPENAI_COMPATIBLE_API_KEY`, falling back to a dummy value because Ollama, LM Studio and a keyless
  llama.cpp ignore it. No default URL: a local server's port is the user's.
- **Automatic choice (no `OPSCREW_RUNTIME`), first match wins:** Anthropic credentials, then
  `OPENAI_API_KEY`, then Gemini credentials (API key, or the Vertex flag with project), then the
  Chat Completions base URL. The order keeps every current setup unchanged. `OPSCREW_RUNTIME=<name>`
  forces one; `--no-ai` beats everything. A local server is never picked unless its URL is set, so a
  stray local port cannot leak code to a model by surprise.
- Local base URLs are plain `http://localhost` or an address the user sets. An `http://` non-local URL
  should get a warning that code and tool results go unencrypted. Nothing is sent but what the
  redactor passed.

### Cost ledger
- Gemini: priced from list price per model id, as in 044 (cached input at the cached price, thoughts as
  output), with the dated price steps above (2026-12-01 and 2027-01-01) in the table; unknown model
  with `maxBudgetUsd` fails closed.
- **Local and self-hosted models cost USD 0:** the ledger entry has `costUsd: 0` and a flag
  (`priced: "local"`), and every report and `opscrew costs` line says "local model, no charge (compute is
  yours)". Cost never claims electricity or hardware. `--max-budget` is trivially satisfied; but cap the
  loop by **turn and token count** too (the Chat Completions runtime reads `usage` when the server returns
  it; some servers don't: not confirmed) so a looping weak model cannot run forever. A gateway that charges
  (OpenRouter, a hosted vLLM) is "unknown price": with a budget set it fails closed unless the response
  carries a cost field, exactly as 044 does. Whether the base URL is local is decided by the host: loopback
  and private ranges only; everything else is unpriced.

### Open questions for the plan
1. Name of the Chat Completions runtime and its env vars (technical: the lead decides).
2. Gemini models for the defaults (needs a live run with a real key: costs money, so the founder runs it).
3. Whether the extension's `settings` can stay empty, and whether a release-archive install runs skills
   from a subfolder: test once on a real Gemini CLI before the release. (Moot: the extension was
   dropped on 2026-12-03.)
4. Antigravity: read its "Build plugins" and MCP pages, and test `agy plugin validate` before promising it.
5. Listing in Antigravity's curated marketplace (a form): a founder decision, outward-facing.
