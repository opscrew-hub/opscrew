/**
 * OpsCrew's local built-in tools (`Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash`) for agent
 * runtimes that run their own tool loop (OpenAI, Gemini, OpenAI-compatible servers), with their
 * neutral schemas and the one gate around them. Each runtime maps {@link builtinToolSchemas} to
 * its own wire format and hands every tool call to {@link gateAndRunBuiltinTool}, which runs it
 * only after `ToolPolicy` (and `ApprovalHandler` on `ask`) allowed it, audits it and redacts what
 * the model gets back (constitution I and IV).
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ApprovalRequest,
  AuditLog,
  BuiltinTool,
  CommandRunner,
  PhaseName,
  RuntimeEvent,
  ToolPolicy,
  ToolProfile,
} from "@opscrew/contracts";
import { sanitizeAgentEnv } from "./env";
import { findExecutable } from "./exec";
import { nestedCheckouts, TOOL_FOLDERS } from "./foreign-folders";
import { plantedRepository, withGitSafety } from "./git-safety";
import { redactOutput } from "./key-lines";
import { placeholderProblem } from "./placeholders";
import { isSecretPath, nodeRealpath } from "./policy";
import { isRecord } from "./values";

const MAX_OUTPUT_CHARS = 64_000;
const MAX_READ_LINES = 2_000;
const MAX_GLOB_RESULTS = 500;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_BASH_TIMEOUT_MS = 120_000;
const MAX_BASH_TIMEOUT_MS = 300_000;

const SKIP_DIRS = new Set([".git", "node_modules", ".opscrew"]);

/** Anthropic credentials that `sanitizeAgentEnv` keeps for Claude, never needed by these tools. */
const ANTHROPIC_CREDENTIAL_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_FEDERATION_CACHE_DIR",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
]);

/** Claude cloud-routing flags; without them `sanitizeAgentEnv` drops the clouds' credentials. */
const CLAUDE_ROUTING_FLAGS = new Set([
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]);

/**
 * A built-in tool's neutral schema: its name, its description and a plain JSON Schema object for
 * its arguments (parameter names as `DefaultToolPolicy` reads them). No wire-format fields.
 */
export interface BuiltinToolSchema {
  readonly name: BuiltinTool;
  readonly description: string;
  /**
   * JSON Schema of the arguments:
   * `{ type: "object", properties, required, additionalProperties: false }`.
   */
  readonly parameters: Record<string, unknown>;
}

const TOOL_SCHEMAS: Readonly<Record<BuiltinTool, BuiltinToolSchema>> = {
  Read: {
    name: "Read",
    description:
      "Read a text file inside the project root. Returns numbered lines. Use offset (1-based line number) and limit to read sections of large files.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path to the file (relative to project root)." },
        offset: { type: "integer", description: "1-based starting line number." },
        limit: { type: "integer", description: "Maximum number of lines to return." },
      },
      required: ["file_path"],
      additionalProperties: false,
    },
  },
  Glob: {
    name: "Glob",
    description:
      "List files inside the project root matching a glob pattern (for example `**/*.ts` or `package.json`).",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern to match relative file paths." },
        path: {
          type: "string",
          description: "Optional subfolder inside the project root to search.",
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  Grep: {
    name: "Grep",
    description:
      "Search file contents inside the project root using a regular expression. Always supply a `glob` (such as `*.ts` or `*.py`) that limits the search to non-secret source files.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression pattern to search for." },
        path: {
          type: "string",
          description: "Optional file or subfolder inside the project root to search.",
        },
        glob: {
          type: "string",
          description: "Glob filter for files to search (for example `*.ts` or `*.json`).",
        },
        ignore_case: { type: "boolean", description: "Case-insensitive search when true." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  Edit: {
    name: "Edit",
    description:
      "Replace an exact string in an existing file inside the project root. Fails if `old_string` is not found or matches more than once unless `replace_all` is true.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path to the file to edit." },
        old_string: { type: "string", description: "Exact existing text to replace." },
        new_string: { type: "string", description: "Replacement text." },
        replace_all: {
          type: "boolean",
          description: "Replace all occurrences when true; default false.",
        },
      },
      required: ["file_path", "old_string", "new_string"],
      additionalProperties: false,
    },
  },
  Write: {
    name: "Write",
    description: "Create or overwrite a text file inside the project root.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path to the file to write." },
        content: { type: "string", description: "Full UTF-8 text content of the file." },
      },
      required: ["file_path", "content"],
      additionalProperties: false,
    },
  },
  Bash: {
    name: "Bash",
    description:
      "Run a shell command in the project root. Only read-only inspection commands are pre-approved; other commands require user approval and git/network mutations are denied.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run (use \\n for newlines)." },
        timeout_ms: { type: "integer", description: "Optional timeout in milliseconds." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
};

