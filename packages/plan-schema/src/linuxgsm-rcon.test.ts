import { describe, expect, it } from "vitest";
import {
  DeclaredAppSchema,
  DeployPlanSchema,
  LINUXGSM_RCON_FORMATS,
  LINUXGSM_RCON_GAMES,
  LINUXGSM_RCON_PROTOCOLS,
  LINUXGSM_SERVER_SCRIPT_RE,
  linuxGsmPortSpecs,
  linuxGsmRconGame,
  linuxGsmRconPort,
  linuxGsmRconReachable,
  linuxGsmRconRefusal,
  linuxGsmRconToken,
  linuxGsmRconTransport,
} from "./index";

/** RCON on bare metal (#600, #601): the table of games and the plan's rules around it. */

const entries = Object.entries(LINUXGSM_RCON_GAMES);

function gameIssues(
  script: string,
  o: {
    port?: number;
    rcon?: object;
    agent?: object;
    linuxgsm?: object;
    publicPorts?: object[];
  } = {},
): string[] {
  const own = linuxGsmRconGame(script);
  const parsed = DeployPlanSchema.safeParse({
    schemaVersion: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    app: {
      name: "bot",
      env: [],
      healthCheck: { kind: "process" },
      publicPorts: o.publicPorts ?? [
        { port: 27015, protocol: "udp" },
        ...(own?.protocol === "satisfactory" ? [{ port: 27015, protocol: "tcp" }] : []),
      ],
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx32",
      backups: false,
    },
    dns: { provider: "none", proxied: false, www: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { wafCustomRules: false, httpAllowedFrom: "any" },
    deploy: { strategy: "recreate" },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-25T00:00:00.000Z",
    },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: script, ...o.linuxgsm },
      agent: {
        enabled: true,
        allowedActions: ["status", "console-command"],
        console: "rcon",
        rcon: {
          port: o.port ?? (own?.port === "own" ? 25575 : 27015),
          passwordVar: "RCON_PASSWORD",
          ...(own === undefined || own.protocol === "source" ? {} : { protocol: own.protocol }),
          ...o.rcon,
        },
        ...o.agent,
      },
    },
  });
  return (parsed.error?.issues ?? []).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("LINUXGSM_RCON_GAMES", () => {
  it.each(entries)("%s: a well-formed entry the plan accepts", (script, game) => {
    expect(script).toMatch(LINUXGSM_SERVER_SCRIPT_RE);
    expect(game.checkedLive).toBe(false);
    expect(game.evidence).toMatch(/^[A-Z].{30,}\.$/);
    // A console with a token the game makes has nothing to write.
    expect(game.writes.filter((write) => write.password !== undefined)).toHaveLength(
      game.token ? 0 : 1,
    );
    // RCON of its own port has a setting for it, and one at the game's port has none.
    expect(game.writes.some((write) => write.port !== undefined)).toBe(game.port === "own");
    for (const write of game.writes) {
      expect(LINUXGSM_RCON_FORMATS).toContain(write.format);
      expect(write.file).toMatch(/^(?!.*(?:^|\/)\.)[A-Za-z0-9._/-]+$/);
      // Outside the game's own data only Zomboid's settings and LinuxGSM's secrets file.
      if (write.root === "home") {
        expect([
          "Zomboid/Server/pzserver.ini",
          `lgsm/config-lgsm/${script}/secrets-${script}.cfg`,
        ]).toContain(write.file);
      }
    }
    expect(gameIssues(script)).toEqual([]);
  });

  it("lists the games by what the owner must know", () => {
    const having = (
      key: "adminPassword" | "startParameter" | "deprecated" | "token" | "logsPassword" | "zeroId",
    ) => entries.flatMap(([script, game]) => (game[key] ? [script] : []));
    const byProtocol = (protocol: string) =>
      entries.flatMap(([script, game]) => (game.protocol === protocol ? [script] : []));
    expect(having("adminPassword")).toEqual(["arkserver", "pwserver"]);
    expect(having("startParameter")).toEqual(["fctrserver", "inssserver", "rustserver"]);
    expect(having("token")).toEqual(["sfserver"]);
    expect(having("logsPassword")).toEqual(byProtocol("goldsrc"));
    expect(having("deprecated")).toEqual(["pwserver"]);
    expect(having("zeroId")).toEqual(["ceserver", "pwserver", "hzserver"]);
    expect(byProtocol("bercon")).toEqual(["arma3server", "dayzserver"]);
  });

  it("answers on a public port only for the games approved by name (#601)", () => {
    const open = entries.flatMap(([script, game]) => (game.port === "public" ? [script] : []));
    expect(open.toSorted()).toEqual(
      [
        // GoldSrc, 17.
        "ahlserver bbserver bdserver csserver csczserver cswonserver dmcserver dodserver hldmserver",
        "hlwonserver nsserver opforserver ricochetserver svenserver tfcserver tsserver vsserver",
        // Quake's family, 15, and FiveM.
        "q2server q3server qwserver etlserver wetserver rtcwserver jk2server jk3server sof2server",
        "wfserver fivemserver xntserver codserver coduoserver cod2server codwawserver",
        "sfserver",
      ]
        .join(" ")
        .split(" ")
        .toSorted(),
    );
    for (const script of open) {
      const game = linuxGsmRconGame(script);
      // A password somebody set themselves stays.
      expect(game?.token ?? game?.keepPassword, script).toBe(true);
      expect(LINUXGSM_RCON_PROTOCOLS).toContain(game?.protocol);
    }
  });

  it("knows a game that takes its password on the public port as well (#637)", () => {
    const also = entries.flatMap(([script, game]) => (game.alsoPublic ? [script] : []));
    expect(also).toEqual(["cod4server"]);
    // The agent still uses the private TCP port.
    expect(linuxGsmRconGame("cod4server")).toMatchObject({ port: "game", protocol: "source" });
    for (const [script, game] of entries) {
      const reachable = game.port === "public" || script === "cod4server";
      expect(linuxGsmRconReachable(game), script).toBe(reachable);
    }
    expect(linuxGsmRconReachable(undefined)).toBe(false);
  });

  it("names its transport, and only its own scripts", () => {
    expect(linuxGsmRconTransport({ protocol: "source" })).toBe("tcp");
    expect(linuxGsmRconTransport({ protocol: "bercon" })).toBe("udp");
    expect(LINUXGSM_RCON_PROTOCOLS.map((protocol) => linuxGsmRconTransport({ protocol }))).toEqual([
      "udp",
      "udp",
      "udp",
      "udp",
      "udp",
      "tcp",
      "tcp",
      "tcp",
    ]);
    expect(linuxGsmRconGame("constructor")).toBeUndefined();
    expect(linuxGsmRconGame(undefined)).toBeUndefined();
  });
});

