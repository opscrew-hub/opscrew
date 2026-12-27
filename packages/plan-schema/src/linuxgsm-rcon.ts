/**
 * The bare-metal LinuxGSM games whose RCON OpsCrew sets up (#600, #601, ADR 0043's 2026-12-25
 * amendments):
 * per server script, the protocol, the settings that turn RCON on and give it a password and a
 * port, and the file the game's own start reads them from. The files are LinuxGSM's own for its
 * default instance, whose name is the server script, as OpsCrew installs every game (each in a home
 * folder of its own).
 *
 * Read by the plan's schema, the approval texts and the agent's bounds; the agent gets only its
 * own game's entry, through the root-owned bounds manifest. No live server has confirmed an entry
 * yet (`checkedLive`). LinuxGSM's facts are those of v26.6.0 and its Game-Server-Configs at
 * 0908d34.
 */

/** The formats of RCON's settings. The first five are the config editor's own. */
export const LINUXGSM_RCON_FORMATS = [
  "cvars",
  "ini",
  "properties",
  "keyvalue",
  "json",
  /** One packed INI value, `Key=(Name=Value,…)`, whose members are the settings. */
  "packed",
  /** BattlEye's own: `Name value` lines, read without quotes. */
  "battleye",
  /** Variables of LinuxGSM's own shell-sourced config, in a block OpsCrew keeps at its end. */
  "linuxgsm",
  "xml",
] as const;

export type LinuxGsmRconFormat = (typeof LINUXGSM_RCON_FORMATS)[number];

/**
 * The protocols only bare-metal games of this table speak (#601), beside `source` and `bercon`. In
 * the first five a command and its answer go over UDP at the game's own port: `goldsrc`, `quake`
 * and `fivem` (`quake`'s packet with FXServer's own answers) send the password readable,
 * `quakeworld` a hash with the time and `darkplaces` one with a challenge. `webrcon` is Rust's JSON
 * over a WebSocket, `telnet` the lines of 7 Days to Die, and `satisfactory` that game's HTTPS API,
 * with a token the game makes.
 */
export const LINUXGSM_RCON_PROTOCOLS = [
  "goldsrc",
  "quake",
  "fivem",
  "quakeworld",
  "darkplaces",
  "webrcon",
  "telnet",
  "satisfactory",
] as const;

/**
 * Those of them that the agent also speaks in Docker (#666): with `console: linuxgsm` and
 * `rcon.commands: true`, for a LinuxGSM image of Rust, 7 Days to Die or FiveM.
 */
export const DOCKER_COMMAND_RCON_PROTOCOLS = [
  "webrcon",
  "telnet",
  "fivem",
] as const satisfies readonly (typeof LINUXGSM_RCON_PROTOCOLS)[number][];

export type DockerCommandRconProtocol = (typeof DOCKER_COMMAND_RCON_PROTOCOLS)[number];

/**
 * The protocol with which `rcon` sends console commands in Docker through the client of the
 * bare-metal agent, or `undefined` for any other `rcon`.
 */
export function dockerCommandRconProtocol(
  rcon: { readonly protocol?: unknown; readonly commands?: unknown } | undefined,
): DockerCommandRconProtocol | undefined {
  return rcon?.commands === true
    ? DOCKER_COMMAND_RCON_PROTOCOLS.find((protocol) => protocol === rcon.protocol)
    : undefined;
}

/**
 * Whether `rcon` in Docker is FiveM's (#666, the founder's decision of 2026-12-27): the one console
 * there that may answer on a public port, since FiveM has it on the port players reach.
 */
export function dockerRconMayBePublic(
  rcon: { readonly protocol?: unknown; readonly commands?: unknown } | undefined,
): boolean {
  return dockerCommandRconProtocol(rcon) === "fivem";
}

export type LinuxGsmRconProtocol = "source" | "bercon" | (typeof LINUXGSM_RCON_PROTOCOLS)[number];