/**
 * The neutral schemas of the enabled built-in tools, in the order given. Each call returns fresh
 * copies, so a runtime that adapts one to its wire format cannot change another runtime's.
 */
export function builtinToolSchemas(builtins: readonly BuiltinTool[]): BuiltinToolSchema[] {
  return builtins.map((name) => structuredClone(TOOL_SCHEMAS[name]));
}

export interface ToolExecutionContext {
  readonly projectRoot: string;
  readonly env: Record<string, string | undefined>;
  readonly runner: CommandRunner;
  readonly signal?: AbortSignal;
  /** Host platform; defaults to `process.platform` (injectable for tests). */
  readonly platform?: NodeJS.Platform;
  /** Checks whether a file exists on disk; defaults to `existsSync` (injectable for tests). */
  readonly fileExists?: (filePath: string) => boolean;
  /** Executable lookup on `PATH`; defaults to `findExecutable` (injectable for tests). */
  readonly findBin?: (name: string, env: Record<string, string | undefined>) => string | undefined;
  /** Applied to an output before it is cut to its limit, so a cut can never split a secret. */
  readonly redact?: (text: string) => string;
  /**
   * `redact` that keeps a text's lines (normally `lineRedactor(redactor)`), applied to a whole file
   * before a part of it is shown. Without it `redact` is, and the lines after a secret of several
   * lines get other numbers.
   */
  readonly redactLines?: (text: string) => string;
}

export interface ToolExecResult {
  readonly ok: boolean;
  readonly output: string;
}

/**
 * The environment for a `Bash` tool subprocess. The runtimes that use these tools call their model
 * in-process, so child shell commands receive no model credentials at all: neither the OpenAI,
 * Gemini or other `*_API_KEY` values (`sanitizeAgentEnv` drops them) nor the Anthropic and
 * Bedrock/Vertex/Foundry credentials it would keep for the Claude Agent SDK's subprocess.
 */
function sanitizeBashToolEnv(env: Record<string, string | undefined>): Record<string, string> {
  // Strip Claude cloud-routing flags before calling `sanitizeAgentEnv` so AWS_*, GOOGLE_*,
  // CLOUDSDK_*, AZURE_* and ANTHROPIC_FOUNDRY_API_KEY are always removed too.
  const withoutClaudeRouting: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (CLAUDE_ROUTING_FLAGS.has(upper) || ANTHROPIC_CREDENTIAL_NAMES.has(upper)) continue;
    withoutClaudeRouting[name] = value;
  }
  return sanitizeAgentEnv(withoutClaudeRouting);
}

/**
 * Executes one OpsCrew built-in tool inside `projectRoot`. Callers must evaluate `ToolPolicy`
 * (and `ApprovalHandler` on `ask`) before calling this function; path boundary and secret-path
 * checks are repeated here as defence in depth. Never throws: a failure is `{ ok: false }`.
 */
