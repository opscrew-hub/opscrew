/**
 * Bounded standing approval for day-to-day game server actions (`plan.gameServer`, ADR 0043,
 * issue #162).
 *
 * A project owner opts in per app and environment through `opscrew/plan.yaml`. Every bound is
 * named explicitly here so the installing host plan's SHA-256 approval binds to it and the target
 * action agent enforces the root-owned read-only bounds manifest locally.
 */
import { z } from "zod";
import { AbsContainerPathSchema, normalizeContainerPath } from "./companions";
import { EnvVarNameSchema, PortSchema } from "./enums";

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

/** Bare-metal LinuxGSM runtime settings (`runtime: "linuxgsm"`, Feature 082, #346). */
export const LinuxGsmConfigSchema = z.strictObject({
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
});
export type LinuxGsmConfig = z.output<typeof LinuxGsmConfigSchema>;

/**
 * Checks `rcon` against the runtime (feature 091, spec FR-9102), for the plan's agent and the
 * declared app's `game` and `game.agent`: natively, `rcon` takes only a dialect that runs on bare
 * metal, with that dialect's `linuxgsm.serverScript`. `rconPath` is where `rcon` sits. Without a
 * dialect, {@link checkGameRcon} refuses `rcon` natively; `console: rcon` natively is
 * {@link checkGameRuntime}'s.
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
  const dialect = game.rcon?.dialect;
  // `console: rcon` natively keeps checkGameRuntime's message alone.
  if (game.runtime === "linuxgsm" && dialect !== undefined && game.console !== "rcon") {
    const own: GameRconDialect = GAME_RCON_DIALECTS[dialect];
    const script = own.nativeServerScript;
    const serverScript = game.linuxgsm?.serverScript;
    if (script === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [...rconPath, "dialect"],
        message: `is ${dialect}, which OpsCrew reaches only in Docker; remove rcon, or set runtime: "docker"`,
      });
    } else if (serverScript !== undefined && serverScript !== script) {
      ctx.addIssue({
        code: "custom",
        path: [...rconPath],
        message: `with dialect ${dialect} is only for linuxgsm.serverScript: ${script} on runtime: "linuxgsm", not ${serverScript}; remove rcon, or set runtime: "docker" to reach this game over RCON`,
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
    // Natively, console commands go only through the game's tmux session; RCON serves controls.
    if (game.console === "attach" || game.console === "rcon") {
      ctx.addIssue({
        code: "custom",
        path: ["console"],
        message: `cannot be "${game.console}" with runtime: "linuxgsm": bare-metal LinuxGSM sends console commands through the game's tmux session, so set console to "linuxgsm"${game.console === "rcon" ? ' (or use runtime: "docker" to reach the game over RCON)' : ""}`,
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

/**
 * The RCON protocols the game-server agent speaks (feature 091, spec FR-9101, FR-9103): `source` is
 * Valve's Source RCON over TCP, the agent's client today; `bercon` is BattlEye's RCON framing over
 * UDP, which Arma Reforger speaks. Read by the plan's schema; the agents get the plan's choice
 * through the bounds manifest and pick their adapter only from it.
 */
export const GAME_RCON_PROTOCOLS = ["source", "bercon"] as const;

