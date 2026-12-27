import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  SDTD_IP_ALICE,
  SDTD_IP_BOB,
  SDTD_LP_AFTER_KICK_204,
  SDTD_LP_COUNT_MISMATCH,
  SDTD_LP_EMPTY,
  SDTD_LP_FORGED_POS,
  SDTD_LP_TWO_WITH_LOGS,
} from "../__fixtures__/seven-days/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { createSevenDaysDialect, parseSevenDaysPlayers, SEVEN_DAYS_DIALECT } from "./seven-days";

const PASSWORD = fakeSecret("generic-password", "seven-days-dialect").replaceAll("-", "");
const redact = (text: string) =>
  text
    .replaceAll(PASSWORD, "[REDACTED]")
    .replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]");

function fakeAdapter(answerFn: (command: string) => RconResult): {
  adapter: RconAdapter;
  commands: string[];
} {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter("telnet", async (command) => {
    commands.push(command);
    return answerFn(command);
  });
  return { adapter, commands };
}

function assertNoAddressesLeak(value: unknown): void {
  const s = JSON.stringify(value);
  for (const ip of [SDTD_IP_ALICE, SDTD_IP_BOB, "127.0.0.1"]) {
    expect(s).not.toContain(ip);
  }
}

describe("parseSevenDaysPlayers (T9137)", () => {
  it("parses empty and populated lp output, ignores log lines, handles commas and key: x, and drops IPs", () => {
    expect(parseSevenDaysPlayers(SDTD_LP_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseSevenDaysPlayers(SDTD_LP_TWO_WITH_LOGS);
    expect(parsed).toEqual({
      ok: true,
      players: [
        { playerId: 176, name: "Alice, Jr.", rawName: "Alice, Jr." },
        { playerId: 204, name: "key: x", rawName: "key: x" },
      ],
    });
    assertNoAddressesLeak(parsed);
  });

  it("fails closed on Total count mismatch or a name imitating , pos=(", () => {
    expect(parseSevenDaysPlayers(SDTD_LP_COUNT_MISMATCH)).toEqual({ ok: false, code: "ambiguous" });
    expect(parseSevenDaysPlayers(SDTD_LP_FORGED_POS)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createSevenDaysDialect (T9137)", () => {
  it("declares native telnet TCP on sdtdserver, list and kick only, and no ban handlers", () => {
    expect(SEVEN_DAYS_DIALECT.protocol).toBe("telnet");
    expect(SEVEN_DAYS_DIALECT.transport).toBe("tcp");
    expect(SEVEN_DAYS_DIALECT.docker).toBe(false);
    expect(SEVEN_DAYS_DIALECT.nativeServerScripts).toEqual(["sdtdserver"]);
    expect(SEVEN_DAYS_DIALECT.unsupported).toEqual([
      "announce",
      "players.ban",
      "players.ban-permanent",
      "bans.list",
      "bans.remove",
    ]);
  });

  it("kicks by entity id proven by a second lp and fails closed when the player stays", async () => {
    let calls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "lp") {
        calls += 1;
        return {
          receipt: "answered",
          answer: calls === 1 ? SDTD_LP_TWO_WITH_LOGS : SDTD_LP_AFTER_KICK_204,
        };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createSevenDaysDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: 204, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
    expect(commands).toEqual(["lp", 'kick 204 "Kicked"', "lp"]);

    const stayed = fakeAdapter((cmd) =>
      cmd === "lp"
        ? { receipt: "answered", answer: SDTD_LP_TWO_WITH_LOGS }
        : { receipt: "acknowledged" },
    );
    expect(
      await createSevenDaysDialect({ adapter: stayed.adapter, redact }).run(
        "players.kick",
        { playerId: 204, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "failed" });
  });
});
