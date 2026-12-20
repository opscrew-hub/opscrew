import { OpsCrewError } from "@opscrew/core";
import type { CliContext } from "../../context";
import { servicesOf, withServices } from "../../deps";
import { TerminalReporter } from "../../reporter";
import { EventApprovalHandler } from "./approval";
import { progressWriter } from "./output";
import { eventPrompts } from "./prompts";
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
export function enterEventMode(ctx: CliContext, session: EventSession): void {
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
        hint: "Run the same command in a terminal, without --ui events and the other --ui options.",
      },
    );
  };
  ctx.reporter = new TerminalReporter({ stdout, stderr, redactor: ctx.redactor, color: false });
  withServices(ctx, {
    prompts: eventPrompts(session, ctx.redactor),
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