/** One file with RCON's settings. Every name is a JSON Pointer in the file's format. */
export interface LinuxGsmRconWrite {
  /** `data` is the game's `serverfiles`, `home` the game user's home folder around it. */
  readonly root: "data" | "home";
  readonly file: string;
  readonly format: LinuxGsmRconFormat;
  readonly password?: string;
  readonly port?: string;
  /** The game's own port, which it leaves out of the file: a missing setting means this one. */
  readonly defaultPort?: number;
  /** The setting that turns RCON on and off, with its two texts (JSON's own booleans in `json`). */
  readonly enabled?: { readonly pointer: string; readonly text: readonly [string, string] };
  /** The address RCON listens on, which OpsCrew sets to this server's loopback address. */
  readonly address?: string;
  /** The file may be missing: the agent creates it in its folder. Otherwise it waits for it. */
  readonly create?: true;
}

export interface LinuxGsmRconGame {
  readonly protocol: LinuxGsmRconProtocol;
  /**
   * `game`: RCON answers on TCP at the number of the game's own UDP port, and has no setting of
   * its own. `own`: a port of its own, which OpsCrew writes. OpsCrew keeps both off the public
   * ports. `public`: the console answers on the very port players reach, so no firewall can keep it
   * private: only for the games here that the founder approved as exceptions by name (#601).
   */
  readonly port: "game" | "own" | "public";
  /**
   * The game takes the same password over UDP too, on the port players reach. OpsCrew uses the
   * private `port`, but no firewall can keep the console private: see {@link linuxGsmRconReachable}.
   */
  readonly alsoPublic?: true;
  /** Empty for a game whose console needs no setting, only a {@link token}. */
  readonly writes: readonly LinuxGsmRconWrite[];
  /** The game may write the file itself, at its end too, so OpsCrew writes only while it is stopped. */
  readonly whenStopped?: true;
  /** An empty password turns RCON off. Otherwise OpsCrew leaves a random one it keeps nowhere. */
  readonly emptyIsOff?: true;
  /** RCON's password is also the one players become admins with in the game. */
  readonly adminPassword?: true;
  /** A password OpsCrew didn't write stays, and RCON stays off until its owner empties it. */
  readonly keepPassword?: true;
  /** Neither the game nor LinuxGSM's install turns the console on, so it is OpsCrew that opens it. */
  readonly offAtFirst?: true;
  /**
   * The game writes each console command with its password to its own log, and can send that log to
   * another server: OpsCrew turns RCON on only while the config names no such server.
   */
  readonly logsPassword?: true;
  /** The game makes the token its console takes, so the owner gives it to OpsCrew. */
  readonly token?: true;
  /** The game's answers don't carry the command's id: they have 0, or the login's. */
  readonly zeroId?: true;
  /** LinuxGSM passes the password as a start parameter: every user of the server can read it. */
  readonly startParameter?: true;
  /** The developer has deprecated the game's RCON. */
  readonly deprecated?: true;
  /** What the entry rests on. */
  readonly evidence: string;
  /** Whether a live server has confirmed the entry. */
  readonly checkedLive: boolean;
}

const VALVE =
  "The password's line is in LinuxGSM's own default config of this game, which its start parameters run; Valve documents the protocol and its TCP port.";

/** A Source engine game: `rcon_password` in the config LinuxGSM starts it with. */
function sourceGame(
  script: string,
  folder: string,
  o: { file?: string; evidence?: string } = {},
): LinuxGsmRconGame {
  return {
    protocol: "source",
    port: "game",
    writes: [
      {
        root: "data",
        file: `${folder}/cfg/${o.file ?? `${script}.cfg`}`,
        format: "cvars",
        password: "/rcon_password",
      },
    ],
    emptyIsOff: true,
    evidence: o.evidence ?? VALVE,
    checkedLive: false,
  };
}

/** Each Source engine game's folder in `serverfiles`. */
const SOURCE_FOLDERS = {
  ahl2server: "ahl2",
  bb2server: "brainbread2",
  bmdmserver: "bms",
  bsserver: "berimbau",
  ccserver: "cure",
  csgoserver: "csgo",
  cssserver: "cstrike",
  dodsserver: "dod",
  doiserver: "doi",
  dysserver: "dystopia",
  emserver: "empires",
  fofserver: "fof",
  gmodserver: "garrysmod",
  hl2dmserver: "hl2mp",
  hldmsserver: "hl1mp",
  insserver: "insurgency",
  iosserver: "iosoccer",
  jbep3server: "jbep3",
  l4d2server: "left4dead2",
  mcvserver: "vietnam",
  ndserver: "nucleardawn",
  nmrihserver: "nmrih",
  pvkiiserver: "pvkii",
  sfcserver: "sfclassic",
  tf2server: "tf",
  tf2cserver: "tf2classified",
  zmrserver: "zombie_master_reborn",
  zpsserver: "zps",
} as const;

