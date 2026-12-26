import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  ET_STATUS_TWO,
  ETL_STATUS_EMPTY,
  ETL_STATUS_TWO,
  IORTCW_KICK_BROADCAST_ALICE,
  IORTCW_STATUS_AFTER_KICK,
  IORTCW_STATUS_AFTER_KICK_ZMB,
  IORTCW_STATUS_EMPTY,
  IORTCW_STATUS_TWO,
  mvdsvYellowId,
  Q2_KICK_CONNECTING_BOB,
  Q2_KICK_PLAYING_ALICE,
  Q2_STATUS_EMPTY,
  Q2_STATUS_TWO,
  Q3_KICK_BROADCAST_ALICE,
  Q3_STATUS_AFTER_KICK,
  Q3_STATUS_AFTER_KICK_ZMBI,
  Q3_STATUS_EMPTY,
  Q3_STATUS_FORGED_COLOR,
  Q3_STATUS_FORGED_ROW,
  Q3_STATUS_FORGED_SEP,
  Q3_STATUS_SLOT_REUSED,
  Q3_STATUS_TWO,
  QW_KICK_CLIENT_ALICE,
  QW_KICK_SPECTATOR_BOB,
  QW_STATUS_EMPTY,
  QW_STATUS_TWO,
  TEST_IP_ALICE,
  TEST_IP_BOB,
  TEST_IP_REAL,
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
  parseEnemyTerritoryStatus,
  parseEtLegacyStatus,
  parseIortcwStatus,
  parseQ3FamilyStatus,
  parseQuake2Status,
  parseQuakeWorldStatus,
  QUAKE2_DIALECT,
  QUAKE3_DIALECT,
  QUAKEWORLD_DIALECT,
  RTCW_DIALECT,
} from "./id-games";

const PASSWORD = fakeSecret("generic-password", "id-dialect").replaceAll("-", "");
const redact = (text: string) =>
  text
    .replaceAll(PASSWORD, "[REDACTED]")
    .replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]");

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
    TEST_IP_REAL,
    TEST_IP_SERVER,
    "198.51.100.10",
    "203.0.113.5",
    "198.51.100.99",
    "192.0.2.1",
  ]) {
    expect(serialized).not.toContain(ip);
  }
}

