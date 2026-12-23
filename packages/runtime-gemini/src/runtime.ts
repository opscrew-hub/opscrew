import {
  type Content,
  type GenerateContentConfig,
  type GenerateContentParameters,
  GoogleGenAI,
  type Part,
  ThinkingLevel,
} from "@google/genai";
import type {
  AgentRuntime,
  ApprovalRequest,
  AuditLog,
  BuiltinTool,
  CommandRunner,
  Effort,
  FetchLike,
  PhaseName,
  PhaseRequest,
  PhaseResult,
  PhaseStopReason,
  RuntimeAvailability,
  RuntimeEvent,
  ToolPolicy,
} from "@opscrew/contracts";
import {
  builtinToolSchemas,
  errorMessage,
  gateAndRunBuiltinTool,
  isRecord,
  modelOutputMismatch,
  NodeCommandRunner,
  PROFILE_TOOLS,
  type ToolExecResult,
} from "@opscrew/core";
import { z } from "zod";
import { calculateUsageCost, resolveModelPrice } from "./pricing";

/** Default Gemini model for `adapt` and every phase but `analyze` (plan decision 9). */
export const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";

/** Default Gemini model for the read-only Analyst (`analyze`, plan decision 9). */
export const DEFAULT_GEMINI_ANALYST_MODEL = "gemini-3.8-flash";

const DEFAULT_MAX_TURNS = 40;

const VERTEX_SETUP =
  "set GOOGLE_GENAI_USE_VERTEXAI=true with GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION (such as us-central1 or global) and sign in with `gcloud auth application-default login`";

const CREDENTIAL_HINT = `Set GEMINI_API_KEY (or GOOGLE_API_KEY) for the Gemini API, or ${VERTEX_SETUP} to use Vertex AI.`;

/**
 * Thinking levels per model (research R2). `xhigh` exists only on these two; the other listed
 * models stop at `high`. Models not listed get no thinking level, so their own default applies.
 */
const XHIGH_MODELS = new Set(["gemini-4-neon", "gemini-4-hydrogen"]);
const HIGH_MODELS = new Set([
  "gemini-4-carbon",
  "gemini-4-argon",
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
]);

/** Candidate finish reasons that mean the model or Google's filters declined the request. */
const REFUSAL_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "MODEL_ARMOR",
]);

/** Finish reasons after which the answer is usable (`MAX_TOKENS` may cut it; zod then decides). */
const NORMAL_FINISH_REASONS = new Set(["STOP", "MAX_TOKENS", "FINISH_REASON_UNSPECIFIED"]);

/**
 * `ai.models.generateContent` as the runtime uses it. Injected in unit tests so no network calls
 * happen. The abort signal travels in `params.config.abortSignal`.
 */
export type GenerateContentFn = (params: GenerateContentParameters) => Promise<unknown>;

export interface GeminiAgentRuntimeOptions {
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
  /** Explicit default model overriding the per-phase defaults. */
  defaultModel?: string;
  /** Parent environment. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Subprocess runner for `Bash` tool calls. Defaults to `NodeCommandRunner`. */
  runner?: CommandRunner;
  /** Custom `fetch` passed to the `@google/genai` client (for tests or proxies). */
  fetch?: FetchLike;
  /** Direct `generateContent` transport override for deterministic unit tests. */
  generateContent?: GenerateContentFn;
  /** Clock for the dated price table. Defaults to the current time. */
  now?: () => Date;
  /** Host platform override for `Bash` shell resolution (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** File-existence check override for `Bash` shell resolution (defaults to `existsSync`). */
  fileExists?: (filePath: string) => boolean;
  /** Executable lookup override for `Bash` shell resolution (defaults to `findExecutable`). */
  findBin?: (name: string, env: Record<string, string | undefined>) => string | undefined;
}

/** How the runtime reaches Gemini, from the environment. */
export type GeminiAuth =
  | { kind: "api-key"; variable: "GEMINI_API_KEY" | "GOOGLE_API_KEY"; apiKey: string }
  | { kind: "vertex"; project: string; location: string }
  | { kind: "missing"; reason: string; hint: string };

