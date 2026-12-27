/**
 * Bounded standing approval for day-to-day game server actions (`plan.gameServer`, ADR 0043,
 * issue #162).
 *
 * A project owner opts in per app and environment through `opscrew/plan.yaml`. Every bound is
 * named explicitly here so the installing host plan's SHA-256 approval binds to it and the target
 * action agent enforces the root-owned read-only bounds manifest locally.
 */
import {
  ALL_GAME_RCON_PROTOCOLS,
  GAME_CONFIG_FORMATS,
  GAME_RCON_PROTOCOLS,
  type GameConfigFormat,
  LINUXGSM_PORT_FORMATS,
  type LinuxGsmPortFileFormat,
} from "@opscrew/contracts";
import { orText } from "@opscrew/core";
import { z } from "zod";
import { AbsContainerPathSchema, normalizeContainerPath } from "./companions";
import { WorkerSchema } from "./components";
import { EnvVarNameSchema, PortSchema } from "./enums";
import { HealthCheckSchema, HealthTimeoutSecondsSchema } from "./health-check";
import {
  DOCKER_COMMAND_RCON_PROTOCOLS,
  dockerCommandRconProtocol,
  LINUXGSM_RCON_PROTOCOLS,
  linuxGsmRconGame,
  linuxGsmRconRefusal,
  linuxGsmRconTransport,
} from "./linuxgsm-rcon";
import { type PublicPort, PublicPortProtocolSchema } from "./public-ports";

/** Every day-to-day action the game-server standing approval may permit (ADR 0043 D2). */
export const GAME_SERVER_ACTIONS = [
  "start",
  "stop",
  "restart",
  "status",
  "console-stream",
  "console-command",
  "config-edit",
  "game-update",
  "world-backup",
] as const;

export type GameServerAction = (typeof GAME_SERVER_ACTIONS)[number];

export const GameServerActionSchema = z.enum(GAME_SERVER_ACTIONS);

/** Default relative folder name under `./game-data/` shared between `app` and `opscrew-game-agent`. */
export const DEFAULT_GAME_DATA_DIR = "data";

/**
 * Default folder inside the game's container (`app`) at which the shared `./game-data/<dataDir>`
 * folder is mounted; the agent's own mount stays at this path whatever `appDataPath` says.
 */
export const DEFAULT_GAME_APP_DATA_PATH = "/game-data";

/**
 * The game's container's read-only mount of the agent's control folder (with `game-update`),
 * which `appDataPath` must stay apart from.
 */
export const GAME_APP_CONTROL_PATH = "/opscrew-control";

/**
 * How `console-command` reaches the game (ADR 0043, 2026-12-10 and 2026-12-11 amendments):
 * `attach` writes the line to the game container's stdin; `linuxgsm` types it into a LinuxGSM
 * image's tmux session through OpsCrew's console relay; `rcon` sends it over the game's RCON, on a
 * private network only the game and the agent join. `linuxgsm` also runs the game as the deploy
 * user (LinuxGSM's `UID` and `GID`), so the agent can edit the game's files without changing their
 * owner.
 */
export const GAME_SERVER_CONSOLES = ["attach", "linuxgsm", "rcon"] as const;

export const GameServerConsoleSchema = z.enum(GAME_SERVER_CONSOLES);
export type GameServerConsole = z.output<typeof GameServerConsoleSchema>;

/**
 * How the game server itself runs (Feature 082, #346, ADR 0043 2026-12-14 amendment):
 * `linuxgsm` runs bare metal on Linux via digest-pinned LinuxGSM under a dedicated unprivileged
 * OS user and hardened systemd service (first choice for new game servers); `docker` runs in a
 * Docker Compose container (explicit opt-in second choice, and default when omitted for backwards
 * compatibility).
 */
export const GAME_SERVER_RUNTIMES = ["docker", "linuxgsm"] as const;

export const GameServerRuntimeSchema = z.enum(GAME_SERVER_RUNTIMES);
export type GameServerRuntime = z.output<typeof GameServerRuntimeSchema>;

/** Strict LinuxGSM server script name (e.g. `armarserver`, `fctrserver`, `sfserver`, `dayzserver`). */
export const LINUXGSM_SERVER_SCRIPT_RE = /^[a-z][a-z0-9]{1,31}$/;

/**
 * Curated static allowlist of optional Debian/Ubuntu runtime packages that a bare-metal LinuxGSM
 * game server may request in addition to OpsCrew's base LinuxGSM/SteamCMD dependencies (FR-8201,
 * FR-8203). Prevents arbitrary package names or apt flags from being injected via templates.
 */
export const ALLOWED_LINUXGSM_APT_PACKAGES = [
  "cpio",
  "dos2unix",
  "dotnet-runtime-10.0",
  "dotnet-runtime-8.0",
  "lib32tinfo6",
  "lib32z1",
  "libatomic1",
  "libc++1",
  "libc6-dev",
  "libc6:i386",
  "libcurl4",
  "libcurl4-gnutls-dev:i386",
  "libcurl4:i386",
  "libcurl4t64",
  "libcurl4t64:i386",
  "libgcc-s1:i386",
  "libgdiplus",
  "libgpg-error0:i386",
  "libicu74",
  "libidn2-0:i386",
  "libncurses6:i386",
  "libncursesw6",
  "libpulse-dev",
  "libpulse0",
  "libsdl2-2.0-0",
  "libsdl2-2.0-0:i386",
  "libsqlite3-0",
  "libssl3",
  "libssl3:i386",
  "libssl3t64",
  "libssl3t64:i386",
  "libstdc++5:i386",
  "libstdc++6",
  "libstdc++6:i386",
  "libtinfo6",
  "libx11-6:i386",
  "libxext6:i386",
  "libxi6",
  "libxml2-utils",
  "libzstd1",
  "mono-complete",
  "openjdk-17-jre-headless",
  "openjdk-21-jre-headless",
  "openjdk-25-jre",
  "p7zip-full",
  "rng-tools5",
  "speex",
  "speex:i386",
  "unzip",
  "wine64",
  "xvfb",
  "xz-utils",
  "zlib1g",
  "zlib1g:i386",
] as const;

export const LinuxGsmAptPackageSchema = z.enum(ALLOWED_LINUXGSM_APT_PACKAGES);
export type LinuxGsmAptPackage = z.output<typeof LinuxGsmAptPackageSchema>;

/**
 * Checks `rcon` against the runtime (feature 091, spec FR-9102), for the plan's agent and the
 * declared app's `game` and `game.agent`: natively, `rcon` takes only a dialect that runs on bare
 * metal, with one of that dialect's `nativeServerScripts`, or with `console: rcon` the protocol of
 * the game's entry in `LINUXGSM_RCON_GAMES` (#600, #634). `rconPath` is where `rcon` sits.
 * Without a dialect, {@link checkGameRcon} refuses `rcon` beside another console; a game without
 * an entry is {@link checkGameRuntime}'s.
 */
export function checkGameRconRuntime(
  game: {
    readonly runtime?: GameServerRuntime | undefined;
    readonly linuxgsm?: LinuxGsmConfig | undefined;
    readonly console?: GameServerConsole | undefined;
    readonly rcon?: GameServerRcon | undefined;
  },
  ctx: z.core.$RefinementCtx,
  rconPath: readonly (string | number)[],
): void {
  if (game.runtime === "linuxgsm" && game.console !== "rcon" && game.rcon?.commands === true) {
    ctx.addIssue({
      code: "custom",
      path: [...rconPath, "commands"],
      message:
        'works only in Docker (runtime: "docker"): on bare metal, console: rcon sends console commands over RCON and returns the game\'s answer, for the games OpsCrew sets RCON up for. Remove commands',
    });
    return;
  }
  if (game.runtime === "linuxgsm" && game.rcon?.zeroId === true) {
    ctx.addIssue({
      code: "custom",
      path: [...rconPath, "zeroId"],
      message:
        'works only in Docker (runtime: "docker"): on bare metal OpsCrew knows it from linuxgsm.serverScript. Remove zeroId',
    });
    return;
  }
  const dialect = game.rcon?.dialect;
  const native = game.runtime === "linuxgsm";
  const nativeConsole = native && game.console === "rcon";
  const named = game.rcon?.protocol;
  const serverScript = game.linuxgsm?.serverScript;
  if (
    !(native && (nativeConsole || dialect !== undefined)) &&
    LINUXGSM_RCON_PROTOCOLS.some((protocol) => protocol === named) &&
    (native || dockerCommandRconProtocol(game.rcon) === undefined)
  ) {
    ctx.addIssue({
      code: "custom",
      path: [...rconPath, "protocol"],
      message:
        !native && DOCKER_COMMAND_RCON_PROTOCOLS.some((protocol) => protocol === named)
          ? `is ${named}, which in Docker OpsCrew speaks only for console commands, with console: linuxgsm and rcon.commands: true; set those, or set ${orText([...GAME_RCON_PROTOCOLS])}`
          : `is ${named}, which only some games on bare metal speak, with runtime: linuxgsm and console: rcon; set ${orText([...GAME_RCON_PROTOCOLS])}`,
    });
    return;
  }
  if (!native && dialect !== undefined) {
    const own: GameRconDialect = GAME_RCON_DIALECTS[dialect];
    if (!own.docker) {
      ctx.addIssue({
        code: "custom",
        path: [...rconPath, "dialect"],
        message: `is ${dialect}, which OpsCrew reaches only on bare metal (runtime: "linuxgsm"); remove rcon, or set runtime: "linuxgsm"`,
      });
    }
    return;
  }
  if (nativeConsole && game.rcon !== undefined) {
    const own = linuxGsmRconGame(serverScript);
    if (own === undefined) return;
    const protocol = game.rcon.protocol ?? "source";
    if (dialect !== undefined) {
      const dialectSpec: GameRconDialect = GAME_RCON_DIALECTS[dialect];
      const scripts = dialectSpec.nativeServerScripts;
      if (
        scripts === undefined ||
        (serverScript !== undefined && !scripts.includes(serverScript))
      ) {
        ctx.addIssue({
          code: "custom",
          path: [...rconPath, "dialect"],
          message: `is ${dialect}, which isn't ${serverScript}'s; remove dialect: console: rcon needs none`,
        });
      } else if (protocol !== own.protocol) {
        ctx.addIssue({
          code: "custom",
          path: [...rconPath, "protocol"],
          message: `is ${game.rcon.protocol ?? "left out, which means source"}, but ${serverScript} speaks ${own.protocol}; set protocol: ${own.protocol}`,
        });
      }
    } else if (protocol !== own.protocol) {
      ctx.addIssue({
        code: "custom",
        path: [...rconPath, "protocol"],
        message: `is ${game.rcon.protocol ?? "left out, which means source"}, but ${serverScript} speaks ${own.protocol}; set protocol: ${own.protocol}`,
      });
    }
    return;
  }
  // `console: rcon` natively keeps checkGameRuntime's message alone.
  if (native && dialect !== undefined && game.console !== "rcon") {
    const own: GameRconDialect = GAME_RCON_DIALECTS[dialect];
    const scripts = own.nativeServerScripts;
    if (scripts === undefined || scripts.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: [...rconPath, "dialect"],
        message: `is ${dialect}, which OpsCrew reaches only in Docker; remove rcon, or set runtime: "docker"`,
      });
    } else if (serverScript !== undefined && !scripts.includes(serverScript)) {
      const listed = scripts.length === 1 ? scripts[0] : scripts.join(", ");
      ctx.addIssue({
        code: "custom",
        path: [...rconPath],
        message: `with dialect ${dialect} is only for linuxgsm.serverScript: ${listed} on runtime: "linuxgsm", not ${serverScript}; remove rcon, or set runtime: "docker" to reach this game over RCON`,
      });
    }
  }
}

/**
 * Validates `runtime`, `linuxgsm`, and `console` compatibility on both `DeclaredAppSchema.game`
 * and `GameServerSchema` (FR-8201).
 */
export function checkGameRuntime(
  game: {
    readonly runtime?: GameServerRuntime | undefined;
    readonly linuxgsm?: LinuxGsmConfig | undefined;
    readonly console?: GameServerConsole | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
  if (game.runtime === "linuxgsm") {
    if (game.linuxgsm === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["linuxgsm"],
        message:
          'is required with runtime: "linuxgsm": set linuxgsm.serverScript (for example { serverScript: "armarserver" })',
      });
    }
    // Natively, console commands go through the game's tmux session, or over RCON for the games
    // OpsCrew sets RCON up for (#600).
    const script = game.linuxgsm?.serverScript;
    if (game.console === "attach") {
      ctx.addIssue({
        code: "custom",
        path: ["console"],
        message:
          'cannot be "attach" with runtime: "linuxgsm": bare-metal LinuxGSM sends console commands through the game\'s tmux session, so set console to "linuxgsm"',
      });
    } else if (
      game.console === "rcon" &&
      script !== undefined &&
      linuxGsmRconGame(script) === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["console"],
        message: `cannot be "rcon" with runtime: "linuxgsm" and linuxgsm.serverScript: ${script}: ${linuxGsmRconRefusal(script)}. Set console to "linuxgsm", which sends console commands through the game's tmux session (or use runtime: "docker" to reach the game over RCON)`,
      });
    }
  } else if (game.linuxgsm !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["linuxgsm"],
      message: 'is only for runtime: "linuxgsm"; remove it, or set runtime: "linuxgsm"',
    });
  }
}

/**
 * The shortest RCON password SecOps and the game-server agent accept (ADR 0043, 2026-12-11
 * amendment). OpsCrew generates 32 characters.
 */
export const GAME_RCON_PASSWORD_MIN_LENGTH = 24;

export { GAME_RCON_PROTOCOLS };

/** Those, and the ones only a bare-metal game of `LINUXGSM_RCON_GAMES` speaks (#601). */
export const GameRconProtocolSchema = z.enum(ALL_GAME_RCON_PROTOCOLS, {
  error: `must be one of: ${GAME_RCON_PROTOCOLS.join(", ")}, the RCON protocols OpsCrew speaks, or for some games on bare metal ${LINUXGSM_RCON_PROTOCOLS.join(", ")}; leave it out for source`,
});
export type GameRconProtocol = z.output<typeof GameRconProtocolSchema>;

/**
 * The game's own RCON rights a dialect's handler needs (spec FR-9150): `monitor` runs only commands
 * that don't change the server's state, `admin` any command. Read by the plan's schema and
 * {@link gameRconPermission}; natively the agents write the derived one into the game's config.
 */
export const GAME_RCON_PERMISSIONS = ["monitor", "admin"] as const;

export type GameRconPermission = (typeof GAME_RCON_PERMISSIONS)[number];

/** The moderation handlers' ids: the handlers in {@link GAME_CONTROL_HANDLERS} marked `moderation`. */
export type GameModerationHandlerId = {
  [K in GameControlHandlerId]: (typeof GAME_CONTROL_HANDLERS)[K] extends {
    readonly moderation: true;
  }
    ? K
    : never;
}[GameControlHandlerId];

/** Maximum length of a string `playerId` or `bans.remove` id in any dialect (plan.md D11). */
export const GAME_RCON_ID_MAX_LENGTH = 64;

/**
 * The shape of a dialect's `playerId` or `bans.remove` id (plan.md D11, #634): an integer, or a
 * string bounded by an anchored pattern and at most {@link GAME_RCON_ID_MAX_LENGTH} characters.
 */
export type GameRconIdParam =
  | { readonly type: "integer"; readonly min: number; readonly max: number }
  | { readonly type: "string"; readonly pattern: string; readonly maxLength: number };

/**
 * Pattern for a synthetic id derived from a raw player or ban name (first 32 lowercase hex
 * characters of SHA-256) for lists that carry names alone (feature 091, T9123).
 */
export const GAME_RCON_NAME_ID_PATTERN = "^[0-9a-f]{32}$";

/** Parameter shape for a 32-hex SHA-256 name-derived entry id (feature 091, T9123). */
export const GAME_RCON_NAME_ID_PARAM = {
  type: "string",
  pattern: GAME_RCON_NAME_ID_PATTERN,
  maxLength: 32,
} as const satisfies GameRconIdParam;

/**
 * How a game that acts only on names encodes a checked player or ban name on its console line
 * (ADR 0043's #634 amendment, T9123): a bare word, or quoted with the game's proven escape pairs.
 */
export type GameRconNameEncode =
  | { readonly style: "bare" }
  | {
      readonly style: "quoted";
      readonly quote: '"' | "'";
      readonly escapes?: readonly (readonly [string, string])[];
    };

/**
 * How a game matches a command's name argument against its roster or ban list
 * (ADR 0043's #634 amendment, T9123).
 */
export type GameRconNameCompare =
  | "exact"
  | "case-insensitive"
  | "substring"
  | "case-insensitive-substring";

/**
 * Declarative name-argument rules for a dialect whose game acts only on names
 * (ADR 0043's #634 amendment, T9123).
 */
export interface GameRconNameArg {
  /** Anchored (`^...$`) pattern of characters the game's parser takes literally in that slot. */
  readonly allowedPattern: string;
  /** How the checked name is placed on the console line (bare word, or quoted with escapes). */
  readonly encode: GameRconNameEncode;
  /** How the game compares names when resolving the command's target. */
  readonly compare: GameRconNameCompare;
  /** Optional anchored patterns of extra game-specific tokens or selectors refused as `name-unsafe`. */
  readonly rejectPatterns?: readonly string[];
}

/**
 * A game's RCON command set (plan.md D1, D5, D11): the protocol and transport it speaks, whether it
 * runs in Docker, the LinuxGSM scripts whose games may use it on bare metal, the shape of its
 * player and ban ids, each moderation handler it runs with its game permission and parameters, and
 * the capabilities it opts out of.
 */
export interface GameRconDialect {
  /** The protocol the game speaks; `rcon.protocol` must name it. */
  readonly protocol: GameRconProtocol;
  /** The transport the protocol runs over (`"tcp"` or `"udp"`). */
  readonly transport: "tcp" | "udp";
  /** True when the dialect can run in Docker (`runtime: "docker"`). */
  readonly docker: boolean;
  /**
   * The `linuxgsm.serverScript` values with which a native plan may name this dialect; absent, the
   * dialect is for Docker only.
   */
  readonly nativeServerScripts?: readonly string[];
  /**
   * Relative config file inside the game's data folder that OpsCrew writes RCON's settings into
   * natively, for a dialect whose game is not in `LINUXGSM_RCON_GAMES`.
   */
  readonly configFile?: string;
  /** The `playerId` parameter shape for this dialect (integer, or anchored string <= 64 chars). */
  readonly playerId: GameRconIdParam;
  /** The `bans.remove` `identityId` parameter shape, when the dialect supports `bans.remove`. */
  readonly banId?: GameRconIdParam;
  /** Relative file inside the game's data folder read for `bans.list`, when file-backed. */
  readonly banListFile?: string;
  /**
   * Rules for checking and placing a player or ban name on the console line, only for games that
   * have no id form for moderation commands (ADR 0043's #634 amendment, T9123).
   */
  readonly nameArg?: GameRconNameArg;
  /** The moderation handlers the dialect runs, each with its game permission and parameters. */
  readonly handlers: Readonly<
    Partial<
      Record<
        GameModerationHandlerId,
        {
          readonly permission: GameRconPermission;
          readonly params: Readonly<Record<string, GameControlParam>>;
        }
      >
    >
  >;
  /** Capabilities the dialect declares unsupported, so no handler is built for them. */
  readonly unsupported: readonly string[];
}

