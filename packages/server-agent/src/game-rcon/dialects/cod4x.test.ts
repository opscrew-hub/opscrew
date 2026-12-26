import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COD4X_IP_ALICE,
  COD4X_IP_BOB,
  COD4X_IP_SERVER,
  COD4X_STATUS_CHANGED_NAME,
  COD4X_STATUS_EMPTY,
  COD4X_STATUS_FORGED_QUOTE,
  COD4X_STATUS_LEGACY,
  COD4X_STATUS_NO_END,
  COD4X_STATUS_TWO,
  COD4X_STEAM3_ALICE,
  COD4X_STEAM3_BOB,
  COD4X_STEAM64_ALICE,
  COD4X_STEAM64_BOB,
  cod4xStatusWithRows,
} from "../__fixtures__/cod4x/answers";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, loginAccepted } from "../__fixtures__/source/packets";
import { createCommandSessionAdapter, RCON_LIMITS, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import { COD4X_DIALECT, cod4xSteam3To64, createCod4xDialect, parseCod4xStatus } from "./cod4x";

const PASSWORD = fakeSecret("generic-password", "cod4x-dialect").replaceAll("-", "");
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
  const serialized = JSON.stringify(value);
  for (const ip of [
    COD4X_IP_SERVER,
    COD4X_IP_ALICE,
    COD4X_IP_BOB,
    "192.0.2.20",
    "198.51.100.40",
    "203.0.113.41",
  ]) {
    expect(serialized).not.toContain(ip);
  }
}