/**
 * Reads the Gemini credentials from `env`. The Vertex AI flag (`GOOGLE_GENAI_USE_ENTERPRISE`,
 * else `GOOGLE_GENAI_USE_VERTEXAI`, `true` in any case, as the SDK reads them) selects Vertex AI
 * with Application Default Credentials and needs a project and a location. Otherwise
 * `GEMINI_API_KEY`, then `GOOGLE_API_KEY` (research R2).
 */
export function resolveGeminiAuth(env: Record<string, string | undefined>): GeminiAuth {
  const value = (name: string) => (env[name] ?? "").trim();
  const flag = env.GOOGLE_GENAI_USE_ENTERPRISE ?? env.GOOGLE_GENAI_USE_VERTEXAI;
  if (flag !== undefined && flag.trim().toLowerCase() === "true") {
    const project = value("GOOGLE_CLOUD_PROJECT");
    const location = value("GOOGLE_CLOUD_LOCATION");
    if (project !== "" && location !== "") return { kind: "vertex", project, location };
    const absent = [
      project === "" ? "GOOGLE_CLOUD_PROJECT" : "",
      location === "" ? "GOOGLE_CLOUD_LOCATION" : "",
    ]
      .filter((name) => name !== "")
      .join(" and ");
    return {
      kind: "missing",
      reason: `Vertex AI is switched on for Gemini, but ${absent} is not set, so OpsCrew cannot run its AI agents.`,
      hint: `To use Vertex AI, ${VERTEX_SETUP}. To use the Gemini API instead, unset the Vertex AI flag and set GEMINI_API_KEY.`,
    };
  }
  for (const variable of ["GEMINI_API_KEY", "GOOGLE_API_KEY"] as const) {
    const apiKey = value(variable);
    if (apiKey !== "") return { kind: "api-key", variable, apiKey };
  }
  return {
    kind: "missing",
    reason:
      "No Gemini API key or Vertex AI project was found, so OpsCrew cannot run its AI agents.",
    hint: CREDENTIAL_HINT,
  };
}

// =============================================================================================
// generateContent response validation (constitution V). Loose objects keep every field, so the
// model's content is replayed exactly as it came (thought signatures included).
// =============================================================================================

const FunctionCallSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
});

const PartSchema = z.looseObject({
  text: z.string().optional(),
  thought: z.boolean().optional(),
  thoughtSignature: z.string().optional(),
  functionCall: FunctionCallSchema.optional(),
});

const ContentSchema = z.looseObject({
  role: z.string().optional(),
  parts: z.array(PartSchema).optional(),
});

const UsageSchema = z.looseObject({
  promptTokenCount: z.number().nullable().optional(),
  cachedContentTokenCount: z.number().nullable().optional(),
  candidatesTokenCount: z.number().nullable().optional(),
  thoughtsTokenCount: z.number().nullable().optional(),
});

