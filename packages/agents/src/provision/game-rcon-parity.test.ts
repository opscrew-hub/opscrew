/**
 * Feature 091 (#634, #664): guarantees the native RCON dialect facts still mirrored in
 * `@opscrew/connector-ssh-host` (which does not import `@opscrew/plan-schema`) stay identical to
 * `@opscrew/plan-schema`'s authoritative `GAME_RCON_DIALECTS`, and verifies that both packages
 * share the canonical RCON formats and protocols directly from `@opscrew/contracts`.
 */
import {
  NATIVE_RCON_DIALECTS,
  NATIVE_RCON_FORMATS,
  NATIVE_RCON_PROTOCOLS,
} from "@opscrew/connector-ssh-host";
import {
  ALL_GAME_RCON_PROTOCOLS,
  GAME_RCON_PROTOCOLS,
  LINUXGSM_RCON_FORMATS,
  LINUXGSM_RCON_PROTOCOLS,
} from "@opscrew/contracts";
import {
  GAME_RCON_DIALECTS,
  type GameRconDialect,
  GAME_RCON_PROTOCOLS as PLAN_GAME_RCON_PROTOCOLS,
  LINUXGSM_RCON_FORMATS as PLAN_LINUXGSM_RCON_FORMATS,
  LINUXGSM_RCON_PROTOCOLS as PLAN_LINUXGSM_RCON_PROTOCOLS,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";

describe("native RCON constants parity between ssh-host and plan-schema (#634, #664)", () => {
  it("shares the canonical LINUXGSM_RCON_FORMATS and RCON protocol tables from @opscrew/contracts", () => {
    expect(NATIVE_RCON_FORMATS).toBe(LINUXGSM_RCON_FORMATS);
    expect(PLAN_LINUXGSM_RCON_FORMATS).toBe(LINUXGSM_RCON_FORMATS);
    expect(NATIVE_RCON_PROTOCOLS).toBe(ALL_GAME_RCON_PROTOCOLS);
    expect(PLAN_GAME_RCON_PROTOCOLS).toBe(GAME_RCON_PROTOCOLS);
    expect(PLAN_LINUXGSM_RCON_PROTOCOLS).toBe(LINUXGSM_RCON_PROTOCOLS);
    expect([...NATIVE_RCON_PROTOCOLS]).toEqual([
      ...GAME_RCON_PROTOCOLS,
      ...LINUXGSM_RCON_PROTOCOLS,
    ]);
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
