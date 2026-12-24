/**
 * One exact file in the game user's home (spec FR-8965, plan.md D13): `root: home` on a typed entry
 * of a native game.
 */
import { describe, expect, it } from "vitest";
import { DeclaredAppSchema } from "./declared";
import {
  GameServerSchema,
  GameServerWritableConfigSchema,
  gameServerWritableConfigPathIssue,
} from "./game-server";

const FIELD = { pointer: "/MaxPlayers", type: "integer", min: 1, max: 64 } as const;
const ZOMBOID = { root: "home", path: "Zomboid/Server/pzserver.ini", format: "ini" } as const;

const entryIssues = (entry: object) =>
  GameServerWritableConfigSchema.safeParse({ fields: [FIELD], ...entry }).error?.issues.map(
    ({ message }) => message,
  ) ?? [];

/** A game server's issues with `writableConfigs`, native unless `docker`. */
function serverIssues(writableConfigs: object[], docker = false, linuxgsm: object = {}) {
  const parsed = GameServerSchema.safeParse({
    ...(docker
      ? { runtime: "docker" }
      : { runtime: "linuxgsm", linuxgsm: { serverScript: "pzserver", ...linuxgsm } }),
    agent: {
      enabled: true,
      console: "linuxgsm",
      allowedActions: ["status", "config-edit"],
      writableConfigs,
    },
  });
  return parsed.error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`) ?? [];
}

describe("root: home", () => {
  it.each([
    "Zomboid/Server/pzserver.ini",
    "server.ini",
    ".local/share/Euro Truck Simulator 2/server_config.ini",
    ".local/share/7DaysToDie/serverconfig.ini",
    ".config/unity3d/IronGate/Valheim/prefs.ini",
    ".config/game.ini",
    ".klei/DoNotStarveTogether/Cluster_1/cluster.ini",
    "Steam/logs/x.ini",
    "Zomboid/log/x.ini",
    "Zomboid/serverfiles/x.ini",
    "logs/x.ini",
  ])("grants %s", (path) => {
    expect(entryIssues({ ...ZOMBOID, path })).toEqual([]);
    expect(serverIssues([{ ...ZOMBOID, path, fields: [FIELD] }])).toEqual([]);
  });

  it.each([
    // Into the game's data, LinuxGSM's folders, logs, backups and OpsCrew's own.
    ["serverfiles/server.ini", /write "server\.ini" without root/],
    ["ServerFiles/server.ini", /serverfiles/i],
    ["lgsm/config-lgsm/pzserver/common.cfg", /LinuxGSM/],
    ["config-lgsm/pzserver/pzserver.cfg", /LinuxGSM/],
    ["log/server.ini", /`log`/],
    ["backups/server.ini", /`backups`/],
    ["game-backups/worlds/server.ini", /`game-backups`/],
    ["opscrew/x.ini", /opscrew/],
    ["opscrew-notes/x.ini", /opscrew/],
    [".opscrew-config-recovery/x.ini", /opscrew/],
    [".opscrew-rcon/x.ini", /opscrew/],
    // Dotted folders and files.
    [".bashrc.ini", /dot|`\.`/],
    [".ssh/config.ini", /\.ssh/],
    [".tmux/x.conf", /`\.tmux`/],
    [".local/x.ini", /`\.local`/],
    [".local/state/x.ini", /`\.local`/],
    [".local/share", /./],
    [".cache/x.ini", /`\.cache`/],
    [".CONFIG/x.ini", /`\.CONFIG`/],
    ["Zomboid/.hidden/x.ini", /`\.hidden`/],
    [".steam/x.ini", /`\.steam`/],
    // What .config holds for the system.
    [".config/systemd/user/x.conf", /systemd/],
    [".config/environment.d/x.conf", /environment\.d/],
    [".config/tmux/tmux.conf", /tmux/],
    [".config/autostart/x.ini", /autostart/],
    [".config/AutoStart/x.ini", /autostart/i],
    [".config/pip/pip.conf", /pip/],
    [".local/share/systemd/user/x.conf", /systemd/],
    // Everything a data path refuses.
    ["/srv/gamesrv/pz/Zomboid/x.ini", /relative/],
    ["../other/x.ini", /\.\./],
    ["Zomboid/../../x.ini", /\.\./],
    ["Zomboid//x.ini", /empty/],
    ["./x.ini", /`\.`/],
    ["Zomboid\\x.ini", /slashes/],
    ["C:/x.ini", /drive/],
    ["Zomboid/$HOME/x.ini", /characters/],
    ["Zomboid/a\tb/x.ini", /characters/],
    ["Zomboid/x\n.ini", /line breaks/],
    ["secrets/x.ini", /secrets/],
    ["Zomboid/secrets.ini", /secrets/],
    ["Zomboid/secrets-pz.cfg", /secrets/],
    ["Zomboid/.x.ini", /`\.x\.ini`|\.x/],
    ["Zomboid/id_rsa.ini", /id_rsa/],
    ["Zomboid/server.key", /key/],
    // Single spaces belong to folders' names, and only inside them.
    ["Euro Truck  Simulator 2/x.ini", /space/],
    [" Zomboid/x.ini", /space/],
    ["Zomboid /x.ini", /space/],
    ["Zomboid/my server.ini", /space/],
    ["Zomboid/server.xml", /\.ini/],
  ] as const)("refuses %j, saying why", (path, why) => {
    const found = entryIssues({ ...ZOMBOID, path });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(why);
    expect(gameServerWritableConfigPathIssue(path, "ini", "home")).toBeDefined();
  });

  it("leaves a data path's rules as they were, with root: data or none", () => {
    for (const root of [undefined, "data"] as const) {
      const own = root === undefined ? {} : { root };
      const entry = { path: "a.ini", format: "ini", ...own };
      expect(entryIssues(entry)).toEqual([]);
      expect(entryIssues({ ...entry, path: "My Game/a.ini" })).toEqual([
        expect.stringContaining("spaces are forbidden"),
      ]);
      expect(entryIssues({ ...entry, path: "backups/a.ini" })).toEqual([]);
      const parsed = GameServerWritableConfigSchema.parse({ ...entry, fields: [FIELD] });
      expect(Object.hasOwn(parsed, "root")).toBe(root !== undefined);
    }
    expect(entryIssues({ ...ZOMBOID, root: "etc" })).toEqual([
      expect.stringMatching(/root must be data .* or home/),
    ]);
  });

  it("is for native typed entries alone", () => {
    const entry = { ...ZOMBOID, fields: [FIELD] };
    expect(serverIssues([entry], true)).toEqual([
      expect.stringMatching(/^agent\.writableConfigs\.0\.root: .*bare-metal LinuxGSM/),
    ]);
    expect(serverIssues([{ ...entry, root: "data" }], true)).toEqual([
      expect.stringMatching(/^agent\.writableConfigs\.0\.root: /),
    ]);
    const legacy = { root: "home", path: "Zomboid/x.ini", allowedKeys: ["MaxPlayers"] };
    expect(serverIssues([legacy])).not.toEqual([]);
  });

  it("counts one path in both folders as two files, and once in each", () => {
    const data = { path: "server.ini", format: "ini", fields: [FIELD] };
    const home = { ...data, root: "home" };
    expect(serverIssues([data, home])).toEqual([]);
    expect(serverIssues([home, home])).toEqual([expect.stringContaining('repeats "server.ini"')]);
    expect(serverIssues([data, { ...data, root: "data" }])).toEqual([
      expect.stringContaining('repeats "server.ini"'),
    ]);
  });

  it("isn't the file a linuxgsm port writes, which is under serverfiles", () => {
    const ports = [
      {
        name: "game",
        protocol: "udp",
        default: 16261,
        set: [{ file: "server.ini", format: "ini", pointer: "/DefaultPort" }],
      },
    ];
    const field = { pointer: "/DefaultPort", type: "integer", min: 1, max: 9, access: "read" };
    const grant = { path: "server.ini", format: "ini", fields: [field] };
    expect(serverIssues([grant], false, { ports })).toEqual([
      expect.stringContaining("the agent never changes a port"),
    ]);
    expect(serverIssues([{ ...grant, root: "home" }], false, { ports })).toEqual([]);
  });

  it("declares in opscrew/declared.yaml, with one message for a path into serverfiles", () => {
    const declared = (path: string) =>
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "pzserver" },
          writableConfigs: [{ ...ZOMBOID, path, fields: [FIELD] }],
        },
      }).error?.issues.map(({ message }) => message) ?? [];
    expect(declared(ZOMBOID.path)).toEqual([]);
    expect(declared("serverfiles/server.ini")).toEqual([
      expect.stringContaining('write "server.ini" without root'),
    ]);
  });
});
