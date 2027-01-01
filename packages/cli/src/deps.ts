import type { Readable, Writable } from "node:stream";
import {
  type AdaptGitHub,
  type AddonServices,
  type AffectedRevision,
  type AppControlServices,
  buildPhaseDeps,
  type CanaryServices,
  type DestroyServices,
  type DomainServices,
  type GameSettingsServices,
  type InitServices,
  type LocalhostServices,
  type LocalRunnerServices,
  type LogServices,
  type MoveServices,
  type PhaseDeps,
  type PortainerAccess,
  type PortainerServices,
  type PromoteServices,
  type ProvisionServices,
  type RebootServices,
  type RegistryDsLookup,
  type RegistryNsLookup,
  type RestoreServices,
  type RetargetServices,
  type RollbackServices,
  type RunBenchmarkServices,
  type RunnerGitHubApi,
  type RunnerHostServices,
  type RunSecureOptions,
  type RunVerifyOptions,
  registryDsLookup,
  registryNsLookup,
  type ServerSecretsServices,
  type ServerSnapshotServices,
  type SiteRotationOptions,
  type SshKeyGitHub,
  type UnlockServices,
  type VpnServices,
  type WordPressServices,
} from "@opscrew/agents";
import type {
  AgentRuntime,
  ApprovalHandler,
  Clock,
  CommandRunner,
  FetchLike,
  Reporter,
  StreamRunner,
} from "@opscrew/contracts";
import {
  DefaultToolPolicy,
  hasAnthropicOidcConfig,
  hasOpenAIOidcConfig,
  lineRedactor,
  MemoryApprovalStore,
  NodeCommandRunner,
  nodeRealpath,
  orText,
  registerEnvSecrets,
  systemClock,
} from "@opscrew/core";
import { ClaudeAgentRuntime } from "@opscrew/runtime-claude";
import { GeminiAgentRuntime } from "@opscrew/runtime-gemini";
import { OpenAIAgentRuntime, OpenAICompatibleAgentRuntime } from "@opscrew/runtime-openai";
import { InvalidArgumentError } from "commander";
import { createApprovalHandler, PlanOnlyApprovalHandler } from "./approval";
import type { GameMigrateCliServices, SteamGuardCliServices } from "./commands/game";
import type { ValueInput } from "./commands/values";
import { type CliContext, tokenEnvOf } from "./context";
import { checkActionsPlanFile } from "./report";
import { recordPlans } from "./ui/events/result";
import type { EventSessionOptions } from "./ui/events/session";
import { clackPrompts, type UiPrompts } from "./ui/prompts";

/**
 * Side effects a command uses, replaceable per context. The real CLI uses none of these (each
 * phase builds its defaults from the environment); tests attach fakes with {@link withServices}
 * so commands never touch the network, a cloud, a server, a model or a human.
 */
