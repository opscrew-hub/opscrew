/**
 * Feature 091 (#634): guarantees the native RCON formats, protocols and dialect facts mirrored in
 * `@opscrew/connector-ssh-host` (which does not import `@opscrew/plan-schema`) stay identical to
 * `@opscrew/plan-schema`'s authoritative tables. The server agent's own list of formats is a type,
 * so the type check compares it (#664).
 */
import {
  NATIVE_RCON_DIALECTS,
  NATIVE_RCON_FORMATS,
  NATIVE_RCON_PROTOCOLS,
} from "@opscrew/connector-ssh-host";
import {
  GAME_RCON_DIALECTS,
  GAME_RCON_PROTOCOLS,
  type GameRconDialect,
  LINUXGSM_RCON_FORMATS,
  LINUXGSM_RCON_PROTOCOLS,
  type LinuxGsmRconFormat,
} from "@opscrew/plan-schema";
import type { RconWrite } from "@opscrew/server-agent";
import { describe, expect, expectTypeOf, it } from "vitest";

describe("native RCON constants parity between ssh-host and plan-schema (#634)", () => {
  it("matches LINUXGSM_RCON_FORMATS and every RCON protocol", () => {
    expect([...NATIVE_RCON_FORMATS]).toEqual([...LINUXGSM_RCON_FORMATS]);
    expect([...NATIVE_RCON_PROTOCOLS]).toEqual([
      ...GAME_RCON_PROTOCOLS,
      ...LINUXGSM_RCON_PROTOCOLS,
    ]);
  });

  it("matches the formats the server agent writes", () => {
    expectTypeOf<RconWrite["format"]>().toEqualTypeOf<LinuxGsmRconFormat>();
  });

  it("matches every dialect id, protocol and native configFile in GAME_RCON_DIALECTS", () => {
    const expected = Object.fromEntries(
      Object.entries(GAME_RCON_DIALECTS).map(([id, raw]) => {
        const dialect: GameRconDialect = raw;
        return [
          id,
          {
            protocol: dialect.protocol,
            ...(dialect.configFile !== undefined ? { configFile: dialect.configFile } : {}),
          },
        ];
      }),
    );
    expect(NATIVE_RCON_DIALECTS).toEqual(expected);
  });
});
