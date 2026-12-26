import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it, vi } from "vitest";
import { FakeSourceServer } from "../__fixtures__/fake-source";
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
import { loginAccepted, answer as sourceAnswer } from "../__fixtures__/source/packets";
import { createCommandSessionAdapter, RCON_LIMITS, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import {
  createMinecraftJavaDialect,
  MINECRAFT_JAVA_DIALECT,
  MINECRAFT_MAX_BAN_LIST_ENTRIES,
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
      const stillThere = await dialect.run(
        "bans.remove",
        { identityId: MC_UUID_BOB },
        { password: PASSWORD },
      );
      expect(stillThere).toMatchObject({ ok: false, receipt: "answered", code: "ambiguous" });
      expect(String(stillThere.error)).toContain("still in banned-players.json");
      expect(commands).toEqual(["pardon Bob"]);
    }

    // Finding 18: unreadable banned-players.json after pardon says it couldn't be checked (not "still in it").
    {
      let reads = 0;
      const { adapter } = fakeAdapter(() => ({ receipt: "answered", answer: "Unbanned Bob\n" }));
      const dialect = createMinecraftJavaDialect({
        adapter,
        redact,
        readBanListFile: async () => {
          reads += 1;
          return reads === 1
            ? { ok: true, text: MC_BANNED_PLAYERS_JSON }
            : { ok: false, code: "read-failed" };
        },
        hasBanListFile: () => true,
      });
      const unread = await dialect.run(
        "bans.remove",
        { identityId: MC_UUID_BOB },
        { password: PASSWORD },
      );
      expect(unread).toMatchObject({ ok: false, receipt: "answered", code: "ambiguous" });
      expect(String(unread.error)).toContain("could not be checked");
      expect(String(unread.error)).not.toContain("still in banned-players.json");
    }
  });

  it("maps an empty kick/ban answer to player-gone when a follow-up list uuids shows the UUID left (finding 15)", async () => {
    let listCalls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "list uuids") {
        listCalls += 1;
        return { receipt: "answered", answer: listCalls === 1 ? MC_LIST_TWO : MC_LIST_EMPTY };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createMinecraftJavaDialect({ adapter, redact });
    const res = await dialect.run(
      "players.kick",
      { playerId: MC_UUID_ALICE, playerName: "Alice_1" },
      { password: PASSWORD },
    );
    expect(res).toMatchObject({ ok: false, receipt: "acknowledged", code: "player-gone" });
    expect(commands).toEqual([
      "list uuids",
      `execute as ${MC_UUID_ALICE} run kick @s[type=player]`,
      "list uuids",
    ]);
  });

  it("supports > 256 bans in bans.list, explains > 1,000 entries plainly, and lets bans.remove scan the entire 1 MiB file (finding 11)", async () => {
    const makeBan = (i: number) => ({
      uuid: `550e8400-e29b-41d4-a716-${String(i).padStart(12, "0")}`,
      name: `Player_${i}`,
      expires: "forever",
    });

    // 300 bans (> 256 roster cap): bans.list succeeds!
    const bans300 = JSON.stringify(Array.from({ length: 300 }, (_, i) => makeBan(i + 1)));
    const { adapter: a1 } = fakeAdapter(() => ({ receipt: "acknowledged" }));
    const d300 = createMinecraftJavaDialect({
      adapter: a1,
      redact,
      readBanListFile: async () => ({ ok: true, text: bans300 }),
      hasBanListFile: () => true,
    });
    const list300 = await d300.run("bans.list", {}, { password: PASSWORD });
    expect(list300).toMatchObject({ ok: true });
    expect((list300.bans as unknown[]).length).toBe(300);

    // 1,005 bans (> MINECRAFT_MAX_BAN_LIST_ENTRIES): bans.list explains plainly, while bans.remove still unbans #1,005!
    const allEntries = Array.from({ length: MINECRAFT_MAX_BAN_LIST_ENTRIES + 5 }, (_, i) =>
      makeBan(i + 1),
    );
    const target = allEntries.at(-1) as { uuid: string; name: string; expires: string };
    let fileText = JSON.stringify(allEntries);
    const { adapter: a2, commands } = fakeAdapter((cmd) => {
      if (cmd === `pardon ${target.name}`) {
        fileText = JSON.stringify(allEntries.slice(0, -1));
        return { receipt: "answered", answer: `Unbanned ${target.name}\n` };
      }
      return { receipt: "acknowledged" };
    });
    const dLarge = createMinecraftJavaDialect({
      adapter: a2,
      redact,
      readBanListFile: async () => ({ ok: true, text: fileText }),
      hasBanListFile: () => true,
    });
    const tooMany = await dLarge.run("bans.list", {}, { password: PASSWORD });
    expect(tooMany).toMatchObject({ ok: false, code: "ambiguous" });
    expect(String(tooMany.error)).toContain(String(allEntries.length));

    const removed = await dLarge.run(
      "bans.remove",
      { identityId: target.uuid },
      { password: PASSWORD },
    );
    expect(removed).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual([`pardon ${target.name}`]);
  });

  it("joins a 90-player Minecraft list uuids split across two Source RCON packets (cut inside a row and at a row's end) (finding 7)", async () => {
    vi.useFakeTimers();
    try {
      const entries = Array.from({ length: 90 }, (_, i) => {
        const uuid = `550e8400-e29b-41d4-a716-${String(i + 1).padStart(12, "0")}`;
        return `Player_${i + 1} (${uuid})`;
      });
      const full = `There are 90 of a max of 100 players online: ${entries.join(", ")}`;
      expect(Buffer.byteLength(full, "utf8")).toBeGreaterThan(4_096);

      // Case 1: cut inside a row (at byte 4096, mid-UUID)
      const splitInside = [full.slice(0, 4_096), full.slice(4_096)] as const;
      // Case 2: cut cleanly at a row boundary (right after `, `)
      const commaIdx = full.indexOf(", ", 3_900) + 2;
      const splitBoundary = [full.slice(0, commaIdx), full.slice(commaIdx)] as const;

      for (const [p1, p2] of [splitInside, splitBoundary] as const) {
        const fake = new FakeSourceServer({
          login: () => [{ bytes: loginAccepted() }],
          command: (pkt) => [
            { bytes: sourceAnswer(pkt.id, p1) },
            { bytes: sourceAnswer(pkt.id, p2), afterMs: 20 },
          ],
        });
        const adapter = sourceAdapter({ connectTcp: fake.connectTcp, host: "app", port: 25575 });
        const dialect = createMinecraftJavaDialect({ adapter, redact });
        const pending = dialect.run("players.list", {}, { password: PASSWORD });
        await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs * 2);
        const res = await pending;
        expect(res).toMatchObject({ ok: true, receipt: "answered" });
        expect((res.players as unknown[]).length).toBe(90);
      }

      // Incomplete first packet alone (missing players) fails closed as ambiguous:
      const fakePartial = new FakeSourceServer({
        login: () => [{ bytes: loginAccepted() }],
        command: (pkt) => [{ bytes: sourceAnswer(pkt.id, splitBoundary[0]) }],
      });
      const partialAdapter = sourceAdapter({
        connectTcp: fakePartial.connectTcp,
        host: "app",
        port: 25575,
      });
      const pendingPartial = createMinecraftJavaDialect({ adapter: partialAdapter, redact }).run(
        "players.list",
        {},
        { password: PASSWORD },
      );
      await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs * 2);
      expect(await pendingPartial).toMatchObject({ ok: false, code: "ambiguous" });
    } finally {
      vi.useRealTimers();
    }
  });
});
