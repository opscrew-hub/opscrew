import { createServer, connect as netConnect, type Server } from "node:net";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectionRefused,
  type FakeOut,
  type FakeSourceScript,
  FakeSourceServer,
  split,
} from "./__fixtures__/fake-source";
import {
  fromHex,
  LEGACY_ANSWER,
  LEGACY_COMMAND,
  LEGACY_PASSWORD,
  LEGACY_SERVER_ANSWER,
  LEGACY_SERVER_LOGIN,
  legacyClientBytes,
} from "./__fixtures__/source/legacy-capture";
import {
  answer,
  bodyOf,
  concat,
  emptyAnswer,
  FIRST_COMMAND_ID,
  loginAccepted,
  loginOtherId,
  loginRefused,
  MAX_ANSWER_BYTES,
  over4KiB,
  oversized,
  SIZE_BYTE_0X16_COMMAND,
  sourcePacket,
  truncated,
  undersized,
  valveEndProbe,
  withoutNuls,
} from "./__fixtures__/source/packets";
import { RCON_LIMITS, type RconCheck, type RconStep } from "./adapter";
import type { RconResult } from "./receipt";
import { sourceAdapter } from "./source";

const PASSWORD = fakeSecret("generic-password", "rcon-adapter");
/** The IPv4 loopback address, joined so the source holds no dotted address. */
const LOOPBACK = [127, 0, 0, 1].join(".");
const HOST = "app";
const PORT = 27015;
const SECOND_ID = FIRST_COMMAND_ID + 1;
/** An id no step uses. */
const OTHER_ID = 99;

const accept = (): FakeOut[] => [{ bytes: loginAccepted() }];
const reply = (bytes: Uint8Array, afterMs?: number): FakeOut[] => [{ bytes, afterMs }];

/** Runs one session against a fake with the given script and returns the fake and the results. */
async function run(
  script: FakeSourceScript,
  steps: readonly RconStep[] = [{ command: "status" }],
  password = PASSWORD,
) {
  const fake = new FakeSourceServer(script);
  const adapter = sourceAdapter({ connectTcp: fake.connectTcp, host: HOST, port: PORT });
  const pending = adapter.runSession(steps, { password });
  // Lets every timer the session could wait on fire.
  await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs * (steps.length + 1));
  const results = await pending;
  // Nothing the session does after it ends.
  await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs * 2);
  expect(fake.writesAfterEnd).toBe(0);
  expect(fake.destroyed).toBe(true);
  expect(fake.connections).toEqual([`${HOST}:${PORT}`]);
  expect(JSON.stringify(results)).not.toContain(password);
  return { fake, results };
}