export async function executeBuiltinTool(
  tool: BuiltinTool,
  input: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<ToolExecResult> {
  const deniedPaths = deniedPathsFromEnv(ctx.env);
  const redact = maskOrThrow(ctx.redact ?? ((text: string) => text));
  const redactFile = ctx.redactLines === undefined ? redact : maskOrThrow(ctx.redactLines);
  try {
    switch (tool) {
      case "Read":
        return await runRead(input, ctx.projectRoot, deniedPaths, redactFile);
      case "Write":
        return await runWrite(input, ctx.projectRoot, deniedPaths);
      case "Edit":
        return await runEdit(input, ctx.projectRoot, deniedPaths);
      case "Glob":
        return await runGlob(input, ctx.projectRoot, deniedPaths, redact);
      case "Grep":
        return await runGrep(input, ctx.projectRoot, deniedPaths, redactFile);
      case "Bash":
        return await runBash(input, ctx, redact);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, output: `${tool} failed: ${message}` };
  }
}

/** What an agent gets in place of a tool's result that could not be masked. */
export const UNMASKED_RESULT = "OpsCrew could not mask this result, so it is not shown.";

/** `redact`, its failure said without the text it failed on. */
function maskOrThrow(redact: (text: string) => string): (text: string) => string {
  return (text) => {
    let masked: unknown;
    try {
      masked = redact(text);
    } catch {
      // Whatever was thrown can hold the text.
    }
    if (typeof masked !== "string") throw new Error(UNMASKED_RESULT);
    return masked;
  };
}

/** How much of a GitHub Actions file's new content an approval request shows. */
const SHOWN_CONTENT = 4000;

/** Everything {@link gateAndRunBuiltinTool} needs around one runtime's tool calls in a phase. */
export interface BuiltinToolGate extends ToolExecutionContext {
  /** Decides every call (normally `DefaultToolPolicy`). */
  readonly policy: ToolPolicy;
  readonly audit: AuditLog;
  /** Applied to approval details, audit targets and details, and the text the model gets back. */
  readonly redact: (text: string) => string;
  /** Asked when the policy returns `ask`. Without it, such calls are denied. */
  readonly approvals?: { request(request: ApprovalRequest): Promise<{ approved: boolean }> };
  /** The runtime's progress events (the runtime redacts and shortens their messages). */
  readonly emit: (event: RuntimeEvent) => void;
  readonly phase: PhaseName;
  readonly profile: ToolProfile;
  /** The built-in tools enabled for this phase; any other name is denied before the policy. */
  readonly enabledTools: ReadonlySet<string>;
  /** Recorded in the audit entries when the runtime has one. */
  readonly sessionId?: string;
}

/**
 * Constitution I's gate around one built-in tool call, the same for every runtime with its own
 * tool loop: checks the arguments and that the tool is enabled, asks `ToolPolicy`, asks
 * `ApprovalHandler` on `ask` (denying when there is none or it doesn't approve), runs the tool,
 * audits the call or its denial and emits its events. `args` is the call's JSON text or its
 * already-parsed object. Returns the redacted text the model gets back; `ok` is false for a
 * denial or a failed run. Never throws on a failed audit write.
 */
export async function gateAndRunBuiltinTool(
  tool: string,
  args: string | Record<string, unknown>,
  gate: BuiltinToolGate,
): Promise<ToolExecResult> {
  const deny = (target: string | undefined, decision: "deny" | "refused", reason: string) =>
    denyToolCall(gate, tool, target, decision, reason);

  let input: unknown = args;
  if (typeof args === "string") {
    try {
      input = args.trim() === "" ? {} : JSON.parse(args);
    } catch {
      return deny(undefined, "deny", `Invalid JSON arguments for tool \`${tool}\`.`);
    }
  }
  if (!isRecord(input)) {
    return deny(undefined, "deny", `Tool \`${tool}\` requires a JSON object of arguments.`);
  }

  const target = describeToolInput(tool, input);
  if (!gate.enabledTools.has(tool)) {
    return deny(target, "deny", `${tool} is not enabled for this phase (${gate.profile} profile).`);
  }

  const decision = gate.policy.evaluate({
    tool,
    input,
    phase: gate.phase,
    profile: gate.profile,
    projectRoot: gate.projectRoot,
  });

  let auditDecision: "allow" | "approved" = "allow";
  if (decision.decision === "deny") return deny(target, "deny", decision.reason);
  if (decision.decision === "ask") {
    if (gate.approvals === undefined) {
      return deny(
        target,
        "deny",
        `${decision.reason} No one is available to approve it in this run, so it was denied.`,
      );
    }
    let details = gate.redact([target ? `${tool}: ${target}` : tool, decision.reason].join("\n"));
    const content = actionsFileContent(tool, input, gate.projectRoot);
    if (content !== undefined) {
      const shown = gate.redact(content);
      const left = shown.length - SHOWN_CONTENT;
      details += `\n\nThe new content:\n${shown.slice(0, SHOWN_CONTENT)}`;
      if (left > 0) details += `\n… ${left} more characters not shown`;
    }
    let approved = false;
    try {
      const answer = await gate.approvals.request({
        kind: "tool-call",
        title: `Allow the ${gate.phase} agent to use ${tool}?`,
        details,
      });
      approved = answer.approved === true;
    } catch {
      approved = false;
    }
    if (!approved) {
      return deny(target, "refused", `${decision.reason} The request was not approved.`);
    }
    auditDecision = "approved";
  }

  gate.emit({ kind: "tool-call", tool, message: target ? `${tool}: ${target}` : tool });
  const exec = await executeBuiltinTool(tool as BuiltinTool, input, gate);
  try {
    await gate.audit.append({
      kind: "tool-call",
      actor: "agent",
      ...toolAuditFields(gate, tool, target),
      decision: auditDecision,
      ...(exec.ok ? {} : { detail: `failed: ${shorten(gate.redact(exec.output))}` }),
    });
  } catch {
    // A failed audit write must not break the agent loop after the tool already ran.
  }
  gate.emit({
    kind: "tool-result",
    tool,
    message: exec.ok ? `${tool} finished` : `${tool} failed`,
  });
  // Constitution IV: redact every tool output before it is sent back to the model.
  try {
    return { ok: exec.ok, output: maskOrThrow(gate.redact)(exec.output) };
  } catch {
    return { ok: false, output: UNMASKED_RESULT };
  }
}

/** Audits and reports a denied call; returns the text the model gets back. */
async function denyToolCall(
  gate: BuiltinToolGate,
  tool: string,
  target: string | undefined,
  decision: "deny" | "refused",
  rawReason: string,
): Promise<ToolExecResult> {
  const reason = gate.redact(rawReason);
  try {
    await gate.audit.append({
      kind: "tool-denied",
      actor: "opscrew",
      ...toolAuditFields(gate, tool, target),
      decision,
      detail: reason,
    });
  } catch {
    // The denial still stands if the audit write fails.
  }
  gate.emit({ kind: "tool-denied", tool, message: `${tool} denied: ${reason}` });
  return { ok: false, output: `Tool call denied: ${reason}` };
}

function toolAuditFields(gate: BuiltinToolGate, tool: string, target: string | undefined) {
  return {
    action: tool,
    phase: gate.phase,
    ...(gate.sessionId === undefined ? {} : { sessionId: gate.sessionId }),
    ...(target === undefined ? {} : { target: shorten(gate.redact(target)) }),
  };
}

/** The call's target as audit entries and events show it: a command, a path or a pattern. */
function describeToolInput(tool: string, input: Record<string, unknown>): string | undefined {
  const pick = (key: string) =>
    typeof input[key] === "string" ? (input[key] as string) : undefined;
  return tool === "Bash" ? pick("command") : (pick("file_path") ?? pick("pattern") ?? pick("path"));
}

/** The new content of a GitHub Actions file the call writes, shown in its approval request. */
function actionsFileContent(
  tool: string,
  input: Record<string, unknown>,
  root: string,
): string | undefined {
  if (typeof input.file_path !== "string") return undefined;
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
  return undefined;
}

function shorten(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

type PathCheck =
  | { ok: true; absolute: string; rootReal: string; rel: string }
  | { ok: false; error: string };

function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeDeniedPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Runtime credential files referenced by the environment (such as Claude Code's
 * `ANTHROPIC_IDENTITY_TOKEN_FILE`) that agent file tools may never read, write or search.
 */
const DENIED_CREDENTIAL_PATH_VARS = [
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_FEDERATION_CACHE_DIR",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GHA_CREDS_PATH",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
] as const;

/**
 * Runtime credential paths from the environment that agent file tools may never read, write or
 * search (exact path or any file inside a denied directory).
 */
function deniedPathsFromEnv(env: Record<string, string | undefined>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const name of DENIED_CREDENTIAL_PATH_VARS) {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === "") continue;
    out.add(normalizeDeniedPath(raw));
    try {
      const real = nodeRealpath(raw);
      if (real !== undefined) out.add(normalizeDeniedPath(real));
    } catch {
      // File may not exist yet or be a broken link; the resolved path above is still denied.
    }
  }
  return out;
}

