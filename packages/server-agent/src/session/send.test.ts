import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Redactor } from "@opscrew/core";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it, vi } from "vitest";
import { type AgentMessage, AgentMessageSchema, type ErrorCode, LIMITS } from "../protocol";
import { FakeConnection, filesUnder } from "./fakes";
import { EnvRedaction } from "./redaction";
import { CUT_MARK, encodeMessage, Outbox, UNSENDABLE } from "./send";

const secret = fakeSecret("generic-password", "send");
const redactor = new Redactor();
redactor.addLiteral(secret, "SESSION_SIGNING");
const redact = redactor.redact;
const TS = "2026-11-26T10:00:00.123456789Z";

function log(line: string, id = "r1"): Extract<AgentMessage, { type: "log" }> {
  return { v: 1, type: "log", id, service: "app", ts: TS, stream: "stdout", line };
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Lets the queue's turns run. */
async function turns(count = 5): Promise<void> {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** The leak check over every text sent. */
function expectNoLeak(texts: readonly (string | undefined)[]): void {
  for (const text of texts) expect(text ?? "").not.toContain(secret);
}

describe("encodeMessage", () => {
  it("redacts a log's line, an error's message and a status's container fields", () => {
    const texts = [
      encodeMessage(log(`token ${secret}`), redact),
      encodeMessage(
        { v: 1, type: "error", id: "r1", code: "unavailable", message: `bad ${secret}` },
        redact,
      ),
      encodeMessage(
        {
          v: 1,
          type: "status",
          id: "r2",
          services: [
            {
              name: "app",
              state: `running ${secret}`,
              health: secret,
              restarts: 0,
              memoryMb: 1,
              image: `ghcr.io/example/shop:${secret}`,
            },
          ],
        },
        redact,
      ),
    ];
    expect(texts.every((text) => text?.includes("[REDACTED:SESSION_SIGNING]"))).toBe(true);
    expectNoLeak(texts);
  });

  it("cuts a line that would pass 64 KiB at a character boundary, ending with …", () => {
    for (const unit of ["x", "é", "😀", '"', "\u0001", `${secret} `]) {
      const text = encodeMessage(log(unit.repeat(70_000)), redact) ?? "";
      expect(bytes(text)).toBeLessThanOrEqual(LIMITS.messageBytes);
      // As long as it can be: one more character would not fit.
      expect(bytes(text)).toBeGreaterThan(
        LIMITS.messageBytes - 2 * bytes(JSON.stringify(unit)) - 8,
      );
      const message = AgentMessageSchema.parse(JSON.parse(text));
      if (message.type !== "log") throw new Error("not a log");
      expect(message.line.endsWith(CUT_MARK)).toBe(true);
      expect(message.line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expectNoLeak([text]);
    }
  });

  it("masks a kamal-proxy request line's query, also a long one, and leaves an app's own query", async () => {
    const root = await tempDir("agent-send-");
    await mkdir(join(root, "env"));
    await writeFile(join(root, "env", "app.env"), "RAILS_ENV=production\n");
    const redaction = new EnvRedaction(filesUnder(root), secret);
    await redaction.refresh();
    const once = fakeSecret("generic-password", "send-query");
    const request = (query: string) =>
      JSON.stringify({ msg: "Request", request_id: "a1", status: 200, query });
    for (const query of [`token=${once}`, `t=${once}&pad=${"q".repeat(70_000)}`]) {
      const text = encodeMessage(log(request(query)), redaction.redact) ?? "";
      expect(text).not.toContain(once);
      const message = AgentMessageSchema.parse(JSON.parse(text));
      expect(message.type === "log" && message.line).toBe(request("<opscrew:query>"));
    }
    const graphql = JSON.stringify({ msg: "graphql", query: "{ orders { id } }" });
    const text = encodeMessage(log(graphql), redaction.redact) ?? "";
    const message = AgentMessageSchema.parse(JSON.parse(text));
    expect(message.type === "log" && message.line).toBe(graphql);
  });

  it("keeps a line that fits as it is", () => {
    const line = `${"y".repeat(60_000)} ${secret}`;
    const text = encodeMessage(log(line), redact) ?? "";
    expect(JSON.parse(text).line).toBe(`${"y".repeat(60_000)} [REDACTED:SESSION_SIGNING]`);
    expectNoLeak([text]);
  });

  it("sends nothing it can't fit or that fails the schema", () => {
    const texts = [
      encodeMessage(log(secret, "i".repeat(LIMITS.messageBytes)), redact),
      encodeMessage({ v: 1, type: "pong", id: "i".repeat(LIMITS.messageBytes) }, redact),
      encodeMessage({ ...log(secret), ts: "yesterday" }, redact),
    ];
    expect(texts).toEqual([undefined, undefined, undefined]);
    expectNoLeak(texts);
  });
});

describe("Outbox", () => {
  it("sends now ahead of what is queued, and the queue in order", async () => {
    const connection = new FakeConnection();
    const outbox = new Outbox(connection, redact);
    for (let i = 0; i < 120; i += 1) outbox.push(log(`line ${i} ${secret}`));
    outbox.sendNow({ v: 1, type: "pong", id: "p1" });

    await vi.waitFor(() => expect(connection.sent).toHaveLength(121));
    const messages = connection.messages();
    expect(messages[0]).toEqual({ v: 1, type: "pong", id: "p1" });
    expect(messages.slice(1).map((m) => (m.type === "log" ? m.line : ""))).toEqual(
      Array.from({ length: 120 }, (_, i) => `line ${i} [REDACTED:SESSION_SIGNING]`),
    );
    expectNoLeak(connection.sent);
  });

  it("stops sending once the connection is full, and goes on in order once it drained", async () => {
    const connection = new FakeConnection();
    const outbox = new Outbox(connection, redact);
    connection.full = true;
    for (let i = 0; i < 10; i += 1) outbox.push(log(`line ${i}`));
    await turns();
    expect(connection.sent).toHaveLength(1);
    outbox.sendNow({ v: 1, type: "pong", id: "p1" });

    connection.full = false;
    outbox.drained();
    await vi.waitFor(() => expect(connection.sent).toHaveLength(11));
    expect(connection.messages().map((m) => (m.type === "log" ? m.line : m.type))).toEqual([
      "line 0",
      "pong",
      ...Array.from({ length: 9 }, (_, i) => `line ${i + 1}`),
    ]);
  });

  it("has room while the connection takes more and less than a batch is queued", async () => {
    const connection = new FakeConnection();
    const outbox = new Outbox(connection, redact);
    await outbox.room();

    connection.full = true;
    outbox.push(log("first"));
    await turns();
    let roomy = false;
    void outbox.room().then(() => {
      roomy = true;
    });
    await turns();
    expect(roomy).toBe(false);
    connection.full = false;
    outbox.drained();
    await turns();
    expect(roomy).toBe(true);

    for (let i = 0; i < 60; i += 1) outbox.push(log(`line ${i}`));
    let queued = false;
    void outbox.room().then(() => {
      queued = true;
    });
    await Promise.resolve();
    expect(queued).toBe(false);
    await turns();
    expect(queued).toBe(true);

    connection.full = true;
    outbox.push(log("last"));
    await turns();
    let closed = false;
    void outbox.room().then(() => {
      closed = true;
    });
    outbox.close();
    await turns();
    expect(closed).toBe(true);
  });

  it("answers unavailable in place of a status or an end that fails the schema, and nothing else", async () => {
    const connection = new FakeConnection();
    const outbox = new Outbox(connection, redact);
    const service = { name: "app", state: "running", restarts: 0, memoryMb: 1, image: "x" };
    outbox.push({
      v: 1,
      type: "status",
      id: "s1",
      services: [{ ...service, startedAt: "yesterday" }],
    });
    // In the middle of a stream, a log or a dropped count is left out: its end still comes.
    outbox.push({ ...log(secret, "t1"), ts: "yesterday" });
    outbox.push({ v: 1, type: "dropped", id: "t1", count: 0 });
    outbox.push({ v: 1, type: "end", id: "t1", reason: "done" });
    outbox.push({ v: 1, type: "end", id: "t2", reason: "nope" as "done" });
    // No id to answer, an id too long for any answer, and an error itself.
    outbox.sendNow({ v: 1, type: "deploy", deploy: "1", step: "start", state: "done", at: "now" });
    outbox.sendNow({ v: 1, type: "pong", id: "i".repeat(LIMITS.messageBytes) });
    outbox.sendNow({ v: 1, type: "error", id: "e1", code: "nope" as ErrorCode, message: secret });
    await turns();

    const unavailable = (id: string) => ({
      v: 1,
      type: "error",
      id,
      code: "unavailable",
      message: UNSENDABLE,
    });
    expect(connection.messages()).toEqual([
      unavailable("s1"),
      { v: 1, type: "end", id: "t1", reason: "done" },
      unavailable("t2"),
    ]);
    expectNoLeak(connection.sent);
  });

  it("sends nothing once closed, and drops what was queued", async () => {
    const connection = new FakeConnection();
    const outbox = new Outbox(connection, redact);
    outbox.push(log("queued"));
    outbox.close();
    outbox.push(log("late"));
    outbox.sendNow({ v: 1, type: "pong", id: "p1" });

    await new Promise((resolve) => setImmediate(resolve));
    expect(connection.sent).toEqual([]);
    expectNoLeak(connection.sent);
  });
});
