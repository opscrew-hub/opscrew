/**
 * Layout map for moving a game server between Docker (`docker-linuxgsm`) and native LinuxGSM
 * (feature 092, plan.md D2 & D3, research.md R3 & R4).
 *
 * One table (`GAME_MIGRATION_LAYOUT`) drives the preview, the inspection, the backup's carried
 * set, and the seed's renames. Both runtimes keep the whole game inside the LinuxGSM home
 * (`/data` in Docker mounted from `/srv/apps/<app>/game-data/<dataDir>`, and `/srv/gamesrv/<app>`
 * natively); everything not explicitly skipped moves at the same relative path, with LinuxGSM's
 * instance configs renamed between `config-lgsm/` and `lgsm/config-lgsm/`.
 *
 * Paths on the source side that are not skipped yet would overwrite a reserved or renamed entry on
 * the destination side are classified distinctly as `"collision"` (never silently skipped).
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

/**
 * Top-level names that are not skipped on `from`, yet collide with reserved or renamed entries
 * on `to` (reported as a blocker rather than silently dropped, B4).
 */
export function collisionNamesForDirection(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  serverScript?: string,
): readonly string[] {
  if (from === to) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Source and destination runtimes must be different runtimes (both were "${from}").`,
    );
  }
  if (from === "docker") {
    return [
      "lgsm",
      "linuxgsm.sh",
      ".tmux",
      "game-backups",
      ".opscrew-config-recovery",
      ...(serverScript !== undefined ? [serverScript] : []),
    ];
  }
  return ["config-lgsm", "data", "backup", ".machine-id"];
}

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
 * skipped entry on `runtime`, or `undefined` when it is not skipped on `runtime`.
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
 * Returns a plain-English collision reason when `rawPath` is not skipped on `from`, yet would
 * collide with a reserved or renamed entry on `to` (B4); otherwise returns `undefined`.
 */
export function collisionReasonForPath(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  rawPath: string,
  serverScript?: string,
): string | undefined {
  if (from === to) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Source and destination runtimes must be different runtimes (both were "${from}").`,
    );
  }
  const norm = normalizeRelPath(rawPath);
  if (norm === null) return undefined;
  if (skipReasonForPath(from, norm, serverScript) !== undefined) return undefined;
  const top = norm.split("/")[0] ?? "";
  const collisions = collisionNamesForDirection(from, to, serverScript);
  if (!collisions.includes(top)) return undefined;
  return `"${top}" in the ${from} home collides with a reserved or renamed path in the ${to} layout; move or remove it before migrating.`;
}

/** Full classification of a relative path in the source home for a direction `from -> to`. */
export type LayoutPathClassification =
  | { readonly kind: "carry"; readonly destPath: string }
  | { readonly kind: "rename"; readonly destPath: string }
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "collision"; readonly reason: string }
  | { readonly kind: "invalid"; readonly reason: string };

/**
 * Classifies `rawPath` in `from` for migration to `to`: carried as-is, carried and renamed,
 * skipped with its R4 reason, colliding with a reserved destination entry, or invalid.
 */
export function classifyLayoutPath(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  rawPath: string,
  serverScript?: string,
): LayoutPathClassification {
  if (from === to) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Source and destination runtimes must be different runtimes (both were "${from}").`,
    );
  }
  const norm = normalizeRelPath(rawPath);
  if (norm === null) {
    return { kind: "invalid", reason: "must be a clean relative path without .. or leading /" };
  }
  const skipReason = skipReasonForPath(from, norm, serverScript);
  if (skipReason !== undefined) {
    return { kind: "skip", reason: skipReason };
  }
  const collisionReason = collisionReasonForPath(from, to, norm, serverScript);
  if (collisionReason !== undefined) {
    return { kind: "collision", reason: collisionReason };
  }
  const parts = norm.split("/");
  const top = parts[0] ?? "";
  if (from === "docker" && top === "config-lgsm") {
    return { kind: "rename", destPath: ["lgsm", "config-lgsm", ...parts.slice(1)].join("/") };
  }
  if (from === "linuxgsm" && top === "lgsm" && parts[1] === "config-lgsm") {
    return { kind: "rename", destPath: ["config-lgsm", ...parts.slice(2)].join("/") };
  }
  return { kind: "carry", destPath: norm };
}

/**
 * Maps a relative path inside the source home (`from`) to its relative path in the destination
 * home (`to`) according to {@link GAME_MIGRATION_LAYOUT}, or returns `null` when the path is
 * skipped, collides with a reserved destination entry, or is invalid.
 *
 * For every carried path `p`, `carriedPath(to, from, carriedPath(from, to, p)!) === p`.
 * For every valid path `p` where `carriedPath` returns `null`, either {@link skipReasonForPath}
 * or {@link collisionReasonForPath} returns a non-empty reason (never silent).
 */
export function carriedPath(
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  rawPath: string,
  serverScript?: string,
): string | null {
  const classified = classifyLayoutPath(from, to, rawPath, serverScript);
  if (classified.kind === "carry" || classified.kind === "rename") {
    return classified.destPath;
  }
  return null;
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
    if (collisionNamesForDirection(from, to, serverScript).includes(name)) return false;
    return true;
  }
  // from === "linuxgsm", to === "docker":
  // `lgsm` is allowed as the top-level carrier for `lgsm/config-lgsm`; skipped native entries
  // and Docker-reserved collision names are refused.
  if (name === "lgsm") return true;
  if (NATIVE_SKIPPED_TOP.has(name) || name === serverScript) return false;
  if (collisionNamesForDirection(from, to, serverScript).includes(name)) return false;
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
  /** Sorted source-home relative paths that were skipped per R4. */
  readonly skippedPaths: readonly string[];
  /** Sorted source-home relative paths that collide with destination-reserved entries (blocker). */
  readonly collisionPaths: readonly string[];
  /** Sorted input paths rejected as invalid (empty, absolute, `..`, backslashes, or control chars). */
  readonly invalidPaths: readonly string[];
}

/** Maps every relative path in a source tree through {@link classifyLayoutPath}. */
export function mapCarriedTree(
  sourcePaths: readonly string[],
  from: GameMigrationRuntime,
  to: GameMigrationRuntime,
  serverScript?: string,
): CarriedTreeMap {
  const carriedPaths: string[] = [];
  const carriedTopLevel = new Set<string>();
  const skippedPaths: string[] = [];
  const collisionPaths: string[] = [];
  const invalidPaths: string[] = [];

  for (const relPath of sourcePaths) {
    const classified = classifyLayoutPath(from, to, relPath, serverScript);
    if (classified.kind === "carry" || classified.kind === "rename") {
      carriedPaths.push(classified.destPath);
      const top = relPath.split("/")[0];
      if (top) carriedTopLevel.add(top);
    } else if (classified.kind === "skip") {
      skippedPaths.push(relPath);
    } else if (classified.kind === "collision") {
      collisionPaths.push(relPath);
    } else {
      invalidPaths.push(relPath);
    }
  }

  return {
    carriedPaths: carriedPaths.sort(),
    carriedTopLevel: [...carriedTopLevel].sort(),
    skippedPaths: skippedPaths.sort(),
    collisionPaths: collisionPaths.sort(),
    invalidPaths: invalidPaths.sort(),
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
