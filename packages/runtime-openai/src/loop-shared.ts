import type {
  ApprovalRequest,
  AuditLog,
  BuiltinTool,
  CommandRunner,
  PhaseOutputSpec,
  PhaseRequest,
  PhaseResult,
  PhaseStopReason,
  RuntimeEvent,
  ToolPolicy,
} from "@opscrew/contracts";
import { gateAndRunBuiltinTool, modelOutputMismatch, PROFILE_TOOLS } from "@opscrew/core";
import { z } from "zod";

export const DEFAULT_MAX_TURNS = 40;

/** The options both agent loops (Responses and Chat Completions) use the same way. */
export interface LoopOptions {
  policy: ToolPolicy;
  audit: AuditLog;
  redact: (text: string) => string;
  /** {@link redact} that keeps a text's lines (normally `lineRedactor(redactor)`). */
  redactLines?: (text: string) => string;
  approvals?: { request(request: ApprovalRequest): Promise<{ approved: boolean }> };
  platform?: NodeJS.Platform;
  fileExists?: (filePath: string) => boolean;
  findBin?: (name: string, env: Record<string, string | undefined>) => string | undefined;
}

/**
 * One phase of an agent loop: the tool calls through core's gate (`gateAndRunBuiltinTool`), the
 * phase's audit summary, the redaction and the results. Each wire format extends it with its own
 * loop.
 */
export abstract class PhaseRun<T> {
  protected sessionId: string | undefined;
  protected lastText = "";
  protected costUsd = 0;
  protected turns = 0;

  constructor(
    private readonly loop: LoopOptions,
    protected readonly env: Record<string, string | undefined>,
    protected readonly request: PhaseRequest<T>,
    protected model: string,
  ) {}

  /** The profile's built-in tools, narrowed to `request.builtinTools` when given. */
  protected enabledBuiltins(): BuiltinTool[] {
    const { request } = this;
    return (PROFILE_TOOLS[request.profile] ?? []).filter(
      (name) => request.builtinTools === undefined || request.builtinTools.includes(name),
    );
  }

  /** Whether the spend so far ends the phase (with tool calls pending, reaching it is enough). */
  protected overBudget(toolCallsPending: boolean): boolean {
    const limit = this.request.maxBudgetUsd;
    return (
      limit !== undefined && (this.costUsd > limit || (toolCallsPending && this.costUsd >= limit))
    );
  }

  /** Hands one tool call to core's gate; returns the redacted text the model gets back. */
  protected async handleToolCall(
    toolName: string,
    rawArguments: string,
    enabledTools: ReadonlySet<string>,
    runner: CommandRunner,
  ): Promise<string> {
    const { loop, request } = this;
    const result = await gateAndRunBuiltinTool(toolName, rawArguments, {
      policy: loop.policy,
      audit: loop.audit,
      redact: (text) => this.redact(text),
      ...(loop.redactLines === undefined ? {} : { redactLines: loop.redactLines }),
      ...(loop.approvals === undefined ? {} : { approvals: loop.approvals }),
      emit: (event) => this.emit(event),
      phase: request.phase,
      profile: request.profile,
      enabledTools,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      projectRoot: request.projectRoot,
      env: this.env,
      runner,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(loop.platform === undefined ? {} : { platform: loop.platform }),
      ...(loop.fileExists === undefined ? {} : { fileExists: loop.fileExists }),
      ...(loop.findBin === undefined ? {} : { findBin: loop.findBin }),
    });
    return result.output;
  }

  /** The final answer, validated against the requested output schema when there is one. */
  protected finalizeAnswer(text: string): PhaseResult<T> {
    const base = this.baseResult(this.redact(text));
    const { output } = this.request;
    if (output === undefined) return { ...base, ok: true, stopReason: "completed" };
    const parsed = output.schema.safeParse(parseJson(text));
    if (!parsed.success) {
      return {
        ...base,
        stopReason: "invalid_output",
        error: this.redact(modelOutputMismatch(output.name, parsed.error)),
      };
    }
    return { ...base, ok: true, stopReason: "completed", output: parsed.data };
  }

  /** A stop that isn't an answer: max turns, budget, refusal or cancellation. */
  protected stopped(stopReason: PhaseStopReason, detail?: string): PhaseResult<T> {
    const { request } = this;
    switch (stopReason) {
      case "max_turns":
        return this.result(
          stopReason,
          `The ${request.phase} phase stopped after reaching its limit of ${request.maxTurns ?? DEFAULT_MAX_TURNS} turns. Try again with a higher limit or a narrower request.`,
        );
      case "budget_exceeded":
        return this.result(
          stopReason,
          `The ${request.phase} phase stopped because it reached its spending limit${request.maxBudgetUsd === undefined ? "" : ` of $${request.maxBudgetUsd}`}. Raise it with --max-budget to continue.`,
        );
      case "refused":
        return this.result(
          stopReason,
          detail && detail.trim() !== ""
            ? `The model declined to complete the ${request.phase} phase: ${detail}`
            : `The model declined to complete the ${request.phase} phase.`,
        );
      case "aborted":
        return this.result(stopReason, `The ${request.phase} phase was cancelled.`);
      default:
        return this.result(stopReason, detail ?? "The agent stopped because of an error.");
    }
  }

  private baseResult(text: string): PhaseResult<T> {
    return {
      ok: false,
      stopReason: "error",
      text,
      costUsd: this.costUsd,
      turns: this.turns,
      model: this.model,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
    };
  }

  /** A failed result with the last assistant text and the redacted `error`. */
  protected result(stopReason: PhaseStopReason, error: string): PhaseResult<T> {
    return {
      ...this.baseResult(this.redact(this.lastText)),
      stopReason,
      error: this.redact(error),
    };
  }

  protected aborted(): PhaseResult<T> {
    return this.stopped("aborted");
  }

  protected failed(message: string): PhaseResult<T> {
    return this.result("error", message);
  }

  /** Writes the phase's audit summary and status event, then returns `result`. */
  protected async finish(result: PhaseResult<T>): Promise<PhaseResult<T>> {
    try {
      await this.loop.audit.append({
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
    this.emit({ kind: "status", message: `Phase ${this.request.phase}: ${result.stopReason}.` });
    return result;
  }

  protected emit(event: RuntimeEvent): void {
    const handler = this.request.onEvent;
    if (handler === undefined) return;
    try {
      handler({ ...event, message: shorten(this.redact(event.message), 500) });
    } catch {
      // A failing progress listener must not break the agent loop.
    }
  }

  protected redact(text: string): string {
    return this.loop.redact(text);
  }

  protected isAborted(): boolean {
    return this.request.signal?.aborted === true;
  }
}

/** The JSON schema request for a phase's structured output (name sanitized, `strict: false`). */
export function outputJsonSchema<T>(output: PhaseOutputSpec<T>) {
  const cleaned = output.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return {
    name: cleaned === "" ? "phase_output" : cleaned,
    ...(output.description === undefined ? {} : { description: output.description }),
    schema: z.toJSONSchema(output.schema, { target: "draft-07" }) as Record<string, unknown>,
    strict: false,
  };
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "APIUserAbortError";
}

function shorten(text: string, max = 300): string {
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