const ARMA_PLAYER_ID = { type: "integer", min: 0, max: 2_147_483_647 } as const;
const SOURCE_USER_ID = { type: "integer", min: 1, max: 2_147_483_647 } as const;
const CS2_SLOT_ID = { type: "integer", min: 0, max: 65_534 } as const;
const SLOT_PLAYER_ID = { type: "integer", min: 0, max: 1023 } as const;
const COD4X_SLOT_ID = { type: "integer", min: 0, max: 63 } as const;
const UUID_ID_PARAM = {
  type: "string",
  pattern: "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$",
  maxLength: 36,
} as const;
const COD4X_BAN_ID_PARAM = {
  type: "string",
  pattern: "^\\[U:(?:1|3[2-9]):(?:0|[1-9][0-9]{0,9})\\]$",
  maxLength: 20,
} as const;
const SOURCE_BAN_ID_PARAM = {
  type: "string",
  pattern: "^(?:\\[U:[0-9]{1,2}:[0-9]{1,10}\\]|STEAM_[0-5]:[01]:[0-9]{1,10})$",
  maxLength: 32,
} as const;
const GOLDSRC_BAN_ID_PARAM = {
  type: "string",
  pattern: "^(?:STEAM_[0-5]:[01]:[0-9]{1,10}|VALVE_[0-9A-Za-z_:-]{1,32})$",
  maxLength: 40,
} as const;
const SQUAD_ONLINE_ID_PARAM = {
  type: "string",
  pattern: "^(?:[0-9a-f]{32}|[0-9]{17})$",
  maxLength: 32,
} as const;
const STEAM64_ID_PARAM = {
  type: "string",
  pattern: "^[0-9]{17}$",
  maxLength: 17,
} as const;
const CONAN_PLATFORM_ID_PARAM = {
  type: "string",
  pattern: "^[A-Za-z0-9_-]{4,64}$",
  maxLength: 64,
} as const;
const PALWORLD_STEAM_ID_PARAM = {
  type: "string",
  pattern: "^(?:steam_)?[0-9]{17}$",
  maxLength: 23,
} as const;
const PLAYER_NAME_PARAM = {
  type: "string",
  pattern: "^[^\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]*$",
  maxLength: 64,
} as const;
const BAN_PAGE_PARAM = { type: "integer", min: 1, max: 40 } as const;
const ARMA_PLAYER_PARAMS = { playerId: ARMA_PLAYER_ID, playerName: PLAYER_NAME_PARAM } as const;
const SOURCE_PLAYER_PARAMS = { playerId: SOURCE_USER_ID, playerName: PLAYER_NAME_PARAM } as const;
const CS2_PLAYER_PARAMS = { playerId: CS2_SLOT_ID, playerName: PLAYER_NAME_PARAM } as const;
const UUID_PLAYER_PARAMS = { playerId: UUID_ID_PARAM, playerName: PLAYER_NAME_PARAM } as const;
const SLOT_PLAYER_PARAMS = { playerId: SLOT_PLAYER_ID, playerName: PLAYER_NAME_PARAM } as const;
const COD4X_PLAYER_PARAMS = { playerId: COD4X_SLOT_ID, playerName: PLAYER_NAME_PARAM } as const;
const SQUAD_PLAYER_PARAMS = {
  playerId: SQUAD_ONLINE_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const;
const STEAM64_PLAYER_PARAMS = {
  playerId: STEAM64_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const;
const CONAN_PLAYER_PARAMS = {
  playerId: CONAN_PLATFORM_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const;
const PALWORLD_PLAYER_PARAMS = {
  playerId: PALWORLD_STEAM_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const;
const NAME_ID_PLAYER_PARAMS = {
  playerId: GAME_RCON_NAME_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const;
const ID_NO_BANS = [
  "announce",
  "players.ban",
  "players.ban-permanent",
  "bans.list",
  "bans.remove",
] as const;

/**
 * The RCON dialects (spec FR-9101, FR-9150; ADR 0043, the 2026-12-17 and 2026-12-26 amendments):
 * each dialect names its protocol, transport, Docker availability, LinuxGSM scripts, id shapes,
 * moderation handlers (with their game permissions and parameter bounds), and unsupported
 * capabilities. Read by the plan's schema here, by {@link gameRconPermission}, by
 * {@link gameControlHandlerParams}, and by the agents' dialects, whose own copy a parity test
 * compares.
 */
export const GAME_RCON_DIALECTS = {
  "arma-reforger": {
    protocol: "bercon",
    transport: "udp",
    docker: true,
    nativeServerScripts: ["armarserver"],
    configFile: "armarserver_config.json",
    playerId: ARMA_PLAYER_ID,
    banId: UUID_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: ARMA_PLAYER_PARAMS },
      "players.ban": {
        permission: "admin",
        params: {
          ...ARMA_PLAYER_PARAMS,
          durationSeconds: { type: "integer", min: 60, max: 31_536_000 },
        },
      },
      "players.ban-permanent": { permission: "admin", params: ARMA_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: { page: BAN_PAGE_PARAM } },
      "bans.remove": {
        permission: "admin",
        params: { identityId: UUID_ID_PARAM, page: BAN_PAGE_PARAM },
      },
    },
    unsupported: ["announce"],
  },
  "minecraft-java": {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["mcserver", "pmcserver"],
    playerId: UUID_ID_PARAM,
    banId: UUID_ID_PARAM,
    banListFile: "banned-players.json",
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: UUID_PLAYER_PARAMS },
      "players.ban-permanent": { permission: "admin", params: UUID_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: {} },
      "bans.remove": { permission: "admin", params: { identityId: UUID_ID_PARAM } },
    },
    unsupported: ["announce", "players.ban"],
  },
  quake3: {
    protocol: "quake",
    transport: "udp",
    docker: false,
    nativeServerScripts: ["q3server"],
    playerId: SLOT_PLAYER_ID,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: SLOT_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  rtcw: {
    protocol: "quake",
    transport: "udp",
    docker: false,
    nativeServerScripts: ["rtcwserver"],
    playerId: SLOT_PLAYER_ID,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: SLOT_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  "enemy-territory": {
    protocol: "quake",
    transport: "udp",
    docker: false,
    nativeServerScripts: ["etlserver", "wetserver"],
    playerId: SLOT_PLAYER_ID,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
    },
    unsupported: [
      "announce",
      "players.kick",
      "players.ban",
      "players.ban-permanent",
      "bans.list",
      "bans.remove",
    ],
  },
  quake2: {
    protocol: "quake",
    transport: "udp",
    docker: false,
    nativeServerScripts: ["q2server"],
    playerId: SLOT_PLAYER_ID,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: SLOT_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  quakeworld: {
    protocol: "quakeworld",
    transport: "udp",
    docker: false,
    nativeServerScripts: ["qwserver"],
    playerId: ARMA_PLAYER_ID,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: ARMA_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  cod4x: {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["cod4server"],
    playerId: COD4X_SLOT_ID,
    banId: COD4X_BAN_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: COD4X_PLAYER_PARAMS },
      "players.ban": {
        permission: "admin",
        params: {
          ...COD4X_PLAYER_PARAMS,
          durationSeconds: { type: "integer", min: 60, max: 2_592_000 },
        },
      },
      "players.ban-permanent": { permission: "admin", params: COD4X_PLAYER_PARAMS },
      "bans.remove": { permission: "admin", params: { identityId: COD4X_BAN_ID_PARAM } },
    },
    unsupported: ["announce", "bans.list"],
  },
  rust: {
    protocol: "webrcon",
    transport: "tcp",
    docker: false,
    nativeServerScripts: ["rustserver"],
    playerId: STEAM64_ID_PARAM,
    banId: STEAM64_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: STEAM64_PLAYER_PARAMS },
      "players.ban-permanent": { permission: "admin", params: STEAM64_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: {} },
      "bans.remove": { permission: "admin", params: { identityId: STEAM64_ID_PARAM } },
    },
    unsupported: ["announce", "players.ban"],
  },
  "source-engine": {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["tf2server", "cssserver", "csgoserver", "gmodserver", "l4d2server"],
    playerId: SOURCE_USER_ID,
    banId: SOURCE_BAN_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: SOURCE_PLAYER_PARAMS },
      "players.ban": {
        permission: "admin",
        params: {
          ...SOURCE_PLAYER_PARAMS,
          durationSeconds: { type: "integer", min: 60, max: 31_536_000 },
        },
      },
      "players.ban-permanent": { permission: "admin", params: SOURCE_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: {} },
      "bans.remove": { permission: "admin", params: { identityId: SOURCE_BAN_ID_PARAM } },
    },
    unsupported: ["announce"],
  },
  cs2: {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["cs2server"],
    playerId: CS2_SLOT_ID,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: CS2_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  squad: {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["squadserver", "squad44server"],
    playerId: SQUAD_ONLINE_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: SQUAD_PLAYER_PARAMS },
      "players.ban-permanent": { permission: "admin", params: SQUAD_PLAYER_PARAMS },
    },
    unsupported: ["announce", "players.ban", "bans.list", "bans.remove"],
  },
  ark: {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["arkserver"],
    playerId: STEAM64_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: STEAM64_PLAYER_PARAMS },
      "players.ban-permanent": { permission: "admin", params: STEAM64_PLAYER_PARAMS },
    },
    unsupported: ["announce", "players.ban", "bans.list", "bans.remove"],
  },
  sandstorm: {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["inssserver"],
    playerId: STEAM64_ID_PARAM,
    banId: STEAM64_ID_PARAM,
    banListFile: "Insurgency/Config/Server/Bans.json",
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: STEAM64_PLAYER_PARAMS },
      "players.ban-permanent": { permission: "admin", params: STEAM64_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: {} },
      "bans.remove": { permission: "admin", params: { identityId: STEAM64_ID_PARAM } },
    },
    unsupported: ["announce", "players.ban"],
  },
  factorio: {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["fctrserver"],
    playerId: GAME_RCON_NAME_ID_PARAM,
    banId: GAME_RCON_NAME_ID_PARAM,
    banListFile: "server-banlist.json",
    nameArg: {
      allowedPattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$",
      encode: { style: "bare" },
      compare: "case-insensitive",
    },
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: NAME_ID_PLAYER_PARAMS },
      "players.ban-permanent": { permission: "admin", params: NAME_ID_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: {} },
      "bans.remove": { permission: "admin", params: { identityId: GAME_RCON_NAME_ID_PARAM } },
    },
    unsupported: ["announce", "players.ban"],
  },
  zomboid: {
    protocol: "source",
    transport: "tcp",
    docker: true,
    nativeServerScripts: ["pzserver"],
    playerId: GAME_RCON_NAME_ID_PARAM,
    nameArg: {
      allowedPattern: '^[^\\x00-\\x1F\\x7F"\\\\;]{1,64}$',
      encode: { style: "quoted", quote: '"' },
      compare: "case-insensitive-substring",
      rejectPatterns: ["^-.*$"],
    },
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: NAME_ID_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  goldsrc: {
    protocol: "goldsrc",
    transport: "udp",
    docker: false,
    nativeServerScripts: [
      "ahlserver",
      "bbserver",
      "bdserver",
      "csserver",
      "csczserver",
      "dmcserver",
      "dodserver",
      "hldmserver",
      "nsserver",
      "opforserver",
      "ricochetserver",
      "svenserver",
      "tfcserver",
      "tsserver",
      "vsserver",
    ],
    playerId: SOURCE_USER_ID,
    banId: GOLDSRC_BAN_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: SOURCE_PLAYER_PARAMS },
      "players.ban": {
        permission: "admin",
        params: {
          ...SOURCE_PLAYER_PARAMS,
          durationSeconds: { type: "integer", min: 60, max: 31_536_000 },
        },
      },
      "players.ban-permanent": { permission: "admin", params: SOURCE_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: {} },
      "bans.remove": { permission: "admin", params: { identityId: GOLDSRC_BAN_ID_PARAM } },
    },
    unsupported: ["announce"],
  },
  battleye: {
    protocol: "bercon",
    transport: "udp",
    docker: true,
    nativeServerScripts: ["arma3server", "dayzserver"],
    playerId: GAME_RCON_NAME_ID_PARAM,
    banId: GAME_RCON_NAME_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: NAME_ID_PLAYER_PARAMS },
      "players.ban": {
        permission: "admin",
        params: {
          ...NAME_ID_PLAYER_PARAMS,
          durationSeconds: { type: "integer", min: 60, max: 31_536_000 },
        },
      },
      "players.ban-permanent": { permission: "admin", params: NAME_ID_PLAYER_PARAMS },
      "bans.list": { permission: "admin", params: {} },
      "bans.remove": { permission: "admin", params: { identityId: GAME_RCON_NAME_ID_PARAM } },
    },
    unsupported: ["announce"],
  },
  conan: {
    protocol: "source",
    transport: "tcp",
    docker: false,
    nativeServerScripts: ["ceserver"],
    playerId: CONAN_PLATFORM_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: CONAN_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  palworld: {
    protocol: "source",
    transport: "tcp",
    docker: false,
    nativeServerScripts: ["pwserver"],
    playerId: PALWORLD_STEAM_ID_PARAM,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: PALWORLD_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
  "seven-days": {
    protocol: "telnet",
    transport: "tcp",
    docker: false,
    nativeServerScripts: ["sdtdserver"],
    playerId: SOURCE_USER_ID,
    handlers: {
      "players.list": { permission: "monitor", params: {} },
      "players.kick": { permission: "admin", params: SOURCE_PLAYER_PARAMS },
    },
    unsupported: [...ID_NO_BANS],
  },
} as const satisfies Readonly<Record<string, GameRconDialect>>;

export type GameRconDialectId = keyof typeof GAME_RCON_DIALECTS;

/** The dialects' ids, in {@link GAME_RCON_DIALECTS}' order. */
export const GAME_RCON_DIALECT_IDS = Object.keys(GAME_RCON_DIALECTS) as [
  GameRconDialectId,
  ...GameRconDialectId[],
];

const GAME_RCON_DIALECT_LIST = GAME_RCON_DIALECT_IDS.join(", ");

export const GameRconDialectSchema = z.enum(GAME_RCON_DIALECT_IDS, {
  error: `must be one of: ${GAME_RCON_DIALECT_LIST}, the RCON dialects built into the agent; leave it out for console-command alone`,
});

/**
 * RCON's settings: the port the game listens on for RCON (inside its container in Docker, on the
 * loopback address natively), the app variable holding its password, which design adds to
 * `app.env` as a generated secret, and optionally the protocol and the dialect.
 */
export const GameServerRconSchema = z
  .strictObject({
    /**
     * RCON's port: TCP for `source`, UDP for `bercon` (spec FR-9103). Reached only on the agent's
     * private network in Docker and on the loopback address natively; never a public port, but for
     * the bare-metal games whose console answers on the game's own (`LINUXGSM_RCON_GAMES`, #601).
     */
    port: PortSchema,
    /** The app variable the game reads RCON's password from, such as `RCON_PASSWORD`. */
    passwordVar: EnvVarNameSchema,
    /**
     * The protocol RCON speaks, one of {@link GAME_RCON_PROTOCOLS} (spec FR-9101). Left out, it is
     * `source`, today's behaviour, and nothing writes a default. Read by the game agents through
     * the bounds manifest.
     */
    protocol: GameRconProtocolSchema.optional(),
    /**
     * The game's command set, one of {@link GAME_RCON_DIALECTS} (spec FR-9101): needed for the
     * moderation handlers, and for `rcon` without `console: rcon` or `commands`. `protocol` must
     * name the dialect's protocol. Read by the game agents through the bounds manifest.
     */
    dialect: GameRconDialectSchema.optional(),
    /**
     * With `console: linuxgsm` in Docker only (#666): `console-command` goes over RCON instead of
     * the game's tmux session, so the reply carries the game's answer. It needs no dialect, and
     * takes {@link DOCKER_COMMAND_RCON_PROTOCOLS} too. Only `true` or left out. Read by the Docker
     * game agent through the bounds manifest.
     */
    commands: z
      .literal(true, {
        error:
          "must be true, or left out: true sends console commands over RCON and returns the game's answer",
      })
      .optional(),
    /**
     * In Docker, with `source`: the game's answers don't carry the command's packet id but 0 or the
     * login's (Palworld, Conan Exiles, HumanitZ), so the agent takes those too. Other games send
     * unasked packets with these ids, so it is only `true` or left out, and never a default. A
     * dialect says it by itself ({@link gameRconZeroId}). Read by the Docker game agent through the
     * bounds manifest.
     */
    zeroId: z
      .literal(true, {
        error:
          "must be true, or left out: true is only for a game whose RCON answers have packet id 0 or the login's, such as Palworld",
      })
      .optional(),
  })
  .superRefine((rcon, ctx) => {
    if (rcon.zeroId !== undefined && (rcon.protocol ?? "source") !== "source") {
      ctx.addIssue({
        code: "custom",
        path: ["zeroId"],
        message: `is only for protocol: source, and this one is ${rcon.protocol}; remove zeroId, or set protocol: source`,
      });
    } else if (rcon.zeroId !== undefined && rcon.dialect !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["zeroId"],
        message: `can't be set with dialect ${rcon.dialect}, which already says how its game answers; remove zeroId`,
      });
    }
    if (rcon.dialect === undefined) return;
    const speaks = GAME_RCON_DIALECTS[rcon.dialect].protocol;
    if (rcon.protocol !== speaks) {
      ctx.addIssue({
        code: "custom",
        path: ["protocol"],
        message: `is ${rcon.protocol ?? "left out, which means source"}, but dialect ${rcon.dialect} speaks ${speaks}; set protocol: ${speaks}`,
      });
    }
  });
export type GameServerRcon = z.output<typeof GameServerRconSchema>;

/**
 * Whether the answers of `rcon`'s game carry id 0 or the login's instead of the command's:
 * `rcon.zeroId`, or a dialect whose games are marked so in `LINUXGSM_RCON_GAMES`. Read by the
 * Docker game agent's renderer; on bare metal the game's entry says it.
 */
export function gameRconZeroId(
  rcon: Pick<GameServerRcon, "dialect" | "zeroId"> | undefined,
): boolean {
  if (rcon?.dialect === undefined) return rcon?.zeroId === true;
  const { nativeServerScripts }: GameRconDialect = GAME_RCON_DIALECTS[rcon.dialect];
  return (nativeServerScripts ?? []).some((script) => linuxGsmRconGame(script)?.zeroId === true);
}

/**
 * Checks `rcon` against `console` (plan.md D1), for the plan's agent and the declared app's `game`:
 * `console: rcon` requires `rcon`; any other console takes `rcon` only with a dialect, for
 * controls, or in Docker `console: linuxgsm` with `rcon.commands` (#666). Runtime rules are
 * {@link checkGameRuntime}'s and {@link checkGameRconRuntime}'s.
 */
export function checkGameRcon(
  game: {
    readonly runtime?: GameServerRuntime | undefined;
    readonly console?: GameServerConsole | undefined;
    readonly rcon?: GameServerRcon | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
  if (game.rcon?.commands === true) {
    // On bare metal without console: rcon, checkGameRconRuntime says that it is for Docker.
    if (game.console === "linuxgsm" || (game.runtime === "linuxgsm" && game.console !== "rcon")) {
      return;
    }
    ctx.addIssue({
      code: "custom",
      path: ["rcon", "commands"],
      message:
        game.console === "rcon"
          ? "can't be set with console: rcon, which already sends console commands over RCON and returns the game's answer; remove commands"
          : "works only with console: linuxgsm; set console: linuxgsm for a LinuxGSM image, or for another image with RCON set console: rcon and remove commands",
    });
    return;
  }
  if (game.console === "rcon" && game.rcon === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["rcon"],
      message:
        "is required with console: rcon: the port the game listens on for RCON and the variable holding its password, such as { port: 25575, passwordVar: RCON_PASSWORD }",
    });
  } else if (
    game.console !== "rcon" &&
    game.rcon !== undefined &&
    game.rcon.dialect === undefined
  ) {
    const where =
      game.console === undefined ? "without console: rcon" : `with console: ${game.console}`;
    ctx.addIssue({
      code: "custom",
      path: ["rcon"],
      // A plan without the new fields keeps today's message.
      message:
        game.rcon.protocol === undefined
          ? "is only for console: rcon; remove it, or set console: rcon"
          : `serves only controls ${where}, and they need its dialect; set rcon.dialect (${GAME_RCON_DIALECT_LIST}) with its protocol, ${game.console === "attach" ? "set console: rcon, " : ""}or remove rcon`,
    });
  }
}

/**
 * The query protocols the game-server agent speaks to read player counts (feature 090, ADR 0043
 * 2026-12-17 amendment): `a2s` is Valve's A2S_INFO, which Arma Reforger and Source games answer.
 * An agent that meets a protocol it doesn't speak sends nothing.
 */
export const GAME_QUERY_PROTOCOLS = ["a2s"] as const;

const GAME_QUERY_PROTOCOL_LIST = GAME_QUERY_PROTOCOLS.join(", ");

export const GameQueryProtocolSchema = z.enum(GAME_QUERY_PROTOCOLS, {
  error: (issue) =>
    issue.input === undefined
      ? `is required: ${GAME_QUERY_PROTOCOL_LIST}, the query protocol OpsCrew speaks; for a game that answers none, remove query`
      : `must be one of: ${GAME_QUERY_PROTOCOL_LIST}, the query protocols OpsCrew speaks; for a game that answers none of them, remove query`,
});
export type GameQueryProtocol = z.output<typeof GameQueryProtocolSchema>;

const GAME_QUERY_PORT_RANGE =
  "must be 1 to 65535: the port the game answers queries on (inside its container in Docker, on the server natively), such as 17777 for Arma Reforger";

/**
 * How the agent reads the game's player counts, capacity and map while answering `status`
 * (`gameServer.agent.query`, feature 090). Read through the bounds manifest by both agents (the
 * native one on the loopback address, the Docker one over the `game-query` network); the plan's
 * hash binds it. It has no defaults: the owner approves the protocol and the port with the plan.
 */
export const GameServerQuerySchema = z.strictObject(
  {
    /** The query protocol the game answers, one of {@link GAME_QUERY_PROTOCOLS}. */
    protocol: GameQueryProtocolSchema,
    /**
     * The UDP port the game answers queries on: inside its container in Docker, on the server
     * natively. Not a public port; OpsCrew opens nothing for it.
     */
    port: z
      .int({
        error: (issue) =>
          issue.input === undefined
            ? "is required: the port the game answers queries on, 1 to 65535, such as 17777 for Arma Reforger"
            : "must be a whole number from 1 to 65535: the port the game answers queries on, such as 17777",
      })
      .min(1, GAME_QUERY_PORT_RANGE)
      .max(65535, GAME_QUERY_PORT_RANGE),
  },
  {
    error: (issue) => {
      if (issue.code === "unrecognized_keys") {
        return `takes only protocol and port; remove ${issue.keys.join(", ")}`;
      }
      if (issue.code === "invalid_type") {
        return "must be { protocol: a2s, port: <the game's query port> }, or left out";
      }
      return undefined;
    },
  },
);
export type GameServerQuery = z.output<typeof GameServerQuerySchema>;

/**
 * The folder holding the game's tmux folder in a LinuxGSM image (`/tmp/tmux-<uid>`, for the
 * game's user: the deploy user with `console: linuxgsm`, whose UID only the server knows), which
 * the console relay shares; `appDataPath` must stay apart from it.
 */
export const GAME_APP_TMUX_ROOT = "/tmp";

/** True when two normalized absolute container paths are equal or one is inside the other. */
export function containerPathsOverlap(a: string, b: string): boolean {
  const na = normalizeContainerPath(a);
  const nb = normalizeContainerPath(b);
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/** Default minimum interval (seconds) between `game-update` runs. */
export const DEFAULT_GAME_UPDATE_MIN_INTERVAL_SECONDS = 300;

/** Default minimum free disk space (MB) required before a `game-update` or `world-backup`. */
export const DEFAULT_GAME_MIN_FREE_DISK_MB = 1024;

/** Default maximum number of world backup archives retained by the game-server agent. */
export const DEFAULT_GAME_BACKUP_MAX_COUNT = 10;

/** Strictly allowed characters in each path segment (prevents `$` Compose interpolation, `:`, `,`, whitespace). */
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** A folder of a `root: home` path: the same characters, with single spaces between them. */
const SAFE_HOME_FOLDER = /^[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*$/;

/** Directory names forbidden at ANY path segment (case-insensitive). */
const FORBIDDEN_PATH_SEGMENTS = new Set([".ssh", ".git", "secrets"]);

/**
 * Top-level OpsCrew runtime names forbidden for `dataDir` so a game container can never mount
 * OpsCrew's own proxy Caddyfile, agent scripts, env files, or backup folders (review-177 N3).
 */
export const RESERVED_GAME_DATA_DIRS = new Set([
  "game-agent",
  "agent",
  "edge",
  "services",
  "tls",
  "opscrew",
  "game-backups",
  "game-control",
  "backups",
  "crontab",
  "compose.yaml",
  "game-config-recovery",
]);

/** Supported key=value configuration file extensions for `writableConfigs[].path` (review-177 S5). */
export const ALLOWED_GAME_CONFIG_EXTENSIONS = [
  ".properties",
  ".ini",
  ".cfg",
  ".conf",
  ".txt",
] as const;

export { GAME_CONFIG_FORMATS, type GameConfigFormat };

/**
 * The extensions each typed format fits (spec FR-8902 and FR-8960). Read by the plan's schema,
 * which checks a typed entry's path against its format; exported so the game agents' own copy is
 * tested against it.
 */
export const GAME_CONFIG_FORMAT_EXTENSIONS: Readonly<Record<GameConfigFormat, readonly string[]>> =
  {
    json: [".json", ".eco", ".config"],
    ini: [".ini", ".cfg", ".conf"],
    properties: [".properties"],
    keyvalue: [".properties", ".ini", ".cfg", ".conf", ".txt"],
    cvars: [".cfg", ".con"],
    xml: [".xml", ".conf"],
    yaml: [".yml", ".yaml", ".txt"],
    armacfg: [".cfg"],
    sii: [".sii", ".cfg"],
    toml: [".toml"],
    lua: [".lua", ".cfg"],
    unturned: [".txt"],
    miniyaml: [".yaml"],
  };

/**
 * The folders a typed entry's `path` may start from (spec FR-8965): `data`, the game's data, and
 * `home`, a native game user's home folder (`/srv/gamesrv/<app>`), for the games that keep their
 * settings there. Read by the plan's schema and by both agents.
 */
export const GAME_CONFIG_ROOTS = ["data", "home"] as const;

export type GameConfigRoot = (typeof GAME_CONFIG_ROOTS)[number];

/** The formats with their own true and false, where a boolean takes no `text` (spec FR-8960). */
const OWN_BOOLEAN_FORMATS: ReadonlySet<GameConfigFormat> = new Set(["json", "toml", "lua"]);

/**
 * True when a boolean field of a `format` file may give its two spellings in `text`. Read by the
 * plan's schema and SecOps.
 */
export function gameConfigTakesBooleanText(format: GameConfigFormat): boolean {
  return !OWN_BOOLEAN_FORMATS.has(format);
}

/** Why `text` is refused where {@link gameConfigTakesBooleanText} is false. */
export const GAME_CONFIG_BOOLEAN_TEXT_ISSUE =
  "is not for json, toml and lua files, which have their own true and false; remove text";

/** The formats whose names a game, or its engine, matches without regard to letter case. */
const CASELESS_FORMATS: ReadonlySet<GameConfigFormat> = new Set([
  "ini",
  "cvars",
  "armacfg",
  "sii",
  "unturned",
]);

/**
 * A pointer's tokens as the overlap checks compare them: in lower case for `ini`, `cvars`,
 * `armacfg`, `sii` and `unturned`, whose names match without regard to case. Read by the plan's schema and
 * SecOps.
 */
export function comparedGameConfigTokens(
  tokens: readonly string[],
  format: GameConfigFormat,
): string[] {
  return tokens.map((token) => (CASELESS_FORMATS.has(format) ? token.toLowerCase() : token));
}

/**
 * The typed grants' limits (spec FR-8903, FR-8904, FR-8908; research.md R9). They keep the bounds
 * manifest under about 48 KiB and the largest read reply about 31 KiB (its fields are capped per request), under both agents' 64 KiB
 * limits. Read by the plan's schema here; the agents get the checked grants in the manifest.
 */
export const GAME_CONFIG_LIMITS = {
  /** Typed files per plan. */
  typedFiles: 8,
  /** Fields per typed file. */
  fieldsPerFile: 200,
  /** Fields one patch sets or one read names (FR-8923, FR-8985); a read without names answers as many. */
  fieldsPerRequest: 50,
  /** Characters (printable ASCII, so also bytes) per pointer. */
  pointerLength: 256,
  /** Tokens per pointer into nested members, elements or blocks. */
  pointerTokens: 8,
  /** A `string` field's largest `maxLength`, in UTF-8 bytes. */
  stringBytes: 256,
  /** Values per `enum`. */
  enumValues: 32,
  /** Characters per `enum` value. */
  enumValueLength: 64,
  /** The JSON of all `writableConfigs` stays below this many bytes when a typed entry is there. */
  writableConfigsJsonBytes: 40 * 1024,
} as const;

/**
 * LinuxGSM's own config folders (case-insensitive). LinuxGSM reads the files inside them as shell
 * scripts, so a key=value line written there would run as a command.
 */
const LINUXGSM_CONFIG_SEGMENTS = new Set(["lgsm", "config-lgsm"]);

/**
 * Folders whose files the system reads as commands or settings (case-insensitive): tmux's config
 * folder, systemd's user units, temporary files and login environment, pip's and GnuPG's settings (`pip` or `.pip`,
 * `gnupg` or `.gnupg`). In a LinuxGSM image the data folder is the
 * game user's home, so `.config/<name>/` there is read by the system, not by the game.
 */
const SYSTEM_CONFIG_SEGMENTS = new Set([
  "tmux",
  "environment.d",
  "systemd",
  "user-tmpfiles.d",
  "pip",
  ".pip",
  "gnupg",
  ".gnupg",
]);

/** LinuxGSM's secrets file prefix (`secrets-common.cfg`, `secrets-<instance>.cfg`), case-insensitive. */
const LINUXGSM_SECRETS_PREFIX = "secrets-";

/** Exact filenames forbidden regardless of directory (case-insensitive). */
const FORBIDDEN_BASENAMES = new Set([
  ".env",
  ".netrc",
  "authorized_keys",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "secrets",
]);

/** Forbidden filename prefixes (case-insensitive). */
const FORBIDDEN_BASENAME_PREFIXES = [
  ".env.",
  "secrets.",
  "id_rsa.",
  "id_ed25519.",
  "id_ecdsa.",
] as const;

/** Forbidden filename extensions (case-insensitive). */
const FORBIDDEN_BASENAME_EXTENSIONS = [".env", ".pem", ".key", ".p12", ".pfx", ".jks"] as const;

/** Exact identifier tokens (case-insensitive) that mark a secret-shaped configuration key (ADR 0043 D6). */
const SECRET_KEY_TOKENS = new Set([
  "PASSWORD",
  "PASSWD",
  "PASS",
  "PW",
  "PWD",
  "SECRET",
  "SECRETS",
  "TOKEN",
  "TOKENS",
  "KEY",
  "KEYS",
  "AUTH",
  "OAUTH",
  "CREDENTIAL",
  "CREDENTIALS",
  "PRIVATE",
  "PRIVKEY",
  "APIKEY",
  "SALT",
  "WEBHOOK",
  "DSN",
  "COOKIE",
  "COOKIES",
  "SESSION",
  "SESSIONS",
  "CERT",
  "CERTIFICATE",
]);

/** Unambiguous lowercase substrings that mark a secret-shaped configuration key even without separators. */
const SECRET_KEY_SUBSTRINGS = [
  "password",
  "passwd",
  "secret",
  "token",
  "credential",
  "apikey",
  "privkey",
  "privatekey",
  "authkey",
  "webhook",
  "passcode",
  "passphrase",
  // Minecraft's chat filter: its value can hold the filter service's API key.
  "text-filtering-config",
] as const;

/**
 * Splits a config key into uppercase identifier tokens across punctuation (`_`, `-`, `.`, `/`, `:`,
 * whitespace) and camelCase boundaries.
 */
function keyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toUpperCase());
}

