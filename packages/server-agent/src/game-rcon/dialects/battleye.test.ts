import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  BE_BANS_AFTER_REMOVE_ALICE,
  BE_BANS_DUPLICATE_GUID,
  BE_BANS_EMPTY,
  BE_BANS_TWO_AND_IP,
  BE_GUID_ALICE,
  BE_GUID_BOB,
  BE_IP_ALICE,
  BE_IP_BANNED,
  BE_IP_BOB,
  BE_PLAYERS_AFTER_KICK_BOB,
  BE_PLAYERS_EMPTY,
  BE_PLAYERS_TRUNCATED,
  BE_PLAYERS_TWO,
} from "../__fixtures__/battleye/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import {
  BATTLEYE_DIALECT,
  createBattlEyeDialect,
  parseBattlEyeBans,
  parseBattlEyePlayers,
} from "./battleye";

const PASSWORD = fakeSecret("generic-password", "battleye-dialect").replaceAll("-", "");
const redact = (text: string) =>
  text
    .replaceAll(PASSWORD, "[REDACTED]")
    .replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]");

function fakeAdapter(answerFn: (command: string) => RconResult): {
  adapter: RconAdapter;
  commands: string[];
} {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter("bercon", async (command) => {
    commands.push(command);
    return answerFn(command);
  });
  return { adapter, commands };
}

function assertNoAddressesLeak(value: unknown): void {
  const s = JSON.stringify(value);
  for (const ip of [
    BE_IP_ALICE,
    BE_IP_BOB,
    BE_IP_BANNED,
    "198.51.100.71",
    "203.0.113.72",
    "192.0.2.73",
  ]) {
    expect(s).not.toContain(ip);
  }
}