describe("parseCod4xStatus (T9121, hl2rcon.c)", () => {
  it("parses empty and populated HL2Rcon_StatusCommand answers and drops all IP addresses", () => {
    expect(parseCod4xStatus(COD4X_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseCod4xStatus(COD4X_STATUS_TWO);
    expect(parsed).toEqual({
      ok: true,
      players: [
        {
          playerId: 0,
          uniqueId: COD4X_STEAM3_ALICE,
          state: "active",
          name: "Alice",
          rawName: "Alice",
        },
        {
          playerId: 4,
          uniqueId: COD4X_STEAM3_BOB,
          state: "primed",
          name: "Bob",
          rawName: "Bob",
        },
      ],
    });
    assertNoAddressesLeak(parsed);
  });

  it("converts Steam3 individual IDs to exact Steam64 decimals matching sapi.c", () => {
    expect(cod4xSteam3To64(COD4X_STEAM3_ALICE)).toBe(COD4X_STEAM64_ALICE);
    expect(cod4xSteam3To64(COD4X_STEAM3_BOB)).toBe(COD4X_STEAM64_BOB);
    expect(cod4xSteam3To64("5")).toBeUndefined();
    expect(cod4xSteam3To64("[U:1:4294967296]")).toBeUndefined();
    expect(cod4xSteam3To64("[I:0:0]")).toBeUndefined();
  });

  it("fails closed as ambiguous on sv_legacymode, missing #end, and forged quotes", () => {
    expect(parseCod4xStatus(COD4X_STATUS_LEGACY)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseCod4xStatus(COD4X_STATUS_NO_END)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseCod4xStatus(COD4X_STATUS_FORGED_QUOTE)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createCod4xDialect (T9121)", () => {
  it("declares source over TCP, Docker + cod4server, slot playerId 0..63, Steam3 banId, <= 30d tempban, and no bans.list", () => {
    expect(COD4X_DIALECT.protocol).toBe("source");
    expect(COD4X_DIALECT.transport).toBe("tcp");
    expect(COD4X_DIALECT.docker).toBe(true);
    expect(COD4X_DIALECT.nativeServerScripts).toEqual(["cod4server"]);
    expect(COD4X_DIALECT.playerId).toEqual({ type: "integer", min: 0, max: 63 });
    expect(COD4X_DIALECT.handlers["players.ban"].params.durationSeconds).toEqual({
      type: "integer",
      min: 60,
      max: 2_592_000,
    });
    expect(COD4X_DIALECT.handlers["bans.remove"].params).toEqual({
      identityId: COD4X_DIALECT.banId,
    });
    expect(COD4X_DIALECT.unsupported).toEqual(["announce", "bans.list"]);
  });

  it("lists players by slot without exposing IP addresses and handles names like key: x and key=1", async () => {
    const status = cod4xStatusWithRows([
      `# 0 "key: x" ${COD4X_STEAM3_ALICE} 05:10 24 0 active 25000 ${COD4X_IP_ALICE}`,
      `# 4 "key=1" ${COD4X_STEAM3_BOB} 00:42 40 0 primed 25000 ${COD4X_IP_BOB}`,
    ]);
    const { adapter } = fakeAdapter(() => ({ receipt: "answered", answer: status }));
    const dialect = createCod4xDialect({ adapter, redact });
    const reply = await dialect.run("players.list", {}, { password: PASSWORD });
    expect(reply).toMatchObject({
      ok: true,
      players: [
        { playerId: 0, name: "key: [REDACTED]" },
        { playerId: 4, name: "key=[REDACTED]" },
      ],
    });
    assertNoAddressesLeak(reply);
  });

  it("kicks, tempbans <= 30d, and permbans by slot (matching both Steam3 and Steam64 replies), and unbans by full Steam3 id only", async () => {
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: COD4X_STATUS_TWO };
      if (cmd === "kick 4") {
        // sv_usesteam64id=0 reply ([U:32:789012])
        return {
          receipt: "answered",
          answer: `Player kicked: Bob ^7id: ${COD4X_STEAM3_BOB}\nReason: The admin has no reason given\n`,
        };
      }
      if (cmd.startsWith("tempban ")) {
        // sv_usesteam64id=1 reply (exact Steam64 conversion)
        return {
          receipt: "answered",
          answer: `Banrecord added for player: Alice id: ${COD4X_STEAM64_ALICE}\n`,
        };
      }
      if (cmd.startsWith("permban ")) {
        return {
          receipt: "answered",
          answer: `attempting to add Banrecord for player: Alice id: ${COD4X_STEAM3_ALICE}\n`,
        };
      }
      if (cmd.startsWith("unban ")) return { receipt: "acknowledged" };
      return { receipt: "acknowledged" };
    });
    const dialect = createCod4xDialect({ adapter, redact });

    const kick = await dialect.run(
      "players.kick",
      { playerId: 4, playerName: "Bob" },
      { password: PASSWORD },
    );
    expect(kick).toMatchObject({ ok: true, receipt: "answered" });
    expect(kick.identityId).toBeUndefined();

    const tempban = await dialect.run(
      "players.ban",
      { playerId: 0, playerName: "Alice", durationSeconds: 3600 },
      { password: PASSWORD },
    );
    expect(tempban).toMatchObject({
      ok: true,
      receipt: "answered",
      identityId: COD4X_STEAM3_ALICE,
    });

    const permban = await dialect.run(
      "players.ban-permanent",
      { playerId: 0, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(permban).toMatchObject({
      ok: true,
      receipt: "answered",
      identityId: COD4X_STEAM3_ALICE,
    });

    const unban = await dialect.run(
      "bans.remove",
      { identityId: permban.identityId as string },
      { password: PASSWORD },
    );
    expect(unban).toEqual({
      ok: true,
      receipt: "acknowledged",
      note: "The game took the unban command without saying what it did.",
    });
    // Finding 17: never tells the user to read a ban list CoD4x does not have.
    expect(String(unban.note)).not.toMatch(/ban list/i);

    expect(commands).toEqual([
      "status",
      "kick 4",
      "status",
      "tempban 0 60m Banned",
      "status",
      "permban 0 Banned",
      `unban ${COD4X_STEAM3_ALICE}`,
    ]);
    for (const cmd of commands) {
      expect(cmd).not.toContain("Alice");
      expect(cmd).not.toContain("Bob");
    }
    assertNoAddressesLeak([kick, tempban, permban, unban]);
  });

  it("refuses short slot numbers in bans.remove (Finding 14), recognizes 2-line player-gone, and refuses duration > 30d and sv_legacymode", async () => {
    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: COD4X_STATUS_LEGACY,
    }));
    const dialect = createCod4xDialect({ adapter, redact });

    // Finding 14: short numbers like "5" or raw decimal strings are refused before sending anything.
    for (const badId of ["5", "123456", COD4X_STEAM64_ALICE, "[U:1:4294967296]", "[I:0:0]"]) {
      const res = await dialect.run("bans.remove", { identityId: badId }, { password: PASSWORD });
      expect(res, badId).toMatchObject({ ok: false, receipt: "none", code: "invalid-args" });
    }
    expect(commands).toEqual([]);

    const tooLong = await dialect.run(
      "players.ban",
      { playerId: 0, playerName: "Alice", durationSeconds: 2_592_001 },
      { password: PASSWORD },
    );
    expect(tooLong).toMatchObject({ ok: false, code: "invalid-args" });

    const legacy = await dialect.run(
      "players.kick",
      { playerId: 0, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(legacy).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(commands).toEqual(["status"]);
    assertNoAddressesLeak(legacy);

    const noList = await dialect.run("bans.list", {}, { password: PASSWORD });
    expect(noList).toMatchObject({ ok: false, code: "no-handler" });

    // 2-line player-gone from SV_GetPlayerByHandleInternal + Cmd_KickPlayer_f.
    const goneRun = fakeAdapter((cmd) =>
      cmd === "status"
        ? { receipt: "answered", answer: COD4X_STATUS_TWO }
        : {
            receipt: "answered",
            answer:
              "Player 0 is not on the server\nError: This player is not online and can not be kicked\n",
          },
    );
    expect(
      await createCod4xDialect({ adapter: goneRun.adapter, redact }).run(
        "players.kick",
        { playerId: 0, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "answered", code: "player-gone" });

    const changedRun = fakeAdapter(() => ({
      receipt: "answered",
      answer: COD4X_STATUS_CHANGED_NAME,
    }));
    expect(
      await createCod4xDialect({ adapter: changedRun.adapter, redact }).run(
        "players.kick",
        { playerId: 0, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });
  });

  it("cleans bidi/line-separator controls, allows empty names, and refuses a slot kick when the name was cut (T9119)", async () => {
    const longName = "C".repeat(70);
    const status = cod4xStatusWithRows([
      `# 0 "${longName}" ${COD4X_STEAM3_ALICE} 05:10 20 0 active 25000 ${COD4X_IP_ALICE}`,
      `# 1 "\u2028\u202E" ${COD4X_STEAM3_BOB} 01:00 20 0 active 25000 ${COD4X_IP_BOB}`,
      `# 2 "" [U:1:999] 00:10 20 0 active 25000 ${COD4X_IP_BOB}`,
    ]);
    const { adapter, commands } = fakeAdapter(() => ({ receipt: "answered", answer: status }));
    const dialect = createCod4xDialect({ adapter, redact });
    const list = await dialect.run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      players: [
        { playerId: 0, name: "C".repeat(64) },
        { playerId: 1, name: "\uFFFD\uFFFD" },
        { playerId: 2, name: "" },
      ],
    });
    // Slot id + cut name -> ambiguous, no kick sent.
    commands.length = 0;
    const kick = await dialect.run(
      "players.kick",
      { playerId: 0, playerName: "C".repeat(64) },
      { password: PASSWORD },
    );
    expect(kick).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(commands).toEqual(["status"]);
  });

  describe("multi-packet Source RCON rosters (Finding 7)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("joins 2-packet rosters cut inside a row and at a row's end, and rejects a cut missing #end", async () => {
      const rows = Array.from(
        { length: 48 },
        (_, i) =>
          `# ${i} "Player_${i}" [U:1:${100000 + i}] 05:10 24 0 active 25000 ${COD4X_IP_ALICE}`,
      );
      const full = cod4xStatusWithRows(rows);
      const midCut = full.indexOf("Player_25");
      const rowEndCut = full.indexOf("# 25 ");

      for (const cut of [midCut, rowEndCut]) {
        const fake = new FakeSourceServer({
          login: () => [{ bytes: loginAccepted() }],
          command: (p) => [
            { bytes: answer(p.id, full.slice(0, cut)) },
            { bytes: answer(p.id, full.slice(cut)), afterMs: 40 },
          ],
        });
        const adapter = sourceAdapter({ connectTcp: fake.connectTcp, host: "app", port: 28960 });
        const pending = createCod4xDialect({ adapter, redact }).run(
          "players.list",
          {},
          { password: PASSWORD },
        );
        await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs);
        const res = await pending;
        expect(res).toMatchObject({ ok: true, receipt: "answered" });
        expect((res.players as unknown[]).length).toBe(48);
      }

      // A single packet cut cleanly at a row's end (without `#end`) fails closed as ambiguous.
      const cutFake = new FakeSourceServer({
        login: () => [{ bytes: loginAccepted() }],
        command: (p) => [{ bytes: answer(p.id, full.slice(0, rowEndCut)) }],
      });
      const cutAdapter = sourceAdapter({
        connectTcp: cutFake.connectTcp,
        host: "app",
        port: 28960,
      });
      const cutPending = createCod4xDialect({ adapter: cutAdapter, redact }).run(
        "players.list",
        {},
        { password: PASSWORD },
      );
      await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs);
      expect(await cutPending).toMatchObject({ ok: false, code: "ambiguous" });
    });
  });
});