/**
 * The names whose word Session alone doesn't make them secret-shaped (spec FR-8966): ARK's server
 * name and player limit are in them. A name may end in one after a `/` or a `.`, as Unreal's section
 * `/Script/Engine.GameSession` does. Exported so the server agent's copy is tested against it.
 */
export const HARMLESS_SESSION_NAMES = ["SessionName", "SessionSettings", "GameSession"] as const;

/** `key` without a harmless Session name at its end, so the rest of it is still checked. */
function withoutHarmlessSession(key: string): string {
  const name = HARMLESS_SESSION_NAMES.find((harmless) => key.endsWith(harmless));
  if (name === undefined) return key;
  const rest = key.slice(0, -name.length);
  return rest === "" || rest.endsWith("/") || rest.endsWith(".") ? rest : key;
}

/**
 * Ordinary words that end in `PASS` (`TREPASS` is how Project Zomboid writes it). Only a whole name
 * part counts: `lobbypass` is a password. Exported so the server agent's copy is tested against it.
 */
export const ORDINARY_GAME_CONFIG_PASS_WORDS: ReadonlySet<string> = new Set([
  ...["BYPASS", "COMPASS", "ENCOMPASS", "GYROCOMPASS", "ASTROCOMPASS", "TRESPASS", "TREPASS"],
  ...["OVERPASS", "UNDERPASS", "SURPASS"],
]);

/** The words {@link isSecretGameConfigKey} reads, exported so the server agent's copy is tested against them. */
export const SECRET_GAME_CONFIG_KEY_TOKENS: ReadonlySet<string> = SECRET_KEY_TOKENS;
/** The substrings {@link isSecretGameConfigKey} reads, exported for the same parity test. */
export const SECRET_GAME_CONFIG_KEY_SUBSTRINGS: readonly string[] = SECRET_KEY_SUBSTRINGS;

/**
 * True when `key` has a secret-shaped name (ADR 0043 D6: `PASSWORD`, `PASS`, `PW`, `PWD`, `SECRET`,
 * `TOKEN`, `KEY`, `AUTH`, `CREDENTIAL`, `PRIVATE`, `SALT`, `WEBHOOK`, `DSN`, `COOKIE`, `SESSION`,
 * `CERT`, `RCON_PASSWORD`, `ADMIN_PASSWORD`, `API_KEY`, or any name part ending in `PASS` or `PW`).
 * The names of {@link HARMLESS_SESSION_NAMES} are not, nor are the name parts of
 * {@link ORDINARY_GAME_CONFIG_PASS_WORDS}, as in `Bypass_Buildable_Placement`.
 */
export function isSecretGameConfigKey(key: string): boolean {
  return holdsSecretWord(withoutHarmlessSession(key));
}

function holdsSecretWord(name: string): boolean {
  const lower = name.toLowerCase();
  if (SECRET_KEY_SUBSTRINGS.some((sub) => lower.includes(sub))) return true;
  return keyTokens(name).some(
    (token) =>
      SECRET_KEY_TOKENS.has(token) ||
      (token.endsWith("PASS") && !ORDINARY_GAME_CONFIG_PASS_WORDS.has(token)) ||
      token.endsWith("PW"),
  );
}

/** The same for a control's parameter, which is no setting of a game, so `bypass` counts too. */
export function isSecretGameControlParam(name: string): boolean {
  return isSecretGameConfigKey(name) || keyTokens(name).some((token) => token.endsWith("PASS"));
}

/**
 * The same for the name of an `ini` section, which may also end in `GameSession` or `SaveSession`
 * after a game's own name (spec FR-8966), as `/Script/Mordhau.MordhauGameSession` does. What is
 * before it is still checked, and so is every key in the section.
 */
function isSecretGameConfigSection(section: string): boolean {
  const own = /(?:Game|Save)Session$/;
  return own.test(section)
    ? holdsSecretWord(section.replace(own, ""))
    : isSecretGameConfigKey(section);
}

/**
 * Name parts that keep a typed field `read` (spec FR-8906): network endpoints, code, locations,
 * content loaded, and whom the server trusts or connects to. A name part's singular counts too. A
 * name check backing up the owner's review of the plan, not a boundary.
 */
const READ_ONLY_NAME_PARTS = new Set([
  "PORT",
  "IP",
  "ADDRESS",
  "BIND",
  "HOST",
  "URL",
  "URI",
  "ENDPOINT",
  "RCON",
  "QUERY",
  "EXEC",
  "CMD",
  "COMMAND",
  "SCRIPT",
  "PATH",
  "DIR",
  "DIRECTORY",
  "FOLDER",
  "FILE",
  "MOD",
  "MODS",
  "PLUGIN",
  "PLUGINS",
  "WORKSHOP",
  ...[
    "EXE",
    "EXES",
    "EXECUTABLE",
    "DLL",
    "LIBRARY",
    "ADDON",
    "MODULE",
    "ARG",
    "ARGS",
    "ARGV",
    "FILENAME",
  ],
  // The variables of Quake's file system: where it reads from, and the mod it loads (`fs_game`).
  "FS",
  ...["PROXY", "DATABASE", "CONNECTIONSTRING"],
]);

/**
 * Endings that mark a compound name part as read-only too (`serverport`, `rconport`, `queryport`),
 * while `hostname` and `gamemode` stay editable.
 */
const READ_ONLY_NAME_ENDINGS = [
  ...["PORT", "HOST", "ADDRESS", "URL", "PATH", "DIR", "COMMAND", "CMD", "FILE"],
  ...["EXE", "DLL", "ARGS", "FILENAME", "SCRIPT"],
];

const DIGITS = /^[0-9]+$/;

/** Common game words the endings would catch, which stay editable (`crossplaySupport`). */
const EDITABLE_NAME_PARTS = new Set([
  "SUPPORT",
  "TELEPORT",
  "GHOST",
  "REPORT",
  "IMPORT",
  "EXPORT",
  "TRANSPORT",
  "VIEWPORT",
  "SPORT",
  "AIRPORT",
  "NADIR",
  ...["PASSPORT", "SEAPORT", "SPACEPORT", "HELIPORT", "SKYPORT", "HOVERPORT", "CARPORT"],
  ...["DEPORT", "RAPPORT", "HEADDRESS", "FOOTPATH", "EMPATH", "SOCIOPATH", "PSYCHOPATH"],
  ...["HURL", "FURL", "UNFURL", "DEFILE"],
  ...["TRANSCRIPT", "MANUSCRIPT", "SUBSCRIPT", "SUPERSCRIPT", "POSTSCRIPT", "CONSCRIPT"],
  ...["PRESCRIPT", "NONDESCRIPT"],
]);
/** The same for the end of a longer part (`talkingghosts`), where nothing else ends like them. */
const EDITABLE_NAME_ENDINGS = ["PROFILE", "GHOST", "SUPPORT", "TELEPORT", "TRANSPORT", "VIEWPORT"];

/**
 * A name that says who the admins or moderators are: `admin` as its last word, or before a word for a
 * list. In the middle of a sentence (`only_admins_can_pause`) it is a setting like another.
 */
const ADMINS =
  /(ADMIN|MODERATOR)S?(?: ?(?:STEAM|USER|PLAYER))?(?:$| ?(?:LIST|IDS?|UIDS?|GUIDS?|NAMES|USERS|PLAYERS|GROUPS|ACCOUNTS|FILES?)(?: |$))/;
/** What a server is started with, in one word or several: `launchOptions`, `JAVA_OPTS`. */
const START_OPTIONS = /(LAUNCH|JAVA|JVM|STARTUP) ?(?:OPTIONS?|OPTS?)(?: |$)/;
const wordsOf = (name: string): string =>
  readOnlyNameParts(name)
    .filter((part) => !DIGITS.test(part))
    .join(" ");

/**
 * Settings of an `armacfg` file that hold code the server runs, in lower case: Arma 3's and DayZ's
 * event handlers, whose names don't say so. Every other name that starts with `on` and a capital
 * letter is taken for one too.
 */
const ARMACFG_CODE = new Set([
  ...["onuserconnected", "onuserdisconnected", "onuserkicked", "doubleiddetected"],
  ...["onhackeddata", "onunsigneddata", "ondifferentdata", "regularcheck"],
  ...["onplayerjoinattempt", "onautoselectrole", "onplayerselectrole"],
]);

/**
 * `key`'s name parts for the read-only check: split at punctuation, camelCase and between letters
 * and digits (`QueryPort2` is QUERY, PORT, 2), with `IPv4`, `IPv6` and other `IPv` parts read as IP, and
 * `IPs` as one word.
 */
