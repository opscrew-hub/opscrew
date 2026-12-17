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
    // The native agent reaches the game only through its tmux session; nothing sets up RCON.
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
 * RCON's settings with `console: rcon`: the TCP port the game listens on for RCON inside its
 * container, and the app variable holding its password, which design adds to `app.env` as a
 * generated secret.
 */
export const GameServerRconSchema = z.strictObject({
  /** The TCP port of RCON in the game's container, reached only on the agent's private network. */
  port: PortSchema,
  /** The app variable the game reads RCON's password from, such as `RCON_PASSWORD`. */
  passwordVar: EnvVarNameSchema,
});
export type GameServerRcon = z.output<typeof GameServerRconSchema>;

/**
 * Requires `rcon` exactly when `console` is `rcon`, for the plan's game settings and the declared
 * app's `game`.
 */
export function checkGameRcon(
  game: { readonly console?: GameServerConsole | undefined; readonly rcon?: unknown },
  ctx: z.core.$RefinementCtx,
): void {
  if (game.console === "rcon" && game.rcon === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["rcon"],
      message:
        "is required with console: rcon: the port the game listens on for RCON and the variable holding its password, such as { port: 25575, passwordVar: RCON_PASSWORD }",
    });
  } else if (game.console !== "rcon" && game.rcon !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["rcon"],
      message: "is only for console: rcon; remove it, or set console: rcon",
    });
  }
}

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
 * LinuxGSM or the system reads (`lgsm`/`config-lgsm`/`tmux`/`environment.d`/`systemd`/`pip`/`gnupg` folders,
 * `secrets-*` files, files whose name starts with `.`), AND end in a supported
 * `key=value` extension (`.properties`, `.ini`, `.cfg`, `.conf`, `.txt`) so structured formats like
 * `.json`, `.yaml`, or `.yml` are never corrupted by line edits (review-177 S5).
 */
export function gameServerWritableConfigPathIssue(rawPath: string): string | undefined {
  const baseIssue = gameServerPathIssue(rawPath);
  if (baseIssue !== undefined) return baseIssue;
  const own = notGameFileIssue(rawPath);
  if (own !== undefined) return `${own}; remove this writableConfigs entry`;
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

/** One writable game config file and its exact allowlisted non-secret key names. */
export const GameServerWritableConfigSchema = z.strictObject({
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
    /** Relative `key=value` config files inside `/game-data` and allowlisted non-secret keys (required when `config-edit` is allowed). */
    writableConfigs: z.array(GameServerWritableConfigSchema).optional(),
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
            message: `repeats "${entry.path}" in writableConfigs; combine its allowedKeys into a single entry`,
          });
        }
        seen.add(normalized);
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
