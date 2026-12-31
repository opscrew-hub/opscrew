import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import {
  commandFlags,
  type PhaseDeps,
  portainerAddressNames,
  readServerAddresses,
  resolveApp,
  resolveEnvironment,
  runnerHostAddresses,
} from "@opscrew/agents";
import type { ApprovalHandler, UserFacingError } from "@opscrew/contracts";
import {
  CONNECTION_HINT,
  credentialsSetHint,
  isUserFacingError,
  OpsCrewError,
  redactDeep,
  redactKeyLines,
  replaceNames,
  resolveProjectPaths,
} from "@opscrew/core";
import { appsOf, environmentsOf } from "@opscrew/plan-schema";
import { z } from "zod";
import { CollectingReporter, type ReportedMessage, type ResolvedMcpDeps } from "../deps";

/*
 * The inputs most tools share carry no description: the server's instructions explain them once,
 * since a client without tool search loads every tool's schema in every session (issue #9).
 */

/** The `projectDir` input every OpsCrew tool accepts: the repository root (default: cwd). */
export const projectDirInput = {
  projectDir: z.string().optional(),
};

/** The `environment` input of the tools that act on one of the app's environments (default prod). */
export const environmentInput = {
  environment: z.string().min(1).optional(),
};

/** The `set` input of the tools that write a plan for a repository that isn't on GitHub (#594). */
export const cicdSetInput = {
  set: z
    .array(
      z
        .string()
        .regex(
          /^cicd\.[A-Za-z]+=.+$/,
          "write each as cicd.<field>=<value>, such as cicd.pool=mine",
        ),
    )
    .max(4)
    .optional()
    .describe(
      "Only when a result asks for it and the user gives the value: cicd.registryHost=<registry address>, cicd.pool=<agent pool>, cicd.runnerLabels=<the user's own Bitbucket runner labels, with commas>, or cicd.provider=<the CI of origin's Git host> to move an existing plan there.",
    ),
};

/** The `app` input of the tools that act on one of the repository's apps (default the first). */
export const appInput = {
  app: z.string().min(1).optional(),
};

/**
 * The `skipOtherAppsCheck` input (the CLI's `--skip-other-apps-check`) of the tools whose change
 * would break apps from other repositories on the server OpsCrew created.
 */
export const skipOtherAppsCheckInput = {
  skipOtherAppsCheck: z
    .boolean()
    .optional()
    .describe("--skip-other-apps-check, user's choice only; approves nothing."),
};

/** ` --skip-other-apps-check` when `skip`, for the terminal command that repeats a tool call. */
export function skipOtherAppsFlag(skip: boolean | undefined): string {
  return skip === true ? " --skip-other-apps-check" : "";
}

/**
 * The further app's key a call acts on (agents' `resolveApp`, which asks no one here):
 * `requested` (`.` is the first app, `undefined`), else the only one; with several and none
 * named, `PHASE_PRECONDITION` with the apps.
 */
export async function toolApp(
  projectDir: string,
  requested: string | undefined,
): Promise<string | undefined> {
  try {
    return await resolveApp(projectDir, requested);
  } catch (error) {
    // Several apps and none named: the tools take `app`, not `--app`.
    if (requested !== undefined || !isUserFacingError(error)) throw error;
    if (error.code !== "PHASE_PRECONDITION") throw error;
    const example = (await appsOf(projectDir)).find((one) => one.key !== undefined)?.key;
    withHint(error, `Pass app, for example ${example}, or . for the first app.`);
  }
}

/**
 * ` and app <key>` after the other inputs a result names for a tool call on the further app
 * `appKey` (` with app <key>` when it is the only one, `joiner` "with"), else "".
 */
export function andApp(appKey: string | undefined, joiner: "and" | "with" = "and"): string {
  return appKey === undefined ? "" : ` ${joiner} app ${appKey}`;
}

/** The app and environment a tool call acts on, and their flags for the commands it suggests. */
export interface ToolEnvironment {
  /** The further app's key; `undefined` for the repository's first app. */
  appKey: string | undefined;
  name: string;
  /**
   * The app's ` --app <key>` (` --app .` for the first app beside further apps), then
   * ` --env <name>` while the app has several environments (a terminal run needs them), else
   * empty.
   */
  flag: string;
}