function readOnlyNameParts(key: string): string[] {
  return key
    .replace(/IPv/g, "Ipv")
    .replace(/(?<=[A-Z]{2})s(?![a-z])/g, "S")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .flatMap((token) => token.split(/(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/))
    .filter((part) => part.length > 0)
    .map((part) => part.toUpperCase())
    .map((part) => (part.startsWith("IPV") ? "IP" : part));
}

function isReadOnlyPart(part: string): boolean {
  return (
    READ_ONLY_NAME_PARTS.has(part) ||
    (!EDITABLE_NAME_PARTS.has(part) &&
      !EDITABLE_NAME_ENDINGS.some((end) => part.endsWith(end)) &&
      READ_ONLY_NAME_ENDINGS.some((end) => part.endsWith(end)))
  );
}

/** A name part without the ending of a plural: `PATHS`, `ADDRESSES` and `DIRECTORIES` too. */
const singular = (part: string): string =>
  part.replace(/IES$/, "Y").replace(/(?<=SS|X)ES$|(?<!S)S$/, "");

/** The name part of `key` that keeps its field read-only (spec FR-8906), if any. */
function readOnlyNamePart(key: string): string | undefined {
  const parts = readOnlyNameParts(key);
  const found = parts.map((part) => [part, singular(part)].find(isReadOnlyPart)).find(Boolean);
  if (found !== undefined) return found;
  const words = wordsOf(key);
  const [, who] = ADMINS.exec(words) ?? [];
  if (who !== undefined) return who;
  const [, start] = START_OPTIONS.exec(words) ?? [];
  if (start !== undefined) return `${start} OPTIONS`;
  const pair = parts.some(
    (part, at) => part === "CONNECTION" && singular(parts[at + 1] ?? "") === "STRING",
  );
  return pair ? "CONNECTION STRING" : undefined;
}

const READ_ONLY_REASON =
  "marks a port, address, command, code, file location, mod, admin, moderator or database that owners may not change";

/**
 * The name above a field that keeps it read-only whatever its own name is, and the part that does:
 * the nearest one that isn't digits for a field named with digits only (`/ports/1`), which says
 * nothing itself, or a list of admins or moderators (`/admins/bob`), as who is one is not a setting.
 */
function readOnlyCollection(
  tokens: readonly string[],
): { readonly name: string; readonly part: string } | undefined {
  const above = tokens.slice(0, -1);
  // A block of one admin (`/admin/level`) isn't a list of them.
  const admins = above.find((token) => {
    const words = wordsOf(token);
    return ADMINS.test(words) && !/(?:ADMIN|MODERATOR)$/.test(words);
  });
  if (admins !== undefined) {
    return { name: admins, part: ADMINS.exec(wordsOf(admins))?.[1] ?? "ADMIN" };
  }
  if (!DIGITS.test(tokens[tokens.length - 1] ?? "")) return undefined;
  const name = above.findLast((token) => !DIGITS.test(token));
  const part = name === undefined ? undefined : readOnlyNamePart(name);
  return name === undefined || part === undefined ? undefined : { name, part };
}

/** Whether owners may only read a typed field, or also change it (spec FR-8903). */
export const GAME_CONFIG_ACCESS = ["read", "read-write"] as const;

export type GameConfigAccess = (typeof GAME_CONFIG_ACCESS)[number];

/** Printable ASCII without `"` or `\`, the only characters a pointer may hold. */
const POINTER_CHARACTERS = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/;

const POINTER_CHARACTERS_MESSAGE = 'must be printable ASCII without " or \\; drop this field';

/** Why a pointer over 256 characters is refused. */
function pointerTooLong(pointer: string): string {
  return `is ${pointer.length} characters long, over the ${GAME_CONFIG_LIMITS.pointerLength} a pointer may have; drop this field`;
}

/** A `~` that doesn't start `~0` or `~1`, which RFC 6901 doesn't allow. */
const BAD_POINTER_ESCAPE = /~(?![01])/;

/**
 * Splits an RFC 6901 JSON Pointer into its tokens, unescaping `~1` to `/` and then `~0` to `~`.
 * Read by the plan's checks here and by the game agents' config adapters, which get only pointers
 * {@link gameConfigPointerIssue} accepted.
 * @throws Error when `pointer` doesn't start with `/` or uses `~` outside `~0` and `~1`.
 */
export function parseGameConfigPointer(pointer: string): string[] {
  if (!pointer.startsWith("/")) {
    throw new Error(`"${pointer}" is not a JSON Pointer to a value: it must start with /`);
  }
  if (BAD_POINTER_ESCAPE.test(pointer)) {
    throw new Error(`"${pointer}" uses ~ outside ~0 (for ~) and ~1 (for /)`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/**
 * Writes tokens as an RFC 6901 JSON Pointer, escaping `~` as `~0` and then `/` as `~1`: the inverse
 * of {@link parseGameConfigPointer}, for code that builds a pointer from member, section or key
 * names.
 */
export function formatGameConfigPointer(tokens: readonly string[]): string {
  return tokens.map((token) => `/${token.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

/**
 * Names a `cvars` pointer may not have (spec FR-8963), in lower case: console commands of the
 * engines that run a `server.cfg` (Source, GoldSrc, Quake, Battlefield, FiveM, SA-MP, Rust,
 * Teeworlds), which do something rather than hold a setting, and two settings that hold a
 * credential under a harmless name. Exported so the server agent's copy, which refuses them again,
 * is tested against it.
 */
export const GAME_CONFIG_CVARS_COMMANDS: ReadonlySet<string> = new Set([
  // Running other files, commands and code.
  ...["exec", "execifexists", "exec_async", "execwithwhitelist", "include", "run", "vstr"],
  ...["alias", "unalias", "bind", "unbind", "unbindall", "bindtoggle", "cmd", "wait", "defer"],
  ...["script", "script_execute", "script_reload_code", "lua_run", "lua_openscript", "ent_fire"],
  ...["plugin", "plugin_load", "plugin_unload", "meta", "sm", "loadfs", "reloadfs", "unloadfs"],
  ...["ensure", "start", "stop", "refresh", "restart", "quit", "exit", "killserver", "shutdown"],
  // Setting others.
  ...["set", "seta", "sets", "setu", "setr", "setinfo", "serverinfo", "localinfo", "toggle"],
  ...["incrementvar", "multvar", "cycle", "reset", "unset", "cvar_reset", "cvar_restart"],
  // Maps.
  ...["map", "devmap", "gamemap", "spmap", "spdevmap", "changelevel", "changelevel2", "changemap"],
  ...["map_restart", "map_rotate", "fast_restart", "nextmap", "maps", "load", "save", "loadgame"],
  // Players.
  ...["say", "say_team", "tell", "kick", "kickid", "kickall", "clientkick", "onlykick", "tempban"],
  ...["tempbanuser", "tempbanclient", "ban", "banid", "banuser", "banclient", "banip", "banaddr"],
  ...["unban", "unbanid", "unbanuser", "addip", "removeip", "removeid", "ownerid", "moderatorid"],
  ...[
    "removeowner",
    "removemoderator",
    "removeallids",
    "bot_add",
    "bot_kick",
    "god",
    "give",
    "status",
    "users",
    "stats",
  ],
  ...["add_ace", "add_principal", "remove_ace", "remove_principal"],
  // SourceMod's, and Oxide's and Carbon's for Rust.
  ...["sm_cvar", "sm_rcon", "sm_execcfg", "sm_kick", "sm_ban", "sm_addban", "sm_unban", "sm_map"],
  ...["oxide", "o", "c"].flatMap((mod) =>
    ["grant", "revoke", "group", "usergroup", "load", "unload", "reload"].map(
      (command) => `${mod}.${command}`,
    ),
  ),
  // Files, logs and connections.
  ...["server.writecfg", "server.readcfg", "server.stop", "server.restart", "server.save"],
  ...["writecfg", "readcfg", "tv_record", "tv_stoprecord"],
  ...["writeid", "writeip", "writeconfig", "host_writeconfig", "listid", "listip", "condump"],
  ...["log", "logaddress_add", "logaddress_add_http", "logaddress_del", "logaddress_delall"],
  ...["record", "stoprecord", "play", "screenshot", "echo", "echoln", "rem", "heartbeat"],
  ...["rcon", "connect", "reconnect", "disconnect", "endpoint_add_tcp", "endpoint_add_udp"],
  ...["load_server_icon", "add_vote", "clear_votes"],
  // Not commands: Steam's game server login token, and a database address with its password.
  ...["sv_setsteamaccount", "mysql_connection_string"],
]);

/** One element step of an `xml` pointer: the element's name, and the attribute that picks it. */
export interface GameConfigXmlStep {
  readonly element: string;
  readonly where?: { readonly attribute: string; readonly value: string };
}

/** What an `xml` pointer names: an element's text, or with `attribute` that attribute's value. */
export interface GameConfigXmlPath {
  readonly steps: readonly GameConfigXmlStep[];
  readonly attribute?: string;
}

const XML_ELEMENT_STEP =
  /^([A-Za-z_][A-Za-z0-9_.:-]*)(?:\[@([A-Za-z_][A-Za-z0-9_.:-]*)=([^[\]]+)\])?$/;
const XML_ATTRIBUTE_STEP = /^@([A-Za-z_][A-Za-z0-9_.:-]*)$/;

/**
 * Reads an `xml` pointer's tokens (spec FR-8962): element steps from the root, each `name` or
 * `name[@attribute=value]`, and at the end optionally `@attribute`; or `undefined` when they
 * aren't that. The server agent has the same function, tested against this one.
 */
export function parseGameConfigXmlTokens(tokens: readonly string[]): GameConfigXmlPath | undefined {
  const attribute = XML_ATTRIBUTE_STEP.exec(tokens[tokens.length - 1] ?? "")?.[1];
  const elements = attribute === undefined ? tokens : tokens.slice(0, -1);
  const steps: GameConfigXmlStep[] = [];
  for (const token of elements) {
    const [, element, by, value] = XML_ELEMENT_STEP.exec(token) ?? [];
    if (element === undefined) return undefined;
    steps.push({
      element,
      ...(by !== undefined && value !== undefined ? { where: { attribute: by, value } } : {}),
    });
  }
  if (steps.length === 0) return undefined;
  return { steps, ...(attribute !== undefined ? { attribute } : {}) };
}

/**
 * Every name in a pointer: its tokens, and in `xml` each step's element, attribute and value (the
 * whole tokens when a step isn't well formed, so it can't hide a name).
 */
function pointerNames(tokens: readonly string[], format: GameConfigFormat): string[] {
  const path = format === "xml" ? parseGameConfigXmlTokens(tokens) : undefined;
  if (path === undefined) return [...tokens];
  const names = path.steps.flatMap(({ element, where }) =>
    where === undefined ? [element] : [element, where.attribute, where.value],
  );
  return path.attribute === undefined ? names : [...names, path.attribute];
}

/**
 * The secret-shaped name in a pointer's tokens, wherever it is (spec FR-8905, FR-8962 and FR-8964):
 * a member, a section, a key, a packed value's member, or an XML element, attribute or selected
 * value. Read by {@link gameConfigPointerIssue} and SecOps.
 */
export function secretGameConfigName(
  tokens: readonly string[],
  format: GameConfigFormat,
): string | undefined {
  const inSection = format === "ini" && tokens.length > 1;
  return pointerNames(tokens, format).find((name, index) =>
    inSection && index === 0 ? isSecretGameConfigSection(name) : isSecretGameConfigKey(name),
  );
}

/**
 * The names that say what a field is, for the read-only check (spec FR-8906): the last token, or in
 * `xml` the last element, the value that selects it and the attribute.
 */
function ownNames(tokens: readonly string[], format: GameConfigFormat): string[] {
  const path = format === "xml" ? parseGameConfigXmlTokens(tokens) : undefined;
  if (path === undefined) return tokens.slice(-1);
  const last = path.steps[path.steps.length - 1];
  return [last?.element, last?.where?.value, path.attribute].filter((name) => name !== undefined);
}

/** A name in a file of assignments: `armacfg`, `lua` and a packed value's member. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A name in a `sii` file, whose attributes may hold dots. */
const SII_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
/** A setting's name in a `cvars` file. */
const CVARS_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;

/** The most tokens a pointer of each format has, and how it is written. */
function pointerDepthIssue(
  tokens: readonly string[],
  format: GameConfigFormat,
): string | undefined {
  switch (format) {
    case "json":
    case "yaml":
    case "toml":
    case "lua":
    case "armacfg":
    case "xml":
    case "unturned":
    case "miniyaml":
      return tokens.length > GAME_CONFIG_LIMITS.pointerTokens
        ? `names ${tokens.length} nested ${format === "json" ? "members" : "names"}, over the ${GAME_CONFIG_LIMITS.pointerTokens} ${/^[au]/.test(format) ? "an" : "a"} ${format} pointer may name; drop this field`
        : undefined;
    case "ini":
      return tokens.length > 3
        ? "must be /<key>, /<section>/<key>, or /<section>/<key>/<member> for one member of a packed value, in an ini file"
        : undefined;
    case "sii":
      return tokens.length > 2 ? "must be /<class>/<name> or /<name> in a sii file" : undefined;
    case "properties":
    case "keyvalue":
      return tokens.length > 1 ? `must be /<key> in a ${format} file` : undefined;
    case "cvars":
      return tokens.length > 1 ? "must be /<setting> in a cvars file" : undefined;
  }
}

/** Why `key` can't be a key on a line of an `ini`, `properties` or `keyvalue` file. */
function lineKeyIssue(key: string): string | undefined {
  return /[=:\s[\];#]/.test(key)
    ? `names the key "${key}", which holds =, :, a space, [, ], ; or #, so no line of a text file can set it; drop this field`
    : undefined;
}

/** The first token `allowed` doesn't match, as an issue. */
function nameIssue(
  tokens: readonly string[],
  allowed: RegExp,
  format: GameConfigFormat,
  characters: string,
): string | undefined {
  const bad = tokens.find((token) => !allowed.test(token));
  if (bad === undefined) return undefined;
  return /\[.*\]$/.test(bad)
    ? `names "${bad}", an array, and a field names one value; drop this field`
    : `names "${bad}", which isn't a name a ${format} file can hold (${characters}); fix the name, or drop this field`;
}

/** Why the tokens' names can't be in a `format` file, or `undefined` when they can. */
function pointerNameIssue(tokens: readonly string[], format: GameConfigFormat): string | undefined {
  const key = tokens[tokens.length - 1] ?? "";
  switch (format) {
    case "json":
      // A member may be named with digits only; the adapter goes through objects, never an array.
      return tokens.includes("-")
        ? 'names "-", an array index; a field names an object member, never an array element, so drop this field'
        : undefined;
    case "ini": {
      const [section, name] = tokens.length === 1 ? ["", key] : [tokens[0] ?? "", tokens[1] ?? ""];
      const issue = lineKeyIssue(name);
      if (issue !== undefined) return issue;
      if (section.includes("]")) {
        return `names the section "${section}", which holds ], so no [section] line can name it; drop this field`;
      }
      if (/^[+\-.!]/.test(name)) {
        return `names "${name}", whose leading ${name[0]} marks an Unreal list line rather than one value; drop this field`;
      }
      return tokens.length === 3
        ? nameIssue([key], IDENTIFIER, "ini", "a packed value's member has letters, digits and _")
        : undefined;
    }
    case "properties": {
      const issue = lineKeyIssue(key);
      if (issue !== undefined) return issue;
      return key.startsWith("!")
        ? `names "${key}", whose leading ! makes the line a comment in a properties file; drop this field`
        : undefined;
    }
    case "keyvalue": {
      const issue = lineKeyIssue(key);
      if (issue !== undefined) return issue;
      return key.startsWith("//")
        ? `names "${key}", whose leading // makes the line a comment in a keyvalue file; drop this field`
        : undefined;
    }
    case "cvars":
      // Rust takes its global commands with `global.` in front too.
      if (GAME_CONFIG_CVARS_COMMANDS.has(key.toLowerCase().replace(/^(?:global\.)+/, ""))) {
        return `names "${key}", which a game server runs as a console command or which holds a credential, so it can't be granted; drop this field`;
      }
      return nameIssue(tokens, CVARS_NAME, format, "letters, digits, _, ., : and -");
    case "xml": {
      const path = parseGameConfigXmlTokens(tokens);
      if (path === undefined) {
        return "must go from the root element to an attribute or an element's text, such as /ServerSettings/property[@name=ServerMaxPlayerCount]/@value or /config/maxplayers; fix the pointer, or drop this field";
      }
      const where = path.steps[path.steps.length - 1]?.where;
      return where !== undefined && where.attribute === path.attribute
        ? `selects its element by @${where.attribute}, the attribute it names, so a change would lose the element; select by another attribute, or drop this field`
        : undefined;
    }
    case "yaml":
      return tokens.includes("<<")
        ? 'names "<<", a merge key rather than one value; drop this field'
        : undefined;
    case "armacfg":
      return nameIssue(tokens, IDENTIFIER, format, "letters, digits and _");
    case "lua":
      return nameIssue(tokens, IDENTIFIER, format, "letters, digits and _");
    case "sii":
      return nameIssue(tokens, SII_NAME, format, "letters, digits, _ and .");
    case "miniyaml":
      return nameIssue(
        tokens,
        /^[^\s:#](?:[^:#]*[^\s:#])?$/,
        format,
        "no :, no # and no space at an end",
      );
    case "toml":
    case "unturned":
      return undefined;
  }
}

/**
 * Why `pointer` can't name a field of a typed `format` file with `access`, or `undefined` when it
 * can (spec FR-8904 to FR-8906, FR-8961 to FR-8964 and FR-8969). Read by the plan's schema; SecOps
 * and the agents rely on it.
 * - every pointer: at most 256 characters of printable ASCII, without `"` or `\`, starting with
 *   `/`, with valid escapes and no empty token;
 * - its depth: `json`, `yaml`, `toml`, `lua`, `armacfg`, `xml`, `unturned` and `miniyaml` 1 to 8 tokens; `ini` `/<key>`,
 *   `/<section>/<key>` or, for one member of a packed value, `/<section>/<key>/<member>`; `sii`
 *   `/<class>/<name>` or `/<name>`; `properties`, `keyvalue` and `cvars` exactly one name;
 * - its names: ones a file of the format can hold as one value, so no array element, no Unreal list
 *   key, no merge key, and in `cvars` no console command ({@link GAME_CONFIG_CVARS_COMMANDS});
 * - no secret-shaped name anywhere ({@link secretGameConfigName}), even with `access: read`;
 * - with `access: read-write`, no part of the field's own name (the last token, never a section or
 *   parent name; in `xml` the last element, the value that selects it and the attribute) that marks
 *   a port, an address, a command, a file location or loaded content, nor a compound part ending in
 *   `port`, `host`, `address`, `url`, `path`, `dir`, `command`, `cmd` or `file`, nor in `armacfg` an
 *   event handler, which holds code. A name of digits only counts as the name above it.
 */
export function gameConfigPointerIssue(
  pointer: string,
  format: GameConfigFormat,
  access: GameConfigAccess,
): string | undefined {
  if (pointer.length > GAME_CONFIG_LIMITS.pointerLength) return pointerTooLong(pointer);
  if (!POINTER_CHARACTERS.test(pointer)) return POINTER_CHARACTERS_MESSAGE;
  if (!pointer.startsWith("/")) {
    return "must be a JSON Pointer starting with /, such as /game/maxPlayers";
  }
  if (BAD_POINTER_ESCAPE.test(pointer)) {
    return "uses ~ outside ~0 (for ~) and ~1 (for /); escape the name as RFC 6901 says";
  }
  const tokens = parseGameConfigPointer(pointer);
  if (tokens.some((token) => token.length === 0)) {
    return "must not have an empty name (// or a trailing /); name each member, section or key";
  }
  const shape = pointerDepthIssue(tokens, format) ?? pointerNameIssue(tokens, format);
  if (shape !== undefined) return shape;
  const secret = secretGameConfigName(tokens, format);
  if (secret !== undefined) {
    return `names "${secret}", which looks like a secret or credential, so not even access: read may grant it (ADR 0043 D6); drop this field`;
  }
  if (access !== "read-write") return undefined;
  const collection = readOnlyCollection(tokens);
  if (collection !== undefined) {
    return `is one of "${collection.name}", whose ${collection.part} ${READ_ONLY_REASON}; set access: read, or drop this field`;
  }
  for (const name of ownNames(tokens, format)) {
    if (
      format === "armacfg" &&
      (ARMACFG_CODE.has(name.toLowerCase()) || /^(?:on[A-Z]|oN|O[nN])/.test(name))
    ) {
      return `names "${name}", which holds code the game server runs and which owners may not change; set access: read, or drop this field`;
    }
    const part = readOnlyNamePart(name);
    if (part !== undefined) {
      return `names "${name}", whose ${part} ${READ_ONLY_REASON}; set access: read, or drop this field`;
    }
  }
  return undefined;
}

/**
 * Normalizes a validated relative POSIX path by stripping empty/`.` segments so duplicate and
 * overlap checks compare canonical paths.
 */
export function normalizeGameRelativePath(rawPath: string): string {
  return rawPath
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .join("/");
}

/**
 * True when two relative paths are equal or one is an ancestor/descendant of the other
 * (for example `world` and `world/backups`, or `backups` and `backups/server.properties`).
 */
export function gamePathsOverlap(a: string, b: string): boolean {
  const na = normalizeGameRelativePath(a);
  const nb = normalizeGameRelativePath(b);
  if (na.length === 0 || nb.length === 0) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * Returns a plain-English reason why `rawPath` is forbidden as a game-server relative data, world,
 * writable config, or backup directory path (ADR 0043 D2 & D6), or `undefined` when it is safe.
 *
 * Accepts only `^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$` with no `.` or `..` segments, blocking
 * Docker Compose `$` variable interpolation (`${...}`), `:`/`,`, shell metacharacters, traversal,
 * and sensitive files/directories.
 */
export function gameServerPathIssue(rawPath: string): string | undefined {
  return relativePathIssue(rawPath, "data");
}

/** {@link gameServerPathIssue} from either root: in `home`, a folder's name may hold single spaces. */
function relativePathIssue(rawPath: string, root: GameConfigRoot): string | undefined {
  const start = root === "home" ? "the game user's home folder" : "the game data root";
  if (rawPath.trim().length === 0) {
    return `must be a non-empty relative path under ${start}`;
  }
  if (/[\r\n\0]/.test(rawPath)) {
    return "must not contain line breaks or NUL characters";
  }
  if (rawPath.includes("\\")) {
    return "must use forward slashes (`/`), not backslashes (`\\`)";
  }
  if (rawPath.startsWith("/")) {
    return `must be a relative path under ${start}, not an absolute path starting with \`/\``;
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    return "must be a relative path without a drive letter";
  }
  const segments = rawPath.split("/");
  for (const [index, segment] of segments.entries()) {
    if (segment.length === 0) {
      return "must not contain empty path segments (`//`) or a trailing `/`";
    }
    if (segment === "..") {
      return "must not contain `..` path traversal";
    }
    if (segment === ".") {
      return "must not contain `.` path segments; write the canonical relative path directly";
    }
    if (root === "home" && index < segments.length - 1) {
      if (!SAFE_HOME_FOLDER.test(segment)) {
        return `contains disallowed characters in "${segment}" (a folder's name holds only letters, digits, '.', '_' and '-', with single spaces between them; '$', ':' and ',' are forbidden)`;
      }
    } else if (!SAFE_PATH_SEGMENT.test(segment)) {
      return `contains disallowed characters in "${segment}" (only letters, digits, '.', '_' and '-' are permitted; '$', ':', ',' and spaces are forbidden)`;
    }
  }
  const first = segments[0]?.toLowerCase() ?? "";
  if (first === "opscrew") {
    return "must not target `opscrew/*` files";
  }
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (FORBIDDEN_PATH_SEGMENTS.has(lower)) {
      return `must not target \`${lower}\` folders or files`;
    }
  }
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  if (FORBIDDEN_BASENAMES.has(base)) {
    return `must not target sensitive file \`${base}\``;
  }
  if (FORBIDDEN_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix))) {
    return `must not target sensitive file \`${base}\``;
  }
  if (FORBIDDEN_BASENAME_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    return `must not target key, certificate, or environment files (\`*${FORBIDDEN_BASENAME_EXTENSIONS.find((ext) => base.endsWith(ext))}\`)`;
  }
  return undefined;
}

/** The folder a native game's agent paths start in, which they must not name again. */
const NATIVE_GAME_ROOT = "serverfiles";

/**
 * Why `rawPath`, a path a declared native game's agent reads from its `serverfiles` folder, names
 * that folder again, with the path to write instead; or `undefined` when it doesn't. Only for
 * `opscrew/declared.yaml`: a plan.yaml that holds such a path still loads.
 */
export function nativeGameRootIssue(rawPath: string): string | undefined {
  const segments = rawPath.split("/");
  if (segments[0] !== NATIVE_GAME_ROOT) return undefined;
  const inside = segments.slice(segments.findIndex((segment) => segment !== NATIVE_GAME_ROOT));
  return segments.every((segment) => segment === NATIVE_GAME_ROOT)
    ? `names the ${NATIVE_GAME_ROOT} folder, where a native game's paths already start; name the folder or file inside it`
    : `starts with ${NATIVE_GAME_ROOT}/, but a native game's paths already start in its ${NATIVE_GAME_ROOT} folder; write "${inside.join("/")}" instead`;
}

/**
 * Validates `dataDir`: must satisfy {@link gameServerPathIssue} AND never start with a reserved
 * OpsCrew runtime folder name (`game-agent`, `agent`, `edge`, `services`, `tls`, `opscrew`,
 * `game-backups`, `game-control`, `backups`, `crontab`, `compose.yaml`) so the game container can
 * never mount OpsCrew's own agent scripts, proxy Caddyfile, or backup folders (review-177 N3).
 */
export function gameServerDataDirIssue(rawPath: string): string | undefined {
  const baseIssue = gameServerPathIssue(rawPath);
  if (baseIssue !== undefined) return baseIssue;
  const first = (rawPath.split("/")[0] ?? "").toLowerCase();
  if (RESERVED_GAME_DATA_DIRS.has(first) || first.startsWith("game-agent")) {
    return `must not use OpsCrew's reserved runtime name "${first}"; choose a dedicated data folder name such as "${DEFAULT_GAME_DATA_DIR}"`;
  }
  return undefined;
}

/**
 * Why `rawPath` is a file LinuxGSM or the system reads rather than a game config (in an `lgsm`,
 * `config-lgsm`, `tmux`, `environment.d`, `systemd`, `pip` or `gnupg` folder, a `secrets-*` file, or a file whose
 * name starts with `.`), or `undefined` when it is not. Dot-folders such as `.klei/` stay allowed.
 * The caller adds what to do instead.
 */
function notGameFileIssue(rawPath: string): string | undefined {
  const segments = rawPath.toLowerCase().split("/");
  const base = segments[segments.length - 1] ?? "";
  const lgsm = segments.find((segment) => LINUXGSM_CONFIG_SEGMENTS.has(segment));
  if (lgsm !== undefined) {
    return `must not be inside LinuxGSM's own \`${lgsm}\` folder, because LinuxGSM reads those files as shell scripts`;
  }
  const system = segments.slice(0, -1).find((segment) => SYSTEM_CONFIG_SEGMENTS.has(segment));
  if (system !== undefined) {
    return `must not be inside a \`${system}\` folder, because the system reads those files as commands or settings, not as a game config`;
  }
  if (segments.some((segment, at) => segment === ".config" && segments[at + 1] === "containers")) {
    return "must not be inside `.config/containers`, because the system reads those files as commands or settings, not as a game config";
  }
  if (base === "pip.conf") {
    return "must not be `pip.conf`, because pip reads it as its settings, not as a game config";
  }
  if (base.startsWith(".")) {
    return `must not be \`${base}\`, because the system reads a file whose name starts with \`.\` in the game user's home folder as commands or settings, not as a game config`;
  }
  if (base.startsWith(LINUXGSM_SECRETS_PREFIX)) {
    return "must not be a LinuxGSM `secrets-*` file, because those files hold secrets";
  }
  return undefined;
}

/**
 * Validates `updateLimits.buildMarkerPath`: must satisfy {@link gameServerPathIssue} and not be a
 * file LinuxGSM or the system reads (see `notGameFileIssue`), whose first line the agent would read.
 */
export function gameServerBuildMarkerPathIssue(rawPath: string): string | undefined {
  const baseIssue = gameServerPathIssue(rawPath);
  if (baseIssue !== undefined) return baseIssue;
  const own = notGameFileIssue(rawPath);
  return own === undefined ? undefined : `${own}; choose another marker file`;
}

/** Why `rawPath`'s extension doesn't fit `format` (spec FR-8902), or `undefined` when it does. */
function formatExtensionIssue(rawPath: string, format: GameConfigFormat): string | undefined {
  const extensions = GAME_CONFIG_FORMAT_EXTENSIONS[format];
  const lower = rawPath.toLowerCase();
  if (extensions.some((ext) => lower.endsWith(ext))) return undefined;
  return `must end in ${extensions.join(", ")} for format: ${format}; choose the format that fits the file, or another file`;
}

/** Top-level folders of a native game user's home that hold no game settings (case-insensitive). */
const HOME_FOLDERS_WITHOUT_SETTINGS: ReadonlySet<string> = new Set([
  "log",
  "backups",
  "game-backups",
]);

/** The dotted folders games keep their settings in; every other dotted name in the home is refused. */
const HOME_DOTTED_FOLDERS = [".config/", ".local/share/", ".klei/"] as const;

/**
 * Why `rawPath`, already a safe relative path, is no game's settings in its user's home folder
 * (spec FR-8965, plan.md D13), or `undefined` when it may be. The agents check the same names again
 * (`isHomeConfigPath` in the server agent).
 */
function homePathIssue(rawPath: string): string | undefined {
  const segments = rawPath.split("/");
  const first = (segments[0] ?? "").toLowerCase();
  if (first === NATIVE_GAME_ROOT && segments.length > 1) {
    return `starts with ${NATIVE_GAME_ROOT}/, the game's data, where a path without root already starts; write "${segments.slice(1).join("/")}" without root`;
  }
  if (first.startsWith("opscrew") || first.startsWith(".opscrew")) {
    return `must not name \`${segments[0]}\`, because names starting with opscrew are OpsCrew's own; remove this writableConfigs entry`;
  }
  if (HOME_FOLDERS_WITHOUT_SETTINGS.has(first)) {
    return `must not be inside the game user's \`${first}\` folder, which holds logs or backups, not settings; remove this writableConfigs entry`;
  }
  const dotted = segments.find((segment) => segment.startsWith("."));
  if (dotted !== undefined && !HOME_DOTTED_FOLDERS.some((folder) => rawPath.startsWith(folder))) {
    return `must not name \`${dotted}\`: in the game user's home folder, names starting with \`.\` belong to the system, except below .config, .local/share and .klei; remove this writableConfigs entry`;
  }
  if (first === ".config" && segments[1]?.toLowerCase() === "autostart") {
    return "must not be inside `.config/autostart`, because the system reads those files as commands, not as a game config; remove this writableConfigs entry";
  }
  return undefined;
}

/** The folder `entry`'s path starts from: `data` unless a typed entry says `home`. */
export function gameConfigRoot(entry: GameServerWritableConfig): GameConfigRoot {
  return ("fields" in entry ? entry.root : undefined) ?? "data";
}

/**
 * Validates a writable config file path: must satisfy {@link gameServerPathIssue}, not be a file
 * LinuxGSM or the system reads (`lgsm`/`config-lgsm`/`tmux`/`environment.d`/`systemd`/`pip`/`gnupg`
 * folders, `secrets-*` files, files whose name starts with `.`), AND end in an extension that fits
 * how it is edited. Without `format` (a legacy `allowedKeys` entry) that is a `key=value` extension
 * (`.properties`, `.ini`, `.cfg`, `.conf`, `.txt`), so structured formats like `.json`, `.yaml`, or
 * `.yml` are never corrupted by line edits (review-177 S5); with `format` (a typed entry) it is
 * that format's extensions. With `root: home` (a typed native entry), the path starts in the game
 * user's home folder and {@link homePathIssue} applies too.
 */
export function gameServerWritableConfigPathIssue(
  rawPath: string,
  format?: GameConfigFormat,
  root: GameConfigRoot = "data",
): string | undefined {
  const baseIssue = relativePathIssue(rawPath, root);
  if (baseIssue !== undefined) return baseIssue;
  const home = root === "home" ? homePathIssue(rawPath) : undefined;
  if (home !== undefined) return home;
  const own = notGameFileIssue(rawPath);
  if (own !== undefined) return `${own}; remove this writableConfigs entry`;
  if (format !== undefined) return formatExtensionIssue(rawPath, format);
  const lower = rawPath.toLowerCase();
  if (!ALLOWED_GAME_CONFIG_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    return `must use a supported key=value config extension (${ALLOWED_GAME_CONFIG_EXTENSIONS.join(", ")}) so config-edit never corrupts structured files like JSON or YAML`;
  }
  return undefined;
}

/** Safe relative path under the game data root (strict POSIX identifier segments; no traversal or secret files). */
export const GameServerRelativePathSchema = z
  .string()
  .min(1, "must be a non-empty relative path under the game data root")
  .superRefine((value, ctx) => {
    const issue = gameServerPathIssue(value);
    if (issue !== undefined) {
      ctx.addIssue({ code: "custom", message: issue });
    }
  });

/** Safe relative build marker path, never one of LinuxGSM's own files. */
export const GameServerBuildMarkerPathSchema = z
  .string()
  .min(1, "must be a non-empty relative path under the game data root")
  .superRefine((value, ctx) => {
    const issue = gameServerBuildMarkerPathIssue(value);
    if (issue !== undefined) {
      ctx.addIssue({ code: "custom", message: issue });
    }
  });

/** Safe relative `dataDir` name under `./game-data/`, forbidding OpsCrew reserved runtime names. */
export const GameServerDataDirSchema = z
  .string()
  .min(1, "must be a non-empty relative data folder name")
  .superRefine((value, ctx) => {
    const issue = gameServerDataDirIssue(value);
    if (issue !== undefined) {
      ctx.addIssue({ code: "custom", message: issue });
    }
  });

/** Safe relative `key=value` config file path under `/game-data`. */
export const GameServerWritableConfigPathSchema = z
  .string()
  .min(1, "must be a non-empty relative config file path")
  .superRefine((value, ctx) => {
    const issue = gameServerWritableConfigPathIssue(value);
    if (issue !== undefined) {
      ctx.addIssue({ code: "custom", message: issue });
    }
  });

/** One allowlisted non-secret configuration key name in a game config file. */
export const GameServerConfigKeySchema = z
  .string()
  .regex(/^\S(?:[^\r\n\0]*\S)?$/, {
    message: "must be a non-empty configuration key name without leading/trailing whitespace",
  })
  .superRefine((key, ctx) => {
    if (isSecretGameConfigKey(key)) {
      ctx.addIssue({
        code: "custom",
        message: `"${key}" looks like a secret or credential key and cannot be allowlisted under game-server standing approval (ADR 0043 D6); manage secrets through a hash-approved plan instead`,
      });
    }
  });

/**
 * A legacy writable game config file and its exact allowlisted non-secret key names, which both
 * agents' `config-edit` sets by line, never reading the file.
 */
export const GameServerLegacyConfigSchema = z.strictObject({
  /** Relative `key=value` config file path inside `/game-data`, for example `server.properties`. */
  path: GameServerWritableConfigPathSchema,
  /** Exact non-secret key names permitted to be edited in this file. */
  allowedKeys: z
    .array(GameServerConfigKeySchema)
    .min(1, "allowedKeys must list at least one non-secret configuration key")
    .refine((keys) => new Set(keys).size === keys.length, {
      message: "allowedKeys must not contain duplicate key names",
    }),
});
export type GameServerLegacyConfig = z.output<typeof GameServerLegacyConfigSchema>;

/** The two spellings of a boolean in a text file, such as `true`/`false` or `1`/`0`. */
const GameConfigBooleanSpellingSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_.-]{1,32}$/,
    "must be 1 to 32 letters, digits, '.', '_' or '-', such as true or 1",
  );

/** Fields every typed field has (spec FR-8903). */
const gameConfigFieldBase = {
  /**
   * RFC 6901 JSON Pointer to one scalar value, checked against the file's format by
   * {@link gameConfigPointerIssue}. Read by both agents' config adapters, which read and patch
   * only granted pointers. The schema shows its length and characters; the rest is checked here.
   */
  pointer: z
    .string()
    .max(GAME_CONFIG_LIMITS.pointerLength, {
      error: (issue) => pointerTooLong(String(issue.input)),
    })
    .regex(POINTER_CHARACTERS, POINTER_CHARACTERS_MESSAGE),
  /**
   * `read-write` (when absent) lets owners change the value; `read` only shows it. Read by both
   * agents, which refuse a patch to a `read` field.
   */
  access: z.enum(GAME_CONFIG_ACCESS).default("read-write"),
};

/** Messages for a limit that must be there, and for one that is there but invalid. */
function requiredLimit(missing: string, invalid: string) {
  return (issue: { readonly input?: unknown }) => (issue.input === undefined ? missing : invalid);
}

/** A safe integer limit of an integer field, or of another integer named by `noun`. */
const safeIntegerLimit = (noun = "field") =>
  z.int({
    error: requiredLimit(
      `is required for an integer ${noun}: set a safe integer`,
      "must be a safe integer, between -9007199254740991 and 9007199254740991",
    ),
  });

/** A finite limit of a number field. */
const finiteNumberLimit = () =>
  z.number({
    error: requiredLimit(
      "is required for a number field: set a finite number",
      "must be a finite number",
    ),
  });

/** An `enum` value: 1 to 64 characters, no control characters. */
const GameConfigEnumValueSchema = z
  .string()
  .min(1, "must be 1 to 64 characters; drop the empty value")
  .max(GAME_CONFIG_LIMITS.enumValueLength, "must be 1 to 64 characters; shorten the value")
  .regex(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the pattern refuses control characters.
    /^[^\x00-\x1f\x7f]*$/,
    "must not hold control characters such as a tab or a line break; drop the value",
  );

/** A typed field's limits put `min` above `max`. */
const MIN_ABOVE_MAX = {
  path: ["min"],
  message: "must not be above max; swap min and max, or fix one of them",
};

/**
 * One typed field of a config file: its pointer, its type with limits, and its access (spec
 * FR-8903). Read by both agents' config adapters: a stored value outside the limits reads as
 * `invalid` with no value, and a patch must keep within them.
 */
export const GameConfigFieldSchema = z.discriminatedUnion(
  "type",
  [
    z
      .strictObject({
        ...gameConfigFieldBase,
        type: z.literal("string"),
        /**
         * The longest value, counted in UTF-8 bytes (1 to 256), not in characters. Read by both agents'
         * config adapters: a longer stored value reads as `invalid`, and a longer new value is refused.
         */
        maxLength: z
          .int({
            error: requiredLimit(
              "is required for a string field: set it from 1 to 256 bytes",
              "must be a whole number of bytes from 1 to 256",
            ),
          })
          .min(1, "must be at least 1 byte")
          .max(
            GAME_CONFIG_LIMITS.stringBytes,
            "counts UTF-8 bytes and may be at most 256; lower it, or drop this field",
          ),
        /**
         * The only values owners may set: 1 to 32 different values, each 1 to 64 characters and at
         * most `maxLength` bytes. Read by both agents' config adapters: another stored value reads as
         * `invalid`, and another new value is refused.
         */
        enum: z
          .array(GameConfigEnumValueSchema)
          .min(1, "must list at least one value, or be left out")
          .max(
            GAME_CONFIG_LIMITS.enumValues,
            "may list at most 32 values; drop enum and rely on maxLength, or list fewer",
          )
          .refine((values) => new Set(values).size === values.length, {
            message: "must not repeat a value; list each value once",
          })
          .optional(),
      })
      .superRefine((field, ctx) => {
        for (const [index, value] of (field.enum ?? []).entries()) {
          const bytes = new TextEncoder().encode(value).length;
          if (bytes > field.maxLength) {
            ctx.addIssue({
              code: "custom",
              path: ["enum", index],
              message: `takes ${bytes} UTF-8 bytes, over maxLength (${field.maxLength}); raise maxLength or drop the value`,
            });
          }
        }
      }),
    z
      .strictObject({
        ...gameConfigFieldBase,
        type: z.literal("integer"),
        /** The lowest value, a safe integer. Read by both agents' config adapters, like `max`. */
        min: safeIntegerLimit(),
        /**
         * The highest value, a safe integer. Read by both agents' config adapters: a stored value
         * outside `min` to `max` reads as `invalid`, and a new one is refused.
         */
        max: safeIntegerLimit(),
      })
      .refine((field) => field.min <= field.max, MIN_ABOVE_MAX),
    z
      .strictObject({
        ...gameConfigFieldBase,
        type: z.literal("number"),
        /** The lowest value, a finite number. Read by both agents' config adapters, like `max`. */
        min: finiteNumberLimit(),
        /**
         * The highest value, a finite number. Read by both agents' config adapters: a stored value
         * outside `min` to `max` reads as `invalid`, and a new one is refused.
         */
        max: finiteNumberLimit(),
      })
      .refine((field) => field.min <= field.max, MIN_ABOVE_MAX),
    z.strictObject({
      ...gameConfigFieldBase,
      type: z.literal("boolean"),
      /**
       * The spellings of true and false (when absent, `true` and `false`), refused in `json`,
       * `toml` and `lua` files, which have their own booleans. Read by both agents' config
       * adapters, which read and write only these two spellings.
       */
      text: z
        .tuple([GameConfigBooleanSpellingSchema, GameConfigBooleanSpellingSchema])
        .refine(([on, off]) => on !== off, "must give two different spellings, such as [1, 0]")
        .optional(),
    }),
  ],
  {
    error: (issue) =>
      issue.code === "invalid_union"
        ? "type must be string, integer, number or boolean"
        : undefined,
  },
);
export type GameConfigField = z.output<typeof GameConfigFieldSchema>;

/** True when one token list equals the other or starts it. */
function pointerTokensOverlap(a: readonly string[], b: readonly string[]): boolean {
  const shorter = a.length <= b.length ? a : b;
  const longer = shorter === a ? b : a;
  return shorter.every((token, index) => token === longer[index]);
}

/** What a `format` outside `formats` is told: each one with its extensions. */
function formatError(formats: readonly GameConfigFormat[]): string {
  const each = formats.map(
    (format) => `${format} (${GAME_CONFIG_FORMAT_EXTENSIONS[format].join(", ")})`,
  );
  return `format must be ${each.slice(0, -1).join(", ")} or ${each.at(-1)}`;
}

/**
 * A typed writable game config file: its format and the fields owners may read or change (spec
 * FR-8901 to FR-8907 and FR-8960 to FR-8969; ADR 0043, 2026-12-16 and 2026-12-24 amendments). Read
 * by both agents, which read and patch it through the format's adapter.
 */
export const GameServerTypedConfigSchema = z
  .strictObject({
    /**
     * Relative config file path inside `/game-data`, with an extension that fits `format`, refused
     * where legacy paths are. Read by both agents, which open only this file for the entry.
     */
    path: z.string().min(1, "must be a non-empty relative config file path"),
    /**
     * Where `path` starts (spec FR-8965): `data` (the default), or, on bare-metal LinuxGSM alone,
     * `home`, the game user's home folder, for a game that keeps its settings outside its data.
     * There the path's folders may hold single spaces, and LinuxGSM's, OpsCrew's and the system's
     * own files are refused. Read by the native agent.
     */
    root: z
      .enum(GAME_CONFIG_ROOTS, {
        error:
          "root must be data (the game's data, the default) or home (the game user's home folder)",
      })
      .optional(),
    /** How the agents parse and patch the file. */
    format: z.enum(GAME_CONFIG_FORMATS, { error: formatError(GAME_CONFIG_FORMATS) }),
    /**
     * The granted fields: 1 to 200, no two the same or one inside another. Read by both agents'
     * config adapters, which read and patch only these.
     */
    fields: z
      .array(GameConfigFieldSchema)
      .min(1, "must list at least one field")
      .max(
        GAME_CONFIG_LIMITS.fieldsPerFile,
        "may list at most 200 fields in one file; grant fewer fields",
      ),
    /**
     * True for a file the game writes back while it runs or as it stops (ARK's
     * `GameUserSettings.ini`): both agents refuse to patch it while the game runs; reads still work.
     */
    requireStopped: z.boolean().optional(),
  })
  .superRefine((entry, ctx) => {
    const pathIssue = gameServerWritableConfigPathIssue(entry.path, entry.format, entry.root);
    if (pathIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["path"], message: pathIssue });
    }
    const seen: { readonly pointer: string; readonly tokens: readonly string[] }[] = [];
    for (const [index, field] of entry.fields.entries()) {
      if (
        field.type === "boolean" &&
        field.text !== undefined &&
        !gameConfigTakesBooleanText(entry.format)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["fields", index, "text"],
          message: GAME_CONFIG_BOOLEAN_TEXT_ISSUE,
        });
      }
      // The field's own schema already refused a pointer too long or with other characters.
      if (
        field.pointer.length > GAME_CONFIG_LIMITS.pointerLength ||
        !POINTER_CHARACTERS.test(field.pointer)
      ) {
        continue;
      }
      const issue = gameConfigPointerIssue(field.pointer, entry.format, field.access);
      if (issue !== undefined) {
        ctx.addIssue({ code: "custom", path: ["fields", index, "pointer"], message: issue });
        continue;
      }
      const tokens = comparedGameConfigTokens(parseGameConfigPointer(field.pointer), entry.format);
      const other = seen.find((earlier) => pointerTokensOverlap(earlier.tokens, tokens));
      if (other !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["fields", index, "pointer"],
          message:
            other.tokens.length === tokens.length
              ? `repeats ${other.pointer}; keep one field for it`
              : `overlaps ${other.pointer}: a field names one value, never a member, section or key holding another; drop one of them`,
        });
      }
      seen.push({ pointer: field.pointer, tokens });
    }
  });