export const GameRconProtocolSchema = z.enum(GAME_RCON_PROTOCOLS, {
  error: `must be one of: ${GAME_RCON_PROTOCOLS.join(", ")}, the RCON protocols OpsCrew speaks; leave it out for source`,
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

/**
 * A game's RCON command set (plan.md D1, D5): the protocol it speaks, the LinuxGSM script whose game
 * may use it on bare metal, each moderation handler it runs with the game permission that handler
 * needs, and the capabilities it opts out of.
 */
export interface GameRconDialect {
  /** The protocol the game speaks; `rcon.protocol` must name it. */
  readonly protocol: GameRconProtocol;
  /**
   * The only `linuxgsm.serverScript` with which a native plan may name this dialect; absent, the
   * dialect is for Docker only.
   */
  readonly nativeServerScript?: string;
  /** The moderation handlers the dialect runs, each with the game permission it needs. */
  readonly handlers: Readonly<
    Partial<Record<GameModerationHandlerId, { readonly permission: GameRconPermission }>>
  >;
  /** Capabilities the dialect declares unsupported, so no handler is built for them. */
  readonly unsupported: readonly string[];
}

/**
 * The RCON dialects (spec FR-9101, FR-9150; ADR 0043, the 2026-12-17 amendment for #383 and #391):
 * `arma-reforger` speaks `bercon`, runs natively only with the `armarserver` script, and runs every
 * moderation handler; it has no announce command. Read by the plan's schema here, by
 * {@link gameRconPermission}, and by the agents' dialects, whose own copy a parity test compares.
 */
export const GAME_RCON_DIALECTS = {
  "arma-reforger": {
    protocol: "bercon",
    nativeServerScript: "armarserver",
    handlers: {
      "players.list": { permission: "monitor" },
      "players.kick": { permission: "admin" },
      "players.ban": { permission: "admin" },
      "players.ban-permanent": { permission: "admin" },
      "bans.list": { permission: "admin" },
      "bans.remove": { permission: "admin" },
    },
    unsupported: ["announce"],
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
     * private network in Docker and on the loopback address natively; never a public port.
     */
    port: PortSchema,
    /** The app variable the game reads RCON's password from, such as `RCON_PASSWORD`. */
    passwordVar: EnvVarNameSchema,
    /**
     * The protocol RCON speaks, one of {@link GAME_RCON_PROTOCOLS} (spec FR-9101). Left out, it is
     * `source`, today's behaviour, and nothing writes a default. Read by the game agents through
     * the bounds manifest once feature 091's agents land; until then the renderer refuses it.
     */
    protocol: GameRconProtocolSchema.optional(),
    /**
     * The game's command set, one of {@link GAME_RCON_DIALECTS} (spec FR-9101): needed for the
     * moderation handlers, and for `rcon` without `console: rcon`. `protocol` must name the
     * dialect's protocol. Read by the game agents through the bounds manifest once feature 091's
     * agents land; until then the renderer refuses it.
     */
    dialect: GameRconDialectSchema.optional(),
  })
  .superRefine((rcon, ctx) => {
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
 * Checks `rcon` against `console` (plan.md D1), for the plan's agent and the declared app's `game`:
 * `console: rcon` requires `rcon`; any other console takes `rcon` only with a dialect, for
 * controls. Runtime rules are {@link checkGameRuntime}'s.
 */
export function checkGameRcon(
  game: {
    readonly console?: GameServerConsole | undefined;
    readonly rcon?: GameServerRcon | undefined;
  },
  ctx: z.core.$RefinementCtx,
): void {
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

/**
 * The file formats a typed `writableConfigs` entry may name (spec FR-8902; ADR 0043, 2026-12-16
 * amendment). Read by the plan's schema and by both game agents' config adapters, one per format.
 */
export const GAME_CONFIG_FORMATS = ["json", "ini", "properties", "keyvalue"] as const;

export type GameConfigFormat = (typeof GAME_CONFIG_FORMATS)[number];

/**
 * The extensions each typed format fits (spec FR-8902). Read by the plan's schema, which checks a
 * typed entry's path against its format.
 */
const GAME_CONFIG_FORMAT_EXTENSIONS: Readonly<Record<GameConfigFormat, readonly string[]>> = {
  json: [".json"],
  ini: [".ini", ".cfg", ".conf"],
  properties: [".properties"],
  keyvalue: [".properties", ".ini", ".cfg", ".conf", ".txt"],
};

/**
 * The typed grants' limits (spec FR-8903, FR-8904, FR-8908; research.md R9). They keep the bounds
 * manifest under about 48 KiB and the largest read reply about 31 KiB, under both agents' 64 KiB
 * limits. Read by the plan's schema here; the agents get the checked grants in the manifest.
 */
export const GAME_CONFIG_LIMITS = {
  /** Typed files per plan. */
  typedFiles: 8,
  /** Fields per typed file. */
  fieldsPerFile: 50,
  /** Characters (printable ASCII, so also bytes) per pointer. */
  pointerLength: 256,
  /** Tokens per `json` pointer. */
  jsonPointerTokens: 8,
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
 * folder, systemd's user units and login environment, pip's and GnuPG's settings (`pip` or `.pip`,
 * `gnupg` or `.gnupg`). In a LinuxGSM image the data folder is the
 * game user's home, so `.config/<name>/` there is read by the system, not by the game.
 */
const SYSTEM_CONFIG_SEGMENTS = new Set([
  "tmux",
  "environment.d",
  "systemd",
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
] as const;

/**
 * Splits a config key into uppercase identifier tokens across punctuation (`_`, `-`, `.`, `/`, `:`,
 * whitespace) and camelCase boundaries.
 */
function keyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toUpperCase());
}

/** The words {@link isSecretGameConfigKey} reads, exported so the server agent's copy is tested against them. */
export const SECRET_GAME_CONFIG_KEY_TOKENS: ReadonlySet<string> = SECRET_KEY_TOKENS;
/** The substrings {@link isSecretGameConfigKey} reads, exported for the same parity test. */
export const SECRET_GAME_CONFIG_KEY_SUBSTRINGS: readonly string[] = SECRET_KEY_SUBSTRINGS;

/**
 * True when `key` has a secret-shaped name (ADR 0043 D6: `PASSWORD`, `PASS`, `PW`, `PWD`, `SECRET`,
 * `TOKEN`, `KEY`, `AUTH`, `CREDENTIAL`, `PRIVATE`, `SALT`, `WEBHOOK`, `DSN`, `COOKIE`, `SESSION`,
 * `CERT`, `RCON_PASSWORD`, `ADMIN_PASSWORD`, `API_KEY`, or any name part ending in `PASS` or `PW`).
 */
export function isSecretGameConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SECRET_KEY_SUBSTRINGS.some((sub) => lower.includes(sub))) return true;
  return keyTokens(key).some(
    (token) => SECRET_KEY_TOKENS.has(token) || token.endsWith("PASS") || token.endsWith("PW"),
  );
}

/**
 * Name parts that keep a typed field `read` (spec FR-8906): network endpoints, code, locations and
 * content loaded. A name check backing up the owner's review of the plan, not a boundary.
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
]);

/**
 * Endings that mark a compound name part as read-only too (`serverport`, `rconport`, `queryport`),
 * while `hostname` and `gamemode` stay editable.
 */
const READ_ONLY_NAME_ENDINGS = ["PORT", "HOST", "ADDRESS", "URL", "PATH", "DIR", "COMMAND", "CMD"];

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
]);

