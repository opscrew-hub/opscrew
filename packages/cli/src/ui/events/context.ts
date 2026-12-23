import { shellWord } from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import type { CliContext } from "../../context";
import { servicesOf, withServices } from "../../deps";
import { TerminalReporter } from "../../reporter";
import { EventApprovalHandler } from "./approval";
import { progressWriter } from "./output";
import { eventPrompts, inTerminal } from "./prompts";
import type { EventSession } from "./session";

const sessions = new WeakMap<CliContext, EventSession>();

/** The event session of a run started with `--ui events`; `undefined` in a terminal. */
export function eventSessionOf(ctx: CliContext): EventSession | undefined {
  return sessions.get(ctx);
}

/**
 * Switches `ctx` to event mode for the rest of the run. It changes `ctx` itself, since every
 * command holds the context it was registered with: a person answers through the client
 * (`isInteractive`); standard output, standard error and the reporter (without colours) send
 * `progress` lines; questions and approvals are `ask`s over `session`; and `showOnce` refuses, so
 * no secret meant for a terminal reaches the client.
 */
export function enterEventMode(
  ctx: CliContext,
  session: EventSession,
  command = "the same command",
): void {
  const { runner, clock } = servicesOf(ctx);
  const stdout = progressWriter(session, "stdout", ctx.redactor.redact);
  const stderr = progressWriter(session, "stderr", ctx.redactor.redact);
  ctx.ui = "events";
  ctx.isInteractive = true;
  ctx.stdout = stdout;
  ctx.stderr = stderr;
  ctx.showOnce = () => {
    throw new OpsCrewError(
      "INTERACTIVE_REQUIRED",
      "This shows a new secret only once, and event mode never sends one to a client.",
      {
        hint: `Run ${inTerminal(command)} in a terminal: it shows the secret there.`,
      },
    );
  };
  ctx.reporter = new TerminalReporter({ stdout, stderr, redactor: ctx.redactor, color: false });
  withServices(ctx, {
    prompts: eventPrompts(session, ctx.redactor, command),
    approvalHandler: new EventApprovalHandler({
      session,
      redact: ctx.redactor.redact,
      cwd: ctx.cwd,
      ...(runner === undefined ? {} : { runner }),
      ...(clock === undefined ? {} : { clock }),
    }),
  });
  sessions.set(ctx, session);
}

/** The `--ui` options of event mode, which take a value. */
const UI_OPTIONS = new Set(["--ui", "--ui-client", "--ui-timeout", "--ui-passwords"]);

/**
 * The terminal command for a run in event mode: `opscrew` and the run's arguments (`args`,
 * without `node` and the script) without the `--ui` options and their values, each word quoted
 * for a shell as the CLI's other suggested commands are.
 */
export function terminalCommand(args: readonly string[]): string {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (UI_OPTIONS.has(word)) {
      index += 1;
      continue;
    }
    if (UI_OPTIONS.has(word.split("=")[0] ?? "")) continue;
    kept.push(shellWord(word));
  }
  return ["opscrew", ...kept].join(" ");
}
