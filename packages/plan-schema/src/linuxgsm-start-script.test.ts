import { describe, expect, it } from "vitest";
import {
  DeclaredAppSchema,
  GAME_START_SCRIPT_LIMITS,
  GameServerSchema,
  LinuxGsmConfigSchema,
} from "./index";

const config = (startScript: unknown) =>
  LinuxGsmConfigSchema.safeParse({ serverScript: "armarserver", startScript });
const messages = (startScript: unknown) =>
  (config(startScript).error?.issues ?? []).map(
    (issue) => `${issue.path.join(".")} ${issue.message}`,
  );

describe("a native game's start script (#609)", () => {
  it("takes one script and the files it reads, and nothing by default", () => {
    const script = { path: "scripts/install-mods.sh", files: ["config/mods.txt"] };
    expect(config(script).data?.startScript).toEqual(script);
    expect(config({ path: "mods.sh" }).data?.startScript).toEqual({ path: "mods.sh" });
    expect(config(undefined).data).toEqual({ serverScript: "armarserver" });
  });

  it("is declared in game.linuxgsm and copied as it is", () => {
    const game = {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver", startScript: { path: "mods.sh" } },
    };
    const declared = DeclaredAppSchema.shape.game.safeParse(game);
    expect(declared.error).toBeUndefined();
    expect(declared.data?.linuxgsm?.startScript).toEqual({ path: "mods.sh" });
  });

  it("is only for bare-metal LinuxGSM", () => {
    const docker = GameServerSchema.safeParse({
      runtime: "docker",
      linuxgsm: { serverScript: "armarserver", startScript: { path: "mods.sh" } },
    });
    expect(docker.success).toBe(false);
  });

  it.each([
    ["/etc/passwd", "absolute"],
    ["../mods.sh", "`..`"],
    ["scripts/../../mods.sh", "`..`"],
    ["./mods.sh", "`.` path segments"],
    ["scripts\\mods.sh", "forward slashes"],
    ["scripts/my mods.sh", "disallowed characters"],
    ["scripts/$(id).sh", "disallowed characters"],
    ["scripts/a'b.sh", "disallowed characters"],
    ["scripts/a\nb.sh", "line breaks"],
    ["-rf/mods.sh", "starts with `-`"],
    ["opscrew/plan.yaml", "opscrew/*"],
    [".git/config", ".git"],
    ["config/.env", ".env"],
    ["deploy.key", "key, certificate"],
    [`${"a".repeat(101)}`, "at most 100 characters"],
    ["", "non-empty"],
  ])("refuses the path %j, as the script and as a file", (path, why) => {
    expect(messages({ path }).join("\n")).toContain(why);
    expect(messages({ path: "mods.sh", files: [path] }).join("\n")).toContain(why);
  });

  it("refuses a file listed twice, the script among its files, and too many files", () => {
    expect(messages({ path: "mods.sh", files: ["a.txt", "a.txt"] })).toEqual([
      "startScript.files.1 is listed twice",
    ]);
    expect(messages({ path: "mods.sh", files: ["mods.sh"] })).toEqual([
      "startScript.files.0 is the script itself; list only the other files it reads",
    ]);
    const many = Array.from({ length: GAME_START_SCRIPT_LIMITS.files + 1 }, (_, i) => `f${i}.txt`);
    expect(config({ path: "mods.sh", files: many }).success).toBe(false);
    expect(config({ path: "mods.sh", args: ["--force"] }).success).toBe(false);
  });
});