export type GameServerTypedConfig = z.output<typeof GameServerTypedConfigSchema>;

/** A plain answer when a `writableConfigs` entry fits neither shape. */
function writableConfigEntryError(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code !== "invalid_union") return undefined;
  const input = issue.input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "must be an object: { path, allowedKeys } for a key=value file, or { path, format, fields } for a typed file";
  }
  if ("allowedKeys" in input && "fields" in input) {
    return "has both allowedKeys and fields: keep allowedKeys for a key=value file edited by key, or format and fields for a typed file, never both";
  }
  const branch = "allowedKeys" in input ? 0 : "fields" in input || "format" in input ? 1 : -1;
  const issues = issue.errors[branch];
  if (issues === undefined) {
    return "must list allowedKeys (a key=value file edited by key) or format and fields (a typed file)";
  }
  return joinIssues(issues);
}

/** One union branch's issues as one message, each `path: message`. */
function joinIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((inner) =>
      inner.path.length === 0 ? inner.message : `${inner.path.join(".")}: ${inner.message}`,
    )
    .join("; ");
}

/**
 * One writable game config file: a legacy entry (`path`, `allowedKeys`) or a typed one (`path`,
 * `format`, `fields`, optional `root` and `requireStopped`), never both (spec FR-8901). Read by both agents'
 * `config-edit` through the bounds manifest.
 */
export const GameServerWritableConfigSchema = z.union(
  [GameServerLegacyConfigSchema, GameServerTypedConfigSchema],
  { error: writableConfigEntryError },
);
export type GameServerWritableConfig = z.output<typeof GameServerWritableConfigSchema>;

/**
 * The limits of a native game's ports (spec FR-9401, FR-9402 and FR-9404). Read by the plan's
 * schema here and by design's offset picker.
 */
export const LINUXGSM_PORT_LIMITS = {
  /** Entries in `linuxgsm.ports`. */
  ports: 16,
  /** Targets per entry. */
  targetsPerPort: 4,
  /** The largest `linuxgsm.portOffset`. */
  offset: 1000,
  /** The lowest moved port: the game's own Linux user can't open a lower one. */
  lowestPort: 1024,
  /** The largest `linuxgsm.diskGb`. */
  diskGb: 4096,
} as const;

/** A `linuxgsm.ports` entry's name, such as `game` or `query` (spec FR-9401). */
export const LINUXGSM_PORT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A LinuxGSM port setting a target writes, such as `port` or `queryport` (spec FR-9401). The prefix
 * is optional, so Valheim's `port` (plan.md D2) fits.
 */
export const LINUXGSM_PORT_VARIABLE_RE = /^(?:[a-z][a-z0-9]{0,30})?port$/;

/**
 * A port written as a LinuxGSM setting, in OpsCrew's block at the end of the instance config.
 * Read by the `linuxgsm` host step.
 */
const LinuxGsmVariableTargetSchema = z.strictObject({
  /** The setting's name, such as `port` or `queryport`. */
  lgsm: z
    .string()
    .regex(
      LINUXGSM_PORT_VARIABLE_RE,
      "must be a LinuxGSM port setting, lowercase letters and digits ending in port, such as port or queryport; use the name the game's _default.cfg gives it",
    ),
});

/**
 * Why a port target can't write `file` (spec FR-9401), or `undefined` when it can: a path under
 * `serverfiles` as feature 089's are, outside LinuxGSM's own folders and `secrets-*` files, with an
 * extension that fits `format`.
 */
function portFileIssue(file: string, format: GameConfigFormat): string | undefined {
  const pathIssue = gameServerPathIssue(file);
  if (pathIssue !== undefined) {
    return `${pathIssue}; give the game's config file relative to serverfiles, such as armarserver_config.json`;
  }
  const own = notGameFileIssue(file);
  if (own !== undefined) {
    return `${own}; name the game's own config file, or write a LinuxGSM setting with { lgsm: <name> }`;
  }
  return formatExtensionIssue(file, format);
}

export { LINUXGSM_PORT_FORMATS, type LinuxGsmPortFileFormat };

/**
 * A port written into one field of the game's own config file. Read by the ports helper, which
 * patches the field through feature 089's adapters.
 */
const LinuxGsmFileTargetSchema = z
  .strictObject({
    /** The game's config file, relative to `serverfiles`, with an extension that fits `format`. */
    file: z
      .string()
      .min(
        1,
        "must name the game's config file relative to serverfiles, such as armarserver_config.json",
      ),
    /** How the ports helper parses and patches the file. */
    format: z.enum(LINUXGSM_PORT_FORMATS, { error: formatError(LINUXGSM_PORT_FORMATS) }),
    /** RFC 6901 pointer to the port's field, checked as a typed grant's is, port names allowed. */
    pointer: gameConfigFieldBase.pointer,
  })
  .superRefine((target, ctx) => {
    const fileIssue = portFileIssue(target.file, target.format);
    if (fileIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["file"], message: fileIssue });
    }
    // The pointer's own schema already refused one too long or with other characters.
    if (
      target.pointer.length > GAME_CONFIG_LIMITS.pointerLength ||
      !POINTER_CHARACTERS.test(target.pointer)
    ) {
      return;
    }
    if (target.format === "ini" && target.pointer.split("/").length > 3) {
      ctx.addIssue({
        code: "custom",
        path: ["pointer"],
        message:
          "must be /<key> or /<section>/<key> in an ini file: OpsCrew doesn't write a port inside a packed value; point this target at a key of its own, or write a LinuxGSM setting with { lgsm: <name> }",
      });
      return;
    }
    // A port's field has a port's name, which 089 keeps read-only: only a key whose own name (its
    // last part, past any number) is a port's skips that rule (access read), so an address, a
    // command or a location stays refused, /rconPortCommand too.
    const last = readOnlyNameParts(pointerKey(target.pointer))
      .filter((part) => !/^\d+$/.test(part))
      .at(-1);
    const portNamed = last !== undefined && last.endsWith("PORT") && !EDITABLE_NAME_PARTS.has(last);
    const pointerIssue = gameConfigPointerIssue(
      target.pointer,
      target.format,
      portNamed ? "read" : "read-write",
    );
    if (pointerIssue !== undefined) {
      // A port target has no access to set: point it at the port's own field instead.
      const message = pointerIssue.replace(
        "; set access: read, or drop this field",
        "; point this target at the port's own field",
      );
      ctx.addIssue({ code: "custom", path: ["pointer"], message });
    }
  });

/** A plain answer when a port target fits neither shape. */
function portTargetError(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code !== "invalid_union") return undefined;
  const input = issue.input;
  const keys =
    typeof input === "object" && input !== null && !Array.isArray(input) ? Object.keys(input) : [];
  const branch = keys.includes("lgsm")
    ? 0
    : keys.some((key) => key === "file" || key === "format" || key === "pointer")
      ? 1
      : -1;
  const issues = issue.errors[branch];
  if (issues === undefined) {
    return "must be { lgsm: <LinuxGSM port setting> }, or { file, format, pointer } naming the port's field in the game's config file";
  }
  return joinIssues(issues);
}

/** A plain answer when a port's `set` is neither `derived`, `agent` nor a list of targets. */
function portSetError(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code !== "invalid_union") return undefined;
  const targets = Array.isArray(issue.input) ? issue.errors[1] : undefined;
  if (targets !== undefined) return joinIssues(targets);
  return 'must be "derived" (the game derives the port from another one, so OpsCrew writes nothing), "agent" (the agent\'s RCON writes it, with agent.rcon on this port) or a list of 1 to 4 targets, such as [{ lgsm: port }]';
}

/**
 * Where OpsCrew writes a moved port (spec FR-9401): a LinuxGSM setting (`{ lgsm }`), or a field of
 * the game's config file (`{ file, format, pointer }`).
 */
export const LinuxGsmPortTargetSchema = z.union(
  [LinuxGsmVariableTargetSchema, LinuxGsmFileTargetSchema],
  { error: portTargetError },
);
export type LinuxGsmPortTarget = z.output<typeof LinuxGsmPortTargetSchema>;

/**
 * One port of a native game (`gameServer.linuxgsm.ports[]`, spec FR-9401). Read by design's offset
 * picker, the `linuxgsm` host step and the firewalls.
 */
export const LinuxGsmPortSchema = z.strictObject({
  /** The port's name, unique in the game, such as `game` or `query`. */
  name: z
    .string()
    .regex(
      LINUXGSM_PORT_NAME_RE,
      "must be 1 to 32 lowercase letters, digits and -, starting with a letter, such as game or query",
    ),
  /** The port's protocol. */
  protocol: PublicPortProtocolSchema,
  /** The game's own port, before `portOffset` moves it. */
  default: PortSchema,
  /** False for a port only the server itself reaches, such as RCON; absent, true. */
  public: z.boolean().default(true),
  /**
   * How the port moves: `derived` when the game derives it from another port (OpsCrew writes
   * nothing, checks it is free and opens it), `agent` when the native agent's RCON writes it (only
   * with `agent.rcon` on this moved port, feature 091, 094 plan.md Q9), or the 1 to 4 targets
   * OpsCrew writes it to.
   */
  set: z.union(
    [
      z.literal(["derived", "agent"]),
      z
        .array(LinuxGsmPortTargetSchema)
        .min(1, 'must list at least one target, or be "derived"')
        .max(
          LINUXGSM_PORT_LIMITS.targetsPerPort,
          "may list at most 4 targets; keep the places the game reads this port from",
        ),
    ],
    { error: portSetError },
  ),
});
export type LinuxGsmPort = z.output<typeof LinuxGsmPortSchema>;

/** A file target with the name of the port it writes. */
type NamedFileTarget = Extract<LinuxGsmPortTarget, { file: string }> & { readonly port: string };

/** The file targets of `ports`, each with its port's name. */
function fileTargetsOf(ports: readonly LinuxGsmPort[]): NamedFileTarget[] {
  return ports.flatMap((entry) =>
    typeof entry.set === "string"
      ? []
      : entry.set.flatMap((target) => ("file" in target ? [{ ...target, port: entry.name }] : [])),
  );
}

/**
 * What a port target writes: the target's field naming it, a key the same for every target writing
 * the same setting or field (`ini` without letter case), and words for it.
 */
function targetWrites(target: LinuxGsmPortTarget): { field: string; key: string; text: string } {
  if ("lgsm" in target) {
    return {
      field: "lgsm",
      key: `lgsm ${target.lgsm}`,
      text: `the LinuxGSM setting ${target.lgsm}`,
    };
  }
  const pointer = target.format === "ini" ? target.pointer.toLowerCase() : target.pointer;
  return {
    field: "pointer",
    key: `file ${normalizeGameRelativePath(target.file)} ${pointer}`,
    text: `${target.pointer} of ${target.file}`,
  };
}

/**
 * The rules between a game's ports (spec FR-9401): unique names, ports and targets, and at least
 * one port with targets. Paths start at `linuxgsm.ports`.
 */
function checkPortEntries(ports: readonly LinuxGsmPort[], ctx: z.core.$RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const names = new Set<string>();
  const byPort = new Map<string, string>();
  const writers = new Map<string, string>();
  for (const [index, entry] of ports.entries()) {
    if (names.has(entry.name)) {
      issue([index, "name"], `repeats ${entry.name}; give each port its own name`);
    }
    names.add(entry.name);
    const port = `${entry.default}/${entry.protocol}`;
    const other = byPort.get(port);
    if (other !== undefined) {
      issue([index, "default"], `is ${port}, as port ${other} is; list each port once`);
    } else {
      byPort.set(port, entry.name);
    }
    if (typeof entry.set === "string") continue;
    for (const [at, target] of entry.set.entries()) {
      const { field, key, text } = targetWrites(target);
      const writer = writers.get(key);
      if (writer !== undefined) {
        issue(
          [index, "set", at, field],
          `writes ${text}, which a target of port ${writer} writes already; keep one target for it`,
        );
      } else {
        writers.set(key, entry.name);
      }
    }
  }
  if (writers.size === 0) {
    issue(
      [],
      "must have at least one port with targets in set: OpsCrew moves the game's ports by writing those, and the derived ones follow; give the game's main port its LinuxGSM setting or config field",
    );
  }
}

/** A native game's ports (`gameServer.linuxgsm.ports`, spec FR-9401): 1 to 16 entries. */
export const LinuxGsmPortsSchema = z
  .array(LinuxGsmPortSchema)
  .min(1, "must list at least one port, or leave ports out")
  .max(
    LINUXGSM_PORT_LIMITS.ports,
    "may list at most 16 ports; leave out the ones the game doesn't need",
  )
  .superRefine(checkPortEntries);

const DISK_GB_MESSAGE =
  "must be a whole number of GB from 1 to 4096: the disk the game's installation and worlds need, such as 8";

/**
 * The limits of a native game's start script (`linuxgsm.startScript`, issue #609), read from the
 * commit by provision and checked again by the deploy: the script's bytes, all the files' bytes
 * together, and how many files it may read. A path fits a tar entry's name.
 */
export const GAME_START_SCRIPT_LIMITS = {
  scriptBytes: 256 * 1024,
  totalBytes: 512 * 1024,
  files: 16,
  pathLength: 100,
} as const;

/** One file of a native game's start script, from the repository's root. */
const StartScriptPathSchema = z.string().superRefine((path, ctx) => {
  const problem =
    path.length > GAME_START_SCRIPT_LIMITS.pathLength
      ? `must be at most ${GAME_START_SCRIPT_LIMITS.pathLength} characters`
      : path.split("/").some((segment) => segment.startsWith("-"))
        ? "must not have a folder or file name that starts with `-`"
        : relativePathIssue(path, "data")?.replace("the game data root", "the repository's root");
  if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
});

/**
 * A script of the repository that a bare-metal game's server runs before each start of the game,
 * such as one that installs its mods (issue #609, ADR 0043's amendment). `opscrew provision` puts
 * the script's SHA-256 in the host plan, and the server runs only a script that matches it.
 */
const GameStartScriptSchema = z
  .strictObject({
    /** The script, from the repository's root (e.g. `scripts/install-mods.sh`). */
    path: StartScriptPathSchema,
    /** The files it reads, such as a list of mods. They may change without a new approval. */
    files: z.array(StartScriptPathSchema).max(GAME_START_SCRIPT_LIMITS.files).optional(),
  })
  .superRefine((script, ctx) => {
    for (const [index, file] of (script.files ?? []).entries()) {
      if (file === script.path) {
        ctx.addIssue({
          code: "custom",
          path: ["files", index],
          message: "is the script itself; list only the other files it reads",
        });
      } else if (script.files?.indexOf(file) !== index) {
        ctx.addIssue({ code: "custom", path: ["files", index], message: "is listed twice" });
      }
    }
  });
export type GameStartScript = z.output<typeof GameStartScriptSchema>;

const PORT_OFFSET_MESSAGE =
  "must be a whole number from 0 to 1000: how far every port in linuxgsm.ports moves, such as 10";

/** Bare-metal LinuxGSM runtime settings (`runtime: "linuxgsm"`, Feature 082, #346; feature 094). */
export const LinuxGsmConfigSchema = z
  .strictObject({
    /** LinuxGSM server script name (e.g. `armarserver`, `fctrserver`, `sfserver`). */
    serverScript: z
      .string()
      .regex(
        LINUXGSM_SERVER_SCRIPT_RE,
        "must be a lowercase LinuxGSM script name of 2–32 letters and digits starting with a letter (for example armarserver or fctrserver)",
      ),
    /** Optional extra Debian/Ubuntu runtime packages from OpsCrew's allowlist (unique). */
    aptPackages: z
      .array(LinuxGsmAptPackageSchema)
      .max(24)
      .refine((list) => new Set(list).size === list.length, {
        message: "must not repeat package names in aptPackages",
      })
      .optional(),
    /** Optional systemd MemoryMax cap in MiB (defaults from server sizing with SSH headroom). */
    memoryMb: z.number().int().min(256).max(262_144).optional(),
    /** Optional systemd CPUQuota percentage (10–6400, e.g. 200 = 2 vCPUs). */
    cpuQuotaPercent: z.number().int().min(10).max(6400).optional(),
    /**
     * The disk the game's installation and worlds need, in GB (spec FR-9404). Read by design's
     * capacity checks; required on a shared server.
     */
    diskGb: z
      .int({ error: DISK_GB_MESSAGE })
      .min(1, { error: DISK_GB_MESSAGE })
      .max(LINUXGSM_PORT_LIMITS.diskGb, { error: DISK_GB_MESSAGE })
      .optional(),
    /**
     * The game's ports and where OpsCrew writes them (spec FR-9401). Absent, the game is alone on
     * its server with the ports the plan gives it; required on a shared server.
     */
    ports: LinuxGsmPortsSchema.optional(),
    /**
     * How far every port moves, design's pick (spec FR-9402); only with `ports`. Absent, 0.
     * Never declared.
     */
    portOffset: z
      .int({ error: PORT_OFFSET_MESSAGE })
      .min(0, { error: PORT_OFFSET_MESSAGE })
      .max(LINUXGSM_PORT_LIMITS.offset, { error: PORT_OFFSET_MESSAGE })
      .optional(),
    /** A script of the repository the server runs before each start of the game (issue #609). */
    startScript: GameStartScriptSchema.optional(),
  })
  .superRefine((linuxgsm, ctx) => {
    if (linuxgsm.ports === undefined) {
      if (linuxgsm.portOffset !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["portOffset"],
          message:
            "is only for a game with ports: it moves the ports linuxgsm.ports lists; remove portOffset, or list the game's ports",
        });
      }
      return;
    }
    const offset = linuxgsm.portOffset ?? 0;
    for (const [index, entry] of linuxgsm.ports.entries()) {
      const moved = entry.default + offset;
      const at = offset === 0 ? `is ${moved}` : `moves to ${moved} with portOffset ${offset}`;
      if (moved < LINUXGSM_PORT_LIMITS.lowestPort) {
        ctx.addIssue({
          code: "custom",
          path: ["ports", index, "default"],
          message: `${at}, under 1024, which the game's own Linux user can't open; set the game to a port from 1024 up, in its config and here`,
        });
      } else if (moved > 65535) {
        ctx.addIssue({
          code: "custom",
          path: ["ports", index, "default"],
          message: `${at}, over 65535, the highest port; lower portOffset`,
        });
      }
    }
  });