describe("console: rcon on bare metal in the plan", () => {
  it("says why a game is left out", () => {
    for (const [script, reason] of [
      ["sampserver", "a protocol of its own"],
      ["qlserver", "ZeroMQ"],
      ["kfserver", "a web page"],
      ["mohaaserver", "no source confirms"],
      ["armarserver", "rcon.dialect: arma-reforger"],
      ["vhserver", "it has no remote console"],
      ["ckserver", "OpsCrew has no confirmed RCON settings for it"],
    ] as const) {
      expect(linuxGsmRconRefusal(script)).toContain(reason);
      expect(gameIssues(script)).toEqual([
        `gameServer.console: cannot be "rcon" with runtime: "linuxgsm" and linuxgsm.serverScript: ${script}: ${linuxGsmRconRefusal(script)}. Set console to "linuxgsm", which sends console commands through the game's tmux session (or use runtime: "docker" to reach the game over RCON)`,
      ]);
    }
  });

  it("refuses another protocol and any dialect", () => {
    expect(gameIssues("cssserver", { rcon: { protocol: "bercon" } })).toEqual([
      "gameServer.agent.rcon.protocol: is bercon, but cssserver speaks source; set protocol: source",
    ]);
    expect(gameIssues("dayzserver", { rcon: { protocol: undefined } })).toEqual([
      "gameServer.agent.rcon.protocol: is left out, which means source, but dayzserver speaks bercon; set protocol: bercon",
    ]);
    expect(
      gameIssues("dayzserver", { rcon: { protocol: "bercon", dialect: "arma-reforger" } }),
    ).toEqual([
      "gameServer.agent.rcon.dialect: is arma-reforger, which isn't dayzserver's; remove dialect: console: rcon needs none",
    ]);
  });

  it("keeps RCON without console: rcon for dialects", () => {
    expect(gameIssues("cssserver", { agent: { console: "linuxgsm" } })[0]).toContain(
      "is only for console: rcon",
    );
  });

  it("refuses RCON's number among the public ports of its transport, and only there", () => {
    const [issue] = gameIssues("cssserver", {
      publicPorts: [
        { port: 27015, protocol: "udp" },
        { port: 27015, protocol: "tcp" },
      ],
    });
    expect(issue).toBe(
      "app.publicPorts.1: is 27015/tcp, where cssserver's RCON answers: a public port would let anyone on the internet try its password. Remove it: players need only 27015/udp",
    );
    expect(
      gameIssues("dayzserver", { port: 2305, publicPorts: [{ port: 2305, protocol: "udp" }] })[0],
    ).toContain("give RCON another port in gameServer.agent.rcon.port");
    expect(gameIssues("mcserver", { publicPorts: [{ port: 25575, protocol: "udp" }] })).toEqual([]);
  });

  it("refuses a public port where a Source game may answer RCON, whatever rcon.port says", () => {
    const udp = [
      { port: 27020, protocol: "udp" },
      { port: 27015, protocol: "udp" },
    ];
    const publicPorts = [...udp, { port: 27015, protocol: "tcp" }];
    expect(gameIssues("cssserver", { port: 27020, publicPorts })).toEqual([
      "app.publicPorts.2: is 27015/tcp, and 27015/udp is public too: cssserver's RCON answers on tcp at the game's own port, so if players connect to 27015, anyone on the internet could try its password. Remove it: players need only 27015/udp",
    ]);
    // A TCP port with a number of its own can't be the game's, and other games' RCON is elsewhere.
    expect(
      gameIssues("cssserver", {
        port: 27020,
        publicPorts: [...udp, { port: 8080, protocol: "tcp" }],
      }),
    ).toEqual([]);
    expect(gameIssues("mcserver", { publicPorts })).toEqual([]);
  });

  it("needs a Source game's own port", () => {
    expect(gameIssues("cssserver", { port: 27016 })).toEqual([
      "gameServer.agent.rcon.port: is 27016, but cssserver's RCON answers on tcp at the game's own port, which is a public udp port; set it to 27015",
    ]);
  });

  it("needs the port players use for a console that answers there (#601)", () => {
    for (const [script, transport] of [
      ["csserver", "udp"],
      ["sfserver", "tcp"],
    ] as const) {
      const publicPorts = [
        { port: 27015, protocol: transport },
        { port: 27020, protocol: transport === "tcp" ? "udp" : "tcp" },
      ];
      expect(gameIssues(script, { publicPorts })).toEqual([]);
      expect(gameIssues(script, { publicPorts, port: 27020 })).toEqual([
        `gameServer.agent.rcon.port: is 27020, but ${script}'s console answers on ${transport} at the game's own public port; set it to 27015, the one players connect to`,
      ]);
    }
    // Rust's and 7 Days to Die's stay private.
    for (const script of ["rustserver", "sdtdserver"]) {
      expect(
        gameIssues(script, { port: 8081, publicPorts: [{ port: 8081, protocol: "tcp" }] })[0],
      ).toContain("a public port would let anyone on the internet try its password");
    }
  });

  it("finds that port among linuxgsm.ports, moved with the others (#601)", () => {
    const game = { name: "game", protocol: "udp", default: 27015, set: [{ lgsm: "port" }] };
    const at = (ports: object[], port = 27025) => ({
      linuxgsm: { ports, portOffset: 10 },
      port,
      publicPorts: [{ port: 27025, protocol: "udp" }],
    });
    expect(gameIssues("csserver", at([game]))).toEqual([]);
    expect(gameIssues("csserver", at([game], 27015))).toContain(
      "gameServer.agent.rcon.port: is 27015, but csserver's console answers on udp at the game's own public port; set it to 27025, the one players connect to",
    );
  });

  it("keeps these protocols to bare metal (#601)", () => {
    expect(
      gameIssues("cssserver", {
        agent: { console: "linuxgsm" },
        rcon: { protocol: "goldsrc" },
      }).join("\n"),
    ).toContain("is goldsrc, which only some games on bare metal speak");
    expect(gameIssues("cssserver", { rcon: { protocol: "goldsrc" } })).toEqual([
      "gameServer.agent.rcon.protocol: is goldsrc, but cssserver speaks source; set protocol: source",
    ]);
  });

  it("wants RCON's private port in linuxgsm.ports, moved with the others", () => {
    const game = { name: "game", protocol: "udp", default: 27015, set: [{ lgsm: "port" }] };
    const rcon = { name: "rcon", protocol: "tcp", default: 27015, public: false, set: "derived" };
    const at = (ports: object[], portOffset: number) => ({
      linuxgsm: { ports, portOffset },
      port: 27015 + portOffset,
      publicPorts: [{ port: 27015 + portOffset, protocol: "udp" }],
    });
    expect(gameIssues("cssserver", at([game, rcon], 10))).toEqual([]);
    expect(gameIssues("cssserver", at([game], 10))).toEqual([
      "gameServer.agent.rcon.port: is 27025, and cssserver's RCON answers there on tcp, which linuxgsm.ports doesn't list; add { name: rcon, protocol: tcp, default: 27015, public: false, set: derived }",
    ]);
    // A port of its own is the agent's to write, never LinuxGSM's setting too.
    const [issue] = gameIssues("fctrserver", {
      port: 27015,
      publicPorts: [{ port: 34197, protocol: "udp" }],
      linuxgsm: {
        ports: [
          { ...game, default: 34197 },
          { ...rcon, set: [{ lgsm: "rconport" }] },
        ],
      },
    });
    expect(issue).toContain("set: agent");
  });

  it("refuses a grant on any setting OpsCrew writes for RCON, typed or not, read or write", () => {
    const grant = (entry: object) => ({
      agent: { allowedActions: ["console-command", "config-edit"], writableConfigs: [entry] },
    });
    const field = (pointer: string) => ({
      pointer,
      type: "integer",
      min: 1,
      max: 65535,
      access: "read",
    });
    const file = "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini";
    expect(
      gameIssues(
        "arkserver",
        grant({
          path: file,
          format: "ini",
          fields: [field("/ServerSettings/RCONPort"), field("/ServerSettings/MaxPlayers")],
        }),
      ),
    ).toEqual([
      `gameServer.agent.writableConfigs.0.fields.0.pointer: names /ServerSettings/RCONPort of ${file}, a setting of the game's RCON, which only OpsCrew writes with console: rcon and nobody reads or changes through config-edit; remove this field`,
    ]);
    expect(
      gameIssues("mcserver", grant({ path: "server.properties", allowedKeys: ["enable-rcon"] })),
    ).toHaveLength(1);
    expect(
      gameIssues(
        "pzserver",
        grant({
          root: "home",
          path: "Zomboid/Server/pzserver.ini",
          format: "ini",
          fields: [field("/RCONPort")],
        }),
      ),
    ).toHaveLength(1);
    // Palworld's packed value whole would hold the password.
    expect(
      gameIssues(
        "pwserver",
        grant({
          path: "Pal/Saved/Config/LinuxServer/PalWorldSettings.ini",
          format: "ini",
          fields: [
            {
              pointer: "/~1Script~1Pal.PalGameWorldSettings/OptionSettings",
              type: "string",
              maxLength: 4096,
              access: "read",
            },
          ],
        }),
      ).join("\n"),
    ).toContain("a setting of the game's RCON");
    expect(
      gameIssues("mcserver", grant({ path: "server.properties", allowedKeys: ["motd"] })),
    ).toEqual([]);
    // Every setting of 7 Days to Die is an attribute with the same name.
    const property = (name: string) => ({
      ...field(`/ServerSettings/property[@name=${name}]/@value`),
    });
    const xml = (name: string) =>
      grant({ path: "sdtdserver.xml", format: "xml", fields: [property(name)] });
    expect(gameIssues("sdtdserver", xml("ServerMaxPlayerCount"))).toEqual([]);
    expect(gameIssues("sdtdserver", xml("TelnetPort")).join("\n")).toContain(
      "a setting of the game's RCON",
    );
  });
});

