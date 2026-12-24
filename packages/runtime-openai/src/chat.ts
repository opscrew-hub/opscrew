import type {
  AgentRuntime,
  ApprovalRequest,
  AuditLog,
  CommandRunner,
  FetchLike,
  PhaseName,
  PhaseRequest,
  PhaseResult,
  RuntimeAvailability,
  ToolPolicy,
} from "@opscrew/contracts";
import {
  builtinToolSchemas,
  errorMessage,
  isRecord,
  NodeCommandRunner,
  OpsCrewError,
} from "@opscrew/core";
import OpenAI from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionFunctionTool,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { z } from "zod";
import { isLocalUrl } from "./local-url";
import { DEFAULT_MAX_TURNS, isAbortError, outputJsonSchema, PhaseRun } from "./loop-shared";

/**
 * Tokens (prompt plus completion, summed over the phase's turns) after which a phase stops asking
 * for more turns, when the server reports usage. Bounds a looping model on a free local server.
 */
export const DEFAULT_MAX_TOTAL_TOKENS = 2_000_000;

/** Sent when `OPSCREW_COMPATIBLE_API_KEY` is unset: local servers ignore the key, but the client needs one. */
const PLACEHOLDER_API_KEY = "opscrew-no-key";

const CONFIG_HINT =
  "Set OPSCREW_COMPATIBLE_BASE_URL to your server's address (for example http://localhost:11434/v1 for Ollama), set OPSCREW_COMPATIBLE_API_KEY if it needs a key, and name the model with --model or OPSCREW_MODEL.";

const NO_MODEL_MESSAGE =
  "No model was named for the OpenAI-compatible server, and OpsCrew has no default open model.";
const NO_MODEL_HINT = "Name the model your server runs with --model <name> or OPSCREW_MODEL.";

/**
 * Subset of `client.chat.completions.create` used by the runtime. Injected in unit tests so no
 * network calls happen.
 */
