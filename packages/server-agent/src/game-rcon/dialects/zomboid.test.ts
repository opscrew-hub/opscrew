import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, loginAccepted } from "../__fixtures__/source/packets";
import {
  ZOMBOID_KICK_MISSING,
  ZOMBOID_KICK_OK,
  ZOMBOID_KICK_PROTECTED,
  ZOMBOID_PLAYERS_AFTER_KICK_JANE,
  ZOMBOID_PLAYERS_COUNT_MISMATCH,
  ZOMBOID_PLAYERS_EMPTY,
  ZOMBOID_PLAYERS_SUBSTRING_SHARED,
  ZOMBOID_PLAYERS_TWO,
  ZOMBOID_PLAYERS_UNSAFE,
} from "../__fixtures__/zomboid/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import { nameEntryId } from "./name-arg";
import {
  createZomboidDialect,
  parseZomboidPlayers,
  ZOMBOID_DIALECT,
  ZOMBOID_NAME_ARG,
} from "./zomboid";

const PASSWORD = fakeSecret("generic-password", "zomboid-dialect").replaceAll("-", "");
const redact = (text: string) =>
  text
    .replaceAll(PASSWORD, "[REDACTED]")
    .replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]");

function fakeAdapter(answerFn: (command: string) => RconResult): {
  adapter: RconAdapter;
  commands: string[];
} {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter("source", async (command) => {
    commands.push(command);
    return answerFn(command);
  });
  return { adapter, commands };
}

/** Extracts the double-quoted name from `kickuser "<name>" -r "Kicked"` without unescaping. */
function decodeZomboidKickName(line: string): string | undefined {
  const m = /^kickuser "([^"\\]*)" -r "Kicked"$/.exec(line);
  return m?.[1];
}

