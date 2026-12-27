import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FACTORIO_BANLIST_AFTER_UNBAN_ALICE,
  FACTORIO_BANLIST_EMPTY,
  FACTORIO_BANLIST_MIXED,
  FACTORIO_PLAYERS_AFTER_KICK_BOB,
  FACTORIO_PLAYERS_COUNT_MISMATCH,
  FACTORIO_PLAYERS_EMPTY,
  FACTORIO_PLAYERS_SHARED_CASE,
  FACTORIO_PLAYERS_TWO,
  FACTORIO_PLAYERS_UNSAFE_NAMES,
} from "../__fixtures__/factorio/answers";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, loginAccepted } from "../__fixtures__/source/packets";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import {
  createFactorioDialect,
  FACTORIO_BAN_LIST_FILE,
  FACTORIO_DIALECT,
  FACTORIO_NAME_ARG,
  parseFactorioBans,
  parseFactorioPlayers,
} from "./factorio";
import { nameEntryId } from "./name-arg";

const PASSWORD = fakeSecret("generic-password", "factorio-dialect").replaceAll("-", "");
const redact = (text: string) => text.replaceAll(PASSWORD, "[REDACTED]");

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

/** Splits a Factorio slash command on whitespace and returns the first argument (bare name). */
function decodeFactorioCommandName(line: string): string {
  const parts = line.split(" ");
  return parts[1] ?? "";
}

