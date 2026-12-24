/**
 * The grants of #565's formats (spec FR-8960 to FR-8964, FR-8966 and FR-8969): what each format
 * takes as a file and a pointer, and which names it refuses. `game-server.test.ts` covers feature
 * 089's first four formats and the plan's shape.
 */
import { describe, expect, it } from "vitest";
import {
  DeclaredAppSchema,
  GAME_CONFIG_CVARS_COMMANDS,
  type GameConfigFormat,
  GameServerAgentSchema,
  gameConfigPointerIssue,
  isSecretGameConfigKey,
  parseGameConfigXmlTokens,
  secretGameConfigName,
} from "./index";

/** One file each new format takes, in the shape a catalog game names it. */
const FILES: Partial<Record<GameConfigFormat, string>> = {
  json: "Configs/Network.eco",
  ini: "PalWorldSettings.ini",
  keyvalue: "SquadGame/ServerConfig/Server.cfg",
  cvars: "csgo/cfg/csgoserver.cfg",
  xml: "sdtdserver.xml",
  yaml: "spigot.yml",
  armacfg: "cfg/arma3server.server.cfg",
  sii: "server_config.sii",
  toml: "velocity.toml",
  lua: "config.lua",
  unturned: "Servers/a/Config.txt",
  miniyaml: "settings.yaml",
};

const int = (pointer: string, extra: Record<string, unknown> = {}) => ({
  pointer,
  type: "integer",
  min: 0,
  max: 100,
  ...extra,
});

/** Every issue of an agent granting `fields` of one file. */
function issues(
  format: GameConfigFormat,
  fields: readonly unknown[],
  path = FILES[format] ?? "",
): string[] {
  const parsed = GameServerAgentSchema.safeParse({
    enabled: true,
    allowedActions: ["status", "config-edit"],
    writableConfigs: [{ path, format, fields }],
  });
  return (parsed.error?.issues ?? []).map(
    (issue) => `${issue.path.join(".").replace("writableConfigs.0.", "")}: ${issue.message}`,
  );
}

describe("the files each format takes (FR-8960)", () => {
  it.each<[GameConfigFormat, readonly string[]]>([
    ["json", ["a.json", "Configs/Network.eco", "storage/starbound_server.config"]],
    ["cvars", ["server.cfg", "mods/bf1942/settings/serversettings.con"]],
    ["xml", ["sdtdserver.xml", "mods/deathmatch/mtaserver.conf"]],
    ["yaml", ["spigot.yml", "a.yaml", "config_gameplay.txt"]],
    ["armacfg", ["cfg/dayzserver.server.cfg"]],
    ["sii", ["server_config.sii", "pcserver.cfg"]],
    ["toml", ["velocity.toml"]],
    ["lua", ["config.lua", "cfg/server.cfg"]],
    ["unturned", ["Config.txt", "Servers/a/Config_NormalDifficulty.txt"]],
    ["miniyaml", ["settings.yaml"]],
  ])("takes a %s file at %j", (format, paths) => {
    for (const path of paths) expect(issues(format, [int("/a")], path), path).toEqual([]);
  });

  it.each<[GameConfigFormat, string, string]>([
    ["cvars", "autoexec.txt", ".cfg, .con for format: cvars"],
    ["xml", "a.cfg", ".xml, .conf for format: xml"],
    ["yaml", "a.json", ".yml, .yaml, .txt for format: yaml"],
    ["armacfg", "a.conf", ".cfg for format: armacfg"],
    ["sii", "a.ini", ".sii, .cfg for format: sii"],
    ["toml", "a.cfg", ".toml for format: toml"],
    ["lua", "a.txt", ".lua, .cfg for format: lua"],
    ["unturned", "Commands.dat", ".txt for format: unturned"],
    ["miniyaml", "a.yml", ".yaml for format: miniyaml"],
    ["json", "a.cfg", ".json, .eco, .config for format: json"],
  ])("refuses a %s file at %j, saying which it takes", (format, path, takes) => {
    expect(issues(format, [int("/a")], path)).toEqual([
      `path: must end in ${takes}; choose the format that fits the file, or another file`,
    ]);
  });

  it("keeps LinuxGSM's and the system's files refused in every format", () => {
    for (const [format, path] of [
      ["cvars", "lgsm/config-lgsm/csgoserver/common.cfg"],
      ["cvars", "secrets-csgoserver.cfg"],
      ["yaml", ".config.yml"],
      ["xml", "systemd/user/a.conf"],
      ["lua", "config-lgsm/a.lua"],
      ["xml", ".config/containers/a.conf"],
      ["xml", ".config/Containers/x/a.conf"],
      ["xml", ".config/user-tmpfiles.d/a.conf"],
      ["xml", ".config/pip.conf"],
    ] as const) {
      expect(issues(format, [int("/a")], path), path).toEqual([
        expect.stringContaining("remove this writableConfigs entry"),
      ]);
    }
  });

  it("takes a boolean's spellings in every format without its own true and false", () => {
    const flag = (pointer: string) => ({ pointer, type: "boolean", text: ["1", "0"] });
    for (const format of [
      "ini",
      "keyvalue",
      "cvars",
      "xml",
      "yaml",
      "armacfg",
      "sii",
      "unturned",
      "miniyaml",
    ] as const) {
      expect(issues(format, [flag("/a")]), format).toEqual([]);
    }
    for (const format of ["json", "toml", "lua"] as const) {
      expect(issues(format, [flag("/a")]), format).toEqual([
        "fields.0.text: is not for json, toml and lua files, which have their own true and false; remove text",
      ]);
    }
  });
});

