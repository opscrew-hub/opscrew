import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, loginAccepted, sourcePacket } from "../__fixtures__/source/packets";
import {
  SQUAD_BAN_OK,
  SQUAD_EOS_ALICE,
  SQUAD_EOS_BOB,
  SQUAD_EOS_DISCONNECTED,
  SQUAD_KICK_OK,
  SQUAD_LIST_EMPTY,
  SQUAD_LIST_FORGED_COLUMNS,
  SQUAD_LIST_NO_SECOND_HEADER,
  SQUAD_LIST_TWO_PLUS_DISCONNECTED,
  SQUAD_STEAM_ALICE,
  SQUAD_STEAM_BOB,
  SQUAD44_LIST_TWO,
} from "../__fixtures__/squad/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import { createSquadDialect, parseSquadPlayers, SQUAD_DIALECT } from "./squad";

const PASSWORD = fakeSecret("generic-password", "squad-dialect").replaceAll("-", "");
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

describe("parseSquadPlayers (T9129)", () => {
  it("parses empty, Squad (EOS + steam), and Squad 44 (SteamID) rosters and omits disconnected players", () => {
    expect(parseSquadPlayers(SQUAD_LIST_EMPTY)).toEqual({ ok: true, players: [] });
    expect(parseSquadPlayers(SQUAD_LIST_TWO_PLUS_DISCONNECTED)).toEqual({
      ok: true,
      players: [
        { playerId: SQUAD_EOS_ALICE, name: "[CLAN] Alice", rawName: "[CLAN] Alice" },
        { playerId: SQUAD_EOS_BOB, name: "key: x", rawName: "key: x" },
      ],
    });
    expect(parseSquadPlayers(SQUAD44_LIST_TWO)).toEqual({
      ok: true,
      players: [
        { playerId: SQUAD_STEAM_ALICE, name: "Squad44 Alice", rawName: "Squad44 Alice" },
        { playerId: SQUAD_STEAM_BOB, name: "Squad44 Bob", rawName: "Squad44 Bob" },
      ],
    });
  });

  it("fails closed when the second header is missing or a name imitates columns", () => {
    expect(parseSquadPlayers(SQUAD_LIST_NO_SECOND_HEADER)).toEqual({
      ok: false,
      code: "ambiguous",
    });
    expect(parseSquadPlayers(SQUAD_LIST_FORGED_COLUMNS)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createSquadDialect (T9129)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("declares source over TCP, Docker + squadserver/squad44server, online id, and no ban list/unban/timed ban", () => {
    expect(SQUAD_DIALECT.protocol).toBe("source");
    expect(SQUAD_DIALECT.transport).toBe("tcp");
    expect(SQUAD_DIALECT.docker).toBe(true);
    expect(SQUAD_DIALECT.nativeServerScripts).toEqual(["squadserver", "squad44server"]);
    expect(SQUAD_DIALECT.unsupported).toEqual([
      "announce",
      "players.ban",
      "bans.list",
      "bans.remove",
    ]);
  });

  it("kicks and permanently bans by online id and succeeds only on the quoted answer prefixes", async () => {
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "ListPlayers")
        return { receipt: "answered", answer: SQUAD_LIST_TWO_PLUS_DISCONNECTED };
      if (cmd.startsWith("AdminKick ")) return { receipt: "answered", answer: SQUAD_KICK_OK };
      if (cmd.startsWith("AdminBan ")) return { receipt: "answered", answer: SQUAD_BAN_OK };
      return { receipt: "acknowledged" };
    });
    const dialect = createSquadDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: SQUAD_EOS_ALICE, playerName: "[CLAN] Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, receipt: "answered" });
    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: SQUAD_EOS_ALICE, playerName: "[CLAN] Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual([
      "ListPlayers",
      `AdminKick "${SQUAD_EOS_ALICE}" Kicked`,
      "ListPlayers",
      `AdminBan "${SQUAD_EOS_ALICE}" 0 Banned`,
    ]);

    // Unrecognized reply prefix fails closed as ambiguous
    const badReply = fakeAdapter((cmd) =>
      cmd === "ListPlayers"
        ? { receipt: "answered", answer: SQUAD_LIST_TWO_PLUS_DISCONNECTED }
        : { receipt: "answered", answer: "Command acknowledged\n" },
    );
    const dBad = createSquadDialect({ adapter: badReply.adapter, redact });
    expect(
      await dBad.run(
        "players.kick",
        { playerId: SQUAD_EOS_ALICE, playerName: "[CLAN] Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });
  });

  it("refuses disconnected players and unsupported handlers without sending acting commands", async () => {
    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: SQUAD_LIST_TWO_PLUS_DISCONNECTED,
    }));
    const dialect = createSquadDialect({ adapter, redact });
    expect(
      await dialect.run(
        "players.kick",
        { playerId: SQUAD_EOS_DISCONNECTED, playerName: "Ghost" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-gone" });
    expect(await dialect.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      receipt: "none",
      code: "no-handler",
    });
    expect(commands).toEqual(["ListPlayers"]);
  });

  it("joins 2-packet splits (inside a row and at a row boundary), ignores unsolicited chat packets, and fails closed on missing second header", async () => {
    const midIdx = SQUAD_LIST_TWO_PLUS_DISCONNECTED.indexOf("key: x") + 3;
    const serverMid = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: sourcePacket(0, 1, "Unsolicited chat message") },
        { bytes: answer(p.id, SQUAD_LIST_TWO_PLUS_DISCONNECTED.slice(0, midIdx)) },
        { bytes: answer(p.id, SQUAD_LIST_TWO_PLUS_DISCONNECTED.slice(midIdx)) },
      ],
    });
    const d1 = createSquadDialect({
      adapter: sourceAdapter({ connectTcp: serverMid.connectTcp, host: "127.0.0.1", port: 21114 }),
      redact,
    });
    expect(await d1.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      players: [
        { playerId: SQUAD_EOS_ALICE, name: "[CLAN] Alice" },
        { playerId: SQUAD_EOS_BOB, name: "key: [REDACTED]" },
      ],
    });
    expect(serverMid.commands).toBe(1);

    const rowIdx = SQUAD_LIST_TWO_PLUS_DISCONNECTED.indexOf("----- Recently");
    const serverRow = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, SQUAD_LIST_TWO_PLUS_DISCONNECTED.slice(0, rowIdx)) },
        { bytes: answer(p.id, SQUAD_LIST_TWO_PLUS_DISCONNECTED.slice(rowIdx)) },
      ],
    });
    const d2 = createSquadDialect({
      adapter: sourceAdapter({ connectTcp: serverRow.connectTcp, host: "127.0.0.1", port: 21114 }),
      redact,
    });
    expect(await d2.run("players.list", {}, { password: PASSWORD })).toMatchObject({ ok: true });

    const serverTrunc = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, SQUAD_LIST_NO_SECOND_HEADER) }, { close: true }],
    });
    const d3 = createSquadDialect({
      adapter: sourceAdapter({
        connectTcp: serverTrunc.connectTcp,
        host: "127.0.0.1",
        port: 21114,
      }),
      redact,
    });
    expect(await d3.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      code: "ambiguous",
    });
  });
});