const MINECRAFT: LinuxGsmRconGame = {
  protocol: "source",
  port: "own",
  writes: [
    {
      root: "data",
      file: "server.properties",
      format: "properties",
      password: "/rcon.password",
      port: "/rcon.port",
      enabled: { pointer: "/enable-rcon", text: ["true", "false"] },
    },
  ],
  // The game stores its properties while it runs too (`/whitelist on`), over a change made meanwhile.
  whenStopped: true,
  evidence:
    "The settings are in LinuxGSM's default server.properties; the Minecraft Wiki documents them and the protocol.",
  checkedLive: false,
};

const linuxGsmSecrets = (script: string) => `lgsm/config-lgsm/${script}/secrets-${script}.cfg`;

const squadGame = (folder: string, evidence: string): LinuxGsmRconGame => ({
  protocol: "source",
  port: "own",
  writes: [
    {
      root: "data",
      file: `${folder}/ServerConfig/Rcon.cfg`,
      format: "keyvalue",
      password: "/Password",
      port: "/Port",
      address: "/IP",
    },
  ],
  emptyIsOff: true,
  evidence,
  checkedLive: false,
});

const battleyeGame = (evidence: string): LinuxGsmRconGame => ({
  protocol: "bercon",
  port: "own",
  writes: [
    {
      root: "data",
      file: "battleye/beserver_x64.cfg",
      format: "battleye",
      password: "/RConPassword",
      port: "/RConPort",
      address: "/RConIP",
      create: true,
    },
  ],
  whenStopped: true,
  evidence,
  checkedLive: false,
});

/**
 * A game whose console answers on the port players use. LinuxGSM's default config already turns
 * most of them on, with `admin` and eight characters as the password.
 */
function publicGame(
  protocol: LinuxGsmRconProtocol,
  file: string,
  password: string,
  evidence: string,
  more: Pick<LinuxGsmRconGame, "logsPassword" | "offAtFirst"> = {},
): LinuxGsmRconGame {
  return {
    protocol,
    port: "public",
    writes: [{ root: "data", file, format: "cvars", password: `/${password}` }],
    emptyIsOff: true,
    keepPassword: true,
    ...more,
    evidence,
    checkedLive: false,
  };
}

/** Each GoldSrc game's folder in `serverfiles`. */
const GOLDSRC_FOLDERS = {
  ahlserver: "action",
  bbserver: "brainbread",
  bdserver: "bdef",
  csserver: "cstrike",
  csczserver: "czero",
  cswonserver: "cstrike",
  dmcserver: "dmc",
  dodserver: "dod",
  hldmserver: "valve",
  hlwonserver: "valve",
  nsserver: "ns",
  opforserver: "gearbox",
  ricochetserver: "ricochet",
  svenserver: "svencoop",
  tfcserver: "tfc",
  tsserver: "ts",
  vsserver: "vs",
} as const;

const GOLDSRC_LINE =
  "The password's line is in LinuxGSM's own default config of this game, which its start parameters run";
const GOLDSRC_SOURCE =
  "the protocol, its limits and its log lines rest on ReHLDS, a rebuilt source of the server program";

/** What is different about a GoldSrc game's evidence. */
const GOLDSRC_EVIDENCE: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    ["nsserver", "vsserver"].map((script) => [
      script,
      `LinuxGSM starts the game with this config, which has no rcon_password line of its own; ${GOLDSRC_SOURCE}.`,
    ]),
  ),
  ...Object.fromEntries(
    ["cswonserver", "hlwonserver"].map((script) => [
      script,
      `${GOLDSRC_LINE}; ${GOLDSRC_SOURCE}, and no source confirms that this older server (WON2) speaks it.`,
    ]),
  ),
};

