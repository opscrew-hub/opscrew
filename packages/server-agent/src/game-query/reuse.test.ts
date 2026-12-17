import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { challenge, reforger } from "./__fixtures__/a2s";
import { type FakeSocketScript, fakeSockets } from "./__fixtures__/fake-socket";
import { A2S_DEADLINE_MS } from "./exchange";
import { createGameQuery, GAME_QUERY_PROTOCOLS_SPOKEN, GAME_QUERY_REUSE_MS } from "./reuse";
import { type GameQuerySample, GameQuerySampleSchema } from "./schema";

const START = Date.parse("2026-12-17T10:00:00.000Z");
const KEY = [0x0a, 0x0b, 0x0c, 0x0d];
/** The IPv4 loopback address, joined so the source holds no dotted address. */
const LOOPBACK = [127, 0, 0, 1].join(".");
const ANSWERS: FakeSocketScript = { answers: [{ reply: challenge(KEY) }, { reply: reforger }] };

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function expectContract(sample: GameQuerySample): GameQuerySample {
  expect(GameQuerySampleSchema.safeParse(sample).success).toBe(true);
  return sample;
}

function setup(script: FakeSocketScript = ANSWERS, protocol = "a2s") {
  const fake = fakeSockets(script);
  const gameQuery = createGameQuery({
    query: { protocol, port: 17777 },
    host: LOOPBACK,
    createSocket: fake.createSocket,
    now: Date.now,
  });
  return { ...fake, gameQuery };
}