describe("sourceAdapter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names its protocol and version", () => {
    const adapter = sourceAdapter({ connectTcp: netConnect, host: HOST, port: PORT });
    expect(adapter.protocol).toBe("source");
    expect(adapter.version).toBe(1);
  });

  describe("the same protocol as today", () => {
    it("writes the bytes today's rconCommand wrote for a login, a command and its first answer", async () => {
      const password = fakeSecret(LEGACY_PASSWORD.kind, LEGACY_PASSWORD.seed);
      const { fake, results } = await run(
        {
          login: () => reply(fromHex(LEGACY_SERVER_LOGIN)),
          command: () => reply(fromHex(LEGACY_SERVER_ANSWER)),
        },
        [{ command: LEGACY_COMMAND }],
        password,
      );
      expect(Buffer.from(fake.wire).toString("hex")).toBe(
        Buffer.from(legacyClientBytes(password)).toString("hex"),
      );
      // Two writes, as the captured client made: the login, then the command.
      expect(fake.written).toHaveLength(2);
      expect(results).toEqual([{ receipt: "answered", answer: LEGACY_ANSWER }]);
    });

    it("takes only the first answer packet of a split answer when multiPacket is not set", async () => {
      const { results } = await run({
        login: accept,
        command: (packet) =>
          reply(concat(answer(packet.id, "part one"), answer(packet.id, "part two"))),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "part one" }]);
    });

    describe("multi-packet joining and Garry's Mod padding (T9124)", () => {
      const endsWithEnd = (text: string) => /(?:^|\n)#end\r?\n?$/.test(text);

      it("joins packets with a dialect end marker (cut inside a row, at a row's end, and mid-UTF-8)", async () => {
        const rowA = '# 0 "Alice_λ" [U:1:123] 05:10 40 0 active 25000 198.51.100.1:28960\n';
        const rowB = '# 1 "Bob" [U:1:456] 01:02 25 0 active 25000 203.0.113.2:28960\n#end\n';
        const full = rowA + rowB;

        // Cut inside a row (mid-uniqueid).
        const midCut = full.indexOf("123");
        const inside = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, full.slice(0, midCut)) },
              { bytes: answer(p.id, full.slice(midCut)), afterMs: 50 },
            ],
          },
          [{ command: "status", multiPacket: true, complete: endsWithEnd }],
        );
        expect(inside.fake.commands).toBe(1);
        expect(inside.fake.probes).toBe(0);
        expect(inside.results).toEqual([{ receipt: "answered", answer: full }]);

        // Cut cleanly at a row's end.
        const atEnd = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, rowA) },
              { bytes: answer(p.id, rowB), afterMs: 50 },
            ],
          },
          [{ command: "status", multiPacket: true, complete: endsWithEnd }],
        );
        expect(atEnd.fake.commands).toBe(1);
        expect(atEnd.results).toEqual([{ receipt: "answered", answer: full }]);

        // Cut in the middle of a multi-byte UTF-8 character (`λ` is 0xCE 0xBB).
        const raw = Buffer.from(full, "utf8");
        const lambdaPos = raw.indexOf(0xce);
        const splitUtf8 = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: sourcePacket(p.id, 0, raw.subarray(0, lambdaPos + 1)) },
              { bytes: sourcePacket(p.id, 0, raw.subarray(lambdaPos + 1)), afterMs: 25 },
            ],
          },
          [{ command: "status", multiPacket: true, complete: endsWithEnd }],
        );
        expect(splitUtf8.results).toEqual([{ receipt: "answered", answer: full }]);
      });

      it("joins packets with a Valve SERVERDATA_RESPONSE_VALUE follow-up probe, skipping unsolicited packets and never sending a second command", async () => {
        const part1 = '# 2 "Alice" [U:1:100] 01:02 40 0 active 198.51.100.1:27005\n';
        const part2 = '# 3 "Bob" [U:1:200] 00:45 30 0 active 203.0.113.2:27005\n';
        const { fake, results } = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, part1) },
              { bytes: concat(answer(0, "chat log"), sourcePacket(p.id, 2, "noise")), afterMs: 10 },
              { bytes: answer(OTHER_ID, "stale"), afterMs: 15 },
              { bytes: answer(p.id, part2), afterMs: 25 },
            ],
            probe: (p) => [{ bytes: valveEndProbe(p.id), afterMs: 50 }],
          },
          [{ command: "status", multiPacket: true, endProbe: "response-value" }],
        );
        expect(fake.commands).toBe(1);
        expect(fake.probes).toBe(1);
        expect(fake.packets.map((p) => [p.type, p.body])).toEqual([
          [3, PASSWORD],
          [2, "status"],
          [0, ""],
        ]);
        expect(results).toEqual([{ receipt: "answered", answer: part1 + part2 }]);
      });

      it("handles single empty mirror reply and empty command output with endProbe", async () => {
        const { fake, results } = await run(
          {
            login: accept,
            command: () => [],
            probe: (p) => reply(emptyAnswer(p.id), 20),
          },
          [{ command: "listid", multiPacket: true, endProbe: "response-value" }],
        );
        expect(fake.commands).toBe(1);
        expect(fake.probes).toBe(1);
        expect(results).toEqual([{ receipt: "acknowledged" }]);
      });

      it("ignores Valve's trailing 00 01 00 00 mirror packet during the next step of a session", async () => {
        const { fake, results } = await run(
          {
            login: accept,
            command: (p, index) =>
              index === 0
                ? [{ bytes: answer(p.id, "part1-") }, { bytes: answer(p.id, "part2"), afterMs: 10 }]
                : reply(answer(p.id, "kicked"), 20),
            probe: (p) => [{ bytes: valveEndProbe(p.id), afterMs: 20 }],
          },
          [
            {
              command: "status",
              multiPacket: true,
              endProbe: "response-value",
              check: () => ({ stop: false }),
            },
            { command: "kickid 2 Kicked" },
          ],
        );
        expect(fake.commands).toBe(2);
        expect(fake.probes).toBe(1);
        expect(results).toEqual([
          { receipt: "answered", answer: "part1-part2" },
          { receipt: "answered", answer: "kicked" },
        ]);
      });

      it("joins free-form quiet-window replies across a 300 ms pause and waits when half a packet is buffered", async () => {
        // 300 ms pause between packets is below the 400 ms quiet window, so both packets join.
        const paused = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, "line one\n") },
              { bytes: answer(p.id, "line two\n"), afterMs: 300 },
            ],
          },
          [{ command: "status", multiPacket: true, endProbe: "quiet-window" }],
        );
        expect(paused.fake.commands).toBe(1);
        expect(paused.results).toEqual([{ receipt: "answered", answer: "line one\nline two\n" }]);

        // Packet 2 starts arriving at 250 ms (half in `buffer` when the 400 ms quiet timer fires)
        // and finishes at 500 ms: the quiet timer waits instead of cutting early.
        const pkt2 = answer(FIRST_COMMAND_ID, "second half");
        const mid = Math.floor(pkt2.length / 2);
        const halfBuffered = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, "first ") },
              { bytes: pkt2.subarray(0, mid), afterMs: 250 },
              { bytes: pkt2.subarray(mid), afterMs: 500 },
            ],
          },
          [{ command: "status", multiPacket: true, endProbe: "quiet-window" }],
        );
        expect(halfBuffered.fake.commands).toBe(1);
        expect(halfBuffered.results).toEqual([
          { receipt: "answered", answer: "first second half" },
        ]);

        // A half-packet that never finishes hits the step deadline and fails closed as malformed.
        const stuckHalf = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, "first ") },
              { bytes: pkt2.subarray(0, mid), afterMs: 250 },
            ],
          },
          [{ command: "status", multiPacket: true, endProbe: "quiet-window" }],
        );
        expect(stuckHalf.results).toEqual([{ receipt: "unknown", code: "malformed" }]);
      });

      it("fails closed as ambiguous without a proven end (missing proof, timeout, close, or unexpected probe reply)", async () => {
        // Neither `complete` nor `endProbe`: refuses before sending any command.
        const unconfigured = await run({ login: accept }, [
          { command: "status", multiPacket: true },
          { command: "kickid 2 Kicked" },
        ]);
        expect(unconfigured.fake.commands).toBe(0);
        expect(unconfigured.results).toEqual([
          { receipt: "none", code: "ambiguous" },
          { receipt: "none", code: "ambiguous" },
        ]);

        // Dialect marker never arrives before timeout -> ambiguous; next step never runs.
        const markerTimeout = await run(
          {
            login: accept,
            command: (p) => reply(answer(p.id, '# 0 "Alice" ... (missing end)\n')),
          },
          [
            {
              command: "status",
              multiPacket: true,
              complete: endsWithEnd,
              check: () => ({ stop: false }),
            },
            { command: "kickid 0 Kicked" },
          ],
        );
        expect(markerTimeout.fake.commands).toBe(1);
        expect(markerTimeout.results).toEqual([
          { receipt: "unknown", code: "ambiguous" },
          { receipt: "none", code: "ambiguous" },
        ]);

        // Socket closes after partial packets without end marker -> ambiguous.
        const markerClose = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, '# 0 "Alice"\n') },
              { close: true, afterMs: 20 },
            ],
          },
          [{ command: "status", multiPacket: true, complete: endsWithEnd }],
        );
        expect(markerClose.results).toEqual([{ receipt: "unknown", code: "ambiguous" }]);

        // Follow-up probe is never answered before timeout -> ambiguous.
        const probeDropped = await run(
          {
            login: accept,
            command: (p) => reply(answer(p.id, "partial roster\n")),
            probe: () => [],
          },
          [{ command: "status", multiPacket: true, endProbe: "response-value" }],
        );
        expect(probeDropped.fake.commands).toBe(1);
        expect(probeDropped.results).toEqual([{ receipt: "unknown", code: "ambiguous" }]);

        // Follow-up probe returns unexpected non-empty text -> ambiguous.
        const probeUnexpected = await run(
          {
            login: accept,
            command: (p) => reply(answer(p.id, "partial roster\n")),
            probe: (p) => reply(answer(p.id, "Unknown command"), 20),
          },
          [{ command: "status", multiPacket: true, endProbe: "response-value" }],
        );
        expect(probeUnexpected.results).toEqual([{ receipt: "unknown", code: "ambiguous" }]);

        // Both `endProbe` and `complete` given, probe finishes before `complete` matches -> ambiguous.
        const probeBeforeMarker = await run(
          {
            login: accept,
            command: (p) => reply(answer(p.id, '# 0 "Alice"\n')),
            probe: (p) => reply(valveEndProbe(p.id), 20),
          },
          [
            {
              command: "status",
              multiPacket: true,
              complete: endsWithEnd,
              endProbe: "response-value",
            },
          ],
        );
        expect(probeBeforeMarker.results).toEqual([{ receipt: "unknown", code: "ambiguous" }]);
      });

      it("enforces the step's maxAnswerBytes limit and the 64 KiB cap", async () => {
        // Exactly at custom maxAnswerBytes succeeds.
        const exact = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, bodyOf(32)) },
              { bytes: answer(p.id, bodyOf(32)), afterMs: 10 },
            ],
            probe: (p) => reply(valveEndProbe(p.id), 20),
          },
          [
            {
              command: "status",
              multiPacket: true,
              endProbe: "response-value",
              maxAnswerBytes: 64,
            },
          ],
        );
        expect(exact.results).toEqual([{ receipt: "answered", answer: bodyOf(64) }]);

        // One byte over custom maxAnswerBytes fails closed as oversized.
        const overCustom = await run(
          {
            login: accept,
            command: (p) => [
              { bytes: answer(p.id, bodyOf(32)) },
              { bytes: answer(p.id, bodyOf(33)), afterMs: 10 },
            ],
            probe: (p) => reply(valveEndProbe(p.id), 20),
          },
          [
            {
              command: "status",
              multiPacket: true,
              endProbe: "response-value",
              maxAnswerBytes: 64,
            },
          ],
        );
        expect(overCustom.results).toEqual([{ receipt: "unknown", code: "oversized" }]);

        // Default 64 KiB cap fails closed as oversized.
        const overCap = await run(
          {
            login: accept,
            command: (p) =>
              reply(concat(...Array.from({ length: 17 }, () => answer(p.id, bodyOf(4096))))),
            probe: (p) => reply(valveEndProbe(p.id), 20),
          },
          [{ command: "status", multiPacket: true, endProbe: "response-value" }],
        );
        expect(overCap.results).toEqual([{ receipt: "unknown", code: "oversized" }]);
      });

      it("pads commands for Garry's Mod so no sent packet has size byte 0x16, and leaves unpadded dialects byte-identical", async () => {
        // Without `padSizeByte`, a 12-byte command keeps exact size 22 (0x16) and no trailing space.
        const unpadded = await run(
          {
            login: accept,
            command: (p) => reply(answer(p.id, "ok")),
          },
          [{ command: SIZE_BYTE_0X16_COMMAND }],
        );
        const rawCmd = unpadded.fake.packets.find((p) => p.type === 2);
        expect(rawCmd?.size).toBe(0x16);
        expect(rawCmd?.body).toBe(SIZE_BYTE_0X16_COMMAND);

        // With `padSizeByte: true`, a 12-byte command gets one trailing space (size 0x17).
        const padded12 = await run(
          {
            login: accept,
            command: (p) => reply(answer(p.id, "ok")),
          },
          [{ command: SIZE_BYTE_0X16_COMMAND, padSizeByte: true }],
        );
        const gmodCmd12 = padded12.fake.packets.find((p) => p.type === 2);
        expect(gmodCmd12?.size).toBe(0x17);
        expect(gmodCmd12?.body).toBe(`${SIZE_BYTE_0X16_COMMAND} `);
        expect(padded12.fake.written[1]?.[0]).toBe(0x17);

        // A 268-byte command (size 0x0116, low byte 0x16) is also padded to 0x0117.
        const cmd268 = "a".repeat(268);
        const padded268 = await run(
          {
            login: accept,
            command: (p) => reply(answer(p.id, "ok")),
          },
          [{ command: cmd268, padSizeByte: true }],
        );
        const gmodCmd268 = padded268.fake.packets.find((p) => p.type === 2);
        expect(gmodCmd268?.size).toBe(0x0117);
        expect(gmodCmd268?.body).toBe(`${cmd268} `);
        expect(padded268.fake.written[1]?.[0]).toBe(0x17);

        // Adjacent lengths (11 and 13 bytes) are NOT padded.
        for (const cmd of ["kickid 12 x", "removeid 1234"]) {
          const res = await run({ login: accept, command: (p) => reply(answer(p.id, "ok")) }, [
            { command: cmd, padSizeByte: true },
          ]);
          expect(res.fake.packets.find((p) => p.type === 2)?.body).toBe(cmd);
        }

        // Sweep lengths 1..300: no command packet ever has low size byte 0x16.
        for (let len = 1; len <= 300; len += 1) {
          const res = await run({ login: accept, command: (p) => reply(answer(p.id, "ok")) }, [
            { command: "x".repeat(len), padSizeByte: true },
          ]);
          const sent = res.fake.written[1];
          expect(sent?.[0], `command length ${len}`).not.toBe(0x16);
        }
      });
    });

    it("skips other packets until the command's own answer", async () => {
      const { results } = await run({
        login: accept,
        command: (packet) =>
          reply(
            concat(emptyAnswer(OTHER_ID), sourcePacket(packet.id, 2, "x"), answer(packet.id, "ok")),
          ),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "ok" }]);
    });

    it("reads packets split across chunks", async () => {
      const login = loginAccepted();
      const body = answer(FIRST_COMMAND_ID, "joined");
      const { results } = await run({
        login: () => split(login, 2, 15, 20),
        command: () => split(body, 3, 12, body.length - 1),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "joined" }]);
    });

    it("works over Node's own net.connect against a loopback server in this process", async () => {
      vi.useRealTimers();
      const server: Server = createServer((socket) => {
        let packets = 0;
        // The client destroys its end; a reset on this side is expected.
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
          // Each client write is one packet here; small packets arrive whole on loopback.
          packets += 1;
          socket.write(
            packets === 1
              ? Buffer.from(loginAccepted())
              : Buffer.from(answer(FIRST_COMMAND_ID, `got ${chunk.length}`)),
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
      try {
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("no port");
        const adapter = sourceAdapter({
          connectTcp: netConnect,
          host: LOOPBACK,
          port: address.port,
        });
        const results = await adapter.runSession([{ command: "status" }], { password: PASSWORD });
        expect(results).toEqual([{ receipt: "answered", answer: "got 20" }]);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe("receipts, one test each", () => {
    it("no connection: none, unreachable", async () => {
      const { fake, results } = await run({ connect: "refuse" });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
      expect(fake.packets).toEqual([]);
    });

    it("a connection that never opens: none, unreachable, after 5 seconds", async () => {
      const { fake, results } = await run({ connect: "hang" });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
      expect(fake.packets).toEqual([]);
    });

    it("a refused login: none, login-refused", async () => {
      const { fake, results } = await run({ login: () => reply(loginRefused()) });
      expect(results).toEqual([{ receipt: "none", code: "login-refused" }]);
      expect(fake.commands).toBe(0);
    });

    it("a login timeout: none, login-timeout", async () => {
      const { fake, results } = await run({ login: () => [] });
      expect(results).toEqual([{ receipt: "none", code: "login-timeout" }]);
      expect(fake.commands).toBe(0);
    });

    it.each([
      ["another id", loginOtherId()],
      ["no two NULs", withoutNuls(1)],
      ["a size under 10", undersized(1)],
    ])("a malformed login answer (%s): none, malformed", async (_, bytes) => {
      const { fake, results } = await run({ login: () => reply(bytes) });
      expect(results).toEqual([{ receipt: "none", code: "malformed" }]);
      expect(fake.commands).toBe(0);
    });

    it("a truncated login answer, then a close: none, malformed", async () => {
      const { results } = await run({
        login: () => [{ bytes: truncated(loginAccepted(), 20) }, { close: true }],
      });
      expect(results).toEqual([{ receipt: "none", code: "malformed" }]);
    });

    it("an oversized login answer: none, oversized", async () => {
      const { results } = await run({ login: () => reply(oversized(1)) });
      expect(results).toEqual([{ receipt: "none", code: "oversized" }]);
    });

    it("a close during the login: none, unreachable", async () => {
      const { results } = await run({ login: () => [{ close: true }] });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
    });

    it("a timeout after the command packet: unknown, timeout-after-send", async () => {
      const { fake, results } = await run({ login: accept, command: () => [] });
      expect(results).toEqual([{ receipt: "unknown", code: "timeout-after-send" }]);
      expect(fake.commands).toBe(1);
    });

    it("a close right after the command packet: unknown, closed-after-send", async () => {
      const { fake, results } = await run({ login: accept, command: () => [{ close: true }] });
      expect(results).toEqual([{ receipt: "unknown", code: "closed-after-send" }]);
      expect(fake.commands).toBe(1);
    });

    it("a connection error after the command packet: unknown, closed-after-send", async () => {
      const { results } = await run({
        login: accept,
        command: () => [{ error: connectionRefused("read ECONNRESET") }],
      });
      expect(results).toEqual([{ receipt: "unknown", code: "closed-after-send" }]);
    });

    it("an empty answer: acknowledged", async () => {
      const { results } = await run({
        login: accept,
        command: (packet) => reply(emptyAnswer(packet.id)),
      });
      expect(results).toEqual([{ receipt: "acknowledged" }]);
    });

    it("a body: answered", async () => {
      const { results } = await run({
        login: accept,
        command: (packet) => reply(answer(packet.id, "players: 3")),
      });
      expect(results).toEqual([{ receipt: "answered", answer: "players: 3" }]);
    });
  });

  describe("never twice", () => {
    const cases: [string, FakeSourceScript][] = [
      ["no connection", { connect: "refuse" }],
      ["a refused login", { login: () => reply(loginRefused()) }],
      ["a login timeout", { login: () => [] }],
      ["a malformed login", { login: () => reply(loginOtherId()) }],
      ["a timeout after the command", { login: accept, command: () => [] }],
      ["a close after the command", { login: accept, command: () => [{ close: true }] }],
      ["a malformed answer", { login: accept, command: (p) => reply(withoutNuls(p.id)) }],
      ["an oversized answer", { login: accept, command: (p) => reply(oversized(p.id)) }],
      ["an empty answer", { login: accept, command: (p) => reply(emptyAnswer(p.id)) }],
      ["a body", { login: accept, command: (p) => reply(answer(p.id, "x")) }],
      [
        "a late answer",
        {
          login: accept,
          command: (p) => reply(answer(p.id, "late"), RCON_LIMITS.commandTimeoutMs + 1),
        },
      ],
    ];

    it.each(cases)("%s: at most one login and one command packet", async (_, script) => {
      const { fake, results } = await run(script);
      expect(fake.logins).toBeLessThanOrEqual(1);
      expect(fake.commands).toBe(results[0]?.receipt === "none" ? 0 : 1);
    });

    it("one login after a refusal, and no command", async () => {
      const { fake } = await run({ login: () => reply(loginRefused()) }, [
        { command: "#players" },
        { command: "#kick 17" },
      ]);
      expect(fake.logins).toBe(1);
      expect(fake.commands).toBe(0);
    });
  });

  describe("sessions", () => {
    const continueStep = (command: string, seen: RconResult[]): RconStep => ({
      command,
      check: (result) => {
        seen.push(result);
        return { stop: false };
      },
    });

    it("runs the second step only when the first step's check continues", async () => {
      const seen: RconResult[] = [];
      const { fake, results } = await run(
        {
          login: accept,
          command: (packet) => reply(answer(packet.id, `answer to ${packet.body}`)),
        },
        [continueStep("#players", seen), { command: "#kick 17" }],
      );
      expect(seen).toEqual([{ receipt: "answered", answer: "answer to #players" }]);
      expect(fake.packets.map((packet) => [packet.id, packet.type, packet.body])).toEqual([
        [1, 3, PASSWORD],
        [FIRST_COMMAND_ID, 2, "#players"],
        [SECOND_ID, 2, "#kick 17"],
      ]);
      expect(results).toEqual([
        { receipt: "answered", answer: "answer to #players" },
        { receipt: "answered", answer: "answer to #kick 17" },
      ]);
    });

    it("a stop ends the session with the step's code and sends nothing more", async () => {
      const { fake, results } = await run(
        { login: accept, command: (packet) => reply(answer(packet.id, "roster")) },
        [
          { command: "#players", check: () => ({ stop: true, code: "player-gone" }) },
          { command: "#kick 17" },
        ],
      );
      expect(results).toEqual([
        { receipt: "answered", answer: "roster" },
        { receipt: "none", code: "player-gone" },
      ]);
      expect(fake.commands).toBe(1);
    });

    it("a read that fails ends the session with none for the steps after it, and no check", async () => {
      const check = vi.fn(() => ({ stop: false }) as const);
      const { fake, results } = await run({ login: accept, command: () => [] }, [
        { command: "#players", check },
        { command: "#kick 17" },
      ]);
      expect(check).not.toHaveBeenCalled();
      expect(results).toEqual([
        { receipt: "unknown", code: "timeout-after-send" },
        { receipt: "none", code: "timeout-after-send" },
      ]);
      expect(fake.commands).toBe(1);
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

    it("does not take a late part of the first answer as the second step's answer", async () => {
      const { results } = await run(
        {
          login: accept,
          command: (packet) =>
            packet.id === FIRST_COMMAND_ID
              ? [
                  { bytes: answer(FIRST_COMMAND_ID, "first") },
                  { bytes: answer(FIRST_COMMAND_ID, "first, part two"), afterMs: 10 },
                ]
              : reply(answer(packet.id, "second"), 20),
        },
        [{ command: "#players", check: () => ({ stop: false }) }, { command: "#kick 17" }],
      );
      expect(results).toEqual([
        { receipt: "answered", answer: "first" },
        { receipt: "answered", answer: "second" },
      ]);
    });
  });

  describe("bounds", () => {
    it("gives each command its own 5 seconds", async () => {
      const late = RCON_LIMITS.commandTimeoutMs - 1;
      const { results } = await run(
        {
          login: () => reply(loginAccepted(), late),
          command: (p) => reply(answer(p.id, "ok"), late),
        },
        [{ command: "a", check: () => ({ stop: false }) }, { command: "b" }],
      );
      expect(results).toEqual([
        { receipt: "answered", answer: "ok" },
        { receipt: "answered", answer: "ok" },
      ]);
    });

    it("gives up on a command at 5 seconds", async () => {
      const { results } = await run({
        login: accept,
        command: (p) => reply(answer(p.id, "too late"), RCON_LIMITS.commandTimeoutMs),
      });
      expect(results).toEqual([{ receipt: "unknown", code: "timeout-after-send" }]);
    });

    it("reads an answer of exactly 8 KiB, and one over 4 KiB", async () => {
      const max = await run({
        login: accept,
        command: (p) => reply(answer(p.id, bodyOf(MAX_ANSWER_BYTES))),
      });
      expect(max.results[0]?.answer).toHaveLength(MAX_ANSWER_BYTES);
      const over4 = await run({ login: accept, command: (p) => reply(over4KiB(p.id)) });
      expect(over4.results[0]?.receipt).toBe("answered");
    });

    it("an answer over 8 KiB is oversized, never an answer", async () => {
      const { results } = await run({ login: accept, command: (p) => reply(oversized(p.id)) });
      expect(results).toEqual([{ receipt: "unknown", code: "oversized" }]);
    });

    it.each([
      ["without its two NULs", (id: number) => reply(withoutNuls(id))],
      ["with a size under 10", (id: number) => reply(undersized(id))],
      [
        "truncated, then closed",
        (id: number): FakeOut[] => [
          { bytes: truncated(answer(id, "cut short"), 15) },
          { close: true },
        ],
      ],
      ["truncated, then silent", (id: number) => reply(truncated(answer(id, "cut short"), 15))],
    ])("an answer %s is malformed, never an answer", async (_, out) => {
      const { results } = await run({ login: accept, command: (p) => out(p.id) });
      expect(results).toEqual([{ receipt: "unknown", code: "malformed" }]);
    });

    it("refuses more than four steps, or none, before connecting", async () => {
      const fake = new FakeSourceServer({ login: accept });
      const adapter = sourceAdapter({ connectTcp: fake.connectTcp, host: HOST, port: PORT });
      const five = Array.from({ length: 5 }, () => ({ command: "status" }));
      await expect(adapter.runSession(five, { password: PASSWORD })).rejects.toThrow(
        /one to 4 commands/,
      );
      await expect(adapter.runSession([], { password: PASSWORD })).rejects.toThrow(
        /one to 4 commands/,
      );
      expect(fake.connections).toEqual([]);
    });

    it("runs four steps", async () => {
      const go = (): RconCheck => ({ stop: false });
      const { fake, results } = await run(
        { login: accept, command: (p) => reply(emptyAnswer(p.id)) },
        [
          { command: "a", check: go },
          { command: "b", check: go },
          { command: "c", check: go },
          { command: "d" },
        ],
      );
      expect(fake.commands).toBe(4);
      expect(results.map((result) => result.receipt)).toEqual(Array(4).fill("acknowledged"));
    });
  });

  describe("the password", () => {
    it("is in the login packet only", async () => {
      const { fake } = await run({ login: accept, command: (p) => reply(answer(p.id, "x")) });
      expect(fake.packets.filter((packet) => packet.body.includes(PASSWORD))).toHaveLength(1);
    });

    it("never reaches a result, even from a transport error that names it", async () => {
      const { results } = await run({
        login: () => [{ error: connectionRefused(`refused ${PASSWORD}`) }],
      });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
    });

    it("is not in a thrown error's text", async () => {
      const fake = new FakeSourceServer({});
      const adapter = sourceAdapter({ connectTcp: fake.connectTcp, host: HOST, port: PORT });
      const error = await adapter.runSession([], { password: PASSWORD }).catch((e: Error) => e);
      expect(String(error)).not.toContain(PASSWORD);
    });

    it("a transport that throws while connecting gives none, unreachable, without its text", async () => {
      const adapter = sourceAdapter({
        connectTcp: () => {
          throw new Error(`bad ${PASSWORD}`);
        },
        host: HOST,
        port: PORT,
      });
      const results = await adapter.runSession([{ command: "status" }], { password: PASSWORD });
      expect(results).toEqual([{ receipt: "none", code: "unreachable" }]);
    });
  });
});