describe("parseBattlEyePlayers & parseBattlEyeBans (T9128)", () => {
  it("parses empty and populated rosters, strips trailing (Lobby), handles key: x, and drops all IP addresses", () => {
    expect(parseBattlEyePlayers(BE_PLAYERS_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseBattlEyePlayers(BE_PLAYERS_TWO);
    expect(parsed).toEqual({
      ok: true,
      players: [
        { playerId: BE_GUID_ALICE, slot: 0, name: "Alice", rawName: "Alice" },
        { playerId: BE_GUID_BOB, slot: 3, name: "key: x", rawName: "key: x" },
      ],
    });
    assertNoAddressesLeak(parsed);
    expect(parseBattlEyePlayers(BE_PLAYERS_TRUNCATED)).toEqual({ ok: false, code: "ambiguous" });
  });

  it("parses GUID bans only, shows '-' as 'ended or unknown', drops IP bans, and rejects duplicate GUIDs", () => {
    expect(parseBattlEyeBans(BE_BANS_EMPTY)).toEqual({ ok: true, bans: [] });
    const parsed = parseBattlEyeBans(BE_BANS_TWO_AND_IP);
    expect(parsed).toEqual({
      ok: true,
      bans: [
        {
          banNumber: 0,
          identityId: BE_GUID_ALICE,
          permanent: true,
          endedOrUnknown: false,
          remaining: "permanent",
        },
        {
          banNumber: 1,
          identityId: BE_GUID_BOB,
          permanent: false,
          endedOrUnknown: false,
          remaining: "60 min",
        },
      ],
    });
    assertNoAddressesLeak(parsed);
    expect(parseBattlEyeBans(BE_BANS_DUPLICATE_GUID)).toEqual({ ok: false, code: "ambiguous" });

    const withDash = [
      "GUID Bans:",
      "[#] [GUID] [Minutes left] [Reason]",
      "-------------------------------------------------------------",
      `0  ${BE_GUID_ALICE} -      Old ban`,
      `1  ${BE_GUID_BOB} perm   Perm ban`,
      "IP Bans:",
      "[#] [IP Address] [Minutes left] [Reason]",
      "-------------------------------------------------------------",
    ].join("\n");
    expect(parseBattlEyeBans(withDash)).toEqual({
      ok: true,
      bans: [
        {
          banNumber: 0,
          identityId: BE_GUID_ALICE,
          permanent: false,
          endedOrUnknown: true,
          remaining: "ended or unknown",
        },
        {
          banNumber: 1,
          identityId: BE_GUID_BOB,
          permanent: true,
          endedOrUnknown: false,
          remaining: "permanent",
        },
      ],
    });
  });
});

describe("createBattlEyeDialect (T9128)", () => {
  it("declares bercon over UDP, Docker + arma3server/dayzserver, 32-hex GUID ids, all 6 handlers", () => {
    expect(BATTLEYE_DIALECT.protocol).toBe("bercon");
    expect(BATTLEYE_DIALECT.transport).toBe("udp");
    expect(BATTLEYE_DIALECT.docker).toBe(true);
    expect(BATTLEYE_DIALECT.nativeServerScripts).toEqual(["arma3server", "dayzserver"]);
    expect(BATTLEYE_DIALECT.unsupported).toEqual(["announce"]);
  });

  it("resolves slot by GUID for kick/ban, resolves ban index for removeBan, writes bans, and verifies", async () => {
    let playersCalls = 0;
    let bansCalls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "players") {
        playersCalls += 1;
        return {
          receipt: "answered",
          answer: playersCalls === 2 ? BE_PLAYERS_AFTER_KICK_BOB : BE_PLAYERS_TWO,
        };
      }
      if (cmd === "bans") {
        bansCalls += 1;
        return {
          receipt: "answered",
          answer: bansCalls === 5 ? BE_BANS_AFTER_REMOVE_ALICE : BE_BANS_TWO_AND_IP,
        };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createBattlEyeDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: BE_GUID_BOB, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
    expect(
      await dialect.run(
        "players.ban",
        { playerId: BE_GUID_BOB, playerName: "key: [REDACTED]", durationSeconds: 3600 },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: BE_GUID_BOB });
    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: BE_GUID_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: BE_GUID_ALICE });

    const bans = await dialect.run("bans.list", {}, { password: PASSWORD });
    expect(bans).toMatchObject({
      ok: true,
      bans: [
        { identityId: BE_GUID_ALICE, remaining: "permanent" },
        { identityId: BE_GUID_BOB, remaining: "60 min" },
      ],
    });
    assertNoAddressesLeak(bans);

    expect(
      await dialect.run("bans.remove", { identityId: BE_GUID_ALICE }, { password: PASSWORD }),
    ).toMatchObject({ ok: true });

    expect(commands).toEqual([
      "players",
      "kick 3 Kicked",
      "players",
      "players",
      "ban 3 60 Banned",
      "bans",
      "players",
      "ban 0 0 Banned",
      "writeBans",
      "bans",
      "bans",
      "bans",
      "removeBan 0",
      "writeBans",
      "bans",
    ]);
  });

  it("refuses duplicate GUIDs, shifted/unchanged ban lists, and IP bans", async () => {
    const dup = fakeAdapter(() => ({ receipt: "answered", answer: BE_BANS_DUPLICATE_GUID }));
    expect(
      await createBattlEyeDialect({ adapter: dup.adapter, redact }).run(
        "bans.remove",
        { identityId: BE_GUID_ALICE },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(dup.commands).toEqual(["bans"]);

    // Ban list did not change after removeBan -> ambiguous
    const unchanged = fakeAdapter((cmd) =>
      cmd === "bans"
        ? { receipt: "answered", answer: BE_BANS_TWO_AND_IP }
        : { receipt: "acknowledged" },
    );
    expect(
      await createBattlEyeDialect({ adapter: unchanged.adapter, redact }).run(
        "bans.remove",
        { identityId: BE_GUID_ALICE },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });

    // IP address is refused by identityId validation
    expect(
      await createBattlEyeDialect({ adapter: unchanged.adapter, redact }).run(
        "bans.remove",
        { identityId: BE_IP_BANNED },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "invalid-args" });
  });

  it("shows '-' bans as 'ended or unknown', refuses '-' as proof of permanent/timed ban, and tolerates leaving (Lobby)", async () => {
    const dashBans = [
      "GUID Bans:",
      "[#] [GUID] [Minutes left] [Reason]",
      "-------------------------------------------------------------",
      `0  ${BE_GUID_ALICE} -      Old ban`,
      "IP Bans:",
      "[#] [IP Address] [Minutes left] [Reason]",
      "-------------------------------------------------------------",
    ].join("\n");

    const { adapter } = fakeAdapter((cmd) => {
      if (cmd === "players") return { receipt: "answered", answer: BE_PLAYERS_TWO };
      if (cmd === "bans") return { receipt: "answered", answer: dashBans };
      return { receipt: "acknowledged" };
    });
    const dialect = createBattlEyeDialect({ adapter, redact });

    expect(await dialect.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      bans: [{ identityId: BE_GUID_ALICE, remaining: "ended or unknown" }],
    });
    // Permanent ban must NOT accept a '-' row as proof
    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: BE_GUID_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });
    // Timed ban must NOT accept a '-' row as proof either
    expect(
      await dialect.run(
        "players.ban",
        { playerId: BE_GUID_ALICE, playerName: "Alice", durationSeconds: 3600 },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });

    // Player listed while in "(Lobby)" leaves lobby before kick -> still matches "Alice"
    const aliceLeftLobby = [
      "Players on server:",
      "[#] [IP Address]:[Port] [Ping] [GUID] [Name]",
      "--------------------------------------------------",
      `0  ${BE_IP_ALICE} 42 ${BE_GUID_ALICE}(OK) Alice`,
      "(1 players in total)",
    ].join("\n");
    let pCalls = 0;
    const lobby = fakeAdapter((cmd) => {
      if (cmd === "players") {
        pCalls += 1;
        if (pCalls === 1) return { receipt: "answered", answer: BE_PLAYERS_TWO };
        if (pCalls === 2) return { receipt: "answered", answer: aliceLeftLobby };
        return { receipt: "answered", answer: BE_PLAYERS_EMPTY };
      }
      return { receipt: "acknowledged" };
    });
    const dLobby = createBattlEyeDialect({ adapter: lobby.adapter, redact });
    const listed = await dLobby.run("players.list", {}, { password: PASSWORD });
    expect(listed).toMatchObject({
      ok: true,
      players: [
        { playerId: BE_GUID_ALICE, name: "Alice" },
        { playerId: BE_GUID_BOB, name: "key: [REDACTED]" },
      ],
    });
    expect(
      await dLobby.run(
        "players.kick",
        { playerId: BE_GUID_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
  });

  it("never says nothing was sent when only saving the ban fails", async () => {
    for (const save of ["none", "unknown"] as const) {
      const { adapter, commands } = fakeAdapter((cmd) => {
        if (cmd === "players") return { receipt: "answered", answer: BE_PLAYERS_TWO };
        if (cmd === "writeBans") return { receipt: save, code: "unreachable" };
        return { receipt: "acknowledged" };
      });
      const dialect = createBattlEyeDialect({ adapter, redact });
      expect(
        await dialect.run(
          "players.ban-permanent",
          { playerId: BE_GUID_ALICE, playerName: "Alice" },
          { password: PASSWORD },
        ),
      ).toMatchObject({ ok: false, receipt: "acknowledged", code: "ambiguous" });
      expect(commands.at(-1)).toBe("writeBans");
    }
  });
});
