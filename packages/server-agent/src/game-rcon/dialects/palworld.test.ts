import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  PALWORLD_LIST_AFTER_KICK_BOB,
  PALWORLD_LIST_BAD_STEAM,
  PALWORLD_LIST_EMPTY,
  PALWORLD_LIST_PARTIAL_ID,
  PALWORLD_LIST_TWO,
  PALWORLD_STEAM_ALICE,
  PALWORLD_STEAM_BOB,
} from "../__fixtures__/palworld/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { createPalworldDialect, PALWORLD_DIALECT, parsePalworldPlayers } from "./palworld";

const PASSWORD = fakeSecret("generic-password", "palworld-dialect").replaceAll("-", "");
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

describe("parsePalworldPlayers (T9136)", () => {
  it("splits CSV rows from the right so names with commas work, and accepts both plain and steam_-prefixed ids", () => {
    expect(parsePalworldPlayers(PALWORLD_LIST_EMPTY)).toEqual({ ok: true, players: [] });
    expect(parsePalworldPlayers(PALWORLD_LIST_TWO)).toEqual({
      ok: true,
      players: [
        { playerId: PALWORLD_STEAM_ALICE, name: "Alice, Jr.", rawName: "Alice, Jr." },
        { playerId: PALWORLD_STEAM_BOB, name: "key: x", rawName: "key: x" },
      ],
    });
  });

  it("fails closed as ambiguous on incomplete playeruid (00000000) or partial steamid", () => {
    expect(parsePalworldPlayers(PALWORLD_LIST_PARTIAL_ID)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    expect(parsePalworldPlayers(PALWORLD_LIST_BAD_STEAM)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createPalworldDialect (T9136)", () => {
  it("declares native source TCP on pwserver, list and kick only, and no ban handlers", () => {
    expect(PALWORLD_DIALECT.protocol).toBe("source");
    expect(PALWORLD_DIALECT.transport).toBe("tcp");
    expect(PALWORLD_DIALECT.docker).toBe(false);
    expect(PALWORLD_DIALECT.nativeServerScripts).toEqual(["pwserver"]);
    expect(PALWORLD_DIALECT.unsupported).toEqual([
      "announce",
      "players.ban",
      "players.ban-permanent",
      "bans.list",
      "bans.remove",
    ]);
  });

  it("kicks with KickPlayer proven by a second ShowPlayers", async () => {
    let calls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "ShowPlayers") {
        calls += 1;
        return {
          receipt: "answered",
          answer: calls === 1 ? PALWORLD_LIST_TWO : PALWORLD_LIST_AFTER_KICK_BOB,
        };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createPalworldDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: PALWORLD_STEAM_BOB, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
    expect(commands).toEqual(["ShowPlayers", `KickPlayer ${PALWORLD_STEAM_BOB}`, "ShowPlayers"]);

    // Truncated second list missing the last other player -> ambiguous
    let truncCalls = 0;
    const truncSecond = fakeAdapter((cmd) => {
      if (cmd === "ShowPlayers") {
        truncCalls += 1;
        return {
          receipt: "answered",
          answer: truncCalls === 1 ? PALWORLD_LIST_TWO : PALWORLD_LIST_EMPTY,
        };
      }
      return { receipt: "acknowledged" };
    });
    expect(
      await createPalworldDialect({ adapter: truncSecond.adapter, redact }).run(
        "players.kick",
        { playerId: PALWORLD_STEAM_BOB, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });

    // Target was the only player in the first list -> empty second list proves the kick
    let soloCalls = 0;
    const solo = fakeAdapter((cmd) => {
      if (cmd === "ShowPlayers") {
        soloCalls += 1;
        return {
          receipt: "answered",
          answer: soloCalls === 1 ? PALWORLD_LIST_AFTER_KICK_BOB : PALWORLD_LIST_EMPTY,
        };
      }
      return { receipt: "acknowledged" };
    });
    expect(
      await createPalworldDialect({ adapter: solo.adapter, redact }).run(
        "players.kick",
        { playerId: PALWORLD_STEAM_ALICE, playerName: "Alice, Jr." },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
  });
});