describe("parseFactorioPlayers & parseFactorioBans (T9133)", () => {
  it("parses empty and populated rosters using nameEntryId", () => {
    expect(parseFactorioPlayers(FACTORIO_PLAYERS_EMPTY)).toEqual({ ok: true, players: [] });
    expect(parseFactorioPlayers(FACTORIO_PLAYERS_TWO)).toEqual({
      ok: true,
      players: [
        { playerId: nameEntryId("Alice_1"), name: "Alice_1", rawName: "Alice_1" },
        { playerId: nameEntryId("Bob-2.3"), name: "Bob-2.3", rawName: "Bob-2.3" },
      ],
    });
    expect(parseFactorioPlayers(FACTORIO_PLAYERS_COUNT_MISMATCH)).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });

  it("parses server-banlist.json in both string and object entry forms", () => {
    expect(parseFactorioBans(FACTORIO_BANLIST_EMPTY)).toEqual({ ok: true, bans: [] });
    expect(parseFactorioBans(FACTORIO_BANLIST_MIXED)).toEqual({
      ok: true,
      bans: [
        { identityId: nameEntryId("alice_1"), rawName: "alice_1", name: "alice_1" },
        { identityId: nameEntryId("bob-2.3"), rawName: "bob-2.3", name: "bob-2.3" },
      ],
    });
    expect(parseFactorioBans("{}")).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createFactorioDialect (T9133)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("declares source over TCP, Docker + fctrserver, nameArg (bare, case-insensitive), server-banlist.json, and no timed ban", () => {
    expect(FACTORIO_DIALECT.protocol).toBe("source");
    expect(FACTORIO_DIALECT.transport).toBe("tcp");
    expect(FACTORIO_DIALECT.docker).toBe(true);
    expect(FACTORIO_DIALECT.nativeServerScripts).toEqual(["fctrserver"]);
    expect(FACTORIO_DIALECT.banListFile).toBe(FACTORIO_BAN_LIST_FILE);
    expect(FACTORIO_DIALECT.nameArg).toEqual(FACTORIO_NAME_ARG);
    expect(FACTORIO_DIALECT.unsupported).toEqual(["announce", "players.ban"]);
  });

  it("sends only /-prefixed commands, round-trips names verbatim, and verifies kick/ban/unban", async () => {
    let listCalls = 0;
    let banText = FACTORIO_BANLIST_EMPTY;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "/players online") {
        listCalls += 1;
        return {
          receipt: "answered",
          answer: listCalls === 2 ? FACTORIO_PLAYERS_AFTER_KICK_BOB : FACTORIO_PLAYERS_TWO,
        };
      }
      if (cmd === "/ban Alice_1 Banned") {
        banText = FACTORIO_BANLIST_MIXED;
        return { receipt: "acknowledged" };
      }
      if (cmd === "/unban alice_1") {
        banText = FACTORIO_BANLIST_AFTER_UNBAN_ALICE;
        return { receipt: "acknowledged" };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createFactorioDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: true, text: banText }),
      hasBanListFile: () => true,
    });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: nameEntryId("Bob-2.3"), playerName: "Bob-2.3" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });

    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: nameEntryId("Alice_1"), playerName: "Alice_1" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: nameEntryId("alice_1") });

    expect(await dialect.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      bans: [
        { identityId: nameEntryId("alice_1"), name: "alice_1" },
        { identityId: nameEntryId("bob-2.3"), name: "bob-2.3" },
      ],
    });

    expect(
      await dialect.run(
        "bans.remove",
        { identityId: nameEntryId("alice_1") },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });

    expect(commands).toEqual([
      "/players online",
      "/kick Bob-2.3 Kicked",
      "/players online",
      "/players online",
      "/ban Alice_1 Banned",
      "/unban alice_1",
    ]);
    // Every command begins with a fixed `/` command, and encoded names round-trip verbatim.
    for (const cmd of commands) expect(cmd.startsWith("/")).toBe(true);
    expect(decodeFactorioCommandName(commands[1] ?? "")).toBe("Bob-2.3");
    expect(decodeFactorioCommandName(commands[4] ?? "")).toBe("Alice_1");
    expect(decodeFactorioCommandName(commands[5] ?? "")).toBe("alice_1");
  });

  it("refuses name-unsafe (spaces, quotes, numeric) and name-shared (case-insensitive) via T9123 with zero acting commands", async () => {
    const unsafe = fakeAdapter(() => ({
      receipt: "answered",
      answer: FACTORIO_PLAYERS_UNSAFE_NAMES,
    }));
    const dUnsafe = createFactorioDialect({
      adapter: unsafe.adapter,
      redact,
      readBanListFile: async () => ({
        ok: true,
        text: JSON.stringify(["Bad Name", "Alice", "alice"]),
      }),
      hasBanListFile: () => true,
    });
    for (const badName of ["Bad Name", 'Bad"Name', "12345"]) {
      expect(
        await dUnsafe.run(
          "players.kick",
          { playerId: nameEntryId(badName), playerName: badName },
          { password: PASSWORD },
        ),
        badName,
      ).toMatchObject({ ok: false, receipt: "none", code: "name-unsafe" });
    }
    expect(unsafe.commands).toEqual(["/players online", "/players online", "/players online"]);

    // Ban list unsafe and case-insensitive shared: ZERO commands sent at all
    const banUnsafe = await dUnsafe.run(
      "bans.remove",
      { identityId: nameEntryId("Bad Name") },
      { password: PASSWORD },
    );
    expect(banUnsafe).toMatchObject({ ok: false, receipt: "none", code: "name-unsafe" });
    const banShared = await dUnsafe.run(
      "bans.remove",
      { identityId: nameEntryId("Alice") },
      { password: PASSWORD },
    );
    expect(banShared).toMatchObject({ ok: false, receipt: "none", code: "name-shared" });
    expect(unsafe.commands).toHaveLength(3);

    // Roster case-insensitive shared: only `/players online` read, zero acting commands
    const shared = fakeAdapter(() => ({
      receipt: "answered",
      answer: FACTORIO_PLAYERS_SHARED_CASE,
    }));
    const dShared = createFactorioDialect({ adapter: shared.adapter, redact });
    expect(
      await dShared.run(
        "players.kick",
        { playerId: nameEntryId("Alice"), playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "name-shared" });
    expect(shared.commands).toEqual(["/players online"]);
  });

  it("joins 2-packet splits (inside a row and at a row boundary) and fails closed on truncated /players online", async () => {
    const midIdx = FACTORIO_PLAYERS_TWO.indexOf("Bob-2.3") + 3;
    const serverMid = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, FACTORIO_PLAYERS_TWO.slice(0, midIdx)) },
        { bytes: answer(p.id, FACTORIO_PLAYERS_TWO.slice(midIdx)) },
      ],
    });
    const d1 = createFactorioDialect({
      adapter: sourceAdapter({ connectTcp: serverMid.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    expect(await d1.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      players: [
        { playerId: nameEntryId("Alice_1"), name: "Alice_1" },
        { playerId: nameEntryId("Bob-2.3"), name: "Bob-2.3" },
      ],
    });
    expect(serverMid.commands).toBe(1);

    const rowIdx = FACTORIO_PLAYERS_TWO.indexOf("  Bob-2.3");
    const serverRow = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, FACTORIO_PLAYERS_TWO.slice(0, rowIdx)) },
        { bytes: answer(p.id, FACTORIO_PLAYERS_TWO.slice(rowIdx)) },
      ],
    });
    const d2 = createFactorioDialect({
      adapter: sourceAdapter({ connectTcp: serverRow.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    expect(await d2.run("players.list", {}, { password: PASSWORD })).toMatchObject({ ok: true });

    const serverTrunc = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, FACTORIO_PLAYERS_COUNT_MISMATCH) }, { close: true }],
    });
    const d3 = createFactorioDialect({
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
