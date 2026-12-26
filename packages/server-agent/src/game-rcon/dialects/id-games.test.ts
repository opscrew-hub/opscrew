import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  ET_STATUS_TWO,
  Q2_STATUS_EMPTY,
  Q2_STATUS_TWO,
  Q3_STATUS_AFTER_KICK,
  Q3_STATUS_EMPTY,
  Q3_STATUS_FORGED_COLOR,
  Q3_STATUS_FORGED_ROW,
  Q3_STATUS_FORGED_SEP,
  Q3_STATUS_SLOT_REUSED,
  Q3_STATUS_TWO,
  QW_STATUS_EMPTY,
  QW_STATUS_TWO,
  RTCW_STATUS_AFTER_KICK,
  RTCW_STATUS_TWO,
  TEST_IP_ALICE,
  TEST_IP_BOB,
  TEST_IP_SERVER,
} from "../__fixtures__/id-games/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import {
  createEnemyTerritoryDialect,
  createQuake2Dialect,
  createQuake3Dialect,
  createQuakeWorldDialect,
  createRtcwDialect,
  ENEMY_TERRITORY_DIALECT,
  parseQ3FamilyStatus,
  parseQuake2Status,
  parseQuakeWorldStatus,
  QUAKE2_DIALECT,
  QUAKE3_DIALECT,
  QUAKEWORLD_DIALECT,
  RTCW_DIALECT,
} from "./id-games";

const PASSWORD = fakeSecret("generic-password", "id-dialect").replaceAll("-", "");
const redact = (text: string) => text.replaceAll(PASSWORD, "[REDACTED]");

function fakeAdapter(
  protocol: string,
  answer: (command: string, index: number) => RconResult,
): { adapter: RconAdapter; commands: string[] } {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter(protocol, async (command) => {
    const idx = commands.length;
    commands.push(command);
    return answer(command, idx);
  });
  return { adapter, commands };
}

function assertNoAddressesLeak(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const ip of [
    TEST_IP_ALICE,
    TEST_IP_BOB,
    TEST_IP_SERVER,
    "198.51.100.10",
    "203.0.113.5",
    "192.0.2.1",
  ]) {
    expect(serialized).not.toContain(ip);
  }
}

