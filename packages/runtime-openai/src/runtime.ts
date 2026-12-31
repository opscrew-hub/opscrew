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
  errorMessage,
  isRecord,
  NodeCommandRunner,
  redactDeep,
  requireNoPlantedRepository,
  resolveOpenAIOidcConfig,
  type SecretRegistrar,
  validateOidcBaseUrl,
} from "@opscrew/core";
import OpenAI from "openai";
import { OAuthError, SubjectTokenProviderError } from "openai/auth";
import type {
  ResponseCreateParamsNonStreaming,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import { z } from "zod";
import { DEFAULT_MAX_TURNS, isAbortError, outputJsonSchema, PhaseRun } from "./loop-shared";
import { createOpenAIOidcClientOptions } from "./oidc";
import {
  calculateUsageCost,
  type ModelPrice,
  resolveModelPrice,
  supportsReasoningEffort,
} from "./pricing";
import { toolDefinitionsFor } from "./tools";

/** Default OpenAI model for the Code-change agent and general phases (`gpt-6.2-sol`). */
export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

/** Default OpenAI model for the read-only Analyst (`analyze` phase: `gpt-6-luna`). */
export const DEFAULT_OPENAI_ANALYST_MODEL = "gpt-6-luna";

const CREDENTIAL_HINT =
  "Set OPENAI_API_KEY (and optionally OPENAI_BASE_URL for an OpenAI-compatible gateway such as OpenRouter), configure GitHub Actions OIDC federation (OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_WIF_AUDIENCE with `id-token: write`), or set ANTHROPIC_API_KEY to use Claude.";

/**
 * Subset of `client.responses.create` used by the runtime. Injected in unit tests so no network
 * calls happen.
 */
export type ResponsesCreateFn = (
  params: ResponseCreateParamsNonStreaming,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

export interface OpenAIAgentRuntimeOptions {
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
    append(entry: { phase: PhaseName; model?: string; costUsd: number }): Promise<void>;
  };
  /** Explicit default model overriding the per-phase defaults (`gpt-6-luna` / `gpt-6.2-sol`). */
  defaultModel?: string;
  /** Parent environment. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Subprocess runner for `Bash` tool calls. Defaults to `NodeCommandRunner`. */
  runner?: CommandRunner;
  /** Custom `fetch` implementation passed to the OpenAI SDK client (for tests or proxies). */
  fetch?: FetchLike;
  /** Direct Responses API transport override for deterministic unit tests. */
  responsesCreate?: ResponsesCreateFn;
  /** Pricing lookup override (defaults to the dated OpenAI list-price table). */
  resolvePrice?: (model: string) => ModelPrice | undefined;
  /** Host platform override for `Bash` shell resolution (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** File-existence check override for `Bash` shell resolution (defaults to `existsSync`). */
  fileExists?: (filePath: string) => boolean;
  /** Executable lookup override for `Bash` shell resolution (defaults to `findExecutable`). */
  findBin?: (name: string, env: Record<string, string | undefined>) => string | undefined;
  /** Registers freshly minted OIDC/access tokens with the caller's redactor. */
  onSecret?: SecretRegistrar;
}

// =============================================================================================
// Responses API response validation (constitution V)
// =============================================================================================

const OutputTextPartSchema = z.looseObject({
  type: z.literal("output_text"),
  text: z.string(),
});

const OutputRefusalPartSchema = z.looseObject({
  type: z.literal("refusal"),
  refusal: z.string(),
});

const OtherContentPartSchema = z.looseObject({
  type: z.string().refine((t) => t !== "output_text" && t !== "refusal", {
    message: "Malformed message content part",
  }),
});

const MessageOutputItemSchema = z.looseObject({
  type: z.literal("message"),
  content: z.array(
    z.union([OutputTextPartSchema, OutputRefusalPartSchema, OtherContentPartSchema]),
  ),
});

const FunctionCallOutputItemSchema = z.looseObject({
  type: z.literal("function_call"),
  call_id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
});

const ReasoningSummaryPartSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
});

const ReasoningOutputItemSchema = z.looseObject({
  type: z.literal("reasoning"),
  id: z.string().optional(),
  encrypted_content: z.string().nullable().optional(),
  summary: z.array(ReasoningSummaryPartSchema).optional(),
});

