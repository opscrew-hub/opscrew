import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  MC_BAN_ALREADY,
  MC_BAN_OK,
  MC_BANNED_PLAYERS_EMPTY,
  MC_BANNED_PLAYERS_JSON,
  MC_KICK_OK,
  MC_LIST_COUNT_MISMATCH,
  MC_LIST_DUPLICATE_UUID,
  MC_LIST_EMPTY,
  MC_LIST_FORGED_COLOR,
  MC_LIST_FORGED_SELECTOR,
  MC_LIST_OTHER_LANGUAGE,
  MC_LIST_PLUGIN_TEXT,
  MC_LIST_TWO,
  MC_NO_PLAYER,
  MC_UUID_ALICE,
  MC_UUID_BOB,
} from "../__fixtures__/minecraft-java/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import {
  createMinecraftJavaDialect,
  MINECRAFT_JAVA_DIALECT,
  parseMinecraftJavaBans,
  parseMinecraftJavaPlayers,
} from "./minecraft-java";

const PASSWORD = fakeSecret("generic-password", "mc-dialect").replaceAll("-", "");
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

describe("parseMinecraftJavaPlayers", () => {
  it("parses an empty roster and a populated roster", () => {
    expect(parseMinecraftJavaPlayers(MC_LIST_EMPTY)).toEqual({ ok: true, players: [] });
    expect(parseMinecraftJavaPlayers(MC_LIST_TWO)).toEqual({
      ok: true,
      players: [
        { playerId: MC_UUID_ALICE, name: "Alice_1" },
        { playerId: MC_UUID_BOB, name: "Bob" },
      ],
    });
  });

  it("fails closed as ambiguous on changed language, plugin text, forged names, count mismatch, or duplicate UUIDs", () => {
    for (const bad of [
      "",
      MC_LIST_DUPLICATE_UUID,
      MC_LIST_COUNT_MISMATCH,
      MC_LIST_FORGED_SELECTOR,
      MC_LIST_FORGED_COLOR,
      MC_LIST_OTHER_LANGUAGE,
      MC_LIST_PLUGIN_TEXT,
      "There are 0 of a max of 20 players online: stray",
      "There are 1 of a max of 20 players online: ",
      `There are 1 of a max of 20 players online: Name With Spaces (${MC_UUID_ALICE})`,
      `There are 1 of a max of 20 players online: Alice_1 (${MC_UUID_ALICE})\nextra`,
    ]) {
      expect(parseMinecraftJavaPlayers(bad), bad).toEqual({ ok: false, code: "ambiguous" });
    }
  });
});

describe("parseMinecraftJavaBans", () => {
  it("parses banned-players.json entries and drops source/created/reason fields", () => {
    expect(parseMinecraftJavaBans(MC_BANNED_PLAYERS_EMPTY)).toEqual({ ok: true, bans: [] });
    expect(parseMinecraftJavaBans(MC_BANNED_PLAYERS_JSON)).toEqual({
      ok: true,
      bans: [{ identityId: MC_UUID_BOB, name: "Bob", remaining: "forever" }],
    });
  });

  it("rejects malformed JSON, non-arrays, invalid UUIDs, or duplicate UUIDs", () => {
    for (const bad of [
      "not json",
      "{}",
      JSON.stringify([{ uuid: "not-a-uuid", name: "Bob" }]),
      JSON.stringify([{ uuid: MC_UUID_BOB, name: "" }]),
      JSON.stringify([
        { uuid: MC_UUID_BOB, name: "Bob" },
        { uuid: MC_UUID_BOB, name: "Bob2" },
      ]),
    ]) {
      expect(parseMinecraftJavaBans(bad), bad).toEqual({ ok: false, code: "ambiguous" });
    }
  });
});

