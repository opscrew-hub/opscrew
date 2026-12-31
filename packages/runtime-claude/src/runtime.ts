import { readFile, stat } from "node:fs/promises";
import path from "node:path";
// Types only: the SDK itself is loaded on the first phase (`loadClaudeAgentSdk`).
import type {
  CanUseTool,
  HookCallback,
  HookJSONOutput,
  Options,
  PermissionResult,
  PostToolUseFailureHookInput,
  PostToolUseHookInput,
  SDKMessage,
  SDKResultError,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type AgentRuntime,
  type ApprovalRequest,
  type AuditLog,
  BUILTIN_TOOLS,
  type CommandRunner,
  type FetchLike,
  type PhaseName,
  type PhaseRequest,
  type PhaseResult,
  type PhaseStopReason,
  type RuntimeAvailability,
  type RuntimeEvent,
  type ToolPolicy,
} from "@opscrew/contracts";
import {
  canonicalJson,
  errorMessage,
  errorText,
  executeBuiltinTool,
  isRecord,
  modelOutputMismatch,
  NodeCommandRunner,
  PROFILE_TOOLS,
  placeholderProblem,
  redactDeep,
  redactKeyLinesIn,
  redactOutput,
  requireNoPlantedRepository,
  resolveAnthropicOidcConfig,
  type SecretRegistrar,
  STRUCTURED_OUTPUT_TOOL,
  sanitizeAgentEnv,
  type ToolExecResult,
  UNMASKED_RESULT,
  validateOidcBaseUrl,
  withGitSafety,
} from "@opscrew/core";
import { z } from "zod";
import { BASH_ENV, BASH_SERVER, BASH_TOOL, type BashServerSdk, bashServer } from "./bash-tool";
import { type AnthropicOidcTokenFileHandle, startAnthropicOidcTokenFile } from "./oidc";
import {
  CLAUDE_AGENT_SDK,
  CLAUDE_AGENT_SDK_VERSION,
  type ClaudeAgentSdkOptions,
  type ClaudeSdk,
  loadClaudeAgentSdk,
} from "./sdk";

/** The subset of the SDK's `query()` the runtime uses; `typeof query` satisfies it. */
export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

interface RuntimeOptions {
  /** Decides every tool call (normally `DefaultToolPolicy`). */
  policy: ToolPolicy;
  audit: AuditLog;
  /** Applied to prompts, streamed events, tool results and final text (normally `Redactor.redact`). */
  redact: (text: string) => string;
  /** {@link redact} that keeps a text's lines (normally `lineRedactor(redactor)`). */
  redactLines?: (text: string) => string;
  /** Asked when the policy returns `ask`. Without it, such calls are denied. */
  approvals?: { request(request: ApprovalRequest): Promise<{ approved: boolean }> };
  costLedger?: {
    append(entry: { phase: PhaseName; model?: string; costUsd: number }): Promise<void>;
  };
  /** Model used when the request names none. Defaults to `claude-opus-5-5`. */
  defaultModel?: string;
  /** Parent environment. Defaults to `process.env`; sanitised before it reaches the agent. */
  env?: Record<string, string | undefined>;
  /** Custom `fetch` used for GitHub Actions OIDC identity token requests (injectable for tests). */
  fetch?: FetchLike;
  /** Registers freshly minted OIDC tokens with the caller's redactor. */
  onSecret?: SecretRegistrar;
  /** Runs the agent's shell commands. Default: `NodeCommandRunner`. */
  runner?: CommandRunner;
  /** Refresh interval (ms) for `ANTHROPIC_IDENTITY_TOKEN_FILE` (defaults to 2 minutes). */
  refreshIntervalMs?: number;
}

/**
 * The runtime's options, with how it reaches the SDK: `sdk` finds (or installs) it on the first
 * phase; `queryFn` (and `sdkTools`, for a phase with `Bash`) replaces it in tests.
 */
export type ClaudeAgentRuntimeOptions = RuntimeOptions &
  ({ sdk: ClaudeAgentSdkOptions } | { queryFn: QueryFn; sdkTools?: BashServerSdk });

/** SDK tools OpsCrew agents never get, disallowed explicitly as defence in depth. */
const ALWAYS_DISALLOWED = [
  "MultiEdit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "KillShell",
  // Claude Code's own Bash is replaced by OpsCrew's (`bashServer`).
  "Bash",
  "Skill",
  "SlashCommand",
  "ExitPlanMode",
  "AskUserQuestion",
] as const;

const CREDENTIAL_HINT =
  "Set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), configure GitHub Actions OIDC federation (ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_FEDERATION_RULE_ID with `id-token: write`), or route through a cloud provider by setting " +
  "CLAUDE_CODE_USE_BEDROCK=1, CLAUDE_CODE_USE_VERTEX=1 or CLAUDE_CODE_USE_FOUNDRY=1 with that " +
  "provider's credentials.";

/**
 * Seconds the SDK waits for the PreToolUse gate. An `ask` decision waits for a person to answer
 * the approval prompt, and approvals have no deadline of their own, so the gate allows 30
 * minutes. When the SDK cancels the hook (its timeout fired), the gate settles as a denial, the
 * permission callback repeats it, and a call that runs anyway is caught as ungated: a timeout
 * always fails closed.
 */
export const PRE_TOOL_USE_TIMEOUT_SECONDS = 30 * 60;

/**
 * Seconds the SDK waits for the post-tool hooks: far more than {@link POST_TOOL_USE_LIMIT_SECONDS},
 * so OpsCrew always answers first.
 */
export const POST_TOOL_USE_TIMEOUT_SECONDS = 10 * 60;

/** Seconds for redacting one tool result and one audit append. */
const POST_TOOL_USE_LIMIT_SECONDS = 60;

const UNMASKED_ERROR =
  "OpsCrew stopped because it could not mask what a tool returned, so the agent does not get it. Run the command again; if it stops at the same place, report it with `opscrew bug-report`.";