const OtherOutputItemSchema = z.looseObject({
  type: z.string().refine((t) => t !== "function_call" && t !== "message" && t !== "reasoning", {
    message: "Malformed output item",
  }),
});

const OutputItemSchema = z.union([
  FunctionCallOutputItemSchema,
  MessageOutputItemSchema,
  ReasoningOutputItemSchema,
  OtherOutputItemSchema,
]);

const UsageSchema = z.looseObject({
  input_tokens: z.number().nullable().optional(),
  output_tokens: z.number().nullable().optional(),
  input_tokens_details: z
    .looseObject({ cached_tokens: z.number().nullable().optional() })
    .nullable()
    .optional(),
  cost: z.number().nullable().optional(),
});

const OpenAIResponseSchema = z.looseObject({
  id: z.string().optional(),
  model: z.string().optional(),
  status: z.string().nullable().optional(),
  output: z.array(OutputItemSchema).optional(),
  output_text: z.string().optional(),
  usage: UsageSchema.nullable().optional(),
  incomplete_details: z
    .looseObject({ reason: z.string().nullable().optional() })
    .nullable()
    .optional(),
  error: z.looseObject({ message: z.string().nullable().optional() }).nullable().optional(),
});

type ValidatedResponse = z.infer<typeof OpenAIResponseSchema>;
type ValidatedOutputItem = z.infer<typeof OutputItemSchema>;
type ValidatedFunctionCall = z.infer<typeof FunctionCallOutputItemSchema>;

/**
 * `AgentRuntime` backed by the official `openai` SDK's Responses API (`responses.create`, stateless
 * `store: false`). Every tool call is executed locally by OpsCrew after passing through
 * `ToolPolicy` and `ApprovalHandler`, with all inputs and tool results redacted before leaving the
 * machine.
 */
export class OpenAIAgentRuntime implements AgentRuntime {
  readonly id = "openai-responses";
  readonly #options: OpenAIAgentRuntimeOptions;
  readonly #explicitDefaultModel: string | undefined;

  constructor(options: OpenAIAgentRuntimeOptions) {
    this.#options = options;
    const trimmed = options.defaultModel?.trim();
    this.#explicitDefaultModel = trimmed === "" ? undefined : trimmed;
  }

  defaultModelFor(phase: PhaseName): string {
    if (this.#explicitDefaultModel !== undefined) return this.#explicitDefaultModel;
    return phase === "analyze" ? DEFAULT_OPENAI_ANALYST_MODEL : DEFAULT_OPENAI_MODEL;
  }

  async isConfigured(): Promise<RuntimeAvailability> {
    const env = this.#env();
    const key = (env.OPENAI_API_KEY ?? "").trim();
    if (key !== "") return { ok: true };
    const oidc = resolveOpenAIOidcConfig(env);
    if (oidc.status === "incomplete") {
      return { ok: false, reason: oidc.reason, hint: oidc.hint };
    }
    if (oidc.status === "ready") {
      const baseUrlError = validateOpenAIOidcBaseUrl(env.OPENAI_BASE_URL?.trim());
      if (baseUrlError !== undefined) {
        return {
          ok: false,
          reason: baseUrlError,
          hint: "Unset OPENAI_BASE_URL (or point it at https://api.openai.com/v1) to use OpenAI OIDC federation, or set OPENAI_API_KEY for a third-party gateway.",
        };
      }
      return { ok: true };
    }
    return {
      ok: false,
      reason: "No OpenAI API key was found, so OpsCrew cannot run its AI agents.",
      hint: CREDENTIAL_HINT,
    };
  }

  async runPhase<T>(request: PhaseRequest<T>): Promise<PhaseResult<T>> {
    requireNoPlantedRepository(request.projectRoot);
    const env = this.#env();
    return new OpenAIPhaseRun(
      this.#options,
      env,
      this.defaultModelFor(request.phase),
      request,
    ).run();
  }

  #env(): Record<string, string | undefined> {
    return this.#options.env ?? process.env;
  }
}