export interface CliServices {
  /** Agent runtime used instead of the Claude Agent SDK (still dropped with `--no-ai`). */
  runtime?: AgentRuntime;
  fetch?: FetchLike;
  /**
   * Asks a registry's own nameservers for a domain's DS record (the DS wait); default: over the
   * network, unless `fetch` is faked (a test), when no registry is asked.
   */
  registryDs?: RegistryDsLookup;
  /**
   * Asks a registry's RDAP record for a domain's nameservers (the Cloudflare move's switch);
   * default: over the network, unless `fetch` is faked (a test), when no registry is asked.
   */
  registryNs?: RegistryNsLookup;
  runner?: CommandRunner;
  /** Byte pipes to servers (`ssh … docker system dial-stdio`); default core's `NodeStreamRunner`. */
  streams?: StreamRunner;
  clock?: Clock;
  /** Approval handler used instead of the interactive / `--approve <hash>` handler. */
  approvalHandler?: ApprovalHandler;
  /** Terminal prompts (questions, choices, typed names and masked secret values). */
  prompts?: UiPrompts;
  /**
   * Standard input and output of `--ui events` (default: the process's), and the timer of each
   * question's time limit.
   */
  events?: Partial<Pick<EventSessionOptions, "input" | "output" | "setTimer">>;
  /** GitHub client for `adapt` (pull requests). */
  github?: AdaptGitHub;
  /** Home directory used to resolve `~/.opscrew` when `OPSCREW_HOME` is not set. */
  homedir?: string;
  /**
   * Engine, cloud provider, Cloudflare, GitHub, SSH and wait fakes for `provision` and `dns`; its
   * `own` also for `design` (an own server's inspection) and `drift`.
   */
  provision?: ProvisionServices & Pick<ServerSecretsServices, "host">;
  /** Remote shell, port probe and scanners for `secure`. */
  secure?: Omit<RunSecureOptions, "planJson">;
  /** DNS, TLS, TCP and Cloudflare-range fakes for `verify` (HTTP comes from `fetch`). */
  verify?: Omit<RunVerifyOptions, "fetch">;
  /** Streams for `mcp` instead of the process's stdin and stdout. */
  mcp?: { stdin?: Readable; stdout?: Writable };
  /** PATH lookup, Node version and time budget for `init`. */
  init?: InitServices;
  /** Engine, cloud provider, Cloudflare and GitHub fakes for `destroy`. */
  destroy?: DestroyServices;
  /** Engine, both providers, Cloudflare, GitHub, SSH, catalogue and wait fakes for `retarget`. */
  retarget?: RetargetServices;
  /** Both Cloudflare accounts, engine, servers, Portainer, GitHub and registrar fakes for `cloudflare move`. */
  cloudflareMove?: MoveServices;
  /** Cloudflare accounts, registrar, extension and zone fakes for `domain`. */
  domain?: DomainServices;
  /** Engine, Cloudflare, own-server and deploy-user shell fakes for `portainer`. */
  portainer?: PortainerServices;
  /** How `interview` reads the certificate of the user's Portainer and lists its environments. */
  portainerAccess?: PortainerAccess;
  /** This computer's OS, CPU and folders for `localhost trust|untrust`. */
  localhost?: LocalhostServices;
  /** GitHub's runner API, this computer, the signals and the runner's process for `runner start`. */
  localRunner?: LocalRunnerServices;
  /** The servers' shell, the waits and the run id for `benchmark`. */
  benchmark?: RunBenchmarkServices;
  /** GitHub and the target's read-only check for `promote`. */
  promote?: PromoteServices;
  /** Server shell and host adapter fakes for `canary`. */
  canary?: CanaryServices;
  /**
   * GitHub, the target's read-only check, this computer (`localhost`) and the clock of the wait for
   * running deploys (`now`) for `rollback`.
   */
  rollback?: RollbackServices;
  /** The runner machine's shell and host adapter, and GitHub's runner API, for `runner host`. */
  runnerHost?: { machine?: RunnerHostServices; github?: RunnerGitHubApi };
  /** The server's shell, own-server, Portainer and Cloudflare fakes for `logs`. */
  logs?: LogServices;
  /**
   * The servers' shells and Docker APIs, this computer, Portainer, GitHub's deploy runs, Cloudflare
   * (an R2 bucket's account), the providers' whole-server snapshots, their prices and the waits of
   * the health checks for `snapshot` and `restore`.
   */
  snapshot?: ServerSnapshotServices & RestoreServices;
  /** Provider server API, GitHub deploy check, SSH, other-apps check and waits for `reboot`. */
  reboot?: RebootServices;
  /** SSH shell and local key seam for `unlock`. */
  unlock?: UnlockServices;
  /** SSH, localhost, GitHub deploy check, other-apps and Portainer fakes for `start`/`stop`/`restart`. */
  appControl?: AppControlServices;
  /** The app's server's shell for `mail test`. */
  mailTest?: Pick<ProvisionServices, "remote">;
  /** Cloudflare fake for `mail dns`. */
  mailDns?: Pick<ProvisionServices, "sharedCloudflare">;
  /** The deploy user's shell, host adapter, engine, Cloudflare and own-server fakes for `addon`. */
  addon?: AddonServices;
  /**
   * The servers' shells, the host adapter, the key maker and the WireGuard read for `vpn`, for
   * `secure --close-public-ssh|--open-public-ssh`, and for the private network in `status`.
   */
  vpn?: VpnServices;
  /**
   * GitHub's API for the rotations that start a run and follow it: `rotate deploy-key|check-key|
   * preview-key` (the new key's proof) and a site's app secrets (its deploy). Default: the client
   * of the user's GitHub token.
   */
  rotate?: { github?: SshKeyGitHub["api"] & SiteRotationOptions["github"]["api"] };
  /**
   * Calls `stop` when the user stops `logs --follow` or `addon open` (default: Ctrl-C and SIGTERM
   * of this process); returns what unsubscribes it.
   */
  onStop?: (stop: () => void) => () => void;
  /** The app's server's shell, the deploy check and the admin's password for `wordpress install`. */
  wordpress?: WordPressServices;
  /** GitHub, SSH, host, A2S and runner overrides for `opscrew game migrate`. */
  gameMigrate?: GameMigrateCliServices;
  steamGuard?: SteamGuardCliServices;
  /** The login's shell on the game's server for `opscrew game settings`. */
  gameSettings?: GameSettingsServices;
  /** Ends the process after `logs --follow` (default: once stdout and stderr have flushed). */
  endProcess?: () => void;
  /** Standard input for `values set` (default: the process's). */
  valueInput?: ValueInput;
  /** Affected template revisions override for `workflows check` tests (default: `AFFECTED_REVISIONS`). */
  workflowsAffected?: readonly AffectedRevision[];
}