function isDeniedPath(candidate: string, deniedPaths: ReadonlySet<string>): boolean {
  if (deniedPaths.size === 0) return false;
  const normalized = normalizeDeniedPath(candidate);
  for (const denied of deniedPaths) {
    if (normalized === denied || normalized.startsWith(`${denied}${path.sep}`)) return true;
  }
  return false;
}

function resolveInsideRoot(
  projectRoot: string,
  rawPath: unknown,
  mode: "read" | "write",
  deniedPaths: ReadonlySet<string> = new Set(),
): PathCheck {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return { ok: false, error: "Path argument is missing or empty." };
  }
  let rootReal: string | undefined;
  try {
    rootReal = nodeRealpath(projectRoot);
  } catch {
    rootReal = undefined;
  }
  if (rootReal === undefined) {
    return { ok: false, error: "Project root does not exist." };
  }
  const candidate = path.resolve(projectRoot, rawPath);
  if (isDeniedPath(candidate, deniedPaths)) {
    return { ok: false, error: `\`${rawPath}\` may contain secrets and cannot be accessed.` };
  }
  const relInitial = path.relative(projectRoot, candidate);
  if (relInitial.startsWith("..") || path.isAbsolute(relInitial)) {
    return { ok: false, error: `\`${rawPath}\` is outside the project root.` };
  }
  if (relInitial !== "" && isSecretPath(relInitial)) {
    return { ok: false, error: `\`${rawPath}\` may contain secrets and cannot be accessed.` };
  }

  let resolvedReal: string;
  try {
    const direct = nodeRealpath(candidate);
    if (direct !== undefined) {
      resolvedReal = direct;
    } else if (mode === "read") {
      return { ok: false, error: `File or directory not found: ${rawPath}` };
    } else {
      // Walk up to the deepest existing ancestor so symlinks on parent folders are resolved.
      let probe = candidate;
      const tail: string[] = [];
      let ancestorReal: string | undefined;
      while (true) {
        const parent = path.dirname(probe);
        tail.unshift(path.basename(probe));
        if (parent === probe) break;
        const found = nodeRealpath(parent);
        if (found !== undefined) {
          ancestorReal = found;
          break;
        }
        probe = parent;
      }
      if (ancestorReal === undefined) {
        return { ok: false, error: `Could not resolve parent directory for \`${rawPath}\`.` };
      }
      resolvedReal = path.join(ancestorReal, ...tail);
    }
  } catch {
    return { ok: false, error: `\`${rawPath}\` cannot be resolved safely (broken symlink).` };
  }

  if (isDeniedPath(resolvedReal, deniedPaths)) {
    return { ok: false, error: `\`${rawPath}\` leads to a file that may contain secrets.` };
  }
  if (!isWithin(rootReal, resolvedReal)) {
    return { ok: false, error: `\`${rawPath}\` resolves outside the project root.` };
  }
  const relReal = path.relative(rootReal, resolvedReal);
  if (relReal !== "" && isSecretPath(relReal)) {
    return { ok: false, error: `\`${rawPath}\` leads to a file that may contain secrets.` };
  }
  return { ok: true, absolute: resolvedReal, rootReal, rel: relReal.split(path.sep).join("/") };
}