/**
 * The app ({@link toolApp}) and environment of a call (agents' `resolveEnvironment`, which asks
 * no one here): each as requested, else the only one; with several and none named,
 * `PHASE_PRECONDITION` with their names.
 */
export async function toolEnvironment(
  projectDir: string,
  app: string | undefined,
  requested: string | undefined,
  options?: { allowNew?: boolean },
): Promise<ToolEnvironment> {
  const appKey = await toolApp(projectDir, app);
  let name: string;
  try {
    name = await resolveEnvironment(projectDir, requested, {
      app: appKey,
      ...(options?.allowNew === true ? { allowNew: true } : {}),
    });
  } catch (error) {
    // Several environments and none named: the tools take `environment`, not `--env`.
    if (requested !== undefined || !isUserFacingError(error)) throw error;
    if (error.code !== "PHASE_PRECONDITION") throw error;
    const names = await environmentsOf(projectDir, appKey);
    withHint(
      error,
      `Pass environment, for example ${names.find((n) => n !== "prod") ?? names[0]}.`,
    );
  }
  return { appKey, name, flag: await commandFlags(projectDir, name, appKey) };
}

/** The annotations of a tool that writes files but deletes nothing and can safely run again. */
export const IDEMPOTENT_WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/**
 * Stops a tool that needs a server (`what`, such as "opscrew_preview_list") when the plan deploys
 * to a hosting account, with what to use instead (`instead`).
 */
export function requireServerTarget(
  plan: { target: { provider: string } },
  what: string,
  instead: string,
): void {
  if (plan.target.provider !== "hosting") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${what} doesn't apply to a hosting account: it needs a server, and the app runs on the user's hosting account, which has none. Nothing was read or changed.`,
    { hint: instead },
  );
}

/** The sentence for an applied Cloudflare plan (OpsCrew's shared Cloudflare resources). */
export function appliedCloudflarePlan(hash: string): string {
  return `Applied the Cloudflare plan ${hash} (OpsCrew's shared Cloudflare resources).`;
}

/** What a tool body returns: plain text for the model plus machine-readable data. */
export interface ToolOutput {
  text: string;
  data: Record<string, unknown>;
}

/**
 * The MCP request a tool call answers (the handler's `ctx`, or a dialog tool's `CallExtra`, whose
 * `mcpReq` is the current round's): its `progressToken` and how to notify the client.
 */
export interface ToolRequest {
  readonly mcpReq: Pick<ServerContext["mcpReq"], "_meta" | "notify">;
}

/** Context of one tool call. */
export interface ToolCall {
  /** Absolute, existing project directory. */
  projectDir: string;
  /** Collects phase messages; they are returned as `messages` in the structured content. */
  reporter: CollectingReporter;
  /**
   * Builds (once) the `PhaseDeps` for this call with the collecting reporter, for the app `app`
   * (a further app's key, {@link toolApp}; default the first app) at `environment`
   * ({@link toolEnvironment}; default prod). A tool that reads no record of `.opscrew/` says so
   * with `localState`.
   */
  phaseDeps(extras?: {
    approvalHandler?: ApprovalHandler;
    app?: string | undefined;
    environment?: string;
    localState?: "unused";
  }): Promise<PhaseDeps>;
}

/** Validates `projectDir` (absolute, an existing directory), defaulting to the server's cwd. */
async function resolveProjectDir(deps: ResolvedMcpDeps, input?: string): Promise<string> {
  const dir = input ?? deps.cwd;
  if (!path.isAbsolute(dir)) {
    throw new OpsCrewError("INVALID_INPUT", `projectDir must be an absolute path (got "${dir}").`, {
      hint: "Pass the absolute path of the repository root, or omit projectDir to use the server's working directory.",
    });
  }
  let isDirectory = false;
  try {
    isDirectory = (await stat(dir)).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new OpsCrewError("INVALID_INPUT", `The project directory ${dir} does not exist.`, {
      hint: "Pass the absolute path of the repository root as projectDir.",
    });
  }
  return path.resolve(dir);
}

/** `text` redacted, with the lines of a key it holds only a part of (a log's end) masked too. */
function masked(deps: ResolvedMcpDeps, text: string): string {
  return redactKeyLines(deps.redactor.redact(text));
}

/** JSON-safe, redacted copy of `value` (drops `undefined`, class instances become plain data). */
function clean<T>(deps: ResolvedMcpDeps, value: T): T {
  return redactDeep(JSON.parse(JSON.stringify(value)) as T, (text) => masked(deps, text));
}

function warningsSection(messages: readonly ReportedMessage[], text: string): string {
  const warnings = messages
    .filter((m) => m.level === "warn" || m.level === "error")
    .map((m) => m.message)
    .filter((message) => !text.includes(message));
  if (warnings.length === 0) return "";
  return `\n\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}`;
}

/** A successful tool result: text plus `structuredContent`, both redacted. */
function successResult(
  deps: ResolvedMcpDeps,
  output: ToolOutput,
  messages: readonly ReportedMessage[],
): CallToolResult {
  const text = masked(deps, output.text + warningsSection(messages, output.text));
  return {
    content: [{ type: "text", text }],
    structuredContent: clean(deps, { ...output.data, messages }),
  };
}

/** Turns any error into a user-facing one; unexpected errors get a generic message and hint. */
function toUserFacing(error: unknown): UserFacingError {
  if (isUserFacingError(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(error.hint !== undefined ? { hint: error.hint } : {}),
    };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return {
    code: "INTERNAL",
    message: `OpsCrew failed unexpectedly: ${detail}`,
    hint: "Try again. If it keeps failing, run the same step with the opscrew CLI in a terminal and report the error.",
  };
}

/** Node's codes for a host name that can't be looked up and a network or host out of reach. */
const UNREACHABLE_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNREFUSED",
]);

