// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * The `game-migrate` root host step for moving a game server between Docker (`docker-linuxgsm`)
 * and native LinuxGSM on the same server (feature 092, plan.md D2-D11, spec FR-9220, FR-9221,
 * FR-9230).
 *
 * This module owns:
 * - the strict, hash-bound step parameters schema (`GameMigrateStepParamsSchema`), enforcing the
 *   game denylist (`hytserver`), runtime roots, digest, Compose services, carried names, and
 *   public ports;
 * - the read-only `inspect` script, its strict typed parser (`parseGameMigrateInspect`) and
 *   remote runner (`inspectGameMigration`);
 * - the strict state file schema (`GameMigrateStateSchema`) and read/append helpers;
 * - the root-only `0700` move folder creation (refusing symlinks anywhere in its path) and
 *   inlined `flock` serialization helpers (`GAME_MIGRATE_DIR_AND_LOCK_HELPERS`);
 * - dispatch from `gameMigrateStepScripts(step)` to each phase module.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { ADDONS_ROOT, APPS_DIR } from "./constants";
import { GAME_MIGRATION_ID_RE, LINUXGSM_SERVER_SCRIPT_RE } from "./game-constants";
import { gameMigrateCopyScripts } from "./game-migrate-copy";
import { gameMigrateEndScripts } from "./game-migrate-end";
import { gameMigrateHoldScripts } from "./game-migrate-hold";
import {
  collisionNamesForDirection,
  DOCKER_LINUXGSM_HOME,
  GAME_MIGRATION_RUNTIMES,
  type GameMigrationRuntime,
  isCarriedTopLevelName,
  isGameMigrationDenied,
  skippedPathsForRuntime,
} from "./game-migrate-layout";
import { LINUXGSM_ROOT_DIR, linuxGsmHomeDir, linuxGsmUnitName, linuxGsmUser } from "./linuxgsm";
import { EXIT_MARK, linesOf, SECTION_MARK, type Section } from "./parse";
import { type HostPrivilege, readAsRoot, readFailure } from "./privilege";
import { buildScript, FAIL_FUNCTION } from "./shell";
import type { StepScripts } from "./steps";
import { AppNameSchema, type HostStep, ServiceNameSchema, Sha256Schema } from "./types";

/** Root-only parent directory for per-app game migration folders (`/srv/opscrew/game-migrations`). */
export const GAME_MIGRATE_ROOT_DIR = `${ADDONS_ROOT}/game-migrations`;

export { GAME_MIGRATION_ID_RE } from "./game-constants";

/** Every phase of the `game-migrate` host step (FR-9220). */
export const GAME_MIGRATE_PHASES = [
  "inspect",
  "prepare",
  "hold",
  "backup",
  "seed-docker",
  "settle",
  "release",
  "purge-source",
  "discard",
] as const;
export type GameMigratePhase = (typeof GAME_MIGRATE_PHASES)[number];

/** Recorded lifecycle status inside `<id>/state.json` (FR-9230, plan.md D9, T9208). */
export const GAME_MIGRATE_STATUSES = [
  "in-progress",
  "cut-over",
  "purging",
  "finished",
  "aborted",
  "rolled-back",
] as const;
export type GameMigrateStatus = (typeof GAME_MIGRATE_STATUSES)[number];

const EnvironmentNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, {
  message: "must be lower-case letters, digits and dashes such as prod or staging",
});

const MigrationIdSchema = z.string().regex(GAME_MIGRATION_ID_RE, {
  message: "must be a migration id matching m-YYYYMMDD-<6 hex> such as m-20261217-1a2b3c",
});

const ServerScriptSchema = z.string().regex(LINUXGSM_SERVER_SCRIPT_RE, {
  message: "must be a lowercase LinuxGSM script name such as armarserver or vhserver",
});

const DockerImageDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, {
  message: "must be a Docker image digest in the form sha256:<64 lowercase hex characters>",
});

const MAX_PUBLIC_PORTS = 32;
const SAFE_DATA_DIR_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const RESERVED_DATA_DIRS = new Set([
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

/** Per-app migration root directory: `/srv/opscrew/game-migrations/<app>`. */
export function gameMigrateAppDir(app: string): string {
  AppNameSchema.parse(app);
  return `${GAME_MIGRATE_ROOT_DIR}/${app}`;
}

/** Root-only folder for one migration attempt: `/srv/opscrew/game-migrations/<app>/<id>` (`0700`). */
export function gameMigrateDir(app: string, id: string): string {
  AppNameSchema.parse(app);
  MigrationIdSchema.parse(id);
  return `${GAME_MIGRATE_ROOT_DIR}/${app}/${id}`;
}

/** State file path inside a migration folder: `<dir>/state.json` (`0600`). */
export function gameMigrateStatePath(app: string, id: string): string {
  return `${gameMigrateDir(app, id)}/state.json`;
}

/** Lock file path inside a migration folder: `<dir>/lock` (`0600`). */
export function gameMigrateLockPath(app: string, id: string): string {
  return `${gameMigrateDir(app, id)}/lock`;
}

/** Uncompressed tar archive path inside a migration folder: `<dir>/source.tar` (`0600`). */
export function gameMigrateArchivePath(app: string, id: string): string {
  return `${gameMigrateDir(app, id)}/source.tar`;
}

/** Archive SHA-256 file path inside a migration folder: `<dir>/source.tar.sha256` (`0600`). */
export function gameMigrateArchiveShaPath(app: string, id: string): string {
  return `${gameMigrateDir(app, id)}/source.tar.sha256`;
}

/** Manifest path inside a migration folder: `<dir>/manifest.json` (`0600`). */
export function gameMigrateManifestPath(app: string, id: string): string {
  return `${gameMigrateDir(app, id)}/manifest.json`;
}

/** Docker game data folder for `app` and `dataDir`: `/srv/apps/<app>/game-data/<dataDir>`. */
export function gameMigrateDockerRoot(app: string, dataDir: string): string {
  AppNameSchema.parse(app);
  const issue = dockerDataDirIssue(dataDir);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Docker game dataDir "${dataDir}": ${issue}.`);
  }
  return `${APPS_DIR}/${app}/game-data/${dataDir}`;
}

/** Native LinuxGSM home directory for `app`: `/srv/gamesrv/<app>`. */
export function gameMigrateNativeRoot(app: string): string {
  return linuxGsmHomeDir(app);
}

const FORBIDDEN_BACKUP_SEGMENTS = new Set([".ssh", ".git", "secrets"]);

function dockerRelativeSubdirIssue(dir: string, kind: "data" | "backup"): string | undefined {
  if (dir.length === 0) return `must be a non-empty ${kind} folder name`;
  if (dir.includes("\\") || dir.includes("\0") || /[\r\n]/.test(dir)) {
    return "must use forward slashes with no control characters";
  }
  if (dir.startsWith("/")) {
    return `must be a relative path under game-${kind === "data" ? "data" : "backups"}, not an absolute path`;
  }
  const segments = dir.split("/");
  for (const seg of segments) {
    if (seg.length === 0) return "must not contain empty path segments or a trailing slash";
    if (seg === "..") return "must not contain .. path traversal";
    if (seg === ".") return "must not contain . path segments";
    if (!SAFE_DATA_DIR_SEGMENT_RE.test(seg)) {
      return `contains disallowed characters in "${seg}"`;
    }
    if (kind === "backup" && FORBIDDEN_BACKUP_SEGMENTS.has(seg.toLowerCase())) {
      return `must not contain forbidden segment "${seg}"`;
    }
  }
  if (kind === "data") {
    const first = (segments[0] ?? "").toLowerCase();
    if (RESERVED_DATA_DIRS.has(first) || first.startsWith("game-agent")) {
      return `must not use reserved OpsCrew runtime name "${first}"`;
    }
  }
  return undefined;
}

/** Validates a Docker `game-data/<dataDir>` relative path segment list (shared with `game-migrate-end.ts`). */
export function dockerDataDirIssue(dataDir: string): string | undefined {
  return dockerRelativeSubdirIssue(dataDir, "data");
}

/** Validates a Docker `game-backups/<backupDir>` relative path segment list (shared with `game-migrate-end.ts`). */
export function dockerBackupDirIssue(backupDir: string): string | undefined {
  return dockerRelativeSubdirIssue(backupDir, "backup");
}

function validateRootPath(
  root: string,
  runtime: GameMigrationRuntime,
  app: string,
): string | undefined {
  if (root.includes("..")) {
    return "must not contain .. path traversal";
  }
  if (runtime === "linuxgsm") {
    const expected = linuxGsmHomeDir(app);
    if (root !== expected) {
      return `must be ${expected} for a native LinuxGSM side of "${app}"`;
    }
    return undefined;
  }
  const prefix = `${APPS_DIR}/${app}/game-data/`;
  if (!root.startsWith(prefix)) {
    return `must be ${prefix}<dataDir> for a Docker side of "${app}"`;
  }
  const dataDir = root.slice(prefix.length);
  return dockerDataDirIssue(dataDir);
}

/** Parses and validates a space-separated public ports parameter against `app.publicPorts` rules. */
function parsePublicPortsParam(raw: string): { ports?: string[]; issue?: string } {
  const items = raw.trim() === "" ? [] : raw.trim().split(/\s+/);
  if (items.length === 0) {
    return { issue: "must list at least one public port such as 2001/udp" };
  }
  if (items.length > MAX_PUBLIC_PORTS) {
    return { issue: `supports at most ${MAX_PUBLIC_PORTS} public ports per app` };
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (item.includes("->")) {
      return {
        issue: `"${item}" maps a different containerPort than port; game migration requires containerPort equal to port`,
      };
    }
    const match = /^([1-9]\d{0,4})\/(tcp|udp)$/.exec(item);
    if (!match?.[1] || !match[2]) {
      return {
        issue: `"${item}" must be <port>/tcp or <port>/udp (1 to 65535, no leading zeros)`,
      };
    }
    const port = Number(match[1]);
    const proto = match[2];
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { issue: `"${item}" port must be between 1 and 65535` };
    }
    if (port === 22 && proto === "tcp") {
      return { issue: "22/tcp is reserved for host SSH administration" };
    }
    if (
      (port === 80 && proto === "tcp") ||
      (port === 443 && (proto === "tcp" || proto === "udp"))
    ) {
      return { issue: `${port}/${proto} is reserved for OpsCrew's web edge` };
    }
    if (seen.has(item)) {
      return { issue: `duplicate public port ${item}; list each port/protocol pair once` };
    }
    seen.add(item);
  }
  return { ports: items };
}

