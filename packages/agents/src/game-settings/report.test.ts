import { describe, expect, it } from "vitest";
import type { GameSetting } from "./list";
import {
  type GameSettingsFileReport,
  type ReportedGameSetting,
  renderGameSettings,
} from "./report";

const one = (pointer: string, access: GameSetting["access"] = "read-write"): GameSetting => ({
  pointer,
  access,
  type: "string",
  maxLength: 256,
});
const report = (
  settings: readonly ReportedGameSetting[],
  more: object = {},
): GameSettingsFileReport => ({
  version: 1,
  file: { root: "data", path: "cfg/a.json" },
  format: "json",
  settings,
  hidden: 0,
  withoutValue: 0,
  unplaced: 0,
  ...more,
});
/** The commands in a text, between backquotes. */
const commands = (text: string) => [...text.matchAll(/`([^`]*)`/g)].map((found) => found[1] ?? "");

describe("the text of a grant", () => {
  const granted = (more: object) =>
    renderGameSettings(
      report([one("/slots")], {
        granted: {
          file: "opscrew/declared.yaml",
          added: [],
          kept: [],
          retyped: [],
          requireStopped: false,
          requireStoppedChanged: false,
          next: [],
          ...more,
        },
      }),
    ).split("\n\n")[1];

  it("says what a setting made text lost, and when the file may be changed", () => {
    const retyped = [
      { pointer: "/slots", from: "integer", dropped: ["min", "max"] },
      { pointer: "/open", from: "boolean", dropped: [] },
    ];
    expect(granted({ retyped, requireStopped: true, requireStoppedChanged: true })).toBe(
      [
        "slots is text of up to 256 bytes in opscrew/declared.yaml now, no longer a whole number. Its min and max went with that.",
        "open is text of up to 256 bytes in opscrew/declared.yaml now, no longer a switch.",
        "opscrew/declared.yaml now lets the dashboard change cfg/a.json only while the game is stopped (requireStopped).",
      ].join("\n"),
    );
    expect(granted({ requireStoppedChanged: true })).toContain("while the game runs too");
  });

  it("says when nothing changed", () => {
    expect(granted({ requireStopped: true })).toBe(
      "opscrew/declared.yaml already says so. Nothing was changed.",
    );
    expect(granted({ kept: ["/a", "/b"] })).toContain("already grants them. Nothing");
  });
});

describe("the commands in the text", () => {
  it("name a real file and a setting owners may change, without the leading slash", () => {
    const text = renderGameSettings(
      report([one("/bindPort", "read"), one("/Server/Slots")], {
        file: { root: "home", path: "My Game/a.json" },
      }),
      " --env staging",
    );
    expect(commands(text)[0]).toBe(
      'opscrew game settings --env staging "My Game/a.json" --root home --allow Server/Slots',
    );
    expect(text).toMatch(/^ {2}Server\/Slots +text$/m);
    expect(text).not.toMatch(/[<>]/);
  });

  it("never hold a name a shell would act on, and say how to choose such a setting", () => {
    const evil = ["/a/$(id)", "/b`id`", '/c"d', "/e;f", "/g&h", "/-x"];
    const text = renderGameSettings(report([...evil.map((name) => one(name)), one("/slots")]));
    expect(commands(text)).toContain("opscrew game settings cfg/a.json --allow slots");
    expect(commands(text).join("\n")).not.toMatch(/[$;&"]|-x/);
    expect(text).toContain("6 settings have a name");
    const none = renderGameSettings(report([one("/a/$(id)")]));
    expect(commands(none).join("\n")).not.toMatch(/--allow (?!all)|id/);
    expect(none).toContain("writableConfigs");
  });

  it("print none for a file whose name isn't safe", () => {
    const file = { root: "data", path: "$(id).json" } as const;
    const text = renderGameSettings(report([one("/slots")], { file, withoutValue: 2 }));
    expect(commands(text).join("\n")).not.toContain("opscrew");
    expect(text).toContain("writableConfigs");
  });

  it("name the format of a file that several could read", () => {
    const more = { file: { root: "data", path: "settings.yaml" }, format: "miniyaml" };
    expect(commands(renderGameSettings(report([one("/Server/Name")], more)))).toEqual([
      "opscrew game settings settings.yaml --format miniyaml --allow Server/Name",
      "opscrew game settings settings.yaml --format miniyaml --allow-all",
    ]);
  });

  it("say how to see the names without a value, and what one can be", () => {
    const more = { file: { root: "data", path: "a.properties" }, format: "properties" };
    const counted = renderGameSettings(report([one("/slots")], { ...more, withoutValue: 2 }));
    expect(counted).toContain("2 names without a value not shown");
    expect(counted).toContain("--show-empty --format properties");
    expect(commands(counted)).toContain(
      "opscrew game settings a.properties --format properties --allow-all",
    );
    const shown = renderGameSettings(
      report([one("/slots"), { ...one("/motd"), empty: true }], { ...more, withoutValue: 1 }),
    );
    expect(shown).toMatch(/^ {2}slots +text$/m);
    expect(shown).toMatch(/^ {2}motd +text, no value$/m);
    expect(shown).toContain("1 name without a value listed too");
    expect(commands(shown)).toContain(
      "opscrew game settings a.properties --format properties --show-empty --allow-all",
    );
    for (const text of [counted, shown]) {
      expect(text).toContain("can be part of a text that isn't a setting");
    }
  });

  it("offer no grant of all settings when a plan can't take that many", () => {
    const many = Array.from({ length: 201 }, (_, at) => one(`/s${at}`));
    expect(renderGameSettings(report(many.slice(1)))).toContain("--allow-all");
    const text = renderGameSettings(report(many));
    expect(text).toContain("--allow s0");
    expect(text).not.toContain("--allow-all");
  });

  it("name the first safe file of the list", () => {
    const files = (paths: string[]) =>
      renderGameSettings({
        version: 1,
        files: paths.map((path) => ({ root: "home" as const, path, size: 1 })),
        more: false,
        hidden: 0,
      });
    expect(commands(files(["$(id).cfg", "a.cfg"]))).toEqual([
      "opscrew game settings a.cfg --root home",
    ]);
    const none = files(["$(id).cfg"]);
    expect(commands(none).join("\n")).not.toContain("opscrew");
    expect(none).toContain("writableConfigs");
  });
});
