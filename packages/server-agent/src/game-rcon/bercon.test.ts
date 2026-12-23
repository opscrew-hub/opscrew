import { createSocket, type RemoteInfo } from "node:dgram";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ack,
  ackWith,
  type ClientDatagram,
  datagram,
  loginAccepted,
  loginOtherStatus,
  loginRefused,
  MAX_ANSWER_BYTES,
  oversizedAck,
  part,
  readClientDatagram,
  serverMessage,
  THREE_PARTS,
  threePartAnswer,
  withBadCrc,
  withWrongHeader,
} from "./__fixtures__/bercon/packets";
import {
  type FakeBerconScript,
  FakeBerconServer,
  type FakeOut,
  socketError,
} from "./__fixtures__/fake-bercon";
import { RCON_LIMITS, type RconCheck, type RconStep } from "./adapter";
import { berconAdapter } from "./bercon";
import type { RconResult } from "./receipt";

/** An RCON password as the feature's tests make them: 24 letters and digits. */
const PASSWORD = fakeSecret("generic-password", "bercon-adapter").replace("-", "");
/** The IPv4 loopback address, joined so the source holds no dotted address. */
const LOOPBACK = [127, 0, 0, 1].join(".");
const HOST = "app";
const PORT = 19999;
const { commandTimeoutMs: TIMEOUT, messageWindowMs: WINDOW } = RCON_LIMITS;

const accept = (): FakeOut[] => [{ datagram: loginAccepted() }];
/** Datagrams sent at once, in order. */
const reply = (...datagrams: Uint8Array[]): FakeOut[] => datagrams.map((d) => ({ datagram: d }));
/** A datagram sent `afterMs` after the client's datagram that triggered it. */
const at = (afterMs: number, d: Uint8Array): FakeOut => ({ datagram: d, afterMs });
const go = (): RconCheck => ({ stop: false });
/** Accepts a roster-like message. */
const players = (message: string): boolean => message.startsWith("Players");

