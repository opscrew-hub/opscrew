/**
 * Layout map for moving a game server between Docker (`docker-linuxgsm`) and native LinuxGSM
 * (feature 092, plan.md D2 & D3, research.md R3 & R4).
 *
 * One table (`GAME_MIGRATION_LAYOUT`) drives the preview, the inspection, the backup's carried
 * set, and the seed's renames. Both runtimes keep the whole game inside the LinuxGSM home
 * (`/data` in Docker mounted from `/srv/apps/<app>/game-data/<dataDir>`, and `/srv/gamesrv/<app>`
 * natively); everything not explicitly skipped moves at the same relative path, with LinuxGSM's
 * instance configs renamed between `config-lgsm/` and `lgsm/config-lgsm/`.
 */
import { OpsCrewError } from "@opscrew/core";

/** The two runtimes a game server may move between (feature 092). */
export const GAME_MIGRATION_RUNTIMES = ["docker", "linuxgsm"] as const;
export type GameMigrationRuntime = (typeof GAME_MIGRATION_RUNTIMES)[number];

/**
 * LinuxGSM server scripts refused by game runtime migration (plan.md D3, research.md R3):
 * Hytale (`hytserver`) encrypts saved credentials against `/etc/machine-id`.
 */
export const GAME_MIGRATION_DENYLIST = ["hytserver"] as const;

const DENYLIST_SET: ReadonlySet<string> = new Set(GAME_MIGRATION_DENYLIST);

/** True when `serverScript` is on {@link GAME_MIGRATION_DENYLIST}. */
export function isGameMigrationDenied(serverScript: string): boolean {
  return DENYLIST_SET.has(serverScript);
}

/** Container home directory inside `docker-linuxgsm` (research.md R3). */
export const DOCKER_LINUXGSM_HOME = "/data";

/**
 * Expected `LGSM_*` environment variables on a compatible `docker-linuxgsm` image
 * (research.md R3, R8; plan.md D3).
 */
export const DOCKER_LINUXGSM_ENV_PATHS = {
  LGSM_LOGDIR: "/data/log",
  LGSM_SERVERFILES: "/data/serverfiles",
  LGSM_DATADIR: "/data/data",
  LGSM_CONFIG: "/data/config-lgsm",
  LGSM_BACKUPDIR: "/data/backup",
} as const;

export type GameMigrationLayoutAction = "carry" | "rename" | "skip";

/** One row of research.md R4's layout map between Docker and native LinuxGSM. */
export interface GameMigrationLayoutRow {
  /** Stable row identifier. */
  readonly id: string;
  /** Plain-English label shown in the preview. */
  readonly label: string;
  /**
   * Relative path under the Docker home (`game-data/<dataDir>`), `"*"` for the catch-all carried
   * rule, or `null` when the entry does not live in the Docker home (e.g. lives in `/app` or is
   * native-only).
   */
  readonly dockerPath: string | null;
  /**
   * Relative path under the native home (`/srv/gamesrv/<app>`), `"<serverScript>"` for the game's
   * launcher, `"*"` for the catch-all carried rule, or `null` when Docker-only.
   */
  readonly nativePath: string | null;
  /** Whether the entry is carried as-is, carried and renamed, or skipped. */
  readonly action: GameMigrationLayoutAction;
  /** Plain-English reason why a skipped entry is not carried (present on every `skip` row). */
  readonly reason?: string;
}

/**
 * Research.md R4's layout map between `docker-linuxgsm` and native LinuxGSM (plan.md D2).
 * Every `skip` row carries a plain-English `reason` shown in the preview.
 */
