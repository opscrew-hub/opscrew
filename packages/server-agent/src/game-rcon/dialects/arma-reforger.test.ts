import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkControlArgs } from "../../game-controls/args";
import {
  BAN_LIST_PAGE_1,
  BAN_LIST_PAGE_2,
  banListEmpty,
  banListOfCount,
  PLAYERS_DUPLICATE_ID,
  PLAYERS_DUPLICATE_NAME,
  PLAYERS_EMPTY,
  PLAYERS_EMPTY_ZERO,
  PLAYERS_THREE,
  playersAnswer,
  playersOfCount,
  SYNTHETIC_UUID_1,
  SYNTHETIC_UUID_2,
  SYNTHETIC_UUID_3,
  SYNTHETIC_UUID_4,
  SYNTHETIC_UUID_5,
  SYNTHETIC_UUID_ABSENT,
  UNKNOWN_ANSWER,
} from "../__fixtures__/arma-reforger/answers";
import {
  ack,
  ackWith,
  loginAccepted,
  loginRefused,
  part,
  serverMessage,
  withBadCrc,
} from "../__fixtures__/bercon/packets";
import { type FakeBerconScript, FakeBerconServer, type FakeOut } from "../__fixtures__/fake-bercon";
import { RCON_LIMITS, type RconAdapter, type RconStep } from "../adapter";
import { berconAdapter } from "../bercon";
import type { RconResult } from "../receipt";
import {
  ARMA_REFORGER_DIALECT,
  ARMA_REFORGER_HANDLERS,
  createArmaReforgerDialect,
  parseArmaReforgerBans,
  parseArmaReforgerPlayers,
} from "./arma-reforger";

const PASSWORD = fakeSecret("generic-password", "arma-reforger-dialect").replace("-", "");
const HOST = "app";
const PORT = 19999;
const { commandTimeoutMs: TIMEOUT, messageWindowMs: WINDOW } = RCON_LIMITS;

const defaultRedact = (text: string): string => text.replaceAll(PASSWORD, "[redacted]");
/** An acting command the game took without saying what it did. */
const ROSTER_ACK = {
  ok: true,
  receipt: "acknowledged",
  note: "The game took the command without saying what it did; read the roster to confirm.",
};
const BANS_ACK = {
  ...ROSTER_ACK,
  note: "The game took the command without saying what it did; read the ban list to confirm.",
};
const accept = (): FakeOut[] => [{ datagram: loginAccepted() }];
const reply = (...datagrams: Uint8Array[]): FakeOut[] => datagrams.map((d) => ({ datagram: d }));

async function runDialect(
  script: FakeBerconScript,
  handler: string,
  args: Readonly<Record<string, unknown>> = {},
  options: { readonly redact?: (text: string) => string } = {},
) {
  const fake = new FakeBerconServer(script);
  const adapter = berconAdapter({ createUdpSocket: fake.createUdpSocket, host: HOST, port: PORT });
  const dialect = createArmaReforgerDialect({
    adapter,
    redact: options.redact ?? defaultRedact,
  });
  const pending = dialect.run(handler, args, { password: PASSWORD });
  await vi.advanceTimersByTimeAsync(TIMEOUT * 5 + WINDOW * 4);
  const result = await pending;
  expect(JSON.stringify(result)).not.toContain(PASSWORD);
  return { fake, result };
}

/**
 * A custom adapter that executes step checks but stops returning results as soon as a step stops
 * or fails (without padding `results` to `steps.length`), to verify the dialect never misreads a
 * read step as the acting step.
 */
function truncatingAdapter(answerFor: (step: RconStep, index: number) => RconResult): RconAdapter {
  return {
    protocol: "bercon",
    version: 1,
    async runSession(steps) {
      const results: RconResult[] = [];
      for (const [index, step] of steps.entries()) {
        const res = answerFor(step, index);
        results.push(res);
        if (res.receipt === "none" || res.receipt === "unknown") break;
        const verdict = step.check?.(res);
        if (verdict?.stop) break;
      }
      return results;
    },
  };
}

describe("arma-reforger dialect metadata and capabilities", () => {
  it("declares bercon, armarserver, FR-9150 permissions, and announce as unsupported", () => {
    expect(ARMA_REFORGER_DIALECT).toMatchObject({
      protocol: "bercon",
      transport: "udp",
      docker: true,
      nativeServerScripts: ["armarserver"],
      handlers: {
        "players.list": { permission: "monitor" },
        "players.kick": { permission: "admin" },
        "players.ban": { permission: "admin" },
        "players.ban-permanent": { permission: "admin" },
        "bans.list": { permission: "admin" },
        "bans.remove": { permission: "admin" },
      },
      unsupported: ["announce"],
    });
    expect(Object.keys(ARMA_REFORGER_HANDLERS)).toEqual(
      Object.keys(ARMA_REFORGER_DIALECT.handlers),
    );
  });

  it("requires redact so masking cannot fail open", () => {
    const fake = new FakeBerconServer({ login: accept });
    const adapter = berconAdapter({
      createUdpSocket: fake.createUdpSocket,
      host: HOST,
      port: PORT,
    });
    expect(() => createArmaReforgerDialect({ adapter } as never)).toThrow(/redact/);
  });

  it("reports announce as unsupported and returns no-handler without sending anything", async () => {
    const fake = new FakeBerconServer({ login: accept });
    const adapter = berconAdapter({
      createUdpSocket: fake.createUdpSocket,
      host: HOST,
      port: PORT,
    });
    const dialect = createArmaReforgerDialect({ adapter, redact: defaultRedact });

    expect(dialect.supports("announce")).toBe(false);
    expect(dialect.supports("players.list")).toBe(true);
    expect(dialect.supports("toString")).toBe(false);
    expect(dialect.supports("__proto__")).toBe(false);

    const res = await dialect.run("announce", { message: "hello" }, { password: PASSWORD });
    expect(res).toMatchObject({ ok: false, receipt: "none", code: "no-handler" });
    expect(String(res.error)).toMatch(/\.$/);
    expect(fake.sockets).toBe(0);
    expect(fake.commands).toEqual([]);
  });
});