/** Runs one session against a fake and checks what every session must do. */
async function run(
  script: FakeBerconScript,
  steps: readonly RconStep[] = [{ command: "#players" }],
  password = PASSWORD,
) {
  const fake = new FakeBerconServer(script);
  const adapter = berconAdapter({ createUdpSocket: fake.createUdpSocket, host: HOST, port: PORT });
  const start = Date.now();
  let resolvedAt = Number.NaN;
  const pending = adapter.runSession(steps, { password }).then((results) => {
    resolvedAt = Date.now();
    return results;
  });
  // Lets every timer the session could wait on fire: the login, then each command and its window.
  await vi.advanceTimersByTimeAsync(TIMEOUT * (steps.length + 1) + WINDOW * steps.length);
  const results = await pending;
  // Nothing the session does after it ends.
  const sent = fake.datagrams.length;
  await vi.advanceTimersByTimeAsync(TIMEOUT * 3);
  expect(fake.datagrams).toHaveLength(sent);
  expect(fake.sendsAfterClose).toBe(0);
  expect(fake.closeCount).toBe(1);
  expect(fake.timeline.at(-1)).toBe("close");
  expect(fake.sockets).toBe(1);
  expect(fake.connections).toEqual([`${HOST}:${PORT}`]);
  // Every datagram passes the fake's own header and CRC check.
  expect(fake.datagrams.filter((d) => !d.valid)).toEqual([]);
  // Never twice: each sequence number once, at most one command per step.
  const seqs = fake.commands.map((d) => d.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
  expect(fake.commands.length).toBeLessThanOrEqual(steps.length);
  expect(fake.logins.length).toBeLessThanOrEqual(3);
  expect(results).toHaveLength(steps.length);
  expect(JSON.stringify(results)).not.toContain(password);
  return { fake, results, elapsed: resolvedAt - start, start };
}

describe("berconAdapter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names its protocol and version", () => {
    const adapter = berconAdapter({ createUdpSocket: createSocket, host: HOST, port: PORT });
    expect(adapter.protocol).toBe("bercon");
    expect(adapter.version).toBe(1);
  });

  describe("the header and its CRC32", () => {
    it("every datagram of a whole session passes the fake's independent check", async () => {
      const { fake, results } = await run(
        {
          login: accept,
          command: (d) =>
            d.seq === 0
              ? reply(serverMessage(7, "a console line"), ackWith(0, "first"))
              : reply(ack(1)),
        },
        [{ command: "#players", check: go }, { command: "#kick 17" }],
      );
      expect(fake.timeline).toEqual([
        "login",
        "command 0",
        "message-ack 7",
        "command 1",
        "logout 2",
        "close",
      ]);
      expect(results).toEqual([
        { receipt: "answered", answer: "first" },
        { receipt: "acknowledged" },
      ]);
    });

    it("a login is 'B', 'E', the CRC32, 0xFF, 0x00 and the password", async () => {
      const { fake } = await run({ login: () => reply(loginRefused()) });
      expect(Buffer.from(fake.logins[0]?.bytes ?? []).toString("hex")).toBe(
        Buffer.from(datagram(0x00, PASSWORD)).toString("hex"),
      );
    });

    it("a command is 0x01, its sequence number from 0, and the command", async () => {
      const { fake } = await run({ login: accept, command: () => reply(ack(0)) });
      expect(Buffer.from(fake.commands[0]?.bytes ?? []).toString("hex")).toBe(
        Buffer.from(datagram(0x01, 0, "#players")).toString("hex"),
      );
    });
  });

  describe("login", () => {
    it("accepted: the command follows", async () => {
      const { fake, results } = await run({
        login: accept,
        command: () => reply(ackWith(0, "roster")),
      });
      expect(fake.logins).toHaveLength(1);
      expect(fake.commands.map((d) => d.body)).toEqual(["#players"]);
      expect(results).toEqual([{ receipt: "answered", answer: "roster" }]);
    });

    it("refused: none, login-refused, one login and no command", async () => {
      const { fake, results } = await run({ login: () => reply(loginRefused()) });
      expect(results).toEqual([{ receipt: "none", code: "login-refused" }]);
      expect(fake.logins).toHaveLength(1);
      expect(fake.commands).toEqual([]);
    });

    it("no answer: none, login-timeout, after three login datagrams within 5 seconds", async () => {
      const { fake, results, elapsed, start } = await run({ login: () => [] });
      expect(results).toEqual([{ receipt: "none", code: "login-timeout" }]);
      expect(fake.logins).toHaveLength(3);
      const times = fake.logins.map((d) => d.at - start);
      expect(times[0]).toBe(0);
      expect([...times].sort((a, b) => a - b)).toEqual(times);
      expect(new Set(times).size).toBe(3);
      expect(times.every((t) => t < TIMEOUT)).toBe(true);
      expect(elapsed).toBe(TIMEOUT);
      expect(fake.commands).toEqual([]);
    });

    it("a lost answer: the resent login is accepted and the session goes on", async () => {
      const { fake, results } = await run({
        login: (_, index) => (index === 0 ? [] : accept()),
        command: () => reply(ackWith(0, "roster")),
      });
      expect(fake.logins).toHaveLength(2);
      expect(results).toEqual([{ receipt: "answered", answer: "roster" }]);
    });

    it("a refusal to a resent login stops the resends", async () => {
      const { fake, results } = await run({
        login: (_, index) => (index === 1 ? reply(loginRefused()) : []),
      });
      expect(results).toEqual([{ receipt: "none", code: "login-refused" }]);
      expect(fake.logins).toHaveLength(2);
    });

    it("an answer to both the login and its resend logs in once", async () => {
      const { fake, results } = await run({
        login: () => [at(1_700, loginAccepted())],
        command: () => reply(ack(0)),
      });
      expect(fake.logins).toHaveLength(2);
      expect(fake.commands).toHaveLength(1);
      expect(results).toEqual([{ receipt: "acknowledged" }]);
    });

    it("a login answer with another status is dropped: none, malformed", async () => {
      const { fake, results } = await run({ login: () => reply(loginOtherStatus()) });
      expect(results).toEqual([{ receipt: "none", code: "malformed" }]);
      expect(fake.logins).toHaveLength(3);
      expect(fake.commands).toEqual([]);
    });

    it("a connect that fails: none, unreachable, nothing sent", async () => {
      const { fake, results } = await run({ connect: "refuse" });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
      expect(fake.datagrams).toEqual([]);
    });

    it("a connect that never completes: none, unreachable, after 5 seconds", async () => {
      const { fake, results, elapsed } = await run({ connect: "hang" });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
      expect(fake.datagrams).toEqual([]);
      expect(elapsed).toBe(TIMEOUT);
    });

    it("a socket error during the login: none, unreachable", async () => {
      const { fake, results } = await run({ login: () => [{ error: socketError() }] });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
      expect(fake.logins).toHaveLength(1);
      expect(fake.commands).toEqual([]);
    });

    it("a login the socket fails to send: none, unreachable", async () => {
      const { fake, results } = await run({
        sendError: (d) => (d.kind === "login" ? socketError("send EHOSTUNREACH") : undefined),
      });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
      expect(fake.logins).toHaveLength(1);
    });

    it("no logout without an accepted login", async () => {
      for (const script of [{ login: () => reply(loginRefused()) }, { login: () => [] }]) {
        const { fake } = await run(script);
        expect(fake.logouts).toEqual([]);
      }
    });
  });

  describe("one command datagram per step, whatever is lost, delayed or corrupted", () => {
    const cases: [string, FakeBerconScript["command"]][] = [
      ["no acknowledgement", () => []],
      ["the acknowledgement after the deadline", () => [at(TIMEOUT + 1, ack(0))]],
      ["the acknowledgement with a bad CRC", () => reply(withBadCrc(ackWith(0, "x")))],
      ["the acknowledgement with a wrong header", () => reply(withWrongHeader(ack(0)))],
      ["an acknowledgement of another sequence number", () => reply(ack(5))],
      ["an oversized acknowledgement", () => reply(oversizedAck(0))],
      ["a split answer with a part missing", () => reply(...threePartAnswer(0).slice(0, 2))],
      [
        "a part after the deadline",
        () => [...reply(part(0, 2, 0, "a")), at(TIMEOUT + 1, part(0, 2, 1, "b"))],
      ],
      ["a socket error", () => [{ error: socketError() }]],
      [
        "one server message, five times",
        () => Array.from({ length: 5 }, (_, i) => at(i * 900, serverMessage(3, "m"))),
      ],
      ["an empty acknowledgement", () => reply(ack(0))],
      ["a body", () => reply(ackWith(0, "x"))],
    ];

    it.each(cases)("%s", async (_, command) => {
      const { fake } = await run({ login: accept, command });
      expect(fake.commands).toHaveLength(1);
    });

    it("a command the socket reports it failed to send", async () => {
      const { fake, results } = await run({
        login: accept,
        sendError: (d) => (d.kind === "command" ? socketError("send ENOBUFS") : undefined),
      });
      expect(fake.commands).toHaveLength(1);
      expect(results).toEqual([{ receipt: "unknown", code: "closed-after-send" }]);
    });

    it("each step of a session once, whatever the first one got", async () => {
      const { fake } = await run(
        {
          login: accept,
          command: (d) => (d.seq === 0 ? [at(TIMEOUT - 1, ackWith(0, "slow"))] : []),
        },
        [{ command: "#players", check: go }, { command: "#kick 17" }],
      );
      expect(fake.commands.map((d) => [d.seq, d.body])).toEqual([
        [0, "#players"],
        [1, "#kick 17"],
      ]);
    });
  });

  describe("answers", () => {
    it("a body in the acknowledgement: answered", async () => {
      const { results } = await run({
        login: accept,
        command: () => reply(ackWith(0, "3 players")),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "3 players" }]);
    });

    it("an empty acknowledgement for a step that reads no messages: acknowledged at once", async () => {
      const { results, elapsed } = await run({ login: accept, command: () => reply(ack(0)) });
      expect(results).toEqual([{ receipt: "acknowledged" }]);
      expect(elapsed).toBeLessThan(WINDOW);
    });

    it("a three-part answer: joined in order", async () => {
      const { results } = await run({ login: accept, command: () => reply(...threePartAnswer(0)) });
      expect(results).toEqual([{ receipt: "answered", answer: THREE_PARTS.join("") }]);
    });

    it("parts out of order, and one twice: joined in index order", async () => {
      const [first, second, third] = threePartAnswer(0) as [Uint8Array, Uint8Array, Uint8Array];
      const { results } = await run({
        login: accept,
        command: () => reply(third, first, first, second),
      });
      expect(results).toEqual([{ receipt: "answered", answer: THREE_PARTS.join("") }]);
    });

    it("sixteen parts: joined", async () => {
      const parts = Array.from({ length: 16 }, (_, i) => part(0, 16, i, `${i},`));
      const { results } = await run({ login: accept, command: () => reply(...parts.reverse()) });
      expect(results[0]?.answer).toBe(Array.from({ length: 16 }, (_, i) => `${i},`).join(""));
    });

    it("an answer split into more than sixteen parts: acknowledged, never read", async () => {
      const parts = Array.from({ length: 17 }, (_, i) => part(0, 17, i, `${i},`));
      const { results } = await run({ login: accept, command: () => reply(...parts) });
      expect(results).toEqual([{ receipt: "acknowledged" }]);
    });

    it("a part missing at the deadline: acknowledged with no answer text, at 5 seconds", async () => {
      const [first, , third] = threePartAnswer(0);
      const { results, elapsed } = await run({
        login: accept,
        command: () => reply(first as Uint8Array, third as Uint8Array),
      });
      expect(results).toEqual([{ receipt: "acknowledged" }]);
      expect(elapsed).toBe(TIMEOUT);
    });

    it("a part whose count differs from the first part's is dropped", async () => {
      const { results } = await run({
        login: accept,
        command: () => reply(part(0, 2, 0, "one, "), part(0, 3, 1, "wrong"), part(0, 2, 1, "two")),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "one, two" }]);
    });

    it("a part whose index is past its count is dropped", async () => {
      const { results } = await run({
        login: accept,
        command: () => reply(part(0, 2, 2, "wrong"), part(0, 2, 0, "one, "), part(0, 2, 1, "two")),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "one, two" }]);
    });

    it("an answer of exactly 16 KiB: answered", async () => {
      const body = "a".repeat(MAX_ANSWER_BYTES);
      const { results } = await run({ login: accept, command: () => reply(ackWith(0, body)) });
      expect(results).toEqual([{ receipt: "answered", answer: body }]);
    });

    it("parts that join to more than 16 KiB: acknowledged, never read", async () => {
      const half = "a".repeat(MAX_ANSWER_BYTES / 2);
      const { results } = await run({
        login: accept,
        command: () => reply(part(0, 3, 0, half), part(0, 3, 1, half), part(0, 3, 2, "a")),
      });
      expect(results).toEqual([{ receipt: "acknowledged" }]);
    });

    it("text in UTF-8, joined before it is read", async () => {
      const text = Buffer.from("Spieler: Jörg", "utf8");
      const cut = text.indexOf(0xc3) + 1;
      const { results } = await run({
        login: accept,
        command: () =>
          reply(
            datagram(0x01, 0, 0x00, 2, 0, text.subarray(0, cut)),
            datagram(0x01, 0, 0x00, 2, 1, text.subarray(cut)),
          ),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "Spieler: Jörg" }]);
    });
  });

  describe("server messages", () => {
    it("each one is acknowledged with its sequence number, before, inside and after the window", async () => {
      const { fake, results } = await run(
        {
          login: accept,
          command: (d) =>
            d.seq === 0
              ? [
                  at(0, serverMessage(0, "before the acknowledgement")),
                  at(10, ack(0)),
                  at(1_000, serverMessage(1, "inside the window")),
                  at(WINDOW + 500, serverMessage(2, "after the window")),
                ]
              : [at(1_000, ack(1))],
        },
        [{ command: "#players", match: () => false, check: go }, { command: "#kick 17" }],
      );
      expect(fake.messageAcks).toEqual([0, 1, 2]);
      expect(fake.timeline).toEqual([
        "login",
        "command 0",
        "message-ack 0",
        "message-ack 1",
        "command 1",
        "message-ack 2",
        "logout 2",
        "close",
      ]);
      expect(results).toEqual([{ receipt: "acknowledged" }, { receipt: "acknowledged" }]);
    });

    it("a matching message within 2 seconds of the acknowledgement is the answer", async () => {
      const { results, elapsed } = await run(
        {
          login: accept,
          command: () => [
            at(0, ack(0)),
            at(500, serverMessage(4, "a console line")),
            at(1_500, serverMessage(5, "Players on server: 0")),
          ],
        },
        [{ command: "#players", match: players }],
      );
      expect(results).toEqual([{ receipt: "answered", answer: "Players on server: 0" }]);
      expect(elapsed).toBe(1_500);
    });

    it("a message the step's match refuses is not the answer: acknowledged after the window", async () => {
      const { fake, results, elapsed } = await run(
        {
          login: accept,
          command: () => [at(0, ack(0)), at(500, serverMessage(4, "a console line"))],
        },
        [{ command: "#players", match: players }],
      );
      expect(results).toEqual([{ receipt: "acknowledged" }]);
      expect(elapsed).toBe(WINDOW);
      expect(fake.messageAcks).toEqual([4]);
    });

    it("a matching message after the window is not the answer", async () => {
      const { results } = await run(
        {
          login: accept,
          command: () => [at(0, ack(0)), at(WINDOW + 1, serverMessage(4, "Players: late"))],
        },
        [{ command: "#players", match: players }],
      );
      expect(results).toEqual([{ receipt: "acknowledged" }]);
    });

    it("a matching message before the acknowledgement is not the answer", async () => {
      const { fake, results } = await run(
        {
          login: accept,
          command: () => [at(0, serverMessage(4, "Players: early")), at(100, ack(0))],
        },
        [{ command: "#players", match: players }],
      );
      expect(results).toEqual([{ receipt: "acknowledged" }]);
      expect(fake.messageAcks).toEqual([4]);
    });

    it("a repeat of an earlier message is acknowledged again, and never the answer", async () => {
      const early = serverMessage(4, "Players: early");
      const { fake, results } = await run(
        { login: accept, command: () => [at(0, early), at(100, ack(0)), at(600, early)] },
        [{ command: "#players", match: players }],
      );
      expect(results).toEqual([{ receipt: "acknowledged" }]);
      expect(fake.messageAcks).toEqual([4, 4]);
    });

    it("a step without match takes no message as its answer", async () => {
      const { results } = await run({
        login: accept,
        command: () => reply(ack(0), serverMessage(4, "Players on server: 0")),
      });
      expect(results).toEqual([{ receipt: "acknowledged" }]);
    });

    it("a body in the acknowledgement is the answer, with no window", async () => {
      const { results, elapsed } = await run(
        {
          login: accept,
          command: () => [at(0, ackWith(0, "the body")), at(100, serverMessage(4, "Players: 1"))],
        },
        [{ command: "#players", match: players }],
      );
      expect(results).toEqual([{ receipt: "answered", answer: "the body" }]);
      expect(elapsed).toBe(0);
    });

    it("a message that fails the header check is not acknowledged", async () => {
      const { fake } = await run({
        login: accept,
        command: () => reply(withBadCrc(serverMessage(4, "x")), ack(0)),
      });
      expect(fake.messageAcks).toEqual([]);
    });
  });

  describe("refused packets are dropped, never read as the answer", () => {
    /** The header and a type, with no sequence number. */
    const short = datagram(0x01);
    const cases: [string, Uint8Array, RconResult][] = [
      ["a bad CRC", withBadCrc(ackWith(0, "x")), { receipt: "unknown", code: "malformed" }],
      ["a wrong 'E'", withWrongHeader(ackWith(0, "x")), { receipt: "unknown", code: "malformed" }],
      [
        "a wrong 0xFF",
        withWrongHeader(ackWith(0, "x"), "FF"),
        { receipt: "unknown", code: "malformed" },
      ],
      ["a datagram too short", short, { receipt: "unknown", code: "malformed" }],
      ["an unknown type", datagram(0x05, 0, "x"), { receipt: "unknown", code: "malformed" }],
      [
        "another sequence number",
        ackWith(1, "x"),
        { receipt: "unknown", code: "timeout-after-send" },
      ],
      ["an oversized datagram", oversizedAck(0), { receipt: "unknown", code: "oversized" }],
    ];

    it.each(cases)("%s, then silence", async (_, bad, expected) => {
      const { results } = await run({ login: accept, command: () => reply(bad) });
      expect(results).toEqual([expected]);
    });

    it.each(cases)("%s, then the real acknowledgement", async (_, bad) => {
      const { results } = await run({
        login: accept,
        command: () => reply(bad, ackWith(0, "real")),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "real" }]);
    });

    it("a corrupted login answer is never read as a login", async () => {
      const { fake, results } = await run({
        login: () => reply(withBadCrc(loginAccepted())),
      });
      expect(results).toEqual([{ receipt: "none", code: "malformed" }]);
      expect(fake.commands).toEqual([]);
    });
  });

  describe("the end: @logout after the last step, then the socket closes", () => {
    it("on success", async () => {
      const { fake } = await run({ login: accept, command: () => reply(ack(0)) });
      expect(fake.timeline).toEqual(["login", "command 0", "logout 1", "close"]);
      expect(fake.logouts[0]?.body).toBe("@logout");
    });

    it("after a command with no answer", async () => {
      const { fake } = await run({ login: accept, command: () => [] });
      expect(fake.timeline).toEqual(["login", "command 0", "logout 1", "close"]);
    });

    it("after a socket error", async () => {
      const { fake } = await run({ login: accept, command: () => [{ error: socketError() }] });
      expect(fake.timeline).toEqual(["login", "command 0", "logout 1", "close"]);
    });

    it("after a step's check stops the session", async () => {
      const { fake } = await run({ login: accept, command: () => reply(ackWith(0, "roster")) }, [
        { command: "#players", check: () => ({ stop: true, code: "player-gone" }) },
        { command: "#kick 17" },
      ]);
      expect(fake.timeline).toEqual(["login", "command 0", "logout 1", "close"]);
    });

    it("even when the logout fails to send", async () => {
      const { fake, results } = await run({
        login: accept,
        command: () => reply(ackWith(0, "ok")),
        sendError: (d) => (d.kind === "logout" ? socketError("send ENOBUFS") : undefined),
      });
      expect(fake.timeline.slice(-2)).toEqual(["logout 1", "close"]);
      expect(results).toEqual([{ receipt: "answered", answer: "ok" }]);
    });

    it("within a second even when the logout's send never calls back", async () => {
      const { fake, results, elapsed } = await run({
        login: accept,
        command: () => reply(ackWith(0, "first")),
        logoutHangs: true,
      });
      expect(fake.timeline).toEqual(["login", "command 0", "logout 1", "close"]);
      expect(results).toEqual([{ receipt: "answered", answer: "first" }]);
      expect(elapsed).toBe(1_000);
    });

    it("only the socket closes after a refused login, with no logout", async () => {
      const { fake } = await run({ login: () => reply(loginRefused()) });
      expect(fake.timeline).toEqual(["login", "close"]);
    });
  });

  describe("no answer after the command", () => {
    it("unknown, timeout-after-send, at 5 seconds, and nothing is sent again", async () => {
      const { fake, results, elapsed } = await run({ login: accept, command: () => [] });
      expect(results).toEqual([{ receipt: "unknown", code: "timeout-after-send" }]);
      expect(elapsed).toBe(TIMEOUT);
      expect(fake.commands).toHaveLength(1);
      expect(fake.logins).toHaveLength(1);
    });

    it("a late acknowledgement changes nothing", async () => {
      const { fake, results } = await run({
        login: accept,
        command: () => [at(TIMEOUT + 10, ackWith(0, "late"))],
      });
      expect(results).toEqual([{ receipt: "unknown", code: "timeout-after-send" }]);
      expect(fake.commands).toHaveLength(1);
    });

    it("a socket error after the command: unknown, closed-after-send", async () => {
      const { results } = await run({ login: accept, command: () => [{ error: socketError() }] });
      expect(results).toEqual([{ receipt: "unknown", code: "closed-after-send" }]);
    });

    it("a socket error after a part came: acknowledged", async () => {
      const { results } = await run({
        login: accept,
        command: () => [...reply(part(0, 2, 0, "a")), { error: socketError(), afterMs: 10 }],
      });
      expect(results).toEqual([{ receipt: "acknowledged" }]);
    });
  });

  describe("sessions", () => {
    it("runs the second step only when the first step's check continues", async () => {
      const seen: RconResult[] = [];
      const { fake, results } = await run(
        {
          login: accept,
          command: (d) => reply(ackWith(d.seq ?? 0, `answer to ${d.body}`)),
        },
        [
          {
            command: "#players",
            check: (result) => {
              seen.push(result);
              return { stop: false };
            },
          },
          { command: "#kick 17" },
        ],
      );
      expect(seen).toEqual([{ receipt: "answered", answer: "answer to #players" }]);
      expect(fake.commands.map((d) => [d.seq, d.body])).toEqual([
        [0, "#players"],
        [1, "#kick 17"],
      ]);
      expect(results).toEqual([
        { receipt: "answered", answer: "answer to #players" },
        { receipt: "answered", answer: "answer to #kick 17" },
      ]);
    });

    it("a stop ends the session with the step's code and sends no other command", async () => {
      const { fake, results } = await run(
        { login: accept, command: () => reply(ackWith(0, "roster")) },
        [
          { command: "#players", check: () => ({ stop: true, code: "player-gone" }) },
          { command: "#kick 17" },
        ],
      );
      expect(results).toEqual([
        { receipt: "answered", answer: "roster" },
        { receipt: "none", code: "player-gone" },
      ]);
      expect(fake.commands).toHaveLength(1);
    });

    it("a read that fails gives none to the steps after it, and no check", async () => {
      const check = vi.fn(go);
      const { fake, results } = await run({ login: accept, command: () => [] }, [
        { command: "#players", check },
        { command: "#kick 17" },
      ]);
      expect(check).not.toHaveBeenCalled();
      expect(results).toEqual([
        { receipt: "unknown", code: "timeout-after-send" },
        { receipt: "none", code: "timeout-after-send" },
      ]);
      expect(fake.commands).toHaveLength(1);
    });

    it("a refused login gives none to every step", async () => {
      const { results } = await run({ login: () => reply(loginRefused()) }, [
        { command: "#players" },
        { command: "#kick 17" },
      ]);
      expect(results).toEqual([
        { receipt: "none", code: "login-refused" },
        { receipt: "none", code: "login-refused" },
      ]);
    });

    it("a late part of the first answer is not the second step's answer", async () => {
      const { results } = await run(
        {
          login: accept,
          command: (d) =>
            d.seq === 0
              ? [...reply(ackWith(0, "first")), at(10, part(0, 2, 1, "stray"))]
              : [at(20, ack(1))],
        },
        [{ command: "#players", check: go }, { command: "#kick 17" }],
      );
      expect(results).toEqual([
        { receipt: "answered", answer: "first" },
        { receipt: "acknowledged" },
      ]);
    });

    it("four steps, with sequence numbers 0 to 3 and the logout's 4", async () => {
      const { fake, results } = await run(
        { login: accept, command: (d) => reply(ack(d.seq ?? 0)) },
        [
          { command: "a", check: go },
          { command: "b", check: go },
          { command: "c", check: go },
          { command: "d" },
        ],
      );
      expect(fake.commands.map((d) => d.seq)).toEqual([0, 1, 2, 3]);
      expect(fake.logouts.map((d) => d.seq)).toEqual([4]);
      expect(results.map((result) => result.receipt)).toEqual(Array(4).fill("acknowledged"));
    });

    it("refuses more than four steps, or none, before it makes a socket", async () => {
      const fake = new FakeBerconServer({ login: accept });
      const adapter = berconAdapter({
        createUdpSocket: fake.createUdpSocket,
        host: HOST,
        port: PORT,
      });
      const five = Array.from({ length: 5 }, () => ({ command: "status" }));
      await expect(adapter.runSession(five, { password: PASSWORD })).rejects.toThrow(
        /one to 4 commands/,
      );
      await expect(adapter.runSession([], { password: PASSWORD })).rejects.toThrow(
        /one to 4 commands/,
      );
      expect(fake.sockets).toBe(0);
    });
  });

  describe("the password", () => {
    it("is in login datagrams only", async () => {
      const { fake } = await run({
        login: (_, index) => (index === 0 ? [] : accept()),
        command: () => reply(ackWith(0, "x")),
      });
      const holding = fake.datagrams.filter((d) => Buffer.from(d.bytes).includes(PASSWORD));
      expect(holding.map((d) => d.kind)).toEqual(["login", "login"]);
    });

    it("never reaches a result, even from a socket error that names it", async () => {
      const { results } = await run({ login: () => [{ error: socketError(`bad ${PASSWORD}`) }] });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
    });

    it("is not in a thrown error's text", async () => {
      const fake = new FakeBerconServer({});
      const adapter = berconAdapter({
        createUdpSocket: fake.createUdpSocket,
        host: HOST,
        port: PORT,
      });
      const error = await adapter.runSession([], { password: PASSWORD }).catch((e: Error) => e);
      expect(String(error)).not.toContain(PASSWORD);
    });

    it("a transport that throws while making the socket gives none, unreachable, without its text", async () => {
      const adapter = berconAdapter({
        createUdpSocket: () => {
          throw new Error(`bad ${PASSWORD}`);
        },
        host: HOST,
        port: PORT,
      });
      const results = await adapter.runSession([{ command: "status" }], { password: PASSWORD });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
    });
  });

  it("works over Node's own dgram against a loopback server in this process", async () => {
    vi.useRealTimers();
    const server = createSocket("udp4");
    const seen: ClientDatagram[] = [];
    server.on("message", (message: Buffer, from: RemoteInfo) => {
      const d = readClientDatagram(message);
      seen.push(d);
      const send = (bytes: Uint8Array) => server.send(bytes, from.port, from.address);
      if (d.kind === "login") send(loginAccepted());
      if (d.kind === "command") {
        send(serverMessage(0, "a console line"));
        send(ackWith(d.seq ?? 0, `got ${d.body}`));
      }
    });
    await new Promise<void>((resolve) => server.bind(0, LOOPBACK, resolve));
    try {
      const adapter = berconAdapter({
        createUdpSocket: createSocket,
        host: LOOPBACK,
        port: server.address().port,
      });
      const results = await adapter.runSession([{ command: "#players" }], { password: PASSWORD });
      expect(results).toEqual([{ receipt: "answered", answer: "got #players" }]);
      // The logout leaves after the answer: wait until the server has it.
      await vi.waitFor(() => expect(seen.at(-1)?.kind).toBe("logout"));
      expect(seen.map((d) => d.kind)).toEqual(["login", "command", "message-ack", "logout"]);
      expect(seen.every((d) => d.valid)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
