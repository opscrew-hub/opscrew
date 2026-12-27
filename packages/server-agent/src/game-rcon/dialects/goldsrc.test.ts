import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  GOLDSRC_IP_ALICE,
  GOLDSRC_IP_BOB,
  GOLDSRC_IP_SERVER,
  GOLDSRC_LISTID_EMPTY,
  GOLDSRC_LISTID_ONE_REMAINING,
  GOLDSRC_LISTID_TWO,
  GOLDSRC_STATUS_AFTER_KICK_BOB,
  GOLDSRC_STATUS_EMPTY,
  GOLDSRC_STATUS_FORGED,
  GOLDSRC_STATUS_TRUNCATED,
  GOLDSRC_STATUS_TWO_AND_BOT,
  GOLDSRC_STEAM_ALICE,
  GOLDSRC_STEAM_BOB,
} from "../__fixtures__/goldsrc/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import {
  createGoldSrcDialect,
  GOLDSRC_DIALECT,
  parseGoldSrcListId,
  parseGoldSrcStatus,
} from "./goldsrc";

const PASSWORD = fakeSecret("generic-password", "goldsrc-dialect").replaceAll("-", "");
const redact = (text: string) =>
  text
    .replaceAll(PASSWORD, "[REDACTED]")
    .replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]");

function fakeAdapter(answerFn: (command: string) => RconResult): {
  adapter: RconAdapter;
  commands: string[];
} {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter("goldsrc", async (command) => {
    commands.push(command);
    return answerFn(command);
  });
  return { adapter, commands };
}

function assertNoAddressesLeak(value: unknown): void {
  const s = JSON.stringify(value);
  for (const ip of [
    GOLDSRC_IP_SERVER,
    GOLDSRC_IP_ALICE,
    GOLDSRC_IP_BOB,
    "192.0.2.60",
    "198.51.100.61",
    "203.0.113.62",
  ]) {
    expect(s).not.toContain(ip);
  }
}