describe("arma-reforger parsers (synthetic R4 fixtures pending T9110)", () => {
  describe("parseArmaReforgerPlayers", () => {
    it("parses an empty roster", () => {
      expect(parseArmaReforgerPlayers(PLAYERS_EMPTY)).toEqual({ ok: true, players: [] });
      expect(parseArmaReforgerPlayers(PLAYERS_EMPTY_ZERO)).toEqual({ ok: true, players: [] });
    });

    it("parses three players", () => {
      expect(parseArmaReforgerPlayers(PLAYERS_THREE)).toEqual({
        ok: true,
        players: [
          { playerId: 1, name: "Player Alpha" },
          { playerId: 17, name: "Player Bravo" },
          { playerId: 42, name: "Player Charlie" },
        ],
      });
    });

    it("parses two players of the same name", () => {
      expect(parseArmaReforgerPlayers(PLAYERS_DUPLICATE_NAME)).toEqual({
        ok: true,
        players: [
          { playerId: 10, name: "Twin Name" },
          { playerId: 20, name: "Twin Name" },
        ],
      });
    });

    it("parses a roster with one id appearing twice", () => {
      expect(parseArmaReforgerPlayers(PLAYERS_DUPLICATE_ID)).toEqual({
        ok: true,
        players: [
          { playerId: 17, name: "Player Bravo" },
          { playerId: 17, name: "Player Bravo" },
        ],
      });
    });

    it("preserves names containing spaces, quotes, # and ;", () => {
      const special = "Alpha \"One\" 'Two' #3; drop";
      expect(parseArmaReforgerPlayers(playersAnswer([{ playerId: 7, name: special }]))).toEqual({
        ok: true,
        players: [{ playerId: 7, name: special }],
      });
    });

    it("replaces U+2028, U+2029, bidi controls and control characters with U+FFFD", () => {
      const roster = playersAnswer([
        { playerId: 1, name: "Line\u2028Para\u2029End" },
        { playerId: 2, name: "Tab\tBell\u0007Nel\u0085" },
        { playerId: 3, name: "Plain" },
      ]);
      expect(parseArmaReforgerPlayers(roster)).toEqual({
        ok: true,
        players: [
          { playerId: 1, name: "Line\uFFFDPara\uFFFDEnd" },
          { playerId: 2, name: "Tab\uFFFDBell\uFFFDNel\uFFFD" },
          { playerId: 3, name: "Plain" },
        ],
      });
    });

    it("keeps the other players listed when one has an empty name", () => {
      expect(
        parseArmaReforgerPlayers(
          `Players on server:\n1 ; ${SYNTHETIC_UUID_1} ; \n2 ; ${SYNTHETIC_UUID_1} ; Bob`,
        ),
      ).toEqual({
        ok: true,
        players: [
          { playerId: 1, name: "" },
          { playerId: 2, name: "Bob" },
        ],
      });
    });

    it("treats a newline inside a name as ambiguous", () => {
      expect(
        parseArmaReforgerPlayers(playersAnswer([{ playerId: 1, name: "Two\nLines" }])),
      ).toEqual({ ok: false, code: "ambiguous" });
    });

    it("trims a long run of newlines in linear time", () => {
      const run = "\n".repeat(RCON_LIMITS.maxAnswerBytes.bercon);
      const before = performance.now();
      expect(parseArmaReforgerPlayers(`${PLAYERS_THREE}${run}x`).ok).toBe(false);
      expect(parseArmaReforgerPlayers(`${PLAYERS_THREE}${run}`).ok).toBe(true);
      expect(performance.now() - before).toBeLessThan(500);
    });

    it("returns ambiguous on an unknown or malformed answer", () => {
      for (const bad of [
        UNKNOWN_ANSWER,
        "",
        "Players on server:\nnot-a-player-line",
        `Players on server:\n-1 ; ${SYNTHETIC_UUID_1} ; Neg`,
        `Players on server:\n2147483648 ; ${SYNTHETIC_UUID_1} ; Overflow`,
        "Players on server:\n1 ; not-a-uuid ; BadUuid",
      ]) {
        expect(parseArmaReforgerPlayers(bad), bad).toEqual({ ok: false, code: "ambiguous" });
      }
    });

    it("accepts up to 256 entries and treats 257 as ambiguous", () => {
      const ok256 = parseArmaReforgerPlayers(playersOfCount(256));
      expect(ok256.ok).toBe(true);
      if (ok256.ok) expect(ok256.players).toHaveLength(256);

      expect(parseArmaReforgerPlayers(playersOfCount(257))).toEqual({
        ok: false,
        code: "ambiguous",
      });
    });
  });

  describe("parseArmaReforgerBans", () => {
    it("parses ban list page 1", () => {
      expect(parseArmaReforgerBans(BAN_LIST_PAGE_1, 1)).toEqual({
        ok: true,
        page: 1,
        bans: [
          { identityId: SYNTHETIC_UUID_1, remaining: "3600s", name: "Griefer Alpha" },
          { identityId: SYNTHETIC_UUID_2, remaining: "permanent", name: "Griefer Bravo" },
          { identityId: SYNTHETIC_UUID_3, remaining: "600s" },
        ],
      });
    });

    it("parses ban list page 2", () => {
      expect(parseArmaReforgerBans(BAN_LIST_PAGE_2, 2)).toEqual({
        ok: true,
        page: 2,
        bans: [
          { identityId: SYNTHETIC_UUID_4, remaining: "86400s", name: "Griefer Delta" },
          { identityId: SYNTHETIC_UUID_5 },
        ],
      });
    });

    it("replaces U+2028 and control characters in a banned name", () => {
      const page = `Ban list (page 1):\n${SYNTHETIC_UUID_1} ; 60s ; A\u2028B\tC`;
      expect(parseArmaReforgerBans(page, 1)).toEqual({
        ok: true,
        page: 1,
        bans: [{ identityId: SYNTHETIC_UUID_1, remaining: "60s", name: "A\uFFFDB\uFFFDC" }],
      });
    });

    it("parses an empty ban list page", () => {
      expect(parseArmaReforgerBans(banListEmpty(3), 3)).toEqual({
        ok: true,
        page: 3,
        bans: [],
      });
    });

    it("returns ambiguous on unknown answers, page mismatches, or bad UUIDs", () => {
      for (const [answer, page] of [
        [UNKNOWN_ANSWER, 1],
        ["", 1],
        [BAN_LIST_PAGE_1, 2],
        ["Ban list (page 0):", undefined],
        ["Ban list (page 41):", undefined],
        ["Ban list (page 1):\nnot-a-uuid ; 60s ; Bad", 1],
      ] as const) {
        expect(parseArmaReforgerBans(answer, page), `${answer} @ ${page}`).toEqual({
          ok: false,
          code: "ambiguous",
        });
      }
    });

    it("accepts up to 256 entries and treats 257 as ambiguous", () => {
      const ok256 = parseArmaReforgerBans(banListOfCount(1, 256), 1);
      expect(ok256.ok).toBe(true);
      if (ok256.ok) expect(ok256.bans).toHaveLength(256);

      expect(parseArmaReforgerBans(banListOfCount(1, 257), 1)).toEqual({
        ok: false,
        code: "ambiguous",
      });
    });
  });
});