/**
 * `key`'s name parts for the read-only check: split at punctuation, camelCase and between letters
 * and digits (`QueryPort2` is QUERY, PORT, 2), with `IPv4`, `IPv6` and other `IPv` parts read as IP.
 */
function readOnlyNameParts(key: string): string[] {
  return key
    .replace(/IPv/g, "Ipv")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .flatMap((token) => token.split(/(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/))
    .filter((part) => part.length > 0)
    .map((part) => part.toUpperCase())
    .map((part) => (part.startsWith("IPV") ? "IP" : part));
}

/** The name part of `key` that keeps its field read-only (spec FR-8906), if any. */
function readOnlyNamePart(key: string): string | undefined {
  return readOnlyNameParts(key).find(
    (part) =>
      READ_ONLY_NAME_PARTS.has(part) ||
      (!EDITABLE_NAME_PARTS.has(part) && READ_ONLY_NAME_ENDINGS.some((end) => part.endsWith(end))),
  );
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
 * Why `pointer` can't name a field of a typed `format` file with `access`, or `undefined` when it
 * can (spec FR-8904 to FR-8906). Read by the plan's schema; SecOps and the agents rely on it.
 * - every pointer: at most 256 characters of printable ASCII, without `"` or `\`, starting with
 *   `/`, with valid escapes and no empty token;
 * - its depth: `json` 1 to 8 tokens, `ini` `/<key>` or `/<section>/<key>`, `properties` and
 *   `keyvalue` exactly `/<key>`; an `ini` key never starts with `+`, `-`, `.` or `!`;
 * - no secret-shaped token anywhere ({@link isSecretGameConfigKey}), even with `access: read`;
 * - with `access: read-write`, no name part of the field's own key (the last token; never a
 *   section or parent name) that marks a port, an address, a command, a file location or loaded
 *   content, nor a compound part ending in `port`, `host`, `address`, `url`, `path`, `dir`,
 *   `command` or `cmd`.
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
  if (format === "json" && tokens.length > GAME_CONFIG_LIMITS.jsonPointerTokens) {
    return `names ${tokens.length} nested members, over the ${GAME_CONFIG_LIMITS.jsonPointerTokens} a json pointer may name; drop this field`;
  }
  if (format === "ini" && tokens.length > 2) {
    return "must be /<key> or /<section>/<key> in an ini file";
  }
  if ((format === "properties" || format === "keyvalue") && tokens.length !== 1) {
    return `must be /<key> in a ${format} file`;
  }
  const key = tokens[tokens.length - 1] ?? "";
  if (format === "json") {
    const index = tokens.find((token) => /^(?:\d+|-)$/.test(token));
    if (index !== undefined) {
      return `names "${index}", an array index; a field names an object member, never an array element, so drop this field`;
    }
  } else {
    if (/[=:\s[\];#]/.test(key)) {
      return `names the key "${key}", which holds =, :, a space, [, ], ; or #, so no line of a text file can set it; drop this field`;
    }
    const section = tokens.length === 2 ? (tokens[0] ?? "") : "";
    if (section.includes("]")) {
      return `names the section "${section}", which holds ], so no [section] line can name it; drop this field`;
    }
  }
  if (format === "properties" && key.startsWith("!")) {
    return `names "${key}", whose leading ! makes the line a comment in a properties file; drop this field`;
  }
  if (format === "ini" && /^[+\-.!]/.test(key)) {
    return `names "${key}", whose leading ${key[0]} marks an Unreal list line rather than one value; drop this field`;
  }
  const secret = tokens.find((token) => isSecretGameConfigKey(token));
  if (secret !== undefined) {
    return `names "${secret}", which looks like a secret or credential, so not even access: read may grant it (ADR 0043 D6); drop this field`;
  }
  const part = access === "read-write" ? readOnlyNamePart(key) : undefined;
  if (part !== undefined) {
    return `names "${key}", whose ${part} marks a port, address, command, file location or mod that owners may not change; set access: read, or drop this field`;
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
  if (rawPath.trim().length === 0) {
    return "must be a non-empty relative path under the game data root";
  }
  if (/[\r\n\0]/.test(rawPath)) {
    return "must not contain line breaks or NUL characters";
  }
  if (rawPath.includes("\\")) {
    return "must use forward slashes (`/`), not backslashes (`\\`)";
  }
  if (rawPath.startsWith("/")) {
    return "must be a relative path under the game data root, not an absolute path starting with `/`";
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    return "must be a relative path without a drive letter";
  }
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0) {
      return "must not contain empty path segments (`//`) or a trailing `/`";
    }
    if (segment === "..") {
      return "must not contain `..` path traversal";
    }
    if (segment === ".") {
      return "must not contain `.` path segments; write the canonical relative path directly";
    }
    if (!SAFE_PATH_SEGMENT.test(segment)) {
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

/**
 * Validates a writable config file path: must satisfy {@link gameServerPathIssue}, not be a file
 * LinuxGSM or the system reads (`lgsm`/`config-lgsm`/`tmux`/`environment.d`/`systemd`/`pip`/`gnupg`
 * folders, `secrets-*` files, files whose name starts with `.`), AND end in an extension that fits
 * how it is edited. Without `format` (a legacy `allowedKeys` entry) that is a `key=value` extension
 * (`.properties`, `.ini`, `.cfg`, `.conf`, `.txt`), so structured formats like `.json`, `.yaml`, or
 * `.yml` are never corrupted by line edits (review-177 S5); with `format` (a typed entry) it is
 * that format's extensions.
 */
export function gameServerWritableConfigPathIssue(
  rawPath: string,
  format?: GameConfigFormat,
): string | undefined {
  const baseIssue = gameServerPathIssue(rawPath);
  if (baseIssue !== undefined) return baseIssue;
  const own = notGameFileIssue(rawPath);
  if (own !== undefined) return `${own}; remove this writableConfigs entry`;
  const lower = rawPath.toLowerCase();
  if (format !== undefined) {
    const extensions = GAME_CONFIG_FORMAT_EXTENSIONS[format];
    if (!extensions.some((ext) => lower.endsWith(ext))) {
      return `must end in ${extensions.join(", ")} for format: ${format}; choose the format that fits the file, or another file`;
    }
    return undefined;
  }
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
       * The spellings of true and false in `ini`, `properties` and `keyvalue` files (when absent,
       * `true` and `false`), refused in `json` files, which keep JSON's own booleans. Read by both
       * agents' config adapters, which read and write only these two spellings.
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

/**
 * A typed writable game config file: its format and the fields owners may read or change (spec
 * FR-8901 to FR-8907; ADR 0043, 2026-12-16 amendment). Read by both agents, which read and patch
 * it through the format's adapter.
 */
export const GameServerTypedConfigSchema = z
  .strictObject({
    /**
     * Relative config file path inside `/game-data`, with an extension that fits `format`, refused
     * where legacy paths are. Read by both agents, which open only this file for the entry.
     */
    path: z.string().min(1, "must be a non-empty relative config file path"),
    /** How the agents parse and patch the file. */
    format: z.enum(GAME_CONFIG_FORMATS, {
      error: `format must be ${GAME_CONFIG_FORMATS.map(
        (format) => `${format} (${GAME_CONFIG_FORMAT_EXTENSIONS[format].join(", ")})`,
      )
        .join(", ")
        .replace(/, (?=[^,]+\([^)]*\)$)/, " or ")}`,
    }),
    /**
     * The granted fields: 1 to 50, no two the same or one inside another. Read by both agents'
     * config adapters, which read and patch only these.
     */
    fields: z
      .array(GameConfigFieldSchema)
      .min(1, "must list at least one field")
      .max(
        GAME_CONFIG_LIMITS.fieldsPerFile,
        "may list at most 50 fields in one file; grant fewer fields",
      ),
    /**
     * True for a file the game writes back while it runs or as it stops (ARK's
     * `GameUserSettings.ini`): both agents refuse to patch it while the game runs; reads still work.
     */
    requireStopped: z.boolean().optional(),
  })
  .superRefine((entry, ctx) => {
    const pathIssue = gameServerWritableConfigPathIssue(entry.path, entry.format);
    if (pathIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["path"], message: pathIssue });
    }
    const seen: { readonly pointer: string; readonly tokens: readonly string[] }[] = [];
    for (const [index, field] of entry.fields.entries()) {
      if (field.type === "boolean" && field.text !== undefined && entry.format === "json") {
        ctx.addIssue({
          code: "custom",
          path: ["fields", index, "text"],
          message:
            "is only for ini, properties and keyvalue files; json keeps its own true and false, so remove text",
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
      // INI sections and keys are matched without letter case.
      const tokens = parseGameConfigPointer(field.pointer).map((token) =>
        entry.format === "ini" ? token.toLowerCase() : token,
      );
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
  return issues
    .map((inner) =>
      inner.path.length === 0 ? inner.message : `${inner.path.join(".")}: ${inner.message}`,
    )
    .join("; ");
}

/**
 * One writable game config file: a legacy entry (`path`, `allowedKeys`) or a typed one (`path`,
 * `format`, `fields`, optional `requireStopped`), never both (spec FR-8901). Read by both agents'
 * `config-edit` through the bounds manifest.
 */
export const GameServerWritableConfigSchema = z.union(
  [GameServerLegacyConfigSchema, GameServerTypedConfigSchema],
  { error: writableConfigEntryError },
);
export type GameServerWritableConfig = z.output<typeof GameServerWritableConfigSchema>;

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

/**
 * Why `pattern` can't bound a `string` parameter, or `undefined` when it can: it must start with
 * `^`, end with an unescaped `$`, and compile as a JavaScript regular expression with the `u` flag.
 * The agents test a value against `new RegExp("^(?:" + pattern + ")$", "u")`, so a top-level
 * alternation such as `^a|b$` still bounds the whole value; that wrapped form must compile too.
 */
function controlPatternIssue(pattern: string): string | undefined {
  const escapes = /(\\*)\$$/.exec(pattern)?.[1];
  if (!pattern.startsWith("^") || escapes === undefined || escapes.length % 2 === 1) {
    return "must start with ^ and end with $, so it bounds the whole value, such as ^[A-Za-z0-9 ]+$";
  }
  try {
    new RegExp(pattern, "u");
    new RegExp(`^(?:${pattern})$`, "u");
  } catch {
    return "is not a valid regular expression (JavaScript, with the u flag); fix it, such as ^[a-z0-9-]+$";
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
  // Printable: no control characters. Only compared with the roster, never sent.
  playerName: { type: "string", pattern: "^\\P{Cc}+$", maxLength: 64 },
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
            (name) => !isSecretGameConfigKey(name),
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
    if (control.params === undefined || handler.params === "any") return;
    const takes = Object.keys(handler.params);
    for (const [name, param] of Object.entries(control.params)) {
      const own = handler.params[name];
      let message: string | undefined;
      if (own === undefined) {
        message =
          takes.length === 0
            ? `${control.handler} takes no parameters; remove ${name}`
            : `${control.handler} takes only ${takes.join(", ")}; remove ${name}`;
      } else if (param.type !== own.type) {
        message = `must be ${own.type === "integer" || own.type === "enum" ? "an" : "a"} ${own.type}, as ${control.handler}'s ${name} is`;
      } else if (own.type === "integer" && param.type === "integer") {
        if (control.handler === "players.ban" && name === "durationSeconds" && param.min === 0) {
          message = `must not take 0, which bans permanently; grant players.ban-permanent for that, and keep min within ${own.min} to ${own.max}`;
        } else if (param.min < own.min || param.max > own.max) {
          message = `must stay within ${own.min} to ${own.max}, ${control.handler}'s own limits for ${name}; narrow min and max`;
        }
      } else if (JSON.stringify(param) !== JSON.stringify(own)) {
        message = `must be ${control.handler}'s own ${name}, ${JSON.stringify(own)}; remove it, or copy it as it is`;
      }
      if (message !== undefined) {
        ctx.addIssue({ code: "custom", path: ["params", name], message });
      }
    }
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
    /** RCON's port and password variable: required with `console: rcon`, refused otherwise. */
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
     * is the grant; `control` is no action. Read by both agents through the bounds manifest once
     * feature 091's agents land; until then the renderer refuses it.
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
    if (agent.writableConfigs !== undefined) {
      const seen = new Set<string>();
      for (const [index, entry] of agent.writableConfigs.entries()) {
        const normalized = normalizeGameRelativePath(entry.path);
        if (seen.has(normalized)) {
          ctx.addIssue({
            code: "custom",
            path: ["writableConfigs", index, "path"],
            message: `repeats "${entry.path}" in writableConfigs; combine its ${"fields" in entry ? "fields" : "allowedKeys"} into a single entry`,
          });
        }
        seen.add(normalized);
      }
      // Only with a typed entry, so every plan that parsed before still parses the same.
      const typed = agent.writableConfigs.filter((entry) => "fields" in entry).length;
      if (typed > GAME_CONFIG_LIMITS.typedFiles) {
        ctx.addIssue({
          code: "custom",
          path: ["writableConfigs"],
          message: `has ${typed} typed files, over the ${GAME_CONFIG_LIMITS.typedFiles} a plan may grant; drop some, or move their fields into fewer files`,
        });
      }
      const bytes =
        typed === 0 ? 0 : new TextEncoder().encode(JSON.stringify(agent.writableConfigs)).length;
      if (bytes >= GAME_CONFIG_LIMITS.writableConfigsJsonBytes) {
        ctx.addIssue({
          code: "custom",
          path: ["writableConfigs"],
          message: `takes ${bytes} bytes as JSON, reaching the 40 KiB (${GAME_CONFIG_LIMITS.writableConfigsJsonBytes} bytes) the bounds manifest allows; grant fewer fields, or shorter pointers and enums`,
        });
      }
    }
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
          if (gamePathsOverlap(agent.backupLimits.dir, entry.path)) {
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

/** Optional game-server settings on `opscrew/plan.yaml` (`plan.gameServer`, ADR 0043, Feature 082). */
export const GameServerSchema = z
  .strictObject({
    runtime: GameServerRuntimeSchema.optional(),
    linuxgsm: LinuxGsmConfigSchema.optional(),
    agent: GameServerAgentSchema.optional(),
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