describe("parseGoldSrcStatus & parseGoldSrcListId (T9126)", () => {
  it("parses empty and populated HLDS status, omits bots, handles key: x, and drops all IPs", () => {
    expect(parseGoldSrcStatus(GOLDSRC_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseGoldSrcStatus(GOLDSRC_STATUS_TWO_AND_BOT);
    expect(parsed).toEqual({
      ok: true,
      players: [
        { playerId: 14, uniqueId: GOLDSRC_STEAM_ALICE, name: "Alice", rawName: "Alice" },
        { playerId: 15, uniqueId: GOLDSRC_STEAM_BOB, name: "key: x", rawName: "key: x" },
      ],
    });
    assertNoAddressesLeak(parsed);
  });

  it("fails closed on truncated status, forged rows, or malformed listid", () => {
    expect(parseGoldSrcStatus(GOLDSRC_STATUS_TRUNCATED)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseGoldSrcStatus(GOLDSRC_STATUS_FORGED)).toEqual({ ok: false, code: "ambiguous" });
    expect(
      parseGoldSrcListId("UserID filter list: 2 entries\n1 STEAM_0:1:1 : permanent\n"),
    ).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });

  it("parses empty and populated listid", () => {
    expect(parseGoldSrcListId(GOLDSRC_LISTID_EMPTY)).toEqual({ ok: true, bans: [] });
    expect(parseGoldSrcListId(GOLDSRC_LISTID_TWO)).toEqual({
      ok: true,
      bans: [
        {
          entryNumber: 1,
          identityId: GOLDSRC_STEAM_ALICE,
          permanent: true,
          remaining: "permanent",
        },
        {
          entryNumber: 2,
          identityId: GOLDSRC_STEAM_BOB,
          permanent: false,
          remaining: "30.000 min",
        },
      ],
    });
  });
});

describe("createGoldSrcDialect (T9126)", () => {
  it("declares goldsrc over UDP, bare metal only, Steam HLDS scripts (excluding WON2), all 6 handlers", () => {
    expect(GOLDSRC_DIALECT.protocol).toBe("goldsrc");
    expect(GOLDSRC_DIALECT.transport).toBe("udp");
    expect(GOLDSRC_DIALECT.docker).toBe(false);
    expect(GOLDSRC_DIALECT.nativeServerScripts).toContain("csserver");
    expect(GOLDSRC_DIALECT.nativeServerScripts).not.toContain("cswonserver");
    expect(GOLDSRC_DIALECT.nativeServerScripts).not.toContain("hlwonserver");
    expect(GOLDSRC_DIALECT.unsupported).toEqual(["announce"]);
  });

  it("runs kick, timed ban, permanent ban + writeid, listid, and removeid #<number> (never STEAM_ on line)", async () => {
    let statusCalls = 0;
    let listidCalls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "status") {
        statusCalls += 1;
        return {
          receipt: "answered",
          answer: statusCalls === 2 ? GOLDSRC_STATUS_AFTER_KICK_BOB : GOLDSRC_STATUS_TWO_AND_BOT,
        };
      }
      if (cmd === "listid") {
        listidCalls += 1;
        return {
          receipt: "answered",
          answer: listidCalls === 5 ? GOLDSRC_LISTID_ONE_REMAINING : GOLDSRC_LISTID_TWO,
        };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createGoldSrcDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: 15, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
    expect(
      await dialect.run(
        "players.ban",
        { playerId: 15, playerName: "key: [REDACTED]", durationSeconds: 1800 },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: GOLDSRC_STEAM_BOB });
    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: 14, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, identityId: GOLDSRC_STEAM_ALICE });
    expect(await dialect.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      bans: [
        { identityId: GOLDSRC_STEAM_ALICE, remaining: "permanent" },
        { identityId: GOLDSRC_STEAM_BOB, remaining: "30.000 min" },
      ],
    });
    expect(
      await dialect.run("bans.remove", { identityId: GOLDSRC_STEAM_ALICE }, { password: PASSWORD }),
    ).toMatchObject({ ok: true });

    expect(commands).toEqual([
      "status",
      "kick #15",
      "status",
      "status",
      "banid 30 #15 kick",
      "listid",
      "status",
      "banid 0 #14 kick",
      "writeid",
      "listid",
      "listid",
      "listid",
      "removeid #1",
      "writeid",
      "listid",
    ]);
    for (const cmd of commands) {
      expect(cmd).not.toContain("STEAM_");
      expect(cmd).not.toContain("Alice");
    }
  });

  it("stops immediately on login-refused (never resending the password) and rejects truncated split answers", async () => {
    const refused = fakeAdapter(() => ({ receipt: "none", code: "login-refused" }));
    const dRefused = createGoldSrcDialect({ adapter: refused.adapter, redact });
    expect(
      await dRefused.run(
        "players.kick",
        { playerId: 14, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "login-refused" });
    expect(refused.commands).toEqual(["status"]);

    const trunc = fakeAdapter(() => ({
      receipt: "answered",
      answer: GOLDSRC_STATUS_TWO_AND_BOT,
      truncated: true,
    }));
    const dTrunc = createGoldSrcDialect({ adapter: trunc.adapter, redact });
    expect(await dTrunc.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      code: "ambiguous",
    });
  });

  it("returns ambiguous if another permanent ban disappears during bans.remove", async () => {
    const preList = [
      "UserID filter list: 2 entries",
      `1 ${GOLDSRC_STEAM_ALICE} : permanent`,
      `2 ${GOLDSRC_STEAM_BOB} : permanent`,
      "",
    ].join("\n");
    let listCalls = 0;
    const { adapter } = fakeAdapter((cmd) => {
      if (cmd === "listid") {
        listCalls += 1;
        return { receipt: "answered", answer: listCalls === 1 ? preList : GOLDSRC_LISTID_EMPTY };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createGoldSrcDialect({ adapter, redact });
    expect(
      await dialect.run("bans.remove", { identityId: GOLDSRC_STEAM_ALICE }, { password: PASSWORD }),
    ).toMatchObject({ ok: false, code: "ambiguous" });
  });

  it("never says nothing was sent when only saving the ban fails", async () => {
    for (const save of ["none", "unknown"] as const) {
      const { adapter, commands } = fakeAdapter((cmd) => {
        if (cmd === "status") return { receipt: "answered", answer: GOLDSRC_STATUS_TWO_AND_BOT };
        if (cmd === "writeid") return { receipt: save, code: "unreachable" };
        return { receipt: "acknowledged" };
      });
      const dialect = createGoldSrcDialect({ adapter, redact });
      expect(
        await dialect.run(
          "players.ban-permanent",
          { playerId: 14, playerName: "Alice" },
          { password: PASSWORD },
        ),
      ).toMatchObject({ ok: false, receipt: "acknowledged", code: "ambiguous" });
      expect(commands.at(-1)).toBe("writeid");
    }
  });
});
