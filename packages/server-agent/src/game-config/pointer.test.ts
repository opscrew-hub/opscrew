import { describe, expect, it } from "vitest";
import { formatGameConfigPointer, parseGameConfigPointer } from "./pointer";

describe("parseGameConfigPointer", () => {
  it("splits a pointer into its tokens", () => {
    expect(parseGameConfigPointer("/game/gameProperties/disableThirdPerson")).toEqual([
      "game",
      "gameProperties",
      "disableThirdPerson",
    ]);
    expect(parseGameConfigPointer("/motd")).toEqual(["motd"]);
  });

  it("unescapes ~1 to / and then ~0 to ~", () => {
    expect(
      parseGameConfigPointer("/~1Script~1ShooterGame.ShooterGameMode/bUseCorpseLocator"),
    ).toEqual(["/Script/ShooterGame.ShooterGameMode", "bUseCorpseLocator"]);
    expect(parseGameConfigPointer("/a~0b/~01")).toEqual(["a~b", "~1"]);
  });

  it("throws on a pointer without a leading / or with a bad escape", () => {
    expect(() => parseGameConfigPointer("game/name")).toThrow(/must start with \//);
    expect(() => parseGameConfigPointer("/a~2b")).toThrow(/~0 \(for ~\) and ~1 \(for \/\)/);
    expect(() => parseGameConfigPointer("/a~")).toThrow(/~0/);
  });
});

describe("formatGameConfigPointer", () => {
  it("round-trips ~ and / through ~0 and ~1", () => {
    for (const tokens of [
      ["/Script/ShooterGame.ShooterGameMode", "bUseCorpseLocator"],
      ["a~b", "~1", "c/~0d"],
      ["query.port"],
    ]) {
      const pointer = formatGameConfigPointer(tokens);
      expect(parseGameConfigPointer(pointer)).toEqual(tokens);
    }
    expect(formatGameConfigPointer(["a~b", "c/d"])).toBe("/a~0b/c~1d");
  });
});