describe("arma-reforger dialect command lines and execution", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("players.list sends #players and redacts returned player names", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => reply(ackWith(d.seq ?? 0, PLAYERS_THREE)),
      },
      "players.list",
      {},
      { redact: (text) => text.replace("Bravo", "[redacted]") },
    );
    expect(fake.commands.map((c) => c.body)).toEqual(["#players"]);
    expect(result).toEqual({
      ok: true,
      receipt: "answered",
      answerLength: PLAYERS_THREE.length,
      players: [
        { playerId: 1, name: "Player Alpha" },
        { playerId: 17, name: "Player [redacted]" },
        { playerId: 42, name: "Player Charlie" },
      ],
    });
  });

  it("resolvePlayerCheck compares redact(entry.name) against playerName", async () => {
    const secretTag = fakeSecret("generic-password", "player-name-mask").replace("-", "");
    const roster = playersAnswer([{ playerId: 17, name: `Player ${secretTag}` }]);
    const mask = (text: string) => text.replaceAll(secretTag, "[redacted]");

    // Matching the redacted name returned by players.list succeeds.
    const matched = await runDialect(
      {
        login: accept,
        command: (d) =>
          d.body === "#players" ? reply(ackWith(d.seq ?? 0, roster)) : reply(ack(d.seq ?? 0)),
      },
      "players.kick",
      { playerId: 17, playerName: "Player [redacted]" },
      { redact: mask },
    );
    expect(matched.result).toEqual(ROSTER_ACK);
    expect(matched.fake.commands.map((c) => c.body)).toEqual(["#players", "#kick 17"]);

    // Sending the raw unredacted name does not match the redacted name and sends nothing.
    const unredacted = await runDialect(
      {
        login: accept,
        command: (d) =>
          d.body === "#players" ? reply(ackWith(d.seq ?? 0, roster)) : reply(ack(d.seq ?? 0)),
      },
      "players.kick",
      { playerId: 17, playerName: `Player ${secretTag}` },
      { redact: mask },
    );
    expect(unredacted.result).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });
    expect(unredacted.fake.commands.map((c) => c.body)).toEqual(["#players"]);
  });

  it("players.list accepts a roster delivered as a BERCon server message", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) =>
          reply(
            ack(d.seq ?? 0),
            serverMessage(0, "unrelated console log"),
            serverMessage(1, PLAYERS_THREE),
          ),
      },
      "players.list",
    );
    expect(fake.commands.map((c) => c.body)).toEqual(["#players"]);
    expect(result).toMatchObject({ ok: true, receipt: "answered" });
    expect(result.players).toHaveLength(3);
  });

  it("players.list reads a full server: 128 players with 20-character names", async () => {
    const roster = playersAnswer(
      Array.from({ length: 128 }, (_, index) => ({
        playerId: index + 1,
        name: `Player ${index + 1} `.padEnd(20, "x"),
      })),
    );
    expect(Buffer.byteLength(roster)).toBeGreaterThan(RCON_LIMITS.maxAnswerBytes.source);
    const size = Math.ceil(roster.length / RCON_LIMITS.maxAnswerParts);
    const answers: ((seq: number) => FakeOut[])[] = [
      (seq) => reply(ackWith(seq, roster)),
      (seq) =>
        reply(
          ...Array.from({ length: RCON_LIMITS.maxAnswerParts }, (_, index) =>
            part(
              seq,
              RCON_LIMITS.maxAnswerParts,
              index,
              roster.slice(index * size, (index + 1) * size),
            ),
          ),
        ),
      (seq) => reply(ack(seq), serverMessage(0, roster)),
    ];
    for (const answer of answers) {
      const { result } = await runDialect(
        { login: accept, command: (d) => answer(d.seq ?? 0) },
        "players.list",
      );
      expect(result).toMatchObject({ ok: true, answerLength: roster.length });
      expect(result.players).toHaveLength(128);
      // The game agents' bound on one message.
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(65_536);
    }
  });

  it("players.kick sends #players then #kick <playerId>", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) =>
          d.body === "#players"
            ? reply(ackWith(d.seq ?? 0, PLAYERS_THREE))
            : reply(ack(d.seq ?? 0)),
      },
      "players.kick",
      { playerId: 17, playerName: "Player Bravo" },
    );
    expect(fake.commands.map((c) => c.body)).toEqual(["#players", "#kick 17"]);
    expect(result).toEqual(ROSTER_ACK);
  });

  it("players.ban sends #players then #ban create <playerId> <durationSeconds>", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) =>
          d.body === "#players"
            ? reply(ackWith(d.seq ?? 0, PLAYERS_THREE))
            : reply(ack(d.seq ?? 0)),
      },
      "players.ban",
      { playerId: 17, playerName: "Player Bravo", durationSeconds: 3600 },
    );
    expect(fake.commands.map((c) => c.body)).toEqual(["#players", "#ban create 17 3600"]);
    expect(result).toEqual(ROSTER_ACK);
  });

  it("players.ban-permanent sends #players then #ban create <playerId> 0", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) =>
          d.body === "#players"
            ? reply(ackWith(d.seq ?? 0, PLAYERS_THREE))
            : reply(ack(d.seq ?? 0)),
      },
      "players.ban-permanent",
      { playerId: 42, playerName: "Player Charlie" },
    );
    expect(fake.commands.map((c) => c.body)).toEqual(["#players", "#ban create 42 0"]);
    expect(result).toEqual(ROSTER_ACK);
  });

  it("bans.list sends #ban list <page> and redacts returned names", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1)),
      },
      "bans.list",
      { page: 1 },
      { redact: (text) => text.replace("Alpha", "[redacted]") },
    );
    expect(fake.commands.map((c) => c.body)).toEqual(["#ban list 1"]);
    expect(result).toEqual({
      ok: true,
      receipt: "answered",
      answerLength: BAN_LIST_PAGE_1.length,
      page: 1,
      bans: [
        { identityId: SYNTHETIC_UUID_1, remaining: "3600s", name: "Griefer [redacted]" },
        { identityId: SYNTHETIC_UUID_2, remaining: "permanent", name: "Griefer Bravo" },
        { identityId: SYNTHETIC_UUID_3, remaining: "600s" },
      ],
    });
  });

  it("bans.remove checks the given page and its neighbours, then sends #ban remove <identityId>", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_2));
          if (d.body === "#ban list 3") return reply(ackWith(d.seq ?? 0, banListEmpty(3)));
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      { identityId: SYNTHETIC_UUID_4, page: 2 },
    );
    expect(fake.commands.map((c) => c.body)).toEqual([
      "#ban list 1",
      "#ban list 2",
      "#ban list 3",
      `#ban remove ${SYNTHETIC_UUID_4}`,
    ]);
    expect(result).toEqual(BANS_ACK);
  });

  it("bans.remove sends the server-listed identityId casing rather than the caller's casing", async () => {
    const serverUuid = "AaBbCcDd-1111-4111-8111-111111111111";
    const callerUuid = serverUuid.toLowerCase();
    const page1 = `Ban list (page 1):\n${serverUuid} ; 3600s ; Griefer Case`;

    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, page1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, banListEmpty(2)));
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      { identityId: callerUuid, page: 1 },
    );
    expect(result).toEqual(BANS_ACK);
    expect(fake.commands.at(-1)?.body).toBe(`#ban remove ${serverUuid}`);
  });

  it("bans.remove builds its acting command only when it is sent, after the ban list was read", async () => {
    const serverUuid = "AaBbCcDd-1111-4111-8111-111111111111";
    const callerUuid = serverUuid.toLowerCase();
    const page1 = `Ban list (page 1):\n${serverUuid} ; 3600s ; Griefer Case`;
    let beforeReads: string | undefined;
    const sent: string[] = [];
    const dialect = createArmaReforgerDialect({
      adapter: {
        protocol: "bercon",
        version: 1,
        async runSession(steps) {
          beforeReads = steps.at(-1)?.command;
          const results: RconResult[] = [];
          for (const step of steps) {
            sent.push(step.command);
            const res: RconResult = step.command.startsWith("#ban list")
              ? {
                  receipt: "answered",
                  answer: step.command === "#ban list 1" ? page1 : banListEmpty(2),
                }
              : { receipt: "acknowledged" };
            results.push(res);
            if (step.check?.(res)?.stop) break;
          }
          return results;
        },
      },
      redact: defaultRedact,
    });
    const result = await dialect.run(
      "bans.remove",
      { identityId: callerUuid, page: 1 },
      { password: PASSWORD },
    );
    // Read before the ban list, the command still has the caller's casing; sent, the server's.
    expect(beforeReads).toBe(`#ban remove ${callerUuid}`);
    expect(sent).toEqual(["#ban list 1", "#ban list 2", `#ban remove ${serverUuid}`]);
    expect(result).toEqual(BANS_ACK);
  });

  it("bans.remove succeeds when a ban shifted to a neighbour page", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_2));
          if (d.body === "#ban list 3") return reply(ackWith(d.seq ?? 0, banListEmpty(3)));
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      // Caller saw it on page 2, but earlier bans expired and it shifted to page 1.
      { identityId: SYNTHETIC_UUID_2, page: 2 },
    );
    expect(fake.commands.map((c) => c.body)).toEqual([
      "#ban list 1",
      "#ban list 2",
      "#ban list 3",
      `#ban remove ${SYNTHETIC_UUID_2}`,
    ]);
    expect(result).toEqual(BANS_ACK);
  });

  it("bans.remove clamps neighbour pages to 1..40", async () => {
    const page1 = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_2));
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      { identityId: SYNTHETIC_UUID_1, page: 1 },
    );
    expect(page1.fake.commands.map((c) => c.body)).toEqual([
      "#ban list 1",
      "#ban list 2",
      `#ban remove ${SYNTHETIC_UUID_1}`,
    ]);
    expect(page1.result.ok).toBe(true);

    const page40 = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 39") return reply(ackWith(d.seq ?? 0, banListEmpty(39)));
          if (d.body === "#ban list 40") {
            return reply(
              ackWith(d.seq ?? 0, `Ban list (page 40):\n${SYNTHETIC_UUID_5} ; permanent`),
            );
          }
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      { identityId: SYNTHETIC_UUID_5, page: 40 },
    );
    expect(page40.fake.commands.map((c) => c.body)).toEqual([
      "#ban list 39",
      "#ban list 40",
      `#ban remove ${SYNTHETIC_UUID_5}`,
    ]);
    expect(page40.result.ok).toBe(true);
  });

  it("maps answered with unrecognized text on acting commands to ok: false with a sent/verify message", async () => {
    const rawServerText = "Permission denied for command";
    const cases: [string, Record<string, unknown>, (body: string, seq: number) => FakeOut[]][] = [
      [
        "players.kick",
        { playerId: 17, playerName: "Player Bravo" },
        (body, seq) =>
          body === "#players"
            ? reply(ackWith(seq, PLAYERS_THREE))
            : reply(ackWith(seq, rawServerText)),
      ],
      [
        "players.ban",
        { playerId: 17, playerName: "Player Bravo", durationSeconds: 600 },
        (body, seq) =>
          body === "#players"
            ? reply(ackWith(seq, PLAYERS_THREE))
            : reply(ackWith(seq, rawServerText)),
      ],
      [
        "players.ban-permanent",
        { playerId: 17, playerName: "Player Bravo" },
        (body, seq) =>
          body === "#players"
            ? reply(ackWith(seq, PLAYERS_THREE))
            : reply(ackWith(seq, rawServerText)),
      ],
      [
        "bans.remove",
        { identityId: SYNTHETIC_UUID_1, page: 1 },
        (body, seq) => {
          if (body === "#ban list 1") return reply(ackWith(seq, BAN_LIST_PAGE_1));
          if (body === "#ban list 2") return reply(ackWith(seq, banListEmpty(2)));
          return reply(ackWith(seq, rawServerText));
        },
      ],
    ];

    for (const [handler, args, command] of cases) {
      const { result } = await runDialect(
        { login: accept, command: (d) => command(d.body, d.seq ?? 0) },
        handler,
        args,
      );
      expect(result, handler).toMatchObject({
        ok: false,
        receipt: "answered",
        code: "ambiguous",
        answerLength: rawServerText.length,
      });
      expect(String(result.error)).toContain("sent");
      expect(String(result.error)).toContain("verify");
      expect(JSON.stringify(result)).not.toContain(rawServerText);
    }
  });

  it("never lets spaces, quotes, #, ; or newlines from playerName reach any command line", async () => {
    const printableNames = [
      "Name With Spaces",
      'Quoted "Player" Name',
      "Single 'Quote' Name",
      "Hash #shutdown Name",
      "Semi; #ban create 1 0",
      "All \"of\" 'them' #1; #restart",
    ];
    for (const playerName of printableNames) {
      const roster = playersAnswer([{ playerId: 17, name: playerName }]);
      for (const [handler, extra, expectedLine] of [
        ["players.kick", {}, "#kick 17"],
        ["players.ban", { durationSeconds: 600 }, "#ban create 17 600"],
        ["players.ban-permanent", {}, "#ban create 17 0"],
      ] as const) {
        const { fake, result } = await runDialect(
          {
            login: accept,
            command: (d) =>
              d.body === "#players" ? reply(ackWith(d.seq ?? 0, roster)) : reply(ack(d.seq ?? 0)),
          },
          handler,
          { playerId: 17, playerName, ...extra },
        );
        expect(result.ok).toBe(true);
        expect(fake.commands.map((c) => c.body)).toEqual(["#players", expectedLine]);
        for (const cmd of fake.commands) {
          expect(cmd.body).not.toContain(playerName);
        }
      }
    }

    // Names with newlines or other control characters are refused before any socket opens.
    for (const badName of ["Line1\n#shutdown", "Line1\r\n#kick 1", "Tab\tName", "Null\0Name"]) {
      const { fake, result } = await runDialect({ login: accept }, "players.kick", {
        playerId: 17,
        playerName: badName,
      });
      expect(result).toMatchObject({ ok: false, receipt: "none", code: "invalid-args" });
      expect(fake.sockets).toBe(0);
      expect(fake.commands).toEqual([]);
    }
  });
});