describe("parseZomboidPlayers (T9134)", () => {
  it("parses empty and populated rosters preserving spaces and ordinary names like key: x", () => {
    expect(parseZomboidPlayers(ZOMBOID_PLAYERS_EMPTY)).toEqual({ ok: true, players: [] });
    expect(parseZomboidPlayers(ZOMBOID_PLAYERS_TWO)).toEqual({
      ok: true,
      players: [
        { playerId: nameEntryId("Jane Doe"), name: "Jane Doe", rawName: "Jane Doe" },
        { playerId: nameEntryId("key: x"), name: "key: x", rawName: "key: x" },
      ],
    });
    // Leading/trailing spaces are preserved verbatim
    expect(parseZomboidPlayers("Players connected (1): \n- Alice \n")).toEqual({
      ok: true,
      players: [{ playerId: nameEntryId(" Alice "), name: " Alice ", rawName: " Alice " }],
    });
  });

  it("fails closed when the count line disagrees with the rows", () => {
    expect(parseZomboidPlayers(ZOMBOID_PLAYERS_COUNT_MISMATCH)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    // A name with a newline creates a count mismatch
    expect(parseZomboidPlayers("Players connected (1): \n-Jane\n-Fake\n")).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });
});

describe("createZomboidDialect (T9134)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("declares source over TCP, Docker + pzserver, nameArg (quoted, no escape, case-insensitive-substring), and no ban handlers", () => {
    expect(ZOMBOID_DIALECT.protocol).toBe("source");
    expect(ZOMBOID_DIALECT.transport).toBe("tcp");
    expect(ZOMBOID_DIALECT.docker).toBe(true);
    expect(ZOMBOID_DIALECT.nativeServerScripts).toEqual(["pzserver"]);
    expect(ZOMBOID_DIALECT.nameArg).toEqual(ZOMBOID_NAME_ARG);
    expect(ZOMBOID_DIALECT.unsupported).toEqual([
      "announce",
      "players.ban",
      "players.ban-permanent",
      "bans.list",
      "bans.remove",
    ]);
  });

  it("runs quoted kickuser via T9123, round-trips the raw name verbatim, and proves the kick by a second list", async () => {
    let listCalls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "players") {
        listCalls += 1;
        return {
          receipt: "answered",
          answer: listCalls === 1 ? ZOMBOID_PLAYERS_TWO : ZOMBOID_PLAYERS_AFTER_KICK_JANE,
        };
      }
      return { receipt: "answered", answer: ZOMBOID_KICK_OK };
    });
    const dialect = createZomboidDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: nameEntryId("Jane Doe"), playerName: "Jane Doe" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual(["players", 'kickuser "Jane Doe" -r "Kicked"', "players"]);
    expect(decodeZomboidKickName(commands[1] ?? "")).toBe("Jane Doe");

    // Protected or missing user replies fail closed without calling a second players read
    const missing = fakeAdapter((cmd) =>
      cmd === "players"
        ? { receipt: "answered", answer: ZOMBOID_PLAYERS_TWO }
        : { receipt: "answered", answer: ZOMBOID_KICK_MISSING },
    );
    expect(
      await createZomboidDialect({ adapter: missing.adapter, redact }).run(
        "players.kick",
        { playerId: nameEntryId("Jane Doe"), playerName: "Jane Doe" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "player-gone" });

    const prot = fakeAdapter((cmd) =>
      cmd === "players"
        ? { receipt: "answered", answer: ZOMBOID_PLAYERS_TWO }
        : { receipt: "answered", answer: ZOMBOID_KICK_PROTECTED },
    );
    expect(
      await createZomboidDialect({ adapter: prot.adapter, redact }).run(
        "players.kick",
        { playerId: nameEntryId("Jane Doe"), playerName: "Jane Doe" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "failed" });
  });

  it('refuses ", \\, ;, leading "-", numeric names as name-unsafe and substring collisions as name-shared with zero acting commands', async () => {
    const unsafe = fakeAdapter(() => ({ receipt: "answered", answer: ZOMBOID_PLAYERS_UNSAFE }));
    const dUnsafe = createZomboidDialect({ adapter: unsafe.adapter, redact });
    for (const badName of ['Bad"Quote', "Bad\\Slash", "Bad;Semi", "12345"]) {
      expect(
        await dUnsafe.run(
          "players.kick",
          { playerId: nameEntryId(badName), playerName: badName },
          { password: PASSWORD },
        ),
        badName,
      ).toMatchObject({ ok: false, receipt: "none", code: "name-unsafe" });
    }
    expect(unsafe.commands).toEqual(["players", "players", "players", "players"]);

    // Leading `-` (such as `-r` or `-alice`) is refused as name-unsafe with zero acting commands
    const dashRoster = "Players connected (2): \n--r\n--alice\n";
    const dash = fakeAdapter(() => ({ receipt: "answered", answer: dashRoster }));
    const dDash = createZomboidDialect({ adapter: dash.adapter, redact });
    for (const dashName of ["-r", "-alice"]) {
      expect(
        await dDash.run(
          "players.kick",
          { playerId: nameEntryId(dashName), playerName: dashName },
          { password: PASSWORD },
        ),
        dashName,
      ).toMatchObject({ ok: false, receipt: "none", code: "name-unsafe" });
    }
    expect(dash.commands).toEqual(["players", "players"]);

    // Substring collision ("Al" matches both "Al" and "Alice" under case-insensitive-substring)
    const shared = fakeAdapter(() => ({
      receipt: "answered",
      answer: ZOMBOID_PLAYERS_SUBSTRING_SHARED,
    }));
    const dShared = createZomboidDialect({ adapter: shared.adapter, redact });
    expect(
      await dShared.run(
        "players.kick",
        { playerId: nameEntryId("Al"), playerName: "Al" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "name-shared" });
    expect(shared.commands).toEqual(["players"]);
  });

  it("joins 2-packet splits (inside the last row's name and at a row boundary) and fails closed on truncation", async () => {
    // Split inside the last row's name (must wait for trailing newline before completing!)
    const midIdx = ZOMBOID_PLAYERS_TWO.indexOf("key: x") + 3;
    const serverMid = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, ZOMBOID_PLAYERS_TWO.slice(0, midIdx)) },
        { bytes: answer(p.id, ZOMBOID_PLAYERS_TWO.slice(midIdx)) },
      ],
    });
    const d1 = createZomboidDialect({
      adapter: sourceAdapter({ connectTcp: serverMid.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    expect(await d1.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      players: [
        { playerId: nameEntryId("Jane Doe"), name: "Jane Doe" },
        { playerId: nameEntryId("key: x"), name: "key: [REDACTED]" },
      ],
    });
    expect(serverMid.commands).toBe(1);

    const rowIdx = ZOMBOID_PLAYERS_TWO.indexOf("-key: x");
    const serverRow = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, ZOMBOID_PLAYERS_TWO.slice(0, rowIdx)) },
        { bytes: answer(p.id, ZOMBOID_PLAYERS_TWO.slice(rowIdx)) },
      ],
    });
    const d2 = createZomboidDialect({
      adapter: sourceAdapter({ connectTcp: serverRow.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    expect(await d2.run("players.list", {}, { password: PASSWORD })).toMatchObject({ ok: true });

    const serverTrunc = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, ZOMBOID_PLAYERS_COUNT_MISMATCH) }, { close: true }],
    });
    const d3 = createZomboidDialect({
      adapter: sourceAdapter({
        connectTcp: serverTrunc.connectTcp,
        host: "127.0.0.1",
        port: 27015,
      }),
      redact,
    });
    expect(await d3.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      code: "ambiguous",
    });
  });
});