describe("console: rcon on bare metal in declared.yaml", () => {
  const issues = (game: object) =>
    (
      DeclaredAppSchema.safeParse({ schemaVersion: 1, game: { runtime: "linuxgsm", ...game } })
        .error?.issues ?? []
    ).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const agent = {
    enabled: true,
    allowedActions: ["status", "console-command"],
    console: "rcon",
    rcon: { port: 27015, passwordVar: "RCON_PASSWORD" },
  };

  it("takes the agent's own console and rcon", () => {
    expect(issues({ linuxgsm: { serverScript: "cssserver" }, agent })).toEqual([]);
  });

  it("refuses a game without an entry, and settings beside the agent's", () => {
    expect(issues({ linuxgsm: { serverScript: "qlserver" }, agent })).toEqual([
      'game.agent.console: cannot be "rcon" for qlserver on bare metal: its RCON runs over ZeroMQ, which OpsCrew doesn\'t speak. Set it to "linuxgsm" and remove game.agent.rcon',
    ]);
    expect(
      issues({ linuxgsm: { serverScript: "cssserver" }, console: "linuxgsm", agent })[0],
    ).toContain("game.console: can't be set beside game.agent with console: rcon");
  });
});

describe("linuxGsmPortSpecs and linuxGsmRconPort", () => {
  const plan = (console: string, linuxgsm: object, port = 27025) =>
    ({
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm,
        agent: {
          enabled: true,
          console,
          allowedActions: ["status"],
          rcon: { port, passwordVar: "RCON_PASSWORD" },
        },
      },
    }) as unknown as Parameters<typeof linuxGsmPortSpecs>[0];
  const ports = [{ name: "game", protocol: "udp", default: 27015, set: [{ lgsm: "port" }] }];

  it("adds RCON's port once to the moved ones, and only with console: rcon", () => {
    const css = { serverScript: "cssserver", ports, portOffset: 10 };
    expect(linuxGsmPortSpecs(plan("rcon", css))).toEqual(["27025/udp", "27025/tcp"]);
    const listed = [...ports, { ...ports[0], name: "rcon", protocol: "tcp", public: false }];
    expect(linuxGsmPortSpecs(plan("rcon", { ...css, ports: listed }))).toEqual([
      "27025/udp",
      "27025/tcp",
    ]);
    expect(linuxGsmPortSpecs(plan("linuxgsm", css))).toEqual(["27025/udp"]);
    expect(linuxGsmPortSpecs({})).toEqual([]);
  });

  it("names BattlEye's as udp, and none for a game without an entry", () => {
    expect(linuxGsmRconPort(plan("rcon", { serverScript: "dayzserver" }, 2305))).toBe("2305/udp");
    expect(linuxGsmRconPort(plan("rcon", { serverScript: "qlserver" }))).toBeUndefined();
  });

  it("names Rust's as private, and none for a console on the game's public port (#601)", () => {
    expect(linuxGsmRconPort(plan("rcon", { serverScript: "rustserver" }, 28016))).toBe("28016/tcp");
    expect(linuxGsmRconPort(plan("rcon", { serverScript: "csserver" }))).toBeUndefined();
    expect(linuxGsmPortSpecs(plan("rcon", { serverScript: "csserver", ports }))).toEqual([
      "27015/udp",
    ]);
  });

  it("knows a console that takes the game's own token (#601)", () => {
    expect(linuxGsmRconToken(plan("rcon", { serverScript: "sfserver" }))).toBe(true);
    expect(linuxGsmRconToken(plan("linuxgsm", { serverScript: "sfserver" }))).toBe(false);
    expect(linuxGsmRconToken(plan("rcon", { serverScript: "csserver" }))).toBe(false);
  });
});