/** The largest file masked as a whole for a read of a part of it. */
const MAX_WHOLE_READ_BYTES = 2 * 1024 * 1024;

/** How long a phase that ends waits for Claude Code's report of a result it was given. */
const REPORT_WAIT_MS = 10_000;

/** How long a phase that ends waits for a call that does not return. */
const CALL_WAIT_MS = 30_000;

const UNGATED_ERROR =
  "OpsCrew stopped because a tool ran without passing its safety gate. This usually means " +
  "managed Claude Code settings on this machine disable or restrict hooks (for example " +
  "`disableAllHooks` or `allowManagedHooksOnly` in managed-settings.json, found under " +
  "/etc/claude-code on Linux, /Library/Application Support/ClaudeCode on macOS or " +
  "C:\\Program Files\\ClaudeCode on Windows). Check those settings with your administrator, " +
  "then run OpsCrew again.";

type Gate =
  | { allowed: true; decision: "allow" | "approved" }
  | { allowed: false; decision: "deny" | "refused"; reason: string };

/** The gate's decision on one call, with the call it is for. */
interface Decided {
  readonly tool: string;
  readonly input: unknown;
  readonly gate: Promise<Gate>;
  /** Set once OpsCrew's Bash ran it. */
  used?: true;
}

/**
 * `AgentRuntime` backed by the Claude Agent SDK (FR-010). Every tool call passes through the tool
 * policy once, in a pre-tool-use hook that nothing auto-approves around (the permission callback
 * only repeats the hook's decision), no user or project Claude settings are loaded, the agent
 * environment is sanitised and every text that leaves the runtime is redacted.
 */
export class ClaudeAgentRuntime implements AgentRuntime {
  readonly id = "claude-agent-sdk";
  readonly #options: ClaudeAgentRuntimeOptions;
  readonly #defaultModel: string;
  #sdk: Promise<ClaudeSdk> | undefined;

  constructor(options: ClaudeAgentRuntimeOptions) {
    this.#options = options;
    this.#defaultModel = options.defaultModel ?? "claude-opus-5-5";
  }

  async isConfigured(): Promise<RuntimeAvailability> {
    const env = this.#env();
    if (hasDirectOrCloudClaudeAuth(env)) {
      return { ok: true };
    }
    const oidc = resolveAnthropicOidcConfig(env);
    if (oidc.status === "incomplete") {
      return { ok: false, reason: oidc.reason, hint: oidc.hint };
    }
    if (oidc.status === "ready") {
      const baseUrlError = validateAnthropicOidcBaseUrl(env.ANTHROPIC_BASE_URL);
      if (baseUrlError !== undefined) {
        return {
          ok: false,
          reason: baseUrlError,
          hint: "Unset ANTHROPIC_BASE_URL (or point it at https://api.anthropic.com) to use Anthropic OIDC federation, or set ANTHROPIC_API_KEY for a third-party gateway.",
        };
      }
      return { ok: true };
    }
    return {
      ok: false,
      reason: "No Claude credentials were found, so OpsCrew cannot run its AI agents.",
      hint: CREDENTIAL_HINT,
    };
  }

  async runPhase<T>(request: PhaseRequest<T>): Promise<PhaseResult<T>> {
    // The SDK's own program starts Git in the project's folder, whatever Git's version.
    requireNoPlantedRepository(request.projectRoot);
    return new PhaseRun(
      this.#options,
      () => this.#loadSdk(),
      this.#defaultModel,
      this.#env(),
      request,
    ).run();
  }

  #env(): Record<string, string | undefined> {
    return this.#options.env ?? process.env;
  }

  /** The SDK, loaded once per runtime (an install the user refused is not asked again). */
  #loadSdk(): Promise<ClaudeSdk> {
    const options = this.#options;
    this.#sdk ??=
      "queryFn" in options
        ? Promise.resolve({ query: options.queryFn, ...options.sdkTools })
        : loadClaudeAgentSdk(options.sdk, this.#env());
    return this.#sdk;
  }
}

/** State and behaviour for one `runPhase` call. */
class PhaseRun<T> {
  /** The decisions on the calls in progress and on the denied ones, by tool-use id. */
  readonly #gates = new Map<string, Decided>();
  #sessionId: string | undefined;
  #model: string | undefined;
  #lastText = "";
  #refused = false;
  /** Why the phase was stopped: a tool ran without its gate, or a result could not be masked. */
  #stopped: string | undefined;
  /** Set once the phase is to end early: no further call is allowed. */
  #ending = false;
  /**
   * The calls Claude Code did not report the result of yet, by tool-use id: running, or returned,
   * its result masked now or given to Claude Code.
   */
  readonly #open = new Map<string, "running" | "returned">();
  /** The timers of {@link REPORT_WAIT_MS}, by tool-use id. */
  readonly #reports = new Map<string, NodeJS.Timeout>();
  /** The timer of {@link CALL_WAIT_MS}. */
  #callWait: NodeJS.Timeout | undefined;
  #controller: AbortController | undefined;
  /** Active `ANTHROPIC_IDENTITY_TOKEN_FILE` path for this phase; never readable by agent tools. */
  #tokenFilePath: string | undefined;
  /** Active `CLAUDE_CODE_FEDERATION_CACHE_DIR` path for this phase; never readable by agent tools. */
  #cacheDirPath: string | undefined;

  constructor(
    private readonly options: ClaudeAgentRuntimeOptions,
    private readonly loadSdk: () => Promise<ClaudeSdk>,
    private readonly defaultModel: string,
    private readonly env: Record<string, string | undefined>,
    private readonly request: PhaseRequest<T>,
  ) {}