class OpenAIPhaseRun<T> extends PhaseRun<T> {
  constructor(
    private readonly options: OpenAIAgentRuntimeOptions,
    env: Record<string, string | undefined>,
    defaultModel: string,
    request: PhaseRequest<T>,
  ) {
    super(options, env, request, request.model ?? defaultModel);
  }

  async run(): Promise<PhaseResult<T>> {
    const { request } = this;
    if (this.isAborted()) return this.finish(this.aborted());

    const createResponse = this.#resolveTransport();
    if (typeof createResponse === "string") {
      return this.finish(this.failed(createResponse));
    }

    const hasGatewayBaseUrl = (this.env.OPENAI_BASE_URL ?? "").trim() !== "";
    const lookupPrice = this.options.resolvePrice ?? resolveModelPrice;
    if (
      request.maxBudgetUsd !== undefined &&
      !hasGatewayBaseUrl &&
      lookupPrice(this.model) === undefined
    ) {
      return this.finish(this.failed(unpricedModelMessage(this.model)));
    }

    const builtins = this.enabledBuiltins();
    const enabledSet = new Set<string>(builtins);
    const toolDefs = toolDefinitionsFor(builtins);
    const instructions = this.redact(request.systemPrompt);
    const input: ResponseInputItem[] = [{ role: "user", content: this.redact(request.prompt) }];
    const maxTurns = request.maxTurns ?? DEFAULT_MAX_TURNS;
    const runner = this.options.runner ?? new NodeCommandRunner();

    this.emit({ kind: "status", message: `Agent session started (${this.model}).` });

    let result: PhaseResult<T> | undefined;

    while (true) {
      if (this.isAborted()) {
        result = this.aborted();
        break;
      }

      const params = this.#buildParams(instructions, [...input], toolDefs);
      let rawResponse: unknown;
      try {
        rawResponse = await createResponse(
          params,
          request.signal === undefined ? undefined : { signal: request.signal },
        );
      } catch (error) {
        if (this.isAborted() || isAbortError(error)) {
          result = this.aborted();
        } else {
          result = this.failed(this.#formatApiError(error));
        }
        break;
      }

      const validated = OpenAIResponseSchema.safeParse(rawResponse);
      if (!validated.success) {
        result = this.failed(
          `OpenAI returned an unexpected response format (${validated.error.issues[0]?.message ?? "invalid payload"}).`,
        );
        break;
      }
      const response = validated.data;

      if (response.id !== undefined) this.sessionId ??= response.id;
      if (typeof response.model === "string" && response.model.trim() !== "") {
        this.model = response.model;
      }
      this.turns += 1;

      const usageCost = calculateUsageCost(this.model, response.usage, lookupPrice);
      this.costUsd += usageCost.costUsd;

      if (request.maxBudgetUsd !== undefined && !usageCost.priced) {
        result = this.failed(unpricedModelMessage(this.model));
        break;
      }

      const outputItems = response.output ?? [];
      const refusal = extractRefusal(outputItems, response);
      if (refusal !== undefined) {
        result = this.stopped("refused", refusal);
        break;
      }

      const turnText = extractText(outputItems, response.output_text);
      if (turnText !== "") {
        this.lastText = turnText;
        this.emit({ kind: "assistant-text", message: turnText });
      }

      const toolCalls = outputItems.filter(
        (item): item is ValidatedFunctionCall =>
          item.type === "function_call" &&
          "call_id" in item &&
          "name" in item &&
          "arguments" in item,
      );

      if (this.overBudget(toolCalls.length > 0)) {
        result = this.stopped("budget_exceeded");
        break;
      }

      if (toolCalls.length === 0) {
        if (response.status === "failed") {
          const detail = response.error?.message ?? "The OpenAI agent reported a failure.";
          result = this.failed(detail);
          break;
        }
        result = this.finalizeAnswer(turnText);
        break;
      }

      if (this.turns >= maxTurns) {
        result = this.stopped("max_turns");
        break;
      }

      for (const item of outputItems) {
        const forwarded = this.#forwardOutputItem(item);
        if (forwarded !== undefined) input.push(forwarded);
      }

      for (const call of toolCalls) {
        if (this.isAborted()) {
          result = this.aborted();
          break;
        }
        const toolOutput = await this.handleToolCall(call.name, call.arguments, enabledSet, runner);
        input.push({
          type: "function_call_output",
          call_id: call.call_id,
          output: toolOutput,
        });
      }
      if (result !== undefined) break;
    }

    if (this.turns > 0 || this.costUsd > 0) {
      await this.options.costLedger?.append({
        phase: request.phase,
        model: result.model ?? this.model,
        costUsd: result.costUsd,
      });
    }
    return this.finish(result);
  }

  /**
   * Converts a response output item for stateless multi-turn replay (`store: false`).
   * - Reasoning items require `encrypted_content` (requested via `include: ["reasoning.encrypted_content"]`);
   *   `encrypted_content` is kept unredacted so the API can verify it, while any summary text is redacted.
   *   Reasoning items without `encrypted_content` are dropped so OpenAI never returns 404 for `rs_...`.
   * - Function calls and assistant messages are redacted and replayed without server-stored ids.
   */
  #forwardOutputItem(item: ValidatedOutputItem): ResponseInputItem | undefined {
    if (item.type === "reasoning") {
      const id = "id" in item ? item.id : undefined;
      const encrypted = "encrypted_content" in item ? item.encrypted_content : undefined;
      if (
        typeof id !== "string" ||
        id === "" ||
        typeof encrypted !== "string" ||
        encrypted === ""
      ) {
        return undefined;
      }
      const summary =
        "summary" in item && Array.isArray(item.summary)
          ? redactDeep(item.summary, (text) => this.redact(text))
          : [];
      return {
        type: "reasoning",
        id,
        summary,
        encrypted_content: encrypted,
      } as ResponseInputItem;
    }
    if (
      item.type === "function_call" &&
      "call_id" in item &&
      typeof item.call_id === "string" &&
      "name" in item &&
      typeof item.name === "string" &&
      "arguments" in item &&
      typeof item.arguments === "string"
    ) {
      return {
        type: "function_call",
        call_id: item.call_id,
        name: item.name,
        arguments: this.redact(item.arguments),
      } as ResponseInputItem;
    }
    if (item.type === "message" && "content" in item && Array.isArray(item.content)) {
      const text = extractText([item], undefined);
      if (text === "") return undefined;
      return {
        role: "assistant",
        content: this.redact(text),
      } as ResponseInputItem;
    }
    return undefined;
  }

