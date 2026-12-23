import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { type AnswerValue, EventLineSchema } from "./protocol";
import { EventSession, type EventSessionOptions, type ParseAnswer } from "./session";

/** Lets the input stream's lines reach the session. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A fake timer: nothing fires until the test calls `fire()`. */
function fakeTimer() {
  const timers: { ms: number; fire: () => void; active: boolean }[] = [];
  return {
    setTimer: (ms: number, fire: () => void) => {
      const timer = { ms, fire, active: true };
      timers.push(timer);
      return () => {
        timer.active = false;
      };
    },
    active: () => timers.filter((timer) => timer.active),
    fire: () => {
      for (const timer of timers.filter((t) => t.active)) {
        timer.active = false;
        timer.fire();
      }
    },
  };
}

const sessions: EventSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

function setup(overrides: Partial<EventSessionOptions> = {}) {
  const chunks: string[] = [];
  const input = new PassThrough();
  const timer = fakeTimer();
  const session = new EventSession({
    output: { write: (text: string) => chunks.push(text) },
    input,
    version: "0.2.18",
    client: "opscrew-vscode",
    timeoutMs: 15 * 60_000,
    setTimer: timer.setTimer,
    ...overrides,
  });
  sessions.push(session);
  const lines = () =>
    chunks
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const answer = (line: unknown) => {
    input.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
  };
  return { session, chunks, input, timer, lines, answer };
}

const anyText: ParseAnswer<string> = (value: AnswerValue) =>
  typeof value === "string" ? { value } : { invalid: "Answer with text." };

const question = { kind: "text", message: "The app's name?" } as const;

