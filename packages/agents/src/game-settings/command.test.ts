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
    ["~1Script~1Mode/Clamps[1]", '"~1Script~1Mode/Clamps[1]"'],
    ["My Server/Slots[1]", '"My Server/Slots[1]"'],
    ["Settings/property[@name=Slots]/@value", '"Settings/property[@name=Slots]/@value"'],
    ["S/a[@x=1]/b[@y=2]/@v", '"S/a[@x=1]/b[@y=2]/@v"'],
    ["a=b/c", '"a=b/c"'],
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
      ...["a=_/b", "S/a=(/b", "a:_/b", "a=[]/b", "S/p[@name=]/@value"],
      // `npx` starts a shell too, without quotes around these.
      ...["{x,--allow,ServerSettings/AdminLevel}", "a{b", "a}b", "a {b,c}"],
      ...["list[1]", "S/list[1]/a", "[a]", "a[b", "a]b", "p[@name=Slots]", "S/p[@name=a][1]"],
      "",
    ],
  ])("puts %j in no command", (name) => {
    expect(commandWord(name)).toBeUndefined();
  });

  it("puts no name in a command that is too long for Windows with it", () => {
    expect(commandWord("a".repeat(2000))).toBe("a".repeat(2000));
    expect(commandWord("a".repeat(2001))).toBeUndefined();
    // `npx.cmd` writes a space or a quote as four characters. The longest pointer has 256.
    expect(commandWord(`a${" ".repeat(254)}a`)).toBeDefined();
    expect(commandWord(`a${" ".repeat(500)}a`)).toBeUndefined();
  });
});

describe("a setting's name", () => {
  it("has no leading slash, and stands for its pointer with one or without", () => {
    expect(settingName("/Server/PvP")).toBe("Server/PvP");
    expect(settingPointer("Server/PvP")).toBe("/Server/PvP");
    expect(settingPointer("/Server/PvP")).toBe("/Server/PvP");
  });
});
