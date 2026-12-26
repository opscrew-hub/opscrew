import path from "node:path";
import { checkBitbucketRun } from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import { setCurrentOpscrewVersion } from "@opscrew/plan-schema";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { description } from "../package.json";
import { registerBundledManagedProviders } from "./bundled-providers";
import { ALL_COMMANDS } from "./commands/index";
import { type CliContext, createDefaultContext, loadStoredTokens, type UiMode } from "./context";
import { CREDENTIAL_TOKEN_NAMES } from "./credentials-names";
import { servicesOf } from "./deps";
import { CliExit, ERROR_EXIT_CODE, exitCodeFor, printError } from "./exit";
import {
  checkActionsAllowed,
  ReportCollector,
  type ReportGlobalFlags,
  resolveReportPath,
  resolveSealedTargets,
} from "./report";
import { enterEventMode, eventSessionOf, terminalCommand } from "./ui/events/context";
import { resultLine } from "./ui/events/result";
import { EventSession, type PasswordsPolicy } from "./ui/events/session";

/** Command path without the root `opscrew` binary name, for example `provision` or `secrets restore`. */
function commandPath(cmd: Command): string {
  const parts: string[] = [];
  let current: Command | null = cmd;
  while (current !== null && current.parent !== null) {
    parts.unshift(current.name());
    current = current.parent;
  }
  return parts.join(" ") || "opscrew";
}

/** The global flags of event mode (`--ui events`). */
interface UiFlags {
  ui: UiMode;
  uiClient?: string;
  uiTimeout: number;
  uiPasswords?: PasswordsPolicy;
}

/** Commander parser of `--ui-client <name>`: lower-case letters, digits and hyphens, at most 40. */
function uiClientOption(value: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(value)) {
    throw new InvalidArgumentError(
      "Give the client's name in lower-case letters, digits and hyphens, starting with a letter or digit and at most 40 characters long, such as opscrew-vscode.",
    );
  }
  return value;
}

/** Commander parser of `--ui-timeout <minutes>`: a whole number of minutes from 1 to 120. */
function uiTimeoutOption(value: string): number {
  const minutes = /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!(minutes >= 1 && minutes <= 120)) {
    throw new InvalidArgumentError("Give the time limit in whole minutes, from 1 to 120.");
  }
  return minutes;
}

/**
 * Starts event mode (`--ui events`) for the run, once its flags are checked: it needs
 * `--ui-client`, never approves by itself (`--yes` is refused), and can't run `opscrew mcp`, which
 * uses standard input and output itself. Answers come from standard input and lines go to
 * standard output, or to the streams a test attached.
 */
function startEventMode(ctx: CliContext, flags: UiFlags, actionCommand: Command): void {
  if (flags.uiClient === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "--ui events needs --ui-client <name>, the name of the client that answers its questions.",
      { hint: "Add --ui-client <name>, such as --ui-client opscrew-vscode." },
    );
  }
  // A parent command's `--yes` counts too (`opscrew <group> --yes <command>`).
  if (actionCommand.optsWithGlobals<{ yes?: boolean }>().yes === true) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "--ui events never approves by itself, so it does not go with --yes.",
      { hint: "Leave out --yes: the person approves each step in the client." },
    );
  }
  if (commandPath(actionCommand) === "mcp") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "`opscrew mcp` uses standard input and output for MCP itself, so it does not go with --ui events.",
      { hint: "Run `opscrew mcp` without --ui events." },
    );
  }
  const events = servicesOf(ctx).events ?? {};
  const session = new EventSession({
    output: events.output ?? process.stdout,
    input: events.input ?? process.stdin,
    version: ctx.version,
    client: flags.uiClient,
    timeoutMs: flags.uiTimeout * 60_000,
    ...(flags.uiPasswords === undefined ? {} : { passwords: flags.uiPasswords }),
    ...(events.setTimer === undefined ? {} : { setTimer: events.setTimer }),
  });
  const args = argvOf.get(ctx);
  enterEventMode(ctx, session, args === undefined ? undefined : terminalCommand(args.slice(2)));
}

/** The arguments each run was started with (`runProgram`), for event mode's terminal command. */
const argvOf = new WeakMap<CliContext, readonly string[]>();

