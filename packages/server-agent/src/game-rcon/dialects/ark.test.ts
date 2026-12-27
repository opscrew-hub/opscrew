import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARK_BAN_OK,
  ARK_KICK_OK,
  ARK_LIST_DUPLICATE_ID,
  ARK_LIST_EMPTY,
  ARK_LIST_EPIC_CROSSPLAY,
  ARK_LIST_TWO,
  ARK_STEAM_ALICE,
  ARK_STEAM_BOB,
} from "../__fixtures__/ark/answers";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, loginAccepted, valveEndProbe } from "../__fixtures__/source/packets";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import { ARK_DIALECT, createArkDialect, parseArkPlayers } from "./ark";

const PASSWORD = fakeSecret("generic-password", "ark-dialect").replaceAll("-", "");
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

describe("parseArkPlayers (T9130)", () => {
  it("parses empty and populated rosters (including names containing commas)", () => {
    expect(parseArkPlayers(ARK_LIST_EMPTY)).toEqual({ ok: true, players: [] });
    expect(parseArkPlayers(ARK_LIST_TWO)).toEqual({
      ok: true,
      players: [
        { playerId: ARK_STEAM_ALICE, name: "Alice, Jr.", rawName: "Alice, Jr." },
        { playerId: ARK_STEAM_BOB, name: "key: x", rawName: "key: x" },
      ],
    });
  });

  it("fails closed on Epic crossplay ids, duplicate ids, or malformed rows", () => {
    expect(parseArkPlayers(ARK_LIST_EPIC_CROSSPLAY)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseArkPlayers(ARK_LIST_DUPLICATE_ID)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseArkPlayers("Server received, But no response!!\n")).toEqual({
      ok: false,
      code: "ambiguous",
    });
  });
});

describe("createArkDialect (T9130)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("declares source over TCP, Docker + arkserver, SteamID64, and no bans.list or bans.remove", () => {
    expect(ARK_DIALECT.protocol).toBe("source");
    expect(ARK_DIALECT.transport).toBe("tcp");
    expect(ARK_DIALECT.docker).toBe(true);
    expect(ARK_DIALECT.nativeServerScripts).toEqual(["arkserver"]);
    expect(ARK_DIALECT.unsupported).toEqual([
      "announce",
      "players.ban",
      "bans.list",
      "bans.remove",
    ]);
  });

  it("kicks and permanently bans by SteamID64 and succeeds only on the exact answer", async () => {
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "ListPlayers") return { receipt: "answered", answer: ARK_LIST_TWO };
      if (cmd === `KickPlayer ${ARK_STEAM_ALICE}`)
        return { receipt: "answered", answer: ARK_KICK_OK };
      if (cmd === `BanPlayer ${ARK_STEAM_ALICE}`)
        return { receipt: "answered", answer: ARK_BAN_OK };
      return { receipt: "acknowledged" };
    });
    const dialect = createArkDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: ARK_STEAM_ALICE, playerName: "Alice, Jr." },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, receipt: "answered" });
    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: ARK_STEAM_ALICE, playerName: "Alice, Jr." },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual([
      "ListPlayers",
      `KickPlayer ${ARK_STEAM_ALICE}`,
      "ListPlayers",
      `BanPlayer ${ARK_STEAM_ALICE}`,
    ]);

    // Wrong or noisy reply fails closed as ambiguous
    for (const badAnswer of [
      "Server received, But no response!!\n",
      `${ARK_STEAM_BOB} Kicked\n`,
      `${ARK_STEAM_ALICE} Kicked extra\n`,
    ]) {
      const bad = fakeAdapter((cmd) =>
        cmd === "ListPlayers"
          ? { receipt: "answered", answer: ARK_LIST_TWO }
          : { receipt: "answered", answer: badAnswer },
      );
      const dBad = createArkDialect({ adapter: bad.adapter, redact });
      expect(
        await dBad.run(
          "players.kick",
          { playerId: ARK_STEAM_ALICE, playerName: "Alice, Jr." },
          { password: PASSWORD },
        ),
        badAnswer,
      ).toMatchObject({ ok: false, code: "ambiguous" });
    }
  });

  it("refuses bans.remove and never acts on a gone or renamed player", async () => {
    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: ARK_LIST_TWO,
    }));
    const dialect = createArkDialect({ adapter, redact });

    expect(
      await dialect.run("bans.remove", { identityId: ARK_STEAM_ALICE }, { password: PASSWORD }),
    ).toMatchObject({ ok: false, receipt: "none", code: "no-handler" });
    expect(
      await dialect.run(
        "players.kick",
        { playerId: "76561198000000099", playerName: "Ghost" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-gone" });
    expect(commands).toEqual(["ListPlayers"]);
  });

  it("joins 2-packet splits (inside a row and at a row boundary) via endProbe and fails closed on truncation", async () => {
    const midIdx = ARK_LIST_TWO.indexOf("Alice") + 3;
    const serverMid = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, ARK_LIST_TWO.slice(0, midIdx)) },
        { bytes: answer(p.id, ARK_LIST_TWO.slice(midIdx)) },
      ],
      probe: (p) => [{ bytes: valveEndProbe(p.id) }],
    });
    const d1 = createArkDialect({
      adapter: sourceAdapter({ connectTcp: serverMid.connectTcp, host: "127.0.0.1", port: 27020 }),
      redact,
    });
    expect(await d1.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
      players: [
        { playerId: ARK_STEAM_ALICE, name: "Alice, Jr." },
        { playerId: ARK_STEAM_BOB, name: "key: [REDACTED]" },
      ],
    });
    expect(serverMid.commands).toBe(1);

    const rowIdx = ARK_LIST_TWO.indexOf("1. ");
    const serverRow = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, ARK_LIST_TWO.slice(0, rowIdx)) },
        { bytes: answer(p.id, ARK_LIST_TWO.slice(rowIdx)) },
      ],
      probe: (p) => [{ bytes: valveEndProbe(p.id) }],
    });
    const d2 = createArkDialect({
      adapter: sourceAdapter({ connectTcp: serverRow.connectTcp, host: "127.0.0.1", port: 27020 }),
      redact,
    });
    expect(await d2.run("players.list", {}, { password: PASSWORD })).toMatchObject({ ok: true });

    const serverTrunc = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, ARK_LIST_TWO.slice(0, rowIdx)) }, { close: true }],
    });
    const d3 = createArkDialect({
      adapter: sourceAdapter({
        connectTcp: serverTrunc.connectTcp,
        host: "127.0.0.1",
        port: 27020,
      }),
      redact,
    });
    expect(await d3.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      code: "ambiguous",
    });
  });
});