export type LinuxGsmConfig = z.output<typeof LinuxGsmConfigSchema>;

/** True when two pointers are equal or one names a member of the other (including root `/`). */
function pointersOverlap(a: string, b: string, ignoreCase: boolean): boolean {
  const norm = (value: string) => {
    const folded = ignoreCase ? value.toLowerCase() : value;
    return folded.length > 1 && folded.endsWith("/") ? folded.slice(0, -1) : folded;
  };
  const x = norm(a);
  const y = norm(b);
  if (x === "/" || x === "" || y === "/" || y === "") return true;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** The key or member a pointer names: its last token, unescaped. */
function pointerKey(pointer: string): string {
  const token = pointer.slice(pointer.lastIndexOf("/") + 1);
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Refuses a `writableConfigs` grant on a field or key a `linuxgsm.ports` target writes (spec
 * FR-9409): the agent never changes a port. Both paths are relative to `serverfiles`, so a grant
 * with `root: home` names another file. For the
 * plan's `gameServer` and the declared app's `game`; issue paths start there, with the list at `at`.
 */
export function checkLinuxGsmPortGrants(
  linuxgsm: { readonly ports?: readonly LinuxGsmPort[] | undefined } | undefined,
  writableConfigs: readonly GameServerWritableConfig[] | undefined,
  ctx: z.core.$RefinementCtx,
  at: readonly string[] = ["agent", "writableConfigs"],
): void {
  const targets = fileTargetsOf(linuxgsm?.ports ?? []);
  if (targets.length === 0) return;
  for (const [index, grant] of (writableConfigs ?? []).entries()) {
    if (gameConfigRoot(grant) === "home") continue;
    const file = normalizeGameRelativePath(grant.path);
    const written = targets.filter((target) => normalizeGameRelativePath(target.file) === file);
    const refuse = (path: (string | number)[], name: string, port: string, what: string) =>
      ctx.addIssue({
        code: "custom",
        path: [...at, index, ...path],
        message: `names ${name} of ${grant.path}, which linuxgsm.ports' ${port} port writes, and the agent never changes a port; remove this ${what}`,
      });
    if ("fields" in grant) {
      for (const [at, field] of grant.fields.entries()) {
        const target = written.find((one) =>
          pointersOverlap(one.pointer, field.pointer, CASELESS_FORMATS.has(grant.format)),
        );
        if (target !== undefined) {
          refuse(["fields", at, "pointer"], field.pointer, target.port, "field");
        }
      }
    } else {
      for (const [at, key] of grant.allowedKeys.entries()) {
        const target = written.find((one) => {
          if (one.format === "json") return false;
          const writes = pointerKey(one.pointer);
          return one.format === "ini" ? writes.toLowerCase() === key.toLowerCase() : writes === key;
        });
        if (target !== undefined) {
          refuse(["allowedKeys", at], key, target.port, "key");
        }
      }
    }
  }
}

/** One config file and the RCON pointers OpsCrew writes in it (feature 091, #600, #634). */
export interface RconWrittenSetting {
  readonly root: GameConfigRoot;
  readonly file: string;
  readonly format: string;
  readonly pointers: readonly string[];
}

/**
 * RCON settings written by dialects outside `LINUXGSM_RCON_GAMES` (currently `arma-reforger`,
 * whose native helper writes `armarserver_config.json` directly).
 */
const DIALECT_RCON_WRITTEN_SETTINGS: Readonly<
  Partial<Record<GameRconDialectId, readonly RconWrittenSetting[]>>
> = {
  "arma-reforger": [
    {
      root: "data",
      file: "armarserver_config.json",
      format: "json",
      pointers: ["/rcon/address", "/rcon/port", "/rcon/password", "/rcon/permission"],
    },
  ],
};

/**
 * The settings OpsCrew writes for RCON in a bare-metal game's files (feature 091, #600, #634): one
 * table covering both `LINUXGSM_RCON_GAMES` (`console: rcon` or a dialect) and dialects with their
 * own config file (`arma-reforger`). Read by {@link checkLinuxGsmRconGrants} and SecOps.
 */
export function linuxGsmRconWrittenSettings(
  serverScript: string | undefined,
  dialect?: GameRconDialectId | string,
): readonly RconWrittenSetting[] {
  const fromGame: RconWrittenSetting[] = (linuxGsmRconGame(serverScript)?.writes ?? [])
    .map((write) => ({
      root: write.root,
      file: write.file,
      format: write.format,
      pointers: [write.password, write.port, write.enabled?.pointer, write.address].filter(
        (pointer): pointer is string => pointer !== undefined,
      ),
    }))
    .filter((entry) => entry.pointers.length > 0);
  const fromDialect =
    dialect !== undefined && Object.hasOwn(DIALECT_RCON_WRITTEN_SETTINGS, dialect)
      ? (DIALECT_RCON_WRITTEN_SETTINGS[dialect as GameRconDialectId] ?? [])
      : [];
  return [...fromGame, ...fromDialect];
}

/** One `writableConfigs` grant violation on a setting OpsCrew writes for RCON. */
export interface LinuxGsmRconGrantIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/**
 * Inspects `writableConfigs` (parsed or raw, for both plan-schema and SecOps) against every
 * setting OpsCrew writes for RCON ({@link linuxGsmRconWrittenSettings}): refuses read or write
 * grants on any written pointer or its parent (such as `/rcon`), matching normalized paths
 * case-insensitively (including `./` prefixes).
 */
export function linuxGsmRconGrantIssues(
  serverScript: string | undefined,
  agent: {
    readonly console?: unknown;
    readonly rcon?: { readonly dialect?: unknown } | null | undefined;
    readonly writableConfigs?: readonly unknown[] | undefined;
  },
  at: readonly string[] = ["agent", "writableConfigs"],
): readonly LinuxGsmRconGrantIssue[] {
  const rcon = agent.rcon;
  const dialect = typeof rcon?.dialect === "string" ? rcon.dialect : undefined;
  if (rcon === undefined || rcon === null || (agent.console !== "rcon" && dialect === undefined)) {
    return [];
  }
  const written = linuxGsmRconWrittenSettings(serverScript, dialect);
  if (written.length === 0) return [];
  const how = agent.console === "rcon" ? "console: rcon" : "rcon.dialect";
  const issues: LinuxGsmRconGrantIssue[] = [];

  for (const [index, rawGrant] of (agent.writableConfigs ?? []).entries()) {
    if (rawGrant === null || typeof rawGrant !== "object" || Array.isArray(rawGrant)) continue;
    const grant = rawGrant as {
      path?: unknown;
      root?: unknown;
      fields?: unknown;
      allowedKeys?: unknown;
    };
    if (typeof grant.path !== "string") continue;
    const grantRoot: GameConfigRoot = grant.root === "home" ? "home" : "data";
    const file = normalizeGameRelativePath(grant.path).toLowerCase();
    const matching = written.filter(
      (entry) =>
        entry.root === grantRoot && normalizeGameRelativePath(entry.file).toLowerCase() === file,
    );
    if (matching.length === 0) continue;
    const pointers = matching.flatMap((entry) => entry.pointers);
    // Flat-key leaf name fallback for non-JSON/non-XML formats (e.g. INI sections, properties, cvars).
    const flatNames = new Set(
      matching
        .filter((entry) => entry.format !== "json" && entry.format !== "xml")
        .flatMap((entry) => entry.pointers)
        .map((pointer) => pointerKey(pointer).toLowerCase())
        .filter((name) => !name.startsWith("@")),
    );
    const refuse = (path: (string | number)[], name: string, what: string) =>
      issues.push({
        path: [...at, index, ...path],
        message: `names ${name} of ${grant.path}, a setting of the game's RCON, which only OpsCrew writes with ${how} and nobody reads or changes through config-edit; remove this ${what}`,
      });

    if (Array.isArray(grant.fields)) {
      for (const [fieldIdx, rawField] of grant.fields.entries()) {
        if (rawField === null || typeof rawField !== "object" || Array.isArray(rawField)) continue;
        const pointer = (rawField as { pointer?: unknown }).pointer;
        if (typeof pointer !== "string") continue;
        if (
          flatNames.has(pointerKey(pointer).toLowerCase()) ||
          pointers.some((one) => pointersOverlap(one, pointer, true))
        ) {
          refuse(["fields", fieldIdx, "pointer"], pointer, "field");
        }
      }
    }
    if (Array.isArray(grant.allowedKeys)) {
      for (const [keyIdx, key] of grant.allowedKeys.entries()) {
        if (typeof key !== "string") continue;
        const lower = key.toLowerCase();
        const same = pointers.some((one) =>
          one
            .toLowerCase()
            .split("/")
            .some((segment) => segment !== "" && segment === lower),
        );
        if (same || flatNames.has(lower)) refuse(["allowedKeys", keyIdx], key, "key");
      }
    }
  }
  return issues;
}

/**
 * With `console: rcon` or `rcon.dialect` natively (#600, #634), refuses a `writableConfigs` grant,
 * read or write, on any setting OpsCrew writes for RCON (including parent pointers such as `/rcon`,
 * and files named with another case or `./`).
 */
export function checkLinuxGsmRconGrants(
  game: {
    readonly linuxgsm?: LinuxGsmConfig | undefined;
    readonly agent?:
      | {
          readonly console?: GameServerConsole | undefined;
          readonly rcon?: GameServerRcon | undefined;
          readonly writableConfigs?: readonly GameServerWritableConfig[] | undefined;
        }
      | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
  if (game.agent === undefined) return;
  for (const issue of linuxGsmRconGrantIssues(game.linuxgsm?.serverScript, game.agent)) {
    ctx.addIssue({
      code: "custom",
      path: [...issue.path],
      message: issue.message,
    });
  }
}

/**
 * With `console: rcon` or a `LINUXGSM_RCON_GAMES` dialect natively (#600, #634), RCON's port
 * against the public ports. OpsCrew opens no port for RCON, so its number is not among the public
 * ports of RCON's own transport; a game whose RCON answers at the game's own number needs that
 * number to be the game's.
 */
export function checkLinuxGsmRconPort(
  plan: {
    readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
    readonly gameServer?: GameServerSettings | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
  const agent = plan.gameServer?.agent;
  const script = linuxGsmOf(plan)?.serverScript;
  const own = linuxGsmRconGame(script);
  if (
    agent?.rcon === undefined ||
    (agent.console !== "rcon" && agent.rcon.dialect === undefined) ||
    own === undefined
  ) {
    return;
  }
  const transport = linuxGsmRconTransport(own);
  const { port } = agent.rcon;
  const published = plan.app.publicPorts ?? [];
  const index = published.findIndex((one) => one.port === port && one.protocol === transport);
  if (own.port === "public") {
    // The console answers where players connect (#601), so this is one of the game's public ports.
    const open = published.flatMap((one) => (one.protocol === transport ? [one.port] : []));
    if (index === -1 && open.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["gameServer", "agent", "rcon", "port"],
        message: `is ${port}, but ${script}'s console answers on ${transport} at the game's own public port; set it to ${orText(open.map(String))}, the one players connect to`,
      });
    }
    return;
  }
  if (index !== -1) {
    ctx.addIssue({
      code: "custom",
      path: ["app", "publicPorts", index],
      message: `is ${port}/${transport}, where ${script}'s RCON answers: a public port would let anyone on the internet try its password. ${
        own.port === "game"
          ? `Remove it: players need only ${port}/udp`
          : "Remove it, or give RCON another port in gameServer.agent.rcon.port"
      }`,
    });
  }
  if (own.port !== "game") return;
  const udp = published.flatMap((one) => (one.protocol === "udp" ? [one.port] : []));
  // `rcon.port` can name the wrong one of several public udp ports; the game's own is among them.
  for (const [at, one] of published.entries()) {
    if (at === index || one.protocol !== "tcp" || !udp.includes(one.port)) continue;
    ctx.addIssue({
      code: "custom",
      path: ["app", "publicPorts", at],
      message: `is ${one.port}/tcp, and ${one.port}/udp is public too: ${script}'s RCON answers on tcp at the game's own port, so if players connect to ${one.port}, anyone on the internet could try its password. Remove it: players need only ${one.port}/udp`,
    });
  }
  if (udp.length > 0 && !udp.includes(port)) {
    ctx.addIssue({
      code: "custom",
      path: ["gameServer", "agent", "rcon", "port"],
      message: `is ${port}, but ${script}'s RCON answers on tcp at the game's own port, which is a public udp port; set it to ${orText(udp.map(String))}`,
    });
  }
}

/**
 * With `linuxgsm.ports`, the public ports' moved ports are exactly the native game's
 * `app.publicPorts`, with the same protocols, and no other port is there (spec FR-9403). Called
 * from the plan's game-server rules.
 */
export function checkLinuxGsmPublicPorts(
  plan: {
    readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
    readonly gameServer?: GameServerSettings | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
  const linuxgsm = linuxGsmOf(plan);
  const ports = linuxgsm?.ports;
  if (ports === undefined) return;
  const offset = linuxgsm?.portOffset ?? 0;
  const published = plan.app.publicPorts ?? [];
  for (const entry of ports) {
    const port = entry.default + offset;
    if (!entry.public || published.some((p) => p.port === port && p.protocol === entry.protocol)) {
      continue;
    }
    ctx.addIssue({
      code: "custom",
      path: ["app", "publicPorts"],
      message: `must list ${port}/${entry.protocol}, where linuxgsm.ports' public ${entry.name} port moves to; add it, or set public: false on that port`,
    });
  }
  for (const [index, listed] of published.entries()) {
    const entry = ports.find(
      (one) => one.default + offset === listed.port && one.protocol === listed.protocol,
    );
    const port = `${listed.port}/${listed.protocol}`;
    if (entry === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["app", "publicPorts", index],
        message: `is ${port}, where no port in gameServer.linuxgsm.ports moves to: with ports set, app.publicPorts lists exactly the game's public ports; remove it, or add it to linuxgsm.ports`,
      });
    } else if (!entry.public) {
      ctx.addIssue({
        code: "custom",
        path: ["app", "publicPorts", index],
        message: `is ${port}, linuxgsm.ports' ${entry.name} port, which is not public; remove it, or set public: true on that port`,
      });
    }
  }
}

/** Safety bounds required when `"game-update"` is in `allowedActions` (ADR 0043 D2 & D3). */
export const GameServerUpdateLimitsSchema = z.strictObject({
  /** Every game update MUST take a world backup first and abort if the backup fails. */
  requireBackupFirst: z.literal(true, {
    error:
      "must be true: every game update must take a world backup first and abort if the backup fails (ADR 0043 D3)",
  }),
  /** Minimum interval in seconds between consecutive game updates (at least 60s; default 300s). */
  minIntervalSeconds: z.int().min(60).default(DEFAULT_GAME_UPDATE_MIN_INTERVAL_SECONDS),
  /** Minimum free disk space in MB required before starting an update (at least 100 MB; default 1024 MB). */
  minFreeDiskMb: z.int().min(100).default(DEFAULT_GAME_MIN_FREE_DISK_MB),
  /**
   * Optional relative path inside `/game-data` holding the game's build/version marker (for
   * example `version.txt` or a Steam appmanifest) read before and after updates for the audit log.
   */
  buildMarkerPath: GameServerBuildMarkerPathSchema.optional(),
});
export type GameServerUpdateLimits = z.output<typeof GameServerUpdateLimitsSchema>;

/** Safety bounds required when `"world-backup"` or `"game-update"` is in `allowedActions` (ADR 0043 D2 & D3). */
export const GameServerBackupLimitsSchema = z.strictObject({
  /**
   * Relative subfolder under `./game-backups/` (isolated sibling outside `./game-data/`, never
   * mounted into the game container) where world backup archives are stored.
   */
  dir: GameServerRelativePathSchema,
  /** Maximum number of world backup archives to keep (1-100; default 10). */
  maxCount: z.int().min(1).max(100).default(DEFAULT_GAME_BACKUP_MAX_COUNT),
  /** Minimum free disk space in MB required before creating a backup (at least 100 MB; default 1024 MB). */
  minFreeDiskMb: z.int().min(100).default(DEFAULT_GAME_MIN_FREE_DISK_MB),
});
export type GameServerBackupLimits = z.output<typeof GameServerBackupLimitsSchema>;

/**
 * The controls' limits (spec FR-9140, FR-9142). Read by the plan's schema; the agents get the
 * checked controls in the bounds manifest.
 */
export const GAME_CONTROL_LIMITS = {
  /** Controls per plan. */
  controls: 32,
  /** A control's highest version. */
  version: 999,
  /** A `string` parameter's largest `maxLength`, in characters. */
  stringLength: 128,
  /** Values per `enum` parameter. */
  enumValues: 32,
  /** Characters per `enum` value. */
  enumValueLength: 64,
} as const;

/** A control's id: two parts joined by a dot, such as `players.kick` (spec FR-9140). */
export const GAME_CONTROL_ID_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z][a-z0-9-]{1,31}$/;

/** A control parameter's name, such as `durationSeconds` (spec FR-9142). */
export const GAME_CONTROL_PARAM_NAME_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;