const services = new WeakMap<CliContext, CliServices>();

/** Attaches service overrides to `ctx` (merged with earlier ones) and returns `ctx`. */
export function withServices<T extends CliContext>(ctx: T, overrides: CliServices): T {
  services.set(ctx, { ...services.get(ctx), ...overrides });
  return ctx;
}

/** The service overrides attached to `ctx` (empty for the real CLI). */
export function servicesOf(ctx: CliContext): CliServices {
  return services.get(ctx) ?? {};
}

/** The terminal prompts for `ctx`: the attached fake, or clack. */
export function promptsOf(ctx: CliContext): UiPrompts {
  return servicesOf(ctx).prompts ?? clackPrompts;
}

/** Per-command options for {@link createPhaseDeps}. */
interface PhaseDepsOptions {
  /** The further app's key the command acts on (`chooseApp`, `chooseEnvironment`); default the first app. */
  app?: string | undefined;
  /** The app's environment the command acts on (`chooseEnvironment`); default prod. */
  environment?: string;
  /** Allow a model for this run (`--no-ai` sets false). Default true. */
  ai?: boolean;
  /** Model named with `--model` or `OPSCREW_MODEL`: every runtime's default for this run. */
  model?: string;
  /** Every `--approve <hash>`: the non-interactive handler grants exactly these plans. */
  approveHashes?: readonly string[];
  /** `--yes`: approve the repository and GitHub steps of a non-interactive run (never applies). */
  assumeYes?: boolean;
  /** `--plan-only`: print and record plans in `report.json`, then stop before any mutation. */
  planOnly?: boolean;
  /**
   * Wraps the run's approval handler (for example `destroy`'s typed-confirmation handler); the
   * wrapper decides on the run's clock.
   */
  wrapApprovals?: (handler: ApprovalHandler, clock: Clock) => ApprovalHandler;
  /** Reporter override, for example a quiet one for `--json` output. Default `ctx.reporter`. */
  reporter?: Reporter;
  /**
   * `unused`: the command reads no record of `.opscrew/`, so it goes on where records that came with
   * the repository stop every other command (`buildPhaseDeps`).
   */
  localState?: "unused";
}

/** Credentials or flags that make the Claude Agent SDK usable. */
function claudeConfigured(env: Record<string, string | undefined>): boolean {
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  return (
    set("ANTHROPIC_API_KEY") ||
    set("ANTHROPIC_AUTH_TOKEN") ||
    hasAnthropicOidcConfig(env) ||
    ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some(
      (name) => env[name] === "1",
    )
  );
}

/** Credentials that make the OpenAI Responses runtime usable. */
function openaiConfigured(env: Record<string, string | undefined>): boolean {
  return (env.OPENAI_API_KEY ?? "").trim() !== "" || hasOpenAIOidcConfig(env);
}

/** A Gemini API key, or the Vertex AI flag (`true` in any case, as `@google/genai` reads it). */
function geminiConfigured(env: Record<string, string | undefined>): boolean {
  return (
    ["GEMINI_API_KEY", "GOOGLE_API_KEY"].some((name) => (env[name] ?? "").trim() !== "") ||
    // The same rule the Gemini runtime applies: GOOGLE_GENAI_USE_ENTERPRISE wins when set.
    (env.GOOGLE_GENAI_USE_ENTERPRISE ?? env.GOOGLE_GENAI_USE_VERTEXAI)?.trim().toLowerCase() ===
      "true"
  );
}

/** The address of an OpenAI-compatible server (Ollama, vLLM, LM Studio, llama.cpp). */
function compatibleConfigured(env: Record<string, string | undefined>): boolean {
  return (env.OPSCREW_COMPATIBLE_BASE_URL ?? "").trim() !== "";
}

const RUNTIME_KINDS = ["claude", "openai", "gemini", "openai-compatible"] as const;
type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/**
 * Picks which built-in AI runtime to create from `env` (spec 052 US1.3): `OPSCREW_RUNTIME` when it
 * names one, else the first configured of Anthropic, OpenAI, Gemini and an OpenAI-compatible
 * server, or `undefined` when none is.
 */