function capOutput(raw: string, redact: (text: string) => string): string {
  const text = redact(raw);
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const omitted = text.length - MAX_OUTPUT_CHARS;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (${omitted} more characters truncated)`;
}

async function runRead(
  input: Record<string, unknown>,
  projectRoot: string,
  deniedPaths: ReadonlySet<string>,
  redact: (text: string) => string,
): Promise<ToolExecResult> {
  const checked = resolveInsideRoot(projectRoot, input.file_path, "read", deniedPaths);
  if (!checked.ok) return { ok: false, output: checked.error };
  const info = await stat(checked.absolute);
  if (!info.isFile()) return { ok: false, output: `${checked.rel} is not a regular file.` };
  if (info.size > MAX_GREP_FILE_BYTES) {
    return {
      ok: false,
      output: `${checked.rel} is too large to read directly (${info.size} bytes).`,
    };
  }
  const raw = await readFile(checked.absolute);
  if (raw.includes(0)) {
    return { ok: false, output: `${checked.rel} appears to be a binary file.` };
  }
  // The whole file first (it is at most MAX_GREP_FILE_BYTES), so a part that starts inside a key is
  // masked too; the file keeps its lines, so their numbers stay right.
  const lines = redact(raw.toString("utf8")).split(/\r?\n/);
  const offset =
    typeof input.offset === "number" && Number.isInteger(input.offset) && input.offset > 0
      ? input.offset
      : 1;
  const limit =
    typeof input.limit === "number" && Number.isInteger(input.limit) && input.limit > 0
      ? Math.min(input.limit, MAX_READ_LINES)
      : MAX_READ_LINES;
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const formatted = slice.map((line, i) => `${offset + i}\t${line}`).join("\n");
  const suffix =
    offset - 1 + slice.length < lines.length
      ? `\n… (${lines.length - (offset - 1 + slice.length)} more lines)`
      : "";
  return { ok: true, output: capOutput(formatted + suffix, redact) };
}

async function runWrite(
  input: Record<string, unknown>,
  projectRoot: string,
  deniedPaths: ReadonlySet<string>,
): Promise<ToolExecResult> {
  const checked = resolveInsideRoot(projectRoot, input.file_path, "write", deniedPaths);
  if (!checked.ok) return { ok: false, output: checked.error };
  if (typeof input.content !== "string") {
    return { ok: false, output: "The `content` argument must be a string." };
  }
  const problem = await placeholderProblem("Write", input, () =>
    readFile(checked.absolute, "utf8").catch(() => undefined),
  );
  if (problem !== undefined) return { ok: false, output: problem };
  await mkdir(path.dirname(checked.absolute), { recursive: true });
  await writeFile(checked.absolute, input.content, "utf8");
  return { ok: true, output: `Wrote ${checked.rel} (${input.content.length} characters).` };
}

async function runEdit(
  input: Record<string, unknown>,
  projectRoot: string,
  deniedPaths: ReadonlySet<string>,
): Promise<ToolExecResult> {
  const checked = resolveInsideRoot(projectRoot, input.file_path, "read", deniedPaths);
  if (!checked.ok) return { ok: false, output: checked.error };
  const oldStr = input.old_string;
  const newStr = input.new_string;
  if (typeof oldStr !== "string" || oldStr === "") {
    return { ok: false, output: "The `old_string` argument must be a non-empty string." };
  }
  if (typeof newStr !== "string") {
    return { ok: false, output: "The `new_string` argument must be a string." };
  }
  const current = await readFile(checked.absolute, "utf8");
  const problem = await placeholderProblem("Edit", input, async () => current);
  if (problem !== undefined) return { ok: false, output: problem };
  const count = current.split(oldStr).length - 1;
  if (count === 0) {
    return { ok: false, output: `\`old_string\` was not found in ${checked.rel}.` };
  }
  const replaceAll = input.replace_all === true;
  if (!replaceAll && count > 1) {
    return {
      ok: false,
      output: `\`old_string\` matched ${count} times in ${checked.rel}. Provide more surrounding context or set replace_all to true.`,
    };
  }
  const updated = replaceAll
    ? current.split(oldStr).join(newStr)
    : current.replace(oldStr, () => newStr);
  await writeFile(checked.absolute, updated, "utf8");
  return {
    ok: true,
    output: `Updated ${checked.rel} (${replaceAll ? count : 1} replacement${replaceAll && count > 1 ? "s" : ""}).`,
  };
}

