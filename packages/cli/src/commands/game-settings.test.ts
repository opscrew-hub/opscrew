import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordServerAddress } from "@opscrew/agents";
import { SERVER_IPV4, testPlan } from "@opscrew/agents/testing";
import { claimLocalState, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { main } from "../program";
import { createTestContext } from "../test-context";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const VALUE = "a-value-only-the-file-holds";
const FILE = "server.properties";
const TEXT = `name=${VALUE}\nslots=20\nbind-port=1\nadmin.password=${fakeSecret("generic-password")}\n`;

/** `opscrew game settings …` on a native game whose server holds `text` in every file. */
async function run(args: string[], options: { game?: boolean; text?: string } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-game-settings-"));
  dirs.push(dir);
  const base = testPlan({ deployed: true });
  const plan =
    options.game === false
      ? base
      : DeployPlanSchema.parse({
          ...base,
          deploy: { ...base.deploy, strategy: "recreate" },
          gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "valheimserver" } },
        });
  await writeArtifact("plan", path.join(dir, "opscrew", "plan.yaml"), plan);
  const env = { OPSCREW_HOME: path.join(dir, "home") };
  const paths = resolveProjectPaths(dir, { env });
  claimLocalState(paths);
  await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
  const ctx = withServices(createTestContext({ cwd: dir, env }), {
    gameSettings: {
      remote: (host) => ({
        host,
        run: async (command) => ({
          exitCode: 0,
          stderr: "",
          stdout: !command.includes("run --rm")
            ? "ids 1003:1003\npresent\n"
            : command.includes("'-iname'")
              ? "ok\n30 ./cfg/deep.json\n2048 ./server.properties\nend\n"
              : `ok\n${Buffer.from(options.text ?? TEXT).toString("base64")}\n`,
        }),
      }),
    },
  });
  const code = await main(["node", "opscrew", "game", "settings", ...args], ctx);
  const read = (file: string) => readFile(path.join(dir, file), "utf8").catch(() => undefined);
  return { code, out: ctx.output, err: ctx.errors, read };
}