function selectRuntimeKind(
  env: Record<string, string | undefined>,
  reporter: Reporter,
): RuntimeKind | undefined {
  const raw = env.OPSCREW_RUNTIME?.trim() ?? "";
  const forced = raw.toLowerCase();
  if (forced === "anthropic") return "claude";
  const named = RUNTIME_KINDS.find((kind) => kind === forced);
  if (named !== undefined) return named;
  if (raw !== "") {
    reporter.warn(
      `Ignoring unknown OPSCREW_RUNTIME=${JSON.stringify(raw)}; expected ${orText(RUNTIME_KINDS.map((kind) => JSON.stringify(kind)))}.`,
    );
  }
  if (claudeConfigured(env)) return "claude";
  if (openaiConfigured(env)) return "openai";
  if (geminiConfigured(env)) return "gemini";
  if (compatibleConfigured(env)) return "openai-compatible";
  return undefined;
}

/** Plain-English hint shown when a command could use a model but none is configured. */
export const MODEL_SETUP_HINT =
  "To use the AI agents, set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN, or ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_FEDERATION_RULE_ID for GitHub Actions OIDC), OPENAI_API_KEY (with optional OPENAI_BASE_URL for compatible gateways, or OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_WIF_AUDIENCE for GitHub Actions OIDC), GEMINI_API_KEY (or GOOGLE_API_KEY; or GOOGLE_GENAI_USE_VERTEXAI=true with GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION for Vertex AI), or OPSCREW_COMPATIBLE_BASE_URL with --model or OPSCREW_MODEL for an open model on an OpenAI-compatible server (Ollama, vLLM, LM Studio, llama.cpp), or set CLAUDE_CODE_USE_BEDROCK=1, CLAUDE_CODE_USE_VERTEX=1 or CLAUDE_CODE_USE_FOUNDRY=1 with that provider's credentials. With several set, OPSCREW_RUNTIME (claude, openai, gemini or openai-compatible) picks one.";

/**
 * The `--plan-only` handler: it prints each plan and refuses it. Each plan with a hash is also kept
 * for event mode's `result` line, labelled by its title.
 */
function planOnlyHandler(ctx: CliContext, clock: Clock): ApprovalHandler {
  const handler = new PlanOnlyApprovalHandler({ print: ctx.stdout, clock });
  return {
    request: async (request) => {
      if (request.planHash !== undefined) {
        recordPlans(ctx, [{ label: request.title, hash: request.planHash }]);
      }
      return handler.request(request);
    },
  };
}

/**
 * Builds the {@link PhaseDeps} for one command run from `ctx` (see `buildPhaseDeps`): project
 * paths (honouring `OPSCREW_HOME`), the environment with the stored tokens it lacks
 * ({@link tokenEnvOf}), the file-backed stores, an approval gate with the interactive
 * handler on a TTY or the `--approve <hash>` handler otherwise, a `NodeCommandRunner`, the global
 * `fetch`, and `ctx.redactor` with the environment's secrets registered. An AI runtime (Claude,
 * OpenAI, Gemini or an OpenAI-compatible server, see `selectRuntimeKind`) is added only when `ai`
 * is not false and one is configured or forced with `OPSCREW_RUNTIME`.
 */