/**
 * Strict, hash-bound parameters schema for the `game-migrate` host step (FR-9221, T9204).
 * Every list parameter is space-separated so it fits `HostStep.params` (`string | number | boolean`).
 * Enforces the game denylist (`GAME_MIGRATION_DENYLIST`) at the root step boundary so hash-bound
 * plans fail closed even if CLI preview checks are bypassed.
 */
export const GameMigrateStepParamsSchema = z
  .strictObject({
    app: AppNameSchema,
    environment: EnvironmentNameSchema,
    id: MigrationIdSchema,
    phase: z.enum(GAME_MIGRATE_PHASES, {
      error: `must be one of: ${GAME_MIGRATE_PHASES.join(", ")}`,
    }),
    fromRuntime: z.enum(GAME_MIGRATION_RUNTIMES),
    toRuntime: z.enum(GAME_MIGRATION_RUNTIMES),
    fromRoot: z.string().min(1),
    toRoot: z.string().min(1),
    serverScript: ServerScriptSchema,
    /**
     * Pinned Docker image digest (`sha256:<64 hex>`). Optional on `prepare`, which runs before the
     * destination Docker image is built and must omit this key when absent; required on every other
     * phase (`inspect`, `hold`, `backup`, `seed-docker`, `settle`, `release`, `purge-source`,
     * `discard`).
     */
    dockerImageDigest: DockerImageDigestSchema.optional(),
    dockerServices: z.string().min(1, {
      message: "must list at least one Compose service name such as app",
    }),
    carried: z.string().min(1, {
      message: "must list at least one carried top-level entry such as serverfiles",
    }),
    publicPorts: z.string().min(1, {
      message: "must list at least one public port such as 2001/udp",
    }),
    /**
     * Optional relative subdirectory under `/srv/apps/<app>/game-backups/<dir>` (from the Docker
     * agent's `backupLimits.dir`). Valid only when `fromRuntime === "docker"` and bound into the
     * host plan hash when present so `purge-source` deletes only the approved backup folder
     * (FR-9228, T9208).
     */
    dockerBackupDir: z.string().min(1).optional(),
    /**
     * When `true` on `purge-source` or `discard`, runs only the precondition guard (verifying
     * archive SHA-256 / state / runtime before any destructive `linuxgsm` or `game-agent` removal
     * step executes in the same host plan; deletes nothing).
     */
    guardOnly: z.literal(true).optional(),
  })
  .superRefine((p, ctx) => {
    if (p.phase !== "prepare" && p.dockerImageDigest === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["dockerImageDigest"],
        message: `is required for phase "${p.phase}" (must be sha256:<64 lowercase hex characters>)`,
      });
    }

    if (p.fromRuntime === p.toRuntime) {
      ctx.addIssue({
        code: "custom",
        path: ["toRuntime"],
        message: `must differ from fromRuntime ("${p.fromRuntime}"); source and destination must be different runtimes`,
      });
      return;
    }

    if (isGameMigrationDenied(p.serverScript)) {
      ctx.addIssue({
        code: "custom",
        path: ["serverScript"],
        message: `"${p.serverScript}" is on the game migration denylist because its saved credentials depend on the machine id`,
      });
    }

    const fromIssue = validateRootPath(p.fromRoot, p.fromRuntime, p.app);
    if (fromIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["fromRoot"], message: fromIssue });
    }

    const toIssue = validateRootPath(p.toRoot, p.toRuntime, p.app);
    if (toIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["toRoot"], message: toIssue });
    }

    // Validate Compose service names
    const services = p.dockerServices.trim().split(/\s+/).filter(Boolean);
    if (services.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["dockerServices"],
        message: "must list at least one Compose service name",
      });
    } else {
      const seenServices = new Set<string>();
      for (const svc of services) {
        if (!ServiceNameSchema.safeParse(svc).success) {
          ctx.addIssue({
            code: "custom",
            path: ["dockerServices"],
            message: `"${svc}" is not a valid Compose service name`,
          });
          break;
        }
        if (seenServices.has(svc)) {
          ctx.addIssue({
            code: "custom",
            path: ["dockerServices"],
            message: `duplicate Compose service "${svc}"`,
          });
          break;
        }
        seenServices.add(svc);
      }
    }

    // Validate carried top-level entry names
    const carriedNames = p.carried.trim().split(/\s+/).filter(Boolean);
    if (carriedNames.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["carried"],
        message: "must list at least one carried top-level entry",
      });
    } else {
      const seenCarried = new Set<string>();
      for (const name of carriedNames) {
        if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
          ctx.addIssue({
            code: "custom",
            path: ["carried"],
            message: `"${name}" must be one path segment without / or ..`,
          });
          break;
        }
        if (!isCarriedTopLevelName(p.fromRuntime, p.toRuntime, name, p.serverScript)) {
          ctx.addIssue({
            code: "custom",
            path: ["carried"],
            message: `"${name}" is not in the layout map's carried set for ${p.fromRuntime} to ${p.toRuntime}`,
          });
          break;
        }
        if (seenCarried.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["carried"],
            message: `duplicate carried name "${name}"`,
          });
          break;
        }
        seenCarried.add(name);
      }
    }

    // Validate public ports
    const portCheck = parsePublicPortsParam(p.publicPorts);
    if (portCheck.issue !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["publicPorts"],
        message: portCheck.issue,
      });
    }

    // Validate optional Docker backup folder relative path (Docker sources only)
    if (p.dockerBackupDir !== undefined) {
      if (p.fromRuntime === "linuxgsm") {
        ctx.addIssue({
          code: "custom",
          path: ["dockerBackupDir"],
          message:
            'is only valid when fromRuntime is "docker"; omit dockerBackupDir for a native LinuxGSM source',
        });
      } else {
        const backupIssue = dockerBackupDirIssue(p.dockerBackupDir);
        if (backupIssue !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["dockerBackupDir"],
            message: backupIssue,
          });
        }
      }
    }

    // Validate optional guardOnly flag (only for purge-source and discard)
    if (p.guardOnly === true && p.phase !== "purge-source" && p.phase !== "discard") {
      ctx.addIssue({
        code: "custom",
        path: ["guardOnly"],
        message: 'is only valid for the "purge-source" and "discard" phases',
      });
    }
  });
