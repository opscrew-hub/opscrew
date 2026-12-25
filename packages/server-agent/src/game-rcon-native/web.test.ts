import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { runWebCommand, WEB_LIMITS, type WebSocketLike } from "./web";

/** One console command over Rust's web RCON (#601), against a fake WebSocket. */

const PASSWORD = "a1B2".repeat(8);

class FakeSocket extends EventEmitter {
  static last: FakeSocket | undefined;
  readonly sent: { Identifier: number; Message: string; Name: string }[] = [];
  closed = false;
  constructor(
    readonly url: string,
    readonly options: Record<string, unknown>,
  ) {
    super();
    FakeSocket.last = this;
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
    this.emit("sent");
  }
  terminate() {
    this.closed = true;
  }
}

function game(play: (socket: FakeSocket) => void, mask = (text: string) => text) {
  const run = runWebCommand(
    {
      WebSocket: class extends FakeSocket {
        constructor(url: string, options: Record<string, unknown>) {
          super(url, options);
          queueMicrotask(() => play(this));
        }
      } as unknown as new (
        url: string,
        options: Record<string, unknown>,
      ) => WebSocketLike,
      host: "10.0.0.10",
      port: 28016,
      mask,
      limits: { ...WEB_LIMITS, loginMs: 200, settleMs: 30, answerMs: 400, quietMs: 200 },
    },
    "playerlist",
    PASSWORD,
  );
  return { run, socket: () => FakeSocket.last as FakeSocket };
}
/** Opens and gives each command's `Identifier` to `reply`. */
const opened = (reply: (socket: FakeSocket, id: number) => void) => (socket: FakeSocket) => {
  socket.once("sent", () => reply(socket, socket.sent[0]?.Identifier ?? 0));
  socket.emit("open");
};
const message = (Identifier: number, Message: string, Type = "Generic") =>
  Buffer.from(JSON.stringify({ Identifier, Message, Type, Stacktrace: "" }));

describe("runWebCommand", () => {
  it("takes the answers with the command's own number and leaves the log", async () => {
    const { run, socket } = game(
      opened((one, id) => {
        one.emit("message", message(0, "Bob joined"));
        one.emit("message", message(id, "[]"));
        one.emit("message", message(-1, "chat", "Chat"));
      }),
    );
    expect(await run).toEqual({ receipt: "answered", answer: "[]" });
    const { url, sent, closed } = socket();
    expect(url).toBe(`ws://10.0.0.10:28016/${PASSWORD}`);
    expect(sent).toEqual([
      { Identifier: expect.any(Number), Message: "playerlist", Name: "OpsCrew" },
    ]);
    expect(sent[0]?.Identifier).toBeGreaterThan(0);
    expect(closed).toBe(true);
  });

  it("takes an empty answer as the game's word that the command ran", async () => {
    const { run } = game(opened((one, id) => one.emit("message", message(id, ""))));
    expect(await run).toEqual({ receipt: "acknowledged" });
  });

  it("sends nothing after a refused password", async () => {
    const closing = game((one) => {
      one.emit("open");
      one.emit("close", 1005);
    });
    expect(await closing.run).toEqual({ receipt: "none", code: "login-refused" });
    expect(closing.socket().sent).toEqual([]);
    const refused = game((one) => one.emit("error", new Error("Unexpected server response: 401")));
    expect(await refused.run).toEqual({ receipt: "none", code: "login-refused" });
  });

  it("says when the game isn't there or doesn't answer the login", async () => {
    const gone = game((one) => one.emit("error", new Error("connect ECONNREFUSED")));
    expect(await gone.run).toEqual({ receipt: "none", code: "unreachable" });
    expect(await game(() => {}).run).toEqual({ receipt: "none", code: "login-timeout" });
  });

  it("says that a command without an answer may have run", async () => {
    expect(await game(opened(() => {})).run).toEqual({
      receipt: "unknown",
      code: "timeout-after-send",
    });
    expect(await game(opened((one) => one.emit("close", 1006))).run).toEqual({
      receipt: "unknown",
      code: "closed-after-send",
    });
  });

  it("skips what isn't the game's JSON", async () => {
    const { run } = game(
      opened((one, id) => {
        one.emit("message", Buffer.from("{"));
        one.emit("message", Buffer.from("null"));
        one.emit("message", Buffer.from(JSON.stringify({ Identifier: id, Message: 5 })));
        one.emit("message", message(id, `password ${PASSWORD}`));
      }),
      (text) => text.replaceAll(PASSWORD, "[REDACTED]"),
    );
    expect(await run).toEqual({ receipt: "answered", answer: "password [REDACTED]" });
  });
});
