import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, emptyAnswer, loginAccepted, valveEndProbe } from "../__fixtures__/source/packets";
import {
  CSGO_STATUS_WITH_LOGS,
  GMOD_STATUS_ONE,
  L4D2_STATUS_ONE,
  SRC_IP_ALICE,
  SRC_IP_BOB,
  SRC_IP_RCON,
  SRC_IP_SERVER,
  SRC_LISTID_EMPTY,
  SRC_LISTID_ONE_REMAINING,
  SRC_LISTID_TWO,
  SRC_LISTID_WITH_CSGO_LOG,
  SRC_STATUS_COUNT_MISMATCH,
  SRC_STATUS_FORGED_ROW,
  SRC_STEAM2_GMOD,
  SRC_STEAM2_L4D2,
  SRC_STEAM3_ALICE,
  SRC_STEAM3_BOB,
  TF2_STATUS_AFTER_KICK_BOB,
  TF2_STATUS_EMPTY,
  TF2_STATUS_TWO_AND_BOT,
} from "../__fixtures__/source-engine/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import {
  createSourceEngineDialect,
  parseSourceEngineListId,
  parseSourceEngineStatus,
  SOURCE_ENGINE_DIALECT,
} from "./source-engine";

const PASSWORD = fakeSecret("generic-password", "source-engine-dialect").replaceAll("-", "");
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

function assertNoAddressesLeak(value: unknown): void {
  const s = JSON.stringify(value);
  for (const ip of [
    SRC_IP_SERVER,
    SRC_IP_ALICE,
    SRC_IP_BOB,
    SRC_IP_RCON,
    "192.0.2.30",
    "198.51.100.31",
    "203.0.113.32",
    "192.0.2.99",
  ]) {
    expect(s).not.toContain(ip);
  }
}