/** One atom of a valid `u`-flag pattern, other than a group: an escape, a class or a character. */
const PATTERN_ATOM_RE = /\\[pPu]\{[^}]*\}|\\.|\[(?:\\.|[^\\\]])*\]|./suy;
const PATTERN_GROUP_RE = /\((?:\?(?:<?[=!]|<[^>]*>|[a-z-]*:))?/uy;
/** A group that switches flags, such as `(?i:`, once escapes and classes are taken out. */
const PATTERN_FLAG_GROUP_RE = /\(\?[a-z-]+:/;
const PATTERN_ESCAPE_OR_CLASS_RE = /\\.|\[(?:\\.|[^\\\]])*\]/gsu;
const PATTERN_QUANTIFIER_RE = /(?:[*+?]|\{(\d+)(,?)(\d*)\})\??/uy;

/**
 * Whether a valid `pattern` repeats a group that can match the same text in several ways: one with
 * a repeat of varying length inside it (`(a+)+`), or with choices that may overlap (`(a|ab)*`).
 * Choices are taken as distinct only when each starts with its own literal character.
 */
function repeatsAmbiguously(pattern: string): boolean {
  /** `varies`: it can match one text in several ways. `starts`: each choice's first atom. */
  interface Group {
    varies: boolean;
    readonly starts: string[];
  }
  let at = 0;
  const take = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = at;
    const match = re.exec(pattern);
    if (match !== null) at = re.lastIndex;
    return match;
  };
  const outer: Group[] = [];
  let group: Group = { varies: false, starts: [""] };
  const startWith = (atom: string) => {
    if (group.starts.at(-1) === "") group.starts[group.starts.length - 1] = atom;
  };
  while (at < pattern.length) {
    if (take(PATTERN_GROUP_RE) !== null) {
      startWith("(");
      outer.push(group);
      group = { varies: false, starts: [""] };
      continue;
    }
    if (pattern[at] === "|") {
      group.starts.push("");
      at += 1;
      continue;
    }
    let varies = false;
    if (pattern[at] === ")") {
      const { starts } = group;
      const distinct =
        new Set(starts).size === starts.length &&
        starts.every((start) => start !== "" && !/^[\\[(.^$]/.test(start));
      varies = group.varies || (starts.length > 1 && !distinct);
      group = outer.pop() ?? group;
      at += 1;
    } else {
      startWith(take(PATTERN_ATOM_RE)?.[0] ?? "");
    }
    const quantifier = take(PATTERN_QUANTIFIER_RE);
    if (quantifier !== null) {
      const [, min, comma, max] = quantifier;
      const fixed = min !== undefined && Number(min) > 0 && (comma === "" || min === max);
      const once =
        quantifier[0].startsWith("?") || (comma === "" ? Number(min) : Number(max || 2)) <= 1;
      if (varies && !once) return true;
      varies ||= !fixed;
    }
    group.varies ||= varies;
  }
  return false;
}

/**
 * Why `pattern` can't bound a `string` parameter, or `undefined` when it can: it must start with
 * `^`, end with an unescaped `$`, and compile as a JavaScript regular expression with the `u` flag.
 * The agents test a value against `new RegExp("^(?:" + pattern + ")$", "u")`, so a top-level
 * alternation such as `^a|b$` still bounds the whole value; that wrapped form must compile too.
 * One that can backtrack exponentially is refused, since the agents test values on their only thread.
 * A group that switches flags (`(?i:a)`) is refused too: older Node.js versions can't compile it, and
 * it makes different letters match the same text.
 */
function controlPatternIssue(pattern: string): string | undefined {
  const escapes = /(\\*)\$$/.exec(pattern)?.[1];
  if (!pattern.startsWith("^") || escapes === undefined || escapes.length % 2 === 1) {
    return "must start with ^ and end with $, so it bounds the whole value, such as ^[A-Za-z0-9 ]+$";
  }
  if (PATTERN_FLAG_GROUP_RE.test(pattern.replace(PATTERN_ESCAPE_OR_CLASS_RE, ""))) {
    return "switches flags inside a group, such as (?i:a), which not every server's Node.js can read; write both cases instead, such as ^[A-Za-z]+$";
  }
  try {
    new RegExp(pattern, "u");
    new RegExp(`^(?:${pattern})$`, "u");
  } catch {
    return "is not a valid regular expression (JavaScript, with the u flag); fix it, such as ^[a-z0-9-]+$";
  }
  if (repeatsAmbiguously(pattern)) {
    return "repeats a group that has another repeat or overlapping choices inside it, so checking a long value could hang the agent; repeat a single set of characters instead, such as ^[a-z0-9-]+$";
  }
  return undefined;
}

/**
 * A control's typed parameter (spec FR-9142): `string` with an anchored `pattern` and a
 * `maxLength` of 1 to 128, `integer` with safe `min` and `max`, `boolean`, or `enum` with 1 to 32
 * `values`. Read by the agents' argument checks (feature 091, T9108), which refuse a value outside
 * it; values never reach a shell, and a console line only as an integer or a checked id.
 */
export const GameControlParamSchema = z.discriminatedUnion(
  "type",
  [
    z.strictObject({
      type: z.literal("string"),
      /**
       * The pattern every value must match whole: starts with `^`, ends with `$`, and compiles as a
       * JavaScript regular expression with the `u` flag, the way the agents compile it.
       */
      pattern: z
        .string({
          error: requiredLimit(
            "is required for a string parameter: an anchored pattern such as ^[a-z0-9-]+$",
            "must be a regular expression, such as ^[a-z0-9-]+$",
          ),
        })
        .superRefine((pattern, ctx) => {
          const issue = controlPatternIssue(pattern);
          if (issue !== undefined) ctx.addIssue({ code: "custom", message: issue });
        }),
      /** The longest value, in characters (1 to 128). Read by the agents' argument checks. */
      maxLength: z
        .int({
          error: requiredLimit(
            "is required for a string parameter: set it from 1 to 128 characters",
            "must be a whole number of characters from 1 to 128",
          ),
        })
        .min(1, "must be a whole number of characters from 1 to 128")
        .max(
          GAME_CONTROL_LIMITS.stringLength,
          "must be a whole number of characters from 1 to 128; lower it",
        ),
    }),
    z
      .strictObject({
        type: z.literal("integer"),
        /** The lowest value, a safe integer. Read by the agents' argument checks, like `max`. */
        min: safeIntegerLimit("parameter"),
        /** The highest value, a safe integer. Read by the agents' argument checks. */
        max: safeIntegerLimit("parameter"),
      })
      .refine((param) => param.min <= param.max, MIN_ABOVE_MAX),
    z.strictObject({ type: z.literal("boolean") }),
    z.strictObject({
      type: z.literal("enum"),
      /** The only values: 1 to 32 different ones, each 1 to 64 characters. Read by the agents. */
      values: z
        .array(GameConfigEnumValueSchema, {
          error: (issue) =>
            issue.input === undefined
              ? "is required for an enum parameter: list 1 to 32 values"
              : undefined,
        })
        .min(1, "must list at least one value")
        .max(GAME_CONTROL_LIMITS.enumValues, "may list at most 32 values; list fewer")
        .refine((values) => new Set(values).size === values.length, {
          message: "must not repeat a value; list each value once",
        }),
    }),
  ],
  {
    error: (issue) =>
      issue.code === "invalid_union" ? "must be string, integer, boolean or enum" : undefined,
  },
);
export type GameControlParam = z.output<typeof GameControlParamSchema>;

/**
 * A handler built into the agent (spec FR-9141): the action it runs, which `allowedActions` must
 * also grant (absent for `test.ping` and the moderation handlers), whether it is a moderation
 * handler, which needs `rcon.dialect` and a dialect that runs it, and the parameters it takes with
 * its widest limits, which a control may only narrow (`"any"`: any names, as `test.ping` takes).
 */
export interface GameControlHandler {
  readonly action?: GameServerAction;
  readonly moderation?: true;
  readonly params: Readonly<Record<string, GameControlParam>> | "any";
}

/** The largest `playerId` a moderation handler takes, 2^31 - 1 (spec FR-9151). */
const GAME_PLAYER_ID_MAX = 2_147_483_647;

/** The longest ban a `players.ban` control may grant: 365 days, in seconds (spec FR-9151). */
const GAME_BAN_SECONDS_MAX = 31_536_000;

/** `playerId` and `playerName`, which the kick and ban handlers take (spec FR-9151). */
const GAME_PLAYER_PARAMS = {
  playerId: { type: "integer", min: 0, max: GAME_PLAYER_ID_MAX },
  // Printable: no control, line-separator or bidi-override characters; empty allowed. Only compared with the roster, never sent.
  playerName: PLAYER_NAME_PARAM,
} as const;

/** A ban list page: 25 bans a page, at most 40 pages (spec FR-9151). */
const GAME_BAN_PAGE = { type: "integer", min: 1, max: 40 } as const;

/**
 * The closed list of handlers a control may name (spec FR-9141; ADR 0043, Amendment A and the
 * 2026-12-17 amendment for #383 and #391):
 * - the bounded actions, each also needing its action in `allowedActions`;
 * - `test.ping`, which touches nothing and echoes its validated arguments;
 * - the moderation handlers, each needing `rcon.dialect` and a dialect that runs it, with their
 *   fixed arguments (spec FR-9151): `players.ban`'s `durationSeconds` from 60 to 31536000, a
 *   `bans.remove` `identityId` as a lowercase or uppercase UUID (provisional until T9110's
 *   transcripts settle it).
 *
 * `console-command` and `config-edit` are never handlers. Read by the plan's schema here and by the
 * agents' dispatch (feature 091, T9108), whose own table must match it.
 */
export const GAME_CONTROL_HANDLERS = {
  start: { action: "start", params: {} },
  stop: { action: "stop", params: {} },
  restart: { action: "restart", params: {} },
  status: { action: "status", params: {} },
  "console-stream": {
    action: "console-stream",
    params: { tail: { type: "integer", min: 1, max: 500 } },
  },
  "world-backup": { action: "world-backup", params: {} },
  "game-update": { action: "game-update", params: {} },
  "test.ping": { params: "any" },
  "players.list": { moderation: true, params: {} },
  "players.kick": { moderation: true, params: GAME_PLAYER_PARAMS },
  "players.ban": {
    moderation: true,
    params: {
      ...GAME_PLAYER_PARAMS,
      durationSeconds: { type: "integer", min: 60, max: GAME_BAN_SECONDS_MAX },
    },
  },
  "players.ban-permanent": { moderation: true, params: GAME_PLAYER_PARAMS },
  "bans.list": { moderation: true, params: { page: GAME_BAN_PAGE } },
  "bans.remove": {
    moderation: true,
    params: {
      identityId: {
        type: "string",
        pattern: "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$",
        maxLength: 36,
      },
      page: GAME_BAN_PAGE,
    },
  },
} as const satisfies Readonly<Record<string, GameControlHandler>>;

export type GameControlHandlerId = keyof typeof GAME_CONTROL_HANDLERS;

/** The handlers' ids, in {@link GAME_CONTROL_HANDLERS}' order. */
export const GAME_CONTROL_HANDLER_IDS = Object.keys(GAME_CONTROL_HANDLERS) as [
  GameControlHandlerId,
  ...GameControlHandlerId[],
];

const GAME_CONTROL_HANDLER_LIST = GAME_CONTROL_HANDLER_IDS.join(", ");

/** The actions no control may name as its handler (spec FR-9141). */
const NEVER_HANDLERS = new Set<unknown>(["console-command", "config-edit"]);

/**
 * The parameters a control handler takes, resolved for `dialect` when the handler is a moderation
 * handler and `dialect` supports it (plan.md D11, #634); otherwise {@link GAME_CONTROL_HANDLERS}'
 * own parameters. Read by the plan's schema, the approval note and the design summary.
 */
export function gameControlHandlerParams(
  handlerId: GameControlHandlerId,
  dialect?: GameRconDialectId,
): Readonly<Record<string, GameControlParam>> | "any" {
  if (dialect !== undefined) {
    const handlers: GameRconDialect["handlers"] = GAME_RCON_DIALECTS[dialect].handlers;
    const entry = handlers[handlerId as GameModerationHandlerId];
    if (entry !== undefined) return entry.params;
  }
  return GAME_CONTROL_HANDLERS[handlerId].params;
}

/**
 * Checks a control's `params` against `handlerParams`, reporting issues at `basePath`
 * (either `["params"]` in `GameControlSchema` or `["controls", index, "params"]` in
 * `GameServerAgentSchema`).
 */
function checkControlParams(
  handlerId: GameControlHandlerId,
  params: Readonly<Record<string, GameControlParam>> | undefined,
  handlerParams: Readonly<Record<string, GameControlParam>> | "any",
  ctx: z.core.$RefinementCtx,
  basePath: readonly (string | number)[],
): void {
  if (params === undefined || handlerParams === "any") return;
  const takes = Object.keys(handlerParams);
  for (const [name, param] of Object.entries(params)) {
    const own = handlerParams[name];
    let message: string | undefined;
    if (own === undefined) {
      message =
        takes.length === 0
          ? `${handlerId} takes no parameters; remove ${name}`
          : `${handlerId} takes only ${takes.join(", ")}; remove ${name}`;
    } else if (param.type !== own.type) {
      message = `must be ${own.type === "integer" || own.type === "enum" ? "an" : "a"} ${own.type}, as ${handlerId}'s ${name} is`;
    } else if (own.type === "integer" && param.type === "integer") {
      if (handlerId === "players.ban" && name === "durationSeconds" && param.min === 0) {
        message = `must not take 0, which bans permanently; grant players.ban-permanent for that, and keep min within ${own.min} to ${own.max}`;
      } else if (param.min < own.min || param.max > own.max) {
        message = `must stay within ${own.min} to ${own.max}, ${handlerId}'s own limits for ${name}; narrow min and max`;
      }
    } else if (JSON.stringify(param) !== JSON.stringify(own)) {
      message = `must be ${handlerId}'s own ${name}, ${JSON.stringify(own)}; remove it, or copy it as it is`;
    }
    if (message !== undefined) {
      ctx.addIssue({ code: "custom", path: [...basePath, name], message });
    }
  }
}

/**
 * One control (spec FR-9140): a stable id at a version, run by a built-in handler, with optional
 * prerequisites and typed parameters. Read by the agents' dispatch through the bounds manifest,
 * which refuses another id or version; the plan's hash binds it.
 */
export const GameControlSchema = z
  .strictObject({
    /** The stable id, such as `gamesrv.restart-now`; unique in the plan. Read by the agents. */
    id: z
      .string({ error: "is required: a namespaced id such as players.kick" })
      .regex(
        GAME_CONTROL_ID_RE,
        "must be a namespaced id such as players.kick or gamesrv.restart-now: two parts of 2 to 32 lowercase letters, digits or -, each starting with a letter, joined by one dot",
      ),
    /**
     * The control's version, 1 to 999; a new version needs a new plan. Read by the agents, which
     * refuse a request for another version.
     */
    version: z
      .int({
        error:
          "must be a whole number from 1 to 999; raise it when the control's parameters change",
      })
      .min(1, "must be a whole number from 1 to 999; start at 1")
      .max(GAME_CONTROL_LIMITS.version, "must be a whole number from 1 to 999"),
    /** The built-in handler that runs it, one of {@link GAME_CONTROL_HANDLERS}. Read by the agents. */
    handler: z.enum(GAME_CONTROL_HANDLER_IDS, {
      error: (issue) => {
        if (NEVER_HANDLERS.has(issue.input)) {
          return `${String(issue.input)} is never a control's handler: a control never opens the console or edits config files freely (ADR 0043, Amendment A); grant it in allowedActions instead, or pick one of: ${GAME_CONTROL_HANDLER_LIST}`;
        }
        return issue.input === undefined
          ? `is required: one of ${GAME_CONTROL_HANDLER_LIST}`
          : `must be one of: ${GAME_CONTROL_HANDLER_LIST}, the handlers built into the agent; a template can't supply its own`;
      },
    }),
    /**
     * What the plan must have for this control: its runtime, the agent's console and RCON's
     * dialect. Read by the plan's schema, which refuses a control whose prerequisites the plan
     * doesn't meet.
     */
    requires: z
      .strictObject({
        runtime: GameServerRuntimeSchema.optional(),
        console: GameServerConsoleSchema.optional(),
        dialect: GameRconDialectSchema.optional(),
      })
      .optional(),
    /**
     * The typed parameters, by name; their names never look like a secret. An action handler takes
     * only its own, with limits within its own; `test.ping` takes any. Read by the agents' argument
     * checks, which refuse unknown, missing or invalid arguments.
     */
    params: z
      .record(
        z
          .string()
          .regex(
            GAME_CONTROL_PARAM_NAME_RE,
            "must be a name such as durationSeconds: a lowercase letter, then up to 31 letters and digits",
          )
          .refine(
            (name) => !isSecretGameControlParam(name),
            "looks like a secret or credential, and a control never takes one; rename the parameter",
          ),
        GameControlParamSchema,
        {
          error: (issue) =>
            issue.code === "invalid_key"
              ? issue.issues.map((inner) => inner.message).join("; ")
              : undefined,
        },
      )
      .optional(),
  })
  .superRefine((control, ctx) => {
    const handler: GameControlHandler = GAME_CONTROL_HANDLERS[control.handler];
    // Moderation handlers' params depend on rcon.dialect (plan.md D11) and are checked in
    // GameServerAgentSchema where rcon.dialect is known.
    if (handler.moderation === true) return;
    checkControlParams(control.handler, control.params, handler.params, ctx, ["params"]);
  });
export type GameControl = z.output<typeof GameControlSchema>;

/**
 * Why `handler` can't run with RCON's `dialect`, or `undefined` when it can (spec FR-9141): a
 * moderation handler needs a dialect, and one that runs it. `dialects` is the table to read
 * ({@link GAME_RCON_DIALECTS}). Read by the plan's schema; SecOps relies on it.
 */
export function gameControlDialectIssue(
  handler: GameControlHandlerId,
  dialect: string | undefined,
  dialects: Readonly<Record<string, GameRconDialect>> = GAME_RCON_DIALECTS,
): string | undefined {
  const own: GameControlHandler = GAME_CONTROL_HANDLERS[handler];
  if (own.moderation !== true) return undefined;
  if (dialect === undefined) {
    return `runs ${handler} through the game's RCON, which needs rcon.dialect; set rcon with protocol and dialect (${GAME_RCON_DIALECT_LIST}), or remove this control`;
  }
  const handlers: Readonly<Record<string, unknown>> = dialects[dialect]?.handlers ?? {};
  if (handlers[handler] === undefined) {
    return `runs ${handler}, which dialect ${dialect} doesn't support; remove this control`;
  }
  return undefined;
}

/**
 * The game permission OpsCrew writes into the game's RCON settings natively (spec FR-9156;
 * plan.md D5): `admin` when a granted moderation handler needs it, otherwise `monitor` (with
 * `players.list` alone, or no moderation handler); `undefined` without `rcon.dialect`. Read by the
 * native agent's manifest and the approval note (feature 091, T9111, T9112).
 */
export function gameRconPermission(agent: {
  readonly rcon?: GameServerRcon | undefined;
  readonly controls?: readonly GameControl[] | undefined;
}): GameRconPermission | undefined {
  const dialect = agent.rcon?.dialect;
  if (dialect === undefined) return undefined;
  const handlers: GameRconDialect["handlers"] = GAME_RCON_DIALECTS[dialect].handlers;
  const admin = (agent.controls ?? []).some((control) => {
    const own = handlers[control.handler as GameModerationHandlerId];
    return own?.permission === "admin";
  });
  return admin ? "admin" : "monitor";
}

/**
 * Checks each control's `requires` against the game server's runtime, the agent's console and
 * RCON's dialect (spec FR-9140), for the plan's `gameServer` and the declared app's `game`; a
 * console it doesn't know is not checked. Paths start at `agent.controls`.
 */
export function checkGameControlRequires(
  game: {
    readonly runtime: GameServerRuntime;
    readonly console: GameServerConsole | undefined;
    readonly dialect?: GameRconDialectId | undefined;
    readonly controls: readonly GameControl[] | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
  for (const [index, control] of (game.controls ?? []).entries()) {
    const path = ["agent", "controls", index, "requires"];
    const runtime = control.requires?.runtime;
    if (runtime !== undefined && runtime !== game.runtime) {
      ctx.addIssue({
        code: "custom",
        path: [...path, "runtime"],
        message: `is ${runtime}, but the game server runs with runtime ${game.runtime}; set requires.runtime to ${game.runtime}, or remove this control`,
      });
    }
    const wanted = control.requires?.console;
    if (wanted !== undefined && game.console !== undefined && wanted !== game.console) {
      ctx.addIssue({
        code: "custom",
        path: [...path, "console"],
        message: `is ${wanted}, but the agent's console is ${game.console}; set requires.console to ${game.console}, or remove this control`,
      });
    }
    const dialect = control.requires?.dialect;
    if (dialect !== undefined && dialect !== game.dialect) {
      ctx.addIssue({
        code: "custom",
        path: [...path, "dialect"],
        message:
          game.dialect === undefined
            ? `is ${dialect}, but rcon has no dialect; set rcon.dialect: ${dialect} with its protocol, or remove this control`
            : `is ${dialect}, but rcon.dialect is ${game.dialect}; set requires.dialect to ${game.dialect}, or remove this control`,
      });
    }
  }
}

/**
 * The rules of a whole `writableConfigs` list: no file twice, at most 8 typed files, and JSON under
 * 40 KiB once it has a typed one. `at` is the list's path. For the agent's list and the declared
 * app's `game.writableConfigs`.
 */
export function checkGameWritableConfigs(
  writableConfigs: readonly GameServerWritableConfig[] | undefined,
  ctx: z.core.$RefinementCtx,
  at: readonly string[],
): void {
  if (writableConfigs === undefined) return;
  const seen = new Set<string>();
  for (const [index, entry] of writableConfigs.entries()) {
    const file = `${gameConfigRoot(entry)}:${normalizeGameRelativePath(entry.path)}`;
    if (seen.has(file)) {
      ctx.addIssue({
        code: "custom",
        path: [...at, index, "path"],
        message: `repeats "${entry.path}" in writableConfigs; combine its ${"fields" in entry ? "fields" : "allowedKeys"} into a single entry`,
      });
    }
    seen.add(file);
  }
  // Only with a typed entry, so every plan that parsed before still parses the same.
  const typed = writableConfigs.filter((entry) => "fields" in entry).length;
  if (typed > GAME_CONFIG_LIMITS.typedFiles) {
    ctx.addIssue({
      code: "custom",
      path: [...at],
      message: `has ${typed} typed files, over the ${GAME_CONFIG_LIMITS.typedFiles} a plan may grant; drop some, or move their fields into fewer files`,
    });
  }
  const bytes = typed === 0 ? 0 : new TextEncoder().encode(JSON.stringify(writableConfigs)).length;
  if (bytes >= GAME_CONFIG_LIMITS.writableConfigsJsonBytes) {
    ctx.addIssue({
      code: "custom",
      path: [...at],
      message: `takes ${bytes} bytes as JSON, reaching the 40 KiB (${GAME_CONFIG_LIMITS.writableConfigsJsonBytes} bytes) the bounds manifest allows; grant fewer fields, or shorter pointers and enums`,
    });
  }
}

/** Bounded game-server action agent configuration (`plan.gameServer.agent`, ADR 0043). */
export const GameServerAgentSchema = z
  .strictObject({
    /** True installs the outbound-only game-server action agent and its root-owned bounds manifest. */
    enabled: z.boolean(),
    /**
     * Relative folder under `./game-data/` mounted into both the game service (`app`) and
     * `opscrew-game-agent` at `/game-data` (default `"data"`). Never an OpsCrew runtime folder.
     */
    dataDir: GameServerDataDirSchema.default(DEFAULT_GAME_DATA_DIR),
    /**
     * Absolute folder inside the game's container (`app`) at which `./game-data/<dataDir>` is
     * mounted (default `/game-data`), for an image that keeps its data elsewhere (LinuxGSM's
     * `/data`). The agent still sees the folder at `/game-data`.
     */
    appDataPath: AbsContainerPathSchema.default(DEFAULT_GAME_APP_DATA_PATH),
    /**
     * How `console-command` reaches the game: `attach` (when absent) writes to the game
     * container's stdin; `linuxgsm` types into a LinuxGSM image's tmux session through OpsCrew's
     * console relay, and runs the game as the deploy user (LinuxGSM's `UID` and `GID`) whatever
     * the actions; `rcon` sends it over the game's RCON (`rcon`). Set it explicitly; a declared
     * app's `game.console` replaces it in `opscrew/plan.yaml` when it has `gameServer.agent`.
     */
    console: GameServerConsoleSchema.optional(),
    /** RCON's port and password variable: required with `console: rcon`; without it, only with a `dialect` or `commands`. */
    rcon: GameServerRconSchema.optional(),
    /**
     * Relative path of the live world folder inside `/game-data` (for example `"world"`). Required
     * when `"world-backup"` or `"game-update"` is in `allowedActions`; must never overlap
     * `backupLimits.dir`.
     */
    worldDir: GameServerRelativePathSchema.optional(),
    /** Non-empty subset of day-to-day actions permitted by this standing approval. */
    allowedActions: z
      .array(GameServerActionSchema)
      .min(1, "allowedActions must list at least one approved game-server action")
      .refine((actions) => new Set(actions).size === actions.length, {
        message: "allowedActions must not contain duplicate actions",
      }),
    /**
     * Config files inside `/game-data` that `config-edit` may change (required when it is
     * allowed): legacy `key=value` files with allowlisted non-secret keys, or at most 8 typed files
     * with granted fields, whose JSON stays under 40 KiB. Read by both agents through the bounds
     * manifest.
     */
    writableConfigs: z.array(GameServerWritableConfigSchema).optional(),
    /**
     * The game's query protocol and port, for player counts, capacity and map in `status`
     * (feature 090; needs `status` in `allowedActions`). Read by both agents through the bounds
     * manifest, which carries it only when set; design never adds it.
     */
    query: GameServerQuerySchema.optional(),
    /**
     * The typed controls the agent may run (feature 091, spec FR-9140; ADR 0043, Amendment A): at
     * most 32, unique by id, each running a handler whose action `allowedActions` grants. The list
     * is the grant; `control` is no action. Read by both agents through the bounds manifest.
     */
    controls: z
      .array(GameControlSchema)
      .max(GAME_CONTROL_LIMITS.controls, "may list at most 32 controls; drop some")
      .superRefine((controls, ctx) => {
        const seen = new Set<string>();
        for (const [index, control] of controls.entries()) {
          if (seen.has(control.id)) {
            ctx.addIssue({
              code: "custom",
              path: [index, "id"],
              message: `repeats ${control.id} of an earlier control; give each control its own id, or drop one`,
            });
          }
          seen.add(control.id);
        }
      })
      .optional(),
    /** Update safety bounds (required when `game-update` is allowed). */
    updateLimits: GameServerUpdateLimitsSchema.optional(),
    /** World backup bounds (required when `world-backup` or `game-update` is allowed). */
    backupLimits: GameServerBackupLimitsSchema.optional(),
  })
  .superRefine((agent, ctx) => {
    const actions = new Set(agent.allowedActions);
    checkGameRcon(agent, ctx);
    if (containerPathsOverlap(agent.appDataPath, GAME_APP_CONTROL_PATH)) {
      ctx.addIssue({
        code: "custom",
        path: ["appDataPath"],
        message: `must be apart from ${GAME_APP_CONTROL_PATH}, where the game's container reads the agent's update requests; choose a folder such as /data`,
      });
    }
    if (
      agent.console === "linuxgsm" &&
      containerPathsOverlap(agent.appDataPath, GAME_APP_TMUX_ROOT)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["appDataPath"],
        message: `must be apart from ${GAME_APP_TMUX_ROOT}, which holds the game's tmux folder (${GAME_APP_TMUX_ROOT}/tmux-<the deploy user's UID>) the console relay shares with console: linuxgsm; choose a folder such as /data`,
      });
    }
    for (const [index, control] of (agent.controls ?? []).entries()) {
      const handler: GameControlHandler = GAME_CONTROL_HANDLERS[control.handler];
      if (handler.action !== undefined && !actions.has(handler.action)) {
        ctx.addIssue({
          code: "custom",
          path: ["controls", index, "handler"],
          message: `runs the ${handler.action} action, which allowedActions doesn't grant, and a control never widens the plan's actions; add ${handler.action} to allowedActions, or remove this control`,
        });
      }
      const dialectIssue = gameControlDialectIssue(control.handler, agent.rcon?.dialect);
      if (dialectIssue !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["controls", index, "handler"],
          message: dialectIssue,
        });
      } else if (handler.moderation === true) {
        checkControlParams(
          control.handler,
          control.params,
          gameControlHandlerParams(control.handler, agent.rcon?.dialect),
          ctx,
          ["controls", index, "params"],
        );
      }
    }
    if (agent.query !== undefined && !actions.has("status")) {
      ctx.addIssue({
        code: "custom",
        path: ["query"],
        message:
          "is read only while the agent answers status; add status to allowedActions, or remove query",
      });
    }
    if (actions.has("config-edit")) {
      if (agent.writableConfigs === undefined || agent.writableConfigs.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["writableConfigs"],
          message:
            'is required and must list at least one allowlisted config file when "config-edit" is in allowedActions',
        });
      }
    }
    if (actions.has("game-update")) {
      if (agent.updateLimits === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["updateLimits"],
          message:
            'is required when "game-update" is in allowedActions (and must set requireBackupFirst: true)',
        });
      }
      if (agent.backupLimits === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["backupLimits"],
          message:
            'is required when "game-update" is in allowedActions because every game update takes a world backup first',
        });
      }
      if (agent.worldDir === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["worldDir"],
          message:
            'is required when "game-update" is in allowedActions so the pre-update backup knows which live world folder inside dataDir to archive',
        });
      }
    } else if (actions.has("world-backup")) {
      if (agent.backupLimits === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["backupLimits"],
          message: 'is required when "world-backup" is in allowedActions',
        });
      }
      if (agent.worldDir === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["worldDir"],
          message:
            'is required when "world-backup" is in allowedActions so the agent knows which live world folder inside dataDir to archive',
        });
      }
    }
    checkGameWritableConfigs(agent.writableConfigs, ctx, ["writableConfigs"]);
    if (agent.backupLimits !== undefined) {
      if (
        agent.worldDir !== undefined &&
        gamePathsOverlap(agent.backupLimits.dir, agent.worldDir)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["backupLimits", "dir"],
          message: `must not overlap worldDir ("${agent.worldDir}"): pruning backups to maxCount must never delete live world data (ADR 0043 D3)`,
        });
      }
      if (agent.writableConfigs !== undefined) {
        for (const [index, entry] of agent.writableConfigs.entries()) {
          // Backups are in the game's data, so a file in the home folder is never among them.
          if (
            gameConfigRoot(entry) === "data" &&
            gamePathsOverlap(agent.backupLimits.dir, entry.path)
          ) {
            ctx.addIssue({
              code: "custom",
              path: ["backupLimits", "dir"],
              message: `must not overlap writableConfigs[${index}].path ("${entry.path}"): pruning backups to maxCount must never delete config files (ADR 0043 D3)`,
            });
          }
        }
      }
    }
  });