  async run(): Promise<PhaseResult<T>> {
    const { request } = this;
    const controller = new AbortController();
    this.#controller = controller;
    const onAbort = () => this.#end();
    if (this.#isAborted()) return this.#finish(this.#aborted());
    request.signal?.addEventListener("abort", onAbort, { once: true });

    let effectiveEnv = this.env;
    let tokenFile: AnthropicOidcTokenFileHandle | undefined;
    if (!hasDirectOrCloudClaudeAuth(this.env)) {
      const oidc = resolveAnthropicOidcConfig(this.env);
      if (oidc.status === "incomplete") {
        request.signal?.removeEventListener("abort", onAbort);
        return this.#finish(this.#failed(`${oidc.reason} ${oidc.hint}`));
      }
      if (oidc.status === "ready") {
        const baseUrlError = validateAnthropicOidcBaseUrl(this.env.ANTHROPIC_BASE_URL);
        if (baseUrlError !== undefined) {
          request.signal?.removeEventListener("abort", onAbort);
          return this.#finish(
            this.#failed(
              `${baseUrlError} Unset ANTHROPIC_BASE_URL (or point it at https://api.anthropic.com) to use Anthropic OIDC federation, or set ANTHROPIC_API_KEY for a third-party gateway.`,
            ),
          );
        }
        try {
          tokenFile = await startAnthropicOidcTokenFile({
            env: this.env,
            config: oidc.config,
            projectRoot: request.projectRoot,
            ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
            ...(this.options.onSecret === undefined ? {} : { onSecret: this.options.onSecret }),
            onWarn: (message) => this.#emit({ kind: "status", message }),
            ...(this.options.refreshIntervalMs === undefined
              ? {}
              : { refreshIntervalMs: this.options.refreshIntervalMs }),
          });
          this.#tokenFilePath = tokenFile.filePath;
          this.#cacheDirPath = tokenFile.cacheDir;
          effectiveEnv = {
            ...this.env,
            ANTHROPIC_AUTH_TOKEN: undefined,
            ANTHROPIC_API_KEY: undefined,
            ANTHROPIC_IDENTITY_TOKEN_FILE: tokenFile.filePath,
            CLAUDE_CODE_FEDERATION_CACHE_DIR: tokenFile.cacheDir,
          };
        } catch (error) {
          request.signal?.removeEventListener("abort", onAbort);
          return this.#finish(
            this.#failed(
              errorText(error, `Anthropic OIDC authentication failed: ${errorMessage(error)}`),
            ),
          );
        }
      }
    }

    let result: SDKResultMessage | undefined;
    let failure: PhaseResult<T> | undefined;
    try {
      let sdk: ClaudeSdk;
      try {
        sdk = await this.loadSdk();
      } catch (error) {
        return this.#finish(
          this.#failed(
            errorText(error, `OpsCrew could not load the Claude Agent SDK: ${errorMessage(error)}`),
          ),
        );
      }

      try {
        const stream = sdk.query({
          prompt: this.#redact(request.prompt),
          options: this.buildOptions(controller, sdk, effectiveEnv),
        });
        for await (const message of stream) {
          if (message.type === "result") result = message;
          else this.#observe(message);
          if (this.#ending && this.#open.size === 0) break;
        }
      } catch (error) {
        failure =
          this.#stopped !== undefined || this.#isAborted() || isAbortError(error)
            ? this.#aborted()
            : this.#failed(`The Claude agent failed: ${errorMessage(error)}`);
      }
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      clearTimeout(this.#callWait);
      for (const timer of this.#reports.values()) clearTimeout(timer);
      await tokenFile?.stop();
      this.#tokenFilePath = undefined;
      this.#cacheDirPath = undefined;
    }

    if (this.#stopped !== undefined) {
      return this.#finish({ ...this.#empty(), stopReason: "error", error: this.#stopped });
    }
    if (failure !== undefined) return this.#finish(failure);
    if (this.#ending) return this.#finish(this.#aborted());
    if (result === undefined) {
      return this.#finish(
        this.#isAborted()
          ? this.#aborted()
          : this.#failed("The Claude agent stopped without reporting a result."),
      );
    }
    const mapped = this.#mapResult(result);
    await this.options.costLedger?.append({
      phase: request.phase,
      ...(mapped.model === undefined ? {} : { model: mapped.model }),
      costUsd: mapped.costUsd,
    });
    return this.#finish(mapped);
  }

  /** The SDK options for this request. Exposed for tests through the injected `queryFn`. */
  buildOptions(
    controller: AbortController,
    sdk: Partial<BashServerSdk>,
    env: Record<string, string | undefined> = this.env,
  ): Options {
    const { request } = this;
    const profileTools = PROFILE_TOOLS[request.profile] ?? [];
    const builtins = profileTools.filter(
      (name) => request.builtinTools === undefined || request.builtinTools.includes(name),
    );
    const native = builtins.filter((name) => name !== "Bash");
    const systemPrompt = this.#redact(request.systemPrompt);

    // One gate (constitution I): the PreToolUse hook (no matcher) decides every call, built-in
    // or the SDK's StructuredOutput, and its allow or deny is final. No `allowedTools`: a
    // bare entry would auto-approve the whole tool, so the SDK would skip `canUseTool`
    // (CLAUDE_SDK_CAN_USE_TOOL_SHADOWED). `canUseTool` stays only as the prompt surface for a
    // call the SDK still wants a decision on; it returns the hook's cached decision, so nothing
    // prompts or blocks an allowed call in a non-interactive run, and nothing is decided twice.
    const options: Options = {
      abortController: controller,
      cwd: request.projectRoot,
      model: request.model ?? this.defaultModel,
      systemPrompt:
        request.profile === "edit-repo"
          ? { type: "preset", preset: "claude_code", append: systemPrompt }
          : systemPrompt,
      tools: native,
      disallowedTools: [
        ...BUILTIN_TOOLS.filter((name) => name !== "Bash" && !native.includes(name)),
        ...ALWAYS_DISALLOWED,
      ],
      permissionMode: "default",
      canUseTool: this.#canUseTool,
      hooks: {
        PreToolUse: [{ hooks: [this.#preToolUse], timeout: PRE_TOOL_USE_TIMEOUT_SECONDS }],
        PostToolUse: [{ hooks: [this.#postToolUse], timeout: POST_TOOL_USE_TIMEOUT_SECONDS }],
        PostToolUseFailure: [
          { hooks: [this.#postToolUse], timeout: POST_TOOL_USE_TIMEOUT_SECONDS },
        ],
      },
      settingSources: [],
      strictMcpConfig: true,
      // Files reach the model only through tool calls. The SDK's own Git never takes a folder for
      // a repository by itself.
      env: withGitSafety({
        ...sanitizeAgentEnv(env),
        CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
        ...(builtins.includes("Bash") ? BASH_ENV : {}),
      }),
    };
    if (builtins.includes("Bash")) {
      const { createSdkMcpServer, tool } = sdk;
      if (createSdkMcpServer === undefined || tool === undefined) {
        throw new Error(
          `the Claude Agent SDK installed here is not the version OpsCrew needs, ${CLAUDE_AGENT_SDK_VERSION}, so it cannot hold OpsCrew's Bash tool. Run \`npm install ${CLAUDE_AGENT_SDK}@${CLAUDE_AGENT_SDK_VERSION}\` where it is installed (add -g for a global install), then run OpsCrew again`,
        );
      }
      options.mcpServers = {
        [BASH_SERVER]: bashServer({ createSdkMcpServer, tool }, (input, id, signal) =>
          this.#runBash(input, id, env, signal, controller.signal),
        ),
      };
      // A call of `Bash` by its usual name reaches OpsCrew's.
      options.toolAliases = { Bash: BASH_TOOL };
    }
    if (request.maxTurns !== undefined) options.maxTurns = request.maxTurns;
    if (request.maxBudgetUsd !== undefined) options.maxBudgetUsd = request.maxBudgetUsd;
    if (request.effort !== undefined) options.effort = request.effort;
    if (request.output !== undefined) {
      options.outputFormat = {
        type: "json_schema",
        schema: z.toJSONSchema(request.output.schema, { target: "draft-07" }) as Record<
          string,
          unknown
        >,
      };
    }
    return options;
  }

  // -------------------------------------------------------------------------------------------
  // Tool gating
  // -------------------------------------------------------------------------------------------

  /**
   * Runs a `Bash` call the gate allowed, once: the same command with the same time limit. Any other
   * call is refused and stops the phase.
   */
  async #runBash(
    input: Record<string, unknown>,
    toolUseId: string | undefined,
    env: Record<string, string | undefined>,
    ...signals: Array<AbortSignal | undefined>
  ): Promise<ToolExecResult> {
    const decided = toolUseId === undefined ? undefined : this.#gates.get(toolUseId);
    if (this.#ending) return { ok: false, output: "The phase is ending." };
    const own =
      decided?.tool === "Bash" && decided.used !== true && sameCommand(decided.input, input);
    if (own) decided.used = true;
    const gate = own ? await decided.gate : undefined;
    if (gate?.allowed !== true) {
      await this.#stopUngated("Bash", describeInput("Bash", input), gate);
      return { ok: false, output: UNGATED_ERROR };
    }
    const redact = (text: string) => this.#redact(text);
    const result = await executeBuiltinTool("Bash", input, {
      projectRoot: this.request.projectRoot,
      env,
      runner: this.options.runner ?? new NodeCommandRunner(),
      signal: AbortSignal.any(signals.filter((signal) => signal !== undefined)),
      redact,
    });
    try {
      const output: unknown = redact(result.output);
      if (typeof output === "string") return { ok: result.ok, output };
    } catch {
      // The result is not shown then.
    }
    return { ok: false, output: UNMASKED_RESULT };
  }

  readonly #preToolUse: HookCallback = async (
    input,
    toolUseId,
    { signal },
  ): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== "PreToolUse") return {};
    this.#sessionId ??= input.session_id;
    const tool = toolName(input.tool_name);
    const id = input.tool_use_id ?? toolUseId;
    const gate = this.#gates.has(id ?? "")
      ? await this.#denyRepeatedId(tool, input.tool_input)
      : await this.#gate(tool, input.tool_input, id, signal);
    // Bash masks its own result.
    if (gate.allowed && id !== undefined && tool !== "Bash") this.#open.set(id, "running");
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: gate.allowed ? "allow" : "deny",
        permissionDecisionReason: gate.allowed
          ? "Allowed by the OpsCrew tool policy."
          : gate.reason,
      },
    };
  };

  readonly #canUseTool: CanUseTool = async (name, input, { toolUseID }) => {
    const tool = toolName(name);
    const decided = this.#gates.get(toolUseID);
    const same =
      decided === undefined ||
      (decided.tool === tool && canonicalJson(decided.input) === canonicalJson(input));
    const gate = same
      ? await this.#gate(tool, input, toolUseID)
      : await this.#denyRepeatedId(tool, input);
    const decision: PermissionResult = gate.allowed
      ? { behavior: "allow", updatedInput: input }
      : { behavior: "deny", message: gate.reason };
    return decision;
  };

  /**
   * After a call: the audit line and the masked result. When masking fails or the phase is ending,
   * Claude Code gets {@link withheld} in its place and stops.
   */
  readonly #postToolUse: HookCallback = async (input, _id, { signal }): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") {
      return {};
    }
    const id = input.tool_use_id;
    this.#open.set(id, "returned");
    const deadline = performance.now() + POST_TOOL_USE_TIMEOUT_SECONDS * 1000;
    // Nobody waits for the answer any more: the phase ends at once.
    const onAbort = () => {
      if (!this.#ending) this.#stopped = UNMASKED_ERROR;
      this.#ending = true;
      this.#controller?.abort();
    };
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    let output: HookJSONOutput | undefined;
    let limit: NodeJS.Timeout | undefined;
    try {
      const tooSlow = new Promise<never>((_resolve, reject) => {
        limit = setTimeout(
          () => reject(new Error("Masking took too long.")),
          POST_TOOL_USE_LIMIT_SECONDS * 1000,
        );
      });
      output = await Promise.race([this.#afterTool(input), tooSlow]);
      if (performance.now() >= deadline) onAbort();
    } catch {
      this.#stopped ??= UNMASKED_ERROR;
      this.#end();
    } finally {
      clearTimeout(limit);
      signal.removeEventListener("abort", onAbort);
      // A fallback: the phase normally closes the call at Claude Code's own report.
      clearTimeout(this.#reports.get(id));
      this.#reports.set(
        id,
        setTimeout(() => this.#close(id), REPORT_WAIT_MS),
      );
    }
    if (output !== undefined && !this.#ending) return output;
    return {
      continue: false,
      stopReason: this.#stopped ?? "The phase was cancelled.",
      ...(input.hook_event_name === "PostToolUse" && {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: withheld(input.tool_response),
        },
      }),
    };
  };

  /**
   * Ends the phase early, once Claude Code reported the result of every open call. A call that does
   * not return within {@link CALL_WAIT_MS} is waited for no longer.
   */
  #end(): void {
    this.#ending = true;
    if (this.#open.size === 0) {
      this.#controller?.abort();
      return;
    }
    this.#callWait ??= setTimeout(() => {
      for (const [id, state] of this.#open) if (state === "running") this.#open.delete(id);
      this.#end();
    }, CALL_WAIT_MS);
  }

  /** The call `id` is over. */
  #close(id: string): void {
    clearTimeout(this.#reports.get(id));
    this.#reports.delete(id);
    this.#open.delete(id);
    if (this.#ending) this.#end();
  }

  async #afterTool(
    input: PostToolUseHookInput | PostToolUseFailureHookInput,
  ): Promise<HookJSONOutput> {
    this.#sessionId ??= input.session_id;
    const tool = toolName(input.tool_name);
    const decided = this.#gates.get(input.tool_use_id);
    const gate = decided?.tool === tool ? await decided.gate : undefined;
    const failed = input.hook_event_name === "PostToolUseFailure";
    const target = describeInput(tool, input.tool_input);
    if (gate?.allowed !== true) {
      await this.#stopUngated(tool, target, gate);
      return {};
    }
    // The call ended, so its decision is used up.
    this.#gates.delete(input.tool_use_id);
    try {
      await this.options.audit.append({
        kind: "tool-call",
        actor: "agent",
        ...this.#toolFields(tool, target),
        decision: gate.decision,
        ...(failed
          ? { detail: redactOutput(`failed: ${input.error}`, (text) => this.#redact(text)) }
          : {}),
      });
    } catch {
      // The call already ran; a failed audit write must not break the agent loop.
    }
    this.#emit({
      kind: "tool-result",
      tool,
      message: failed ? `${tool} failed` : `${tool} finished`,
    });
    if (input.hook_event_name !== "PostToolUse") return {};
    // Constitution IV: whatever a tool returned (a file read, a grep hit, command output) reaches
    // the model only after redaction, so a hard-coded key in the repository is never sent on.
    // A part of a file or of a command's output can start inside a key.
    const redacted =
      (await this.#maskedRead(tool, input.tool_response)) ??
      redactParts(input.tool_response, (text) => this.#redact(text));
    if (redacted === input.tool_response) return {};
    if (!sameShape(redacted, input.tool_response)) throw new Error("The masked result is broken.");
    return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: redacted } };
  }

  /**
   * A tool ran although no gate decision allowed it (the SDK skipped the PreToolUse hook, or ran
   * the call after the gate denied it or timed out). Audits it and makes the phase stop with
   * `UNGATED_ERROR`.
   */
  async #stopUngated(
    tool: string,
    target: string | undefined,
    gate: Gate | undefined,
  ): Promise<void> {
    if (this.#stopped !== undefined) return;
    this.#stopped = UNGATED_ERROR;
    this.#ending = true;
    try {
      await this.options.audit.append({
        kind: "tool-call",
        actor: "agent",
        ...this.#toolFields(tool, target),
        detail:
          gate === undefined
            ? "ungated: the tool ran without passing the OpsCrew safety gate"
            : `ungated: the tool ran although the OpsCrew safety gate answered ${gate.decision}`,
      });
    } catch {
      // Stopping the phase matters more than the audit line.
    }
    this.#emit({
      kind: "tool-denied",
      tool,
      message: `${tool} ran without passing the safety gate; stopping.`,
    });
    this.#end();
  }

  /**
   * Denies a call whose id another call has that did not end yet or was denied: a decision is for
   * one call only. The other call keeps its own.
   */
  #denyRepeatedId(tool: string, input: unknown): Promise<Gate> {
    const reason =
      "This tool call has the same id as another one, so OpsCrew denied it. Make one call at a time.";
    return this.#deny(tool, describeInput(tool, input), "deny", reason).catch(
      (): Gate => ({ allowed: false, decision: "deny", reason }),
    );
  }

  /** Policy decision for one tool call, computed once per tool-use id (hook and callback share it). */
  #gate(
    tool: string,
    input: unknown,
    toolUseId: string | undefined,
    signal?: AbortSignal,
  ): Promise<Gate> {
    if (toolUseId !== undefined) {
      const known = this.#gates.get(toolUseId);
      if (known !== undefined) return known.gate;
    }
    const decided = this.#decide(tool, input).catch(
      (): Gate => ({
        allowed: false,
        decision: "deny",
        reason: "OpsCrew could not check this tool call, so it was denied.",
      }),
    );
    // A cancelled hook (the SDK's timeout fired) settles the gate as a denial: fail closed.
    let settled = false;
    void decided.then(() => {
      settled = true;
    });
    const pending =
      signal === undefined
        ? decided
        : Promise.race([
            decided,
            this.#onCancel(signal, () => settled, tool, describeInput(tool, input)),
          ]);
    if (toolUseId !== undefined) this.#gates.set(toolUseId, { tool, input, gate: pending });
    return pending;
  }

  /**
   * Resolves to a denial once `signal` aborts before the decision settled; never settles
   * otherwise (a late abort changes nothing and writes no audit line).
   */
  #onCancel(
    signal: AbortSignal,
    decided: () => boolean,
    tool: string,
    target: string | undefined,
  ): Promise<Gate> {
    const reason = "The safety check for this tool call took too long, so it was denied.";
    return new Promise<void>((resolve) => {
      const fire = () => {
        if (!decided()) resolve();
      };
      if (signal.aborted) fire();
      else signal.addEventListener("abort", fire, { once: true });
    }).then(() =>
      this.#deny(tool, target, "deny", reason).catch(
        (): Gate => ({ allowed: false, decision: "deny", reason }),
      ),
    );
  }

  async #decide(tool: string, input: unknown): Promise<Gate> {
    if (this.#ending) return { allowed: false, decision: "deny", reason: "The phase is ending." };
    const { request } = this;
    // The policy allows StructuredOutput in every profile (it has no side effects); only this
    // runtime knows whether the phase asked for a structured result at all.
    if (tool === STRUCTURED_OUTPUT_TOOL && request.output === undefined) {
      return this.#deny(
        tool,
        undefined,
        "deny",
        "This phase did not ask for a structured result, so StructuredOutput is not available.",
      );
    }
    const target = describeInput(tool, input);
    if (
      (this.#tokenFilePath !== undefined || this.#cacheDirPath !== undefined) &&
      referencesOidcArtifacts(input, request.projectRoot, this.#tokenFilePath, this.#cacheDirPath)
    ) {
      return this.#deny(
        tool,
        target,
        "deny",
        "Anthropic OIDC identity token and federation cache files may not be accessed by agent tools.",
      );
    }
    const decision = this.options.policy.evaluate({
      tool,
      input: isRecord(input) ? input : {},
      phase: request.phase,
      profile: request.profile,
      projectRoot: request.projectRoot,
    });

    if (decision.decision === "deny") {
      return this.#deny(tool, target, "deny", decision.reason);
    }
    const problem = await placeholderProblem(tool, input, () => this.#currentFile(input));
    if (problem !== undefined) return this.#deny(tool, target, "deny", problem);
    if (decision.decision === "allow") {
      this.#emit({ kind: "tool-call", tool, message: target ? `${tool}: ${target}` : tool });
      return { allowed: true, decision: "allow" };
    }

    const approvals = this.options.approvals;
    if (approvals === undefined) {
      return this.#deny(
        tool,
        target,
        "deny",
        `${decision.reason} No one is available to approve it in this run, so it was denied.`,
      );
    }
    let details = this.#redact([target ? `${tool}: ${target}` : tool, decision.reason].join("\n"));
    const content = actionsFileContent(tool, input, request.projectRoot);
    if (content !== undefined) {
      // Redacted before the cut, so a cut can never split a secret.
      const shown = this.#redact(content);
      const left = shown.length - SHOWN_CONTENT;
      details += `\n\nThe new content:\n${shown.slice(0, SHOWN_CONTENT)}`;
      if (left > 0) details += `\n… ${left} more characters not shown`;
    }
    let approved = false;
    try {
      const answer = await approvals.request({
        kind: "tool-call",
        title: `Allow the ${request.phase} agent to use ${tool}?`,
        details,
      });
      approved = answer.approved === true;
    } catch {
      approved = false;
    }
    if (!approved) {
      return this.#deny(
        tool,
        target,
        "refused",
        `${decision.reason} The request was not approved.`,
      );
    }
    this.#emit({ kind: "tool-call", tool, message: target ? `${tool}: ${target}` : tool });
    return { allowed: true, decision: "approved" };
  }

  async #deny(
    tool: string,
    target: string | undefined,
    decision: "deny" | "refused",
    rawReason: string,
  ): Promise<Gate> {
    const reason = this.#redact(rawReason);
    await this.options.audit.append({
      kind: "tool-denied",
      actor: "opscrew",
      ...this.#toolFields(tool, target),
      decision,
      detail: reason,
    });
    this.#emit({ kind: "tool-denied", tool, message: `${tool} denied: ${reason}` });
    return { allowed: false, decision, reason };
  }

  /** The audit fields of a tool call: the tool, the phase, the session and what it touches. */
  #toolFields(tool: string, target: string | undefined) {
    return {
      action: tool,
      phase: this.request.phase,
      ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
      ...(target === undefined ? {} : { target: shorten(this.#redact(target)) }),
    };
  }

  // -------------------------------------------------------------------------------------------
  // Messages and results
  // -------------------------------------------------------------------------------------------

  #observe(message: SDKMessage): void {
    if ("session_id" in message && typeof message.session_id === "string") {
      this.#sessionId ??= message.session_id;
    }
    if (message.type === "user" && Array.isArray(message.message.content)) {
      // Also a call that failed before it ran, which no hook follows.
      for (const block of message.message.content) {
        if (block.type === "tool_result") this.#close(block.tool_use_id);
      }
      return;
    }
    if (message.type === "assistant") {
      const texts: string[] = [];
      for (const block of message.message.content) {
        if (block.type === "text" && block.text.trim() !== "") texts.push(block.text);
      }
      if (texts.length > 0) {
        const text = texts.join("\n");
        if (message.parent_tool_use_id === null) this.#lastText = text;
        this.#emit({ kind: "assistant-text", message: text });
      }
      return;
    }
    if (message.type === "system") {
      if (message.subtype === "init") {
        this.#model = message.model;
        this.#emit({ kind: "status", message: `Agent session started (${message.model}).` });
      } else if (message.subtype === "model_refusal_no_fallback") {
        this.#refused = true;
      }
    }
  }

  #mapResult(message: SDKResultMessage): PhaseResult<T> {
    const { request } = this;
    const costUsd = Number.isFinite(message.total_cost_usd)
      ? Math.max(0, message.total_cost_usd)
      : 0;
    const modelIds = Object.keys(message.modelUsage ?? {});
    const model = this.#model ?? modelIds[0] ?? request.model ?? this.defaultModel;
    const base: PhaseResult<T> = {
      ok: false,
      stopReason: "error",
      text: this.#redact(this.#lastText),
      costUsd,
      turns: message.num_turns ?? 0,
      model,
    };
    const sessionId = message.session_id ?? this.#sessionId;
    if (sessionId !== undefined) base.sessionId = sessionId;

    if (message.subtype !== "success") {
      const stopReason = errorStopReason(message, this.#isAborted());
      return { ...base, stopReason, error: this.#errorText(stopReason, message.errors) };
    }

    base.text = this.#redact(message.result ?? "");
    if (message.is_error) {
      return {
        ...base,
        error: this.#redact(message.result || "The Claude agent reported an error."),
      };
    }
    if (this.#refused || message.stop_reason === "refusal") {
      return { ...base, stopReason: "refused", error: this.#errorText("refused", []) };
    }
    if (request.output === undefined) return { ...base, ok: true, stopReason: "completed" };

    const candidate = message.structured_output ?? parseJson(message.result);
    const parsed = request.output.schema.safeParse(candidate);
    if (!parsed.success) {
      return {
        ...base,
        stopReason: "invalid_output",
        error: this.#redact(modelOutputMismatch(request.output.name, parsed.error)),
      };
    }
    return { ...base, ok: true, stopReason: "completed", output: parsed.data };
  }

  #errorText(stopReason: PhaseStopReason, errors: readonly string[] | undefined): string {
    const { request } = this;
    switch (stopReason) {
      case "max_turns":
        return `The ${request.phase} phase stopped after reaching its limit of ${request.maxTurns ?? "allowed"} turns. Try again with a higher limit or a narrower request.`;
      case "budget_exceeded":
        return `The ${request.phase} phase stopped because it reached its spending limit${request.maxBudgetUsd === undefined ? "" : ` of $${request.maxBudgetUsd}`}. Raise the budget to continue.`;
      case "invalid_output":
        return `The model could not produce output in the expected ${request.output?.name ?? "structured"} format.`;
      case "refused":
        return `The model declined to complete the ${request.phase} phase.`;
      case "aborted":
        return `The ${request.phase} phase was cancelled.`;
      default: {
        const detail = (errors ?? []).filter((e) => e.trim() !== "").join("; ");
        return this.#redact(
          detail === ""
            ? "The Claude agent stopped because of an error."
            : `The Claude agent stopped: ${detail}`,
        );
      }
    }
  }

  #aborted(): PhaseResult<T> {
    return { ...this.#empty(), stopReason: "aborted", error: this.#errorText("aborted", []) };
  }

  #failed(message: string): PhaseResult<T> {
    return { ...this.#empty(), stopReason: "error", error: this.#redact(message) };
  }

  #empty(): PhaseResult<T> {
    const result: PhaseResult<T> = {
      ok: false,
      stopReason: "error",
      text: this.#redact(this.#lastText),
      costUsd: 0,
      turns: 0,
      model: this.#model ?? this.request.model ?? this.defaultModel,
    };
    if (this.#sessionId !== undefined) result.sessionId = this.#sessionId;
    return result;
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

  /**
   * The response of a `Read`, its part of the file taken from the whole file once masked, so a part
   * that starts inside a key is masked and the lines keep their numbers. `undefined` for any other
   * response, and when the file is over {@link MAX_WHOLE_READ_BYTES} or no longer the same.
   */
  async #maskedRead(tool: string, response: unknown): Promise<unknown> {
    if (tool !== "Read" || !isRecord(response) || !isRecord(response.file)) return undefined;
    const { filePath, content, startLine } = response.file;
    if (typeof filePath !== "string" || typeof content !== "string" || content === "") {
      return undefined;
    }
    let text: string;
    try {
      const file = path.resolve(this.request.projectRoot, filePath);
      if ((await stat(file)).size > MAX_WHOLE_READ_BYTES) return undefined;
      text = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
    } catch {
      return undefined;
    }
    const from = typeof startLine === "number" && startLine > 0 ? startLine - 1 : 0;
    const part = (whole: string) =>
      whole
        .split(/\r?\n/)
        .slice(from, from + content.split("\n").length)
        .join("\n");
    if (part(text) !== content.replace(/\r\n/g, "\n")) return undefined;
    const redact = (value: string) => this.#redact(value);
    const masked = part((this.options.redactLines ?? redact)(text));
    const own =
      part(text) === masked
        ? response
        : { ...response, file: { ...response.file, content: masked } };
    return redactDeep(own, redact);
  }

  /** The content of the file a tool call names, or `undefined` without one. */
  async #currentFile(input: unknown): Promise<string | undefined> {
    if (!isRecord(input) || typeof input.file_path !== "string") return undefined;
    try {
      return await readFile(path.resolve(this.request.projectRoot, input.file_path), "utf8");
    } catch {
      return undefined;
    }
  }

  #redact(text: string): string {
    return this.options.redact(text);
  }

  #isAborted(): boolean {
    return this.request.signal?.aborted === true;
  }
}

