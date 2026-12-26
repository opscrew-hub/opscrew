import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  RUST_IP_ALICE,
  RUST_IP_BOB,
  RUST_PLAYERLIST_EMPTY,
  RUST_PLAYERLIST_TWO,
  RUST_STEAM_ALICE,
  RUST_STEAM_BOB,
} from "../__fixtures__/rust/answers";
import { createCommandSessionAdapter, type RconAdapter } from "../adapter";
import type { RconResult } from "../receipt";
import { createRustDialect, parseRustPlayers, RUST_DIALECT } from "./rust";

const PASSWORD = fakeSecret("generic-password", "rust-dialect").replaceAll("-", "");
const redact = (text: string) =>
  text
    .replaceAll(PASSWORD, "[REDACTED]")
    .replace(/((?:key|pass)\s*[:=]\s*)[^\r\n]*/gi, "$1[REDACTED]");

function fakeAdapter(answer: (command: string) => RconResult): {
  adapter: RconAdapter;
  commands: string[];
} {
  const commands: string[] = [];
  const adapter = createCommandSessionAdapter("webrcon", async (command) => {
    commands.push(command);
    return answer(command);
  });
  return { adapter, commands };
}

describe("parseRustPlayers (T9121)", () => {
  it("parses empty and populated playerlist JSON and drops Address and every other field", () => {
    expect(parseRustPlayers(RUST_PLAYERLIST_EMPTY)).toEqual({ ok: true, players: [] });
    const parsed = parseRustPlayers(RUST_PLAYERLIST_TWO);
    expect(parsed).toEqual({
      ok: true,
      players: [
        { playerId: RUST_STEAM_ALICE, name: "Alice" },
        { playerId: RUST_STEAM_BOB, name: "Bob" },
      ],
    });
    const text = JSON.stringify(parsed);
    expect(text).not.toContain(RUST_IP_ALICE);
    expect(text).not.toContain(RUST_IP_BOB);
    expect(text).not.toContain("198.51.100.77");
    expect(text).not.toContain("203.0.113.88");
  });

  it("fails closed as ambiguous on invalid JSON, non-arrays, bad SteamIDs, or duplicate SteamIDs", () => {
    for (const bad of [
      "not json",
      "{}",
      JSON.stringify([{ SteamID: "123", DisplayName: "Short" }]),
      JSON.stringify([{ SteamID: RUST_STEAM_ALICE, DisplayName: 42 }]),
      JSON.stringify([
        { SteamID: RUST_STEAM_ALICE, DisplayName: "A" },
        { SteamID: RUST_STEAM_ALICE, DisplayName: "B" },
      ]),
    ]) {
      expect(parseRustPlayers(bad), bad).toEqual({ ok: false, code: "ambiguous" });
    }
  });
});

describe("createRustDialect (T9121)", () => {
  it("implements players.list alone over webrcon TCP on bare metal", async () => {
    expect(RUST_DIALECT.protocol).toBe("webrcon");
    expect(RUST_DIALECT.transport).toBe("tcp");
    expect(RUST_DIALECT.docker).toBe(false);
    expect(RUST_DIALECT.nativeServerScripts).toEqual(["rustserver"]);
    expect(Object.keys(RUST_DIALECT.handlers)).toEqual(["players.list"]);

    const { adapter, commands } = fakeAdapter(() => ({
      receipt: "answered",
      answer: RUST_PLAYERLIST_TWO,
    }));
    const dialect = createRustDialect({ adapter, redact });

    const list = await dialect.run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      receipt: "answered",
      players: [
        { playerId: RUST_STEAM_ALICE, name: "Alice" },
        { playerId: RUST_STEAM_BOB, name: "Bob" },
      ],
    });
    expect(commands).toEqual(["playerlist"]);
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain(RUST_IP_ALICE);
    expect(serialized).not.toContain(RUST_IP_BOB);

    for (const unsupported of [
      "players.kick",
      "players.ban",
      "players.ban-permanent",
      "bans.list",
      "bans.remove",
      "announce",
    ]) {
      const res = await dialect.run(unsupported, {}, { password: PASSWORD });
      expect(res, unsupported).toMatchObject({ ok: false, code: "no-handler" });
    }
  });

  it("cleans U+2028/U+2029/bidi controls, allows empty names, and cuts >64-char names to 64 code points (T9119)", async () => {
    const payload = JSON.stringify([
      { SteamID: RUST_STEAM_ALICE, DisplayName: "A\u202E\u2066B", Address: RUST_IP_ALICE },
      { SteamID: RUST_STEAM_BOB, DisplayName: "R".repeat(80), Address: RUST_IP_BOB },
      { SteamID: "76561198000000003", DisplayName: "", Address: RUST_IP_BOB },
    ]);
    const { adapter } = fakeAdapter(() => ({ receipt: "answered", answer: payload }));
    const dialect = createRustDialect({ adapter, redact });
    const list = await dialect.run("players.list", {}, { password: PASSWORD });
    expect(list).toMatchObject({
      ok: true,
      players: [
        { playerId: RUST_STEAM_ALICE, name: "A\uFFFD\uFFFDB" },
        { playerId: RUST_STEAM_BOB, name: "R".repeat(64) },
        { playerId: "76561198000000003", name: "" },
      ],
    });
  });

  it("handles players named key: x and key=1 and treats truncated WebRCON answers as ambiguous (Findings 9 & 10)", async () => {
    const payload = JSON.stringify([
      { SteamID: RUST_STEAM_ALICE, DisplayName: "key: x", Address: RUST_IP_ALICE },
      { SteamID: RUST_STEAM_BOB, DisplayName: "key=1", Address: RUST_IP_BOB },
    ]);
    const { adapter } = fakeAdapter(() => ({ receipt: "answered", answer: payload }));
    const res = await createRustDialect({ adapter, redact }).run(
      "players.list",
      {},
      { password: PASSWORD },
    );
    expect(res).toMatchObject({
      ok: true,
      players: [
        { playerId: RUST_STEAM_ALICE, name: "key: [REDACTED]" },
        { playerId: RUST_STEAM_BOB, name: "key=[REDACTED]" },
      ],
    });

    // Truncated response fails closed as ambiguous even if the prefix is valid JSON (`[]`).
    const trunc = fakeAdapter(() => ({
      receipt: "answered",
      answer: "[]",
      truncated: true,
    }));
    expect(
      await createRustDialect({ adapter: trunc.adapter, redact }).run(
        "players.list",
        {},
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: false, code: "ambiguous" });
  });
});
