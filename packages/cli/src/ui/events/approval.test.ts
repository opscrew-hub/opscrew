import { PassThrough } from "node:stream";
import type { ApprovalRequest, CommandRunner } from "@opscrew/contracts";
import { CANCELLED_BY_USER, DECLINED_BY_USER, PHRASE_MISMATCH, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_CLOSED, EventApprovalHandler, NO_ANSWER_IN_TIME } from "./approval";
import type { EventLine } from "./protocol";
import { EventSession } from "./session";

const HASH = "ab".repeat(32);
const clock = { now: () => new Date("2026-12-19T09:00:00.000Z") };

const apply = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  kind: "iac-apply",
  title: "Create 4 resources on Hetzner Cloud",
  details: "+ hcloud_server.app\n+ hcloud_firewall.app",
  planHash: HASH,
  ...overrides,
});

const gitRunner = (name: string, exitCode = 0): CommandRunner => ({
  run: vi.fn(async () => ({ exitCode, stdout: `${name}\n`, stderr: "" })),
});

const sessions: EventSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

/** A scripted client: answers each `ask` it reads with the next line of `script`. */
function setup(script: unknown[], runner = gitRunner("Ada Lovelace")) {
  const lines: EventLine[] = [];
  const input = new PassThrough();
  const session = new EventSession({
    output: {
      write: (text: string) => {
        const line = JSON.parse(text) as EventLine;
        lines.push(line);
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
  const handler = new EventApprovalHandler({
    session,
    redact: new Redactor().redact,
    runner,
    clock,
    osUserName: () => "os-user",
  });
  return { handler, asks: () => lines.filter((line) => line.type !== "hello") };
}

describe("EventApprovalHandler", () => {
  it("sends an approval ask with the title, the request's lines and the plan hash, and approves on true", async () => {
    const { handler, asks } = setup([{ id: 1, value: true }]);
    const decision = await handler.request(apply({ costDelta: { amount: 4.51, currency: "EUR" } }));
    expect(decision).toEqual({
      approved: true,
      approver: "Ada Lovelace via opscrew-vscode",
      decidedAt: "2026-12-19T09:00:00.000Z",
    });
    expect(asks()).toEqual([
      {
        type: "ask",
        id: 1,
        kind: "approval",
        title: "Create 4 resources on Hetzner Cloud",
        lines: [
          "+ hcloud_server.app",
          "+ hcloud_firewall.app",
          "",
          "Monthly cost change: +€4.51",
          "",
        ],
        planHash: HASH,
      },
    ]);
  });

  it("declines on false", async () => {
    const { handler } = setup([{ id: 1, value: false }]);
    const decision = await handler.request(apply());
    expect(decision).toEqual({
      approved: false,
      approver: "Ada Lovelace via opscrew-vscode",
      decidedAt: "2026-12-19T09:00:00.000Z",
      reason: DECLINED_BY_USER,
    });
  });

  it("sends the phrase to type and approves when the trimmed answer equals it", async () => {
    const request = apply({ allowDestroy: true, confirmPhrase: "shop" });
    const { handler, asks } = setup([{ id: 1, value: "  shop " }]);
    const decision = await handler.request(request);
    expect(decision).toEqual({
      approved: true,
      approver: "Ada Lovelace via opscrew-vscode",
      decidedAt: "2026-12-19T09:00:00.000Z",
      confirmation: "shop",
    });
    expect(asks()[0]).toMatchObject({ kind: "approval", planHash: HASH, phrase: "shop" });
    expect(asks()[0]).toHaveProperty(
      "lines",
      expect.arrayContaining([expect.stringMatching(/WARNING/)]),
    );
  });

  it("refuses a wrong phrase with the typed text, as the terminal does", async () => {
    const request = apply({ allowDestroy: true, confirmPhrase: "shop" });
    const { handler } = setup([{ id: 1, value: "shoq" }]);
    const decision = await handler.request(request);
    expect(decision).toEqual({
      approved: false,
      approver: "Ada Lovelace via opscrew-vscode",
      decidedAt: "2026-12-19T09:00:00.000Z",
      confirmation: "shoq",
      reason: PHRASE_MISMATCH,
    });
  });

  it("refuses a cancel as cancelled by the user", async () => {
    const { handler } = setup([{ id: 1, cancel: true }]);
    const decision = await handler.request(apply({ confirmPhrase: "shop" }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe(CANCELLED_BY_USER);
  });

  it("records a time-out and a closed input as such, not as the person's cancel", async () => {
    const reasonFor = async (end: "timeout" | "closed") => {
      const input = new PassThrough();
      const session = new EventSession({
        output: { write: () => {} },
        input,
        version: "0.2.18",
        client: "opscrew-vscode",
        timeoutMs: 60_000,
        setTimer: (_ms, fire) => {
          if (end === "timeout") setImmediate(fire);
          return () => {};
        },
      });
      sessions.push(session);
      if (end === "closed") setImmediate(() => input.end());
      const handler = new EventApprovalHandler({
        session,
        redact: new Redactor().redact,
        runner: gitRunner("Ada Lovelace"),
        clock,
        osUserName: () => "os-user",
      });
      const decision = await handler.request(apply({ confirmPhrase: "shop" }));
      expect(decision.approved).toBe(false);
      return decision.reason;
    };
    expect(await reasonFor("timeout")).toBe(NO_ANSWER_IN_TIME);
    expect(await reasonFor("closed")).toBe(CLIENT_CLOSED);
  });

  it("asks again when the answer's type does not fit: true where a phrase is needed, text where yes or no is", async () => {
    const typed = setup([
      { id: 1, value: true },
      { id: 1, value: "shop" },
    ]);
    const approved = await typed.handler.request(apply({ confirmPhrase: "shop" }));
    expect(approved.approved).toBe(true);
    expect(typed.asks().map((line) => line.type)).toEqual(["ask", "invalid", "ask"]);

    const yesNo = setup([
      { id: 1, value: "yes" },
      { id: 1, value: false },
    ]);
    const declined = await yesNo.handler.request(apply());
    expect(declined.reason).toBe(DECLINED_BY_USER);
    expect(yesNo.asks().map((line) => line.type)).toEqual(["ask", "invalid", "ask"]);
  });

  it("names the OS user via the client when git has no user name", async () => {
    const { handler } = setup([{ id: 1, value: true }], gitRunner("", 1));
    expect((await handler.request(apply())).approver).toBe("os-user via opscrew-vscode");
  });

  it("masks secrets in the title and lines it sends", async () => {
    const token = fakeSecret("github-token");
    const { handler, asks } = setup([{ id: 1, value: false }]);
    await handler.request(apply({ title: `Store ${token}`, details: `token = ${token}` }));
    expect(JSON.stringify(asks())).not.toContain(token);
  });
});