function errorStopReason(message: SDKResultError, aborted: boolean): PhaseStopReason {
  switch (message.subtype) {
    case "error_max_turns":
      return "max_turns";
    case "error_max_budget_usd":
      return "budget_exceeded";
    case "error_max_structured_output_retries":
      return "invalid_output";
    default:
      if (aborted || message.terminal_reason?.startsWith("aborted") === true) return "aborted";
      return "error";
  }
}

/** A short, human-readable description of what a tool call touches (path, command, pattern). */
function describeInput(tool: string, input: unknown): string | undefined {
  // StructuredOutput's input is the phase's answer, not something the call touches.
  if (tool === STRUCTURED_OUTPUT_TOOL || !isRecord(input)) return undefined;
  const pick = (key: string) =>
    typeof input[key] === "string" ? (input[key] as string) : undefined;
  const value =
    tool === "Bash"
      ? pick("command")
      : (pick("file_path") ?? pick("notebook_path") ?? pick("pattern") ?? pick("path"));
  return value;
}

/** Characters of a GitHub Actions file's new content an approval request shows. */
const SHOWN_CONTENT = 4000;

/**
 * The new text a Write, Edit or MultiEdit puts into a GitHub Actions file: anything under
 * `.github/`, or an `action.yml`/`action.yaml` anywhere. GitHub runs it with the repository's
 * secrets once pushed, so whoever approves the write sees what it says, not only its name.
 */
