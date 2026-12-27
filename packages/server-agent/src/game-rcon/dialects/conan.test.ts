import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  CONAN_LIST_AFTER_KICK_BOB,
  CONAN_LIST_EMPTY,
  CONAN_LIST_FORGED_PIPE,
  CONAN_LIST_TWO,
  CONAN_PLATFORM_ALICE,
  CONAN_PLATFORM_BOB,
} from "../__fixtures__/conan/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { CONAN_DIALECT, createConanDialect, parseConanPlayers } from "./conan";

const PASSWORD = fakeSecret("generic-password", "conan-dialect").replaceAll("-", "");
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

describe("parseConanPlayers (T9135)", () => {
  it("parses empty and six-column listplayers and fails closed when a name holds |", () => {
    expect(parseConanPlayers(CONAN_LIST_EMPTY)).toEqual({ ok: true, players: [] });
    expect(parseConanPlayers(CONAN_LIST_TWO)).toEqual({
      ok: true,
      players: [
        { playerId: CONAN_PLATFORM_ALICE, name: "Alice", rawName: "Alice" },
        { playerId: CONAN_PLATFORM_BOB, name: "key: x", rawName: "key: x" },
      ],
    });
    expect(parseConanPlayers(CONAN_LIST_FORGED_PIPE)).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("createConanDialect (T9135)", () => {
  it("declares native source TCP on ceserver, list and kick only, and no ban handlers", () => {
    expect(CONAN_DIALECT.protocol).toBe("source");
    expect(CONAN_DIALECT.transport).toBe("tcp");
    expect(CONAN_DIALECT.docker).toBe(false);
    expect(CONAN_DIALECT.nativeServerScripts).toEqual(["ceserver"]);
    expect(CONAN_DIALECT.unsupported).toEqual([
      "announce",
      "players.ban",
      "players.ban-permanent",
      "bans.list",
      "bans.remove",
    ]);
  });

  it("kicks with kickplayer platformid proven by a second listplayers", async () => {
    let calls = 0;
    const { adapter, commands } = fakeAdapter((cmd) => {
      if (cmd === "listplayers") {
        calls += 1;
        return {
          receipt: "answered",
          answer: calls === 1 ? CONAN_LIST_TWO : CONAN_LIST_AFTER_KICK_BOB,
        };
      }
      return { receipt: "acknowledged" };
    });
    const dialect = createConanDialect({ adapter, redact });

    expect(
      await dialect.run(
        "players.kick",
        { playerId: CONAN_PLATFORM_BOB, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
    expect(commands).toEqual([
      "listplayers",
      `kickplayer platformid ${CONAN_PLATFORM_BOB} Kicked`,
      "listplayers",
    ]);

    // Truncated second list missing the last other player -> ambiguous
    let truncCalls = 0;
    const truncSecond = fakeAdapter((cmd) => {
      if (cmd === "listplayers") {
        truncCalls += 1;
        return {
          receipt: "answered",
          answer: truncCalls === 1 ? CONAN_LIST_TWO : CONAN_LIST_EMPTY,
        };
      }
      return { receipt: "acknowledged" };
    });
    expect(
      await createConanDialect({ adapter: truncSecond.adapter, redact }).run(
        "players.kick",
        { playerId: CONAN_PLATFORM_BOB, playerName: "key: [REDACTED]" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });

    // Target was the only player in the first list -> empty second list proves the kick
    let soloCalls = 0;
    const solo = fakeAdapter((cmd) => {
      if (cmd === "listplayers") {
        soloCalls += 1;
        return {
          receipt: "answered",
          answer: soloCalls === 1 ? CONAN_LIST_AFTER_KICK_BOB : CONAN_LIST_EMPTY,
        };
      }
      return { receipt: "acknowledged" };
    });
    expect(
      await createConanDialect({ adapter: solo.adapter, redact }).run(
        "players.kick",
        { playerId: CONAN_PLATFORM_ALICE, playerName: "Alice" },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
  });

  it("fails closed on truncated listplayers and unsupported ban handlers", async () => {
    const trunc = fakeAdapter(() => ({
      receipt: "answered",
      answer: CONAN_LIST_TWO,
      truncated: true,
    }));
    const dialect = createConanDialect({ adapter: trunc.adapter, redact });
    expect(await dialect.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      code: "ambiguous",
    });
    expect(await dialect.run("bans.list", {}, { password: PASSWORD })).toMatchObject({
      ok: false,
      receipt: "none",
      code: "no-handler",
    });
  });
});