const quakeGame = (file: string, password: string, evidence: string): LinuxGsmRconGame =>
  publicGame(
    "quake",
    file,
    password,
    `The file is the one LinuxGSM's start parameters run; ${evidence}.`,
  );

/** The games, by their LinuxGSM server script. */
export const LINUXGSM_RCON_GAMES: Readonly<Record<string, LinuxGsmRconGame>> = {
  ...Object.fromEntries(
    Object.entries(SOURCE_FOLDERS).map(([script, folder]) => [script, sourceGame(script, folder)]),
  ),
  ...Object.fromEntries(
    Object.entries(GOLDSRC_FOLDERS).map(([script, folder]) => [
      script,
      publicGame(
        "goldsrc",
        `${folder}/${script}.cfg`,
        "rcon_password",
        GOLDSRC_EVIDENCE[script] ?? `${GOLDSRC_LINE}; ${GOLDSRC_SOURCE}.`,
        { logsPassword: true },
      ),
    ]),
  ),
  // LinuxGSM starts this one with server.cfg, not with a config named after its instance.
  l4dserver: sourceGame("l4dserver", "left4dead", { file: "server.cfg" }),
  cs2server: sourceGame("cs2server", "game/csgo", {
    evidence:
      "LinuxGSM starts the game with this config, which has no rcon_password line of its own; answered RCON on LinuxGSM's own start line without -usercon in LinuxGSM's container (ghcr.io/gameservermanagers/gameserver:cs2, https://github.com/opscrew-hub/templates/actions/runs/52038704736); a server without Docker wasn't tried.",
  }),
  mcserver: MINECRAFT,
  pmcserver: MINECRAFT,
  cod4server: {
    protocol: "source",
    port: "game",
    writes: [
      { root: "data", file: "main/cod4server.cfg", format: "cvars", password: "/rcon_password" },
    ],
    alsoPublic: true,
    emptyIsOff: true,
    evidence:
      "The password's line is in LinuxGSM's default config; CoD4x's source, the server LinuxGSM runs, has the protocol and its TCP port, and takes `rcon` with the same password in its UDP packets too.",
    checkedLive: false,
  },
  fctrserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "home",
        file: linuxGsmSecrets("fctrserver"),
        format: "linuxgsm",
        password: "/rconpassword",
        port: "/rconport",
        create: true,
      },
    ],
    startParameter: true,
    evidence:
      "LinuxGSM's start parameters pass both variables; the developer's release post names the protocol.",
    checkedLive: false,
  },
  inssserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "home",
        file: linuxGsmSecrets("inssserver"),
        format: "linuxgsm",
        password: "/rconpassword",
        port: "/rconport",
        create: true,
      },
    ],
    startParameter: true,
    evidence:
      "LinuxGSM's start parameters pass both variables, over any in Game.ini; the game's admin guide names Source RCON clients.",
    checkedLive: false,
  },
  ceserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "ConanSandbox/Saved/Config/LinuxServer/Game.ini",
        format: "ini",
        password: "/RconPlugin/RconPassword",
        port: "/RconPlugin/RconPort",
        // The game takes a setting at its default out of its files.
        defaultPort: 25575,
        enabled: { pointer: "/RconPlugin/RconEnabled", text: ["1", "0"] },
        create: true,
      },
    ],
    whenStopped: true,
    zeroId: true,
    evidence:
      "The settings and the protocol rest on the game's wiki, and that its answers have id 0 or the login's on clients made for the game; LinuxGSM ships no Game.ini, only the folder's other files.",
    checkedLive: false,
  },
  squadserver: squadGame(
    "SquadGame",
    "The settings are in LinuxGSM's default Rcon.cfg; the developer's own admin tool speaks the protocol.",
  ),
  squad44server: squadGame(
    "PostScriptum",
    "The settings are in LinuxGSM's default Rcon.cfg; the protocol rests on clients made for the game.",
  ),
  arkserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini",
        format: "ini",
        password: "/ServerSettings/ServerAdminPassword",
        port: "/ServerSettings/RCONPort",
        enabled: { pointer: "/ServerSettings/RCONEnabled", text: ["True", "False"] },
      },
    ],
    whenStopped: true,
    adminPassword: true,
    evidence:
      "The file and RCONPort are in LinuxGSM's default config; the other settings rest on the game's wiki and the protocol on clients made for the game.",
    checkedLive: false,
  },
  pwserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "Pal/Saved/Config/LinuxServer/PalWorldSettings.ini",
        format: "packed",
        password: "/~1Script~1Pal.PalGameWorldSettings/OptionSettings/AdminPassword",
        port: "/~1Script~1Pal.PalGameWorldSettings/OptionSettings/RCONPort",
        enabled: {
          pointer: "/~1Script~1Pal.PalGameWorldSettings/OptionSettings/RCONEnabled",
          text: ["True", "False"],
        },
      },
    ],
    whenStopped: true,
    adminPassword: true,
    deprecated: true,
    zeroId: true,
    evidence:
      "The settings are in LinuxGSM's default config; the protocol, and that every answer has id 0, rest on clients made for the game.",
    checkedLive: false,
  },
  pzserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "home",
        file: "Zomboid/Server/pzserver.ini",
        format: "ini",
        password: "/RCONPassword",
        port: "/RCONPort",
      },
    ],
    whenStopped: true,
    evidence:
      "The settings are in LinuxGSM's default config; the protocol rests on clients made for the game.",
    checkedLive: false,
  },
  mhserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "Mordhau/Saved/Config/LinuxServer/Game.ini",
        format: "ini",
        password: "/~1Script~1Mordhau.MordhauGameSession/RconPassword",
        port: "/~1Script~1Mordhau.MordhauGameSession/RconPort",
      },
    ],
    whenStopped: true,
    evidence:
      "The settings are in LinuxGSM's default config; the protocol rests on clients made for the game.",
    checkedLive: false,
  },
  sbserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "storage/starbound_server.config",
        format: "json",
        password: "/rconServerPassword",
        port: "/rconServerPort",
        enabled: { pointer: "/runRconServer", text: ["true", "false"] },
        address: "/rconServerBind",
      },
    ],
    whenStopped: true,
    evidence:
      "The settings are in LinuxGSM's default config, which turns RCON on with a password every install shares; the protocol rests on clients made for the game.",
    checkedLive: false,
  },
  avserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "galaxy/avserver/server.ini",
        format: "ini",
        password: "/Networking/rconPassword",
        port: "/Networking/rconPort",
        address: "/Networking/rconIp",
      },
    ],
    whenStopped: true,
    evidence:
      "The file and its settings are in LinuxGSM's default config, and its start parameters give the folder; the protocol rests on a client made for several games.",
    checkedLive: false,
  },
  hzserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "HumanitZServer/GameServerSettings.ini",
        format: "ini",
        password: "/Host Settings/RCONPass",
        port: "/Host Settings/RConPort",
        enabled: { pointer: "/Host Settings/RCONEnabled", text: ["true", "false"] },
      },
    ],
    whenStopped: true,
    zeroId: true,
    evidence:
      "The file, its settings and the protocol rest on hosting companies' guides and clients made for the game, one of which says that every answer has id 0; LinuxGSM ships no such file.",
    checkedLive: false,
  },
  ohdserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "HarshDoorstop/Saved/Config/LinuxServer/Game.ini",
        format: "ini",
        password: "/~1Script~1RCON.RCONServerSystem/Password",
        port: "/~1Script~1RCON.RCONServerSystem/ListenPort",
        enabled: {
          pointer: "/~1Script~1RCON.RCONServerSystem/bEnabled",
          text: ["True", "False"],
        },
      },
      // LinuxGSM passes the port as a start parameter too, over the file's.
      {
        root: "home",
        file: linuxGsmSecrets("ohdserver"),
        format: "linuxgsm",
        port: "/rconport",
        create: true,
      },
    ],
    whenStopped: true,
    evidence:
      "The settings are in LinuxGSM's default config and start parameters; the protocol rests on clients made for the game.",
    checkedLive: false,
  },
  ecoserver: {
    protocol: "source",
    port: "own",
    writes: [
      {
        root: "data",
        file: "Configs/Network.eco",
        format: "json",
        password: "/RconPassword",
        port: "/RconServerPort",
        address: "/RconIPAddress",
      },
    ],
    whenStopped: true,
    emptyIsOff: true,
    evidence:
      "LinuxGSM reads the port's setting in this file; the password's, the address's and the protocol rest on the game's wiki and hosting companies' guides. No source says that the address takes 127.0.0.1.",
    checkedLive: false,
  },
  arma3server: battleyeGame(
    "BattlEye documents the settings, the file's name on Linux and the protocol; the folder is where the game ships BattlEye. The publisher's own example for Linux has the file in battleye/launch, so the game may read it there instead.",
  ),
  dayzserver: battleyeGame(
    "BattlEye documents the settings, the file's name on Linux and the protocol; the folder is where the game ships BattlEye, and LinuxGSM leaves it at the game's default.",
  ),
  q3server: quakeGame(
    "baseq3/q3server.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and id Software's source has the protocol",
  ),
  etlserver: quakeGame(
    "etmain/etlserver.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and ET: Legacy's source has the protocol",
  ),
  wetserver: quakeGame(
    "etmain/wetserver.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and the game's released source has the protocol",
  ),
  rtcwserver: quakeGame(
    "main/rtcwserver.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and the protocol rests on iortcw, built on the game's released source",
  ),
  jk2server: quakeGame(
    "GameData/base/jk2server.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and the protocol rests on JK2MV's source",
  ),
  jk3server: quakeGame(
    "GameData/base/jk3server.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and the protocol rests on OpenJK's source",
  ),
  sof2server: quakeGame(
    "base/sof2server.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and the protocol rests on an admin tool made for the game",
  ),
  q2server: quakeGame(
    "baseq2/q2server.cfg",
    "rcon_password",
    "the setting is in LinuxGSM's default config, and id Software's source has the protocol",
  ),
  wfserver: quakeGame(
    "basewf/wfserver.cfg",
    "rcon_password",
    "the setting is in LinuxGSM's default config, and the game's source has the protocol",
  ),
  codserver: quakeGame(
    "main/codserver.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and the protocol rests on a server extension's code and an admin tool made for the game",
  ),
  coduoserver: quakeGame(
    "uo/coduoserver.cfg",
    "rconpassword",
    "the setting is in LinuxGSM's default config, and the protocol rests on Call of Duty's, whose expansion this is",
  ),
  // LinuxGSM's own line for these two sets rconpassword, which the games don't read.
  cod2server: quakeGame(
    "main/cod2server.cfg",
    "rcon_password",
    "the setting and the protocol rest on a rebuilt source of the server",
  ),
  codwawserver: quakeGame(
    "main/codwawserver.cfg",
    "rcon_password",
    "the setting and the protocol rest on an admin tool made for the game",
  ),
  fivemserver: publicGame(
    "fivem",
    "server.cfg",
    "rcon_password",
    "LinuxGSM's start parameters run the file, whose own line for the setting is commented out; FXServer's source has the protocol.",
    { offAtFirst: true },
  ),
  qwserver: publicGame(
    "quakeworld",
    "ktx/qwserver.cfg",
    "rcon_password",
    "The setting is in LinuxGSM's default config, which its start parameters run; the source of MVDSV, the server LinuxGSM runs, has the protocol.",
  ),
  xntserver: publicGame(
    "darkplaces",
    "xntserver/data/server.cfg",
    "rcon_password",
    "The setting is in LinuxGSM's default config; the source of DarkPlaces, the game's engine, has the protocol.",
  ),
  rustserver: {
    protocol: "webrcon",
    port: "own",
    writes: [
      {
        root: "home",
        file: linuxGsmSecrets("rustserver"),
        format: "linuxgsm",
        password: "/rconpassword",
        port: "/rconport",
        // RCON is always on; 1 keeps it on the WebSocket protocol.
        enabled: { pointer: "/rconweb", text: ["1", "1"] },
        create: true,
      },
    ],
    startParameter: true,
    evidence:
      "LinuxGSM's start parameters pass the three variables; the developer's own web console and clients made for the game speak the protocol.",
    checkedLive: false,
  },
  sdtdserver: {
    protocol: "telnet",
    port: "own",
    writes: [
      {
        root: "data",
        file: "sdtdserver.xml",
        format: "xml",
        password: "/ServerSettings/property[@name=TelnetPassword]/@value",
        port: "/ServerSettings/property[@name=TelnetPort]/@value",
        // LinuxGSM stops the game through this console, so it stays on without RCON too.
        enabled: {
          pointer: "/ServerSettings/property[@name=TelnetEnabled]/@value",
          text: ["true", "true"],
        },
      },
    ],
    // LinuxGSM reads the password here when it stops the game, so it is the running game's own.
    whenStopped: true,
    evidence:
      "The settings are in LinuxGSM's default config; LinuxGSM's own stop speaks the protocol, as do clients made for the game.",
    checkedLive: false,
  },
  sfserver: {
    protocol: "satisfactory",
    port: "public",
    writes: [],
    token: true,
    evidence:
      "The game's wiki documents the API, its token and the command that makes one; LinuxGSM starts the game with this port.",
    checkedLive: false,
  },
};