export type GameServerAgent = z.output<typeof GameServerAgentSchema>;

/**
 * Strict pattern for a game-server runtime migration identifier (`gameServer.migration.id`,
 * feature 092, spec FR-9201): `m-YYYYMMDD-<6 lowercase hex>`. Read by the migration
 * (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and `drift`.
 */
export const GAME_MIGRATION_ID_RE = /^m-[0-9]{8}-[0-9a-f]{6}$/;

/**
 * Recorded lifecycle steps of a game-server runtime migration (`gameServer.migration.step`,
 * feature 092, spec FR-9201): `started` from the run's first server change until the check
 * passes, then `cut-over`. Read by the migration (`opscrew game migrate`), the guard
 * (`requireNoGameMigration`), `status` and `drift`.
 */
export const GAME_MIGRATION_STEPS = ["started", "cut-over"] as const;

/**
 * Schema for `gameServer.migration.step` (feature 092, spec FR-9201). Read by the migration
 * (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and `drift`.
 */
export const GameMigrationStepSchema = z.enum(GAME_MIGRATION_STEPS, {
  error: (issue) =>
    issue.input === undefined
      ? 'migration.step is required: must be "started" or "cut-over"; restore opscrew/plan.yaml or let `opscrew game migrate` write it'
      : 'migration.step must be "started" or "cut-over"; restore opscrew/plan.yaml or finish/abort with `opscrew game migrate`',
});
export type GameMigrationStep = z.output<typeof GameMigrationStepSchema>;

/** Lowercase 64-character SHA-256 hex digest for `gameServer.migration.archive.sha256` (FR-9201). */
const LOWERCASE_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Source `gameServer` settings before a runtime migration (`gameServer.migration.from`,
 * feature 092, spec FR-9201, FR-9202): the source's `runtime`, `linuxgsm` and `agent` as the plan
 * on GitHub's deploy branch had them. Never nests another `migration`. Read by the migration
 * (`opscrew game migrate`, for rollback and `--abort`), the guard (`requireNoGameMigration`),
 * `status` and `drift`.
 */
export const GameMigrationFromSchema = z
  .strictObject(
    {
      /**
       * Source runtime being migrated away from (`"docker"` or `"linuxgsm"`), which must differ
       * from `gameServer.runtime` (spec FR-9201, FR-9202). Read by the migration
       * (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and `drift`.
       */
      runtime: GameServerRuntimeSchema,
      /**
       * Source bare-metal LinuxGSM settings when `from.runtime` is `"linuxgsm"`, validated with
       * {@link LinuxGsmConfigSchema} (spec FR-9201). Read by the migration (`opscrew game migrate`),
       * the guard (`requireNoGameMigration`), `status` and `drift`.
       */
      linuxgsm: LinuxGsmConfigSchema.optional(),
      /**
       * Source game-server action agent bounds, validated with {@link GameServerAgentSchema}
       * (spec FR-9201). Read by the migration (`opscrew game migrate`), the guard
       * (`requireNoGameMigration`), `status` and `drift`.
       */
      agent: GameServerAgentSchema.optional(),
      /**
       * Source `processes.workers` as the plan on GitHub's deploy branch had them (issue #632).
       * Optional so plans written before this field keep their exact bytes and hashes; new
       * migrations always record it so `--abort` and automatic rollback restore the exact workers.
       */
      workers: z.array(WorkerSchema).optional(),
      /**
       * Source `deploy.healthTimeoutSeconds` when the Docker source set one (#621, #632). Native
       * LinuxGSM forbids `deploy.healthTimeoutSeconds`, so recording it here lets `--abort` and
       * automatic rollback restore it cleanly without manual edits.
       */
      healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional(),
      /**
       * Source `app.healthCheck` when moving between Docker (`kind: "linuxgsm"`) and bare-metal
       * LinuxGSM (`kind: "process"`, #650, #632). Optional so plans written before this field keep
       * their exact bytes and hashes; recorded so `--abort` and automatic rollback restore the
       * source health check cleanly.
       */
      healthCheck: HealthCheckSchema.optional(),
    },
    {
      error: (issue) => {
        if (issue.code === "unrecognized_keys") {
          if (issue.keys.includes("migration")) {
            return `migration.from cannot contain a nested migration (found ${issue.keys.join(", ")}); remove migration from gameServer.migration.from or restore opscrew/plan.yaml`;
          }
          return `migration.from takes only runtime, linuxgsm, agent, workers, healthTimeoutSeconds and healthCheck; remove ${issue.keys.join(", ")}`;
        }
        if (issue.code === "invalid_type") {
          return "migration.from must be an object with runtime (and optionally linuxgsm, agent, workers, healthTimeoutSeconds and healthCheck); restore opscrew/plan.yaml";
        }
        return undefined;
      },
    },
  )
  .superRefine((from, ctx) => {
    if (from.runtime === "linuxgsm" && from.healthTimeoutSeconds !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["healthTimeoutSeconds"],
        message:
          "bare-metal LinuxGSM has no container health wait, so migration.from.healthTimeoutSeconds applies only when migration.from.runtime is docker; remove healthTimeoutSeconds",
      });
    }
    if (from.runtime === "linuxgsm" && from.healthCheck?.kind === "linuxgsm") {
      ctx.addIssue({
        code: "custom",
        path: ["healthCheck", "kind"],
        message:
          "bare-metal LinuxGSM has no container health check, so migration.from.healthCheck.kind cannot be linuxgsm when migration.from.runtime is linuxgsm; use kind: process instead",
      });
    }
    checkGameRuntime(
      {
        runtime: from.runtime,
        linuxgsm: from.linuxgsm,
        console: from.agent?.console,
      },
      ctx,
    );
    checkGameControlRequires(
      {
        runtime: from.runtime,
        console: from.agent?.console ?? (from.runtime === "docker" ? "attach" : undefined),
        dialect: from.agent?.rcon?.dialect,
        controls: from.agent?.controls,
      },
      ctx,
    );
    if (
      from.runtime === "linuxgsm" &&
      from.agent?.enabled === true &&
      from.agent.console === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["agent", "console"],
        message:
          'is required when migration.from.runtime is "linuxgsm" and migration.from.agent.enabled is true: set console to "linuxgsm"',
      });
    }
  });
export type GameMigrationFrom = z.output<typeof GameMigrationFromSchema>;

/**
 * Verified backup archive metadata recorded once the backup passes `tar --compare`
 * (`gameServer.migration.archive`, feature 092, spec FR-9201). Read by the migration
 * (`opscrew game migrate`, including `--finish`'s `purge-source` check), the guard
 * (`requireNoGameMigration`), `status` and `drift`.
 */
export const GameMigrationArchiveSchema = z.strictObject(
  {
    /**
     * Lowercase 64-character SHA-256 hex digest of the verified backup archive (`source.tar`).
     * Read by the migration (`opscrew game migrate`), the guard (`requireNoGameMigration`),
     * `status` and `drift`.
     */
    sha256: z
      .string({
        error: (issue) =>
          issue.input === undefined
            ? "archive.sha256 is required: 64 lowercase hex characters; restore opscrew/plan.yaml or re-run `opscrew game migrate`"
            : "archive.sha256 must be 64 lowercase hex characters; restore opscrew/plan.yaml or re-run `opscrew game migrate`",
      })
      .regex(
        LOWERCASE_SHA256_RE,
        "archive.sha256 must be 64 lowercase hex characters (0-9, a-f); restore opscrew/plan.yaml or re-run `opscrew game migrate`",
      ),
    /**
     * Size of the verified backup archive in bytes (safe non-negative integer). Read by the
     * migration (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and
     * `drift`.
     */
    bytes: z
      .int({
        error: (issue) =>
          issue.input === undefined
            ? "archive.bytes is required: a safe non-negative integer byte count; restore opscrew/plan.yaml"
            : "archive.bytes must be a safe non-negative integer (0 to 9007199254740991); restore opscrew/plan.yaml",
      })
      .min(
        0,
        "archive.bytes must be a safe non-negative integer (0 or more); restore opscrew/plan.yaml",
      ),
    /**
     * Count of entries recorded in the verified backup manifest (safe non-negative integer).
     * Read by the migration (`opscrew game migrate`), the guard (`requireNoGameMigration`),
     * `status` and `drift`.
     */
    files: z
      .int({
        error: (issue) =>
          issue.input === undefined
            ? "archive.files is required: a safe non-negative integer file count; restore opscrew/plan.yaml"
            : "archive.files must be a safe non-negative integer (0 to 9007199254740991); restore opscrew/plan.yaml",
      })
      .min(
        0,
        "archive.files must be a safe non-negative integer (0 or more); restore opscrew/plan.yaml",
      ),
  },
  {
    error: (issue) => {
      if (issue.code === "unrecognized_keys") {
        return `migration.archive takes only sha256, bytes and files; remove ${issue.keys.join(", ")}`;
      }
      if (issue.code === "invalid_type") {
        return "migration.archive must be { sha256, bytes, files }, or left out before the backup is verified; restore opscrew/plan.yaml";
      }
      return undefined;
    },
  },
);
export type GameMigrationArchive = z.output<typeof GameMigrationArchiveSchema>;

/**
 * In-progress runtime migration record between Docker (`docker`) and native LinuxGSM (`linuxgsm`)
 * on `plan.gameServer.migration` (feature 092, spec FR-9201, FR-9202, plan.md D4, D10). Written
 * and cleared only by `opscrew game migrate` (never by `opscrew design`). Read by the migration
 * (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and `drift`.
 */
export const GameMigrationSchema = z.strictObject(
  {
    /**
     * Unique migration attempt id matching `^m-[0-9]{8}-[0-9a-f]{6}$` (for example
     * `m-20261218-1a2b3c`). Read by the migration (`opscrew game migrate`), the guard
     * (`requireNoGameMigration`), `status` and `drift`.
     */
    id: z
      .string({
        error: (issue) =>
          issue.input === undefined
            ? "migration.id is required: must match m-YYYYMMDD-<6 lowercase hex>; restore opscrew/plan.yaml or let `opscrew game migrate` write it"
            : "migration.id must match m-YYYYMMDD-<6 lowercase hex> (for example m-20261218-1a2b3c); restore opscrew/plan.yaml or let `opscrew game migrate` write it",
      })
      .regex(
        GAME_MIGRATION_ID_RE,
        "migration.id must match m-YYYYMMDD-<6 lowercase hex> (for example m-20261218-1a2b3c); restore opscrew/plan.yaml or let `opscrew game migrate` write it",
      ),
    /**
     * RFC 3339 timestamp when the migration started (for example `2026-12-18T14:30:00Z` or with a
     * numeric offset). Read by the migration (`opscrew game migrate`), the guard
     * (`requireNoGameMigration`), `status` and `drift`.
     */
    startedAt: z.iso.datetime({
      offset: true,
      error: (issue) =>
        issue.input === undefined
          ? "migration.startedAt is required: an RFC 3339 timestamp such as 2026-12-18T14:30:00Z; restore opscrew/plan.yaml"
          : "migration.startedAt must be an RFC 3339 timestamp (for example 2026-12-18T14:30:00Z); restore opscrew/plan.yaml or re-run `opscrew game migrate`",
    }),
    /**
     * Current migration step (`"started"` or `"cut-over"`). Read by the migration
     * (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and `drift`.
     */
    step: GameMigrationStepSchema,
    /**
     * Source `gameServer` settings (`runtime`, `linuxgsm`, `agent`) as the deploy branch had them
     * before the move. Read by the migration (`opscrew game migrate`), the guard
     * (`requireNoGameMigration`), `status` and `drift`.
     */
    from: GameMigrationFromSchema,
    /**
     * Verified backup archive digest and counts, set once the backup is verified. Read by the
     * migration (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and
     * `drift`.
     */
    archive: GameMigrationArchiveSchema.optional(),
  },
  {
    error: (issue) => {
      if (issue.code === "unrecognized_keys") {
        return `gameServer.migration takes only id, startedAt, step, from and archive; remove ${issue.keys.join(", ")}`;
      }
      if (issue.code === "invalid_type") {
        return "gameServer.migration must be a migration record written by `opscrew game migrate`, or removed";
      }
      return undefined;
    },
  },
);
export type GameMigration = z.output<typeof GameMigrationSchema>;

/** What each RCON protocol runs over. */
const rconTransport = (protocol: GameRconProtocol): "tcp" | "udp" =>
  linuxGsmRconTransport({ protocol });

/**
 * RCON's port among a native game's ports (094 spec FR-9403, plan.md Q9): a port with
 * `set: agent` is the one `agent.rcon` is on, and `agent.rcon.port` is where a port of `ports`
 * moves, listed with the protocol RCON runs over. Paths start at `gameServer`.
 */
function checkRconPort(
  ports: readonly LinuxGsmPort[],
  offset: number,
  rcon: GameServerRcon | undefined,
  ctx: z.core.$RefinementCtx,
  consoleRcon?: string,
): void {
  const game = linuxGsmRconGame(consoleRcon);
  if (game !== undefined && rcon !== undefined) {
    // #600: `console: rcon` natively. The port is listed, so that design moves it with the others
    // and no other game takes it, and never public.
    const transport = linuxGsmRconTransport(game);
    if (game.port === "public") {
      // The game's own port, already listed as the one players use (#601).
      const played = ports.filter(
        (entry) => entry.protocol === transport && entry.public && entry.set !== "agent",
      );
      if (!played.some((entry) => entry.default + offset === rcon.port)) {
        const where = played.map((entry) => String(entry.default + offset));
        ctx.addIssue({
          code: "custom",
          path: ["agent", "rcon", "port"],
          message: `is ${rcon.port}, but ${consoleRcon}'s console answers on ${transport} at the game's own public port; ${where.length === 0 ? "list that port in linuxgsm.ports" : `set it to ${orText(where)}, the one players connect to`}`,
        });
      }
      return;
    }
    const index = ports.findIndex(
      (entry) => entry.default + offset === rcon.port && entry.protocol === transport,
    );
    const entry = ports[index];
    const set = game.port === "game" ? "derived" : "agent";
    const wanted = `{ name: rcon, protocol: ${transport}, default: ${rcon.port - offset}, public: false, set: ${set} }`;
    if (entry === undefined || entry.set !== set || entry.public) {
      ctx.addIssue({
        code: "custom",
        path: entry === undefined ? ["agent", "rcon", "port"] : ["linuxgsm", "ports", index],
        message:
          entry === undefined
            ? `is ${rcon.port}, and ${consoleRcon}'s RCON answers there on ${transport}, which linuxgsm.ports doesn't list; add ${wanted}`
            : `is where ${consoleRcon}'s RCON answers, so it must be private and ${set === "agent" ? "written by the agent" : "follow the game's own port"}; make it ${wanted}`,
      });
    }
    return;
  }
  for (const [index, entry] of ports.entries()) {
    const moved = entry.default + offset;
    if (entry.set !== "agent" || rcon?.port === moved) continue;
    ctx.addIssue({
      code: "custom",
      path: ["linuxgsm", "ports", index, "set"],
      message:
        rcon === undefined
          ? `is "agent", but the agent has no rcon to write port ${entry.name}; add agent.rcon on port ${moved}, or list the port's targets in set`
          : `is "agent", but agent.rcon.port is ${rcon.port}, not ${moved}, where port ${entry.name} moves; set agent.rcon.port to ${moved}, or list the port's targets in set`,
    });
  }
  if (rcon === undefined) return;
  const there = ports.filter((entry) => entry.default + offset === rcon.port);
  if (there.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["agent", "rcon", "port"],
      message: `is ${rcon.port}, where no port in linuxgsm.ports moves to; list the game's RCON port there with set: "agent", and set this to where it moves`,
    });
    return;
  }
  // The agent's own port, else any port of that number: another protocol leaves RCON's port free.
  const protocol = rcon.protocol ?? "source";
  const transport = rconTransport(protocol);
  const own = there.filter((entry) => entry.set === "agent");
  const listed = own.length > 0 ? own : there;
  const [first] = listed;
  if (first !== undefined && !listed.some((entry) => entry.protocol === transport)) {
    ctx.addIssue({
      code: "custom",
      path: ["linuxgsm", "ports", ports.indexOf(first), "protocol"],
      message: `is ${first.protocol}, but agent.rcon on this port speaks ${protocol}, which runs over ${transport}; set protocol: ${transport}`,
    });
  }
}

/** Optional game-server settings on `opscrew/plan.yaml` (`plan.gameServer`, ADR 0043, Feature 082). */
export const GameServerSchema = z
  .strictObject({
    runtime: GameServerRuntimeSchema.optional(),
    linuxgsm: LinuxGsmConfigSchema.optional(),
    agent: GameServerAgentSchema.optional(),
    /**
     * In-progress runtime migration between Docker and native LinuxGSM (feature 092, spec
     * FR-9201, FR-9202). Absent when no migration is active; never written by `opscrew design`.
     * Read by the migration (`opscrew game migrate`), the guard (`requireNoGameMigration`),
     * `status` and `drift`.
     */
    migration: GameMigrationSchema.optional(),
  })
  .superRefine((gameServer, ctx) => {
    checkGameRuntime(
      {
        runtime: gameServer.runtime,
        linuxgsm: gameServer.linuxgsm,
        console: gameServer.agent?.console,
      },
      ctx,
    );
    checkGameRconRuntime(
      {
        runtime: gameServer.runtime,
        linuxgsm: gameServer.linuxgsm,
        console: gameServer.agent?.console,
        rcon: gameServer.agent?.rcon,
      },
      ctx,
      ["agent", "rcon"],
    );
    const runtime = gameServer.runtime ?? "docker";
    checkGameControlRequires(
      {
        runtime,
        // In Docker, an agent without console attaches; natively it must name linuxgsm.
        console: gameServer.agent?.console ?? (runtime === "docker" ? "attach" : undefined),
        dialect: gameServer.agent?.rcon?.dialect,
        controls: gameServer.agent?.controls,
      },
      ctx,
    );
    if (
      gameServer.runtime === "linuxgsm" &&
      gameServer.agent?.enabled === true &&
      gameServer.agent.console === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["agent", "console"],
        message:
          'is required when gameServer.runtime is "linuxgsm" and gameServer.agent.enabled is true: set console to "linuxgsm"',
      });
    }
    checkLinuxGsmPortGrants(gameServer.linuxgsm, gameServer.agent?.writableConfigs, ctx);
    if (runtime === "linuxgsm") checkLinuxGsmRconGrants(gameServer, ctx);
    if (runtime !== "linuxgsm") {
      for (const [index, entry] of (gameServer.agent?.writableConfigs ?? []).entries()) {
        if (!("fields" in entry) || entry.root === undefined) continue;
        ctx.addIssue({
          code: "custom",
          path: ["agent", "writableConfigs", index, "root"],
          message:
            'is only for a bare-metal LinuxGSM game (runtime: "linuxgsm"); in Docker every path starts in the game\'s data, so remove root',
        });
      }
    }
    // Spec FR-9403: the agent queries the game where its query port moved.
    const ports = gameServer.linuxgsm?.ports;
    const query = gameServer.agent?.query;
    if (ports !== undefined && query !== undefined) {
      const offset = gameServer.linuxgsm?.portOffset ?? 0;
      const moved = ports.flatMap((entry) =>
        entry.protocol === "udp" ? [entry.default + offset] : [],
      );
      if (!moved.includes(query.port)) {
        ctx.addIssue({
          code: "custom",
          path: ["agent", "query", "port"],
          message:
            moved.length === 0
              ? `is ${query.port}, but linuxgsm.ports has no udp port; add the game's query port there, and set this to where it moves`
              : `is ${query.port}, where no udp port in linuxgsm.ports moves to; set it to the moved query port, ${orText(moved.map(String))}`,
        });
      }
    }
    if (ports !== undefined) {
      const serverScript = gameServer.linuxgsm?.serverScript;
      const usesOwnRcon =
        gameServer.agent?.rcon !== undefined &&
        (gameServer.agent.console === "rcon" || gameServer.agent.rcon.dialect !== undefined) &&
        linuxGsmRconGame(serverScript) !== undefined;
      checkRconPort(
        ports,
        gameServer.linuxgsm?.portOffset ?? 0,
        gameServer.agent?.rcon,
        ctx,
        usesOwnRcon ? serverScript : undefined,
      );
    }
    if (gameServer.migration !== undefined && gameServer.migration.from.runtime === runtime) {
      ctx.addIssue({
        code: "custom",
        path: ["migration", "from", "runtime"],
        message: `migration.from.runtime ("${gameServer.migration.from.runtime}") cannot equal gameServer.runtime ("${runtime}"): a runtime migration moves between docker and linuxgsm; restore opscrew/plan.yaml or finish/abort with \`opscrew game migrate\``,
      });
    }
  });
export type GameServerSettings = z.output<typeof GameServerSchema>;

/** The plan's enabled game-server action agent settings, or `undefined` when absent or disabled. */
export function gameServerAgentOf(plan: {
  readonly gameServer?: GameServerSettings | undefined;
}): GameServerAgent | undefined {
  return plan.gameServer?.agent?.enabled === true ? plan.gameServer.agent : undefined;
}

/** The plan's game-server runtime (`"linuxgsm"` or `"docker"`, defaulting to `"docker"`). */
export function gameServerRuntimeOf(plan: {
  readonly gameServer?: GameServerSettings | undefined;
}): GameServerRuntime {
  return plan.gameServer?.runtime === "linuxgsm" ? "linuxgsm" : "docker";
}

/** The plan's bare-metal LinuxGSM config when `gameServer.runtime === "linuxgsm"`, else `undefined`. */
export function linuxGsmOf(plan: {
  readonly gameServer?: GameServerSettings | undefined;
}): LinuxGsmConfig | undefined {
  return plan.gameServer?.runtime === "linuxgsm" ? plan.gameServer.linuxgsm : undefined;
}

/**
 * A native game's ports on its server, `<port>/<tcp|udp>`: `linuxgsm.ports` moved by `portOffset`,
 * public and loopback-only alike (feature 094), and with `console: rcon` RCON's own (#600), so a
 * game without `ports` keeps it for itself too.
 */
export function linuxGsmPortSpecs(plan: {
  readonly gameServer?: GameServerSettings | undefined;
}): string[] {
  const linuxgsm = linuxGsmOf(plan);
  const offset = linuxgsm?.portOffset ?? 0;
  const ports = (linuxgsm?.ports ?? []).map(
    (entry) => `${entry.default + offset}/${entry.protocol}`,
  );
  const rcon = linuxGsmRconPort(plan);
  return rcon === undefined || ports.includes(rcon) ? ports : [...ports, rcon];
}

/**
 * Where RCON of a native game in `LINUXGSM_RCON_GAMES` answers, `<port>/<tcp|udp>` (#600, #634),
 * when OpsCrew keeps that port off the public ones; none for a console on the game's own public
 * port (#601).
 */
export function linuxGsmRconPort(plan: {
  readonly gameServer?: GameServerSettings | undefined;
}): string | undefined {
  const agent = gameServerAgentOf(plan);
  const game = linuxGsmRconGame(linuxGsmOf(plan)?.serverScript);
  if (
    agent?.rcon === undefined ||
    (agent.console !== "rcon" && agent.rcon.dialect === undefined) ||
    game === undefined
  ) {
    return undefined;
  }
  if (game.port === "public") return undefined;
  return `${agent.rcon.port}/${linuxGsmRconTransport(game)}`;
}

/**
 * True when RCON of this native game takes a token the game makes (Satisfactory, #601): its owner
 * gives it to OpsCrew, which can't generate it.
 */
export function linuxGsmRconToken(plan: {
  readonly gameServer?: GameServerSettings | undefined;
}): boolean {
  return (
    gameServerAgentOf(plan)?.console === "rcon" &&
    linuxGsmRconGame(linuxGsmOf(plan)?.serverScript)?.token === true
  );
}

/**
 * The plan's active game-server runtime migration record (`plan.gameServer.migration`, feature
 * 092), or `undefined` when no migration is recorded. Read by the migration
 * (`opscrew game migrate`), the guard (`requireNoGameMigration`), `status` and `drift`.
 */
export function gameServerMigrationOf(plan: {
  readonly gameServer?: GameServerSettings | undefined;
}): GameMigration | undefined {
  return plan.gameServer?.migration;
}
