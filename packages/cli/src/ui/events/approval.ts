import { userInfo } from "node:os";
import { approvalRequestLines } from "@opscrew/agents";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  Clock,
  CommandRunner,
} from "@opscrew/contracts";
import {
  approvalDecision,
  CANCELLED_BY_USER,
  DECLINED_BY_USER,
  NodeCommandRunner,
  PHRASE_MISMATCH,
  systemClock,
} from "@opscrew/core";
import type { EventSession } from "./session";

export interface EventApprovalHandlerOptions {
  session: EventSession;
  /** Masks secrets in the title and lines sent (`ctx.redactor.redact`), as the terminal does. */
  redact: (text: string) => string;
  /** Runs `git config user.name` to name the approver. Defaults to `NodeCommandRunner`. */
  runner?: CommandRunner;
  cwd?: string;
  clock?: Clock;
  /** Fallback approver name when git has none. Defaults to the OS user name. */
  osUserName?: () => string;
}

/**
 * Asks for an approval over the event protocol, as `InteractiveApprovalHandler` asks in the
 * terminal: one `ask` of kind `approval` with the request's title, what the terminal shows before
 * asking, its plan hash and the phrase to type when it has one. A typed phrase is compared here,
 * trimmed, exactly as the terminal compares it. The approver is `<name> via <client>`.
 */
export class EventApprovalHandler implements ApprovalHandler {
  private readonly runner: CommandRunner;
  private readonly clock: Clock;
  private approver: string | undefined;

  constructor(private readonly options: EventApprovalHandlerOptions) {
    this.runner = options.runner ?? new NodeCommandRunner({ defaultTimeoutMs: 10_000 });
    this.clock = options.clock ?? systemClock;
  }

  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    const { session, redact } = this.options;
    const approver = `${await this.approverName()} via ${session.client}`;
    const decide = (approved: boolean, extra?: Pick<ApprovalDecision, "confirmation" | "reason">) =>
      approvalDecision(this.clock, approver, approved, extra);
    const phrase = request.confirmPhrase;
    const outcome = await session.ask<string | boolean>(
      {
        kind: "approval",
        title: redact(request.title),
        lines: approvalRequestLines(request).flatMap((line) => redact(line).split("\n")),
        ...(request.planHash === undefined ? {} : { planHash: request.planHash }),
        ...(phrase === undefined ? {} : { phrase }),
      },
      (value) => {
        if (phrase === undefined) {
          return typeof value === "boolean"
            ? { value }
            : { invalid: "Answer true to approve or false to decline." };
        }
        return typeof value === "string"
          ? { value }
          : { invalid: `Answer with the text typed to confirm ("${phrase}" approves).` };
      },
    );
    if (outcome.type !== "answer") return decide(false, { reason: CANCELLED_BY_USER });
    if (typeof outcome.value === "string") {
      const typed = outcome.value.trim();
      if (typed !== phrase) return decide(false, { confirmation: typed, reason: PHRASE_MISMATCH });
      return decide(true, { confirmation: typed });
    }
    return outcome.value ? decide(true) : decide(false, { reason: DECLINED_BY_USER });
  }

  /** `git config user.name`, falling back to the OS user name; cached after the first call. */
  private async approverName(): Promise<string> {
    if (this.approver !== undefined) return this.approver;
    let name = "";
    try {
      const result = await this.runner.run("git", ["config", "user.name"], {
        ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
      });
      if (result.exitCode === 0) name = result.stdout.trim();
    } catch {
      // git is not installed; fall back to the OS user.
    }
    if (name === "") name = (this.options.osUserName ?? osUserName)();
    this.approver = name;
    return name;
  }
}

function osUserName(): string {
  try {
    return userInfo().username || "unknown user";
  } catch {
    return "unknown user";
  }
}
