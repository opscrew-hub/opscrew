import { describe, expect, it } from "vitest";
import { commandWord, settingName, settingPointer } from "./command";

describe("commandWord", () => {
  it.each([
    ["ServerSettings/ServerPVE", "ServerSettings/ServerPVE"],
    ["Script~1ShooterGame.Mode/MaxPlayers", "Script~1ShooterGame.Mode/MaxPlayers"],
    ["My Server/Slots", '"My Server/Slots"'],
    ["~1Script~1Mode/Max", '"~1Script~1Mode/Max"'],
    ["a,b", '"a,b"'],
    ["@home/x", '"@home/x"'],
    ["list[1]*", '"list[1]*"'],
    ["#note", '"#note"'],
    ["_a/b", "_a/b"],
    ["a_/b", "a_/b"],
    ["a:b.c", "a:b.c"],
    [".config/Epic/Game.ini", '".config/Epic/Game.ini"'],
  ])("writes %j as %j", (name, word) => {
    expect(commandWord(name)).toBe(word);
  });

  it.each([
    ...[
      "a/$(id)",
      "a/`id`",
      'a"b',
      "a'b",
      "a\\b",
      "a!b",
      "%PATH%",
      "a;b",
      "a&b",
      "a|b",
      "a<b",
      "a>b",
    ],
    ...[
      "a(b",
      "a)b",
      "a^b",
      "a\nb",
      "a\u001bb",
      "a\u201cb",
      "-x",
      "--allow-all",
      "/a",
      "a:/b",
      "a=/b",
      // Git Bash rewrites these too.
      ...["_/b", "__/b/c", "~/b", "@/b", "#./b", "S/a:.b", "a:.", ":./b"],
      "",
    ],
  ])("puts %j in no command", (name) => {
    expect(commandWord(name)).toBeUndefined();
  });
});

describe("a setting's name", () => {
  it("has no leading slash, and stands for its pointer with one or without", () => {
    expect(settingName("/Server/PvP")).toBe("Server/PvP");
    expect(settingPointer("Server/PvP")).toBe("/Server/PvP");
    expect(settingPointer("/Server/PvP")).toBe("/Server/PvP");
  });
});