/** Builds the `opscrew` program with every command registered. Errors are thrown, not exited. */
export function createProgram(ctx: CliContext): Command {
  setCurrentOpscrewVersion(ctx.version);
  registerBundledManagedProviders();
  const program = new Command()
    .name("opscrew")
    .description(description)
    .version(ctx.version, "-V, --version", "Print the OpsCrew version")
    .helpOption("-h, --help", "Show help for a command")
    .option("--cwd <dir>", "Project directory to work in (defaults to the current directory)")
    .option("--report <path>", "Write a redacted JSON run report (schemaVersion 1) to this path")
    .option(
      "--secrets-key-id <id>",
      "GitHub Actions repository secrets public key ID (for sealed report secrets)",
    )
    .option("--secrets-key <base64>", "GitHub Actions repository secrets base64 public key")
    .option("--env-secrets-key-id <id>", "GitHub Actions environment secrets public key ID")
    .option("--env-secrets-key <base64>", "GitHub Actions environment secrets base64 public key")
    .option(
      "--env-secrets-name <name>",
      "GitHub environment name the environment secrets key belongs to",
    )
    .addOption(
      new Option(
        "--ui <mode>",
        "How OpsCrew asks and prints: in the terminal, or as JSON lines for a GUI client (events)",
      )
        .choices(["terminal", "events"])
        .default("terminal"),
    )
    .option(
      "--ui-client <name>",
      "With --ui events: the client's name, recorded with each approval",
      uiClientOption,
    )
    .option(
      "--ui-timeout <minutes>",
      "With --ui events: how long a question waits for its answer (1 to 120)",
      uiTimeoutOption,
      15,
    )
    .addOption(
      new Option(
        "--ui-passwords <policy>",
        "With --ui events: decline, to stop at a password question instead of sending it to the client",
      ).choices(["answer", "decline"]),
    )
    // Global options go before the command, so `promote --version <id>` is promote's own.
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({
      writeOut: (text) => ctx.stdout(text),
      writeErr: (text) => ctx.stderr(text),
    })
    .hook("preAction", async (_thisCommand, actionCommand) => {
      const opts = program.opts<ReportGlobalFlags & UiFlags & { cwd?: string }>();
      if (opts.cwd !== undefined) ctx.cwd = path.resolve(ctx.cwd, opts.cwd);
      if (opts.ui === "events") startEventMode(ctx, opts, actionCommand);
      const reportPath = resolveReportPath(ctx.cwd, opts, ctx.env);
      const op = commandPath(actionCommand);
      const actionOpts = actionCommand.opts<{ planOnly?: boolean }>();
      // Initialize collector before validating keys/actions so any early failure still writes report.json.
      if (reportPath !== undefined) {
        const clock = servicesOf(ctx).clock;
        ctx.report = new ReportCollector({
          filePath: reportPath,
          ...(clock === undefined ? {} : { clock }),
          redactor: ctx.redactor,
          version: ctx.version,
        });
        ctx.report.setOp(op, actionOpts.planOnly === true);
      }
      const sealedTargets = resolveSealedTargets(opts, ctx.env);
      if (sealedTargets !== undefined) {
        if (reportPath === undefined) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "Sealed secret keys (--secrets-key-id / --secrets-key) require --report <path> (or OPSCREW_REPORT_PATH) so sealed secrets are not silently discarded.",
            { hint: "Pass --report <path> alongside the sealed secret key flags and run again." },
          );
        }
        const clock = servicesOf(ctx).clock;
        ctx.report = new ReportCollector({
          filePath: reportPath,
          sealedTargets,
          ...(clock === undefined ? {} : { clock }),
          redactor: ctx.redactor,
          version: ctx.version,
        });
        ctx.report.setOp(op, actionOpts.planOnly === true);
      }
      checkActionsAllowed(op, ctx.env);
      // The MCP server reads the file at each tool call, and `credentials` manages it itself.
      const top = op.split(" ")[0];
      if (top !== "mcp" && top !== "credentials") await loadStoredTokens(ctx);
      const unchecked = await checkBitbucketRun(
        {
          env: ctx.env,
          fetch: servicesOf(ctx).fetch ?? ((input, init) => globalThis.fetch(input, init)),
          redactor: ctx.redactor,
          version: ctx.version,
        },
        CREDENTIAL_TOKEN_NAMES,
      );
      if (unchecked !== undefined) {
        ctx.reporter.warn(unchecked);
        ctx.report?.addNextStep(unchecked);
      }
    });
  for (const command of ALL_COMMANDS) command.register(program, ctx);
  return program;
}

/**
 * Runs the CLI for `argv` (as in `process.argv`) and returns the exit code: 0 on success, 1 for
 * errors, or the code a command asked for. Stack traces are printed only with `OPSCREW_DEBUG=1`.
 */
export function main(argv: readonly string[], ctx?: CliContext): Promise<number> {
  const context = ctx ?? createDefaultContext();
  return runProgram(createProgram(context), argv, context);
}

/** Parses `argv` with `program` and maps any error to output and an exit code (see `main`). */
export async function runProgram(
  program: Command,
  argv: readonly string[],
  ctx: CliContext,
): Promise<number> {
  let exitCode = 0;
  let caught: unknown;
  argvOf.set(ctx, argv);
  try {
    await program.parseAsync([...argv]);
    exitCode = 0;
  } catch (error) {
    caught = error;
    exitCode = handleError(error, ctx);
  }
  // The error the run ends with, as printed: the one caught, or the one a `CliExit` names.
  let ended = caught instanceof CliExit ? caught.error : caught;
  // If parsing failed before preAction ran (e.g. CommanderError), still write report.json when configured.
  if (ctx.report === undefined && caught !== undefined) {
    const opts = program.opts<ReportGlobalFlags & { cwd?: string }>();
    const baseCwd = opts.cwd !== undefined ? path.resolve(ctx.cwd, opts.cwd) : ctx.cwd;
    const reportPath = resolveReportPath(baseCwd, opts, ctx.env);
    if (reportPath !== undefined) {
      const clock = servicesOf(ctx).clock;
      ctx.report = new ReportCollector({
        filePath: reportPath,
        ...(clock === undefined ? {} : { clock }),
        redactor: ctx.redactor,
        version: ctx.version,
      });
    }
  }
  if (ctx.report !== undefined) {
    try {
      await ctx.report.finalize({ exitCode, ...(caught === undefined ? {} : { error: caught }) });
    } catch (reportError) {
      printError(ctx, reportError, { unexpected: "Could not write run report" });
      exitCode = ERROR_EXIT_CODE;
      ended = reportError;
    }
  }
  // In event mode, the run's one `result` line is the last; then stop reading the client's
  // answers, so the process can end.
  const session = eventSessionOf(ctx);
  if (session !== undefined) {
    session.send(resultLine(ctx, exitCode, { ended, cancelReason: session.cancelReason }));
    session.close();
  }
  return exitCode;
}

function handleError(error: unknown, ctx: CliContext): number {
  // Commander has already printed its own message (or the help / version text). Every command
  // inherits the program's exit override, so usage errors of every command exit 2 here.
  if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : ERROR_EXIT_CODE;
  if (error instanceof CliExit) return error.exitCode;
  printError(ctx, error);
  return exitCodeFor(error);
}