  #usesOidc = false;

  #resolveTransport(): ResponsesCreateFn | string {
    if (this.options.responsesCreate !== undefined) return this.options.responsesCreate;
    const apiKey = (this.env.OPENAI_API_KEY ?? "").trim();
    const baseURL = this.env.OPENAI_BASE_URL?.trim();

    if (apiKey !== "") {
      this.#usesOidc = false;
      const client = new OpenAI({
        apiKey,
        ...(baseURL ? { baseURL } : {}),
        ...(this.options.fetch === undefined
          ? {}
          : { fetch: this.options.fetch as unknown as typeof globalThis.fetch }),
        maxRetries: 2,
      });
      return (params, options) =>
        client.responses.create(
          params,
          options?.signal === undefined ? undefined : { signal: options.signal },
        );
    }

    const oidc = resolveOpenAIOidcConfig(this.env);
    if (oidc.status === "incomplete") {
      return `${oidc.reason} ${oidc.hint}`;
    }
    if (oidc.status === "ready") {
      const baseUrlError = validateOpenAIOidcBaseUrl(baseURL);
      if (baseUrlError !== undefined) {
        return `${baseUrlError} Unset OPENAI_BASE_URL (or point it at https://api.openai.com/v1), or set OPENAI_API_KEY for a third-party gateway.`;
      }
      this.#usesOidc = true;
      const oidcClient = createOpenAIOidcClientOptions({
        env: this.env,
        config: oidc.config,
        ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
        ...(this.options.onSecret === undefined ? {} : { onSecret: this.options.onSecret }),
      });
      const client = new OpenAI({
        apiKey: null,
        workloadIdentity: oidcClient.workloadIdentity,
        ...(baseURL ? { baseURL } : {}),
        fetch: oidcClient.fetch,
        maxRetries: 2,
      });
      return (params, options) =>
        client.responses.create(
          params,
          options?.signal === undefined ? undefined : { signal: options.signal },
        );
    }

