import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import {
  SANDSTORM_BANS_EMPTY,
  SANDSTORM_BANS_ONE,
  SANDSTORM_BANS_TWO,
  SANDSTORM_IP_ALICE,
  SANDSTORM_IP_BOB,
  SANDSTORM_LIST_AFTER_KICK_BOB,
  SANDSTORM_LIST_EMPTY,
  SANDSTORM_LIST_FORGED_PIPE,
  SANDSTORM_LIST_INVALID_GAMESTATE,
  SANDSTORM_LIST_TWO_AND_BOT,
  SANDSTORM_STEAM_ALICE,
  SANDSTORM_STEAM_BOB,
} from "../__fixtures__/sandstorm/answers";
import { answer, loginAccepted, valveEndProbe } from "../__fixtures__/source/packets";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import {
  createSandstormDialect,
  parseSandstormBans,
  parseSandstormPlayers,
  SANDSTORM_BAN_LIST_FILE,
  SANDSTORM_DIALECT,
} from "./sandstorm";

const PASSWORD = fakeSecret("generic-password", "sandstorm-dialect").replaceAll("-", "");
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
  for (const ip of [SANDSTORM_IP_ALICE, SANDSTORM_IP_BOB]) {
    expect(s).not.toContain(ip);
  }
}

describe("parseSandstormPlayers & parseSandstormBans (T9131)", () => {
  it("parses horizontal and per-line listplayers, omits bots, and drops all IP addresses", () => {
    expect(parseSandstormPlayers(SANDSTORM_LIST_EMPTY)).toEqual({ ok: true, players: [] });
    const two = parseSandstormPlayers(SANDSTORM_LIST_TWO_AND_BOT);
    expect(two).toEqual({
      ok: true,
      players: [
        { playerId: SANDSTORM_STEAM_ALICE, name: "Alice", rawName: "Alice" },
        { playerId: SANDSTORM_STEAM_BOB, name: "key: x", rawName: "key: x" },
      ],
    });
    assertNoAddressesLeak(two);

    const perLine = parseSandstormPlayers(SANDSTORM_LIST_AFTER_KICK_BOB);
    expect(perLine).toEqual({
      ok: true,
      players: [{ playerId: SANDSTORM_STEAM_ALICE, name: "Alice", rawName: "Alice" }],
    });
    assertNoAddressesLeak(perLine);
  });

  it("fails closed on Invalid gamestate, forged pipes (including 5-pipe empty-IP forgery), and malformed Bans.json", () => {
    expect(parseSandstormPlayers(SANDSTORM_LIST_INVALID_GAMESTATE)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    expect(parseSandstormPlayers(SANDSTORM_LIST_FORGED_PIPE)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    // Hostile name with 5 `|` trying to forge a whole second entry with an empty IP cell
    const forgedFivePipes = [
      " ID \t| Name           \t| NetID                     \t| IP             \t| Score \t|",
      "=======================================================================================",
      ` 1 \t| x|SteamNWI:76561198000000099||0|2|y \t| SteamNWI:${SANDSTORM_STEAM_ALICE} \t| ${SANDSTORM_IP_ALICE} \t| 10 \t|`,
      "",
    ].join("\n");
    expect(parseSandstormPlayers(forgedFivePipes)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseSandstormBans("not json")).toEqual({ ok: false, code: "ambiguous" });
    expect(parseSandstormBans(JSON.stringify([{ playerId: "bad" }]))).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });

  it("parses Bans.json entries without labeling duration 0 as permanent", () => {
    expect(parseSandstormBans(SANDSTORM_BANS_EMPTY)).toEqual({ ok: true, bans: [] });
    const parsed = parseSandstormBans(SANDSTORM_BANS_TWO);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.bans.map(({ identityId, remaining }) => ({ identityId, remaining }))).toEqual([
        { identityId: SANDSTORM_STEAM_ALICE, remaining: "duration 0" },
        { identityId: SANDSTORM_STEAM_BOB, remaining: "60 min" },
      ]);
    }
  });
});

