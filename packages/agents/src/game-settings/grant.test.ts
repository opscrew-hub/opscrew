import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DeclaredAppSchema,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import { type GameSettingsGrant, grantGameSettings, isGameSettingsGrantRefusal } from "./grant";
import { type GameSettingsList, isGameSettingsIssue, listGameSettings } from "./list";

const PATH = "config/server.json";
const TEXT = JSON.stringify({ name: "x", slots: 4, bindPort: 1, open: true });

function settings(path = PATH, text = TEXT, format?: "unturned"): GameSettingsList {
  const list = listGameSettings({
    path,
    bytes: new TextEncoder().encode(text),
    ...(format === undefined ? {} : { format }),
  });
  if (isGameSettingsIssue(list)) throw new Error(list.message);
  return list;
}

const NATIVE = {
  runtime: "linuxgsm",
  linuxgsm: { serverScript: "valheimserver" },
};
const FILE = {
  path: "a.json",
  format: "json",
  fields: [{ pointer: "/a", type: "boolean", access: "read-write" }],
};
const AGENT = { enabled: true, console: "linuxgsm", allowedActions: ["status"] };

async function project(gameServer: object, declared?: string) {
  const base = testPlan();
  const plan: DeployPlan = DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer,
  });
  const { root } = await createProject(plan);
  const deps = await createTestPhaseDeps({ root });
  if (declared !== undefined) {
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(deps.paths.files.declared, declared);
  }
  const text = () => readFile(deps.paths.files.declared, "utf8").catch(() => undefined);
  const game = async () => DeclaredAppSchema.parse(parse((await text()) ?? "")).game;
  return { deps, text, game };
}