/** The table's entry of `serverScript`, or `undefined` for a game OpsCrew sets no RCON up for. */
export function linuxGsmRconGame(serverScript: string | undefined): LinuxGsmRconGame | undefined {
  return serverScript !== undefined && Object.hasOwn(LINUXGSM_RCON_GAMES, serverScript)
    ? LINUXGSM_RCON_GAMES[serverScript]
    : undefined;
}

const UNCONFIRMED = "no source confirms that its remote console speaks a protocol OpsCrew does";
const WEB = "its remote console is a web page or web service, which OpsCrew doesn't speak";
const NONE = "it has no remote console";

/** Why a game is left out, for the plan's error; the others say only that they are not in the table. */
const LINUXGSM_RCON_REFUSALS: Readonly<Record<string, string>> = {
  armarserver:
    "on bare metal its RCON serves only controls, with console: linuxgsm and rcon.dialect: arma-reforger",
  ...Object.fromEntries(
    (
      [
        ["sbotsserver smserver colserver dabserver mohaaserver rwserver utserver", UNCONFIRMED],
        [
          "pcserver pc2server ns2server ns2cserver kfserver kf2server roserver ut99server ut2k4server ut3server mtaserver",
          WEB,
        ],
        ["qlserver", "its RCON runs over ZeroMQ, which OpsCrew doesn't speak"],
        [
          "q4server sampserver solserver pvrserver cmwserver twserver tiserver scpslserver ts3server",
          "its remote console has a protocol of its own, which OpsCrew doesn't speak",
        ],
        ["mcbserver vhserver terrariaserver", NONE],
      ] as const
    ).flatMap(([scripts, reason]) => scripts.split(" ").map((script) => [script, reason])),
  ),
};