/**
 * True when `error`, or an error it was caused by, could not reach the network: an API client's
 * {@link CONNECTION_HINT}, or one of Node's {@link UNREACHABLE_CODES}.
 */
function isUnreachable(error: unknown): boolean {
  for (let link = error; typeof link === "object" && link !== null; ) {
    const { code, hint, cause } = link as { code?: unknown; hint?: unknown; cause?: unknown };
    if (hint === CONNECTION_HINT || UNREACHABLE_CODES.has(String(code))) return true;
    link = cause;
  }
  return false;
}

/**
 * Said under Codex (`OPSCREW_MCP_CLIENT=codex`, which the Codex plugin sets) after a network
 * failure. Codex starts a local MCP server as its own process, outside its sandbox: the sandbox
 * reaches a server only when the server asks for it (Codex's `codex/sandbox-state` capability),
 * and OpsCrew's doesn't. So loosening the sandbox wouldn't help.
 */
const CODEX_NETWORK_NOTE =
  "Codex runs OpsCrew's tools outside its sandbox, so Codex's `sandbox_mode` and `[sandbox_workspace_write]` `network_access` settings don't cause this: check this computer's own connection and firewall.";

/** A tool's failure that also returns data for the model, such as a drill's report. */
export class ToolFailure extends OpsCrewError {
  constructor(
    code: OpsCrewError["code"],
    message: string,
    readonly data: Record<string, unknown>,
    options: { hint?: string } = {},
  ) {
    super(code, message, options);
  }
}

/**
 * An error tool result (`isError: true`) with the message and the next step, redacted, and a
 * {@link ToolFailure}'s data beside the error. A missing token's next step also names its
 * `npx opscrew credentials set <NAME>` command.
 */
function errorResult(
  deps: ResolvedMcpDeps,
  error: unknown,
  messages: readonly ReportedMessage[],
): CallToolResult {
  const base = toUserFacing(error);
  const notes = [
    credentialsSetHint(error, deps.tokenNames, "call the tool again"),
    deps.env.OPSCREW_MCP_CLIENT === "codex" && isUnreachable(error)
      ? CODEX_NETWORK_NOTE
      : undefined,
  ].filter((note) => note !== undefined);
  const failure =
    notes.length === 0 ? base : { ...base, hint: [base.hint, ...notes].filter(Boolean).join(" ") };
  const text =
    failure.hint === undefined
      ? failure.message
      : `${failure.message}\n\nNext step: ${failure.hint}`;
  return {
    isError: true,
    content: [{ type: "text", text: masked(deps, text) }],
    structuredContent: clean(deps, {
      ...(error instanceof ToolFailure ? error.data : {}),
      error: failure,
      messages,
    }),
  };
}