export function createPhaseDeps(ctx: CliContext, options: PhaseDepsOptions = {}): PhaseDeps {
  const extra = servicesOf(ctx);
  registerEnvSecrets(ctx.redactor, ctx.env);
  const clock = extra.clock ?? systemClock;
  const base =
    extra.approvalHandler ??
    createApprovalHandler(
      ctx,
      {
        approveHashes: options.approveHashes ?? [],
        ...(options.assumeYes === true ? { assumeYes: true } : {}),
      },
      clock,
    );
  const wrappedApprovals =
    options.planOnly === true
      ? planOnlyHandler(ctx, clock)
      : options.wrapApprovals
        ? options.wrapApprovals(base, clock)
        : base;
  const approvalHandler =
    ctx.report === undefined ? wrappedApprovals : ctx.report.wrapApprovalHandler(wrappedApprovals);
  const built = buildPhaseDeps({
    root: ctx.cwd,
    env: tokenEnvOf(ctx),
    ...(extra.homedir === undefined ? {} : { homedir: extra.homedir }),
    ...(options.app === undefined ? {} : { app: options.app }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.localState === undefined ? {} : { localState: options.localState }),
    // Only here: an MCP server's environment can come from a file in the repository.
    stateRestored: ctx.env.OPSCREW_STATE_RESTORED === "1",
    reporter: options.reporter ?? ctx.reporter,
    redactor: ctx.redactor,
    approvalHandler,
    // A run that only plans refuses every request itself: nothing the user answered to keep.
    ...(options.planOnly === true ? { approvalStore: new MemoryApprovalStore() } : {}),
    runner: extra.runner ?? new NodeCommandRunner(),
    fetch: extra.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    clock,
    interactive: ctx.isInteractive,
    version: ctx.version,
    ...(ctx.report?.sealedSecrets === undefined ? {} : { sealedSecrets: ctx.report.sealedSecrets }),
  });
  if (ctx.report !== undefined) {
    ctx.report.setTarget({ app: options.app, environment: options.environment ?? "prod" });
    ctx.report.attachCosts(built.paths.files.costs);
  }
  checkActionsPlanFile(built.paths.files.plan, ctx.env);
  const streamed = extra.streams === undefined ? built : { ...built, streams: extra.streams };
  const real = extra.fetch === undefined;
  const registryDs = extra.registryDs ?? (real ? registryDsLookup() : undefined);
  const registryNs = extra.registryNs ?? (real ? registryNsLookup() : undefined);
  const deps = {
    ...streamed,
    ...(registryDs === undefined ? {} : { registryDs }),
    ...(registryNs === undefined ? {} : { registryNs }),
  };
  if (options.ai === false) return deps;
  if (extra.runtime !== undefined) return { ...deps, runtime: extra.runtime };
  const chosen = selectRuntimeKind(ctx.env, deps.reporter);
  if (chosen === undefined) return deps;
  const onSecret = (value: string, label?: string) => ctx.redactor.addLiteral(value, label);
  // Phases record their own spend in the cost ledger, so no runtime gets one (no doubles).
  const shared = {
    policy: new DefaultToolPolicy({ realpath: nodeRealpath }),
    audit: deps.audit,
    redact: ctx.redactor.redact,
    redactLines: lineRedactor(ctx.redactor),
    approvals: deps.approvals,
    env: ctx.env,
    ...(options.model === undefined ? {} : { defaultModel: options.model }),
  };
  const local = { ...shared, runner: deps.runner, fetch: deps.fetch };
  if (chosen === "openai")
    return { ...deps, runtime: new OpenAIAgentRuntime({ ...local, onSecret }) };
  if (chosen === "gemini") return { ...deps, runtime: new GeminiAgentRuntime(local) };
  if (chosen === "openai-compatible") {
    return { ...deps, runtime: new OpenAICompatibleAgentRuntime(local) };
  }
  const confirmInstall = sdkInstallConsent(ctx, options.assumeYes === true);
  const runtime = new ClaudeAgentRuntime({
    ...shared,
    runner: deps.runner,
    fetch: deps.fetch,
    onSecret,
    sdk: {
      homeDir: deps.paths.homeDir,
      runner: deps.runner,
      reporter: deps.reporter,
      ...(confirmInstall === undefined ? {} : { confirmInstall }),
    },
  });
  return { ...deps, runtime };
}

/**
 * Who agrees to the Claude Agent SDK's one-time download: `--yes` agrees, a terminal asks, and
 * otherwise nobody can (undefined), so the AI step stops with the install command.
 */
export function sdkInstallConsent(
  ctx: CliContext,
  assumeYes: boolean,
): ((question: string) => Promise<boolean>) | undefined {
  if (assumeYes) return async () => true;
  if (!ctx.isInteractive) return undefined;
  return async (question) => {
    const prompts = promptsOf(ctx);
    const answer = await prompts.confirm({ message: question, initialValue: true });
    return !prompts.isCancel(answer) && answer === true;
  };
}

/** Commander parser of `--max-budget <usd>`: a positive, finite number of US dollars. */
export function budgetOption(value: string): number {
  const usd = value.trim() === "" ? Number.NaN : Number(value.trim());
  if (!Number.isFinite(usd) || usd <= 0) {
    throw new InvalidArgumentError("Give the spending limit in US dollars, such as 0.5 or 2.");
  }
  return usd;
}

/** `--model <id>`, else `OPSCREW_MODEL`, else undefined (the phase's default model). */
export function modelOption(ctx: CliContext, flag: string | undefined): string | undefined {
  const value = flag?.trim() || ctx.env.OPSCREW_MODEL?.trim();
  return value === "" ? undefined : value;
}