export const GAME_MIGRATION_LAYOUT: readonly GameMigrationLayoutRow[] = [
  {
    id: "instance-configs",
    label: "Instance configs (including secrets-*)",
    dockerPath: "config-lgsm",
    nativePath: "lgsm/config-lgsm",
    action: "rename",
  },
  {
    id: "lgsm-data",
    label: "LinuxGSM's own data",
    dockerPath: "data",
    nativePath: "lgsm/data",
    action: "skip",
    reason: "LinuxGSM fetches its own data files again.",
  },
  {
    id: "lgsm-backup",
    label: "LinuxGSM's own backups",
    dockerPath: "backup",
    nativePath: "lgsm/backup",
    action: "skip",
    reason: "LinuxGSM's own backups stay with the source until the finish.",
  },
  {
    id: "logs",
    label: "Logs",
    dockerPath: "log",
    nativePath: "log",
    action: "skip",
    reason: "Logs are created fresh by the destination runtime.",
  },
  {
    id: "machine-id",
    label: "Docker machine id",
    dockerPath: ".machine-id",
    nativePath: null,
    action: "skip",
    reason: "The Docker image generates its own machine id; native uses the host's.",
  },
  {
    id: "launcher",
    label: "LinuxGSM launcher script",
    dockerPath: null,
    nativePath: "<serverScript>",
    action: "skip",
    reason: "The destination creates its own launcher.",
  },
  {
    id: "linuxgsm-sh",
    label: "linuxgsm.sh bootstrapper",
    dockerPath: null,
    nativePath: "linuxgsm.sh",
    action: "skip",
    reason: "The destination installs its own linuxgsm.sh.",
  },
  {
    id: "lgsm-modules",
    label: "LinuxGSM modules",
    dockerPath: null,
    nativePath: "lgsm/modules",
    action: "skip",
    reason: "The destination installs its own LinuxGSM modules.",
  },
  {
    id: "lgsm-config-default",
    label: "LinuxGSM default configs",
    dockerPath: null,
    nativePath: "lgsm/config-default",
    action: "skip",
    reason: "The destination creates its own default LinuxGSM configs.",
  },
  {
    id: "lgsm-lock",
    label: "LinuxGSM lock files",
    dockerPath: null,
    nativePath: "lgsm/lock",
    action: "skip",
    reason: "Runtime lock files are created by the destination.",
  },
  {
    id: "lgsm-tmp",
    label: "LinuxGSM temporary files",
    dockerPath: null,
    nativePath: "lgsm/tmp",
    action: "skip",
    reason: "Runtime temporary files are created by the destination.",
  },
  {
    id: "opscrew-tmux",
    label: "OpsCrew private tmux socket folder",
    dockerPath: null,
    nativePath: ".tmux",
    action: "skip",
    reason: "OpsCrew creates a fresh private tmux folder for the native service.",
  },
  {
    id: "opscrew-game-backups",
    label: "OpsCrew agent world backups",
    dockerPath: null,
    nativePath: "game-backups",
    action: "skip",
    reason: "OpsCrew's agent world backups stay with the source until the finish.",
  },
  {
    id: "opscrew-config-recovery",
    label: "OpsCrew config recovery copies",
    dockerPath: null,
    nativePath: ".opscrew-config-recovery",
    action: "skip",
    reason: "OpsCrew's config recovery copies stay with the source until the finish.",
  },
  {
    id: "everything-else",
    label: "Everything else (serverfiles, .steam, saves under HOME)",
    dockerPath: "*",
    nativePath: "*",
    action: "carry",
  },
] as const;

/** Safe single top-level entry name inside a LinuxGSM home. */
const SINGLE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/** Docker top-level entries skipped by R4. */
const DOCKER_SKIPPED_TOP = new Set(["data", "backup", "log", ".machine-id"]);

/** Native top-level entries skipped by R4 (plus the dynamic `<serverScript>` launcher). */
const NATIVE_SKIPPED_TOP = new Set([
  "log",
  "linuxgsm.sh",
  ".tmux",
  "game-backups",
  ".opscrew-config-recovery",
]);

/** Native entries under `lgsm/` skipped by R4 (everything in `lgsm/` except `lgsm/config-lgsm`). */
const NATIVE_LGSM_SKIPPED_CHILDREN = new Set([
  "data",
  "backup",
  "modules",
  "config-default",
  "lock",
  "tmp",
]);

/** Normalizes a relative POSIX path inside a game home; returns `null` for unsafe paths. */
function normalizeRelPath(rawPath: string): string | null {
  if (
    rawPath.length === 0 ||
    rawPath.startsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.includes("\0") ||
    /[\r\n]/.test(rawPath)
  ) {
    return null;
  }
  const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (stripped.length === 0) return null;
  const parts = stripped.split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === "..") return null;
  }
  return parts.join("/");
}

/**
 * Returns the plain-English skip reason from {@link GAME_MIGRATION_LAYOUT} when `rawPath` is a
 * skipped entry on `runtime`, or `undefined` when it is carried (or unsafe).
 */
export function skipReasonForPath(
  runtime: GameMigrationRuntime,
  rawPath: string,
  serverScript?: string,
): string | undefined {
  const norm = normalizeRelPath(rawPath);
  if (norm === null) return undefined;
  const parts = norm.split("/");
  const top = parts[0] ?? "";
  const second = parts[1];

  for (const row of GAME_MIGRATION_LAYOUT) {
    if (row.action !== "skip") continue;
    const pattern = runtime === "docker" ? row.dockerPath : row.nativePath;
    if (pattern === null) continue;
    if (pattern === "<serverScript>") {
      if (serverScript !== undefined && top === serverScript) return row.reason;
      continue;
    }
    if (norm === pattern || norm.startsWith(`${pattern}/`)) {
      return row.reason;
    }
  }
  if (runtime === "linuxgsm" && top === "lgsm" && second !== "config-lgsm") {
    return "Only lgsm/config-lgsm is carried from LinuxGSM's lgsm folder.";
  }
  return undefined;
}

/**
 * Maps a relative path inside the source home (`from`) to its relative path in the destination
 * home (`to`) according to {@link GAME_MIGRATION_LAYOUT}, or returns `null` when the path is
 * skipped (or unsafe / colliding with a reserved destination entry).
 *
 * For every carried path `p`, `carriedPath(to, from, carriedPath(from, to, p)!) === p`.
 */