/** Converts a glob pattern (supporting `**`, `*`, `?`, `{a,b}`) to a RegExp over POSIX paths. */
function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i] as string;
    if (c === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const close = normalized.indexOf("}", i + 1);
      if (close > i) {
        const parts = normalized
          .slice(i + 1, close)
          .split(",")
          .map((p) => p.replace(/[.+^$|()\\[\]{}]/g, "\\$&"));
        re += `(?:${parts.join("|")})`;
        i = close;
      } else {
        re += "\\{";
      }
    } else if ("^$.|+()[]\\".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

/**
 * The files below `dir`, without the folders that aren't the app's (`foreign-folders.ts`) unless
 * `dir` is one of them or in one.
 */
async function walkFiles(
  rootReal: string,
  dir: string,
  out: string[],
  limit: number,
  deniedPaths: ReadonlySet<string>,
  base = dir,
  isNested = nestedCheckouts(base),
): Promise<void> {
  if (out.length >= limit) return;
  const entries = await readdir(dir, { withFileTypes: true });
  if (dir !== base && entries.some((entry) => entry.name === ".git")) {
    if (isNested(path.relative(base, dir).split(path.sep).join("/"))) return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (isDeniedPath(full, deniedPaths)) continue;
    const rel = path.relative(rootReal, full).split(path.sep).join("/");
    if (isSecretPath(rel)) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || TOOL_FOLDERS.has(entry.name)) continue;
      await walkFiles(rootReal, full, out, limit, deniedPaths, base, isNested);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

async function runGlob(
  input: Record<string, unknown>,
  projectRoot: string,
  deniedPaths: ReadonlySet<string>,
  redact: (text: string) => string,
): Promise<ToolExecResult> {
  if (typeof input.pattern !== "string" || input.pattern === "") {
    return { ok: false, output: "The `pattern` argument is missing or not a string." };
  }
  const baseCheck =
    input.path === undefined
      ? resolveInsideRoot(projectRoot, ".", "read", deniedPaths)
      : resolveInsideRoot(projectRoot, input.path, "read", deniedPaths);
  if (!baseCheck.ok) return { ok: false, output: baseCheck.error };

  const files: string[] = [];
  await walkFiles(baseCheck.rootReal, baseCheck.absolute, files, 10_000, deniedPaths);
  const matcher = globToRegExp(input.pattern);
  const basePrefix = baseCheck.rel === "" ? "" : `${baseCheck.rel}/`;
  const matches: string[] = [];
  for (const file of files) {
    const relToBase =
      basePrefix !== "" && file.startsWith(basePrefix) ? file.slice(basePrefix.length) : file;
    if (
      matcher.test(relToBase) ||
      (!input.pattern.includes("/") && matcher.test(path.posix.basename(file)))
    ) {
      matches.push(file);
      if (matches.length >= MAX_GLOB_RESULTS) break;
    }
  }
  if (matches.length === 0) return { ok: true, output: "(no matching files)" };
  const suffix =
    matches.length >= MAX_GLOB_RESULTS ? `\n… (stopped at ${MAX_GLOB_RESULTS} files)` : "";
  return { ok: true, output: capOutput(matches.join("\n") + suffix, redact) };
}

async function runGrep(
  input: Record<string, unknown>,
  projectRoot: string,
  deniedPaths: ReadonlySet<string>,
  redact: (text: string) => string,
): Promise<ToolExecResult> {
  if (typeof input.pattern !== "string" || input.pattern === "") {
    return { ok: false, output: "The `pattern` argument is missing or not a string." };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(input.pattern, input.ignore_case === true ? "i" : "");
  } catch (error) {
    return {
      ok: false,
      output: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const baseCheck =
    input.path === undefined
      ? resolveInsideRoot(projectRoot, ".", "read", deniedPaths)
      : resolveInsideRoot(projectRoot, input.path, "read", deniedPaths);
  if (!baseCheck.ok) return { ok: false, output: baseCheck.error };

  const globStr = typeof input.glob === "string" && input.glob !== "" ? input.glob : undefined;
  const globMatcher = globStr !== undefined ? globToRegExp(globStr) : undefined;
  const globHasSlash = globStr?.includes("/") === true;

  const info = await stat(baseCheck.absolute);
  const candidates: string[] = [];
  if (info.isFile()) {
    candidates.push(baseCheck.rel);
  } else if (info.isDirectory()) {
    await walkFiles(baseCheck.rootReal, baseCheck.absolute, candidates, 10_000, deniedPaths);
  }

  const hits: string[] = [];
  for (const rel of candidates) {
    if (hits.length >= MAX_GREP_MATCHES) break;
    if (globMatcher !== undefined) {
      const target = globHasSlash ? rel : path.posix.basename(rel);
      if (!globMatcher.test(target)) continue;
    }
    const full = path.join(baseCheck.rootReal, rel);
    let fileInfo: Awaited<ReturnType<typeof stat>>;
    try {
      fileInfo = await stat(full);
    } catch {
      continue;
    }
    if (!fileInfo.isFile() || fileInfo.size > MAX_GREP_FILE_BYTES) continue;
    const raw = await readFile(full);
    if (raw.includes(0)) continue;
    const text = raw.toString("utf8");
    const lines = text.split(/\r?\n/);
    // Masked as a whole, so a line from inside a key is masked too; only for a file with a match.
    let shown: string[] | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      if (regex.test(line)) {
        shown ??= redact(text).split(/\r?\n/);
        hits.push(`${rel}:${i + 1}:${shown[i] ?? ""}`);
        if (hits.length >= MAX_GREP_MATCHES) break;
      }
    }
  }
  if (hits.length === 0) return { ok: true, output: "(no matches)" };
  const suffix =
    hits.length >= MAX_GREP_MATCHES ? `\n… (stopped at ${MAX_GREP_MATCHES} matches)` : "";
  return { ok: true, output: capOutput(hits.join("\n") + suffix, redact) };
}

/** True when a Windows path points into System32, SysWOW64 or WindowsApps (WSL/store shims). */
function isForbiddenWindowsShellPath(candidate: string): boolean {
  const segments = candidate.toLowerCase().split(/[\\/]+/);
  return (
    segments.includes("system32") ||
    segments.includes("syswow64") ||
    segments.includes("windowsapps")
  );
}

/**
 * Finds Git for Windows' `bash.exe` (never WSL's `System32\bash.exe`, never `WindowsApps`, and
 * never `cmd.exe`, whose quoting and `%VAR%` expansion disagree with `DefaultToolPolicy`).
 */
export function resolveGitBashWindows(
  env: Record<string, string | undefined>,
  fileExists: (filePath: string) => boolean = existsSync,
  findBin: (
    name: string,
    env: Record<string, string | undefined>,
  ) => string | undefined = findExecutable,
): string | undefined {
  const explicit = env.CLAUDE_CODE_GIT_BASH_PATH?.trim();
  if (explicit && !isForbiddenWindowsShellPath(explicit) && fileExists(explicit)) {
    return explicit;
  }
  const gitBin = findBin("git", env);
  if (gitBin !== undefined && !isForbiddenWindowsShellPath(gitBin)) {
    const dir = path.win32.dirname(gitBin);
    const parent = path.win32.dirname(dir);
    const candidates = [
      path.win32.join(dir, "bash.exe"),
      path.win32.join(parent, "bin", "bash.exe"),
      path.win32.join(parent, "usr", "bin", "bash.exe"),
      path.win32.join(parent, "..", "bin", "bash.exe"),
      path.win32.join(parent, "..", "usr", "bin", "bash.exe"),
    ];
    for (const candidate of candidates) {
      if (!isForbiddenWindowsShellPath(candidate) && fileExists(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Resolves the bash executable for the Bash tool so commands are parsed with the same bash grammar
 * as `DefaultToolPolicy`. Returns `{ ok: false, reason }` on Windows when Git Bash is absent.
 */
export function resolveBashCommand(
  script: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  fileExists: (filePath: string) => boolean = existsSync,
  findBin: (
    name: string,
    env: Record<string, string | undefined>,
  ) => string | undefined = findExecutable,
): { ok: true; command: string; args: string[] } | { ok: false; reason: string } {
  if (platform === "win32") {
    const gitBash = resolveGitBashWindows(env, fileExists, findBin);
    if (gitBash === undefined) {
      return {
        ok: false,
        reason:
          "Bash is not available on Windows without Git for Windows (Git Bash). Install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe.",
      };
    }
    return { ok: true, command: gitBash, args: ["-c", script] };
  }
  const bash = findBin("bash", env) ?? "bash";
  return { ok: true, command: bash, args: ["-c", script] };
}

async function runBash(
  input: Record<string, unknown>,
  ctx: ToolExecutionContext,
  redact: (text: string) => string,
): Promise<ToolExecResult> {
  if (typeof input.command !== "string" || input.command.trim() === "") {
    return { ok: false, output: "The `command` argument is missing or empty." };
  }
  // The shell's Git gets `safe.bareRepository=explicit`, which Git before 2.38 ignores: no shell
  // runs where Git would take a folder for a repository of its own.
  const planted = plantedRepository(ctx.projectRoot);
  if (planted !== undefined) {
    return {
      ok: false,
      output: `Bash denied: ${planted} holds files that look like a Git repository of its own (HEAD, refs), which could make Git run a program. Ask the user to remove or rename them.`,
    };
  }
  const shell = resolveBashCommand(
    input.command,
    ctx.env,
    ctx.platform ?? process.platform,
    ctx.fileExists ?? existsSync,
    ctx.findBin ?? findExecutable,
  );
  if (!shell.ok) {
    return { ok: false, output: `Bash denied: ${shell.reason}` };
  }
  const requestedTimeout =
    typeof input.timeout_ms === "number" &&
    Number.isFinite(input.timeout_ms) &&
    input.timeout_ms > 0
      ? Math.min(input.timeout_ms, MAX_BASH_TIMEOUT_MS)
      : DEFAULT_BASH_TIMEOUT_MS;
  const sanitizedEnv = sanitizeBashToolEnv(ctx.env);
  const result = await ctx.runner.run(shell.command, shell.args, {
    cwd: ctx.projectRoot,
    env: withGitSafety(sanitizedEnv),
    timeoutMs: requestedTimeout,
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
  });
  const parts: string[] = [];
  if (result.stdout.trim() !== "") parts.push(result.stdout.trimEnd());
  if (result.stderr.trim() !== "") parts.push(`stderr:\n${result.stderr.trimEnd()}`);
  if (result.timedOut) parts.push(`(command timed out after ${requestedTimeout}ms)`);
  if (parts.length === 0) parts.push(`(exited with code ${result.exitCode})`);
  // A diff, a search or the end of a file can start inside a key.
  const body = capOutput(parts.join("\n"), (text) => redactOutput(text, redact));
  if (result.exitCode !== 0 || result.timedOut) {
    return { ok: false, output: `Exit code ${result.exitCode}\n${body}` };
  }
  return { ok: true, output: body };
}
