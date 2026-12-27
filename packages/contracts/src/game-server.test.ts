import { describe, expect, it } from "vitest";
import {
  ALL_GAME_RCON_PROTOCOLS,
  DATAGRAM_RCON_PROTOCOLS,
  GAME_CONFIG_FORMATS,
  GAME_RCON_PROTOCOLS,
  LINUXGSM_PORT_FORMATS,
  LINUXGSM_RCON_FORMATS,
  LINUXGSM_RCON_PROTOCOLS,
} from "./game-server";

describe("game-server protocol and settings format tables (#664)", () => {
  it("has no duplicate entries in any table", () => {
    for (const list of [
      GAME_RCON_PROTOCOLS,
      DATAGRAM_RCON_PROTOCOLS,
      LINUXGSM_RCON_PROTOCOLS,
      ALL_GAME_RCON_PROTOCOLS,
      LINUXGSM_RCON_FORMATS,
      GAME_CONFIG_FORMATS,
      LINUXGSM_PORT_FORMATS,
    ]) {
      expect(new Set(list).size).toBe(list.length);
    }
  });

  it("composes ALL_GAME_RCON_PROTOCOLS and LINUXGSM_RCON_PROTOCOLS without drift", () => {
    expect([...ALL_GAME_RCON_PROTOCOLS]).toEqual([
      ...GAME_RCON_PROTOCOLS,
      ...LINUXGSM_RCON_PROTOCOLS,
    ]);
    expect(LINUXGSM_RCON_PROTOCOLS.slice(0, DATAGRAM_RCON_PROTOCOLS.length)).toEqual([
      ...DATAGRAM_RCON_PROTOCOLS,
    ]);
  });

  it("keeps LINUXGSM_PORT_FORMATS as a subset of GAME_CONFIG_FORMATS", () => {
    for (const format of LINUXGSM_PORT_FORMATS) {
      expect(GAME_CONFIG_FORMATS).toContain(format);
    }
  });
});