/** The names that must not reach the model, by what replaces them. */
interface HiddenNames {
  /** The address of the user's own server and the public addresses OpsCrew recorded. */
  server: string[];
  /** The address of the user's Portainer: its URL, origin and host name. */
  portainer: string[];
  /** The address and login of each runner machine of the user's. */
  runner: string[];
  /** The addresses the SSH firewall of a runner machine of the user's lets in. */
  sources: string[];
}

/**
 * The apps of `projectDir` by key (`undefined` for the first app): `appsOf`'s, or when an app's
 * record cannot be read, the first app and every folder under `opscrew/apps/`, so a damaged
 * record never hides fewer addresses.
 */
async function appKeys(projectDir: string): Promise<(string | undefined)[]> {
  try {
    return (await appsOf(projectDir)).map((app) => app.key);
  } catch {
    const dir = path.join(resolveProjectPaths(projectDir).artefactsDir, "apps");
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    return [
      undefined,
      ...entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    ];
  }
}

/**
 * {@link HiddenNames} from the `server.json` of every app's environments (local state only); an
 * environment whose record is unreadable adds none.
 */
async function hiddenNames(deps: ResolvedMcpDeps, projectDir: string): Promise<HiddenNames> {
  const apps = (await appKeys(projectDir)).map((key) => ({ key }));
  const places: { app?: string; environment: string }[] = [];
  for (const { key } of apps) {
    const environments = await environmentsOf(projectDir, key).catch(() => ["prod"]);
    for (const environment of environments.length === 0 ? ["prod"] : environments) {
      places.push({ ...(key === undefined ? {} : { app: key }), environment });
    }
  }
  const names: HiddenNames = { server: [], portainer: [], runner: [], sources: [] };
  for (const place of places) {
    try {
      const { own, ownServers, servers, portainer } = await readServerAddresses(
        resolveProjectPaths(projectDir, { env: deps.env, ...place }),
      );
      // The app's server and each extra server the user owns (feature 018): its login's host and
      // the public address recorded for its private network.
      const extras = Object.entries(ownServers ?? {}).flatMap(([name, login]) => [
        login.host,
        servers?.[name]?.ipv4,
        servers?.[name]?.ipv6,
      ]);
      names.server.push(
        ...[own?.host, own?.publicIpv4, own?.publicIpv6, ...extras].filter(
          (name): name is string => typeof name === "string" && name.trim() !== "",
        ),
      );
      if (portainer !== undefined) names.portainer.push(...portainerAddressNames(portainer.url));
    } catch {
      // An unreadable record names nothing to hide.
    }
  }
  const machines = await runnerHostAddresses(resolveProjectPaths(projectDir, { env: deps.env }));
  names.runner.push(...machines.machines);
  names.sources.push(...machines.sources);
  return names;
}

/**
 * `text` with every Portainer name ({@link portainerAddressNames}) replaced by "your Portainer"
 * in one pass (longest names first), matched case-insensitively and only as a whole name, as the
 * redactor matches them: a host name such as `nas` stays intact inside question ids (`nas.url`),
 * stack names (`opscrew-shop-nas-tunnel`) or other words.
 */
export function withoutPortainer(text: string, names: readonly string[]): string {
  return replaceNames(text, names, "your Portainer");
}

/**
 * `value` with every own-server name replaced by "your server", every Portainer name by "your
 * Portainer", every runner machine's by "your runner machine" and every address its SSH firewall
 * lets in by "your address", in every string, deeply.
 */