/** Why OpsCrew sets no RCON up for `serverScript`, in words that follow the game's script. */
export function linuxGsmRconRefusal(serverScript: string): string {
  return Object.hasOwn(LINUXGSM_RCON_REFUSALS, serverScript)
    ? (LINUXGSM_RCON_REFUSALS[serverScript] ?? "")
    : "OpsCrew has no confirmed RCON settings for it";
}

const UDP_PROTOCOLS: ReadonlySet<LinuxGsmRconProtocol> = new Set([
  "bercon",
  "goldsrc",
  "quake",
  "fivem",
  "quakeworld",
  "darkplaces",
]);

/**
 * Whether whoever holds RCON's password of `game` can use it from the internet: for what a plan
 * warns about or refuses. Where the agent connects is `port` alone.
 */
export function linuxGsmRconReachable(
  game: Pick<LinuxGsmRconGame, "port" | "alsoPublic"> | undefined,
): boolean {
  return game?.port === "public" || game?.alsoPublic === true;
}

/** Whether RCON of `game` runs over TCP or UDP. */
export function linuxGsmRconTransport(game: Pick<LinuxGsmRconGame, "protocol">): "tcp" | "udp" {
  return UDP_PROTOCOLS.has(game.protocol) ? "udp" : "tcp";
}