describe("id Software & LinuxGSM engine status parsers (T9121)", () => {
  it("parses Quake III, iortcw, WET, ET: Legacy, Quake 2, and MVDSV rosters and drops all IP addresses", () => {
    expect(parseQ3FamilyStatus(Q3_STATUS_EMPTY, true)).toEqual({ ok: true, players: [] });
    const q3 = parseQ3FamilyStatus(Q3_STATUS_TWO, true);
    expect(q3).toEqual({
      ok: true,
      players: [
        { playerId: 0, name: "Alice", rawName: "Alice", state: "active" },
        { playerId: 3, name: "Bob", rawName: "Bob", state: "connected" },
      ],
    });
    assertNoAddressesLeak(q3);

    expect(parseIortcwStatus(IORTCW_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const rtcw = parseIortcwStatus(IORTCW_STATUS_TWO);
    expect(rtcw).toEqual({
      ok: true,
      players: [
        { playerId: 1, name: "Alice", rawName: "Alice", state: "active" },
        { playerId: 2, name: "Bob", rawName: "Bob", state: "connected" },
      ],
    });
    assertNoAddressesLeak(rtcw);

    const wet = parseEnemyTerritoryStatus(ET_STATUS_TWO);
    expect(wet).toEqual({
      ok: true,
      players: [
        { playerId: 0, name: "Alice", rawName: "Alice", state: "active" },
        { playerId: 4, name: "Bob", rawName: "Bob", state: "active" },
      ],
    });
    assertNoAddressesLeak(wet);

    expect(parseEtLegacyStatus(ETL_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const etl = parseEnemyTerritoryStatus(ETL_STATUS_TWO);
    expect(etl).toEqual({
      ok: true,
      players: [
        { playerId: 0, name: "Alice", rawName: "Alice", state: "active" },
        { playerId: 4, name: "Bob", rawName: "Bob", state: "demo" },
      ],
    });
    assertNoAddressesLeak(etl);

    expect(parseQuake2Status(Q2_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const q2 = parseQuake2Status(Q2_STATUS_TWO);
    expect(q2).toEqual({
      ok: true,
      players: [
        { playerId: 0, name: "Alice", rawName: "Alice", state: "active" },
        { playerId: 2, name: "Bob", rawName: "Bob", state: "connected" },
      ],
    });
    assertNoAddressesLeak(q2);

    expect(parseQuakeWorldStatus(QW_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const qw = parseQuakeWorldStatus(QW_STATUS_TWO);
    expect(qw).toEqual({
      ok: true,
      players: [
        { playerId: 1001, name: "Alice", rawName: "Alice", state: "active", spectator: false },
        { playerId: 1002, name: "Bob", rawName: "Bob", state: "connected", spectator: true },
      ],
    });
    assertNoAddressesLeak(qw);
  });

  it("fails closed as ambiguous on forged names imitating rows, separators, or colour codes", () => {
    for (const bad of [Q3_STATUS_FORGED_COLOR, Q3_STATUS_FORGED_ROW, Q3_STATUS_FORGED_SEP]) {
      expect(parseQ3FamilyStatus(bad, true), bad).toEqual({ ok: false, code: "ambiguous" });
    }
    // Quake III rejects rows missing the trailing ^7 colour reset; iortcw rejects id Q3 table.
    expect(parseQ3FamilyStatus(ET_STATUS_TWO, true)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseIortcwStatus(ET_STATUS_TWO)).toEqual({ ok: false, code: "ambiguous" });
    // MVDSV rejects a player block missing its required address line.
    expect(
      parseQuakeWorldStatus(
        `${QW_STATUS_EMPTY}Alice                22    15   ${mvdsvYellowId(1001)} \n`,
      ),
    ).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });
});

describe("id Software & LinuxGSM engine RCON dialects (T9121)", () => {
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

  it("Quake III and iortcw accept echoed kick broadcast and confirm when slot becomes ZMBI/ZMB, gone, or reused (Findings 2 & 3)", async () => {
    // Quake III: echoed broadcast + ZMBI row in second status counts as kicked.
    const q3Zmbi = fakeAdapter("quake", (cmd, idx) => {
      if (cmd === "status" && idx === 0) return { receipt: "answered", answer: Q3_STATUS_TWO };
      if (cmd === "clientkick 0") return { receipt: "answered", answer: Q3_KICK_BROADCAST_ALICE };
      if (cmd === "status" && idx === 2) {
        return { receipt: "answered", answer: Q3_STATUS_AFTER_KICK_ZMBI };
      }
      return { receipt: "none", code: "unreachable" };
    });
    const q3Res = await createQuake3Dialect({ adapter: q3Zmbi.adapter, redact }).run(
      "players.kick",
      { playerId: 0, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(q3Res.ok).toBe(true);
    expect(q3Zmbi.commands).toEqual(["status", "clientkick 0", "status"]);
    expect(q3Zmbi.commands.join("\n")).not.toContain("Alice");
    assertNoAddressesLeak(q3Res);

    // Quake III: echoed broadcast for another name fails closed as ambiguous without a second status.
    const q3WrongBroadcast = fakeAdapter("quake", (cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: Q3_STATUS_TWO };
      return { receipt: "answered", answer: 'broadcast: print "Bob^7 was kicked\\n"\n' };
    });
    expect(
      await createQuake3Dialect({ adapter: q3WrongBroadcast.adapter, redact }).run(
        "players.kick",
        { playerId: 0, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "answered", code: "ambiguous" });
    expect(q3WrongBroadcast.commands).toEqual(["status", "clientkick 0"]);

    // Quake III: Client <n> is not active maps to player-gone.
    const q3Gone = fakeAdapter("quake", (cmd) =>
      cmd === "status"
        ? { receipt: "answered", answer: Q3_STATUS_TWO }
        : { receipt: "answered", answer: "Client 0 is not active\n" },
    );
    expect(
      await createQuake3Dialect({ adapter: q3Gone.adapter, redact }).run(
        "players.kick",
        { playerId: 0, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "answered", code: "player-gone" });

    // iortcw: echoed broadcast + ZMB row counts as kicked, and slot gone also counts as kicked.
    for (const afterStatus of [IORTCW_STATUS_AFTER_KICK_ZMB, IORTCW_STATUS_AFTER_KICK]) {
      const rtcwRun = fakeAdapter("quake", (cmd, idx) => {
        if (cmd === "status" && idx === 0)
          return { receipt: "answered", answer: IORTCW_STATUS_TWO };
        if (cmd === "clientkick 1") {
          return { receipt: "answered", answer: IORTCW_KICK_BROADCAST_ALICE };
        }
        return { receipt: "answered", answer: afterStatus };
      });
      const rtcwRes = await createRtcwDialect({ adapter: rtcwRun.adapter, redact }).run(
        "players.kick",
        { playerId: 1, playerName: "Alice" },
        { password: PASSWORD },
      );
      expect(rtcwRes.ok).toBe(true);
      expect(rtcwRun.commands).toEqual(["status", "clientkick 1", "status"]);
      assertNoAddressesLeak(rtcwRes);
    }

    // Quake III: slot gone or reused by another player also counts as kicked.
    for (const afterStatus of [Q3_STATUS_AFTER_KICK, Q3_STATUS_SLOT_REUSED]) {
      const q3GoneAfter = fakeAdapter("quake", (cmd, idx) => {
        if (cmd === "status" && idx === 0) return { receipt: "answered", answer: Q3_STATUS_TWO };
        if (cmd === "clientkick 0") return { receipt: "answered", answer: Q3_KICK_BROADCAST_ALICE };
        return { receipt: "answered", answer: afterStatus };
      });
      expect(
        (
          await createQuake3Dialect({ adapter: q3GoneAfter.adapter, redact }).run(
            "players.kick",
            { playerId: 0, playerName: "Alice" },
            { password: PASSWORD },
          )
        ).ok,
      ).toBe(true);
    }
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

  it("Enemy Territory lists both WET 2.60b and ET: Legacy v2.86.2 and refuses players.kick (Finding 4)", async () => {
    for (const fixture of [ET_STATUS_TWO, ETL_STATUS_TWO]) {
      const { adapter } = fakeAdapter("quake", () => ({ receipt: "answered", answer: fixture }));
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
    }
  });

  it("Quake 2 accepts 2-line playing kick+disconnect broadcast and 1-line connecting kick (Finding 6)", async () => {
    const playingRun = fakeAdapter("quake", (cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: Q2_STATUS_TWO };
      if (cmd === "kick 0") return { receipt: "answered", answer: Q2_KICK_PLAYING_ALICE };
      return { receipt: "acknowledged" };
    });
    const playing = await createQuake2Dialect({ adapter: playingRun.adapter, redact }).run(
      "players.kick",
      { playerId: 0, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(playing).toMatchObject({ ok: true, receipt: "answered" });
    expect(playingRun.commands).toEqual(["status", "kick 0"]);
    assertNoAddressesLeak(playing);

    const connectingRun = fakeAdapter("quake", (cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: Q2_STATUS_TWO };
      if (cmd === "kick 2") return { receipt: "answered", answer: Q2_KICK_CONNECTING_BOB };
      return { receipt: "acknowledged" };
    });
    const connecting = await createQuake2Dialect({ adapter: connectingRun.adapter, redact }).run(
      "players.kick",
      { playerId: 2, playerName: "Bob" },
      { password: PASSWORD },
    );
    expect(connecting).toMatchObject({ ok: true, receipt: "answered" });

    // Mismatched second line fails closed as ambiguous.
    const mismatchRun = fakeAdapter("quake", (cmd) =>
      cmd === "status"
        ? { receipt: "answered", answer: Q2_STATUS_TWO }
        : { receipt: "answered", answer: "Alice was kicked\nBob disconnected\n" },
    );
    expect(
      await createQuake2Dialect({ adapter: mismatchRun.adapter, redact }).run(
        "players.kick",
        { playerId: 0, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "answered", code: "ambiguous" });
  });

  it("MVDSV QuakeWorld accepts Client/Spectator removed replies and maps Couldn't find user number to player-gone (Finding 5)", async () => {
    const { adapter, commands } = fakeAdapter("quakeworld", (cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: QW_STATUS_TWO };
      if (cmd === "kick 1001") return { receipt: "answered", answer: QW_KICK_CLIENT_ALICE };
      if (cmd === "kick 1002") return { receipt: "answered", answer: QW_KICK_SPECTATOR_BOB };
      return { receipt: "acknowledged" };
    });
    const qw = createQuakeWorldDialect({ adapter, redact });

    const clientKick = await qw.run(
      "players.kick",
      { playerId: 1001, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(clientKick).toMatchObject({ ok: true, receipt: "answered" });

    const specKick = await qw.run(
      "players.kick",
      { playerId: 1002, playerName: "Bob" },
      { password: PASSWORD },
    );
    expect(specKick).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual(["status", "kick 1001", "status", "kick 1002"]);

    const goneRun = fakeAdapter("quakeworld", (cmd) =>
      cmd === "status"
        ? { receipt: "answered", answer: QW_STATUS_TWO }
        : { receipt: "answered", answer: "Couldn't find user number 1001\n" },
    );
    const gone = await createQuakeWorldDialect({ adapter: goneRun.adapter, redact }).run(
      "players.kick",
      { playerId: 1001, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(gone).toMatchObject({ ok: false, receipt: "answered", code: "player-gone" });
    assertNoAddressesLeak([clientKick, specKick, gone]);
  });

  it("handles players named key: x and key=1 in every id/LinuxGSM dialect and treats truncated answers as ambiguous (Findings 9 & 10)", async () => {
    const cases: Array<[string, () => ReturnType<typeof createQuake3Dialect>, string]> = [
      [
        "quake3",
        () =>
          createQuake3Dialect({
            adapter: fakeAdapter("quake", () => ({
              receipt: "answered",
              answer: `${Q3_STATUS_EMPTY}  0     0   25 key: x^7             50 ${TEST_IP_ALICE}    12345 25000\n  1     0   25 key=1^7              50 ${TEST_IP_BOB}    54321 25000\n`,
            })).adapter,
            redact,
          }),
        "quake3",
      ],
      [
        "rtcw",
        () =>
          createRtcwDialect({
            adapter: fakeAdapter("quake", () => ({
              receipt: "answered",
              answer: `${IORTCW_STATUS_EMPTY} 0     0   25 key: x          ^7${TEST_IP_ALICE}                    25000\n 1     0   25 key=1           ^7${TEST_IP_BOB}                      25000\n`,
            })).adapter,
            redact,
          }),
        "rtcw",
      ],
      [
        "wet",
        () =>
          createEnemyTerritoryDialect({
            adapter: fakeAdapter("quake", () => ({
              receipt: "answered",
              answer: [
                "map: oasis",
                "num score ping name            lastmsg address               qport rate",
                "--- ----- ---- --------------- ------- --------------------- ----- -----",
                `  0     0   25 key: x               40 ${TEST_IP_ALICE}    23456 25000`,
                `  1     0   25 key=1                60 ${TEST_IP_BOB}    34567 25000`,
                "",
              ].join("\n"),
            })).adapter,
            redact,
          }),
        "wet",
      ],
      [
        "etlegacy",
        () =>
          createEnemyTerritoryDialect({
            adapter: fakeAdapter("quake", () => ({
              receipt: "answered",
              answer: `${ETL_STATUS_EMPTY}  0     0   25 key: x^7                                 40 ${TEST_IP_ALICE}  23456 25000 12000\n  1     0   25 key=1^7                                  60 ${TEST_IP_BOB}    34567 25000 12000\n`,
            })).adapter,
            redact,
          }),
        "etlegacy",
      ],
      [
        "quake2",
        () =>
          createQuake2Dialect({
            adapter: fakeAdapter("quake", () => ({
              receipt: "answered",
              answer: `${Q2_STATUS_EMPTY}  0     0   25 key: x               30 ${TEST_IP_ALICE}     1111\n  1     0   25 key=1                30 ${TEST_IP_BOB}     2222\n`,
            })).adapter,
            redact,
          }),
        "quake2",
      ],
      [
        "quakeworld",
        () =>
          createQuakeWorldDialect({
            adapter: fakeAdapter("quakeworld", () => ({
              receipt: "answered",
              answer: `${QW_STATUS_EMPTY}key: x               22    15   ${mvdsvYellowId(1001)} \n198.51.100.10                       \nkey=1                22    15   ${mvdsvYellowId(1002)} \n203.0.113.5                         \n`,
            })).adapter,
            redact,
          }),
        "quakeworld",
      ],
    ];
    for (const [label, make] of cases) {
      const res = await make().run("players.list", {}, { password: PASSWORD });
      expect(res, label).toMatchObject({
        ok: true,
        players: [
          expect.objectContaining({ name: "key: [REDACTED]" }),
          expect.objectContaining({ name: "key=[REDACTED]" }),
        ],
      });
    }

    // Truncated answer fails closed as ambiguous even when the prefix parses cleanly.
    const trunc = createQuake3Dialect({
      adapter: fakeAdapter("quake", () => ({
        receipt: "answered",
        answer: Q3_STATUS_EMPTY,
        truncated: true,
      })).adapter,
      redact,
    });
    expect(await trunc.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      code: "ambiguous",
    });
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
    const emptyRun = fakeAdapter("quake", (cmd, idx) => {
      if (cmd === "status" && idx === 0) return { receipt: "answered", answer: status };
      if (cmd === "clientkick 1") {
        return { receipt: "answered", answer: 'broadcast: print "^7 was kicked\\n"\n' };
      }
      return { receipt: "answered", answer: Q3_STATUS_EMPTY };
    });
    const emptyKick = await createQuake3Dialect({ adapter: emptyRun.adapter, redact }).run(
      "players.kick",
      { playerId: 1, playerName: "" },
      { password: PASSWORD },
    );
    expect(emptyKick).toMatchObject({ ok: true, receipt: "answered" });
  });
});
