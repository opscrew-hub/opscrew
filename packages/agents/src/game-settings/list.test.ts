import { readdirSync, readFileSync } from "node:fs";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import {
  GAME_CONFIG_LIMITS,
  type GameConfigFormat,
  GameServerTypedConfigSchema,
  gameConfigPointerIssue,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  type GameSettingsList,
  gameConfigFormatsOf,
  gameSettingsPathIssue,
  isGameSettingsIssue,
  listedGameSettings,
  listGameSettings,
} from "./list";

const list = (path: string, text: string, format?: GameConfigFormat) =>
  listGameSettings({
    path,
    bytes: new TextEncoder().encode(text),
    ...(format === undefined ? {} : { format }),
  });

function settings(path: string, text: string, format?: GameConfigFormat): GameSettingsList {
  const result = list(path, text, format);
  if (isGameSettingsIssue(result)) throw new Error(result.message);
  return result;
}

/** The adapters' own fixtures, in the shape of real games' files. */
const FOLDER = new URL("../../../server-agent/src/game-config/__fixtures__/", import.meta.url);

const access = (result: GameSettingsList) =>
  Object.fromEntries(result.settings.map((one) => [one.pointer, one.access]));

describe("listGameSettings", () => {
  it("gives each setting its type, limits and the most access the plan allows", () => {
    const text = JSON.stringify({ name: "x", bindPort: 1, rate: 1.5, open: true, mods: [1] });
    expect(list("config.json", text)).toEqual({
      format: "json",
      settings: [
        { pointer: "/name", access: "read-write", type: "string", maxLength: 256 },
        {
          pointer: "/bindPort",
          access: "read",
          type: "integer",
          min: Number.MIN_SAFE_INTEGER,
          max: Number.MAX_SAFE_INTEGER,
        },
        {
          pointer: "/rate",
          access: "read-write",
          type: "number",
          min: Number.MIN_SAFE_INTEGER,
          max: Number.MAX_SAFE_INTEGER,
        },
        { pointer: "/open", access: "read-write", type: "boolean" },
      ],
      hidden: 0,
      withoutValue: new Map(),
      certain: false,
      unplaced: 1,
    });
  });

  it("gives a boolean written as text its two spellings", () => {
    expect(settings("a.ini", "[S]\nbPvp=True\n").settings).toEqual([
      { pointer: "/S/bPvp", access: "read-write", type: "boolean", text: ["True", "False"] },
    ]);
  });

  it("leaves out and counts secrets: by name, by the file's own name for them, and by their look", () => {
    const token = fakeSecret("generic-password", "settings");
    const result = settings(
      "a.json",
      JSON.stringify({
        ServerPassword: "a",
        passwords: ["a"],
        Note: `x; password=${token}`,
        Harmless: token,
        Players2: { [`${token}00`]: "x" },
        MaxPlayers: 8,
        SessionName: "My server",
      }),
    );
    expect(result).toMatchObject({ hidden: 5, unplaced: 0 });
    expect(Object.keys(access(result))).toEqual(["/MaxPlayers", "/SessionName"]);
    const xml = '<s><p name="AdminPassword" value="a"/><p name="Slots" value="1"/></s>';
    expect(settings("a.xml", xml)).toMatchObject({ hidden: 1, settings: [{ type: "integer" }] });
  });

  it("holds no value of the file, whatever its name", () => {
    const values = ["Zanzibar", "4711.25", "987654", "Kilimanjaro"];
    const result = list(
      "a.ini",
      `[S]\nOwner=${values[0]}\nRate=${values[1]}\nSeed=${values[2]}\n!bad=${values[3]}\n`,
    );
    for (const value of values) expect(JSON.stringify(result)).not.toContain(value);
  });

  it("counts what no grant can name, and lists only one of two names where one is in the other", () => {
    const result = settings("a.ini", "Section=1\n[Section]\n+List=a\nB[0]=1\nC=1\n");
    expect(access(result)).toEqual({ "/Section/C": "read-write" });
    expect(result.unplaced).toBe(3);
    const properties = settings("a.properties", "motd=a\\\n b\nslots=1\n");
    expect(access(properties)).toEqual({ "/motd": "read", "/slots": "read-write" });
  });

  it("finds the format from the extension and by reading the content", () => {
    expect(settings("a.cfg", 'hostname = "x";\nmotd[] = {\n"a"\n};\n').format).toBe("armacfg");
    expect(settings("a.cfg", 'hostname "x"\nsv_maxrate 0\n').format).toBe("cvars");
    expect(settings("a.cfg", "[S]\na=1\n").format).toBe("ini");
    expect(settings("a.txt", "motd=x\n").format).toBe("keyvalue");
    expect(settings("a.txt", "motd: x\n").format).toBe("yaml");
    expect(settings("a.conf", "<config><slots>1</slots></config>").format).toBe("xml");
  });

  it("finds a game's own format only where no other format reads the file", () => {
    const unturned = "Version 1\nServer\n{\n\tVAC_Secure true\n\tMotd\n}\n";
    expect(settings("Config.txt", unturned)).toMatchObject({
      format: "unturned",
      settings: [
        { pointer: "/Version", type: "integer" },
        { pointer: "/Server/VAC_Secure", type: "boolean", text: ["true", "false"] },
      ],
    });
    const openra = "Server:\n\tName: x\n\tListenPort: 1234\n";
    expect(settings("settings.yaml", openra)).toMatchObject({
      format: "miniyaml",
      settings: [
        { pointer: "/Server/Name", access: "read-write" },
        { pointer: "/Server/ListenPort", access: "read" },
      ],
    });
    // YAML's own reading of the quotes and the comment stands, in any depth.
    const yaml = 'server:\n    name: "x" # y\n    slots: 8\n';
    expect(settings("a.yaml", yaml).format).toBe("yaml");
    expect(settings("a.yaml", yaml.replaceAll("    ", "  ")).format).toBe("yaml");
    expect(settings("a.yaml", yaml, "miniyaml").format).toBe("miniyaml");
    // A broken file of another format isn't taken for a game's own.
    expect(list("a.txt", "slots=1\nKilimanjaro ((\n")).toMatchObject({
      code: "no-format",
      line: 2,
    });
  });

  it("takes no plain list of words for a game's own format", () => {
    const word = fakeSecret("generic-password", "word");
    const names = ["Kilimanjaro", "Zanzibar", "Serengeti"];
    const lists = [
      `${word}\n`,
      `${names.join("\n")}\n`,
      `${names.map((one) => `${one} 1`).join("\n")}\n`,
    ];
    for (const [path, text] of [
      ...lists.map((one) => ["admins.txt", one] as const),
      // A brace the text only mentions is no block, and an empty one holds no setting.
      ["notes.txt", `${names.join("\n")}\nServer\n{\n}\n`] as const,
      ["players.yaml", lists[0] ?? ""] as const,
      ["players.yaml", lists[1] ?? ""] as const,
    ]) {
      const result = list(path, text);
      expect(result, text).toMatchObject({ code: "no-format" });
      for (const one of [word, ...names]) expect(JSON.stringify(result)).not.toContain(one);
    }
  });

  it.each([
    [
      "unturned",
      "Config.txt",
      (stray: string) => `Version 1\nServer\n{\n\tPvP true\n\t${stray}\n}\n`,
    ],
    ["miniyaml", "settings.yaml", (stray: string) => `Server:\n\tPvP: True\n\t${stray}\n`],
    ["miniyaml", "settings.yaml", (stray: string) => `Server:\n\tPvP: True\n${stray}\n\tA: 1\n`],
  ] as const)("never names a stray word in a block of %s (%s)", (format, path, text) => {
    const word = "Kilimanjaro";
    for (const asked of [undefined, format]) {
      const result = settings(path, text(word), asked);
      expect(result.format).toBe(format);
      expect(Object.keys(access(result))).toContain("/Server/PvP");
      expect(JSON.stringify(result)).not.toContain(word);
    }
  });

  it("counts a properties line with no separator, and lists one with an empty value", () => {
    const { settings: shown, withoutValue } = settings(
      "a.properties",
      "motd=\nslots 8\nKilimanjaro\nZanzibar \n",
    );
    expect(shown.map(({ pointer }) => pointer)).toEqual(["/motd", "/slots"]);
    expect([...withoutValue.keys()]).toEqual(["/Kilimanjaro", "/Zanzibar"]);
  });

  it("counts the names without a value, which a grant can still name", () => {
    const text = "Server\n{\n\tPvP true\n\tMotd\n\tQuery_Port\n\tLogin_Token\n}\n";
    const { withoutValue, hidden } = settings("Config.txt", text);
    expect([...withoutValue.values()]).toEqual([
      { pointer: "/Server/Motd", access: "read-write", type: "string", maxLength: 256 },
      { pointer: "/Server/Query_Port", access: "read", type: "string", maxLength: 256 },
    ]);
    expect(hidden).toBe(1);
    // With --format, a list of words is only a number.
    const words = settings("a.txt", "Kilimanjaro\nZanzibar\n", "unturned");
    expect([words.settings, words.withoutValue.size]).toEqual([[], 2]);
  });

  it.each([
    ["Config.txt", "Server\n{\n\tMotd\n\tPvP true\n\tLogin_Token\n}\n", undefined, "/Server/Motd"],
    ["settings.yaml", "Server:\n\tMotd:\n\tPvP: True\n\tPassword:\n", undefined, "/Server/Motd"],
    ["a.txt", "Motd\nLogin_Token\n", "unturned", "/Motd"],
    ["a.properties", "PvP=true\nMotd\nadmin.password\n", "properties", "/Motd"],
    // Nothing in it is in a block, so its format isn't certain.
    ["a.properties", "PvP=true\nMotd\n", undefined, undefined],
  ] as const)(
    "lists names without a value only when asked and certain: %s %j",
    (path, text, format, name) => {
      const found = settings(path, text, format);
      expect(listedGameSettings(found, false)).toEqual(found.settings);
      const added = listedGameSettings(found, true).slice(found.settings.length);
      expect(added.map(({ pointer }) => pointer)).toEqual(name === undefined ? [] : [name]);
      expect(found.withoutValue.size).toBe(1);
    },
  );

  // The text of a Base64 secret without its padding, which each of these formats reads as a name.
  const secret = "aGVsbG9Xb3JsZEtpbGk";
  const lineFiles = [
    ...(["a.ini", "a.cfg", "a.conf"] as const).flatMap((path) => [
      [path, "ini"],
      [path, "keyvalue"],
    ]),
    ["a.properties", "properties"],
    ["a.properties", "keyvalue"],
    ["a.txt", "keyvalue"],
  ] as [string, GameConfigFormat][];
  it.each(lineFiles)("only counts a secret with padding, alone in %s (%s)", (path, format) => {
    for (const text of [
      `${secret}=`,
      `${secret}==\n`,
      `${secret}= \r\n`,
      `${secret}==  \n`,
      `\n${secret}=\nZm9v==\nYmFy=\n`,
    ]) {
      for (const asked of [undefined, format]) {
        const found = settings(path, text, asked);
        expect(found.settings, text).toEqual([]);
        expect(found.withoutValue.size, text).toBe(text.split("=\n").length > 3 ? 3 : 1);
        expect(JSON.stringify(found)).not.toContain(secret);
      }
      // Its format isn't certain, so not even the flag shows it without --format.
      expect(listedGameSettings(settings(path, text), true)).toEqual([]);
    }
  });

  it.each(lineFiles)(
    "counts padding beside settings, and lists an empty one there: %s (%s)",
    (path, format) => {
      for (const asked of [undefined, format]) {
        const found = settings(path, `slots=8\nMOTD=\nname=x\n${secret}==\n`, asked);
        expect(found.settings.map(({ pointer }) => pointer)).toEqual(["/slots", "/MOTD", "/name"]);
        expect([...found.withoutValue.keys()]).toEqual([`/${secret}`]);
        const empty = settings(path, "MOTD=\n", asked);
        expect([empty.settings, [...empty.withoutValue.keys()]]).toEqual([[], ["/MOTD"]]);
      }
    },
  );

  it.each([
    ["server.cfg", "cvars"],
    ["a.con", "cvars"],
    ["a.yml", "yaml"],
    ["a.toml", "toml"],
    ["a.lua", "lua"],
    ["a.sii", "sii"],
    ["a.cfg", "armacfg"],
    ["a.txt", "unturned"],
    ["a.yaml", "miniyaml"],
  ] as const)("lists no secret with padding in %s (%s) either", (path, format) => {
    for (const text of [`${secret}=\n`, `${secret}==\n`]) {
      const result = list(path, text, format);
      if (!isGameSettingsIssue(result)) expect(result.settings).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it("lists the one empty setting of a whole file", () => {
    const text = `#Server settings
enable-jmx-monitoring=false
level-seed=
gamemode=survival
motd=A Minecraft Server
max-players=20
`;
    const found = settings("server.properties", text);
    expect(found.settings.map(({ pointer }) => pointer)).toContain("/level-seed");
    expect(found.withoutValue.size).toBe(0);
    const ini = settings("Game.ini", "[Server]\nMOTD=\nSlots=8\n[Other]\nHint=\n");
    expect(ini.settings.map(({ pointer }) => pointer)).toEqual([
      ...["/Server/MOTD", "/Server/Slots", "/Other/Hint"],
    ]);
  });

  it("never lists a name shaped like a secret or a token", () => {
    const token = fakeSecret("github-pat", "names");
    const text = `Server\n{\n\tPvP true\n\tMotd\n\tRcon_Password\n\tServerPass\n\t${token}\n}\n`;
    const found = settings("Config.txt", text, "unturned");
    expect(listedGameSettings(found, true).map(({ pointer }) => pointer)).toEqual([
      "/Server/PvP",
      "/Server/Motd",
    ]);
    expect(found.hidden).toBe(3);
  });

  it.each([
    [
      "unturned.txt",
      "Config.txt",
      [
        ...["/Version", "/Browser/Icon", "/Browser/Desc_Hint", "/Server/VAC_Secure"],
        ...["/Server/Max_Ping_Milliseconds", "/Server/Timeout_Queue_Seconds"],
        ...["/Zombies/Spawn_Chance", "/Gameplay/Crosshair", "/Gameplay/Hitmarkers"],
      ],
      // A text over two lines and a list aren't one value; the login token is a secret.
      { withoutValue: 4, hidden: 1, unplaced: 2 },
    ],
    [
      "openra.yaml",
      "settings.yaml",
      [
        ...["/Server/Name", "/Server/ListenPort", "/Server/AdvertiseOnline", "/Server/TeamRules"],
        ...["/Server/JoinChatDelay", "/Player/Name", "/Player/Hotkeys/Pause"],
        ...["/Player/Hotkeys/Produce", "/Player/Color", "/Game/UIScale", "/Game/ShowShellmap"],
      ],
      { withoutValue: 1, hidden: 2, unplaced: 0 },
    ],
  ])("lists every setting with a value in %s", (name, path, pointers, counts) => {
    const text = readFileSync(new URL(`blocks/${name}`, FOLDER), "utf8");
    const {
      settings: shown,
      withoutValue,
      hidden,
      unplaced,
    } = settings(path, expandFakeSecrets(text));
    expect(shown.map(({ pointer }) => pointer)).toEqual(pointers);
    expect({ withoutValue: withoutValue.size, hidden, unplaced }).toEqual(counts);
  });

  it("names the formats when several read the file with different settings", () => {
    // The same name in each, but only one of them takes the quotes and the `;` off its value.
    expect(list("a.cfg", 'hostname = "x";\n')).toMatchObject({ code: "several-formats" });
    const text = 'slots="8"\n';
    const result = list("a.cfg", text);
    if (!isGameSettingsIssue(result) || result.code !== "several-formats") {
      throw new Error("one format");
    }
    expect(result.formats.length).toBeGreaterThan(1);
    for (const format of result.formats) {
      expect(result.message).toContain(format);
      expect(settings("a.cfg", text, format).format).toBe(format);
    }
    expect(result.message).toContain("--format");
  });

  it("says why no format reads the file, with the line and never its text", () => {
    expect(list("a.json", '{\n"a": 1,\n// Kilimanjaro\n}')).toEqual({
      code: "no-format",
      line: 3,
      message: "OpsCrew can't read this file: line 3 isn't something the json format reads.",
    });
    const several = list("a.cfg", "[S]\na=1\nKilimanjaro ((\n");
    expect(several).toMatchObject({ code: "no-format", line: 3 });
    expect(JSON.stringify(several)).not.toContain("Kilimanjaro");
    expect(list("a.json", `{"a": "${"x".repeat(1024 * 1024)}"}`)).toEqual({
      code: "no-format",
      message: "OpsCrew can't read this file: it is too large for the json format.",
    });
  });

  it("refuses a path no plan takes, before its content counts", () => {
    for (const path of [
      "../a.json",
      "/a.json",
      "lgsm/a.cfg",
      "a.exe",
      "secrets-x.cfg",
      ".a.json",
    ]) {
      expect(gameSettingsPathIssue(path, "data"), path).toMatchObject({ code: "path-refused" });
      expect(list(path, "{}"), path).toMatchObject({ code: "path-refused" });
    }
    expect(gameSettingsPathIssue("a.json", "data", "ini")).toMatchObject({ code: "path-refused" });
    expect(gameSettingsPathIssue("My Game/a.json", "data")).toMatchObject({ code: "path-refused" });
    expect(gameSettingsPathIssue("My Game/a.json", "home")).toBeUndefined();
  });
});

const FIXTURES = readdirSync(FOLDER, { recursive: true })
  .map((name) => String(name).replaceAll("\\", "/"))
  .filter((name) => /^[^/]+\/[^/]+$/.test(name) && gameConfigFormatsOf(name).length > 0);

describe("the list and the plan's checks", () => {
  it.each(FIXTURES)("agree on every setting of %s", (name) => {
    const text = expandFakeSecrets(readFileSync(new URL(name, FOLDER), "utf8"));
    const path = name.split("/")[1] ?? "";
    for (const format of gameConfigFormatsOf(path)) {
      const result = list(path, text, format);
      if (isGameSettingsIssue(result)) continue;
      for (let at = 0; at < result.settings.length; at += GAME_CONFIG_LIMITS.fieldsPerFile) {
        const fields = result.settings.slice(at, at + GAME_CONFIG_LIMITS.fieldsPerFile);
        const entry = GameServerTypedConfigSchema.safeParse({ path, format, fields });
        expect(entry.error?.issues ?? [], format).toEqual([]);
        expect(entry.data?.fields).toEqual(fields);
      }
      for (const { pointer, access } of result.settings) {
        if (access === "read-write" || format === "properties") continue;
        expect(gameConfigPointerIssue(pointer, format, "read-write"), pointer).toBeDefined();
      }
    }
  });
});
