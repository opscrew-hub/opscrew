import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  RUST_BAN_OK,
  RUST_BANLISTEX_FORGED_QUOTE,
  RUST_BANLISTEX_TWO,
  RUST_IP_ALICE,
  RUST_IP_BOB,
  RUST_NOT_FOUND,
  RUST_PLAYERLIST_AFTER_KICK_BOB,
  RUST_PLAYERLIST_EMPTY,
  RUST_PLAYERLIST_TWO,
  RUST_STEAM_ALICE,
  RUST_STEAM_BOB,
  RUST_UNBAN_OK,
} from "../__fixtures__/rust/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { createRustDialect, parseRustBans, parseRustPlayers, RUST_DIALECT } from "./rust";

const PASSWORD = fakeSecret("generic-password", "rust-dialect").replaceAll("-", "");
const redact = (text: string) =>
  text
    .replaceAll(PASSWORD, "[REDACTED]")
    .replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]");

function fakeAdapter(answer: (command: string) => RconResult): {
  adapter: RconAdapter;
  commands: string[];
} {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter("webrcon", async (command) => {
    commands.push(command);
    return answer(command);
  });
  return { adapter, commands };
}

describe("parseRustPlayers & parseRustBans (T9121, T9132)", () => {
  it("parses empty and populated playerlist JSON and drops Address and every other field", () => {
    expect(parseRustPlayers(RUST_PLAYERLIST_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseRustPlayers(RUST_PLAYERLIST_TWO);
    expect(parsed).toEqual({
      ok: true,
      players: [
        { playerId: RUST_STEAM_ALICE, name: "Alice" },
        { playerId: RUST_STEAM_BOB, name: "Bob" },
      ],
    });
    const text = JSON.stringify(parsed);
    expect(text).not.toContain(RUST_IP_ALICE);
    expect(text).not.toContain(RUST_IP_BOB);
    expect(text).not.toContain("198.51.100.77");
    expect(text).not.toContain("203.0.113.88");
  });

  it("fails closed as ambiguous on invalid JSON, non-arrays, bad SteamIDs, or duplicate SteamIDs", () => {
    for (const bad of [
      "not json",
      "{}",
      JSON.stringify([{ SteamID: "123", DisplayName: "Short" }]),
      JSON.stringify([{ SteamID: RUST_STEAM_ALICE, DisplayName: 42 }]),
      JSON.stringify([
        { SteamID: RUST_STEAM_ALICE, DisplayName: "A" },
        { SteamID: RUST_STEAM_ALICE, DisplayName: "B" },
      ]),
    ]) {
      expect(parseRustPlayers(bad), bad).toEqual({ ok: false, code: "ambiguous" });
    }
  });

  it("parses empty and populated banlistex rows (showing timed expiry as 'timed') and fails closed when a name holds quotes", () => {
    expect(parseRustBans("")).toEqual({ ok: true, bans: [] });
    expect(parseRustBans(RUST_BANLISTEX_TWO)).toEqual({
      ok: true,
      bans: [
        { identityId: RUST_STEAM_ALICE, name: "Alice", remaining: "permanent" },
        { identityId: RUST_STEAM_BOB, name: "Bob", remaining: "timed" },
      ],
    });
    expect(parseRustBans(RUST_BANLISTEX_FORGED_QUOTE)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createRustDialect (T9121, T9132)", () => {
  it("supports list, kick, permanent ban (fixed word name), banlistex, unban + server.writecfg, and omits timed ban", async () => {
    expect(RUST_DIALECT.protocol).toBe("webrcon");
    expect(RUST_DIALECT.transport).toBe("tcp");
    expect(RUST_DIALECT.docker).toBe(false);
    expect(RUST_DIALECT.nativeServerScripts).toEqual(["rustserver"]);
    expect(RUST_DIALECT.unsupported).toEqual(["announce", "players.ban"]);

    let listCalls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "playerlist") {
        listCalls += 1;
        return {
          receipt: "answered",
          answer: listCalls === 3 ? RUST_PLAYERLIST_AFTER_KICK_BOB : RUST_PLAYERLIST_TWO,
        };
      }
      if (cmd === `banid ${RUST_STEAM_ALICE} "Player" "Banned"`) {
        return { receipt: "answered", answer: RUST_BAN_OK };
      }
      if (cmd === "banlistex") return { receipt: "answered", answer: RUST_BANLISTEX_TWO };
      if (cmd === `unban ${RUST_STEAM_ALICE}`) {
        return { receipt: "answered", answer: RUST_UNBAN_OK };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createRustDialect({ adapter, redact });

    const list = await dialect.run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      receipt: "answered",
      players: [
        { playerId: RUST_STEAM_ALICE, name: "Alice" },
        { playerId: RUST_STEAM_BOB, name: "Bob" },
      ],
    });
    expect(JSON.stringify(list)).not.toContain(RUST_IP_ALICE);

    expect(
      await dialect.run(
        "players.kick",
        { playerId: RUST_STEAM_BOB, playerName: "Bob" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });

    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: RUST_STEAM_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: RUST_STEAM_ALICE });

    expect(await dialect.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      bans: [
        { identityId: RUST_STEAM_ALICE, name: "Alice", remaining: "permanent" },
        { identityId: RUST_STEAM_BOB, name: "Bob", remaining: "timed" },
      ],
    });

    expect(
      await dialect.run("bans.remove", { identityId: RUST_STEAM_ALICE }, { password: PASSWORD }),
    ).toMatchObject({ ok: true });

    expect(commands).toEqual([
      "playerlist",
      "playerlist",
      `kick ${RUST_STEAM_BOB} Kicked`,
      "playerlist",
      "playerlist",
      `banid ${RUST_STEAM_ALICE} "Player" "Banned"`,
      "server.writecfg",
      "banlistex",
      "banlistex",
      `unban ${RUST_STEAM_ALICE}`,
      "server.writecfg",
    ]);
    // Fixed word "Player" is sent, never the player's name.
    for (const cmd of commands) {
      expect(cmd).not.toContain("Alice");
      expect(cmd).not.toContain("Bob");
    }

    for (const unsupported of ["players.ban", "announce"]) {
      expect(await dialect.run(unsupported, {}, { password: PASSWORD })).toMatchObject({
        ok: false,
        code: "no-handler",
      });
    }
  });

  it("handles not-found replies, cleans bidi/long names, handles key: x/key=1, and rejects truncated answers", async () => {
    const missing = fakeAdapter((cmd) =>
      cmd === "playerlist"
        ? { receipt: "answered", answer: RUST_PLAYERLIST_TWO }
        : { receipt: "answered", answer: RUST_NOT_FOUND },
    );
    expect(
      await createRustDialect({ adapter: missing.adapter, redact }).run(
        "players.ban-permanent",
        { playerId: RUST_STEAM_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "player-gone" });

    const payload = JSON.stringify([
      { SteamID: RUST_STEAM_ALICE, DisplayName: "A\u202E\u2066B", Address: RUST_IP_ALICE },
      { SteamID: RUST_STEAM_BOB, DisplayName: "key: x", Address: RUST_IP_BOB },
      { SteamID: "76561198000000003", DisplayName: "R".repeat(80), Address: RUST_IP_BOB },
    ]);
    const list = await createRustDialect({
      adapter: fakeAdapter(() => ({ receipt: "answered", answer: payload })).adapter,
      redact,
    }).run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      players: [
        { playerId: RUST_STEAM_ALICE, name: "A\uFFFD\uFFFDB" },
        { playerId: RUST_STEAM_BOB, name: "key: [REDACTED]" },
        { playerId: "76561198000000003", name: "R".repeat(64) },
      ],
    });

    const trunc = fakeAdapter(() => ({ receipt: "answered", answer: "[]", truncated: true }));
    expect(
      await createRustDialect({ adapter: trunc.adapter, redact }).run(
        "players.list",
        {},
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });
  });

  it("lets the second playerlist decide kick even for a player named 'not found', and reports too many entries above 1,000 bans", async () => {
    const notFoundList = JSON.stringify([
      { SteamID: RUST_STEAM_ALICE, DisplayName: "not found", Address: RUST_IP_ALICE },
    ]);
    // Kick echoes the player's name ("not found"), and the player is STILL on the roster -> failed (not player-gone!)
    const stillHere = fakeAdapter((cmd) =>
      cmd === "playerlist"
        ? { receipt: "answered", answer: notFoundList }
        : { receipt: "answered", answer: `Kicking ${RUST_STEAM_ALICE} / not found` },
    );
    expect(
      await createRustDialect({ adapter: stillHere.adapter, redact }).run(
        "players.kick",
        { playerId: RUST_STEAM_ALICE, playerName: "not found" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "failed" });

    // Kick echoes the player's name ("not found"), and the second playerlist is empty -> ok
    let calls = 0;
    const kickedOk = fakeAdapter((cmd) => {
      if (cmd === "playerlist") {
        calls += 1;
        return { receipt: "answered", answer: calls === 1 ? notFoundList : "[]" };
      }
      return { receipt: "answered", answer: `Kicking ${RUST_STEAM_ALICE} / not found` };
    });
    expect(
      await createRustDialect({ adapter: kickedOk.adapter, redact }).run(
        "players.kick",
        { playerId: RUST_STEAM_ALICE, playerName: "not found" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });

    // More than 1,000 banlistex rows -> ambiguous with "too many entries" and zero unban commands
    const bigBanList = Array.from(
      { length: 1_001 },
      (_, i) => `${i + 1} ${String(76561198000000000n + BigInt(i))} "P${i}" "Banned" -1`,
    ).join("\n");
    const big = fakeAdapter(() => ({ receipt: "answered", answer: bigBanList }));
    const dBig = createRustDialect({ adapter: big.adapter, redact });
    const listTooBig = await dBig.run("bans.list", {}, { password: PASSWORD });
    expect(listTooBig).toMatchObject({ ok: false, code: "ambiguous" });
    expect(listTooBig.error).toContain("too many entries");

    const removeTooBig = await dBig.run(
      "bans.remove",
      { identityId: "76561198000000000" },
      { password: PASSWORD },
    );
    expect(removeTooBig).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
    expect(removeTooBig.error).toContain("too many entries");
    expect(big.commands).toEqual(["banlistex", "banlistex"]);
  });

  it("never says nothing was sent when only saving the bans fails", async () => {
    for (const save of ["none", "unknown"] as const) {
      const { adapter, commands } = fakeAdapter((cmd) => {
        if (cmd === "playerlist") return { receipt: "answered", answer: RUST_PLAYERLIST_TWO };
        if (cmd === "banlistex") return { receipt: "answered", answer: RUST_BANLISTEX_TWO };
        if (cmd.startsWith("banid ")) return { receipt: "answered", answer: RUST_BAN_OK };
        if (cmd.startsWith("unban ")) return { receipt: "answered", answer: RUST_UNBAN_OK };
        return { receipt: save, code: "unreachable" };
      });
      const dialect = createRustDialect({ adapter, redact });
      expect(
        await dialect.run(
          "players.ban-permanent",
          { playerId: RUST_STEAM_ALICE, playerName: "Alice" },
          { password: PASSWORD },
        ),
      ).toMatchObject({ ok: false, receipt: "answered", code: "ambiguous" });
      expect(commands.at(-1)).toBe("server.writecfg");
      expect(
        await dialect.run("bans.remove", { identityId: RUST_STEAM_ALICE }, { password: PASSWORD }),
      ).toMatchObject({ ok: false, receipt: "answered", code: "ambiguous" });
      expect(commands.at(-1)).toBe("server.writecfg");
    }
  });
});
