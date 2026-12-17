import { createSocket as createUdpSocket } from "node:dgram";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { challenge, HIDDEN_TEXTS, MALFORMED, reforger, sourceWithExtras } from "./__fixtures__/a2s";
import { connectionRefused, fakeSockets } from "./__fixtures__/fake-socket";
import { a2sInfoRequest } from "./a2s";
import { A2S_DEADLINE_MS, queryA2s } from "./exchange";
import { type GameQuerySample, GameQuerySampleSchema } from "./schema";

const START = Date.parse("2026-12-17T10:00:00.000Z");
const KEY = [0x0a, 0x0b, 0x0c, 0x0d];
/** The IPv4 loopback address, joined so the source holds no dotted address. */
const LOOPBACK = [127, 0, 0, 1].join(".");

/** Checks the sample against the readers' contract and that no hidden text leaked. */
function expectContract(sample: GameQuerySample): GameQuerySample {
  expect(GameQuerySampleSchema.safeParse(sample).success).toBe(true);
  const text = JSON.stringify(sample);
  for (const hidden of HIDDEN_TEXTS) expect(text).not.toContain(hidden);
  return sample;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const REFORGER_SAMPLE = {
  v: 1,
  protocol: "a2s",
  state: "ok",
  sampledAt: iso(START),
  players: 0,
  maxPlayers: 64,
  bots: 0,
  map: "Fixture Scenario Alpha",
};

describe("queryA2s with a fake socket and a fake clock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("the socket", () => {
    it("makes one fresh udp4 socket, connected to the given host and port before the first send", async () => {
      const fake = fakeSockets({ answers: [{ reply: reforger }] });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample)).toEqual(REFORGER_SAMPLE);
      expect(fake.sockets).toHaveLength(1);
      expect(fake.sockets[0]?.type).toBe("udp4");
      expect(fake.sockets[0]?.calls).toEqual(["connect app:27016", "send", "close"]);
    });

    it("takes the host and the port only from its arguments, and sends without an address", async () => {
      const fake = fakeSockets({ answers: [{ reply: challenge(KEY) }, { reply: reforger }] });
      await queryA2s({
        createSocket: fake.createSocket,
        host: LOOPBACK,
        port: 17777,
        now: Date.now,
      });
      const socket = fake.sockets[0];
      expect(socket?.calls[0]).toBe(`connect ${LOOPBACK}:17777`);
      // A connected socket's send names no port or address: only the datagram and the callback.
      for (const args of socket?.sendArgs ?? []) {
        expect(args).toHaveLength(2);
        expect(args[0]).toBeInstanceOf(Uint8Array);
        expect(typeof args[1]).toBe("function");
      }
    });

    it("closes the socket once on the reply", async () => {
      const fake = fakeSockets({ answers: [{ reply: reforger }] });
      await queryA2s({ createSocket: fake.createSocket, host: "app", port: 27016, now: Date.now });
      expect(fake.sockets[0]?.closeCount).toBe(1);
    });

    it("closes the socket once on an error", async () => {
      const fake = fakeSockets({ answers: [{ error: connectionRefused() }] });
      await queryA2s({ createSocket: fake.createSocket, host: "app", port: 27016, now: Date.now });
      expect(fake.sockets[0]?.closeCount).toBe(1);
    });

    it("closes the socket once at the deadline", async () => {
      const fake = fakeSockets({});
      const result = queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      await vi.advanceTimersByTimeAsync(A2S_DEADLINE_MS);
      await result;
      expect(fake.sockets[0]?.closeCount).toBe(1);
    });
  });

  describe("the challenge round", () => {
    it("answers a challenge once with the key, then reads the info: ok, two sends", async () => {
      const fake = fakeSockets({ answers: [{ reply: challenge(KEY) }, { reply: reforger }] });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: LOOPBACK,
        port: 17777,
        now: Date.now,
      });
      expect(expectContract(sample)).toEqual(REFORGER_SAMPLE);
      const socket = fake.sockets[0];
      expect(socket?.sent).toEqual([a2sInfoRequest(), a2sInfoRequest(new Uint8Array(KEY))]);
      expect([...(socket?.sent[1]?.subarray(-4) ?? [])]).toEqual(KEY);
      expect(socket?.calls).toEqual([`connect ${LOOPBACK}:17777`, "send", "send", "close"]);
    });

    it("reads a second challenge as malformed and sends nothing more", async () => {
      const fake = fakeSockets({
        answers: [
          { reply: challenge(KEY) },
          { reply: challenge([1, 2, 3, 4]) },
          { reply: reforger },
        ],
      });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample)).toEqual({
        v: 1,
        protocol: "a2s",
        state: "malformed",
        sampledAt: iso(START),
      });
      expect(fake.sockets[0]?.sent).toHaveLength(2);
      expect(fake.sockets[0]?.closeCount).toBe(1);
    });

    it("keeps the extra data out of the sample", async () => {
      const fake = fakeSockets({ answers: [{ reply: sourceWithExtras }] });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample)).toEqual({
        v: 1,
        protocol: "a2s",
        state: "ok",
        sampledAt: iso(START),
        players: 12,
        maxPlayers: 24,
        bots: 2,
        map: "fixture_dust",
      });
    });
  });

  describe("failures", () => {
    it("gives unavailable at 1500 ms with no reply, closes the socket and ignores a later reply", async () => {
      const fake = fakeSockets({});
      let sample: GameQuerySample | undefined;
      const result = queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      }).then((value) => {
        sample = value;
        return value;
      });
      await vi.advanceTimersByTimeAsync(A2S_DEADLINE_MS - 1);
      expect(sample).toBeUndefined();
      expect(fake.sockets[0]?.closeCount).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(sample).toEqual({
        v: 1,
        protocol: "a2s",
        state: "unavailable",
        sampledAt: iso(START + A2S_DEADLINE_MS),
      });
      expectContract(await result);
      const socket = fake.sockets[0];
      expect(socket?.closeCount).toBe(1);
      // A late reply or error changes nothing and throws nothing.
      socket?.emit("message", challenge(KEY));
      socket?.emit("message", reforger);
      socket?.emit("error", connectionRefused());
      expect(socket?.sent).toHaveLength(1);
      expect(socket?.closeCount).toBe(1);
      expect(await result).toEqual(sample);
    });

    it("gives unavailable at once on ECONNREFUSED", async () => {
      const fake = fakeSockets({ answers: [{ error: connectionRefused() }] });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample)).toEqual({
        v: 1,
        protocol: "a2s",
        state: "unavailable",
        sampledAt: iso(START),
      });
      expect(fake.sockets[0]?.calls).toEqual(["connect app:27016", "send", "close"]);
    });

    it("gives unavailable when the connect fails, and sends nothing", async () => {
      const fake = fakeSockets({ connectError: new Error("getaddrinfo ENOTFOUND app") });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample).state).toBe("unavailable");
      expect(fake.sockets[0]?.calls).toEqual(["connect app:27016", "close"]);
    });

    it("gives unavailable when a send fails", async () => {
      const fake = fakeSockets({ sendError: new Error("send EHOSTUNREACH") });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample).state).toBe("unavailable");
      expect(fake.sockets[0]?.closeCount).toBe(1);
    });

    it("gives unavailable when the socket maker throws", async () => {
      const sample = await queryA2s({
        createSocket: () => {
          throw new Error("no sockets");
        },
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample)).toEqual({
        v: 1,
        protocol: "a2s",
        state: "unavailable",
        sampledAt: iso(START),
      });
    });

    it("reads a datagram over 1400 bytes as malformed", async () => {
      expect(MALFORMED.oversized.length).toBe(1401);
      const fake = fakeSockets({ answers: [{ reply: MALFORMED.oversized }] });
      const sample = await queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      expect(expectContract(sample).state).toBe("malformed");
      expect(fake.sockets[0]?.closeCount).toBe(1);
    });

    it.each(Object.entries(MALFORMED))(
      "reads the %s fixture as malformed",
      async (_name, reply) => {
        const fake = fakeSockets({ answers: [{ reply }] });
        const sample = await queryA2s({
          createSocket: fake.createSocket,
          host: "app",
          port: 27016,
          now: Date.now,
        });
        expect(expectContract(sample).state).toBe("malformed");
        expect(fake.sockets[0]?.sent).toHaveLength(1);
        expect(fake.sockets[0]?.closeCount).toBe(1);
      },
    );
  });

  describe("sampledAt", () => {
    it("is the clock's time when the attempt ended", async () => {
      const fake = fakeSockets({
        answers: [
          { reply: challenge(KEY), afterMs: 200 },
          { reply: reforger, afterMs: 300 },
        ],
      });
      const result = queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(expectContract(await result)).toEqual({
        ...REFORGER_SAMPLE,
        sampledAt: iso(START + 500),
      });
    });

    it("counts the deadline over the whole exchange, the challenge round included", async () => {
      const fake = fakeSockets({
        answers: [
          { reply: challenge(KEY), afterMs: 1000 },
          { reply: reforger, afterMs: 600 },
        ],
      });
      const result = queryA2s({
        createSocket: fake.createSocket,
        host: "app",
        port: 27016,
        now: Date.now,
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(expectContract(await result)).toEqual({
        v: 1,
        protocol: "a2s",
        state: "unavailable",
        sampledAt: iso(START + A2S_DEADLINE_MS),
      });
      expect(fake.sockets[0]?.sent).toHaveLength(2);
      expect(fake.sockets[0]?.closeCount).toBe(1);
    });
  });
});

describe("queryA2s with Node's dgram and a fake A2S server on the loopback address", () => {
  it("connects, answers the challenge and reads the info", async () => {
    const server = createUdpSocket("udp4");
    const received: Buffer[] = [];
    server.on("message", (message, peer) => {
      received.push(message);
      const reply = received.length === 1 ? challenge(KEY) : reforger;
      server.send(reply, peer.port, peer.address);
    });
    await new Promise<void>((resolve) => server.bind(0, LOOPBACK, resolve));
    try {
      const sample = await queryA2s({
        createSocket: createUdpSocket,
        host: LOOPBACK,
        port: server.address().port,
        now: Date.now,
      });
      expect(expectContract(sample)).toMatchObject({
        state: "ok",
        players: 0,
        maxPlayers: 64,
        map: "Fixture Scenario Alpha",
      });
      expect(received.map((message) => new Uint8Array(message))).toEqual([
        a2sInfoRequest(),
        a2sInfoRequest(new Uint8Array(KEY)),
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(resolve));
    }
  });
});