export type GameMigrateStepParams = z.infer<typeof GameMigrateStepParamsSchema>;

/** Parses raw step params into {@link GameMigrateStepParams} or throws a plain `INVALID_INPUT` error. */
export function parseGameMigrateStepParams(raw: unknown): GameMigrateStepParams {
  const parsed = GameMigrateStepParamsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join(".") || "params";
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "game-migrate" step has invalid parameters (${field}: ${issue?.message ?? "invalid"}).`,
      { hint: "Run opscrew game migrate again to build a fresh host plan." },
    );
  }
  if (parsed.data.dockerImageDigest === undefined) {
    const { dockerImageDigest: _, ...rest } = parsed.data;
    return rest;
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------
// State file schema (FR-9230)

/** A2S baseline stored in `<id>/state.json`: never stores the server name. */
export const GameMigrateBaselineSchema = z.strictObject({
  map: z.string().min(1).max(256),
  folder: z.string().min(1).max(256),
  game: z.string().min(1).max(256),
  maxPlayers: z.number().int().nonnegative().max(10_000),
});
export type GameMigrateBaseline = z.infer<typeof GameMigrateBaselineSchema>;

/**
 * One phase event appended to `<id>/state.json`.
 *
 * Constitution IV: `detail` holds only fixed single-line ASCII OpsCrew status phrases (never file
 * contents, game output, server names, or secrets).
 */
export const GameMigrateStateEventSchema = z.strictObject({
  phase: z.enum(GAME_MIGRATE_PHASES),
  at: z.iso.datetime(),
  outcome: z.enum(["started", "ok", "failed", "skipped"]),
  detail: z
    .string()
    .regex(/^[\x20-\x7e]{1,256}$/, {
      message: "must be a single-line printable ASCII status phrase (1-256 characters)",
    })
    .optional(),
});
export type GameMigrateStateEvent = z.infer<typeof GameMigrateStateEventSchema>;

/** Recorded carried and archive byte/file sizes in `<id>/state.json`. */
export const GameMigrateSizesSchema = z.strictObject({
  carriedBytes: z.number().int().nonnegative(),
  carriedFiles: z.number().int().nonnegative(),
  archiveBytes: z.number().int().nonnegative().optional(),
});
export type GameMigrateSizes = z.infer<typeof GameMigrateSizesSchema>;

/**
 * Strict schema for `/srv/opscrew/game-migrations/<app>/<id>/state.json` (FR-9230).
 * Accepts only its listed keys so server names, file contents and secrets can never be stored,
 * and enforces distinct runtimes and valid app-scoped roots.
 */
export const GameMigrateStateSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: MigrationIdSchema,
    app: AppNameSchema,
    environment: EnvironmentNameSchema,
    fromRuntime: z.enum(GAME_MIGRATION_RUNTIMES),
    toRuntime: z.enum(GAME_MIGRATION_RUNTIMES),
    fromRoot: z.string().min(1),
    toRoot: z.string().min(1),
    status: z.enum(GAME_MIGRATE_STATUSES),
    events: z.array(GameMigrateStateEventSchema),
    sizes: GameMigrateSizesSchema.optional(),
    archiveSha256: Sha256Schema.optional(),
    baseline: GameMigrateBaselineSchema.optional(),
  })
  .superRefine((s, ctx) => {
    if (s.fromRuntime === s.toRuntime) {
      ctx.addIssue({
        code: "custom",
        path: ["toRuntime"],
        message: `must differ from fromRuntime ("${s.fromRuntime}")`,
      });
      return;
    }
    const fromIssue = validateRootPath(s.fromRoot, s.fromRuntime, s.app);
    if (fromIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["fromRoot"], message: fromIssue });
    }
    const toIssue = validateRootPath(s.toRoot, s.toRuntime, s.app);
    if (toIssue !== undefined) {
      ctx.addIssue({ code: "custom", path: ["toRoot"], message: toIssue });
    }
  });
export type GameMigrateState = z.infer<typeof GameMigrateStateSchema>;

/** Parses and strictly validates `<id>/state.json`. */
export function parseGameMigrateState(rawJson: string): GameMigrateState {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (error) {
    throw new OpsCrewError("INVALID_INPUT", "The game migration state file is not valid JSON.", {
      cause: error,
    });
  }
  const parsed = GameMigrateStateSchema.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The game migration state file is invalid (${issue?.path.join(".") || "state"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  return parsed.data;
}

/** Returns a strictly validated new state with `event` appended and optional field updates applied. */
export function appendGameMigrateStateEvent(
  state: GameMigrateState,
  event: GameMigrateStateEvent,
  updates?: Partial<Pick<GameMigrateState, "status" | "sizes" | "archiveSha256" | "baseline">>,
): GameMigrateState {
  return GameMigrateStateSchema.parse({
    ...state,
    ...updates,
    events: [...state.events, GameMigrateStateEventSchema.parse(event)],
  });
}

/** Reads and strictly validates `<id>/state.json` from the server, or returns `undefined` when absent. */
export async function readGameMigrateState(
  remote: RemoteExec,
  app: string,
  id: string,
  privilege: HostPrivilege = "root",
  rootImage?: string,
): Promise<GameMigrateState | undefined> {
  const statePath = gameMigrateStatePath(app, id);
  const script = buildScript(
    "game-migrate.state.read",
    {
      MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
      MIGRATIONS_APP_DIR: gameMigrateAppDir(app),
      MOVE_DIR: gameMigrateDir(app, id),
      STATE_FILE: statePath,
    },
    `${FAIL_FUNCTION}
for d in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR" "$STATE_FILE"; do
  [ ! -L "$d" ] || fail "Refusing a symbolic link at $d in the game migration state path."
done
if [ ! -e "$STATE_FILE" ]; then exit 0; fi
[ -f "$STATE_FILE" ] || fail "$STATE_FILE is not a regular file."
sz=$(stat -c '%s' "$STATE_FILE" 2>/dev/null || wc -c < "$STATE_FILE" | tr -d ' ')
[ "\${sz:-0}" -le 262144 ] || fail "$STATE_FILE exceeds 256 KiB."
cat "$STATE_FILE"`,
  );
  const res = await readAsRoot(
    remote,
    privilege,
    rootImage,
    script,
    "OpsCrew could not read the game migration state file on the server.",
  );
  if (res.exitCode !== 0) {
    throw readFailure(
      res,
      `OpsCrew could not read the game migration state file for "${app}" (${id}).`,
      "Check the permissions of /srv/opscrew/game-migrations on the server.",
    );
  }
  const text = res.stdout.trim();
  if (text === "") return undefined;
  return parseGameMigrateState(text);
}

// ---------------------------------------------------------------------------------------------
// Move folder (0700, root-owned, symlink-refusing) and flock lock helpers

/**
 * Shared POSIX shell helpers for creating `/srv/opscrew/game-migrations/<app>/<id>` (root-owned,
 * mode `0700`, refusing a symbolic link anywhere in its path), taking its non-blocking `flock`
 * lock on fd 9, and atomically writing `state.json` (mode `0600`).
 *
 * IMPORTANT: `flock` is released automatically when the shell process exits. Every mutating phase
 * script (T9205, T9206, T9208) MUST inline `GAME_MIGRATE_DIR_AND_LOCK_HELPERS` and call
 * `acquire_move_lock` inside the same shell script that performs the phase's work — never as a
 * separate remote command.
 */
export const GAME_MIGRATE_DIR_AND_LOCK_HELPERS = `${FAIL_FUNCTION}
check_no_link() {
  [ ! -L "$1" ] || fail "Refusing a symbolic link at $1 in the game migration folder path."
}
ensure_move_dir() {
  for d in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR"; do
    check_no_link "$d"
    if [ -e "$d" ] && [ ! -d "$d" ]; then
      fail "$d exists and is not a directory."
    fi
  done
  install -d -m 0700 -o root -g root "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR"
  for d in /srv /srv/opscrew "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR"; do
    check_no_link "$d"
  done
  chown root:root "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR"
  chmod 0700 "$MIGRATIONS_ROOT" "$MIGRATIONS_APP_DIR" "$MOVE_DIR"
}
acquire_move_lock() {
  ensure_move_dir
  check_no_link "$LOCK_FILE"
  if [ -e "$LOCK_FILE" ] && [ ! -f "$LOCK_FILE" ]; then
    fail "$LOCK_FILE exists and is not a regular file."
  fi
  exec 9>"$LOCK_FILE"
  chown root:root "$LOCK_FILE"
  chmod 0600 "$LOCK_FILE"
  flock -n 9 || fail "Another game migration run for $APP ($MIGRATION_ID) is already in progress. Wait for it to finish and try again."
}
write_state_file() {
  check_no_link "$STATE_FILE"
  tmp=$(mktemp "$MOVE_DIR/.state.XXXXXX")
  cat > "$tmp"
  chown root:root "$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$STATE_FILE"
}`;

/**
 * Test/diagnostic helper that renders a standalone script exercising
 * {@link GAME_MIGRATE_DIR_AND_LOCK_HELPERS} (`ensure_move_dir` + `acquire_move_lock`).
 *
 * Because `flock` on fd 9 is released when the shell exits, mutating phases must inline
 * `GAME_MIGRATE_DIR_AND_LOCK_HELPERS` directly rather than running this script in a prior call.
 */
export function renderGameMigrateLockAcquireScript(rawParams: GameMigrateStepParams): string {
  const p = parseGameMigrateStepParams(rawParams);
  return buildScript(
    "game-migrate.lock",
    {
      APP: p.app,
      MIGRATION_ID: p.id,
      MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
      MIGRATIONS_APP_DIR: gameMigrateAppDir(p.app),
      MOVE_DIR: gameMigrateDir(p.app, p.id),
      LOCK_FILE: gameMigrateLockPath(p.app, p.id),
      STATE_FILE: gameMigrateStatePath(p.app, p.id),
    },
    `${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
acquire_move_lock
echo locked=yes`,
  );
}

// ---------------------------------------------------------------------------------------------
// Read-only inspection script and strict typed parser

const EXPECTED_INSPECT_SECTIONS = new Set([
  "source-entries",
  "source-anomalies",
  "source-old-paths",
  "source-crontab",
  "dest-state",
  "disk-free",
  "ports-and-runtime",
]);

export interface GameMigrateSourceEntry {
  readonly name: string;
  readonly kind: "dir" | "file" | "link";
  readonly bytes: number;
  readonly files: number;
}

export interface GameMigrateDiskFree {
  readonly filesystem: string;
  readonly availableBytes: number;
  readonly mountPoint: string;
}

export interface GameMigrateListener {
  readonly proto: "tcp" | "udp";
  readonly address: string;
  readonly port: number;
  readonly process: string;
  readonly owner: string;
}

export interface GameMigrateContainerState {
  readonly name: string;
  readonly service: string;
  readonly state: string;
  readonly ports: string;
  /** Container ID from `docker inspect` (optional; detects recreates with the same name). */
  readonly id?: string;
  /** Container start timestamp from `docker inspect` (optional; detects restarts between polls). */
  readonly startedAt?: string;
  /** Container restart count from `docker inspect` (optional; detects restarts between polls). */
  readonly restartCount?: number;
}

export interface GameMigrateUnitState {
  readonly loadState: string;
  readonly activeState: string;
  readonly subState: string;
  readonly enabled: string;
  readonly restarts: number;
  readonly activeEnterMonotonicUsec: number;
  readonly agentActiveState: string;
  readonly gameProcesses: number;
}

export type GameMigrateDestinationState =
  | "absent"
  | "empty"
  | "earlier-attempt"
  | "other-files"
  | "link";

export interface GameMigrateInspectResult {
  readonly source: {
    readonly status: "present" | "absent" | "link";
    readonly entries: readonly GameMigrateSourceEntry[];
    /** Symlinks leaving the home (relative escape, absolute outside old home, or unsafe target). */
    readonly linksOutside: readonly string[];
    /** Absolute symlinks pointing inside the old home (rewritten during seed). */
    readonly linksOldHome: readonly string[];
    readonly hardLinks: readonly string[];
    readonly devices: readonly string[];
    readonly fifos: readonly string[];
    readonly sockets: readonly string[];
    /** Source top-level entries colliding with destination-reserved/renamed layout paths (blocker). */
    readonly collisions: readonly string[];
    /** Count of filenames containing ASCII control characters (newlines/tabs/etc.) — blocker. */
    readonly unsafeNameCount: number;
    /** Text files <= 1 MiB outside `.steam` and `serverfiles/steamapps` naming the old home path. */
    readonly oldPathFiles: readonly string[];
    readonly hasCrontab: boolean;
    /** True when any source `find` or `grep` probe failed (fail-closed: unreadable tree/file). */
    readonly unreadable: boolean;
    /** Names of source sections whose traversal reported a non-zero or missing exit status. */
    readonly readErrors: readonly string[];
  };
  readonly destination: {
    readonly state: GameMigrateDestinationState;
    readonly earlierAttemptId?: string;
    readonly earlierAttemptStatus?: GameMigrateStatus;
    readonly owner?: string;
    readonly mode?: string;
  };
  readonly diskFree: {
    readonly backup: GameMigrateDiskFree;
    readonly destination: GameMigrateDiskFree;
  };
  readonly listeners: readonly GameMigrateListener[];
  readonly unit?: GameMigrateUnitState;
  readonly containers: readonly GameMigrateContainerState[];
  readonly imageEnv: Readonly<Record<string, string>>;
}

/** Builds a POSIX `find` prune clause for the given relative paths under `"$root"`. */
function buildFindPruneExpr(relPaths: readonly string[]): string {
  if (relPaths.length === 0) return "";
  const parts = relPaths.map((rel) => `-path "$root/${rel}"`).join(" -o ");
  return `\\( ${parts} \\) -prune -o`;
}

/**
 * Renders the read-only `game-migrate.inspect` script for `rawParams` (T9204).
 *
 * Security invariants:
 * - All source-home probes run as the source owner via `runuser` (`deploy` for Docker,
 *   `gamesrv-<app>` for native).
 * - Filenames containing ASCII control characters (including `\n`, `\r`, `\t`) are pruned before
 *   any printing and reported solely as a count (`unsafe-name\t<count>`), preventing section-marker
 *   forging or tab-delimited field injection.
 * - Every `find` / `grep` pipeline captures `find`'s exact exit code via FD 3/4 and emits
 *   `find_rc=<n>` so unreadable trees fail closed instead of looking clean.
 * - Never prints file contents, secrets, or crontab lines.
 */
export function renderGameMigrateInspectScript(rawParams: GameMigrateStepParams): string {
  const p = parseGameMigrateStepParams(rawParams);
  if (p.dockerImageDigest === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      'The "game-migrate" inspect script requires dockerImageDigest (sha256:<64 lowercase hex characters>).',
    );
  }
  const sourceOwner = p.fromRuntime === "docker" ? "deploy" : linuxGsmUser(p.app);
  const oldHomePath = p.fromRuntime === "docker" ? DOCKER_LINUXGSM_HOME : linuxGsmHomeDir(p.app);
  const skipped = skippedPathsForRuntime(p.fromRuntime, p.serverScript);
  const collisions = collisionNamesForDirection(p.fromRuntime, p.toRuntime, p.serverScript);
  const pruneSkipped = buildFindPruneExpr(skipped);
  const pruneOldPath = buildFindPruneExpr([...skipped, ".steam", "serverfiles/steamapps"]);

  const destParents =
    p.toRuntime === "docker"
      ? `/srv ${APPS_DIR} "${APPS_DIR}/$APP" "${APPS_DIR}/$APP/game-data" "$DEST_ROOT"`
      : `/srv ${LINUXGSM_ROOT_DIR} "$DEST_ROOT"`;

  const section = (name: string, cmd: string) =>
    `printf '\\n${SECTION_MARK}%s\\n' ${name}\nrc=0\n${cmd} || rc=$?\nprintf '\\n${EXIT_MARK}%s\\n' "$rc"`;

  // Section 1: top-level entries (size in bytes & file count) in one find+awk pass as source owner.
  // Control-character filenames are pruned so raw bytes can never forge section headers or columns.
  const entriesInner = `root=$1
if [ -L "$root" ]; then echo status=link; exit 0; fi
if [ ! -d "$root" ]; then echo status=absent; exit 0; fi
echo status=present
find_rc=0
{
  find_rc=$(
    {
      { find "$root" -ignore_readdir_race -mindepth 1 \\( -name '*[[:cntrl:]]*' \\) -prune -o -printf '%y\\t%s\\t%P\\n' 2>/dev/null; printf '%s\\n' "$?" >&3; } | awk -F'\\t' '
        {
          t = $1; sz = $2 + 0; rel = $3
          slash = index(rel, "/")
          top = (slash > 0) ? substr(rel, 1, slash - 1) : rel
          if (top == "") next
          if (slash == 0) {
            kind[top] = (t == "d") ? "dir" : ((t == "l") ? "link" : "file")
          } else if (!(top in kind)) {
            kind[top] = "dir"
          }
          if (t == "f") { bytes[top] += sz; files[top]++ }
          else if (t == "l") { files[top]++ }
        }
        END {
          for (top in kind) {
            printf "entry\\t%s\\t%s\\t%.0f\\t%d\\n", top, kind[top], bytes[top] + 0, files[top] + 0
          }
        }' >&4
    } 3>&1
  )
} 4>&1
printf 'find_rc=%s\\n' "\${find_rc:-1}"`;

  // Section 2: control-char filename count, destination collisions, symlinks (outside vs old-home),
  // hard links, devices, fifos and sockets outside skipped entries.
  const collisionChecks = collisions
    .map(
      (name) =>
        `if [ -e "$root/${name}" ] || [ -L "$root/${name}" ]; then printf 'collision\\t%s\\n' '${name}'; fi`,
    )
    .join("\n");

  const anomaliesInner = `root=$1
old_home=$2
[ -d "$root" ] && [ ! -L "$root" ] || exit 0
${collisionChecks}
unsafe_rc=0
{
  unsafe_rc=$(
    {
      { find "$root" -ignore_readdir_race ${pruneSkipped} -name '*[[:cntrl:]]*' -printf 'x\\n' 2>/dev/null; printf '%s\\n' "$?" >&3; } | awk 'END { if (NR > 0) printf "unsafe-name\\t%d\\n", NR }' >&4
    } 3>&1
  )
} 4>&1
find_rc_1=0
{
  find_rc_1=$(
    {
      { find "$root" -ignore_readdir_race ${pruneSkipped} -name '*[[:cntrl:]]*' -prune -o \\( \\( -type f -links +1 \\) -o -type c -o -type b -o -type p -o -type s \\) -printf '%y\\t%P\\n' 2>/dev/null; printf '%s\\n' "$?" >&3; } | awk -F'\\t' '
        {
          t = $1; rel = $2
          if (rel == "") next
          if (t == "f") printf "hard-link\\t%s\\n", rel
          else if (t == "c" || t == "b") printf "device\\t%s\\n", rel
          else if (t == "p") printf "fifo\\t%s\\n", rel
          else if (t == "s") printf "socket\\t%s\\n", rel
        }' >&4
    } 3>&1
  )
} 4>&1
find_rc_2=0
{
  find_rc_2=$(
    {
      { find "$root" -ignore_readdir_race ${pruneSkipped} -name '*[[:cntrl:]]*' -prune -o -type l -printf '%P\\n' 2>/dev/null; printf '%s\\n' "$?" >&3; } | while IFS= read -r rel; do
        [ -n "$rel" ] || continue
        target=$(readlink "$root/$rel" 2>/dev/null || true)
        case "$target" in
          ''|*[[:cntrl:]]*)
            printf 'link-outside\\t%s\\n' "$rel"
            continue
            ;;
        esac
        # Pass paths via ENVIRON (never awk -v) so backslash escapes such as \\057 are not decoded.
        cls=$(REL="$rel" TGT="$target" HOME_P="$old_home" awk '
          function norm_abs(p,    parts, n, stack, sp, i, seg, out) {
            n = split(p, parts, "/")
            sp = 0
            for (i = 1; i <= n; i++) {
              seg = parts[i]
              if (seg == "" || seg == ".") continue
              if (seg == "..") { if (sp > 0) sp-- }
              else { stack[++sp] = seg }
            }
            out = ""
            for (i = 1; i <= sp; i++) out = out "/" stack[i]
            return out == "" ? "/" : out
          }
          BEGIN {
            rel = ENVIRON["REL"]
            target = ENVIRON["TGT"]
            home = ENVIRON["HOME_P"]
            if (substr(target, 1, 1) == "/") {
              res = norm_abs(target)
              nh = norm_abs(home)
              if (res == nh || index(res, nh "/") == 1) print "old-home"
              else print "outside"
              exit
            }
            n = split(rel, parts, "/")
            sp = 0
            for (i = 1; i < n; i++) {
              if (parts[i] != "" && parts[i] != ".") stack[++sp] = parts[i]
            }
            m = split(target, tparts, "/")
            for (i = 1; i <= m; i++) {
              seg = tparts[i]
              if (seg == "" || seg == ".") continue
              if (seg == "..") {
                sp--
                if (sp < 0) { print "outside"; exit }
              } else {
                stack[++sp] = seg
              }
            }
            print "inside"
          }')
        if [ "$cls" = outside ]; then
          printf 'link-outside\\t%s\\n' "$rel"
        elif [ "$cls" = old-home ]; then
          printf 'link-old-home\\t%s\\n' "$rel"
        fi
      done >&4
    } 3>&1
  )
} 4>&1
agg_rc=0
if [ "\${unsafe_rc:-1}" -ne 0 ]; then agg_rc=$unsafe_rc; fi
if [ "\${find_rc_1:-1}" -ne 0 ]; then agg_rc=$find_rc_1; fi
if [ "\${find_rc_2:-1}" -ne 0 ]; then agg_rc=$find_rc_2; fi
printf 'find_rc=%s\\n' "$agg_rc"`;

  // Section 3: text files <= 1 MiB outside .steam and serverfiles/steamapps naming old home path (by name only).
  // Escapes ERE metacharacters (including `.`) in old_home and captures find/grep IO errors.
  const oldPathsInner = `root=$1
old_home=$2
[ -d "$root" ] && [ ! -L "$root" ] || exit 0
esc_home=$(printf '%s' "$old_home" | sed 's/[.[\\\\*^$+?(){}|]/\\\\&/g')
pattern="(^|[^A-Za-z0-9._/-])\${esc_home}(/|[^A-Za-z0-9._-]|$)"
find_rc=0
{
  find_rc=$(
    {
      { find "$root" -ignore_readdir_race ${pruneOldPath} -name '*[[:cntrl:]]*' -prune -o -type f -size -1048577c -exec /bin/sh -c 'pat=$1; shift; grep -IlE -- "$pat" "$@" 2>/dev/null; rc=$?; [ "$rc" -le 1 ] || exit "$rc"' opscrew "$pattern" {} + 2>/dev/null; printf '%s\\n' "$?" >&3; } | PREFIX="$root/" awk '
        BEGIN { prefix = ENVIRON["PREFIX"] }
        index($0, prefix) == 1 {
          printf "old-path\\t%s\\n", substr($0, length(prefix) + 1)
        }' >&4
    } 3>&1
  )
} 4>&1
printf 'find_rc=%s\\n' "\${find_rc:-1}"`;

  const body = [
    section(
      "source-entries",
      `runuser -u "$SOURCE_OWNER" -- /bin/sh -c '${entriesInner.replaceAll("'", "'\\''")}' opscrew "$SOURCE_ROOT"`,
    ),
    section(
      "source-anomalies",
      `runuser -u "$SOURCE_OWNER" -- /bin/sh -c '${anomaliesInner.replaceAll("'", "'\\''")}' opscrew "$SOURCE_ROOT" "$OLD_HOME_PATH"`,
    ),
    section(
      "source-old-paths",
      `runuser -u "$SOURCE_OWNER" -- /bin/sh -c '${oldPathsInner.replaceAll("'", "'\\''")}' opscrew "$SOURCE_ROOT" "$OLD_HOME_PATH"`,
    ),
    section(
      "source-crontab",
      `if [ "$FROM_RUNTIME" = linuxgsm ]; then
  if crontab -u "$SOURCE_OWNER" -l 2>/dev/null | grep -v '^[[:space:]]*$' | grep -vq '^[[:space:]]*#'; then
    echo crontab=present
  else
    echo crontab=absent
  fi
else
  echo crontab=not-applicable
fi`,
    ),
    section(
      "dest-state",
      `dest_has_link=0
for dp in ${destParents}; do
  if [ -L "$dp" ]; then dest_has_link=1; break; fi
done
if [ "$dest_has_link" -eq 1 ]; then
  echo dest=link
elif [ ! -e "$DEST_ROOT" ]; then
  echo dest=absent
elif [ -d "$DEST_ROOT" ] && [ -z "$(ls -A "$DEST_ROOT" 2>/dev/null)" ]; then
  echo dest=empty
  echo "dest_owner=$(stat -c '%U:%G' "$DEST_ROOT" 2>/dev/null || echo unknown)"
  echo "dest_mode=$(stat -c '%a' "$DEST_ROOT" 2>/dev/null || echo unknown)"
else
  found_id=''
  found_status=''
  found_prio=0
  if [ -d "$MIGRATIONS_APP_DIR" ] && [ ! -L "$MIGRATIONS_APP_DIR" ]; then
    for sf in "$MIGRATIONS_APP_DIR"/m-*/state.json; do
      [ -f "$sf" ] && [ ! -L "$sf" ] || continue
      d=\${sf%/state.json}
      cand=\${d##*/}
      case "$cand" in
        m-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
        *) continue ;;
      esac
      st=$(WANT_RT="$TO_RUNTIME" DEST_ROOT_V="$DEST_ROOT" awk '
        BEGIN { want_rt = ENVIRON["WANT_RT"]; dest_root = ENVIRON["DEST_ROOT_V"] }
        { buf = buf $0 }
        END {
          if (index(buf, "\\"toRuntime\\":\\"" want_rt "\\"") == 0 && index(buf, "\\"toRuntime\\": \\"" want_rt "\\"") == 0) exit
          if (!match(buf, /"toRoot"[[:space:]]*:[[:space:]]*"[^"]+"/)) exit
          tr = substr(buf, RSTART, RLENGTH)
          sub(/^"toRoot"[[:space:]]*:[[:space:]]*"/, "", tr)
          sub(/"$/, "", tr)
          if (tr != dest_root) exit
          if (match(buf, /"status"[[:space:]]*:[[:space:]]*"(in-progress|cut-over|purging|aborted|rolled-back)"/)) {
            s = substr(buf, RSTART, RLENGTH)
            sub(/^"status"[[:space:]]*:[[:space:]]*"/, "", s)
            sub(/"$/, "", s)
            print s
          }
        }' "$sf" 2>/dev/null)
      if [ -n "$st" ]; then
        case "$st" in
          in-progress|cut-over|purging) prio=2 ;;
          *) prio=1 ;;
        esac
        # buildScript exports LC_ALL=C so glob expansion visits m-YYYYMMDD-xxxxxx in ascending order; >= breaks ties to newest id.
        if [ "$prio" -ge "$found_prio" ]; then
          found_prio=$prio
          found_id=$cand
          found_status=$st
        fi
      fi
    done
  fi
  if [ -n "$found_id" ]; then
    echo dest=earlier-attempt
    echo "earlier_attempt_id=$found_id"
    echo "earlier_attempt_status=$found_status"
  else
    echo dest=other-files
  fi
  if [ -d "$DEST_ROOT" ]; then
    echo "dest_owner=$(stat -c '%U:%G' "$DEST_ROOT" 2>/dev/null || echo unknown)"
    echo "dest_mode=$(stat -c '%a' "$DEST_ROOT" 2>/dev/null || echo unknown)"
  fi
fi`,
    ),
    section(
      "disk-free",
      `existing_parent() {
  p=$1
  while [ ! -d "$p" ] || [ -L "$p" ]; do
    parent=$(dirname "$p")
    [ "$parent" != "$p" ] || break
    p=$parent
  done
  printf '%s' "$p"
}
df_line() {
  label=$1
  dir=$(existing_parent "$2")
  line=$(df -P -B1 "$dir" 2>/dev/null | awk 'NR==2 {print $1 "\\t" $4 "\\t" $6}')
  if [ -z "$line" ]; then
    line=$(df -P -k "$dir" 2>/dev/null | awk 'NR==2 {print $1 "\\t" ($4 * 1024) "\\t" $6}')
  fi
  if [ -n "$line" ]; then
    printf '%s\\t%s\\n' "$label" "$line"
  fi
}
df_line backup "$MIGRATIONS_ROOT"
df_line dest "$DEST_ROOT"`,
    ),
    section(
      "ports-and-runtime",
      `if command -v ss >/dev/null 2>&1; then
  ps_map=$(ps -eo pid=,user= 2>/dev/null || true)
  ss -H -ltnup 2>/dev/null | PORTS=" $PUBLIC_PORTS " PS_RAW="$ps_map" awk '
    BEGIN {
      ports = ENVIRON["PORTS"]
      ps_raw = ENVIRON["PS_RAW"]
      n = split(ps_raw, lines, "\\n")
      for (i = 1; i <= n; i++) {
        gsub(/^[[:space:]]+/, "", lines[i])
        m = split(lines[i], cols, /[[:space:]]+/)
        if (m >= 2) pid_user[cols[1]] = cols[2]
      }
    }
    {
      proto = $1
      if (proto != "tcp" && proto != "udp") next
      local_addr = $5
      idx = 0
      for (k = length(local_addr); k >= 1; k--) {
        if (substr(local_addr, k, 1) == ":") { idx = k; break }
      }
      if (idx == 0) next
      addr = substr(local_addr, 1, idx - 1)
      port = substr(local_addr, idx + 1)
      if (index(ports, " " port "/" proto " ") == 0) next
      proc = ""
      owner = "unknown"
      if (match($0, /users:\\(\\("[^"]+"/)) {
        proc = substr($0, RSTART + 9, RLENGTH - 10)
        gsub(/[[:cntrl:]]/, "?", proc)
      }
      if (match($0, /pid=[0-9]+/)) {
        pid = substr($0, RSTART + 4, RLENGTH - 4)
        if (pid in pid_user) owner = pid_user[pid]
      }
      printf "listener\\t%s\\t%s\\t%s\\t%s\\t%s\\n", proto, addr, port, proc, owner
    }'
fi
if command -v systemctl >/dev/null 2>&1; then
  systemctl show -p LoadState -p ActiveState -p SubState -p NRestarts -p ActiveEnterTimestampMonotonic "$UNIT_NAME" 2>/dev/null | while IFS='=' read -r k v; do
    case "$k" in
      LoadState) printf 'unit_load=%s\\n' "$v" ;;
      ActiveState) printf 'unit_active=%s\\n' "$v" ;;
      SubState) printf 'unit_sub=%s\\n' "$v" ;;
      NRestarts) printf 'unit_restarts=%s\\n' "$v" ;;
      ActiveEnterTimestampMonotonic) printf 'unit_active_enter_usec=%s\\n' "$v" ;;
    esac
  done
  u_en=$(systemctl is-enabled "$UNIT_NAME" 2>/dev/null | head -n 1)
  printf 'unit_enabled=%s\\n' "\${u_en:-disabled}"
  a_act=$(systemctl show -p ActiveState --value "$AGENT_UNIT_NAME" 2>/dev/null | head -n 1)
  printf 'agent_unit_active=%s\\n' "\${a_act:-inactive}"
fi
game_procs=$(pgrep -u "$GAME_USER" 2>/dev/null | wc -l | tr -d ' ')
printf 'game_procs=%s\\n' "\${game_procs:-0}"
if command -v docker >/dev/null 2>&1; then
  docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Names}}|{{.Label "com.docker.compose.service"}}|{{.State}}|{{.Ports}}' 2>/dev/null | while IFS='|' read -r cname csvc cstate cports; do
    [ -n "$cname" ] || continue
    cmeta=$(docker inspect --format '{{.Id}}|{{.State.StartedAt}}|{{.RestartCount}}' "$cname" 2>/dev/null | head -n 1 | tr -d '\\r\\n\\t' || true)
    cid=''
    cstarted=''
    crestarts=''
    if [ -n "$cmeta" ]; then
      cid=\${cmeta%%|*}
      crest=\${cmeta#*|}
      cstarted=\${crest%%|*}
      crestarts=\${crest#*|}
    fi
    printf 'container\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$cname" "$csvc" "$cstate" "$cports" "$cid" "$cstarted" "$crestarts"
  done
  docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$DOCKER_IMAGE_DIGEST" 2>/dev/null | awk -F= '
    $1 == "GAMESERVER" || $1 == "LGSM_LOGDIR" || $1 == "LGSM_SERVERFILES" || $1 == "LGSM_DATADIR" || $1 == "LGSM_CONFIG" || $1 == "LGSM_BACKUPDIR" {
      val = substr($0, length($1) + 2)
      printf "image_env\\t%s\\t%s\\n", $1, val
    }'
fi`,
    ),
  ].join("\n");

  return buildScript(
    "game-migrate.inspect",
    {
      APP: p.app,
      FROM_RUNTIME: p.fromRuntime,
      TO_RUNTIME: p.toRuntime,
      SOURCE_OWNER: sourceOwner,
      SOURCE_ROOT: p.fromRoot,
      DEST_ROOT: p.toRoot,
      OLD_HOME_PATH: oldHomePath,
      MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
      MIGRATIONS_APP_DIR: gameMigrateAppDir(p.app),
      PUBLIC_PORTS: p.publicPorts,
      UNIT_NAME: linuxGsmUnitName(p.app),
      AGENT_UNIT_NAME: `opscrew-game-agent-${p.app}.service`,
      GAME_USER: linuxGsmUser(p.app),
      DOCKER_IMAGE_DIGEST: p.dockerImageDigest,
    },
    body,
    { tolerant: true },
  );
}

const ALLOWED_IMAGE_ENV_KEYS = new Set([
  "GAMESERVER",
  "LGSM_LOGDIR",
  "LGSM_SERVERFILES",
  "LGSM_DATADIR",
  "LGSM_CONFIG",
  "LGSM_BACKUPDIR",
]);

function safeNonNegativeInt(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/**
 * Strictly splits sectioned output for `game-migrate.inspect`, refusing duplicate or nested
 * section markers so untrusted filenames or command output can never forge a later section (B1).
 */
function splitInspectSections(output: string): Map<string, Section> {
  const sections = new Map<string, Section>();
  let name: string | undefined;
  let lines: string[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith(SECTION_MARK)) {
      const nextName = line.slice(SECTION_MARK.length).trim();
      if (name !== undefined) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The game migration inspection output contained an unclosed section ("${name}") before "${nextName}".`,
        );
      }
      if (!EXPECTED_INSPECT_SECTIONS.has(nextName)) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The game migration inspection output contained an unexpected section marker ("${nextName}").`,
        );
      }
      if (sections.has(nextName)) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The game migration inspection output contained a duplicate section marker ("${nextName}").`,
        );
      }
      name = nextName;
      lines = [];
      continue;
    }
    if (line.startsWith(EXIT_MARK)) {
      if (name === undefined) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          "The game migration inspection output contained an unexpected section exit marker.",
        );
      }
      while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") lines.pop();
      const exit = Number.parseInt(line.slice(EXIT_MARK.length).trim(), 10);
      sections.set(name, { text: lines.join("\n"), exit: Number.isNaN(exit) ? 1 : exit });
      name = undefined;
      continue;
    }
    if (name !== undefined) lines.push(line);
  }
  if (name !== undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The game migration inspection output ended before closing section "${name}".`,
    );
  }
  return sections;
}

function parseFindRc(sectionText: string): number | undefined {
  let rc: number | undefined;
  for (const line of linesOf(sectionText)) {
    if (!line.startsWith("find_rc=")) continue;
    const val = Number.parseInt(line.slice("find_rc=".length), 10);
    if (Number.isInteger(val) && val >= 0) rc = val;
  }
  return rc;
}

/**
 * Parses the sectioned output of {@link renderGameMigrateInspectScript} into a typed result.
 * Fails closed on duplicate/forged section markers (B1) and surfaces any unreadable source tree
 * (`find_rc !== 0` or missing `find_rc` when source is present, B2).
 */
export function parseGameMigrateInspect(stdout: string): GameMigrateInspectResult {
  const sections = splitInspectSections(stdout);
  const textOf = (name: string) => sections.get(name)?.text ?? "";

  // 1. source-entries
  const entriesText = textOf("source-entries");
  let status: "present" | "absent" | "link" = "absent";
  const entries: GameMigrateSourceEntry[] = [];
  for (const line of linesOf(entriesText)) {
    if (line === "status=present") status = "present";
    else if (line === "status=link") status = "link";
    else if (line === "status=absent") status = "absent";
    else if (line.startsWith("entry\t")) {
      const [, name, kind, bytesRaw, filesRaw] = line.split("\t");
      if (!name || (kind !== "dir" && kind !== "file" && kind !== "link")) continue;
      entries.push({
        name,
        kind,
        bytes: safeNonNegativeInt(bytesRaw),
        files: safeNonNegativeInt(filesRaw),
      });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  // 2. source-anomalies
  const anomaliesText = textOf("source-anomalies");
  const linksOutside: string[] = [];
  const linksOldHome: string[] = [];
  const hardLinks: string[] = [];
  const devices: string[] = [];
  const fifos: string[] = [];
  const sockets: string[] = [];
  const collisions: string[] = [];
  let unsafeNameCount = 0;
  for (const line of linesOf(anomaliesText)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const tag = line.slice(0, tab);
    const val = line.slice(tab + 1);
    if (!val) continue;
    if (tag === "link-outside") linksOutside.push(val);
    else if (tag === "link-old-home") linksOldHome.push(val);
    else if (tag === "hard-link") hardLinks.push(val);
    else if (tag === "device") devices.push(val);
    else if (tag === "fifo") fifos.push(val);
    else if (tag === "socket") sockets.push(val);
    else if (tag === "collision") collisions.push(val);
    else if (tag === "unsafe-name") unsafeNameCount += safeNonNegativeInt(val);
  }
  linksOutside.sort();
  linksOldHome.sort();
  hardLinks.sort();
  devices.sort();
  fifos.sort();
  sockets.sort();
  collisions.sort();

  // 3. source-old-paths
  const oldPathsText = textOf("source-old-paths");
  const oldPathFiles: string[] = [];
  for (const line of linesOf(oldPathsText)) {
    if (!line.startsWith("old-path\t")) continue;
    const rel = line.slice("old-path\t".length);
    if (rel) oldPathFiles.push(rel);
  }
  oldPathFiles.sort();

  // B2: fail closed whenever any source traversal reported a non-zero or missing find_rc
  // (or non-zero section exit code) while the source folder is present.
  const readErrors: string[] = [];
  if (status === "present") {
    for (const [secName, secText] of [
      ["source-entries", entriesText],
      ["source-anomalies", anomaliesText],
      ["source-old-paths", oldPathsText],
    ] as const) {
      const secExit = sections.get(secName)?.exit ?? 1;
      const findRc = parseFindRc(secText);
      if (secExit !== 0 || findRc !== 0) {
        readErrors.push(secName);
      }
    }
  }

  // 4. source-crontab
  const hasCrontab = linesOf(textOf("source-crontab")).includes("crontab=present");

  // 5. dest-state
  const destKv = new Map<string, string>();
  for (const line of linesOf(textOf("dest-state"))) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    destKv.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const rawDest = destKv.get("dest");
  const destState: GameMigrateDestinationState =
    rawDest === "absent" ||
    rawDest === "empty" ||
    rawDest === "earlier-attempt" ||
    rawDest === "other-files" ||
    rawDest === "link"
      ? rawDest
      : "absent";
  const earlierId = destKv.get("earlier_attempt_id");
  const earlierStatusRaw = destKv.get("earlier_attempt_status");
  const earlierStatus = (GAME_MIGRATE_STATUSES as readonly string[]).includes(
    earlierStatusRaw ?? "",
  )
    ? (earlierStatusRaw as GameMigrateStatus)
    : undefined;
  const destOwner = destKv.get("dest_owner");
  const destMode = destKv.get("dest_mode");

  // 6. disk-free
  let backupDf: GameMigrateDiskFree = { filesystem: "", availableBytes: 0, mountPoint: "" };
  let destDf: GameMigrateDiskFree = { filesystem: "", availableBytes: 0, mountPoint: "" };
  for (const line of linesOf(textOf("disk-free"))) {
    const [label, filesystem = "", availRaw, mountPoint = ""] = line.split("\t");
    const parsed: GameMigrateDiskFree = {
      filesystem,
      availableBytes: safeNonNegativeInt(availRaw),
      mountPoint,
    };
    if (label === "backup") backupDf = parsed;
    else if (label === "dest") destDf = parsed;
  }

  // 7. ports-and-runtime
  const listeners: GameMigrateListener[] = [];
  const containers: GameMigrateContainerState[] = [];
  const imageEnv: Record<string, string> = {};
  const unitKv = new Map<string, string>();

  for (const line of linesOf(textOf("ports-and-runtime"))) {
    if (line.startsWith("listener\t")) {
      const [, proto, address = "", portRaw, proc = "", owner = "unknown"] = line.split("\t");
      const port = safeNonNegativeInt(portRaw);
      if ((proto === "tcp" || proto === "udp") && port >= 1 && port <= 65535) {
        listeners.push({ proto, address, port, process: proc, owner });
      }
      continue;
    }
    if (line.startsWith("container\t")) {
      const [
        ,
        name = "",
        service = "",
        state = "",
        ports = "",
        idRaw = "",
        startedAtRaw = "",
        restartCountRaw = "",
      ] = line.split("\t");
      if (name) {
        const parsedRestartCount =
          restartCountRaw !== "" && /^\d+$/.test(restartCountRaw)
            ? safeNonNegativeInt(restartCountRaw)
            : undefined;
        containers.push({
          name,
          service,
          state,
          ports,
          ...(idRaw !== "" ? { id: idRaw } : {}),
          ...(startedAtRaw !== "" ? { startedAt: startedAtRaw } : {}),
          ...(parsedRestartCount !== undefined ? { restartCount: parsedRestartCount } : {}),
        });
      }
      continue;
    }
    if (line.startsWith("image_env\t")) {
      const [, key = "", val = ""] = line.split("\t");
      if (ALLOWED_IMAGE_ENV_KEYS.has(key)) imageEnv[key] = val;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) {
      unitKv.set(line.slice(0, eq), line.slice(eq + 1));
    }
  }

  const unit: GameMigrateUnitState | undefined = unitKv.has("unit_active")
    ? {
        loadState: unitKv.get("unit_load") ?? "unknown",
        activeState: unitKv.get("unit_active") ?? "inactive",
        subState: unitKv.get("unit_sub") ?? "dead",
        enabled: unitKv.get("unit_enabled") ?? "disabled",
        restarts: safeNonNegativeInt(unitKv.get("unit_restarts")),
        activeEnterMonotonicUsec: safeNonNegativeInt(unitKv.get("unit_active_enter_usec")),
        agentActiveState: unitKv.get("agent_unit_active") ?? "inactive",
        gameProcesses: safeNonNegativeInt(unitKv.get("game_procs")),
      }
    : undefined;

  return {
    source: {
      status,
      entries,
      linksOutside,
      linksOldHome,
      hardLinks,
      devices,
      fifos,
      sockets,
      collisions,
      unsafeNameCount,
      oldPathFiles,
      hasCrontab,
      unreadable: readErrors.length > 0,
      readErrors,
    },
    destination: {
      state: destState,
      ...(earlierId && GAME_MIGRATION_ID_RE.test(earlierId) ? { earlierAttemptId: earlierId } : {}),
      ...(earlierStatus !== undefined ? { earlierAttemptStatus: earlierStatus } : {}),
      ...(destOwner !== undefined ? { owner: destOwner } : {}),
      ...(destMode !== undefined ? { mode: destMode } : {}),
    },
    diskFree: {
      backup: backupDf,
      destination: destDf,
    },
    listeners,
    ...(unit !== undefined ? { unit } : {}),
    containers,
    imageEnv,
  };
}

/** Runs the read-only game migration inspection on `remote` as root and returns typed facts. */
export async function inspectGameMigration(
  remote: RemoteExec,
  params: GameMigrateStepParams,
  privilege: HostPrivilege = "root",
  rootImage?: string,
): Promise<GameMigrateInspectResult> {
  const script = renderGameMigrateInspectScript(params);
  const res = await readAsRoot(
    remote,
    privilege,
    rootImage,
    script,
    "OpsCrew could not inspect the game server for migration.",
  );
  if (res.exitCode !== 0) {
    throw readFailure(
      res,
      `OpsCrew could not inspect the game server "${params.app}" for migration.`,
      "Check SSH connectivity and that the server is reachable, then try again.",
    );
  }
  return parseGameMigrateInspect(res.stdout);
}

// ---------------------------------------------------------------------------------------------
// Step script dispatch (FR-9220)

/**
 * Scripts for the read-only `inspect` phase: `check` reports `state=in-place` so `applyHostPlan`
 * never mutates the host or writes a `host.json` entry for a read-only inspection step, while
 * `apply` holds the read-only inspection script for direct execution via
 * {@link inspectGameMigration} / {@link renderGameMigrateInspectScript}.
 */
function inspectStepScripts(p: GameMigrateStepParams): StepScripts {
  return {
    check: buildScript(
      "game-migrate.inspect.check",
      { APP: p.app, MIGRATION_ID: p.id },
      "echo state=in-place",
      { tolerant: true },
    ),
    apply: renderGameMigrateInspectScript(p),
    verify: buildScript(
      "game-migrate.inspect.verify",
      { APP: p.app, MIGRATION_ID: p.id },
      "exit 0",
    ),
    doing: `inspecting game server "${p.app}" for runtime migration`,
    timeoutMs: 120_000,
  };
}

/**
 * Fixed check, apply and verify root scripts for the `game-migrate` host step (FR-9220).
 * Always validates parameters strictly first; unbuilt phases fail closed until their tasks land.
 */
export function gameMigrateStepScripts(step: HostStep): StepScripts {
  const p = parseGameMigrateStepParams(step.params);
  switch (p.phase) {
    case "inspect":
      return inspectStepScripts(p);
    case "prepare":
    case "hold":
    case "settle":
    case "release":
      return gameMigrateHoldScripts(p, p.phase);
    case "backup":
    case "seed-docker":
      return gameMigrateCopyScripts(p, p.phase);
    case "purge-source":
    case "discard":
      return gameMigrateEndScripts(p, p.phase);
  }
}