function hideNames<T>(value: T, names: HiddenNames): T {
  if (Object.values(names).every((list) => list.length === 0)) return value;
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") {
      // A runner machine's user@host login, then its address alone (replaceNames: longest first).
      const machines = replaceNames(item, names.runner, "your runner machine");
      const sources = replaceNames(machines, names.sources, "your address");
      return withoutPortainer(replaceNames(sources, names.server, "your server"), names.portainer);
    }
    if (Array.isArray(item)) return item.map(walk);
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
    }
    return item;
  };
  return walk(value) as T;
}

/**
 * Runs one tool call: resolves `projectDir`, gives the body a collecting reporter and lazy
 * `PhaseDeps`, and maps the outcome to a redacted result (errors → `isError: true`). Then the
 * address of a server the user owns is hidden in the redacted result (FR-902): it reads "your
 * server" instead; the address of the user's Portainer reads "your Portainer" (FR-1002).
 * Unexpected errors are logged (stderr in production) with their stack. When `request` carries a
 * `progressToken`, each step line is also sent as `notifications/progress`, so a client can reset
 * its timeout while a long tool runs.
 */
export async function runTool(
  deps: ResolvedMcpDeps,
  request: ToolRequest,
  tool: string,
  projectDirArg: string | undefined,
  body: (call: ToolCall) => Promise<ToolOutput>,
): Promise<CallToolResult> {
  let projectDir: string | undefined;
  // Each step line, as a progress notification when the request carries a token (issue #145):
  // redacted, names hidden as in the result, sent in order and before the result.
  let progress = 0;
  let sending = Promise.resolve();
  const reporter = new CollectingReporter(deps.redactor.redact, (message) => {
    const { _meta, notify } = request.mcpReq;
    const progressToken = _meta?.progressToken;
    const dir = projectDir;
    if (progressToken === undefined || dir === undefined) return;
    progress += 1;
    const params = { progressToken, progress };
    sending = sending
      .then(async () => {
        const text = hideNames(message, await hiddenNames(deps, dir));
        await notify({ method: "notifications/progress", params: { ...params, message: text } });
      })
      .catch((error: unknown) => deps.log(`${tool} could not send progress: ${String(error)}`));
  });
  let result: CallToolResult;
  try {
    const dir = await resolveProjectDir(deps, projectDirArg);
    projectDir = dir;
    let built: Promise<PhaseDeps> | undefined;
    const call: ToolCall = {
      projectDir: dir,
      reporter,
      phaseDeps: (extras = {}) => {
        built ??= Promise.resolve(
          deps.createPhaseDeps(dir, { reporter, redactor: deps.redactor, ...extras }),
        );
        return built;
      },
    };
    result = successResult(deps, await body(call), reporter.messages);
  } catch (error) {
    if (!isUserFacingError(error)) {
      deps.log(
        `${tool} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
    }
    result = errorResult(deps, error, reporter.messages);
  }
  await sending;
  if (projectDir === undefined) return result;
  return hideNames(result, await hiddenNames(deps, projectDir));
}

/** True for an `ArtifactError` / `OpsCrewError` with code `ARTIFACT_MISSING`. */
export function isMissingArtifact(error: unknown): boolean {
  return isUserFacingError(error) && error.code === "ARTIFACT_MISSING";
}

/** Re-throws `error` with a tool-oriented hint when it is user-facing (keeps code and message). */
export function withHint(error: unknown, hint: string): never {
  if (isUserFacingError(error)) {
    throw new OpsCrewError(error.code as OpsCrewError["code"], error.message, {
      hint,
      cause: error,
    });
  }
  throw error;
}

/** The codes of a refused change: the user's answer or typed name, a plan's hash not approved. */
const REFUSAL_CODES: ReadonlySet<string> = new Set([
  "APPROVAL_REFUSED",
  "PLAN_NOT_APPROVED",
  "PLAN_HASH_MISMATCH",
  "DESTROY_NOT_APPROVED",
]);

/**
 * Re-throws a refused change's error with `hint` in place of its own ({@link withHint}), which may
 * name a script's `--confirm <name>` and `--approve <hash>`: a model must never be handed a way
 * around the user's dialog. Any other error is re-thrown as it is.
 */
export function withRefusalHint(error: unknown, hint: string): never {
  if (isUserFacingError(error) && REFUSAL_CODES.has(error.code)) withHint(error, hint);
  throw error;
}
