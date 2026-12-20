import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  serverMessage,
} from "../__fixtures__/bercon/packets";
import { type FakeBerconScript, FakeBerconServer, type FakeOut } from "../__fixtures__/fake-bercon";
import { RCON_LIMITS } from "../adapter";
import { berconAdapter } from "../bercon";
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
  const dialect = createArmaReforgerDialect({ adapter, ...options });
  const pending = dialect.run(handler, args, { password: PASSWORD });
  await vi.advanceTimersByTimeAsync(TIMEOUT * 5 + WINDOW * 4);
  const result = await pending;
  expect(JSON.stringify(result)).not.toContain(PASSWORD);
  return { fake, result };
}

describe("arma-reforger dialect metadata and capabilities", () => {
  it("declares bercon, armarserver, FR-9150 permissions, and announce as unsupported", () => {
    expect(ARMA_REFORGER_DIALECT).toEqual({
      protocol: "bercon",
      nativeServerScript: "armarserver",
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

  it("reports announce as unsupported and returns no-handler without sending anything", async () => {
    const fake = new FakeBerconServer({ login: accept });
    const adapter = berconAdapter({
      createUdpSocket: fake.createUdpSocket,
      host: HOST,
      port: PORT,
    });
    const dialect = createArmaReforgerDialect({ adapter });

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
      players: [
        { playerId: 1, name: "Player Alpha" },
        { playerId: 17, name: "Player [redacted]" },
        { playerId: 42, name: "Player Charlie" },
      ],
    });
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
    expect(result).toEqual({ ok: true, receipt: "acknowledged" });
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
    expect(result).toEqual({ ok: true, receipt: "acknowledged" });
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
    expect(result).toEqual({ ok: true, receipt: "acknowledged" });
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
    expect(result).toEqual({ ok: true, receipt: "acknowledged" });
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
    expect(result).toEqual({ ok: true, receipt: "acknowledged" });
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
    expect(result).toEqual({ ok: true, receipt: "acknowledged" });
    expect(fake.commands.map((c) => c.body)).toEqual(["#players", "#kick 20"]);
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
});

describe("arma-reforger argument validation and receipts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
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
    expect(okUpper.result).toEqual({ ok: true, receipt: "acknowledged" });
    expect(okUpper.fake.commands.at(-1)?.body).toBe(`#ban remove ${upper}`);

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
      ["players.kick", { playerId: 1, playerName: "" }],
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
    expect(String(result.error)).toContain("roster");
    expect(fake.commands.map((c) => c.body)).toEqual(["#players", "#kick 17"]);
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
});