describe("the shape of each format's pointer", () => {
  it.each<[GameConfigFormat, string]>([
    ["cvars", "/sv_lan"],
    ["cvars", "/game.serverName"],
    ["cvars", "/server.maxplayers"],
    ["xml", "/ServerSettings/property[@name=ServerMaxPlayerCount]/@value"],
    ["xml", "/serversettings/@maxplayers"],
    ["xml", "/config/maxplayers"],
    ["yaml", "/settings/save-user-cache-on-stop-only"],
    ["yaml", "/world-settings/default/view-distance"],
    ["armacfg", "/hostname"],
    ["armacfg", "/Missions/DayZ/template"],
    ["sii", "/server_config/lobby_name"],
    ["sii", "/name"],
    ["toml", "/motd"],
    ["toml", "/advanced/compression-threshold"],
    ["lua", "/Server/Name"],
    ["unturned", "/Version"],
    ["unturned", "/Browser/Desc_Hint"],
    ["miniyaml", "/Server/JoinChatDelay"],
    ["miniyaml", "/Player/Color Ramp"],
    ["ini", "/~1Script~1Pal.PalGameWorldSettings/OptionSettings/ServerName"],
  ])("takes the %s pointer %s", (format, pointer) => {
    expect(issues(format, [int(pointer)])).toEqual([]);
  });

  it.each<[GameConfigFormat, string, string]>([
    ["cvars", "/a/b", "must be /<setting> in a cvars file"],
    ["sii", "/a/b/c", "must be /<class>/<name> or /<name> in a sii file"],
    ["ini", "/a/b/c/d", "must be /<key>, /<section>/<key>, or /<section>/<key>/<member>"],
    ["yaml", "/a/b/c/d/e/f/g/h/i", "names 9 nested names, over the 8 a yaml pointer may name"],
    ["xml", "/a/b/c/d/e/f/g/h/i", "names 9 nested names, over the 8 a xml pointer may name"],
    ["lua", "/a/b/c/d/e/f/g/h/i", "names 9 nested names, over the 8 a lua pointer may name"],
    ["toml", "/a/b/c/d/e/f/g/h/i", "names 9 nested names, over the 8 a toml pointer may name"],
    ["armacfg", "/a/b/c/d/e/f/g/h/i", "names 9 nested names, over the 8 an armacfg pointer"],
    ["unturned", "/a/b/c/d/e/f/g/h/i", "names 9 nested names, over the 8 an unturned pointer"],
    ["miniyaml", "/a/b/c/d/e/f/g/h/i", "names 9 nested names, over the 8 a miniyaml pointer"],
    // Names a file of the format can't hold as one value.
    ["miniyaml", "/a:b", 'names "a:b", which isn\'t a name a miniyaml file can hold'],
    ["miniyaml", "/a#b", 'names "a#b", which isn\'t a name'],
    ["miniyaml", "/ a", 'names " a", which isn\'t a name'],
    ["cvars", "/a b", 'names "a b", which isn\'t a name a cvars file can hold'],
    ["cvars", "/a;quit", 'names "a;quit", which isn\'t a name'],
    ["cvars", "/~1~1a", 'names "//a", which isn\'t a name'],
    ["cvars", "/+map", 'names "+map", which isn\'t a name'],
    ["armacfg", "/motd[]", 'names "motd[]", an array, and a field names one value'],
    ["armacfg", "/a-b", 'names "a-b", which isn\'t a name'],
    ["sii", "/server_config/server_logon[0]", 'names "server_logon[0]", an array'],
    ["sii", "/a b", 'names "a b", which isn\'t a name'],
    ["lua", "/Server/a.b", 'names "a.b", which isn\'t a name'],
    ["ini", "/S/OptionSettings/a b", 'names "a b", which isn\'t a name'],
    ["ini", "/S/Opt=x/Name", 'names the key "Opt=x"'],
    ["ini", "/S/+List/Name", 'names "+List", whose leading + marks an Unreal list line'],
    ["yaml", "/a/<<", 'names "<<", a merge key'],
    ["keyvalue", "/~1~1ServerName", 'names "//ServerName", whose leading // makes the line a'],
    // XML.
    ["xml", "/@name", "must go from the root element to an attribute or an element's text"],
    ["xml", "/a/@b/c", "must go from the root element"],
    ["xml", "/a[1]/b", "must go from the root element"],
    ["xml", "/a[@b]/c", "must go from the root element"],
    ["xml", "/a[@b=c]d/@e", "must go from the root element"],
    ["xml", "/a[@b=]/@c", "must go from the root element"],
    ["xml", "/a/b[@name=x]/@name", "selects its element by @name, the attribute it names"],
  ])("refuses the %s pointer %s", (format, pointer, why) => {
    const found = issues(format, [int(pointer)]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(`fields.0.pointer: ${why}`);
    // Every refusal says what to do.
    if (!/must (be|go)/.test(why)) expect(found[0]).toMatch(/drop this field$/);
  });

  it("compares cvars, armacfg and sii names without letter case, and the others with it", () => {
    for (const format of ["cvars", "armacfg", "sii", "ini", "unturned"] as const) {
      expect(issues(format, [int("/Name"), int("/name")]), format).toEqual([
        "fields.1.pointer: repeats /Name; keep one field for it",
      ]);
    }
    for (const format of ["yaml", "toml", "lua", "xml"] as const) {
      expect(issues(format, [int("/Name"), int("/name")]), format).toEqual([]);
    }
  });

  it("refuses a packed value granted whole beside one of its members", () => {
    expect(
      issues("ini", [
        { pointer: "/S/OptionSettings", type: "string", maxLength: 64 },
        int("/s/optionsettings/ServerPlayerMaxNum"),
      ]),
    ).toEqual([expect.stringContaining("fields.1.pointer: overlaps /S/OptionSettings")]);
  });

  it("reads an XML pointer's steps", () => {
    expect(parseGameConfigXmlTokens(["a", "b[@k=x=y/z]", "@v"])).toEqual({
      steps: [{ element: "a" }, { element: "b", where: { attribute: "k", value: "x=y/z" } }],
      attribute: "v",
    });
    expect(parseGameConfigXmlTokens(["a"])).toEqual({ steps: [{ element: "a" }] });
    expect(parseGameConfigXmlTokens([])).toBeUndefined();
  });
});

describe("the names no format grants", () => {
  it.each<[GameConfigFormat, string, string]>([
    ["cvars", "/rcon_password", "rcon_password"],
    ["cvars", "/sv_licenseKey", "sv_licenseKey"],
    ["ini", "/S/OptionSettings/AdminPassword", "AdminPassword"],
    ["ini", "/S/AdminPassword/ServerName", "AdminPassword"],
    ["xml", "/ServerSettings/property[@name=ServerPassword]/@value", "ServerPassword"],
    ["xml", "/ServerSettings/property[@name=ServerPassword]/@other", "ServerPassword"],
    ["xml", "/serversettings/@password", "password"],
    ["xml", "/config/serverpassword", "serverpassword"],
    ["xml", "/secrets/a/@b", "secrets"],
    ["xml", "/a[@password=x]/@b", "password"],
    ["yaml", "/settings/velocity-support/secret", "secret"],
    ["armacfg", "/passwordAdmin", "passwordAdmin"],
    ["sii", "/server_config/server_logon_token", "server_logon_token"],
    ["toml", "/forwarding-secret-file", "forwarding-secret-file"],
    ["lua", "/Server/Password", "Password"],
  ])("refuses the secret-shaped name in the %s pointer %s", (format, pointer, name) => {
    for (const access of ["read", "read-write"]) {
      const field = { pointer, type: "string", maxLength: 64, access };
      expect(issues(format, [field])).toEqual([
        `fields.0.pointer: names "${name}", which looks like a secret or credential, so not even access: read may grant it (ADR 0043 D6); drop this field`,
      ]);
    }
    expect(secretGameConfigName(pointer.slice(1).split("/"), format)).toBe(name);
  });

  it("finds a secret-shaped name in an XML step that isn't well formed", () => {
    expect(secretGameConfigName(["a", "b[@name=ServerPassword"], "xml")).toBeDefined();
  });

  it.each<[GameConfigFormat, string, string]>([
    ["cvars", "/net_port", "PORT"],
    ["cvars", "/server.ip", "IP"],
    ["ini", "/S/OptionSettings/PublicPort", "PORT"],
    ["xml", "/ServerSettings/property[@name=ServerPort]/@value", "PORT"],
    ["xml", "/ServerSettings/property[@name=UserDataFolder]/@value", "FOLDER"],
    ["xml", "/config/serverport", "SERVERPORT"],
    ["xml", "/config/a/@httpport", "HTTPPORT"],
    ["armacfg", "/steamQueryPort", "QUERY"],
    ["toml", "/bind", "BIND"],
  ])("grants the %s field %s only for reading", (format, pointer, part) => {
    expect(issues(format, [int(pointer, { access: "read" })])).toEqual([]);
    expect(issues(format, [int(pointer)])).toEqual([
      expect.stringMatching(new RegExp(`whose ${part} marks a port.*set access: read, or drop`)),
    ]);
  });

  it.each<[GameConfigFormat, string, string]>([
    ["cvars", "/servercfgfile", "SERVERCFGFILE"],
    ["cvars", "/lservercfgfile", "LSERVERCFGFILE"],
    ["cvars", "/mapchangecfgfile", "MAPCHANGECFGFILE"],
    ["cvars", "/motdfile", "MOTDFILE"],
    ["cvars", "/mapcyclefile", "MAPCYCLEFILE"],
    ["cvars", "/con_logfile", "LOGFILE"],
  ])("grants the %s setting %s, a file's name, only for reading", (format, pointer, part) => {
    expect(issues(format, [int(pointer, { access: "read" })])).toEqual([]);
    expect(issues(format, [int(pointer)])).toEqual([
      expect.stringMatching(new RegExp(`whose ${part} marks a port.*set access: read, or drop`)),
    ]);
    expect(issues("ini", [int("/S/PlayerProfile"), int("/S/userprofile")])).toEqual([]);
  });

  it.each([
    ...["onUserConnected", "onUserDisconnected", "onUserKicked", "doubleIdDetected"],
    ...["onHackedData", "onUnsignedData", "onDifferentData", "regularCheck", "REGULARCHECK"],
    ...["onPlayerJoinAttempt", "OnAutoSelectRole", "OnPlayerSelectRole", "onuserconnected"],
    ...["onSomethingNew", "Onfoo", "ONfoo", "oNfoo", "OnFoo"],
  ])("grants the armacfg event handler %s, which holds code, only for reading", (name) => {
    expect(issues("armacfg", [int(`/${name}`, { access: "read" })])).toEqual([]);
    expect(issues("armacfg", [int(`/${name}`)])).toEqual([
      expect.stringMatching(/which holds code the game server runs.*set access: read, or drop/),
    ]);
    expect(issues("armacfg", [int("/online"), int("/onlineMode"), int("/onesync")])).toEqual([]);
  });

  it("checks only an XML field's last element for a port's or a location's name", () => {
    expect(issues("xml", [int("/path/port/maxplayers/@value")])).toEqual([]);
  });

  it("checks a megabyte of any letters quickly", () => {
    for (const unit of ["A", "Aa", "aA", "AAAa"]) {
      const name = unit.repeat(Math.floor(2 ** 20 / unit.length));
      const start = performance.now();
      expect(isSecretGameConfigKey(name), unit).toBe(false);
      expect(issues("json", [int(`/${name}`)]), unit).not.toEqual([]);
      expect(performance.now() - start, unit).toBeLessThan(5000);
    }
  });

  it("refuses every console command as a cvars setting, in any letter case", () => {
    for (const name of [
      ...["exec", "alias", "bind", "map", "say", "kick"],
      "SV_SetSteamAccount",
      ...["server.writecfg", "removeallids", "tv_record", "sm_cvar", "bot_kick", "oxide.grant"],
    ]) {
      expect(GAME_CONFIG_CVARS_COMMANDS.has(name.toLowerCase()), name).toBe(true);
    }
    for (const name of [
      ...GAME_CONFIG_CVARS_COMMANDS,
      "EXEC",
      "ChangeLevel",
      "global.ownerid",
      "Global.Exec",
    ]) {
      expect(gameConfigPointerIssue(`/${name}`, "cvars", "read"), name).toMatch(
        /runs as a console command or which holds a credential, so it can't be granted; drop this/,
      );
    }
    for (const name of GAME_CONFIG_CVARS_COMMANDS) expect(name).toBe(name.toLowerCase());
    // Only there: another format's `map` is a value.
    expect(gameConfigPointerIssue("/map", "yaml", "read-write")).toBeUndefined();
  });
});

describe("the harmless Session names (FR-8966)", () => {
  it.each([
    "SessionName",
    "SessionSettings",
    "GameSession",
    "/Script/Engine.GameSession",
    "ShooterGame.SessionSettings",
  ])("doesn't take %j as secret-shaped", (name) => {
    expect(isSecretGameConfigKey(name)).toBe(false);
  });

  it.each([
    "Session",
    "SessionId",
    "SessionKey",
    "SessionToken",
    "SessionNames",
    "sessionName",
    "session_name",
    "MySessionName",
    "GameSessionId",
    "Engine.GameSessionKey",
    "/Script/Engine.GameSessionKey",
    "GameSession.Id",
    "Secret.GameSession",
    "Session.GameSession",
    "Session-SessionName",
    "/Script/Session",
  ])("still takes %j as secret-shaped", (name) => {
    expect(isSecretGameConfigKey(name)).toBe(true);
  });

  // A game names its own section after itself, and only a section: no key or member may.
  it.each([
    "GameSession",
    "/Script/Mordhau.MordhauGameSession",
    "/Script/Engine.GameSession",
    "TIGameSession",
    "/Script/FactoryGame.FGSaveSession",
    "SaveSession",
    "SessionSettings",
  ])("grants a setting in a section named %j", (section) => {
    const at = `/${section.replaceAll("/", "~1")}`;
    for (const access of ["read", "read-write"] as const) {
      expect(gameConfigPointerIssue(`${at}/MaxSlots`, "ini", access)).toBeUndefined();
      expect(gameConfigPointerIssue(`${at}/Packed/MaxSlots`, "ini", access)).toBeUndefined();
    }
    for (const key of [
      ...[
        "ServerPassword",
        "AdminPassword",
        "SessionId",
        "Session",
        "MyGameSession",
        "FGSaveSession",
      ],
      ...["Packed/ServerPassword", "Packed/MyGameSession", "MyGameSession/Slots"],
    ]) {
      expect(gameConfigPointerIssue(`${at}/${key}`, "ini", "read"), key).toMatch(/looks like/);
    }
  });

  it.each([
    "SecretGameSession",
    "AuthGameSession",
    "ServerPWGameSession",
    "SessionGameSession",
    "SessionNameGameSession",
    "Session.MyGameSession",
    "/Script/Token.MyGameSession",
    ...["SecretSaveSession", "AuthSaveSession", "Session.MySaveSession", "MySaveSessionId"],
    ...["MySaveSessions", "MySaveSession.Key", "MysaveSession", "MySavedSession"],
    "MyGameSessionId",
    "MyGameSessionKey",
    "MyGameSessions",
    "MyGameSession.Id",
    "MygameSession",
    "my_game_session",
    "MySessionName",
    "MySessionSettings",
  ])("still refuses a section named %j", (section) => {
    const pointer = `/${section.replaceAll("/", "~1")}/MaxSlots`;
    expect(gameConfigPointerIssue(pointer, "ini", "read")).toMatch(/looks like a secret/);
  });

  it("allows a game's own GameSession name nowhere but in an ini section", () => {
    expect(isSecretGameConfigKey("MordhauGameSession")).toBe(true);
    expect(isSecretGameConfigKey("FGSaveSession")).toBe(true);
    expect(gameConfigPointerIssue("/FGSaveSession/Slots", "json", "read")).toMatch(/looks like/);
    expect(gameConfigPointerIssue("/MordhauGameSession", "ini", "read")).toMatch(/looks like/);
    for (const format of [
      "json",
      "yaml",
      "toml",
      "lua",
      "armacfg",
      "sii",
      "xml",
      "unturned",
      "miniyaml",
    ] as const) {
      const issue = gameConfigPointerIssue("/MordhauGameSession/Slots", format, "read");
      expect(issue, format).toMatch(/looks like/);
    }
  });

  it("grants ARK's server name and player limit", () => {
    const ark = "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini";
    const name = { pointer: "/SessionSettings/SessionName", type: "string", maxLength: 64 };
    expect(issues("ini", [name, int("/~1Script~1Engine.GameSession/MaxPlayers")], ark)).toEqual([]);
  });
});

it("takes the new formats in a declared native game's writableConfigs", () => {
  const parsed = DeclaredAppSchema.safeParse({
    schemaVersion: 1,
    game: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "csgoserver" },
      writableConfigs: [
        { path: "csgo/cfg/csgoserver.cfg", format: "cvars", fields: [int("/mp_timelimit")] },
      ],
    },
  });
  expect(parsed.error?.issues ?? []).toEqual([]);
});

it("keeps a linuxgsm port's target to feature 094's formats and to a key of its own", () => {
  const ported = (target: unknown) =>
    DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      game: {
        runtime: "linuxgsm",
        linuxgsm: {
          serverScript: "pwserver",
          ports: [{ name: "game", protocol: "udp", default: 8211, set: [target] }],
        },
      },
    }).error?.issues.map((issue) => issue.message) ?? [];
  expect(ported({ file: "a.cfg", format: "cvars", pointer: "/net_port" })).toEqual([
    expect.stringContaining("format must be json (.json, .eco, .config), ini"),
  ]);
  expect(ported({ file: "a.ini", format: "ini", pointer: "/S/OptionSettings/PublicPort" })).toEqual(
    [expect.stringContaining("OpsCrew doesn't write a port inside a packed value")],
  );
  expect(ported({ file: "a.ini", format: "ini", pointer: "/S/Port" })).toEqual([]);
});