describe("createSandstormDialect (T9131)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("declares source over TCP, Docker + inssserver (not insserver), Bans.json, and omits timed ban", () => {
    expect(SANDSTORM_DIALECT.protocol).toBe("source");
    expect(SANDSTORM_DIALECT.transport).toBe("tcp");
    expect(SANDSTORM_DIALECT.docker).toBe(true);
    expect(SANDSTORM_DIALECT.nativeServerScripts).toEqual(["inssserver"]);
    expect(SANDSTORM_DIALECT.banListFile).toBe(SANDSTORM_BAN_LIST_FILE);
    expect(SANDSTORM_DIALECT.unsupported).toEqual(["announce", "players.ban"]);
  });

  it("kicks (proven by listplayers), permbans (proven by Bans.json), lists and removes bans (proven by Bans.json)", async () => {
    let listCalls = 0;
    let bansText = SANDSTORM_BANS_EMPTY;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "listplayers") {
        listCalls += 1;
        return {
          receipt: "answered",
          answer: listCalls === 2 ? SANDSTORM_LIST_AFTER_KICK_BOB : SANDSTORM_LIST_TWO_AND_BOT,
        };
      }
      if (cmd === `permban ${SANDSTORM_STEAM_ALICE} "Banned"`) {
        bansText = SANDSTORM_BANS_ONE;
        return { receipt: "acknowledged" };
      }
      if (cmd === `unban ${SANDSTORM_STEAM_ALICE}`) {
        bansText = SANDSTORM_BANS_EMPTY;
        return { receipt: "acknowledged" };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createSandstormDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: true, text: bansText }),
      hasBanListFile: () => true,
    });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: SANDSTORM_STEAM_BOB, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, receipt: "answered" });

    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: SANDSTORM_STEAM_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: SANDSTORM_STEAM_ALICE });

    expect(await dialect.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      bans: [{ identityId: SANDSTORM_STEAM_ALICE, remaining: "duration 0" }],
    });

    expect(
      await dialect.run(
        "bans.remove",
        { identityId: SANDSTORM_STEAM_ALICE },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });

    expect(commands).toEqual([
      "listplayers",
      `kick ${SANDSTORM_STEAM_BOB} "Kicked"`,
      "listplayers",
      "listplayers",
      `permban ${SANDSTORM_STEAM_ALICE} "Banned"`,
      `unban ${SANDSTORM_STEAM_ALICE}`,
    ]);
  });

  it("fails closed as ambiguous if Bans.json does not confirm permban or unban", async () => {
    const { adapter } = fakeAdapter((cmd) =>
      cmd === "listplayers"
        ? { receipt: "answered", answer: SANDSTORM_LIST_TWO_AND_BOT }
        : { receipt: "acknowledged" },
    );
    // permban sent, but Bans.json stays empty
    const dBan = createSandstormDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: true, text: SANDSTORM_BANS_EMPTY }),
      hasBanListFile: () => true,
    });
    expect(
      await dBan.run(
        "players.ban-permanent",
        { playerId: SANDSTORM_STEAM_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });

    // unban sent, but Bans.json still holds the SteamID
    const dUnban = createSandstormDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: true, text: SANDSTORM_BANS_ONE }),
      hasBanListFile: () => true,
    });
    expect(
      await dUnban.run(
        "bans.remove",
        { identityId: SANDSTORM_STEAM_ALICE },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });

    // Pre-existing row for Alice in Bans.json that does NOT change after permban -> ambiguous
    const dUnchanged = createSandstormDialect({
      adapter,
      redact,
      readBanListFile: async () => ({ ok: true, text: SANDSTORM_BANS_ONE }),
      hasBanListFile: () => true,
    });
    expect(
      await dUnchanged.run(
        "players.ban-permanent",
        { playerId: SANDSTORM_STEAM_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });

    // Pre-existing row for Alice in Bans.json that DOES change after permban -> ok
    let banReads = 0;
    const updatedBans = JSON.stringify([
      {
        playerId: SANDSTORM_STEAM_ALICE,
        banTime: "2026.12.27-04.00.00",
        duration: "0",
        banReason: "Banned",
      },
    ]);
    const dChanged = createSandstormDialect({
      adapter,
      redact,
      readBanListFile: async () => {
        banReads += 1;
        return { ok: true, text: banReads === 1 ? SANDSTORM_BANS_ONE : updatedBans };
      },
      hasBanListFile: () => true,
    });
    expect(
      await dChanged.run(
        "players.ban-permanent",
        { playerId: SANDSTORM_STEAM_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: SANDSTORM_STEAM_ALICE });
  });

  it("joins 2-packet splits (inside a row and at a row boundary) via endProbe and fails closed on truncation", async () => {
    const midIdx = SANDSTORM_LIST_TWO_AND_BOT.indexOf("Alice") + 2;
    const serverMid = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, SANDSTORM_LIST_TWO_AND_BOT.slice(0, midIdx)) },
        { bytes: answer(p.id, SANDSTORM_LIST_TWO_AND_BOT.slice(midIdx)) },
      ],
      probe: (p) => [{ bytes: valveEndProbe(p.id) }],
    });
    const d1 = createSandstormDialect({
      adapter: sourceAdapter({ connectTcp: serverMid.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    const res1 = await d1.run("players.list", {}, { password: PASSWORD });
    expect(res1).toMatchObject({
      ok: true,
      players: [
        { playerId: SANDSTORM_STEAM_ALICE, name: "Alice" },
        { playerId: SANDSTORM_STEAM_BOB, name: "key: [REDACTED]" },
      ],
    });
    assertNoAddressesLeak(res1);
    expect(serverMid.commands).toBe(1);

    const rowIdx = SANDSTORM_LIST_AFTER_KICK_BOB.indexOf(" 1 \t|");
    const serverRow = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, SANDSTORM_LIST_AFTER_KICK_BOB.slice(0, rowIdx)) },
        { bytes: answer(p.id, SANDSTORM_LIST_AFTER_KICK_BOB.slice(rowIdx)) },
      ],
      probe: (p) => [{ bytes: valveEndProbe(p.id) }],
    });
    const d2 = createSandstormDialect({
      adapter: sourceAdapter({ connectTcp: serverRow.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    expect(await d2.run("players.list", {}, { password: PASSWORD })).toMatchObject({ ok: true });

    const serverTrunc = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, SANDSTORM_LIST_TWO_AND_BOT.slice(0, midIdx)) },
        { close: true },
      ],
    });
    const d3 = createSandstormDialect({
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