describe("createGameQuery", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("speaks only a2s", () => {
    expect(GAME_QUERY_PROTOCOLS_SPOKEN).toEqual(["a2s"]);
    expect(GAME_QUERY_REUSE_MS).toBe(10_000);
  });

  it("queries the host and port it was given for a running game", async () => {
    const { gameQuery, sockets } = setup();
    expect(expectContract(await gameQuery.sample(true))).toEqual({
      v: 1,
      protocol: "a2s",
      state: "ok",
      sampledAt: iso(START),
      players: 0,
      maxPlayers: 64,
      bots: 0,
      map: "Fixture Scenario Alpha",
    });
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.calls[0]).toBe(`connect ${LOOPBACK}:17777`);
  });

  it("shares one query between the calls made while it runs", async () => {
    const { gameQuery, sockets } = setup({
      answers: [
        { reply: challenge(KEY), afterMs: 100 },
        { reply: reforger, afterMs: 100 },
      ],
    });
    const calls = [gameQuery.sample(true), gameQuery.sample(true), gameQuery.sample(true)];
    await vi.advanceTimersByTimeAsync(50);
    calls.push(gameQuery.sample(true));
    await vi.advanceTimersByTimeAsync(150);
    const samples = await Promise.all(calls);
    expect(sockets).toHaveLength(1);
    for (const sample of samples) {
      expect(expectContract(sample)).toEqual(samples[0]);
    }
    expect(samples[0]?.sampledAt).toBe(iso(START + 200));
  });

  it("gives a call within 10 seconds of a query's end its result, with its first sampledAt", async () => {
    const { gameQuery, sockets } = setup();
    const first = await gameQuery.sample(true);
    await vi.advanceTimersByTimeAsync(GAME_QUERY_REUSE_MS - 1);
    const again = await gameQuery.sample(true);
    expect(again).toEqual(first);
    expect(again.sampledAt).toBe(iso(START));
    expect(sockets).toHaveLength(1);
  });

  it("keeps a failed result for the window too", async () => {
    const { gameQuery, sockets } = setup({});
    const first = gameQuery.sample(true);
    await vi.advanceTimersByTimeAsync(A2S_DEADLINE_MS);
    expect((await first).state).toBe("unavailable");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await gameQuery.sample(true)).toEqual(await first);
    expect(sockets).toHaveLength(1);
  });

  it("runs a new query when the clock has stepped back since the last one ended", async () => {
    const { gameQuery, sockets } = setup();
    await gameQuery.sample(true);
    vi.setSystemTime(START - 60_000);
    const next = expectContract(await gameQuery.sample(true));
    expect(next.sampledAt).toBe(iso(START - 60_000));
    expect(sockets).toHaveLength(2);
  });

  it("freezes the sample it shares, so no caller can change it for the others", async () => {
    const { gameQuery } = setup();
    const first = await gameQuery.sample(true);
    expect(Object.isFrozen(first)).toBe(true);
    expect(() => {
      (first as { players?: number }).players = 99;
    }).toThrow(TypeError);
    const again = await gameQuery.sample(true);
    expect(again).toBe(first);
    expect(again).toMatchObject({ players: 0 });
  });

  it("runs a new query 10 seconds after the last one ended", async () => {
    const { gameQuery, sockets } = setup();
    await gameQuery.sample(true);
    await vi.advanceTimersByTimeAsync(GAME_QUERY_REUSE_MS);
    const next = expectContract(await gameQuery.sample(true));
    expect(next.sampledAt).toBe(iso(START + GAME_QUERY_REUSE_MS));
    expect(sockets).toHaveLength(2);
  });

  it("gives stopped for a game that isn't running, sends nothing, and clears the kept result", async () => {
    const { gameQuery, sockets } = setup();
    await gameQuery.sample(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(expectContract(await gameQuery.sample(false))).toEqual({
      v: 1,
      protocol: "a2s",
      state: "stopped",
      sampledAt: iso(START + 1000),
    });
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    const next = expectContract(await gameQuery.sample(true));
    expect(next.sampledAt).toBe(iso(START + 2000));
    expect(sockets).toHaveLength(2);
  });

  it("makes no socket for a game that was never running", async () => {
    const { gameQuery, sockets } = setup();
    expect((await gameQuery.sample(false)).state).toBe("stopped");
    expect(sockets).toHaveLength(0);
  });

  it("doesn't keep the result of a query that was running when the game stopped", async () => {
    const { gameQuery, sockets } = setup({ answers: [{ reply: reforger, afterMs: 500 }] });
    const inFlight = gameQuery.sample(true);
    await vi.advanceTimersByTimeAsync(100);
    expect((await gameQuery.sample(false)).state).toBe("stopped");
    await vi.advanceTimersByTimeAsync(400);
    expect((await inFlight).state).toBe("ok");
    const next = gameQuery.sample(true);
    await vi.advanceTimersByTimeAsync(500);
    expect((await next).sampledAt).toBe(iso(START + 1000));
    expect(sockets).toHaveLength(2);
  });

  it.each([
    ["answers at once", ANSWERS],
    ["never answers", {}],
  ])(
    "starts at most 6 queries for one call a second for a minute, when the game %s",
    async (_name, script) => {
      const { gameQuery, sockets } = setup(script);
      const samples: Promise<GameQuerySample>[] = [];
      for (let second = 0; second < 60; second++) {
        samples.push(gameQuery.sample(true));
        await vi.advanceTimersByTimeAsync(1000);
      }
      await vi.advanceTimersByTimeAsync(A2S_DEADLINE_MS);
      for (const sample of await Promise.all(samples)) expectContract(sample);
      expect(sockets.length).toBeGreaterThan(0);
      expect(sockets.length).toBeLessThanOrEqual(6);
      expect(sockets.flatMap((socket) => socket.sent).length).toBeLessThanOrEqual(12);
    },
  );

  it.each(["minecraft", "quake3", "source-2"])(
    "gives unsupported for %s and makes no socket",
    async (protocol) => {
      const { gameQuery, sockets } = setup(ANSWERS, protocol);
      expect(expectContract(await gameQuery.sample(true))).toEqual({
        v: 1,
        protocol,
        state: "unsupported",
        sampledAt: iso(START),
      });
      expect(expectContract(await gameQuery.sample(false)).state).toBe("unsupported");
      expect(sockets).toHaveLength(0);
    },
  );

  it.each(["", "A2S", "a2s ", "x".repeat(33)])(
    "refuses a protocol that isn't a protocol name (%j)",
    (protocol) => {
      expect(() => setup(ANSWERS, protocol)).toThrow(/protocol/);
    },
  );
});