    return `No OpenAI API key was found. ${CREDENTIAL_HINT}`;
  }

  #buildParams(
    instructions: string,
    input: ResponseInputItem[],
    toolDefs: ReturnType<typeof toolDefinitionsFor>,
  ): ResponseCreateParamsNonStreaming {
    const { request } = this;
    const reasoningModel = supportsReasoningEffort(this.model);
    const params: ResponseCreateParamsNonStreaming = {
      model: this.model,
      instructions,
      input,
      store: false,
    };
    if (toolDefs.length > 0) params.tools = toolDefs;
    if (reasoningModel) {
      params.include = ["reasoning.encrypted_content"];
      if (request.effort !== undefined) {
        params.reasoning = { effort: request.effort };
      }
    }
    if (request.output !== undefined) {
      params.text = { format: { type: "json_schema", ...outputJsonSchema(request.output) } };
    }
    return params;
  }

  #formatApiError(error: unknown): string {
    if (error instanceof SubjectTokenProviderError) {
      return `OpenAI OIDC identity verification failed: ${errorMessage(error.cause ?? error)}`;
    }
    if (error instanceof OAuthError) {
      return `OpenAI rejected the workload identity token exchange (HTTP ${error.status ?? "auth"}). Check your OpenAI Workload Identity Provider, audience, and service account mapping for this repository and environment/ref.`;
    }
    const status = getHttpStatus(error);
    if (status === 401 || status === 403) {
      const baseURL = this.env.OPENAI_BASE_URL?.trim();
      const where = baseURL ? ` (using OPENAI_BASE_URL=${baseURL})` : "";
      if (this.#usesOidc) {
        return `OpenAI rejected the federated OIDC access token (HTTP ${status})${where}. Check that the mapped service account has access to model "${this.model}", then try again.`;
      }
      return `OpenAI rejected OPENAI_API_KEY (HTTP ${status})${where}. Check that the key is valid and has access to model "${this.model}", then try again.`;
    }
    return `The OpenAI agent failed: ${errorMessage(error)}`;
  }
}

function unpricedModelMessage(model: string): string {
  return `OpsCrew does not have a list price for model "${model}" and the API did not report a turn cost, so it cannot enforce the spending limit. Pick a priced OpenAI model (such as ${DEFAULT_OPENAI_ANALYST_MODEL} or ${DEFAULT_OPENAI_MODEL}) or a gateway that reports usage.cost.`;
}

function extractRefusal(
  output: readonly ValidatedOutputItem[],
  response: ValidatedResponse,
): string | undefined {
  for (const item of output) {
    if (item.type !== "message" || !("content" in item) || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part.type === "refusal" && "refusal" in part && typeof part.refusal === "string") {
        return part.refusal;
      }
    }
  }
  if (
    response.status === "incomplete" &&
    response.incomplete_details?.reason === "content_filter"
  ) {
    return "blocked by content filter";
  }
  return undefined;
}

function extractText(
  output: readonly ValidatedOutputItem[],
  fallbackOutputText: string | undefined,
): string {
  const parts: string[] = [];
  for (const item of output) {
    if (item.type !== "message" || !("content" in item) || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (
        part.type === "output_text" &&
        "text" in part &&
        typeof part.text === "string" &&
        part.text.trim() !== ""
      ) {
        parts.push(part.text);
      }
    }
  }
  if (parts.length > 0) return parts.join("\n");
  return typeof fallbackOutputText === "string" ? fallbackOutputText : "";
}

/**
 * OpenAI Workload Identity tokens are minted for OpenAI itself and must never be sent to a
 * third-party gateway via `OPENAI_BASE_URL`. Returns a plain-English refusal message unless
 * `baseURL` is unset or points at `https://api.openai.com`.
 */
function validateOpenAIOidcBaseUrl(baseURL: string | undefined): string | undefined {
  return validateOidcBaseUrl(baseURL, "api.openai.com", "OpenAI", "OPENAI_BASE_URL");
}

function getHttpStatus(error: unknown): number | undefined {
  if (isRecord(error) && typeof error.status === "number") return error.status;
  return undefined;
}
