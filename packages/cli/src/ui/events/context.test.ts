import { PassThrough } from "node:stream";
import type { ApprovalRequest, CommandRunner } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { promptsOf, servicesOf, withServices } from "../../deps";
import { exitCodeFor, printError } from "../../exit";
import { createTestContext } from "../../test-context";
import { EventApprovalHandler } from "./approval";
import { enterEventMode, eventSessionOf, terminalCommand } from "./context";
import { type EventLine, EventLineSchema } from "./protocol";
import { resultLine } from "./result";
import { EventSession } from "./session";

const HASH = "ab".repeat(32);
const clock = { now: () => new Date("2026-12-19T09:00:00.000Z") };

const sessions: EventSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

/** A scripted client: answers each `ask` it reads with the next line of `script`. */
function client(script: unknown[] = []) {
  const chunks: string[] = [];
  const input = new PassThrough();
  const session = new EventSession({
    output: {
      write: (text: string) => {
        chunks.push(text);
        const line = JSON.parse(text) as EventLine;
        if (line.type === "ask" && script.length > 0) {
          const next = script.shift();
          setImmediate(() => input.write(`${JSON.stringify(next)}\n`));
        }
      },
    },
    input,
    version: "0.2.18",
    client: "opscrew-vscode",
    timeoutMs: 60_000,
    setTimer: () => () => {},
  });
  sessions.push(session);
  const lines = () => chunks.map((chunk) => EventLineSchema.parse(JSON.parse(chunk)));
  return { session, chunks, lines };
}

const progress = (stream: "stdout" | "stderr", text: string) => ({
  type: "progress",
  stream,
  text,
});

describe("enterEventMode", () => {
  it("makes the context interactive, with the event prompts and approval handler, keeping the other services", async () => {
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "Ada Lovelace\n", stderr: "" })),
    };
    const ctx = withServices(createTestContext({ cwd: "/work/shop" }), { clock, runner });
    const { session, lines } = client([
      { id: 1, value: "staging" },
      { id: 2, value: true },
    ]);
    enterEventMode(ctx, session);

    expect(ctx.ui).toBe("events");
    expect(ctx.isInteractive).toBe(true);
    expect(eventSessionOf(ctx)).toBe(session);
    expect(servicesOf(ctx)).toMatchObject({ clock, runner });
    const handler = servicesOf(ctx).approvalHandler;
    expect(handler).toBeInstanceOf(EventApprovalHandler);

    const environment = await promptsOf(ctx).select({
      message: "Which environment is this for?",
      options: [
        { value: "prod", label: "prod" },
        { value: "staging", label: "staging" },
      ],
    });
    expect(environment).toBe("staging");
    const request: ApprovalRequest = {
      kind: "iac-apply",
      title: "Create 4 resources on Hetzner Cloud",
      details: "+ hcloud_server.app",
      planHash: HASH,
    };
    expect(await handler?.request(request)).toEqual({
      approved: true,
      approver: "Ada Lovelace via opscrew-vscode",
      decidedAt: "2026-12-19T09:00:00.000Z",
    });
    expect(runner.run).toHaveBeenCalledWith("git", ["config", "user.name"], { cwd: "/work/shop" });
    expect(lines().map((line) => line.type)).toEqual(["hello", "ask", "ask"]);
  });

  it("sends standard output, standard error and the reporter as progress lines, masked", () => {
    const ctx = createTestContext();
    const terminalReporter = ctx.reporter;
    const { session, lines } = client();
    enterEventMode(ctx, session);
    expect(ctx.reporter).not.toBe(terminalReporter);
    const token = fakeSecret("github-token");
    ctx.redactor.addLiteral(token, "GITHUB_TOKEN");

    ctx.stdout(`Planning shop\nToken ${token}\n`);
    ctx.stderr("\u001b[33mThe provider answered slowly\u001b[39m\n");
    ctx.reporter.step("Provision");
    ctx.reporter.info("Two servers");
    ctx.reporter.success("Done");
    ctx.reporter.warn(`Old token ${token}`);
    ctx.reporter.error("Failed");

    expect(lines().slice(1)).toEqual([
      progress("stdout", "Planning shop"),
      progress("stdout", "Token [REDACTED:GITHUB_TOKEN]"),
      progress("stderr", "The provider answered slowly"),
      progress("stdout", "◆ Provision"),
      progress("stdout", "  Two servers"),
      progress("stdout", "✓ Done"),
      progress("stderr", "▲ Old token [REDACTED:GITHUB_TOKEN]"),
      progress("stderr", "✗ Failed"),
    ]);
    // Nothing reaches the terminal's own streams.
    expect(ctx.output).toBe("");
    expect(ctx.errors).toBe("");
  });

  it("refuses to show a secret once with INTERACTIVE_REQUIRED, and sends nothing of it", () => {
    const ctx = createTestContext();
    const { session, chunks } = client();
    enterEventMode(ctx, session);
    const password = fakeSecret("generic-password");
    let thrown: unknown;
    try {
      ctx.showOnce(`  Password: ${password}\n`);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OpsCrewError);
    expect(thrown).toMatchObject({
      code: "INTERACTIVE_REQUIRED",
      hint: "Run the same command in a terminal: it shows the secret there.",
    });
    expect(chunks.join("")).not.toContain(password);
    expect(ctx.output).toBe("");
  });

  it("masks a typed password in every later line: the output, the reporter and the error of the result", async () => {
    const ctx = createTestContext();
    const typed = fakeSecret("generic-password", "events-context");
    const { session, chunks, lines } = client([{ id: 1, value: typed }]);
    enterEventMode(ctx, session);
    expect(await promptsOf(ctx).password({ message: "The panel's password" })).toBe(typed);

    ctx.stdout(`Signing in with ${typed}\n`);
    ctx.reporter.warn(`Retrying ${typed}`);
    const error = new OpsCrewError("CREDENTIALS_INVALID", `The panel refused ${typed}.`, {
      hint: `Check ${typed}.`,
    });
    printError(ctx, error);
    session.send(resultLine(ctx, exitCodeFor(error), { ended: error }));

    expect(chunks.join("")).not.toContain(typed);
    expect(lines().slice(1)).toEqual([
      { type: "ask", id: 1, kind: "password", message: "The panel's password" },
      progress("stdout", "Signing in with [REDACTED:password]"),
      progress("stderr", "▲ Retrying [REDACTED:password]"),
      {
        type: "result",
        ok: false,
        exitCode: 2,
        code: "CREDENTIALS_INVALID",
        message: "The panel refused [REDACTED:password].",
        hint: "Check [REDACTED:password].",
      },
    ]);
  });
});

describe("terminalCommand", () => {
  it("is the run's command without the --ui options, quoted for a shell", () => {
    expect(
      terminalCommand([
        "--ui",
        "events",
        "--ui-client=opscrew-vscode",
        "--ui-timeout",
        "5",
        "env",
        "set",
        "staging",
        "--basic-auth",
        "the reviewer",
        "--ui-passwords",
        "decline",
      ]),
    ).toBe("opscrew env set staging --basic-auth 'the reviewer'");
  });
});