export function carriedPath(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  rawPath: string,
  serverScript?: string,
): string | null {
  if (from === to) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Source and destination runtimes must be different runtimes (both were "${from}").`,
    );
  }
  const norm = normalizeRelPath(rawPath);
  if (norm === null) return null;
  const parts = norm.split("/");
  const top = parts[0] ?? "";

  if (from === "docker") {
    if (DOCKER_SKIPPED_TOP.has(top)) return null;
    if (top === "config-lgsm") {
      return ["lgsm", "config-lgsm", ...parts.slice(1)].join("/");
    }
    // Entries that collide with native's own skipped/reserved layout cannot be carried.
    if (
      top === "lgsm" ||
      NATIVE_SKIPPED_TOP.has(top) ||
      (serverScript !== undefined && top === serverScript)
    ) {
      return null;
    }
    return norm;
  }

  // from === "linuxgsm", to === "docker"
  if (NATIVE_SKIPPED_TOP.has(top)) return null;
  if (serverScript !== undefined && top === serverScript) return null;
  if (top === "lgsm") {
    if (parts[1] === "config-lgsm") {
      return ["config-lgsm", ...parts.slice(2)].join("/");
    }
    return null;
  }
  // Entries that collide with Docker's own skipped/renamed layout cannot be carried.
  if (DOCKER_SKIPPED_TOP.has(top) || top === "config-lgsm") {
    return null;
  }
  return norm;
}

/**
 * True when `name` is a single safe path segment that belongs to the carried top-level set for a
 * migration from `from` to `to` (used by `GameMigrateStepParamsSchema`, FR-9221).
 */
export function isCarriedTopLevelName(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  name: string,
  serverScript: string,
): boolean {
  if (from === to) return false;
  if (!SINGLE_SEGMENT_RE.test(name) || name === "." || name === "..") return false;
  if (from === "docker") {
    if (DOCKER_SKIPPED_TOP.has(name)) return false;
    if (name === "lgsm" || NATIVE_SKIPPED_TOP.has(name) || name === serverScript) return false;
    return true;
  }
  // from === "linuxgsm", to === "docker":
  // `lgsm` is allowed as the top-level carrier for `lgsm/config-lgsm`; skipped native entries
  // and Docker-reserved names are refused.
  if (name === "lgsm") return true;
  if (NATIVE_SKIPPED_TOP.has(name) || name === serverScript) return false;
  if (DOCKER_SKIPPED_TOP.has(name) || name === "config-lgsm") return false;
  return true;
}

/** True when `rawPath` is inside Steam's own folders (`.steam` or `serverfiles/steamapps`), which may name the old install path (R4). */
export function isSteamOwnPath(rawPath: string): boolean {
  const norm = normalizeRelPath(rawPath);
  if (norm === null) return false;
  return (
    norm === ".steam" ||
    norm.startsWith(".steam/") ||
    norm === "serverfiles/steamapps" ||
    norm.startsWith("serverfiles/steamapps/")
  );
}

/** Result of applying {@link GAME_MIGRATION_LAYOUT} to a list of source-home relative paths. */
export interface CarriedTreeMap {
  /** Sorted relative paths in the destination home after renames. */
  readonly carriedPaths: readonly string[];
  /** Sorted source-home top-level entry names that contribute carried files. */
  readonly carriedTopLevel: readonly string[];
  /** Sorted source-home relative paths that were skipped. */
  readonly skippedPaths: readonly string[];
}

/** Maps every relative path in a source tree through {@link carriedPath}. */
export function mapCarriedTree(
  sourcePaths: readonly string[],
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  serverScript?: string,
): CarriedTreeMap {
  const carriedPaths: string[] = [];
  const carriedTopLevel = new Set<string>();
  const skippedPaths: string[] = [];

  for (const relPath of sourcePaths) {
    const mapped = carriedPath(from, to, relPath, serverScript);
    if (mapped === null) {
      skippedPaths.push(relPath);
      continue;
    }
    carriedPaths.push(mapped);
    const top = relPath.split("/")[0];
    if (top) carriedTopLevel.add(top);
  }

  return {
    carriedPaths: carriedPaths.sort(),
    carriedTopLevel: [...carriedTopLevel].sort(),
    skippedPaths: skippedPaths.sort(),
  };
}

/** Returns the skipped relative paths on `runtime` for shell `find` pruning. */
export function skippedPathsForRuntime(
  runtime: GameMigrationRuntime,
  serverScript: string,
): readonly string[] {
  if (runtime === "docker") {
    return [...DOCKER_SKIPPED_TOP];
  }
  return [
    ...NATIVE_SKIPPED_TOP,
    serverScript,
    ...[...NATIVE_LGSM_SKIPPED_CHILDREN].map((child) => `lgsm/${child}`),
  ];
}