describe("parseSourceEngineStatus (T9125)", () => {
  it("parses TF2, CS:S, Garry's Mod, CS:GO (dropping appended log lines), and L4D2 status outputs without IP leaks", () => {
    expect(parseSourceEngineStatus(TF2_STATUS_EMPTY)).toEqual({ ok: true, players: [] });

    const tf2 = parseSourceEngineStatus(TF2_STATUS_TWO_AND_BOT);
    expect(tf2).toEqual({
      ok: true,
      players: [
        { playerId: 2, uniqueId: SRC_STEAM3_ALICE, name: "Alice", rawName: "Alice" },
        { playerId: 3, uniqueId: SRC_STEAM3_BOB, name: "Bob", rawName: "Bob" },
      ],
    });
    assertNoAddressesLeak(tf2);

    const gmod = parseSourceEngineStatus(GMOD_STATUS_ONE);
    expect(gmod).toEqual({
      ok: true,
      players: [
        { playerId: 5, uniqueId: SRC_STEAM2_GMOD, name: "GMod Player", rawName: "GMod Player" },
      ],
    });
    assertNoAddressesLeak(gmod);

    const csgo = parseSourceEngineStatus(CSGO_STATUS_WITH_LOGS);
    expect(csgo).toEqual({
      ok: true,
      players: [{ playerId: 7, uniqueId: SRC_STEAM2_L4D2, name: "key: x", rawName: "key: x" }],
    });
    assertNoAddressesLeak(csgo);

    const l4d2 = parseSourceEngineStatus(L4D2_STATUS_ONE);
    expect(l4d2).toEqual({
      ok: true,
      players: [
        { playerId: 7, uniqueId: SRC_STEAM2_L4D2, name: "Survivor_1", rawName: "Survivor_1" },
      ],
    });
    assertNoAddressesLeak(l4d2);
  });

  it("fails closed as ambiguous on count mismatch, forged rows, or unknown text", () => {
    expect(parseSourceEngineStatus(SRC_STATUS_COUNT_MISMATCH)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    expect(parseSourceEngineStatus(SRC_STATUS_FORGED_ROW)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    expect(parseSourceEngineStatus("Unknown command status\n")).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });
});

describe("parseSourceEngineListId (T9125)", () => {
  it("parses empty, populated, and CS:GO-log-appended listid answers", () => {
    expect(parseSourceEngineListId(SRC_LISTID_EMPTY)).toEqual({ ok: true, bans: [] });
    expect(parseSourceEngineListId(SRC_LISTID_TWO)).toEqual({
      ok: true,
      bans: [
        { entryNumber: 1, identityId: SRC_STEAM3_ALICE, permanent: true, remaining: "permanent" },
        { entryNumber: 2, identityId: SRC_STEAM3_BOB, permanent: false, remaining: "30.000 min" },
      ],
    });
    const csgoList = parseSourceEngineListId(SRC_LISTID_WITH_CSGO_LOG);
    expect(csgoList).toEqual({
      ok: true,
      bans: [
        { entryNumber: 1, identityId: SRC_STEAM2_L4D2, permanent: true, remaining: "permanent" },
      ],
    });
    assertNoAddressesLeak(csgoList);
  });

  it("fails closed on count mismatch or duplicate Steam IDs", () => {
    expect(
      parseSourceEngineListId(`ID filter list: 2 entries\n1 ${SRC_STEAM3_ALICE} : permanent\n`),
    ).toEqual({ ok: false, code: "ambiguous" });
    expect(
      parseSourceEngineListId(
        `ID filter list: 2 entries\n1 ${SRC_STEAM3_ALICE} : permanent\n2 ${SRC_STEAM3_ALICE} : permanent\n`,
      ),
    ).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createSourceEngineDialect (T9125)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("declares source over TCP, Docker + TF2/CS:S/CS:GO/GMod/L4D2 (excluding l4dserver), all 6 moderation handlers", () => {
    expect(SOURCE_ENGINE_DIALECT.protocol).toBe("source");
    expect(SOURCE_ENGINE_DIALECT.transport).toBe("tcp");
    expect(SOURCE_ENGINE_DIALECT.docker).toBe(true);
    expect(SOURCE_ENGINE_DIALECT.nativeServerScripts).toEqual([
      "tf2server",
      "cssserver",
      "csgoserver",
      "gmodserver",
      "l4d2server",
    ]);
    expect(SOURCE_ENGINE_DIALECT.nativeServerScripts).not.toContain("l4dserver");
    expect(SOURCE_ENGINE_DIALECT.unsupported).toEqual(["announce"]);
  });

  it("kicks (proven by status), timed-bans (proven by listid), permanent-bans (writeid + listid), lists and removes bans (integers and fixed words only)", async () => {
    let statusCalls = 0;
    let listidCalls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "status") {
        statusCalls += 1;
        return {
          receipt: "answered",
          answer: statusCalls === 2 ? TF2_STATUS_AFTER_KICK_BOB : TF2_STATUS_TWO_AND_BOT,
        };
      }
      if (cmd === "listid") {
        listidCalls += 1;
        if (listidCalls === 1) return { receipt: "answered", answer: SRC_LISTID_TWO };
        if (listidCalls === 2) return { receipt: "answered", answer: SRC_LISTID_TWO };
        if (listidCalls === 3) return { receipt: "answered", answer: SRC_LISTID_TWO };
        if (listidCalls === 4) return { receipt: "answered", answer: SRC_LISTID_TWO };
        return { receipt: "answered", answer: SRC_LISTID_ONE_REMAINING };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createSourceEngineDialect({ adapter, redact });

    const kick = await dialect.run(
      "players.kick",
      { playerId: 3, playerName: "Bob" },
      { password: PASSWORD },
    );
    expect(kick).toMatchObject({ ok: true, receipt: "answered" });

    const timedBan = await dialect.run(
      "players.ban",
      { playerId: 3, playerName: "Bob", durationSeconds: 1800 },
      { password: PASSWORD },
    );
    expect(timedBan).toMatchObject({ ok: true, identityId: SRC_STEAM3_BOB });

    const permBan = await dialect.run(
      "players.ban-permanent",
      { playerId: 2, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(permBan).toMatchObject({ ok: true, identityId: SRC_STEAM3_ALICE });

    const bans = await dialect.run("bans.list", {}, { password: PASSWORD });
    expect(bans).toMatchObject({
      ok: true,
      bans: [
        { identityId: SRC_STEAM3_ALICE, remaining: "permanent" },
        { identityId: SRC_STEAM3_BOB, remaining: "30.000 min" },
      ],
    });

    const unban = await dialect.run(
      "bans.remove",
      { identityId: SRC_STEAM3_ALICE },
      { password: PASSWORD },
    );
    expect(unban).toMatchObject({ ok: true, receipt: "answered" });

    expect(commands).toEqual([
      "status",
      "kickid 3 Kicked",
      "status",
      "status",
      "banid 30 3 kick",
      "listid",
      "status",
      "banid 0 2 kick",
      "writeid",
      "listid",
      "listid",
      "listid",
      "removeid 1",
      "writeid",
      "listid",
    ]);
    // No player name or SteamID ever reaches a command line.
    for (const cmd of commands) {
      expect(cmd).not.toContain("Alice");
      expect(cmd).not.toContain("Bob");
      expect(cmd).not.toContain("[U:");
    }
  });

  it("refuses kicking a bot, gone player, changed player, or missing ban without sending acting commands", async () => {
    const { adapter, commands } = fakeAdapter((cmd) =>
      cmd === "status"
        ? { receipt: "answered", answer: TF2_STATUS_TWO_AND_BOT }
        : { receipt: "answered", answer: SRC_LISTID_EMPTY },
    );
    const dialect = createSourceEngineDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: 4, playerName: "SourceTV" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-gone" });
    expect(
      await dialect.run(
        "players.kick",
        { playerId: 2, playerName: "Mallory" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });
    expect(
      await dialect.run("bans.remove", { identityId: SRC_STEAM3_ALICE }, { password: PASSWORD }),
    ).toMatchObject({ ok: false, receipt: "none", code: "ban-gone" });
    expect(commands).toEqual(["status", "status", "listid"]);
  });

  it("returns ambiguous if another permanent ban disappears during bans.remove", async () => {
    const preList = [
      "ID filter list: 2 entries",
      `1 ${SRC_STEAM3_ALICE} : permanent`,
      `2 ${SRC_STEAM3_BOB} : permanent`,
      "",
    ].join("\n");
    let listCalls = 0;
    const { adapter } = fakeAdapter((cmd) => {
      if (cmd === "listid") {
        listCalls += 1;
        // Post-removeid list is empty: target is gone, but Bob's permanent ban also disappeared!
        return { receipt: "answered", answer: listCalls === 1 ? preList : SRC_LISTID_EMPTY };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createSourceEngineDialect({ adapter, redact });
    expect(
      await dialect.run("bans.remove", { identityId: SRC_STEAM3_ALICE }, { password: PASSWORD }),
    ).toMatchObject({ ok: false, code: "ambiguous" });
  });

  it("joins 2-packet splits (inside a row and at a row boundary), pads 12-byte commands for Garry's Mod, and fails closed on truncated replies", async () => {
    // Split inside a row
    const midRowIdx = TF2_STATUS_TWO_AND_BOT.indexOf("Alice") + 2;
    const part1 = TF2_STATUS_TWO_AND_BOT.slice(0, midRowIdx);
    const part2 = TF2_STATUS_TWO_AND_BOT.slice(midRowIdx);
    const serverSplitInside = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, part1) }, { bytes: answer(p.id, part2) }],
      probe: (p) => [{ bytes: valveEndProbe(p.id) }],
    });
    const d1 = createSourceEngineDialect({
      adapter: sourceAdapter({
        connectTcp: serverSplitInside.connectTcp,
        host: "127.0.0.1",
        port: 27015,
      }),
      redact,
    });
    const r1 = await d1.run("players.list", {}, { password: PASSWORD });
    expect(r1).toMatchObject({
      ok: true,
      players: [
        { playerId: 2, name: "Alice" },
        { playerId: 3, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(r1);
    expect(serverSplitInside.commands).toBe(1);

    // Split at a row boundary
    const rowBoundaryIdx = TF2_STATUS_TWO_AND_BOT.indexOf(`#      3`);
    const b1 = TF2_STATUS_TWO_AND_BOT.slice(0, rowBoundaryIdx);
    const b2 = TF2_STATUS_TWO_AND_BOT.slice(rowBoundaryIdx);
    const serverSplitBoundary = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, b1) }, { bytes: answer(p.id, b2) }],
      probe: (p) => [{ bytes: valveEndProbe(p.id) }],
    });
    const d2 = createSourceEngineDialect({
      adapter: sourceAdapter({
        connectTcp: serverSplitBoundary.connectTcp,
        host: "127.0.0.1",
        port: 27015,
      }),
      redact,
    });
    expect(await d2.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      players: [
        { playerId: 2, name: "Alice" },
        { playerId: 3, name: "Bob" },
      ],
    });

    // Truncated multi-packet answer (connection closes before endProbe reply) -> ambiguous
    const serverTrunc = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, part1) }, { close: true }],
    });
    const d3 = createSourceEngineDialect({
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

    // Garry's Mod padSizeByte: `removeid 123` is 12 bytes (size byte 0x16) -> padded to 13 bytes
    const list123 = `ID filter list: 1 entries\n123 ${SRC_STEAM2_GMOD} : permanent\n`;
    let listReads = 0;
    const serverGmod = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => {
        if (p.body === "listid") {
          listReads += 1;
          return [{ bytes: answer(p.id, listReads === 1 ? list123 : SRC_LISTID_EMPTY) }];
        }
        return [{ bytes: emptyAnswer(p.id) }];
      },
      probe: (p) => [{ bytes: valveEndProbe(p.id) }],
    });
    const d4 = createSourceEngineDialect({
      adapter: sourceAdapter({ connectTcp: serverGmod.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    const unban = await d4.run(
      "bans.remove",
      { identityId: SRC_STEAM2_GMOD },
      { password: PASSWORD },
    );
    expect(unban).toMatchObject({ ok: true });
    const removePkt = serverGmod.packets.find((p) => p.type === 2 && p.body.startsWith("removeid"));
    expect(removePkt?.body).toBe("removeid 123 ");
    expect((removePkt?.size ?? 0) & 0xff).not.toBe(0x16);
  });

  it("never says nothing was sent when only saving the ban fails", async () => {
    for (const save of ["none", "unknown"] as const) {
      const { adapter, commands } = fakeAdapter((cmd) => {
        if (cmd === "status") return { receipt: "answered", answer: TF2_STATUS_TWO_AND_BOT };
        if (cmd === "writeid") return { receipt: save, code: "unreachable" };
        return { receipt: "acknowledged" };
      });
      const dialect = createSourceEngineDialect({ adapter, redact });
      expect(
        await dialect.run(
          "players.ban-permanent",
          { playerId: 2, playerName: "Alice" },
          { password: PASSWORD },
        ),
      ).toMatchObject({ ok: false, receipt: "acknowledged", code: "ambiguous" });
      expect(commands.at(-1)).toBe("writeid");
    }
  });
});