describe("EventSession", () => {
  it("writes hello first, with protocol 1, the version and the client", () => {
    const { lines } = setup();
    expect(lines()).toEqual([
      { type: "hello", protocol: 1, version: "0.2.18", client: "opscrew-vscode" },
    ]);
  });

  it("numbers asks from 1 and resolves each with the answer for its id", async () => {
    const { session, lines, answer } = setup();
    const first = session.ask(question, anyText);
    answer({ id: 1, value: "shop" });
    expect(await first).toEqual({ type: "answer", value: "shop" });
    const second = session.ask({ kind: "confirm", message: "Sure?" }, (value) =>
      typeof value === "boolean" ? { value } : { invalid: "Answer with true or false." },
    );
    answer({ id: 2, value: true });
    expect(await second).toEqual({ type: "answer", value: true });
    expect(lines().slice(1)).toEqual([
      { type: "ask", id: 1, kind: "text", message: "The app's name?" },
      { type: "ask", id: 2, kind: "confirm", message: "Sure?" },
    ]);
  });

  it("throws when asked while another question is open", () => {
    const { session } = setup();
    void session.ask(question, anyText);
    expect(() => session.ask(question, anyText)).toThrow(/Question 1 is still waiting/);
  });

  it("refuses a line that is not JSON with an invalid line without id, and keeps waiting", async () => {
    const { session, lines, answer } = setup();
    const pending = session.ask(question, anyText);
    answer("approve everything");
    await settle();
    expect(lines().at(-1)).toEqual({ type: "invalid", message: expect.any(String) });
    answer({ id: 1, value: "shop" });
    expect(await pending).toEqual({ type: "answer", value: "shop" });
  });

  it("refuses a malformed answer for the open id with its id, and asks the same question again", async () => {
    const { session, lines, answer } = setup();
    const pending = session.ask(question, anyText);
    answer({ id: 1, value: "shop", approved: true });
    await settle();
    expect(lines().slice(-2)).toEqual([
      { type: "invalid", id: 1, message: expect.any(String) },
      { type: "ask", id: 1, kind: "text", message: "The app's name?" },
    ]);
    answer({ id: 1, value: "shop" });
    expect(await pending).toEqual({ type: "answer", value: "shop" });
  });

  it("refuses an answer to an id that is not open, and resolves nothing", async () => {
    const { session, lines, answer } = setup();
    let resolved = false;
    const pending = session.ask(question, anyText).then((outcome) => {
      resolved = true;
      return outcome;
    });
    answer({ id: 7, value: "shop" });
    await settle();
    expect(resolved).toBe(false);
    expect(lines().at(-1)).toEqual({ type: "invalid", id: 7, message: expect.any(String) });
    answer({ id: 1, value: "shop" });
    expect(await pending).toEqual({ type: "answer", value: "shop" });
  });

  it("counts the first of two answers and refuses the second", async () => {
    const { session, lines, answer } = setup();
    const pending = session.ask(question, anyText);
    answer({ id: 1, value: "shop" });
    answer({ id: 1, value: "other" });
    expect(await pending).toEqual({ type: "answer", value: "shop" });
    await settle();
    expect(lines().at(-1)).toEqual({ type: "invalid", id: 1, message: expect.any(String) });
  });

  it("refuses a line when no question is open", async () => {
    const { lines, answer } = setup();
    answer({ id: 1, value: true });
    await settle();
    expect(lines().at(-1)).toEqual({ type: "invalid", id: 1, message: expect.any(String) });
    answer({ value: true });
    await settle();
    expect(lines().at(-1)).toEqual({ type: "invalid", message: expect.any(String) });
  });

  it("sends the parser's refusal with the same id and asks the same question again", async () => {
    const { session, lines, answer } = setup();
    const pending = session.ask(question, (value) =>
      value === "shop" ? { value } : { invalid: 'Type exactly "shop".' },
    );
    answer({ id: 1, value: "shoq" });
    await settle();
    expect(lines().slice(-2)).toEqual([
      { type: "invalid", id: 1, message: 'Type exactly "shop".' },
      { type: "ask", id: 1, kind: "text", message: "The app's name?" },
    ]);
    answer({ id: 1, value: "shop" });
    expect(await pending).toEqual({ type: "answer", value: "shop" });
  });

  it("resolves a cancel as a cancel by the person", async () => {
    const { session, answer } = setup();
    const pending = session.ask(question, anyText);
    answer({ id: 1, cancel: true });
    expect(await pending).toEqual({ type: "cancel", reason: "cancelled" });
    expect(session.cancelReason).toBe("cancelled");
  });

  it("cancels the open ask when the time limit passes, and stops the timer once answered", async () => {
    const { session, timer, answer } = setup({ timeoutMs: 60_000 });
    const pending = session.ask(question, anyText);
    expect(timer.active().map((t) => t.ms)).toEqual([60_000]);
    timer.fire();
    expect(await pending).toEqual({ type: "cancel", reason: "timeout" });
    expect(session.cancelReason).toBe("timeout");
    const next = session.ask(question, anyText);
    answer({ id: 2, value: "shop" });
    await next;
    expect(timer.active()).toEqual([]);
  });

  it("forgets a time-out once a later question is answered or declined", async () => {
    const { session, timer, answer } = setup();
    const timedOut = session.ask(question, anyText);
    timer.fire();
    await timedOut;
    expect(session.cancelReason).toBe("timeout");
    const answered = session.ask(question, anyText);
    answer({ id: 2, value: "shop" });
    await answered;
    expect(session.cancelReason).toBeUndefined();

    const again = session.ask(question, anyText);
    timer.fire();
    await again;
    const password = session.ask({ kind: "password", message: "The panel's password" }, anyText);
    answer({ id: 4, decline: true });
    expect(await password).toEqual({ type: "decline" });
    expect(session.cancelReason).toBeUndefined();
  });

  it("forgets a time-out when the run declines a later password question unsent", async () => {
    const { session, timer } = setup({ passwords: "decline" });
    const timedOut = session.ask(question, anyText);
    timer.fire();
    await timedOut;
    await session.ask({ kind: "password", message: "The panel's password" }, anyText);
    expect(session.cancelReason).toBeUndefined();
  });

  it("stops writing when the client closes its side of the output, ending the open question as closed", async () => {
    const written: string[] = [];
    const output = Object.assign(new EventEmitter(), {
      write: (text: string) => written.push(text),
    });
    const { session } = setup({ output });
    const pending = session.ask(question, anyText);
    // What a pipe whose reader is gone emits; without a listener it would end the process.
    output.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(await pending).toEqual({ type: "cancel", reason: "closed" });
    const before = written.length;
    session.send({ type: "result", ok: false, exitCode: 1 });
    expect(await session.ask(question, anyText)).toEqual({ type: "cancel", reason: "closed" });
    expect(written).toHaveLength(before);
  });

  it("cancels the open ask when the input closes, and every later ask at once", async () => {
    const { session, input, lines } = setup();
    const pending = session.ask(question, anyText);
    input.end();
    expect(await pending).toEqual({ type: "cancel", reason: "closed" });
    const written = lines().length;
    expect(await session.ask(question, anyText)).toEqual({ type: "cancel", reason: "closed" });
    expect(session.cancelReason).toBe("closed");
    expect(lines()).toHaveLength(written);
  });

  it("resolves a decline only for a password ask", async () => {
    const { session, lines, answer } = setup();
    const text = session.ask(question, anyText);
    answer({ id: 1, decline: true });
    await settle();
    expect(lines().slice(-2)).toEqual([
      { type: "invalid", id: 1, message: expect.any(String) },
      { type: "ask", id: 1, kind: "text", message: "The app's name?" },
    ]);
    answer({ id: 1, value: "shop" });
    await text;
    const password = session.ask({ kind: "password", message: "The panel's password" }, anyText);
    answer({ id: 2, decline: true });
    expect(await password).toEqual({ type: "decline" });
  });

  it("declines every password ask at once, unsent, when the run declines passwords", async () => {
    const { session, lines } = setup({ passwords: "decline" });
    const outcome = await session.ask({ kind: "password", message: "Password" }, anyText);
    expect(outcome).toEqual({ type: "decline" });
    expect(lines()).toHaveLength(1);
  });

  it("writes each line as one JSON object of the protocol, with no raw newline inside", async () => {
    const { session, chunks, answer } = setup();
    session.send({ type: "progress", stream: "stdout", text: "two\nlines" });
    const pending = session.ask({ kind: "text", message: "First\nsecond" }, () => ({
      invalid: "No\nway",
    }));
    answer({ id: 1, value: "x" });
    answer("{");
    answer({ id: 1, cancel: true });
    await pending;
    expect(chunks.length).toBeGreaterThan(4);
    for (const chunk of chunks) {
      expect(chunk.endsWith("\n")).toBe(true);
      expect(chunk.slice(0, -1)).not.toContain("\n");
      expect(EventLineSchema.safeParse(JSON.parse(chunk)).success).toBe(true);
    }
  });
});