function actionsFileContent(tool: string, input: unknown, root: string): string | undefined {
  if (!isRecord(input) || typeof input.file_path !== "string") return undefined;
  const segments = path
    .relative(root, path.resolve(root, input.file_path))
    .toLowerCase()
    .split(/[\\/]+/);
  const base = segments.at(-1);
  if (segments[0] !== ".github" && base !== "action.yml" && base !== "action.yaml") {
    return undefined;
  }
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (tool === "Write") return text(input.content);
  if (tool === "Edit") return text(input.new_string);
  if (tool === "MultiEdit" && Array.isArray(input.edits)) {
    return input.edits.map((edit) => (isRecord(edit) ? text(edit.new_string) : "")).join("\n---\n");
  }
  return undefined;
}

/** Whether two `Bash` inputs run the same: only these arguments reach the tool. */
function sameCommand(decided: unknown, input: Record<string, unknown>): boolean {
  return (
    isRecord(decided) &&
    decided.command === input.command &&
    decided.timeout_ms === input.timeout_ms
  );
}

/** The tool's name in the policy, approvals, audit and events: OpsCrew's own Bash is `Bash`. */
function toolName(name: string): string {
  return name === BASH_TOOL ? "Bash" : name;
}

/** Shortens text for audit targets. Callers redact first, so a cut can never split a secret. */
function shorten(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  try {
    return JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    return undefined;
  }
}

