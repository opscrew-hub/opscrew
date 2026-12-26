import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  COD4X_ID_ALICE,
  COD4X_ID_BOB,
  COD4X_IP_ALICE,
  COD4X_IP_BOB,
  COD4X_IP_SERVER,
  COD4X_STATUS_CHANGED_NAME,
  COD4X_STATUS_EMPTY,
  COD4X_STATUS_FORGED_COLOR,
  COD4X_STATUS_LEGACY,
  COD4X_STATUS_TWO,
} from "../__fixtures__/cod4x/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { COD4X_DIALECT, createCod4xDialect, parseCod4xStatus } from "./cod4x";

const PASSWORD = fakeSecret("generic-password", "cod4x-dialect").replaceAll("-", "");
const redact = (text: string) => text.replaceAll(PASSWORD, "[REDACTED]");

function fakeAdapter(answer: (command: string) => RconResult): {
  adapter: RconAdapter;
  commands: string[];
} {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter("source", async (command) => {
    commands.push(command);
    return answer(command);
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

describe("parseCod4xStatus (T9121)", () => {
  it("parses empty and populated non-legacy CoD4x status answers and drops all IP addresses", () => {
    expect(parseCod4xStatus(COD4X_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseCod4xStatus(COD4X_STATUS_TWO);
    expect(parsed).toEqual({
      ok: true,
      players: [
        { slot: 0, playerId: COD4X_ID_ALICE, name: "Alice" },
        { slot: 4, playerId: COD4X_ID_BOB, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(parsed);
  });

  it("fails closed as ambiguous on sv_legacymode and forged names", () => {
    expect(parseCod4xStatus(COD4X_STATUS_LEGACY)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseCod4xStatus(COD4X_STATUS_FORGED_COLOR)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createCod4xDialect (T9121)", () => {
  it("declares source over TCP, Docker + cod4server, <= 30d tempban, unban without page, and no bans.list", () => {
    expect(COD4X_DIALECT.protocol).toBe("source");
    expect(COD4X_DIALECT.transport).toBe("tcp");
    expect(COD4X_DIALECT.docker).toBe(true);
    expect(COD4X_DIALECT.nativeServerScripts).toEqual(["cod4server"]);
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

  it("lists players without exposing slots or IP addresses", async () => {
    const { adapter } = fakeAdapter(() => ({ receipt: "answered", answer: COD4X_STATUS_TWO }));
    const dialect = createCod4xDialect({ adapter, redact });
    const reply = await dialect.run("players.list", {}, { password: PASSWORD });
    expect(reply).toMatchObject({
      ok: true,
      players: [
        { playerId: COD4X_ID_ALICE, name: "Alice" },
        { playerId: COD4X_ID_BOB, name: "Bob" },
      ],
    });
    assertNoAddressesLeak(reply);
  });

  it("kicks by resolved slot, tempbans with fixed reason word <= 30d, permbans, and unbans by playerid (never placing a name on the console line)", async () => {
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: COD4X_STATUS_TWO };
      if (cmd === "kick 4") {
        return { receipt: "answered", answer: `Player kicked: Bob ^7id: ${COD4X_ID_BOB}\n` };
      }
      if (cmd.startsWith("tempban ")) {
        return {
          receipt: "answered",
          answer: `Banrecord added for player: Alice id: ${COD4X_ID_ALICE}\n`,
        };
      }
      if (cmd.startsWith("permban ")) {
        return {
          receipt: "answered",
          answer: `attempting to add Banrecord for player: Alice id: ${COD4X_ID_ALICE}\n`,
        };
      }
      if (cmd.startsWith("unban ")) return { receipt: "acknowledged" };
      return { receipt: "acknowledged" };
    });
    const dialect = createCod4xDialect({ adapter, redact });

    const kick = await dialect.run(
      "players.kick",
      { playerId: COD4X_ID_BOB, playerName: "Bob" },
      { password: PASSWORD },
    );
    expect(kick).toMatchObject({ ok: true, receipt: "answered" });

    const tempban = await dialect.run(
      "players.ban",
      { playerId: COD4X_ID_ALICE, playerName: "Alice", durationSeconds: 3600 },
      { password: PASSWORD },
    );
    expect(tempban).toMatchObject({ ok: true, receipt: "answered" });

    const permban = await dialect.run(
      "players.ban-permanent",
      { playerId: COD4X_ID_ALICE, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(permban).toMatchObject({ ok: true, receipt: "answered" });

    const unban = await dialect.run(
      "bans.remove",
      { identityId: COD4X_ID_ALICE },
      { password: PASSWORD },
    );
    expect(unban).toMatchObject({ ok: true, receipt: "acknowledged" });

    expect(commands).toEqual([
      "status",
      "kick 4",
      "status",
      `tempban ${COD4X_ID_ALICE} 60m Banned`,
      "status",
      `permban ${COD4X_ID_ALICE} Banned`,
      `unban ${COD4X_ID_ALICE}`,
    ]);
    for (const cmd of commands) {
      expect(cmd).not.toContain("Alice");
      expect(cmd).not.toContain("Bob");
    }
    assertNoAddressesLeak([kick, tempban, permban, unban]);
  });

  it("refuses duration over 30 days, sv_legacymode, changed player name, and bans.list", async () => {
    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: COD4X_STATUS_LEGACY,
    }));
    const dialect = createCod4xDialect({ adapter, redact });

    const tooLong = await dialect.run(
      "players.ban",
      { playerId: COD4X_ID_ALICE, playerName: "Alice", durationSeconds: 2_592_001 },
      { password: PASSWORD },
    );
    expect(tooLong).toMatchObject({ ok: false, code: "invalid-args" });
    expect(commands).toEqual([]);

    const legacy = await dialect.run(
      "players.kick",
      { playerId: COD4X_ID_ALICE, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(legacy).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(commands).toEqual(["status"]);
    assertNoAddressesLeak(legacy);

    const noList = await dialect.run("bans.list", {}, { password: PASSWORD });
    expect(noList).toMatchObject({ ok: false, code: "no-handler" });

    const changedRun = fakeAdapter(() => ({
      receipt: "answered",
      answer: COD4X_STATUS_CHANGED_NAME,
    }));
    const changed = await createCod4xDialect({ adapter: changedRun.adapter, redact }).run(
      "players.kick",
      { playerId: COD4X_ID_ALICE, playerName: "Alice" },
      { password: PASSWORD },
    );
    expect(changed).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });
    expect(changedRun.commands).toEqual(["status"]);
  });

  it("cleans bidi/line-separator controls, allows empty names, and lets persistent playerid kick a >64-char cut name (T9119)", async () => {
    const longName = "C".repeat(70);
    const status = `${COD4X_STATUS_EMPTY}  0     0   20 ${COD4X_ID_ALICE} 0                 ${longName}^7  50 ${COD4X_IP_ALICE}  12345 25000\n  1     0   20 ${COD4X_ID_BOB}   0                 \u2028\u202E^7  50 ${COD4X_IP_BOB}  54321 25000\n`;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "status") return { receipt: "answered", answer: status };
      if (cmd === "kick 0") {
        return {
          receipt: "answered",
          answer: `Player kicked: ${longName} ^7id: ${COD4X_ID_ALICE}\n`,
        };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createCod4xDialect({ adapter, redact });
    const list = await dialect.run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      players: [
        { playerId: COD4X_ID_ALICE, name: "C".repeat(64) },
        { playerId: COD4X_ID_BOB, name: "\uFFFD\uFFFD" },
      ],
    });
    // CoD4x uses persistent playerid (not a slot), so the id still decides even when the name was cut.
    const kick = await dialect.run(
      "players.kick",
      { playerId: COD4X_ID_ALICE, playerName: "C".repeat(64) },
      { password: PASSWORD },
    );
    expect(kick).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual(["status", "status", "kick 0"]);
  });
});