describe("grantGameSettings", () => {
  it("writes the chosen settings with their types into a declaration it makes", async () => {
    const { deps, text, game } = await project(NATIVE);
    const result = await grantGameSettings(deps, {
      path: PATH,
      list: settings(),
      allow: ["/slots", "bindPort", "slots"],
      flag: " --env staging",
    });
    expect(result).toMatchObject({
      file: "opscrew/declared.yaml",
      added: [
        { pointer: "/slots", type: "integer", access: "read-write" },
        { pointer: "/bindPort", access: "read" },
      ],
      kept: [],
    });
    expect((result as GameSettingsGrant).next.join(" ")).toMatch(
      /opscrew design --env staging`.*opscrew provision --env staging`/,
    );
    expect(await game()).toMatchObject({
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "valheimserver" },
      writableConfigs: [
        { path: PATH, format: "json", fields: [{ pointer: "/slots" }, { pointer: "/bindPort" }] },
      ],
    });
    expect(await text()).toMatch(/^ +- \{ pointer: \/slots, access: read-write, type: integer/m);
  });

  it("adds to what is declared, keeping comments and the limits written by hand", async () => {
    const declared = `schemaVersion: 1
# My game
game:
  runtime: linuxgsm
  linuxgsm: { serverScript: valheimserver }
  writableConfigs:
    # The main file
    - path: ${PATH}
      format: json
      fields:
        - { pointer: /slots, type: integer, min: 1, max: 8 } # at most 8
`;
    const { deps, text, game } = await project(NATIVE, declared);
    const result = await grantGameSettings(deps, { path: PATH, list: settings(), allow: "all" });
    expect(result).toMatchObject({ kept: ["/slots"] });
    const after = (await text()) ?? "";
    for (const line of ["# My game", "# The main file", "max: 8 } # at most 8"]) {
      expect(after).toContain(line);
    }
    expect((await game())?.writableConfigs?.[0]).toMatchObject({
      fields: [
        { pointer: "/slots", min: 1, max: 8 },
        { pointer: "/name", maxLength: 256 },
        { pointer: "/bindPort", access: "read" },
        { pointer: "/open", type: "boolean" },
      ],
    });
    // A second run has nothing to add and writes nothing.
    const again = await grantGameSettings(deps, { path: PATH, list: settings(), allow: "all" });
    expect(again).toMatchObject({ added: [], next: [] });
    expect(await text()).toBe(after);
  });

  it("carries over the grants only the plan has, which a declared list would replace", async () => {
    const agent = { ...AGENT, allowedActions: ["config-edit"], writableConfigs: [FILE] };
    const { deps, game } = await project({ ...NATIVE, agent });
    await grantGameSettings(deps, { path: PATH, list: settings(), allow: ["/open"] });
    expect((await game())?.writableConfigs).toEqual([
      FILE,
      {
        path: PATH,
        format: "json",
        fields: [{ pointer: "/open", type: "boolean", access: "read-write" }],
      },
    ]);
  });

  it("keeps a file in the home folder apart from one of the same path in the data", async () => {
    const { deps, game } = await project(NATIVE);
    const list = settings();
    await grantGameSettings(deps, { path: PATH, list, allow: ["/open"] });
    await grantGameSettings(deps, { path: PATH, root: "home", list, allow: ["/slots"] });
    expect((await game())?.writableConfigs).toMatchObject([
      { path: PATH, fields: [{ pointer: "/open" }] },
      { root: "home", path: PATH, fields: [{ pointer: "/slots" }] },
    ]);
  });

  it("adds to a declared agent and lets it edit; refuses one that is turned off", async () => {
    const declared = (agent: string) =>
      `schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: valheimserver }\n  agent: ${agent}\n`;
    const on = await project(NATIVE, declared("{ enabled: true, allowedActions: [status] }"));
    await grantGameSettings(on.deps, { path: PATH, list: settings(), allow: ["/open"] });
    expect(await on.game()).toMatchObject({
      agent: {
        allowedActions: ["status", "config-edit"],
        writableConfigs: [{ path: PATH, fields: [{ pointer: "/open" }] }],
      },
    });
    const text = declared("{ enabled: false }");
    const off = await project(NATIVE, text);
    const refused = await grantGameSettings(off.deps, {
      path: PATH,
      list: settings(),
      allow: "all",
    });
    expect(refused).toMatchObject({ code: "not-granted" });
    expect(await off.text()).toBe(text);
  });

  it("writes a Docker game's grant into its plan, where those come from (FR-8942)", async () => {
    const agent = { enabled: true, allowedActions: ["status"], dataDir: "data" };
    const { deps, text } = await project({ runtime: "docker", agent });
    const result = await grantGameSettings(deps, { path: PATH, list: settings(), allow: "all" });
    expect(result).toMatchObject({ file: "opscrew/plan.yaml" });
    expect((result as GameSettingsGrant).next.join(" ")).not.toContain("opscrew design");
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.gameServer?.agent).toMatchObject({
      allowedActions: ["status", "config-edit"],
      writableConfigs: [{ path: PATH, format: "json" }],
    });
    expect(await text()).toBeUndefined();
  });

  it("grants every name without a value only when asked for those too, and unmarked", async () => {
    const path = "Config.txt";
    const list = settings(path, "Server\n{\n\tPvP true\n\tMotd\n\tLogin_Token\n}\n");
    const { deps, game } = await project(NATIVE);
    const all = await grantGameSettings(deps, { path, list, allow: "all", showEmpty: true });
    expect(all).toMatchObject({ added: [{ pointer: "/Server/PvP" }, { pointer: "/Server/Motd" }] });
    expect((await game())?.writableConfigs).toMatchObject([
      { fields: [{ pointer: "/Server/PvP" }, { pointer: "/Server/Motd", type: "string" }] },
    ]);
  });

  it("grants a name without a value only when it is named, and not with all", async () => {
    const path = "Config.txt";
    const list = settings(path, "Server\n{\n\tPvP true\n\tMotd\n}\n");
    const { deps, game } = await project(NATIVE);
    const all = await grantGameSettings(deps, { path, list, allow: "all" });
    expect(all).toMatchObject({ added: [{ pointer: "/Server/PvP" }] });
    const one = await grantGameSettings(deps, { path, list, allow: ["/Server/Motd"] });
    expect(one).toMatchObject({ added: [{ pointer: "/Server/Motd", type: "string" }] });
    expect((await game())?.writableConfigs).toMatchObject([
      {
        path,
        format: "unturned",
        fields: [{ pointer: "/Server/PvP" }, { pointer: "/Server/Motd" }],
      },
    ]);
    const words = settings(path, "Kilimanjaro\n", "unturned");
    expect(await grantGameSettings(deps, { path, list: words, allow: "all" })).toMatchObject({
      code: "not-granted",
    });
  });

  it("refuses what the plan would refuse, and changes nothing", async () => {
    const { deps, text } = await project(NATIVE);
    const refused = async (options: {
      path?: string;
      list?: GameSettingsList;
      allow: string[] | "all";
    }) => {
      const result = await grantGameSettings(deps, { path: PATH, list: settings(), ...options });
      if (!isGameSettingsGrantRefusal(result)) throw new Error("It was granted.");
      expect(result.message).toContain("Nothing was changed.");
      expect(await text()).toBeUndefined();
      return result;
    };
    expect(await refused({ allow: ["/none", "/slots"] })).toMatchObject({ code: "not-listed" });
    expect(await refused({ list: settings(PATH, "{}"), allow: "all" })).toMatchObject({
      code: "not-granted",
    });
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, i]));
    const big = settings(PATH, JSON.stringify(many));
    expect((await refused({ list: big, allow: "all" })).message).toContain("at most 200");
    const long = Array.from({ length: 199 }, (_, i) => [`${"x".repeat(200)}${i}`, i]);
    const heavy = settings(PATH, JSON.stringify(Object.fromEntries(long)));
    expect((await refused({ list: heavy, allow: "all" })).message).toContain("40 KiB");
  });

  const INI = "Game.ini";
  const ini = () => settings(INI, "[S]\nname=1234\nslots=4\nopen=True\nport=1\nmotd=hi\n");
  const declaredIni = (fields: string, more = "") => `schemaVersion: 1
game:
  runtime: linuxgsm
  linuxgsm: { serverScript: valheimserver }
  writableConfigs:
    # The main file
    - path: ${INI} # its path
      format: ini
${more}      fields:
${fields}`;

  it("marks a file as one to change only while the game is stopped, until it is told otherwise", async () => {
    const { deps, text, game } = await project(NATIVE);
    const grant = (more: object) => grantGameSettings(deps, { path: INI, list: ini(), ...more });
    const entry = async () => (await game())?.writableConfigs?.[0];
    expect(await grant({ requireStopped: true })).toMatchObject({
      code: "not-granted",
      message: expect.stringContaining("--allow"),
    });
    expect(await text()).toBeUndefined();
    expect(await grant({ allow: ["S/slots"], requireStopped: true })).toMatchObject({
      requireStopped: true,
      requireStoppedChanged: true,
    });
    expect(await entry()).toMatchObject({ requireStopped: true, fields: [{}] });
    // Without the option it stays.
    expect(await grant({ allow: ["S/open"] })).toMatchObject({
      added: [{ pointer: "/S/open" }],
      requireStopped: true,
      requireStoppedChanged: false,
    });
    expect(await entry()).toMatchObject({ requireStopped: true, fields: [{}, {}] });
    const same = await text();
    expect(await grant({ requireStopped: true })).toMatchObject({
      requireStoppedChanged: false,
      next: [],
    });
    expect(await text()).toBe(same);
    const off = await grant({ requireStopped: false });
    expect(off).toMatchObject({ requireStopped: false, requireStoppedChanged: true, added: [] });
    expect((off as GameSettingsGrant).next).toHaveLength(2);
    expect(await entry()).not.toHaveProperty("requireStopped");
    expect(await grant({ requireStopped: false })).toMatchObject({ next: [] });
  });

  it("marks a file already granted, in the declaration and in a Docker game's plan, keeping comments and order", async () => {
    const field = "        - { pointer: /S/slots, type: integer, min: 1, max: 8 } # at most 8\n";
    const native = await project(NATIVE, declaredIni(field));
    const options = { path: INI, list: ini(), requireStopped: true };
    await grantGameSettings(native.deps, options);
    expect(await native.text()).toBe(`${declaredIni(field)}      requireStopped: true\n`);

    const other = { path: "b.ini", format: "ini", fields: [{ pointer: "/S/a", type: "boolean" }] };
    const typed = { path: INI, format: "ini", fields: [{ pointer: "/S/open", type: "boolean" }] };
    const docker = await project({
      runtime: "docker",
      agent: {
        enabled: true,
        allowedActions: ["status", "config-edit"],
        dataDir: "data",
        writableConfigs: [other, typed],
      },
    });
    const { plan } = docker.deps.paths.files;
    const lines = (await readFile(plan, "utf8")).replace(/^( +)- path: b\.ini$/m, "$1# B\n$&");
    expect(lines).toContain("# B\n");
    await writeFile(plan, `# Ours\n${lines}`);
    const before = await readFile(plan, "utf8");
    expect(await grantGameSettings(docker.deps, options)).toMatchObject({
      file: "opscrew/plan.yaml",
      requireStoppedChanged: true,
      next: [expect.stringContaining("opscrew provision")],
    });
    const after = await readFile(plan, "utf8");
    expect(after).toContain("# Ours");
    expect(after.replace(/^ +requireStopped: true\n/m, "")).toBe(before);
    expect((await readArtifact("plan", plan)).gameServer?.agent?.writableConfigs).toMatchObject([
      { path: "b.ini" },
      { path: INI, requireStopped: true },
    ]);
  });

  it("carries over a file the plan marks when it writes the first declaration", async () => {
    const marked = { ...FILE, requireStopped: true };
    const agent = { ...AGENT, allowedActions: ["config-edit"], writableConfigs: [marked] };
    const { deps, game } = await project({ ...NATIVE, agent });
    await grantGameSettings(deps, { path: INI, list: ini(), allow: ["S/slots"] });
    expect((await game())?.writableConfigs).toMatchObject([marked, { path: INI }]);
    expect((await game())?.writableConfigs?.[1]).not.toHaveProperty("requireStopped");
  });

  it("grants a setting as text whatever its value looks like", async () => {
    const { deps, game } = await project(NATIVE);
    const result = await grantGameSettings(deps, {
      path: INI,
      list: ini(),
      allow: ["S/slots", "S/name"],
      asText: ["/S/name", "S/open"],
    });
    expect(result).toMatchObject({ added: [{}, {}, {}], retyped: [] });
    expect((await game())?.writableConfigs?.[0]).toMatchObject({
      fields: [
        { pointer: "/S/name", access: "read-write", type: "string", maxLength: 256 },
        { pointer: "/S/slots", type: "integer" },
        { pointer: "/S/open", type: "string", maxLength: 256 },
      ],
    });
    // One that is text already, with narrower limits, stays as it is.
    const again = await grantGameSettings(deps, { path: INI, list: ini(), asText: ["S/name"] });
    expect(again).toMatchObject({ kept: ["/S/name"], retyped: [], next: [] });
  });

  it("makes text of a number or a switch already granted, without that type's limits", async () => {
    const before = declaredIni(`        # The name
        - { pointer: /S/name, access: read, type: integer, min: 1, max: 8 } # ours
        - pointer: /S/open
          type: boolean
          text: ["True", "False"]
        - { pointer: /S/slots, type: integer, min: 1, max: 8 }
`);
    const { deps, text, game } = await project(NATIVE, before);
    const result = await grantGameSettings(deps, {
      path: INI,
      list: ini(),
      asText: ["S/name", "S/open"],
    });
    expect(result).toMatchObject({
      added: [],
      kept: [],
      retyped: [
        { pointer: "/S/name", from: "integer", dropped: ["min", "max"] },
        { pointer: "/S/open", from: "boolean", dropped: ["text"] },
      ],
    });
    expect((await game())?.writableConfigs?.[0]).toEqual({
      path: INI,
      format: "ini",
      fields: [
        { pointer: "/S/name", access: "read", type: "string", maxLength: 256 },
        { pointer: "/S/open", access: "read-write", type: "string", maxLength: 256 },
        { pointer: "/S/slots", access: "read-write", type: "integer", min: 1, max: 8 },
      ],
    });
    for (const comment of ["# The main file", "# its path", "# The name", "} # ours"]) {
      expect(await text()).toContain(comment);
    }
  });

  it("never makes a port or a path writable by granting it as text", async () => {
    const { deps, game } = await project(NATIVE);
    await grantGameSettings(deps, { path: INI, list: ini(), asText: ["S/port"] });
    expect((await game())?.writableConfigs).toMatchObject([
      { fields: [{ pointer: "/S/port", access: "read", type: "string" }] },
    ]);
  });

  it("refuses text for a number where the format's values have types, and takes a text there", async () => {
    const { deps, text, game } = await project(NATIVE);
    const as = (asText: string[]) =>
      grantGameSettings(deps, { path: PATH, list: settings(), asText });
    const refused = await as(["name", "slots", "open"]);
    expect(refused).toMatchObject({
      code: "not-granted",
      message: expect.stringMatching(/slots and open.*json.*type of its own.*Nothing was changed/),
    });
    expect(await as(["none"])).toMatchObject({ code: "not-listed" });
    expect(await text()).toBeUndefined();
    expect(await as(["name"])).toMatchObject({ added: [{ pointer: "/name" }] });
    expect((await game())?.writableConfigs).toMatchObject([{ fields: [{ type: "string" }] }]);
  });

  it("leaves a file alone whose entry a YAML anchor shares", async () => {
    const shared = `${declaredIni("        - &one { pointer: /S/slots, type: integer, min: 1, max: 8 }\n")}    - path: b.ini
      format: ini
      fields: [*one]
`;
    const { deps, text } = await project(NATIVE, shared);
    const refused = await grantGameSettings(deps, { path: INI, list: ini(), asText: ["S/slots"] });
    expect(refused).toMatchObject({
      code: "not-granted",
      message: expect.stringContaining("by hand"),
    });
    const added = await grantGameSettings(deps, {
      path: "b.ini",
      list: settings("b.ini", "[S]\nslots=4\n"),
      asText: ["S/slots"],
    });
    expect(added).toMatchObject({ code: "not-granted" });
    expect(await text()).toBe(shared);
  });

  it("leaves a file alone when the change takes away an anchor something else names", async () => {
    const shared = declaredIni(
      "        - { pointer: /S/slots, type: integer, min: &m 1, max: 8 }\n        - { pointer: /S/rate, type: integer, min: *m, max: 9 }\n",
    );
    const { deps, text } = await project(NATIVE, shared);
    expect(
      await grantGameSettings(deps, { path: INI, list: ini(), asText: ["S/slots"] }),
    ).toMatchObject({ code: "not-granted", message: expect.stringContaining("by hand") });
    expect(await text()).toBe(shared);
  });

  it("keeps the line endings of a file from Windows", async () => {
    const lf = declaredIni("        - { pointer: /S/slots, type: integer, min: 1, max: 8 }\n");
    const { deps, text } = await project(NATIVE, lf.replaceAll("\n", "\r\n"));
    expect(
      await grantGameSettings(deps, { path: INI, list: ini(), requireStopped: true }),
    ).toMatchObject({ requireStoppedChanged: true });
    const after = (await text()) ?? "";
    expect(after).toContain("requireStopped: true\r\n");
    expect(after.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("refuses a file granted in another way", async () => {
    for (const [entry, said] of [
      [`{ path: a.properties, allowedKeys: [motd] }`, "allowedKeys"],
      [
        `{ path: a.properties, format: keyvalue, fields: [{ pointer: /a, type: boolean }] }`,
        "--format keyvalue",
      ],
    ] as const) {
      const declared = `schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: valheimserver }\n  writableConfigs: [${entry}]\n`;
      const { deps, text } = await project(NATIVE, declared);
      const path = "a.properties";
      const list = settings(path, "b=1\n");
      const result = await grantGameSettings(deps, { path, list, allow: "all" });
      expect(result).toMatchObject({ code: "not-granted" });
      expect((result as { message: string }).message).toContain(said);
      expect(await text()).toBe(declared);
    }
  });
});