describe("opscrew game settings", () => {
  it("lists the files that could hold settings", async () => {
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out).toMatch(/server\.properties +2 KiB/);
    expect(out).toMatch(/cfg\/deep\.json +30 bytes/);
    expect(out).toContain("--root home");
    const json = JSON.parse((await run(["--json"])).out);
    expect(json).toMatchObject({ version: 1, more: false, hidden: 0 });
    expect(json.files[0]).toEqual({ root: "data", path: FILE, size: 2048 });
  });

  it("lists a file's settings by name and type, and never a value (SC-8913)", async () => {
    const text = await run([FILE]);
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/^ {2}name +text\n/m);
    expect(text.out).toMatch(/^ {2}slots +whole number\n/m);
    expect(text.out).toMatch(/^ {2}bind-port +whole number, read only/m);
    expect(text.out).toContain("1 setting hidden");
    const { out, code } = await run([FILE, "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      version: 1,
      file: { root: "data", path: FILE },
      format: "properties",
      settings: [{ pointer: "/name" }, { pointer: "/slots" }, { pointer: "/bind-port" }],
      hidden: 1,
      unplaced: 0,
    });
    for (const one of [text.out, text.err, out]) expect(one).not.toContain(VALUE);
    expect(await text.read("opscrew/declared.yaml")).toBeUndefined();
  });

  it("grants the settings named with --allow, or all, and says what to run next", async () => {
    const some = await run([FILE, "--allow", "/slots", "--allow", "/bind-port"]);
    expect(some.code).toBe(0);
    expect(some.out).toContain("Added 2 settings to opscrew/declared.yaml.");
    expect(some.out).toContain("opscrew provision");
    const declared = (await some.read("opscrew/declared.yaml")) ?? "";
    expect(declared).toContain("/slots");
    expect(declared).not.toMatch(new RegExp(`${VALUE}|/name|password`));
    const all = await run([FILE, "--allow-all", "--json"]);
    expect(JSON.parse(all.out).granted).toMatchObject({
      file: "opscrew/declared.yaml",
      added: ["/name", "/slots", "/bind-port"],
      kept: [],
      next: [expect.any(String), expect.any(String)],
    });
  });

  it("takes --require-stopped and --as-text, and says what changed", async () => {
    const both = await run([FILE, "--as-text", "slots", "--require-stopped"]);
    expect(both.code).toBe(0);
    expect(both.out).toContain("Added 1 setting to opscrew/declared.yaml.");
    expect(both.out).toContain(`change ${FILE} only while the game is stopped`);
    expect(both.out).toContain("opscrew provision");
    const declared = (await both.read("opscrew/declared.yaml")) ?? "";
    expect(declared).toMatch(/requireStopped: true/);
    expect(declared).toMatch(/pointer: \/slots, .*type: string, maxLength: 256/);
    const json = await run([FILE, "--allow", "slots", "--no-require-stopped", "--json"]);
    expect(JSON.parse(json.out).granted).toMatchObject({
      added: ["/slots"],
      retyped: [],
      requireStopped: false,
      requireStoppedChanged: false,
    });
    // Alone it changes only a file that is granted already.
    const alone = await run([FILE, "--require-stopped"]);
    expect([alone.code, alone.out]).toEqual([1, ""]);
    expect(alone.err).toContain("Add --allow");
    const typed = await run(["a.json", "--as-text", "z"], { text: '{"z":1}' });
    expect(typed.code).toBe(1);
    expect(typed.err).toContain("a type of its own");
  });

  it("counts the names without a value, and says how to grant one by name", async () => {
    const word = "Kilimanjaro";
    const options = { text: `Server\n{\n\tPvP true\n\tMotd\n\t${word}\n}\n` };
    const file = "Config.txt";
    const shown = await run([file], options);
    expect(shown.out).toContain("Server/PvP");
    expect(shown.out).toContain("2 names without a value not shown");
    expect(shown.out).toContain("To grant a name without a value, add --allow");
    const json = await run([file, "--json"], options);
    expect(JSON.parse(json.out)).toMatchObject({ settings: [{}], withoutValue: 2 });
    const all = await run([file, "--allow-all", "--json"], options);
    const declared = (await all.read("opscrew/declared.yaml")) ?? "";
    expect(declared).toContain("/Server/PvP");
    for (const text of [shown.out, json.out, all.out, declared]) {
      expect(text).not.toMatch(/Kilimanjaro|Motd/);
    }
    const one = await run([file, "--allow", "/Server/Motd"], options);
    expect(one.out).toContain("Added 1 setting to opscrew/declared.yaml.");
    // A file of one word, such as a password, is no settings file.
    const secret = await run(["admins.txt", "--json"], { text: `${word}\n` });
    expect(JSON.parse(secret.out)).toMatchObject({ error: { code: "no-format" } });
    expect(secret.out + secret.err).not.toContain(word);
  });

  it("lists the names without a value with --show-empty, and grants them all with it", async () => {
    const options = { text: "Server\n{\n\tPvP true\n\tMotd\n\tLogin_Token\n}\n" };
    const file = "Config.txt";
    const shown = await run([file, "--show-empty"], options);
    expect(shown.out).toMatch(/^ {2}Server\/Motd +text, no value$/m);
    expect(shown.out).not.toContain("Login_Token");
    const json = await run([file, "--show-empty", "--json"], options);
    const { settings, ...rest } = JSON.parse(json.out);
    expect(settings).toMatchObject([{ pointer: "/Server/PvP" }, { pointer: "/Server/Motd" }]);
    expect(settings.map((one: { empty?: true }) => one.empty)).toEqual([undefined, true]);
    expect(rest).toMatchObject({ version: 1, withoutValue: 1, hidden: 1 });
    const all = await run([file, "--show-empty", "--allow-all"], options);
    expect(all.out).toContain("Added 2 settings to opscrew/declared.yaml.");
    const declared = (await all.read("opscrew/declared.yaml")) ?? "";
    expect(declared).toContain("/Server/Motd");
    expect(declared).not.toMatch(/empty|Login_Token/);
  });

  it("needs --format to list the names of a file without a block", async () => {
    const options = { text: "slots=8\nKilimanjaro\n" };
    for (const more of [[], ["--allow-all"]]) {
      const { out, read } = await run([FILE, "--show-empty", ...more], options);
      expect(out).toContain("1 name without a value not shown");
      expect(out).toContain("--show-empty --format properties");
      expect(out + (await read("opscrew/declared.yaml"))).not.toContain("Kilimanjaro");
    }
    const { out } = await run([FILE, "--show-empty", "--format", "properties"], options);
    expect(out).toMatch(/^ {2}Kilimanjaro +text, no value$/m);
  });

  it("gives a refusal as JSON with a stable code, and exit code 1 (FR-8986)", async () => {
    for (const [args, options, error] of [
      [[FILE], { game: false }, { code: "not-a-game-server" }],
      [["../x.json"], {}, { code: "path-refused" }],
      [["x.json"], { text: "{,}" }, { code: "no-format", line: 1 }],
      [[FILE, "--allow", "/none"], {}, { code: "not-listed" }],
      [
        ["server.cfg"],
        { text: 'name = "one";\nmotd = "two";\n' },
        { code: "several-formats", formats: expect.arrayContaining(["armacfg"]) },
      ],
    ] as [string[], object, object][]) {
      const result = await run([...args, "--json"], options);
      expect(result.code, args.join(" ")).toBe(1);
      expect(JSON.parse(result.out), args.join(" ")).toMatchObject({ version: 1, error });
    }
    const { code, out, err } = await run(["../x.json"]);
    expect([code, out]).toEqual([1, ""]);
    expect(err).toContain("The file ");
  });

  it("takes a setting without its leading slash, which Git Bash on Windows rewrites", async () => {
    const both = await run([FILE, "--allow", "slots", "--allow", "/bind-port", "--json"]);
    expect(JSON.parse(both.out)).toMatchObject({
      settings: [{ pointer: "/name" }, { pointer: "/slots" }, { pointer: "/bind-port" }],
      granted: { added: ["/slots", "/bind-port"] },
    });
    for (const rewritten of ["C:/Program Files/Git/slots", "d:\\Git\\slots"]) {
      const { code, err, read } = await run([FILE, "--allow", rewritten]);
      expect(code).toBe(2);
      expect(err).toContain("Git Bash");
      expect(err).toContain("--allow ServerSettings/ServerPVE");
      expect(await read("opscrew/declared.yaml")).toBeUndefined();
    }
  });

  it("refuses flags that don't fit, before the server is asked", async () => {
    for (const args of [
      ["--allow-all"],
      ["--root", "home"],
      ["--show-empty"],
      ["--as-text", "slots"],
      ["--require-stopped"],
      ["--no-require-stopped"],
      [FILE, "--as-text", "C:/Program Files/Git/slots"],
      [FILE, "--allow", "/slots", "--allow-all"],
    ]) {
      expect((await run(args)).code, args.join(" ")).toBe(2);
      const json = await run([...args, "--json"]);
      expect(json.code).toBe(2);
      expect(JSON.parse(json.out)).toMatchObject({ version: 1, error: { code: "failed" } });
    }
  });
});
