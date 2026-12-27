import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CS2_IP_ALICE,
  CS2_IP_BOB,
  CS2_IP_SERVER,
  CS2_STATUS_AFTER_KICK_3,
  CS2_STATUS_COUNT_MISMATCH,
  CS2_STATUS_EMPTY,
  CS2_STATUS_NO_END,
  CS2_STATUS_TWO_WITH_QUOTES,
} from "../__fixtures__/cs2/answers";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, emptyAnswer, loginAccepted } from "../__fixtures__/source/packets";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { sourceAdapter } from "../source";
import { CS2_DIALECT, createCs2Dialect, parseCs2Status } from "./cs2";

const PASSWORD = fakeSecret("generic-password", "cs2-dialect").replaceAll("-", "");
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
  for (const ip of [
    CS2_IP_SERVER,
    CS2_IP_ALICE,
    CS2_IP_BOB,
    "192.0.2.40",
    "198.51.100.41",
    "203.0.113.42",
  ]) {
    expect(s).not.toContain(ip);
  }
}

describe("parseCs2Status (T9127)", () => {
  it("parses empty and populated CS2 status including names with single/double quotes, omits bots and [NoChan], and drops IPs", () => {
    expect(parseCs2Status(CS2_STATUS_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseCs2Status(CS2_STATUS_TWO_WITH_QUOTES);
    expect(parsed).toEqual({
      ok: true,
      players: [
        { playerId: 2, name: `O'Brien "key: x"`, rawName: `O'Brien "key: x"` },
        { playerId: 3, name: "Alpha_Kilo", rawName: "Alpha_Kilo" },
      ],
    });
    assertNoAddressesLeak(parsed);
  });

  it("fails closed on missing #end or count mismatch", () => {
    expect(parseCs2Status(CS2_STATUS_NO_END)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseCs2Status(CS2_STATUS_COUNT_MISMATCH)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createCs2Dialect (T9127)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("declares source over TCP, Docker + cs2server, list and kick only, and no ban handlers", () => {
    expect(CS2_DIALECT.protocol).toBe("source");
    expect(CS2_DIALECT.transport).toBe("tcp");
    expect(CS2_DIALECT.docker).toBe(true);
    expect(CS2_DIALECT.nativeServerScripts).toEqual(["cs2server"]);
    expect(CS2_DIALECT.unsupported).toEqual([
      "announce",
      "players.ban",
      "players.ban-permanent",
      "bans.list",
      "bans.remove",
    ]);
  });

  it("runs kickid proven by a second status and fails when the player remains on the roster", async () => {
    let calls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "status") {
        calls += 1;
        return {
          receipt: "answered",
          answer: calls === 1 ? CS2_STATUS_TWO_WITH_QUOTES : CS2_STATUS_AFTER_KICK_3,
        };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createCs2Dialect({ adapter, redact });
    const ok = await dialect.run(
      "players.kick",
      { playerId: 3, playerName: "Alpha_Kilo" },
      { password: PASSWORD },
    );
    expect(ok).toMatchObject({ ok: true, receipt: "answered" });
    expect(commands).toEqual(["status", "kickid 3", "status"]);

    const stillThere = fakeAdapter((cmd) =>
      cmd === "status"
        ? { receipt: "answered", answer: CS2_STATUS_TWO_WITH_QUOTES }
        : { receipt: "acknowledged" },
    );
    const d2 = createCs2Dialect({ adapter: stillThere.adapter, redact });
    expect(
      await d2.run(
        "players.kick",
        { playerId: 3, playerName: "Alpha_Kilo" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "failed" });

    // Same slot still occupied under a different name (player renamed) -> ambiguous, never ok
    const renamedStatus = CS2_STATUS_TWO_WITH_QUOTES.replace("'Alpha_Kilo'", "'Renamed_Player'");
    let renameCalls = 0;
    const renamed = fakeAdapter((cmd) => {
      if (cmd === "status") {
        renameCalls += 1;
        return {
          receipt: "answered",
          answer: renameCalls === 1 ? CS2_STATUS_TWO_WITH_QUOTES : renamedStatus,
        };
      }
      return { receipt: "acknowledged" };
    });
    expect(
      await createCs2Dialect({ adapter: renamed.adapter, redact }).run(
        "players.kick",
        { playerId: 3, playerName: "Alpha_Kilo" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });
  });

  it("refuses ban handlers and never kicks a bot or missing player", async () => {
    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: CS2_STATUS_TWO_WITH_QUOTES,
    }));
    const dialect = createCs2Dialect({ adapter, redact });
    expect(
      await dialect.run(
        "players.ban-permanent",
        { playerId: 3, playerName: "Alpha_Kilo" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "no-handler" });
    expect(
      await dialect.run(
        "players.kick",
        { playerId: 0, playerName: "CSTV" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, receipt: "none", code: "player-gone" });
    expect(commands).toEqual(["status"]);
  });

  it("joins 2-packet splits (inside a row and at a row boundary) using #end without concurrent probe packets and fails closed on truncation", async () => {
    const midIdx = CS2_STATUS_TWO_WITH_QUOTES.indexOf("Alpha_Kilo") + 4;
    const serverMid = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, CS2_STATUS_TWO_WITH_QUOTES.slice(0, midIdx)) },
        { bytes: answer(p.id, CS2_STATUS_TWO_WITH_QUOTES.slice(midIdx)) },
      ],
    });
    const d1 = createCs2Dialect({
      adapter: sourceAdapter({ connectTcp: serverMid.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    const list1 = await d1.run("players.list", {}, { password: PASSWORD });
    expect(list1).toMatchObject({
      ok: true,
      players: [
        { playerId: 2, name: `O'Brien "key: [REDACTED]` },
        { playerId: 3, name: "Alpha_Kilo" },
      ],
    });
    assertNoAddressesLeak(list1);
    expect(serverMid.probes).toBe(0);
    expect(serverMid.commands).toBe(1);

    const rowIdx = CS2_STATUS_TWO_WITH_QUOTES.indexOf("   3 ");
    const serverRow = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [
        { bytes: answer(p.id, CS2_STATUS_TWO_WITH_QUOTES.slice(0, rowIdx)) },
        { bytes: answer(p.id, CS2_STATUS_TWO_WITH_QUOTES.slice(rowIdx)) },
      ],
    });
    const d2 = createCs2Dialect({
      adapter: sourceAdapter({ connectTcp: serverRow.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    expect(await d2.run("players.list", {}, { password: PASSWORD })).toMatchObject({ ok: true });

    // Truncated (no #end) -> ambiguous
    const serverTrunc = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, CS2_STATUS_NO_END) }, { close: true }],
    });
    const d3 = createCs2Dialect({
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

    // Verify 1-command-per-step kick over fake TCP server
    let statusIdx = 0;
    const serverKick = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => {
        if (p.body === "status") {
          statusIdx += 1;
          return [
            {
              bytes: answer(
                p.id,
                statusIdx === 1 ? CS2_STATUS_TWO_WITH_QUOTES : CS2_STATUS_AFTER_KICK_3,
              ),
            },
          ];
        }
        return [{ bytes: emptyAnswer(p.id) }];
      },
    });
    const d4 = createCs2Dialect({
      adapter: sourceAdapter({ connectTcp: serverKick.connectTcp, host: "127.0.0.1", port: 27015 }),
      redact,
    });
    expect(
      await d4.run(
        "players.kick",
        { playerId: 3, playerName: "Alpha_Kilo" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
    expect(serverKick.probes).toBe(0);
    expect(serverKick.commands).toBe(3);
  });
});