describe("arma-reforger resolving (no acting command sent on refusal)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("player is gone -> player-gone, fake records no acting command", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => reply(ackWith(d.seq ?? 0, PLAYERS_THREE)),
      },
      "players.kick",
      { playerId: 99, playerName: "Ghost" },
    );
    expect(result).toMatchObject({ ok: false, receipt: "none", code: "player-gone" });
    expect(fake.commands.map((c) => c.body)).toEqual(["#players"]);
  });

  it("id has another name -> player-changed, fake records no acting command", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => reply(ackWith(d.seq ?? 0, PLAYERS_THREE)),
      },
      "players.ban",
      { playerId: 17, playerName: "Player Alpha", durationSeconds: 300 },
    );
    expect(result).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });
    expect(fake.commands.map((c) => c.body)).toEqual(["#players"]);
  });

  it("id appears twice -> ambiguous, fake records no acting command", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => reply(ackWith(d.seq ?? 0, PLAYERS_DUPLICATE_ID)),
      },
      "players.kick",
      { playerId: 17, playerName: "Player Bravo" },
    );
    expect(result).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(fake.commands.map((c) => c.body)).toEqual(["#players"]);
  });

  it("unknown roster answer -> ambiguous, fake records no acting command", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => reply(ackWith(d.seq ?? 0, UNKNOWN_ANSWER)),
      },
      "players.ban-permanent",
      { playerId: 17, playerName: "Player Bravo" },
    );
    expect(result).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(fake.commands.map((c) => c.body)).toEqual(["#players"]);
  });

  it("two players of the same name with different ids -> the given id decides", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) =>
          d.body === "#players"
            ? reply(ackWith(d.seq ?? 0, PLAYERS_DUPLICATE_NAME))
            : reply(ack(d.seq ?? 0)),
      },
      "players.kick",
      { playerId: 20, playerName: "Twin Name" },
    );
    expect(result).toEqual(ROSTER_ACK);
    expect(fake.commands.map((c) => c.body)).toEqual(["#players", "#kick 20"]);
  });

  it("two names that read the same once cleaned -> the given id decides", async () => {
    const roster = playersAnswer([
      { playerId: 10, name: "Al\tpha" },
      { playerId: 20, name: "Al\u0007pha" },
      { playerId: 30, name: "Bravo" },
    ]);
    const kick = (args: Record<string, unknown>) =>
      runDialect(
        {
          login: accept,
          command: (d) =>
            d.body === "#players" ? reply(ackWith(d.seq ?? 0, roster)) : reply(ack(d.seq ?? 0)),
        },
        "players.kick",
        args,
      );
    const second = await kick({ playerId: 20, playerName: "Al\uFFFDpha" });
    expect(second.result).toEqual(ROSTER_ACK);
    expect(second.fake.commands.map((c) => c.body)).toEqual(["#players", "#kick 20"]);

    // The name alone never picks a player: another id under it is someone else.
    for (const [playerId, code] of [
      [30, "player-changed"],
      [40, "player-gone"],
    ] as const) {
      const other = await kick({ playerId, playerName: "Al\uFFFDpha" });
      expect(other.result).toMatchObject({ ok: false, receipt: "none", code });
      expect(other.fake.commands.map((c) => c.body)).toEqual(["#players"]);
    }
  });

  it("unban whose id is on no read page -> ban-gone, fake records no acting command", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_2));
          if (d.body === "#ban list 3") return reply(ackWith(d.seq ?? 0, banListEmpty(3)));
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      { identityId: SYNTHETIC_UUID_ABSENT, page: 2 },
    );
    expect(result).toMatchObject({ ok: false, receipt: "none", code: "ban-gone" });
    expect(fake.commands.map((c) => c.body)).toEqual(["#ban list 1", "#ban list 2", "#ban list 3"]);
  });

  it("unban whose id appears twice across read pages -> ambiguous, fake records no acting command", async () => {
    const dupPage2 = `Ban list (page 2):\n${SYNTHETIC_UUID_1} ; 3600s ; Duplicate`;
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, dupPage2));
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      { identityId: SYNTHETIC_UUID_1, page: 1 },
    );
    expect(result).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(fake.commands.map((c) => c.body)).toEqual(["#ban list 1", "#ban list 2"]);
  });

  it("surfaces the stopping step's code even if an adapter returns truncated results", async () => {
    const kickGone = createArmaReforgerDialect({
      adapter: truncatingAdapter(() => ({ receipt: "answered", answer: PLAYERS_THREE })),
      redact: defaultRedact,
    });
    expect(
      await kickGone.run(
        "players.kick",
        { playerId: 99, playerName: "Ghost" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-gone" });

    const banGone = createArmaReforgerDialect({
      adapter: truncatingAdapter((step) => ({
        receipt: "answered",
        answer: step.command === "#ban list 1" ? BAN_LIST_PAGE_1 : BAN_LIST_PAGE_2,
      })),
      redact: defaultRedact,
    });
    expect(
      await banGone.run(
        "bans.remove",
        { identityId: SYNTHETIC_UUID_ABSENT, page: 1 },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "ban-gone" });

    const banAmbiguous = createArmaReforgerDialect({
      adapter: truncatingAdapter(() => ({ receipt: "answered", answer: UNKNOWN_ANSWER })),
      redact: defaultRedact,
    });
    expect(
      await banAmbiguous.run(
        "bans.remove",
        { identityId: SYNTHETIC_UUID_1, page: 1 },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });

    const readTimedOut = createArmaReforgerDialect({
      adapter: truncatingAdapter(() => ({ receipt: "unknown", code: "timeout-after-send" })),
      redact: defaultRedact,
    });
    expect(
      await readTimedOut.run(
        "players.kick",
        { playerId: 17, playerName: "Player Bravo" },
        { password: PASSWORD },
      ),
    ).toEqual({
      ok: false,
      receipt: "none",
      code: "timeout-after-send",
      error: "The game didn't answer the roster read, so nothing was changed; try again.",
    });
  });
});

describe("arma-reforger argument validation and receipts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("validates PLAYER_PARAMS.playerName with Unicode property escapes (accepts Player Alpha, rejects control chars like \\u0007)", () => {
    const kickParams = ARMA_REFORGER_HANDLERS["players.kick"].params;
    expect(checkControlArgs(kickParams, { playerId: 1, playerName: "Player Alpha" })).toEqual({
      ok: true,
      args: { playerId: 1, playerName: "Player Alpha" },
    });
    expect(checkControlArgs(kickParams, { playerId: 1, playerName: "Jörg" }).ok).toBe(true);
    expect(checkControlArgs(kickParams, { playerId: 1, playerName: "a\u0007" }).ok).toBe(false);
  });

  it("accepts UUID identityId (lowercase or uppercase, length 36) and refuses anything else with invalid-args", async () => {
    const upper = SYNTHETIC_UUID_1.toUpperCase();
    const okUpper = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_2));
          return reply(ack(d.seq ?? 0));
        },
      },
      "bans.remove",
      { identityId: upper, page: 1 },
    );
    expect(okUpper.result).toEqual(BANS_ACK);
    // Server listed lowercase SYNTHETIC_UUID_1, so the wire command uses the server-listed casing.
    expect(okUpper.fake.commands.at(-1)?.body).toBe(`#ban remove ${SYNTHETIC_UUID_1}`);

    const badIds = [
      "",
      "not-a-uuid",
      "11111111-1111-4111-8111-11111111111", // 35 chars
      "11111111-1111-4111-8111-1111111111111", // 37 chars
      "11111111-1111-4111-8111-11111111111g", // non-hex
      `${SYNTHETIC_UUID_1} #shutdown`,
      `${SYNTHETIC_UUID_1}\n#shutdown`,
      `${SYNTHETIC_UUID_1};#restart`,
    ];
    for (const identityId of badIds) {
      const { fake, result } = await runDialect({ login: accept }, "bans.remove", {
        identityId,
        page: 1,
      });
      expect(result, identityId).toMatchObject({
        ok: false,
        receipt: "none",
        code: "invalid-args",
      });
      expect(fake.sockets).toBe(0);
    }
  });

  it("refuses out-of-range or unknown arguments with invalid-args without opening a socket", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["players.list", { extra: 1 }],
      ["players.kick", { playerId: -1, playerName: "A" }],
      ["players.kick", { playerId: 2_147_483_648, playerName: "A" }],
      ["players.kick", { playerId: 1.5, playerName: "A" }],
      ["players.kick", { playerId: 1, playerName: "a\u2028b" }],
      ["players.kick", { playerId: 1, playerName: "a\u2029b" }],
      ["players.kick", { playerId: 1, playerName: "a\u202Eb" }],
      ["players.kick", { playerId: 1, playerName: "a\u2066b" }],
      ["players.kick", { playerId: 1, playerName: "a".repeat(65) }],
      ["players.ban", { playerId: 1, playerName: "A", durationSeconds: 0 }],
      ["players.ban", { playerId: 1, playerName: "A", durationSeconds: 59 }],
      ["players.ban", { playerId: 1, playerName: "A", durationSeconds: 31_536_001 }],
      ["bans.list", { page: 0 }],
      ["bans.list", { page: 41 }],
      ["bans.remove", { identityId: SYNTHETIC_UUID_1, page: 0 }],
      ["bans.remove", { identityId: SYNTHETIC_UUID_1, page: 41 }],
    ];
    for (const [handler, args] of cases) {
      const { fake, result } = await runDialect({ login: accept }, handler, args);
      expect(result, `${handler} ${JSON.stringify(args)}`).toMatchObject({
        ok: false,
        receipt: "none",
        code: "invalid-args",
      });
      expect(fake.sockets).toBe(0);
    }
  });

  it("cleans U+2028/U+2029/bidi controls, allows empty names, cuts >64-char names, and refuses slot kick when cut (T9119)", async () => {
    const longName = "X".repeat(70);
    const bidiName = "Al\u2028\u2029\u202A\u202E\u2066\u2069ice";
    const roster = playersAnswer([
      { playerId: 1, name: bidiName },
      { playerId: 2, name: "" },
      { playerId: 3, name: longName },
    ]);

    const command = (d: { body: string; seq?: number }) =>
      d.body === "#players" ? reply(ackWith(d.seq ?? 0, roster)) : reply(ack(d.seq ?? 0));

    const listed = await runDialect({ login: accept, command }, "players.list", {});
    expect(listed.result).toMatchObject({
      ok: true,
      players: [
        { playerId: 1, name: "Al\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFDice" },
        { playerId: 2, name: "" },
        { playerId: 3, name: "X".repeat(64) },
      ],
    });

    // Empty name works on both sides.
    const emptyKick = await runDialect({ login: accept, command }, "players.kick", {
      playerId: 2,
      playerName: "",
    });
    expect(emptyKick.result).toMatchObject({ ok: true, receipt: "acknowledged" });

    // Slot id + name cut to 64 chars fails closed as ambiguous without sending #kick.
    const cutKick = await runDialect({ login: accept, command }, "players.kick", {
      playerId: 3,
      playerName: "X".repeat(64),
    });
    expect(cutKick.result).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(cutKick.fake.commands.map((c) => c.body)).toEqual(["#players"]);
  });

  it("reports unknown receipt when the acting command gets no answer, never sending it twice", async () => {
    const { fake, result } = await runDialect(
      {
        login: accept,
        command: (d) => (d.body === "#players" ? reply(ackWith(d.seq ?? 0, PLAYERS_THREE)) : []),
      },
      "players.kick",
      { playerId: 17, playerName: "Player Bravo" },
    );
    expect(result).toMatchObject({ ok: false, receipt: "unknown", code: "timeout-after-send" });
    expect(result.error).toBe("The command was sent and may have run; read the roster first.");
    expect(fake.commands.map((c) => c.body)).toEqual(["#players", "#kick 17"]);
  });

  it("says a malformed answer to a sent command may have run, whatever its code", async () => {
    const { result } = await runDialect(
      {
        login: accept,
        command: (d) =>
          d.body === "#players"
            ? reply(ackWith(d.seq ?? 0, PLAYERS_THREE))
            : reply(withBadCrc(ack(d.seq ?? 0))),
      },
      "players.ban-permanent",
      { playerId: 17, playerName: "Player Bravo" },
    );
    expect(result).toEqual({
      ok: false,
      receipt: "unknown",
      code: "malformed",
      error: "The command was sent and may have run; read the roster first.",
    });
  });

  it("never says a command was sent when the read before it got no usable answer", async () => {
    for (const [read, code] of [
      [() => [], "timeout-after-send"],
      [(seq: number) => reply(withBadCrc(ack(seq))), "malformed"],
    ] as const) {
      for (const [handler, args, kind, lines] of [
        ["players.kick", { playerId: 17, playerName: "Player Bravo" }, "roster", ["#players"]],
        ["bans.remove", { identityId: SYNTHETIC_UUID_1, page: 1 }, "ban list", ["#ban list 1"]],
      ] as const) {
        const { fake, result } = await runDialect(
          { login: accept, command: (d) => read(d.seq ?? 0) },
          handler,
          args,
        );
        expect(result).toEqual({
          ok: false,
          receipt: "none",
          code,
          error: `The game didn't answer the ${kind} read, so nothing was changed; try again.`,
        });
        expect(fake.commands.map((c) => c.body)).toEqual(lines);
      }
    }
  });

  it("names the ban list when an unban may have run", async () => {
    const { result } = await runDialect(
      {
        login: accept,
        command: (d) => {
          if (d.body === "#ban list 1") return reply(ackWith(d.seq ?? 0, BAN_LIST_PAGE_1));
          if (d.body === "#ban list 2") return reply(ackWith(d.seq ?? 0, banListEmpty(2)));
          return [];
        },
      },
      "bans.remove",
      { identityId: SYNTHETIC_UUID_1, page: 1 },
    );
    expect(result).toMatchObject({ ok: false, receipt: "unknown", code: "timeout-after-send" });
    expect(result.error).toBe("The command was sent and may have run; read the ban list first.");
  });

  it("says a roster read that got no answer changed nothing", async () => {
    const { result } = await runDialect({ login: accept, command: () => [] }, "players.list");
    expect(result).toEqual({
      ok: false,
      receipt: "unknown",
      code: "timeout-after-send",
      error: "The game didn't answer the roster read, so nothing was changed; try again.",
    });
  });

  it("reports none receipt on refused login without sending any command", async () => {
    const { fake, result } = await runDialect(
      { login: () => reply(loginRefused()) },
      "players.kick",
      { playerId: 17, playerName: "Player Bravo" },
    );
    expect(result).toMatchObject({ ok: false, receipt: "none", code: "login-refused" });
    expect(fake.commands).toEqual([]);
  });

  it("preserves leading spaces after exact ` ; ` and rejects missing spaces around `;` (finding 13), and redacts a player named `key: x` (finding 9)", async () => {
    expect(parseArmaReforgerPlayers(`Players on server:\n1;${SYNTHETIC_UUID_1};Alice`)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    expect(
      parseArmaReforgerPlayers(`Players on server:\n1 ; ${SYNTHETIC_UUID_1} ;  Leading`),
    ).toEqual({
      ok: true,
      players: [{ playerId: 1, name: " Leading" }],
    });

    const keyRoster = `Players on server:\n1 ; ${SYNTHETIC_UUID_1} ; key: x`;
    const { result } = await runDialect(
      { login: accept, command: (d) => reply(ackWith(d.seq ?? 0, keyRoster)) },
      "players.list",
      {},
      {
        redact: (text) => text.replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]"),
      },
    );
    expect(result).toMatchObject({
      ok: true,
      players: [{ playerId: 1, name: "key: [REDACTED]" }],
    });
  });
});
