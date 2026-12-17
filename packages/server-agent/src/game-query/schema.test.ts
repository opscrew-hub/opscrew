import { describe, expect, it } from "vitest";
import { GameQuerySampleSchema } from "./schema";

const base = { v: 1, protocol: "a2s", sampledAt: "2026-12-17T10:00:00.000Z" } as const;
const ok = { ...base, state: "ok", players: 0, maxPlayers: 64, bots: 0, map: "Fixture" } as const;

const accepts = (value: unknown) => GameQuerySampleSchema.safeParse(value).success;

describe("GameQuerySampleSchema", () => {
  it("accepts an ok sample with counts, with or without a map", () => {
    expect(accepts(ok)).toBe(true);
    const { map: _, ...noMap } = ok;
    expect(accepts(noMap)).toBe(true);
    expect(accepts({ ...ok, players: 255, maxPlayers: 255, bots: 255 })).toBe(true);
    expect(accepts({ ...ok, map: "m".repeat(128) })).toBe(true);
  });

  it("refuses an ok sample without its counts", () => {
    const { players: _, ...noPlayers } = ok;
    expect(accepts(noPlayers)).toBe(false);
  });

  it.each(["stopped", "unavailable", "malformed", "unsupported"])(
    "accepts a %s sample without counts",
    (state) => {
      expect(accepts({ ...base, state })).toBe(true);
    },
  );

  it.each([
    ["players", { players: 0 }],
    ["maxPlayers", { maxPlayers: 64 }],
    ["bots", { bots: 0 }],
    ["map", { map: "Fixture" }],
  ])("refuses %s without ok", (_, extra) => {
    for (const state of ["stopped", "unavailable", "malformed", "unsupported"]) {
      expect(accepts({ ...base, state, ...extra })).toBe(false);
    }
  });

  it.each([
    ["a count of 256", { players: 256 }],
    ["a count of -1", { bots: -1 }],
    ["a fractional count", { maxPlayers: 6.5 }],
    ["a map of 129 characters", { map: "m".repeat(129) }],
    ["a map with a control character", { map: "fixture\x07" }],
    ["a map with a right-to-left override", { map: "fixture\u202e" }],
    ["a map with a bidi isolate", { map: "fixture\u2069" }],
    ["a map with a zero-width space", { map: "fixture\u200b" }],
    ["a map with a byte order mark", { map: "\ufefffixture" }],
    ["a map with a paragraph separator", { map: "fixture\u2029" }],
  ])("refuses %s", (_, extra) => {
    expect(accepts({ ...ok, ...extra })).toBe(false);
  });

  it("refuses an unknown state", () => {
    expect(accepts({ ...base, state: "busy" })).toBe(false);
  });

  it("refuses another version", () => {
    expect(accepts({ ...ok, v: 2 })).toBe(false);
  });

  it.each([
    ["capitals", "A2S"],
    ["over 32 characters", "a".repeat(33)],
    ["an empty name", ""],
    ["a space", "a2s info"],
  ])("refuses a protocol with %s", (_, protocol) => {
    expect(accepts({ ...ok, protocol })).toBe(false);
  });

  it("accepts an unsupported sample naming a protocol other than a2s", () => {
    expect(accepts({ ...base, protocol: "quake3", state: "unsupported" })).toBe(true);
    expect(accepts({ ...base, protocol: "a".repeat(32), state: "unsupported" })).toBe(true);
  });

  it.each([
    ["a date without a time", "2026-12-17"],
    ["a time without an offset", "2026-12-17T10:00:00"],
    ["free text", "yesterday"],
  ])("refuses a sampledAt that isn't RFC 3339: %s", (_, sampledAt) => {
    expect(accepts({ ...ok, sampledAt })).toBe(false);
  });

  it("accepts a sampledAt with an offset", () => {
    expect(accepts({ ...ok, sampledAt: "2026-12-17T12:00:00+02:00" })).toBe(true);
  });
});