const GeminiResponseSchema = z.looseObject({
  responseId: z.string().optional(),
  candidates: z
    .array(
      z.looseObject({
        content: ContentSchema.optional(),
        finishReason: z.string().optional(),
        finishMessage: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z
    .looseObject({
      blockReason: z.string().optional(),
      blockReasonMessage: z.string().optional(),
    })
    .optional(),
  usageMetadata: UsageSchema.optional(),
});

type FunctionCall = z.infer<typeof FunctionCallSchema>;

/**
 * `AgentRuntime` on the Gemini API or Vertex AI through `@google/genai`'s `generateContent`, with
 * OpsCrew's own tool loop: automatic function calling is off and no Google-hosted tools are ever
 * declared. Every tool call runs locally after `ToolPolicy` and `ApprovalHandler`, and every
 * prompt and tool result is redacted before it leaves the machine.
 */
export class GeminiAgentRuntime implements AgentRuntime {
  readonly id = "gemini";
  readonly #options: GeminiAgentRuntimeOptions;
  readonly #explicitDefaultModel: string | undefined;

  constructor(options: GeminiAgentRuntimeOptions) {
    this.#options = options;
    const trimmed = options.defaultModel?.trim();
    this.#explicitDefaultModel = trimmed === "" ? undefined : trimmed;
  }

  defaultModelFor(phase: PhaseName): string {
    if (this.#explicitDefaultModel !== undefined) return this.#explicitDefaultModel;
    return phase === "analyze" ? DEFAULT_GEMINI_ANALYST_MODEL : DEFAULT_GEMINI_MODEL;
  }

  async isConfigured(): Promise<RuntimeAvailability> {
    const auth = resolveGeminiAuth(this.#env());
    if (auth.kind !== "missing") return { ok: true };
    return { ok: false, reason: auth.reason, hint: auth.hint };
  }

  async runPhase<T>(request: PhaseRequest<T>): Promise<PhaseResult<T>> {
    return new GeminiPhaseRun(
      this.#options,
      this.#env(),
      this.defaultModelFor(request.phase),
      request,
    ).run();
  }

  #env(): Record<string, string | undefined> {
    return this.#options.env ?? process.env;
  }
}

class GeminiPhaseRun<T> {
  #sessionId: string | undefined;
  readonly #model: string;
  readonly #auth: GeminiAuth;
  #lastText = "";
  #costUsd = 0;
  #turns = 0;

  constructor(
    private readonly options: GeminiAgentRuntimeOptions,
    private readonly env: Record<string, string | undefined>,
    defaultModel: string,
    private readonly request: PhaseRequest<T>,
  ) {
    this.#model = request.model ?? defaultModel;
    this.#auth = resolveGeminiAuth(env);
  }

  async run(): Promise<PhaseResult<T>> {
    const { request } = this;
    if (this.#isAborted()) return this.#finish(this.#aborted());

    const generate = this.#resolveTransport();
    if (typeof generate === "string") return this.#finish(this.#failed(generate));

    const now = this.options.now ?? (() => new Date());
    if (request.maxBudgetUsd !== undefined && resolveModelPrice(this.#model, now()) === undefined) {
      return this.#finish(this.#failed(unpricedModelMessage(this.#model)));
    }

    const profileTools = PROFILE_TOOLS[request.profile] ?? [];
    const builtins = profileTools.filter(
      (name) => request.builtinTools === undefined || request.builtinTools.includes(name),
    );
    const enabledSet = new Set<string>(builtins);
    const outputSchema =
      request.output === undefined
        ? undefined
        : (z.toJSONSchema(request.output.schema, { target: "draft-07" }) as Record<
            string,
            unknown
          >);
    const contents: Content[] = [{ role: "user", parts: [{ text: this.#redact(request.prompt) }] }];
    const maxTurns = request.maxTurns ?? DEFAULT_MAX_TURNS;
    const runner = this.options.runner ?? new NodeCommandRunner();
    // With tools, the schema goes in the instruction; a last no-tools turn asks for it if needed.
    let structuredTurn = builtins.length === 0;

    this.#emit({ kind: "status", message: `Agent session started (${this.#model}).` });

    let result: PhaseResult<T> | undefined;

    while (true) {
      if (this.#isAborted()) {
        result = this.#aborted();
        break;
      }

      const params = this.#buildParams([...contents], structuredTurn ? [] : builtins, outputSchema);
      let raw: unknown;
      try {
        raw = await generate(params);
      } catch (error) {
        result =
          this.#isAborted() || isAbortError(error)
            ? this.#aborted()
            : this.#failed(this.#formatApiError(error));
        break;
      }

      const validated = GeminiResponseSchema.safeParse(raw);
      if (!validated.success) {
        result = this.#failed(
          `Gemini returned an unexpected response format (${validated.error.issues[0]?.message ?? "invalid payload"}).`,
        );
        break;
      }
      const response = validated.data;
      if (response.responseId !== undefined) this.#sessionId ??= response.responseId;
      this.#turns += 1;
      const usage = response.usageMetadata;
      const noTokenCounts =
        usage === undefined ||
        (usage.promptTokenCount == null && usage.candidatesTokenCount == null);
      if (request.maxBudgetUsd !== undefined && noTokenCounts) {
        // Fail closed: without usage the turn's cost is unknown, so the limit can't be kept.
        result = this.#failed(
          "Gemini did not report token usage (usageMetadata) for a response, so OpsCrew cannot keep to the spending limit. Try again.",
        );
        break;
      }
      this.#costUsd += calculateUsageCost(this.#model, response.usageMetadata, now()).costUsd;

      const blockReason = response.promptFeedback?.blockReason;
      if (blockReason !== undefined && blockReason !== "BLOCKED_REASON_UNSPECIFIED") {
        result = this.#result(
          "refused",
          this.#errorText(
            "refused",
            response.promptFeedback?.blockReasonMessage ??
              `the prompt was blocked (${blockReason})`,
          ),
        );
        break;
      }
      const candidate = response.candidates?.[0];
      if (candidate === undefined) {
        result = this.#failed("Gemini returned no answer. Try again.");
        break;
      }
      const finishReason = candidate.finishReason;
      if (finishReason !== undefined && REFUSAL_FINISH_REASONS.has(finishReason)) {
        result = this.#result(
          "refused",
          this.#errorText("refused", candidate.finishMessage ?? `stopped for ${finishReason}`),
        );
        break;
      }

      const parts = candidate.content?.parts ?? [];
      const turnText = parts
        .filter((part) => part.thought !== true && typeof part.text === "string")
        .map((part) => part.text)
        .join("");
      if (turnText.trim() !== "") {
        this.#lastText = turnText;
        this.#emit({ kind: "assistant-text", message: turnText });
      }
      const calls = parts.flatMap((part) =>
        part.functionCall === undefined ? [] : [part.functionCall],
      );

      if (
        request.maxBudgetUsd !== undefined &&
        (this.#costUsd > request.maxBudgetUsd ||
          (calls.length > 0 && this.#costUsd >= request.maxBudgetUsd))
      ) {
        result = this.#result("budget_exceeded", this.#errorText("budget_exceeded"));
        break;
      }

      if (calls.length === 0) {
        if (finishReason !== undefined && !NORMAL_FINISH_REASONS.has(finishReason)) {
          result = this.#failed(
            `The Gemini agent stopped unexpectedly (${finishReason}${candidate.finishMessage ? `: ${candidate.finishMessage}` : ""}). Try again.`,
          );
          break;
        }
        const answer = this.#finalizeAnswer(turnText);
        if (answer.stopReason === "invalid_output" && !structuredTurn && this.#turns < maxTurns) {
          // Replay the model's content unchanged, then ask for the JSON alone without tools.
          if (candidate.content !== undefined) contents.push(candidate.content as Content);
          contents.push({
            role: "user",
            parts: [{ text: "Reply now with only the JSON object that matches the schema." }],
          });
          structuredTurn = true;
          continue;
        }
        result = answer;
        break;
      }

      if (this.#turns >= maxTurns) {
        result = this.#result("max_turns", this.#errorText("max_turns"));
        break;
      }

      // Constitution IV and thought signatures: the model's parts go back exactly as received;
      // only the tool results OpsCrew adds are redacted.
      contents.push(candidate.content as Content);
      const responseParts: Part[] = [];
      for (const call of calls) {
        if (this.#isAborted()) {
          result = this.#aborted();
          break;
        }
        const outcome = await this.#handleToolCall(call, enabledSet, runner);
        responseParts.push({
          functionResponse: {
            ...(call.id === undefined ? {} : { id: call.id }),
            name: call.name,
            response: outcome.ok ? { output: outcome.output } : { error: outcome.output },
          },
        });
      }
      if (result !== undefined) break;
      contents.push({ role: "user", parts: responseParts });
    }

    if (this.#turns > 0 || this.#costUsd > 0) {
      await this.options.costLedger?.append({
        phase: request.phase,
        model: this.#model,
        costUsd: result.costUsd,
      });
    }
    return this.#finish(result);
  }

  #resolveTransport(): GenerateContentFn | string {
    if (this.options.generateContent !== undefined) return this.options.generateContent;
    const auth = this.#auth;
    if (auth.kind === "missing") return `${auth.reason} ${auth.hint}`;
    const client = new GoogleGenAI({
      ...(auth.kind === "vertex"
        ? { vertexai: true, project: auth.project, location: auth.location }
        : { vertexai: false, apiKey: auth.apiKey }),
      httpOptions: {
        retryOptions: { attempts: 3 },
        ...(this.options.fetch === undefined
          ? {}
          : { fetch: this.options.fetch as unknown as typeof globalThis.fetch }),
      },
    });
    return (params) => client.models.generateContent(params);
  }

  #buildParams(
    contents: Content[],
    builtins: readonly BuiltinTool[],
    outputSchema: Record<string, unknown> | undefined,
  ): GenerateContentParameters {
    const { request } = this;
    let systemInstruction = this.#redact(request.systemPrompt);
    const config: GenerateContentConfig = {
      automaticFunctionCalling: { disable: true },
    };
    if (builtins.length > 0) {
      config.tools = [
        {
          functionDeclarations: builtinToolSchemas(builtins).map((schema) => ({
            name: schema.name,
            description: schema.description,
            parametersJsonSchema: schema.parameters,
          })),
        },
      ];
      if (outputSchema !== undefined) {
        systemInstruction += `\n\nWhen you have finished, reply with only a JSON object, and no other text, that matches this JSON Schema:\n${JSON.stringify(outputSchema)}`;
      }
    } else if (outputSchema !== undefined) {
      config.responseMimeType = "application/json";
      config.responseJsonSchema = outputSchema;
    }
    config.systemInstruction = systemInstruction;
    const thinkingLevel = thinkingLevelFor(this.#model, request.effort);
    if (thinkingLevel !== undefined) config.thinkingConfig = { thinkingLevel };
    if (request.signal !== undefined) config.abortSignal = request.signal;
    return { model: this.#model, contents, config };
  }

  /** Hands one function call to core's gate; returns the redacted text the model gets back. */
  #handleToolCall(
    call: FunctionCall,
    enabledTools: ReadonlySet<string>,
    runner: CommandRunner,
  ): Promise<ToolExecResult> {
    const { options, request } = this;
    return gateAndRunBuiltinTool(call.name, call.args ?? {}, {
      policy: options.policy,
      audit: options.audit,
      redact: (text) => this.#redact(text),
      ...(options.redactLines === undefined ? {} : { redactLines: options.redactLines }),
      ...(options.approvals === undefined ? {} : { approvals: options.approvals }),
      emit: (event) => this.#emit(event),
      phase: request.phase,
      profile: request.profile,
      enabledTools,
      ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
      projectRoot: request.projectRoot,
      env: this.env,
      runner,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.fileExists === undefined ? {} : { fileExists: options.fileExists }),
      ...(options.findBin === undefined ? {} : { findBin: options.findBin }),
    });
  }

  #finalizeAnswer(text: string): PhaseResult<T> {
    const base = this.#baseResult(this.#redact(text));
    if (this.request.output === undefined) {
      return { ...base, ok: true, stopReason: "completed" };
    }
    const parsed = this.request.output.schema.safeParse(parseJson(text));
    if (!parsed.success) {
      return {
        ...base,
        ok: false,
        stopReason: "invalid_output",
        error: this.#redact(modelOutputMismatch(this.request.output.name, parsed.error)),
      };
    }
    return { ...base, ok: true, stopReason: "completed", output: parsed.data };
  }

  /**
   * 401 and 403 mean a rejected key or credentials. The Gemini API also answers an invalid key
   * with 400 and the reason `API_KEY_INVALID`. The key itself is never part of the message.
   */
  #formatApiError(error: unknown): string {
    const status = getHttpStatus(error);
    const message = errorMessage(error);
    const keyRejected =
      status === 401 ||
      status === 403 ||
      (status === 400 && /API_KEY_INVALID|API key not valid/i.test(message));
    const vertexAdcFailed =
      this.#auth.kind === "vertex" &&
      /could not load the default credentials|unable to detect a project id|invalid_grant|error fetching access token|google_application_credentials|workload identity|metadata server/i.test(
        message,
      );
    if (keyRejected || vertexAdcFailed) {
      if (this.#auth.kind === "vertex") {
        const prefix =
          status !== undefined
            ? `Vertex AI refused the request (HTTP ${status}).`
            : `Vertex AI sign-in failed (${message}).`;
        return `${prefix} Check your Application Default Credentials (\`gcloud auth application-default login\`, or \`google-github-actions/auth\` with \`id-token: write\` and \`roles/aiplatform.user\` in GitHub Actions), that GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION are right, and that the principal may use model "${this.#model}" there, then try again.`;
      }
      const variable = this.#auth.kind === "api-key" ? this.#auth.variable : "GEMINI_API_KEY";
      return `Gemini rejected ${variable} (HTTP ${status}). Check that the key is valid and has access to model "${this.#model}", then try again.`;
    }
    return `The Gemini agent failed: ${message}`;
  }

  #errorText(stopReason: PhaseStopReason, detail?: string): string {
    const { request } = this;
    switch (stopReason) {
      case "max_turns":
        return `The ${request.phase} phase stopped after reaching its limit of ${request.maxTurns ?? DEFAULT_MAX_TURNS} turns. Try again with a higher limit or a narrower request.`;
      case "budget_exceeded":
        return `The ${request.phase} phase stopped because it reached its spending limit${request.maxBudgetUsd === undefined ? "" : ` of $${request.maxBudgetUsd}`}. Raise it with --max-budget to continue.`;
      case "refused":
        return detail && detail.trim() !== ""
          ? this.#redact(`The model declined to complete the ${request.phase} phase: ${detail}`)
          : `The model declined to complete the ${request.phase} phase.`;
      case "aborted":
        return `The ${request.phase} phase was cancelled.`;
      default:
        return this.#redact(detail ?? "The Gemini agent stopped because of an error.");
    }
  }

  #baseResult(text: string): PhaseResult<T> {
    const result: PhaseResult<T> = {
      ok: false,
      stopReason: "error",
      text,
      costUsd: this.#costUsd,
      turns: this.#turns,
      model: this.#model,
    };
    if (this.#sessionId !== undefined) result.sessionId = this.#sessionId;
    return result;
  }

  #result(stopReason: PhaseStopReason, error: string): PhaseResult<T> {
    return {
      ...this.#baseResult(this.#redact(this.#lastText)),
      stopReason,
      error: this.#redact(error),
    };
  }

  #aborted(): PhaseResult<T> {
    return this.#result("aborted", this.#errorText("aborted"));
  }

  #failed(message: string): PhaseResult<T> {
    return this.#result("error", message);
  }

  async #finish(result: PhaseResult<T>): Promise<PhaseResult<T>> {
    try {
      await this.options.audit.append({
        kind: "phase",
        actor: "agent",
        action: this.request.phase,
        phase: this.request.phase,
        ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
        detail: `${result.stopReason}; ${result.turns} turns; $${result.costUsd.toFixed(4)}`,
      });
    } catch {
      // The phase result matters more than its summary line in the audit log.
    }
    this.#emit({ kind: "status", message: `Phase ${this.request.phase}: ${result.stopReason}.` });
    return result;
  }

  #emit(event: RuntimeEvent): void {
    const handler = this.request.onEvent;
    if (handler === undefined) return;
    try {
      handler({ ...event, message: shorten(this.#redact(event.message), 500) });
    } catch {
      // A failing progress listener must not break the agent loop.
    }
  }

  #redact(text: string): string {
    return this.options.redact(text);
  }

  #isAborted(): boolean {
    return this.request.signal?.aborted === true;
  }
}

/** OpsCrew's effort as a Gemini thinking level for `model` (research R2), or none if unknown. */
function thinkingLevelFor(model: string, effort: Effort | undefined): ThinkingLevel | undefined {
  if (effort === undefined) return undefined;
  const xhigh = XHIGH_MODELS.has(model);
  if (!xhigh && !HIGH_MODELS.has(model)) return undefined;
  switch (effort) {
    case "low":
      return ThinkingLevel.LOW;
    case "medium":
      return ThinkingLevel.MEDIUM;
    case "high":
      return ThinkingLevel.HIGH;
    default:
      return xhigh ? ThinkingLevel.XHIGH : ThinkingLevel.HIGH;
  }
}

function unpricedModelMessage(model: string): string {
  return `OpsCrew does not have a list price for model "${model}", so it cannot enforce the spending limit. Pick a priced Gemini model (such as ${DEFAULT_GEMINI_ANALYST_MODEL} or ${DEFAULT_GEMINI_MODEL}).`;
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  try {
    return JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    return undefined;
  }
}

function getHttpStatus(error: unknown): number | undefined {
  if (isRecord(error) && typeof error.status === "number") return error.status;
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