export type ChatCreateFn = (
  params: ChatCompletionCreateParamsNonStreaming,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

export interface OpenAICompatibleAgentRuntimeOptions {
  /** Decides every tool call (normally `DefaultToolPolicy`). */
  policy: ToolPolicy;
  audit: AuditLog;
  /** Applied to prompts, streamed events, tool results, audit details and final text. */
  redact: (text: string) => string;
  /** {@link redact} that keeps a text's lines (normally `lineRedactor(redactor)`). */
  redactLines?: (text: string) => string;
  /** Asked when the policy returns `ask`. Without it, such calls are denied. */
  approvals?: { request(request: ApprovalRequest): Promise<{ approved: boolean }> };
  costLedger?: {
    append(entry: {
      phase: PhaseName;
      model?: string;
      costUsd: number;
      /** Set for a server on this machine or a private network that reported no cost. */
      priced?: "local";
    }): Promise<void>;
  };
  /** The model named with `--model` or `OPSCREW_MODEL`. There is no default open model. */
  defaultModel?: string;
  /** Parent environment. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Subprocess runner for `Bash` tool calls. Defaults to `NodeCommandRunner`. */
  runner?: CommandRunner;
  /** Custom `fetch` passed to the OpenAI SDK client (for tests or proxies). */
  fetch?: FetchLike;
  /** Direct Chat Completions transport override for deterministic unit tests. */
  chatCreate?: ChatCreateFn;
  /** Host platform override for `Bash` shell resolution (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** File-existence check override for `Bash` shell resolution (defaults to `existsSync`). */
  fileExists?: (filePath: string) => boolean;
  /** Executable lookup override for `Bash` shell resolution (defaults to `findExecutable`). */
  findBin?: (name: string, env: Record<string, string | undefined>) => string | undefined;
}

// =============================================================================================
// Chat Completions response validation (constitution V)
// =============================================================================================

const ToolCallSchema = z.looseObject({
  id: z.string().min(1),
  type: z.literal("function").optional(),
  function: z.looseObject({ name: z.string().min(1), arguments: z.string() }),
});

const ChatResponseSchema = z.looseObject({
  id: z.string().optional(),
  choices: z
    .array(
      z.looseObject({
        finish_reason: z.string().nullable().optional(),
        message: z.looseObject({
          content: z.string().nullable().optional(),
          refusal: z.string().nullable().optional(),
          tool_calls: z.array(ToolCallSchema).nullable().optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .looseObject({
      prompt_tokens: z.number().nullable().optional(),
      completion_tokens: z.number().nullable().optional(),
      total_tokens: z.number().nullable().optional(),
      /** USD cost reported by gateways such as OpenRouter. */
      cost: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
});

type ChatResponse = z.infer<typeof ChatResponseSchema>;

/**
 * `AgentRuntime` for open models behind an OpenAI-compatible Chat Completions server (Ollama,
 * vLLM, LM Studio, llama.cpp, or a gateway) at `OPSCREW_COMPATIBLE_BASE_URL`. Every tool call is
 * executed locally by OpsCrew after `ToolPolicy` and `ApprovalHandler`, with prompts and tool
 * results redacted before they leave the machine. A cost the server reports (`usage.cost`) always
 * counts; without one, a server on this machine or a private network costs USD 0 and any other
 * server is unpriced.
 */
export class OpenAICompatibleAgentRuntime implements AgentRuntime {
  readonly id = "openai-compatible";
  readonly #options: OpenAICompatibleAgentRuntimeOptions;
  readonly #model: string | undefined;

  constructor(options: OpenAICompatibleAgentRuntimeOptions) {
    this.#options = options;
    const trimmed = options.defaultModel?.trim();
    this.#model = trimmed === "" ? undefined : trimmed;
  }

  /**
   * The model named with `--model` or `OPSCREW_MODEL`.
   * @throws OpsCrewError `RUNTIME_NOT_CONFIGURED` when none was named (there is no default).
   */
  defaultModelFor(_phase: PhaseName): string {
    if (this.#model !== undefined) return this.#model;
    throw new OpsCrewError("RUNTIME_NOT_CONFIGURED", NO_MODEL_MESSAGE, { hint: NO_MODEL_HINT });
  }

  /** Needs a usable `OPSCREW_COMPATIBLE_BASE_URL` and a named model. */
  async isConfigured(): Promise<RuntimeAvailability> {
    const url = baseUrlOf(this.#env());
    if (typeof url === "string") return { ok: false, reason: url, hint: CONFIG_HINT };
    if (this.#model === undefined)
      return { ok: false, reason: NO_MODEL_MESSAGE, hint: NO_MODEL_HINT };
    return { ok: true };
  }

  async runPhase<T>(request: PhaseRequest<T>): Promise<PhaseResult<T>> {
    return new CompatiblePhaseRun(this.#options, this.#env(), this.#model, request).run();
  }

  #env(): Record<string, string | undefined> {
    return this.#options.env ?? process.env;
  }
}

/** The parsed `OPSCREW_COMPATIBLE_BASE_URL`, or a plain-English reason it can't be used. */
function baseUrlOf(env: Record<string, string | undefined>): URL | string {
  const raw = (env.OPSCREW_COMPATIBLE_BASE_URL ?? "").trim();
  if (raw === "") {
    return "No OpenAI-compatible server was named (OPSCREW_COMPATIBLE_BASE_URL is not set), so OpsCrew cannot run its AI agents on it.";
  }
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (url === undefined || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return "OPSCREW_COMPATIBLE_BASE_URL is not an http:// or https:// address.";
  }
  return url;
}

class CompatiblePhaseRun<T> extends PhaseRun<T> {
  #tokens = 0;

  constructor(
    private readonly options: OpenAICompatibleAgentRuntimeOptions,
    env: Record<string, string | undefined>,
    defaultModel: string | undefined,
    request: PhaseRequest<T>,
  ) {
    super(options, env, request, request.model?.trim() || defaultModel || "");
  }

  async run(): Promise<PhaseResult<T>> {
    if (this.isAborted()) return this.finish(this.aborted());
    if (this.model === "") return this.finish(this.failed(`${NO_MODEL_MESSAGE} ${NO_MODEL_HINT}`));
    const url = baseUrlOf(this.env);
    if (typeof url === "string") return this.finish(this.failed(`${url} ${CONFIG_HINT}`));

    const local = isLocalUrl(url);
    if (url.protocol === "http:" && !local) {
      this.emit({
        kind: "status",
        message: `Warning: OPSCREW_COMPATIBLE_BASE_URL uses http:// to ${url.host}, which is not on this machine or a private network, so code and tool results travel unencrypted. Use an https:// address.`,
      });
    }
    this.emit({ kind: "status", message: `Agent session started (${this.model}).` });

    const looped = await this.#loop(url, local);
    const result: PhaseResult<T> =
      local && this.costUsd === 0 ? { ...looped, priced: "local" } : looped;
    if (this.turns > 0) {
      await this.options.costLedger?.append({
        phase: this.request.phase,
        model: this.model,
        costUsd: this.costUsd,
        ...(result.priced === undefined ? {} : { priced: result.priced }),
      });
    }
    return this.finish(result);
  }

  async #loop(url: URL, local: boolean): Promise<PhaseResult<T>> {
    const { request } = this;
    const create = this.options.chatCreate ?? this.#clientTransport(url);
    const builtins = this.enabledBuiltins();
    const enabled = new Set<string>(builtins);
    const tools = builtinToolSchemas(builtins).map(
      (schema): ChatCompletionFunctionTool => ({
        type: "function",
        function: {
          name: schema.name,
          description: schema.description,
          parameters: schema.parameters,
        },
      }),
    );
    const messages: ChatCompletionMessageParam[] = [
      { role: "system", content: this.redact(request.systemPrompt) },
      { role: "user", content: this.redact(request.prompt) },
    ];
    const maxTurns = request.maxTurns ?? DEFAULT_MAX_TURNS;
    const runner = this.options.runner ?? new NodeCommandRunner();

    while (true) {
      if (this.isAborted()) return this.aborted();

      let raw: unknown;
      try {
        raw = await create(
          this.#params(messages, tools),
          request.signal === undefined ? undefined : { signal: request.signal },
        );
      } catch (error) {
        if (this.isAborted() || isAbortError(error)) return this.aborted();
        return this.failed(this.#apiError(error, url));
      }

      const validated = ChatResponseSchema.safeParse(raw);
      if (!validated.success) {
        return this.failed(
          `The model server returned an unexpected response format (${validated.error.issues[0]?.message ?? "invalid payload"}).`,
        );
      }
      const response = validated.data;
      if (response.id !== undefined) this.sessionId ??= response.id;
      this.turns += 1;
      this.#countUsage(response);

      const cost = response.usage?.cost;
      const reportedCost = typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
      // A reported cost counts even on a local URL: a local proxy may forward to a paid API.
      if (reportedCost) this.costUsd += cost;
      else if (!local && request.maxBudgetUsd !== undefined)
        return this.failed(unpricedMessage(url));

      // biome-ignore lint/style/noNonNullAssertion: the schema requires one choice.
      const choice = response.choices[0]!;
      const message = choice.message;
      if (
        (typeof message.refusal === "string" && message.refusal.trim() !== "") ||
        choice.finish_reason === "content_filter"
      ) {
        return this.stopped("refused", message.refusal ?? "blocked by content filter");
      }

      const text = message.content ?? "";
      if (text.trim() !== "") {
        this.lastText = text;
        this.emit({ kind: "assistant-text", message: text });
      }
      const calls = message.tool_calls ?? [];

      if (this.overBudget(calls.length > 0)) return this.stopped("budget_exceeded");
      if (calls.length === 0) return this.finalizeAnswer(text);
      if (this.turns >= maxTurns) return this.stopped("max_turns");
      if (this.#tokens >= DEFAULT_MAX_TOTAL_TOKENS) {
        return this.result(
          "budget_exceeded",
          `The ${request.phase} phase stopped after using its limit of ${DEFAULT_MAX_TOTAL_TOKENS.toLocaleString("en-US")} tokens. Try again with a narrower request.`,
        );
      }

      messages.push({
        role: "assistant",
        content: text === "" ? null : this.redact(text),
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.function.name, arguments: this.redact(call.function.arguments) },
        })),
      });
      for (const call of calls) {
        if (this.isAborted()) return this.aborted();
        const content = await this.handleToolCall(
          call.function.name,
          call.function.arguments,
          enabled,
          runner,
        );
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
    }
  }

  #countUsage(response: ChatResponse): void {
    const usage = response.usage;
    if (usage === undefined || usage === null) return;
    const total = usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
    if (Number.isFinite(total) && total > 0) this.#tokens += total;
  }

  #clientTransport(url: URL): ChatCreateFn {
    const apiKey = (this.env.OPSCREW_COMPATIBLE_API_KEY ?? "").trim() || PLACEHOLDER_API_KEY;
    const client = new OpenAI({
      apiKey,
      baseURL: url.toString(),
      // Never send the user's OpenAI organization or project ids to another server.
      organization: null,
      project: null,
      adminAPIKey: null,
      ...(this.options.fetch === undefined
        ? {}
        : { fetch: this.options.fetch as unknown as typeof globalThis.fetch }),
      maxRetries: 2,
    });
    return (params, options) =>
      client.chat.completions.create(
        params,
        options?.signal === undefined ? undefined : { signal: options.signal },
      );
  }

  #params(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionFunctionTool[],
  ): ChatCompletionCreateParamsNonStreaming {
    const { output } = this.request;
    const params: ChatCompletionCreateParamsNonStreaming = { model: this.model, messages };
    if (tools.length > 0) params.tools = tools;
    if (output !== undefined) {
      params.response_format = { type: "json_schema", json_schema: outputJsonSchema(output) };
    }
    return params;
  }

  #apiError(error: unknown, url: URL): string {
    const status = isRecord(error) && typeof error.status === "number" ? error.status : undefined;
    if (status === 401 || status === 403) {
      return `The server at ${url.origin} refused the request (HTTP ${status}). Set OPSCREW_COMPATIBLE_API_KEY to the key it expects, then try again.`;
    }
    if (status === 404) {
      return `The server at ${url.origin} answered HTTP 404. Check that it serves model "${this.model}" and that OPSCREW_COMPATIBLE_BASE_URL includes its API path (often /v1).`;
    }
    if (error instanceof Error && error.name === "APIConnectionError") {
      return `OpsCrew could not reach the server at ${url.origin}. Check that it is running and that OPSCREW_COMPATIBLE_BASE_URL is right.`;
    }
    return `The model server failed: ${errorMessage(error)}`;
  }
}

function unpricedMessage(url: URL): string {
  return `OpsCrew has no price for models at ${url.host} and the server did not report a cost (usage.cost), so it cannot keep to the spending limit. Run without --max-budget, or use a server that reports usage.cost.`;
}