describe("createMinecraftJavaDialect", () => {
  it("declares its protocol, scripts, UUID ids, banListFile, bans.remove, and omits players.ban", () => {
    expect(MINECRAFT_JAVA_DIALECT.protocol).toBe("source");
    expect(MINECRAFT_JAVA_DIALECT.transport).toBe("tcp");
    expect(MINECRAFT_JAVA_DIALECT.nativeServerScripts).toEqual(["mcserver", "pmcserver"]);
    expect(MINECRAFT_JAVA_DIALECT.banId).toEqual(MINECRAFT_JAVA_DIALECT.playerId);
    expect(MINECRAFT_JAVA_DIALECT.unsupported).toEqual(["announce", "players.ban"]);
  });

  it("kicks and permanently bans strictly by UUID via execute as <uuid> run ... @s[type=player], never putting a name on the console line", async () => {
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "list uuids") return { receipt: "answered", answer: MC_LIST_TWO };
      if (cmd.includes("kick")) return { receipt: "answered", answer: MC_KICK_OK };
      if (cmd.includes("ban")) return { receipt: "answered", answer: MC_BAN_OK };
      return { receipt: "acknowledged" };
    });
    const dialect = createMinecraftJavaDialect({ adapter, redact });

    const kick = await dialect.run(
      "players.kick",
      { playerId: MC_UUID_ALICE.toUpperCase(), playerName: "Alice_1" },
      { password: PASSWORD },
    );
    expect(kick).toMatchObject({ ok: true, receipt: "answered" });

    const ban = await dialect.run(
      "players.ban-permanent",
      { playerId: MC_UUID_ALICE, playerName: "Alice_1" },
      { password: PASSWORD },
    );
    expect(ban).toMatchObject({ ok: true, receipt: "answered" });

    expect(commands).toEqual([
      "list uuids",
      `execute as ${MC_UUID_ALICE} run kick @s[type=player]`,
      "list uuids",
      `execute as ${MC_UUID_ALICE} run ban @s[type=player]`,
    ]);
    for (const cmd of commands) {
      expect(cmd).not.toContain("Alice_1");
    }
  });

  it("never sends a kick or ban when the player is gone, changed name, or has a forged name", async () => {
    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: MC_LIST_TWO,
    }));
    const dialect = createMinecraftJavaDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: "550e8400-e29b-41d4-a716-446655440099", playerName: "Ghost" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-gone" });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: MC_UUID_ALICE, playerName: "@a; stop" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });

    expect(commands).toEqual(["list uuids", "list uuids"]);
  });

  it("fails closed on already-banned, no-player-found, empty acknowledgement, or plugin reply after kick/ban", async () => {
    for (const [handler, reply, expectedCode] of [
      ["players.ban-permanent", { receipt: "answered", answer: MC_BAN_ALREADY }, "failed"],
      ["players.kick", { receipt: "answered", answer: MC_NO_PLAYER }, "player-gone"],
      ["players.kick", { receipt: "acknowledged" }, "ambiguous"],
      [
        "players.kick",
        { receipt: "answered", answer: "Kicked Bob: Kicked by an operator" },
        "ambiguous",
      ],
      ["players.kick", { receipt: "answered", answer: "[Plugin] kicked" }, "ambiguous"],
    ] as const) {
      const { adapter } = fakeAdapter((cmd) =>
        cmd === "list uuids" ? { receipt: "answered", answer: MC_LIST_TWO } : reply,
      );
      const dialect = createMinecraftJavaDialect({ adapter, redact });
      const res = await dialect.run(
        handler,
        { playerId: MC_UUID_ALICE, playerName: "Alice_1" },
        { password: PASSWORD },
      );
      expect(res, `${handler} -> ${JSON.stringify(reply)}`).toMatchObject({
        ok: false,
        code: expectedCode,
      });
    }
  });

  it("refuses players.ban, bans.remove, announce, and bans.list when banned-players.json is not offered or missing", async () => {
    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: MC_LIST_EMPTY,
    }));
    const withoutFile = createMinecraftJavaDialect({ adapter, redact });
    expect(withoutFile.supports("bans.list")).toBe(false);
    expect(withoutFile.supports("players.ban")).toBe(false);
    expect(withoutFile.supports("bans.remove")).toBe(false);
    expect(withoutFile.supports("announce")).toBe(false);
    expect(await withoutFile.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      receipt: "none",
      code: "no-handler",
    });

    const missingFile = createMinecraftJavaDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: false, code: "missing-file" }),
    });
    expect(await missingFile.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      receipt: "none",
      code: "no-handler",
    });

    const withFile = createMinecraftJavaDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: true, text: MC_BANNED_PLAYERS_JSON }),
      hasBanListFile: () => true,
    });
    expect(withFile.supports("bans.list")).toBe(true);
    expect(withFile.supports("bans.remove")).toBe(true);
    expect(await withFile.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      receipt: "answered",
      bans: [{ identityId: MC_UUID_BOB, name: "Bob", remaining: "forever" }],
    });
    // bans.list never sends `banlist players` over RCON!
    expect(commands).toEqual([]);
  });

  it("unbans by UUID using the name from banned-players.json under ADR 0043's one exception, confirming removal afterwards (T9120)", async () => {
    let fileText = MC_BANNED_PLAYERS_JSON;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "pardon Bob") {
        fileText = MC_BANNED_PLAYERS_EMPTY;
        return { receipt: "answered", answer: "Unbanned Bob\n" };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createMinecraftJavaDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: true, text: fileText }),
      hasBanListFile: () => true,
    });

    const ok = await dialect.run(
      "bans.remove",
      { identityId: MC_UUID_BOB.toUpperCase() },
      { password: PASSWORD },
    );
    expect(ok).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual(["pardon Bob"]);

    // Rejects any extra argument (caller can never pass a name to bans.remove).
    const withExtraName = await dialect.run(
      "bans.remove",
      { identityId: MC_UUID_BOB, playerName: "Bob" },
      { password: PASSWORD },
    );
    expect(withExtraName).toMatchObject({ ok: false, receipt: "none", code: "invalid-args" });
    expect(commands).toEqual(["pardon Bob"]);
  });

  it("bans.remove sends nothing on bad names, missing/duplicate UUID, or duplicate name across UUIDs, and returns ambiguous if UUID remains after pardon (T9120)", async () => {
    // Names outside ^[A-Za-z0-9_]{1,16}$ (never cleaned or cut) send nothing.
    for (const badName of ["Bad Name", "Bad\nName", "@a", "A".repeat(17), "", "Bob\u202E"]) {
      const { adapter, commands } = fakeAdapter(() => ({ receipt: "acknowledged" }));
      const dialect = createMinecraftJavaDialect({
        adapter,
        redact,
        readBanListFile: async () => ({
          ok: true,
          text: JSON.stringify([{ uuid: MC_UUID_BOB, name: badName }]),
        }),
        hasBanListFile: () => true,
      });
      const res = await dialect.run(
        "bans.remove",
        { identityId: MC_UUID_BOB },
        { password: PASSWORD },
      );
      expect(res, JSON.stringify(badName)).toMatchObject({
        ok: false,
        receipt: "none",
        code: "ambiguous",
      });
      expect(commands, JSON.stringify(badName)).toEqual([]);
    }

    // Missing UUID -> ban-gone, sends nothing.
    {
      const { adapter, commands } = fakeAdapter(() => ({ receipt: "acknowledged" }));
      const dialect = createMinecraftJavaDialect({
        adapter,
        redact,
        readBanListFile: async () => ({ ok: true, text: MC_BANNED_PLAYERS_JSON }),
        hasBanListFile: () => true,
      });
      expect(
        await dialect.run("bans.remove", { identityId: MC_UUID_ALICE }, { password: PASSWORD }),
      ).toMatchObject({ ok: false, receipt: "none", code: "ban-gone" });
      expect(commands).toEqual([]);
    }

    // UUID listed twice -> ambiguous, sends nothing.
    {
      const { adapter, commands } = fakeAdapter(() => ({ receipt: "acknowledged" }));
      const dialect = createMinecraftJavaDialect({
        adapter,
        redact,
        readBanListFile: async () => ({
          ok: true,
          text: JSON.stringify([
            { uuid: MC_UUID_BOB, name: "Bob" },
            { uuid: MC_UUID_BOB, name: "Bob2" },
          ]),
        }),
        hasBanListFile: () => true,
      });
      expect(
        await dialect.run("bans.remove", { identityId: MC_UUID_BOB }, { password: PASSWORD }),
      ).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
      expect(commands).toEqual([]);
    }

    // Same name listed under two UUIDs (including case collision) -> ambiguous, sends nothing.
    for (const otherName of ["Bob", "bob"]) {
      const { adapter, commands } = fakeAdapter(() => ({ receipt: "acknowledged" }));
      const dialect = createMinecraftJavaDialect({
        adapter,
        redact,
        readBanListFile: async () => ({
          ok: true,
          text: JSON.stringify([
            { uuid: MC_UUID_BOB, name: "Bob" },
            { uuid: MC_UUID_ALICE, name: otherName },
          ]),
        }),
        hasBanListFile: () => true,
      });
      expect(
        await dialect.run("bans.remove", { identityId: MC_UUID_BOB }, { password: PASSWORD }),
        otherName,
      ).toMatchObject({ ok: false, receipt: "none", code: "ambiguous" });
      expect(commands).toEqual([]);
    }

    // UUID still in banned-players.json after pardon (e.g. player renamed) -> ambiguous.
    {
      const { adapter, commands } = fakeAdapter(() => ({
        receipt: "answered",
        answer: "Unbanned Bob\n",
      }));
      const dialect = createMinecraftJavaDialect({
        adapter,
        redact,
        readBanListFile: async () => ({ ok: true, text: MC_BANNED_PLAYERS_JSON }),
        hasBanListFile: () => true,
      });
      expect(
        await dialect.run("bans.remove", { identityId: MC_UUID_BOB }, { password: PASSWORD }),
      ).toMatchObject({ ok: false, receipt: "answered", code: "ambiguous" });
      expect(commands).toEqual(["pardon Bob"]);
    }
  });
});