describe("id Software game status parsers (T9121)", () => {
  it("parses Quake III, RTCW, Enemy Territory, Quake 2, and QuakeWorld rosters and drops all IP addresses", () => {
    expect(parseQ3FamilyStatus(Q3_STATUS_EMPTY, true)).toEqual({ ok: true, players: [] });
    const q3 = parseQ3FamilyStatus(Q3_STATUS_TWO, true);
    expect(q3).toEqual({
      ok: true,
      players: [
        { playerId: 0, name: "Alice" },
        { playerId: 3, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(q3);

    const rtcw = parseQ3FamilyStatus(RTCW_STATUS_TWO, false);
    expect(rtcw).toEqual({
      ok: true,
      players: [
        { playerId: 1, name: "Alice" },
        { playerId: 2, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(rtcw);

    const et = parseQ3FamilyStatus(ET_STATUS_TWO, false);
    expect(et).toEqual({
      ok: true,
      players: [
        { playerId: 0, name: "Alice" },
        { playerId: 4, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(et);

    expect(parseQuake2Status(Q2_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const q2 = parseQuake2Status(Q2_STATUS_TWO);
    expect(q2).toEqual({
      ok: true,
      players: [
        { playerId: 0, name: "Alice" },
        { playerId: 2, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(q2);

    expect(parseQuakeWorldStatus(QW_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const qw = parseQuakeWorldStatus(QW_STATUS_TWO);
    expect(qw).toEqual({
      ok: true,
      players: [
        { playerId: 1001, name: "Alice" },
        { playerId: 1002, name: "VeryLongName1234" },
      ],
    });
    assertNoAddressesLeak(qw);
  });

  it("fails closed as ambiguous on forged names imitating rows, separators, or colour codes", () => {
    for (const bad of [Q3_STATUS_FORGED_COLOR, Q3_STATUS_FORGED_ROW, Q3_STATUS_FORGED_SEP]) {
      expect(parseQ3FamilyStatus(bad, true), bad).toEqual({ ok: false, code: "ambiguous" });
    }
    // Quake III rejects rows missing the trailing ^7 colour reset.
    expect(parseQ3FamilyStatus(RTCW_STATUS_TWO, true)).toEqual({ ok: false, code: "ambiguous" });
    // QuakeWorld rejects odd trailing line count.
    expect(parseQuakeWorldStatus(`${QW_STATUS_EMPTY}Alice                1001    15\n`)).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });
});

describe("id Software RCON dialects (T9121)", () => {
  it("declares no bans in any id game, and omits players.kick in Enemy Territory", () => {
    for (const spec of [
      QUAKE3_DIALECT,
      RTCW_DIALECT,
      ENEMY_TERRITORY_DIALECT,
      QUAKE2_DIALECT,
      QUAKEWORLD_DIALECT,
    ]) {
      expect(spec.docker).toBe(false);
      expect(spec.transport).toBe("udp");
      expect(spec.unsupported).toContain("players.ban");
      expect(spec.unsupported).toContain("players.ban-permanent");
      expect(spec.unsupported).toContain("bans.list");
      expect(spec.unsupported).toContain("bans.remove");
    }
    expect(ENEMY_TERRITORY_DIALECT.nativeServerScripts).toEqual(["etlserver", "wetserver"]);
    expect(ENEMY_TERRITORY_DIALECT.unsupported).toContain("players.kick");
    expect(Object.keys(ENEMY_TERRITORY_DIALECT.handlers)).toEqual(["players.list"]);
  });

  it("Quake III and RTCW run clientkick <num> then confirm with one more status read (not a retry)", async () => {
    const q3Run = fakeAdapter("quake", (cmd, idx) => {
      if (cmd === "status" && idx === 0) return { receipt: "answered", answer: Q3_STATUS_TWO };
      if (cmd === "clientkick 0") return { receipt: "acknowledged" };
      if (cmd === "status" && idx === 2) {
        return { receipt: "answered", answer: Q3_STATUS_AFTER_KICK };
      }
      return { receipt: "none", code: "unreachable" };
    });
    const q3 = createQuake3Dialect({ adapter: q3Run.adapter, redact });
    const q3Res = await q3.run(
      "players.kick",
      { playerId: 0, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(q3Res.ok).toBe(true);
    expect(q3Run.commands).toEqual(["status", "clientkick 0", "status"]);
    expect(q3Run.commands.join("\n")).not.toContain("Alice");
    assertNoAddressesLeak(q3Res);

    const rtcwRun = fakeAdapter("quake", (cmd, idx) => {
      if (cmd === "status" && idx === 0) return { receipt: "answered", answer: RTCW_STATUS_TWO };
      if (cmd === "clientkick 1") return { receipt: "acknowledged" };
      return { receipt: "answered", answer: RTCW_STATUS_AFTER_KICK };
    });
    const rtcw = createRtcwDialect({ adapter: rtcwRun.adapter, redact });
    const rtcwRes = await rtcw.run(
      "players.kick",
      { playerId: 1, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(rtcwRes.ok).toBe(true);
    expect(rtcwRun.commands).toEqual(["status", "clientkick 1", "status"]);
    assertNoAddressesLeak(rtcwRes);
  });

  it("refuses kick when the slot changed hands (player-changed) without sending clientkick", async () => {
    const { adapter, commands } = fakeAdapter("quake", () => ({
      receipt: "answered",
      answer: Q3_STATUS_SLOT_REUSED,
    }));
    const q3 = createQuake3Dialect({ adapter, redact });
    const reply = await q3.run(
      "players.kick",
      { playerId: 0, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(reply).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });
    expect(commands).toEqual(["status"]);
    assertNoAddressesLeak(reply);
  });

  it("Enemy Territory supports players.list alone and refuses players.kick and all bans", async () => {
    const { adapter } = fakeAdapter("quake", () => ({
      receipt: "answered",
      answer: ET_STATUS_TWO,
    }));
    const et = createEnemyTerritoryDialect({ adapter, redact });
    const list = await et.run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      players: [
        { playerId: 0, name: "Alice" },
        { playerId: 4, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(list);
    expect(
      await et.run("players.kick", { playerId: 0, playerName: "Alice" }, { password: PASSWORD }),
    ).toMatchObject({
      ok: false,
      code: "no-handler",
    });
  });

  it("Quake 2 runs kick <num> and verifies <name> was kicked", async () => {
    const { adapter, commands } = fakeAdapter("quake", (cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: Q2_STATUS_TWO };
      if (cmd === "kick 0") return { receipt: "answered", answer: "Alice was kicked\n" };
      return { receipt: "acknowledged" };
    });
    const q2 = createQuake2Dialect({ adapter, redact });
    const reply = await q2.run(
      "players.kick",
      { playerId: 0, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(reply).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual(["status", "kick 0"]);
    assertNoAddressesLeak(reply);
  });

  it("QuakeWorld runs kick <userid>, matches truncated 16-char names, and maps Couldn't find user number to player-gone", async () => {
    const { adapter, commands } = fakeAdapter("quakeworld", (cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: QW_STATUS_TWO };
      if (cmd === "kick 1002") {
        return { receipt: "answered", answer: "VeryLongName12345678 was kicked\n" };
      }
      if (cmd === "kick 1001") {
        return { receipt: "answered", answer: "Couldn't find user number 1001\n" };
      }
      return { receipt: "acknowledged" };
    });
    const qw = createQuakeWorldDialect({ adapter, redact });
    const okKick = await qw.run(
      "players.kick",
      { playerId: 1002, playerName: "VeryLongName1234" },
      { password: PASSWORD },
    );
    expect(okKick).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual(["status", "kick 1002"]);

    const gone = await qw.run(
      "players.kick",
      { playerId: 1001, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(gone).toMatchObject({ ok: false, receipt: "answered", code: "player-gone" });
    assertNoAddressesLeak([okKick, gone]);
  });

  it("never leaks player IP addresses even when status parsing fails as ambiguous", async () => {
    const { adapter } = fakeAdapter("quake", () => ({
      receipt: "answered",
      answer: Q3_STATUS_FORGED_ROW,
    }));
    const q3 = createQuake3Dialect({ adapter, redact });
    const reply = await q3.run("players.list", {}, { password: PASSWORD });
    expect(reply).toMatchObject({ ok: false, code: "ambiguous" });
    assertNoAddressesLeak(reply);
  });

  it("cleans U+2028/U+2029/bidi controls, allows empty names, cuts >64-char names, and refuses slot kick when cut (T9119)", async () => {
    const longName = "A".repeat(70);
    const status = [
      "map: q3dm17",
      "num score ping name            lastmsg address               qport rate",
      "--- ----- ---- --------------- ------- --------------------- ----- -----",
      `  0     0   25 \u202EAlice\u2066^7      50 ${TEST_IP_ALICE}    12345 25000`,
      `  1     0   25 ^7                 50 ${TEST_IP_BOB}    54321 25000`,
      `  2     0   25 ${longName}^7      50 ${TEST_IP_ALICE}    11111 25000`,
      "",
    ].join("\n");
    const { adapter, commands } = fakeAdapter("quake", (cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: status };
      return { receipt: "acknowledged" };
    });
    const q3 = createQuake3Dialect({ adapter, redact });
    const list = await q3.run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      players: [
        { playerId: 0, name: "\uFFFDAlice\uFFFD" },
        { playerId: 1, name: "" },
        { playerId: 2, name: "A".repeat(64) },
      ],
    });
    // Slot id + cut name -> ambiguous, no clientkick sent.
    commands.length = 0;
    const cutKick = await q3.run(
      "players.kick",
      { playerId: 2, playerName: "A".repeat(64) },
      { password: PASSWORD },
    );
    expect(cutKick).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(commands).toEqual(["status"]);
    // Empty name works on both sides.
    const emptyAfter = [
      "map: q3dm17",
      "num score ping name            lastmsg address               qport rate",
      "--- ----- ---- --------------- ------- --------------------- ----- -----",
      "",
    ].join("\n");
    const emptyRun = fakeAdapter("quake", (cmd, idx) => {
      if (cmd === "status" && idx === 0) return { receipt: "answered", answer: status };
      if (cmd === "clientkick 1") return { receipt: "acknowledged" };
      return { receipt: "answered", answer: emptyAfter };
    });
    const emptyKick = await createQuake3Dialect({ adapter: emptyRun.adapter, redact }).run(
      "players.kick",
      { playerId: 1, playerName: "" },
      { password: PASSWORD },
    );
    expect(emptyKick).toMatchObject({ ok: true, receipt: "answered" });
  });
});