function hasDirectOrCloudClaudeAuth(env: Record<string, string | undefined>): boolean {
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  const flag = (name: string) => env[name] === "1";
  return (
    set("ANTHROPIC_API_KEY") ||
    set("ANTHROPIC_AUTH_TOKEN") ||
    flag("CLAUDE_CODE_USE_BEDROCK") ||
    flag("CLAUDE_CODE_USE_VERTEX") ||
    flag("CLAUDE_CODE_USE_FOUNDRY")
  );
}

function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validateAnthropicOidcBaseUrl(baseURL: string | undefined): string | undefined {
  return validateOidcBaseUrl(baseURL, "api.anthropic.com", "Anthropic", "ANTHROPIC_BASE_URL");
}

/** True when a tool call's arguments target or mention the active OIDC token file or cache dir. */
function referencesOidcArtifacts(
  input: unknown,
  projectRoot: string,
  tokenFilePath: string | undefined,
  cacheDirPath: string | undefined,
): boolean {
  if (!isRecord(input)) return false;
  const targets = [tokenFilePath, cacheDirPath]
    .filter((p): p is string => p !== undefined)
    .map((p) => ({ norm: normalizeComparePath(p), base: path.basename(p).toLowerCase() }));
  for (const key of ["file_path", "path"]) {
    const raw = input[key];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const candidate = normalizeComparePath(path.resolve(projectRoot, raw));
    for (const target of targets) {
      if (candidate === target.norm || candidate.startsWith(`${target.norm}${path.sep}`)) {
        return true;
      }
    }
  }
  const command = input.command;
  if (typeof command === "string") {
    const lower = command.toLowerCase();
    if (
      lower.includes("anthropic_identity_token_file") ||
      lower.includes("claude_code_federation_cache_dir")
    ) {
      return true;
    }
    for (const target of targets) {
      if (lower.includes(target.norm.toLowerCase()) || lower.includes(target.base)) {
        return true;
      }
    }
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** The names of a result's fields that say which kind of result it is. */
const KIND_FIELDS = new Set(["type", "mode"]);

/**
 * A tool's result with {@link UNMASKED_RESULT} in place of each text, in the form the tool's
 * results have.
 */
function withheld(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    return KIND_FIELDS.has(key) && /^[a-z_/-]{1,24}$/.test(value) ? value : UNMASKED_RESULT;
  }
  if (Array.isArray(value)) return value.map((item) => withheld(item));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, withheld(item, name)]),
  );
}

/** Whether `a` has the lists, fields and kinds of values `b` has. */
function sameShape(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) {
    return Array.isArray(a) && a.length === b.length && b.every((item, i) => sameShape(a[i], item));
  }
  if (!isRecord(b)) return typeof a === typeof b && (a === null) === (b === null);
  if (!isRecord(a)) return false;
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((key) => sameShape(a[key], b[key]));
}

/**
 * `value` with every string in it redacted, and the lines of a key whose first line is not there
 * masked: in each string, and across a list of strings (a patch's lines). Returns `value` itself when
 * nothing changed.
 */
function redactParts(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redactOutput(value, redact);
  if (Array.isArray(value)) {
    const items = value.every((item) => typeof item === "string")
      ? redactKeyLinesIn(value.map(redact))
      : value.map((item) => redactParts(item, redact));
    return items.every((item, i) => item === value[i]) ? value : items;
  }
  if (!isRecord(value)) return value;
  const entries = Object.entries(value).map(([key, item]) => [key, redactParts(item, redact)]);
  return entries.every(([key, item]) => item === value[key as string])
    ? value
    : Object.fromEntries(entries);
}
