/**
 * The edit core of typed `config-edit` (plan.md D4 and D7, research.md R5 to R7, spec FR-8921 to
 * FR-8930): reads granted fields with a revision, patches them against that revision, and undoes
 * the last patch of a file. It is the gate: it checks every request against the granted entries,
 * whatever the adapters check again, and it never returns a file, a comment, another field or a
 * value that `values.ts` holds back.
 *
 * Every file-system call goes through {@link GameConfigFiles}, so tests can fault each step;
 * {@link nodeConfigFiles} is the real one, which both runtimes use: the Docker agent as the deploy
 * user, and the native data helper as the game user.
 *
 * A write (research.md R6) makes a temp file beside the file (`<file>.tmp-<16 hex>`), checks that it
 * has the file's owner, writes, keeps the file's mode and syncs it. A patch then writes the new
 * recovery copy and its record under temporary names. The file must not have changed meanwhile;
 * the temp file is renamed over it, the folder synced, the recovery copy renamed over the old one,
 * and the file read back. A failure before the rename removes every temp file and leaves the file,
 * the old recovery copy and its record as they were.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import { join, posix, sep, win32 } from "node:path";
import {
  type FieldRead,
  type FieldValue,
  type GameConfigAdapter,
  type GameConfigField,
  type GameConfigFormat,
  isConfigRefusal,
  MAX_CONFIG_BYTES,
  type ParsedConfig,
  type RefusalCode,
} from "./adapter";
import { armacfgAdapter, luaAdapter, siiAdapter, tomlAdapter } from "./assignments";
import { miniyamlAdapter, unturnedAdapter } from "./blocks";
import { cvarsAdapter } from "./cvars";
import { iniAdapter } from "./ini";
import { jsonAdapter } from "./json";
import { keyValueAdapter } from "./keyvalue";
import { INI_NOT_WRITABLE } from "./lines";
import { propertiesAdapter } from "./properties";
import { checkNewValue, checkRead, type FieldState, type ValueChecks } from "./values";
import { xmlAdapter } from "./xml";
import { yamlAdapter } from "./yaml";

/** One typed `writableConfigs` entry of the bounds manifest (spec FR-8901). */
export interface GameConfigEntry {
  /** The file, relative to {@link root}, with `/` between folders. */
  readonly path: string;
  /** Where the path starts (spec FR-8965): the data root, or natively the game user's home. */
  readonly root?: "data" | "home";
  readonly format: GameConfigFormat;
  readonly fields: readonly GameConfigField[];
  /** The game writes the file back while it runs, so patches wait until it is stopped. */
  readonly requireStopped?: boolean;
}

// ---------------------------------------------------------------------------------------------
// The file-system port.
// ---------------------------------------------------------------------------------------------

/**
 * The roots of granted files, the data root and natively the game user's home folder, or the
 * recovery folder, which no grant can name.
 */
export type ConfigRoot = "data" | "home" | "recovery";

/** What the edit core needs of a file's or folder's metadata. */
export interface ConfigFileStat {
  readonly kind: "file" | "folder" | "link" | "other";
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  /** Permission bits and file type, as `stat` gives them. */
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly ctimeMs: number;
}

/** An open file. */
export interface ConfigFileHandle {
  stat(): Promise<ConfigFileStat>;
  /** The file's bytes from its start: all of them, or {@link MAX_CONFIG_BYTES} and one more. */
  read(): Promise<Uint8Array>;
  write(bytes: Uint8Array): Promise<void>;
  chmod(mode: number): Promise<void>;
  sync(): Promise<void>;
  /**
   * Throws {@link configPathEscape} unless the open file is where it was asked for, inside its
   * root (`/proc/self/fd/<fd>` on Linux), so a folder swapped for a link is caught after the open.
   */
  verify(): Promise<void>;
  close(): Promise<void>;
}

/**
 * The file-system calls of the edit core. Paths are relative to their root, with `/` between
 * folders; `""` is the root itself. Methods throw Node's errors (`ENOENT`, `ELOOP`, …), and
 * {@link configPathEscape} for a path that leaves its root.
 */
export interface GameConfigFiles {
  /** The user the agent runs as; it removes only temp files of its own. */
  readonly uid: number;
  /**
   * Opens an existing file read-only, never through a link in its own place and never waiting
   * on a pipe. Throws a path escape when a folder on the way is a link.
   */
  open(root: ConfigRoot, path: string): Promise<ConfigFileHandle>;
  /** Creates a new file for writing, mode 0600, failing when anything is in its place. */
  create(root: ConfigRoot, path: string): Promise<ConfigFileHandle>;
  /** The metadata of what is at `path` (a link itself, not its target), or `undefined`. */
  lstat(root: ConfigRoot, path: string): Promise<ConfigFileStat | undefined>;
  /** The names in a folder. */
  list(root: ConfigRoot, folder: string): Promise<string[]>;
  /** The metadata of a folder; throws a path escape when it is, or is behind, a link. */
  folder(root: ConfigRoot, folder: string): Promise<ConfigFileStat>;
  /** Gives a file a second name within its root; throws `EEXIST` when anything is at `to`. */
  link(root: ConfigRoot, from: string, to: string): Promise<void>;
  /** Renames within one root, replacing what is at `to`. */
  rename(root: ConfigRoot, from: string, to: string): Promise<void>;
  /** Removes a file; a missing one is no error. */
  remove(root: ConfigRoot, path: string): Promise<void>;
  /** Syncs a folder, so a rename in it lasts (opened read-only, then verified, then synced). */
  syncFolder(root: ConfigRoot, folder: string): Promise<void>;
  /** Makes the recovery folder, mode 0700, when it is missing; throws when it isn't a folder. */
  prepareRecovery(): Promise<void>;
}

/** The error a port throws for a path outside its root, or through a link on the way. */
export function configPathEscape(message: string): Error {
  return Object.assign(new Error(message), { code: "path-escape" });
}

/**
 * True when `path` is a plain path inside its root: not empty or absolute, with no `\` or NUL,
 * and no empty, `.` or `..` part between its `/`s.
 */
export function isPlainConfigPath(path: string): boolean {
  return (
    path !== "" &&
    !posix.isAbsolute(path) &&
    !win32.isAbsolute(path) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/**
 * Files a shell, tmux or the system reads, never a game's config: the legacy rule
 * (`NOT_GAME_FILE` in iac-templates' game agent), the same in both runtimes. LinuxGSM sources its
 * `lgsm` and `config-lgsm` folders and keeps secrets in `secrets-*` files; in a LinuxGSM image the
 * data folder is the game user's home, where dotfiles, `pip.conf` and the `tmux`, `environment.d`,
 * `systemd`, `user-tmpfiles.d`, `.config/containers`, `pip`/`.pip` and `gnupg`/`.gnupg` folders are
 * read as commands or settings.
 */
const NOT_GAME_FILE =
  /(?:^|\/)(?:lgsm|config-lgsm|tmux|environment\.d|systemd|user-tmpfiles\.d|\.config\/containers|\.?pip|\.?gnupg)\/|(?:^|\/)(?:(?:secrets-|\.)[^/]*|pip\.conf)$/i;

/** A home path's folders, whose names may hold single spaces, then its file. */
const HOME_CHARACTERS = /^(?:[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*\/)*[A-Za-z0-9._-]+$/;
/** The game's data, LinuxGSM's logs, the backups, OpsCrew's own names and autostarted commands. */
const NOT_HOME_SETTINGS =
  /^(?:serverfiles|log|backups|game-backups|\.config\/autostart)(?:\/|$)|^\.?opscrew/i;
/** Folders and files that hold keys or secrets. */
const SECRET_FILE =
  /(?:^|\/)(?:\.ssh|\.git|secrets)(?:\/|$)|(?:^|\/)(?:\.netrc|authorized_keys|(?:\.env|secrets|id_rsa|id_ed25519|id_ecdsa)(?:\.[^/]*)?|[^/]*\.(?:env|pem|key|p12|pfx|jks))$/i;
/** The dotted folders games keep their settings in. */
const HOME_DOTTED = /^(?:\.config|\.local\/share|\.klei)\//;

/**
 * True when `path` may name a game's settings in its user's home folder (spec FR-8965): the same
 * rule as plan-schema's `gameServerWritableConfigPathIssue` with `root: home`, except the format's
 * extensions. Read by the edit core and by the native agent's check of its bounds.
 */
export function isHomeConfigPath(path: string): boolean {
  return (
    isPlainConfigPath(path) &&
    HOME_CHARACTERS.test(path) &&
    !NOT_GAME_FILE.test(path) &&
    !NOT_HOME_SETTINGS.test(path) &&
    !SECRET_FILE.test(path) &&
    (!/(?:^|\/)\./.test(path) || HOME_DOTTED.test(path))
  );
}

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

/** Options of {@link nodeConfigFiles}. */
export interface NodeConfigFilesOptions {
  /** The game's data root (`/game-data` in Docker, `serverfiles` natively). */
  readonly dataRoot: string;
  /** The recovery folder, outside the data root. */
  readonly recoveryRoot: string;
  /** Natively, the game user's home folder; without it every file there is a path escape. */
  readonly homeRoot?: string;
  /**
   * The folder fsync and the `/proc/self/fd` checks, which need Linux. On by default on Linux
   * only, so tests can run the port elsewhere.
   */
  readonly platformChecks?: boolean;
}

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

function statOf(stats: Stats): ConfigFileStat {
  const kind = stats.isFile()
    ? "file"
    : stats.isDirectory()
      ? "folder"
      : stats.isSymbolicLink()
        ? "link"
        : "other";
  const { dev, ino, size, mode, uid, gid, nlink, ctimeMs } = stats;
  return { kind, dev, ino, size, mode, uid, gid, nlink, ctimeMs };
}

/** The real port, on Node's `fs`. */
export function nodeConfigFiles(options: NodeConfigFilesOptions): GameConfigFiles {
  const roots: Record<ConfigRoot, string | undefined> = {
    data: options.dataRoot,
    home: options.homeRoot,
    recovery: options.recoveryRoot,
  };
  const platformChecks = options.platformChecks ?? process.platform === "linux";

  /**
   * The root's real path, refusing a recovery folder that is a link (the data root may sit
   * behind one, as a mount point can).
   */
  async function rootPath(root: ConfigRoot): Promise<string> {
    if (root === "recovery" && (await fsp.lstat(options.recoveryRoot)).isSymbolicLink()) {
      throw configPathEscape("The recovery folder must be a real folder, not a link.");
    }
    const folder = roots[root];
    if (folder === undefined) throw configPathEscape(`The agent has no ${root} folder.`);
    return fsp.realpath(folder);
  }

  /**
   * `path` joined to the root's real path, refusing a path that isn't plain
   * ({@link isPlainConfigPath}) or whose join isn't the root or inside it. `""` is the root.
   */
  async function inside(root: ConfigRoot, path: string): Promise<string> {
    if (path !== "" && !isPlainConfigPath(path)) {
      throw configPathEscape(`${JSON.stringify(path)} isn't a plain path inside its folder.`);
    }
    const base = await rootPath(root);
    const full = path === "" ? base : join(base, ...path.split("/"));
    if (full !== base && !full.startsWith(base.endsWith(sep) ? base : base + sep)) {
      throw configPathEscape(`${JSON.stringify(path)} leaves its folder.`);
    }
    return full;
  }

  /** A folder's absolute path, refusing one that is, or passes through, a link. */
  async function realFolder(root: ConfigRoot, folder: string): Promise<string> {
    const full = await inside(root, folder);
    if ((await fsp.realpath(full)) !== full) {
      throw configPathEscape(`A folder on the way to ${folder} is a link.`);
    }
    return full;
  }

  /** An entry's absolute path, its folder checked by {@link realFolder}. */
  async function entry(root: ConfigRoot, path: string): Promise<string> {
    if (!isPlainConfigPath(path)) {
      throw configPathEscape(`${JSON.stringify(path)} isn't a plain path inside its folder.`);
    }
    await realFolder(root, folderOf(path));
    return inside(root, path);
  }

  async function verifyFd(fd: number, expected: string): Promise<void> {
    if (!platformChecks) return;
    if ((await fsp.readlink(`/proc/self/fd/${fd}`)) !== expected) {
      throw configPathEscape(`An opened file isn't at ${expected}; a folder was swapped.`);
    }
  }

  function handleOf(file: fsp.FileHandle, expected: string): ConfigFileHandle {
    return {
      stat: async () => statOf(await file.stat()),
      read: async () => {
        const { size } = await file.stat();
        const buffer = Buffer.alloc(Math.min(size, MAX_CONFIG_BYTES) + 1);
        let total = 0;
        while (total < buffer.length) {
          const { bytesRead } = await file.read(buffer, total, buffer.length - total, total);
          if (bytesRead === 0) break;
          total += bytesRead;
        }
        return new Uint8Array(buffer.subarray(0, total));
      },
      write: async (bytes) => {
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
          offset += bytesWritten;
        }
      },
      chmod: (mode) => file.chmod(mode),
      sync: () => file.sync(),
      verify: () => verifyFd(file.fd, expected),
      close: () => file.close(),
    };
  }

  return {
    uid: process.getuid?.() ?? 0,
    async open(root, path) {
      const full = await entry(root, path);
      const flags = constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
      return handleOf(await fsp.open(full, flags), full);
    },
    async create(root, path) {
      const full = await entry(root, path);
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;
      return handleOf(await fsp.open(full, flags, 0o600), full);
    },
    async lstat(root, path) {
      try {
        return statOf(await fsp.lstat(await entry(root, path)));
      } catch (error) {
        if (errorCode(error) === "ENOENT") return undefined;
        throw error;
      }
    },
    async list(root, folder) {
      return fsp.readdir(await realFolder(root, folder));
    },
    async folder(root, folder) {
      return statOf(await fsp.lstat(await realFolder(root, folder)));
    },
    async link(root, from, to) {
      await fsp.link(await entry(root, from), await entry(root, to));
    },
    async rename(root, from, to) {
      await fsp.rename(await entry(root, from), await entry(root, to));
    },
    async remove(root, path) {
      // No check of the folders on the way: this only removes the agent's own temp files, even from
      // a folder that was swapped for a link after they were made. `unlink` never follows a link in
      // the file's place.
      if (!isPlainConfigPath(path)) {
        throw configPathEscape(`${JSON.stringify(path)} isn't a plain path inside its folder.`);
      }
      const full = await inside(root, path);
      try {
        await fsp.unlink(full);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    },
    async syncFolder(root, folder) {
      const full = await realFolder(root, folder);
      if (!platformChecks) return;
      const handle = await fsp.open(full, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      try {
        await verifyFd(handle.fd, full);
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    async prepareRecovery() {
      try {
        await fsp.mkdir(options.recoveryRoot, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      if (!(await fsp.lstat(options.recoveryRoot)).isDirectory()) {
        throw configPathEscape("The recovery folder must be a real folder, not a link.");
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Requests, replies and audit entries (plan.md D4, spec FR-8930).
// ---------------------------------------------------------------------------------------------

/** The typed operations. */
export type GameConfigOp = "read" | "patch" | "rollback";

/** One granted field in a read reply: `value` comes only with `set`. */
export interface GameConfigReadField {
  readonly pointer: string;
  readonly type: GameConfigField["type"];
  readonly access: GameConfigField["access"];
  readonly state: FieldState;
  readonly value?: FieldValue;
}

export interface GameConfigReadReply {
  readonly ok: true;
  readonly requestId?: string;
  readonly op: "read";
  readonly file: string;
  /** Only `home`: the file is in the game user's home folder, not in the game's data. */
  readonly root?: "home";
  readonly format: GameConfigFormat;
  /** `<id>@<version>` of the adapter that read the file. */
  readonly adapter: string;
  readonly revision: string;
  readonly requireStopped: boolean;
  readonly running: boolean;
  /** Only `true`: the file isn't there, and a patch against this revision creates it. */
  readonly fileMissing?: true;
  /** Only `true`: a line of the file runs another file, which can override these values. */
  readonly runsOtherFiles?: true;
  readonly fields: readonly GameConfigReadField[];
}

/** The reply to a patch or a rollback. */
export interface GameConfigChangeReply {
  readonly ok: true;
  readonly requestId?: string;
  readonly op: "patch" | "rollback";
  readonly revision: string;
  /** The granted pointers whose values changed. */
  readonly changed: readonly string[];
  /** True when the game is running and something changed; the agent never restarts it. */
  readonly restartRequired: boolean;
}

export interface GameConfigErrorReply {
  readonly ok: false;
  readonly requestId?: string;
  readonly op?: GameConfigOp;
  readonly code: RefusalCode;
  /** Plain English, naming the next step; never content of the file. */
  readonly error: string;
  /** The 1-based line a content refusal concerns. */
  readonly line?: number;
}

export type GameConfigReply = GameConfigReadReply | GameConfigChangeReply | GameConfigErrorReply;

/** One audit entry for a typed operation, accepted or refused. It never holds a value. */
export interface GameConfigAudit {
  readonly requestId?: string;
  readonly action: "config-edit";
  readonly op?: GameConfigOp;
  /** The granted file; absent when the request named none. */
  readonly file?: string;
  /** Only `home`, for a file there. */
  readonly root?: "home";
  readonly adapter?: string;
  /** A patch's or a read's named and granted pointers, or the ones a rollback changed. */
  readonly pointers?: readonly string[];
  readonly outcome: "ok" | "refused";
  readonly code?: RefusalCode;
  readonly restartRequired?: boolean;
}

export interface GameConfigResult {
  readonly reply: GameConfigReply;
  readonly audit: GameConfigAudit;
}

/**
 * True when `request` is a typed config request (it names `op`, `file` or `set`), which the
 * agents send to the edit core; legacy requests (`path`, `updates`) keep their own route.
 */
export function isTypedConfigRequest(request: unknown): boolean {
  return (
    typeof request === "object" &&
    request !== null &&
    ("op" in request || "file" in request || "set" in request)
  );
}

const OPS: readonly GameConfigOp[] = ["read", "patch", "rollback"];
const KEYS: Record<GameConfigOp, readonly string[]> = {
  read: ["requestId", "action", "op", "file", "root", "pointers"],
  patch: ["requestId", "action", "op", "file", "root", "revision", "set"],
  rollback: ["requestId", "action", "op", "file", "root", "revision"],
};
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * The most fields one patch may set and one read may answer for (spec FR-8923, FR-8985). The agents
 * and the plan's schema hold the same number (`GAME_CONFIG_LIMITS.fieldsPerRequest`).
 */
const MAX_REQUEST_FIELDS = 50;

/** The folder a granted file's path starts from. */
type EntryRoot = "data" | "home";

type Request = { readonly file: string; readonly root: EntryRoot } & (
  | { readonly op: "read"; readonly pointers?: readonly string[] }
  | {
      readonly op: "patch";
      readonly revision: string;
      readonly set: ReadonlyMap<string, unknown>;
    }
  | { readonly op: "rollback"; readonly revision: string }
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The request id and op to echo, when they are well formed. */
function headOf(raw: unknown): { requestId?: string; op?: GameConfigOp } {
  if (!isRecord(raw)) return {};
  const { requestId, op } = raw;
  return {
    requestId: typeof requestId === "string" && REQUEST_ID.test(requestId) ? requestId : undefined,
    op: OPS.find((known) => known === op),
  };
}

/** A read's named fields: 1 to 50 different pointers. */
function isPointerList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_REQUEST_FIELDS &&
    value.every((pointer) => typeof pointer === "string") &&
    new Set(value).size === value.length
  );
}

/** The request, checked for its shape (spec FR-8921), or a `bad-request` refusal. */
function parseRequest(raw: unknown): Request {
  if (!isRecord(raw)) throw new Refused("bad-request");
  const op = OPS.find((known) => known === raw.op);
  if (op === undefined) throw new Refused("bad-request");
  const { requestId, action, file, root = "data", revision, set } = raw;
  const wellFormed =
    Object.keys(raw).every((key) => KEYS[op].includes(key)) &&
    action === "config-edit" &&
    (requestId === undefined || (typeof requestId === "string" && REQUEST_ID.test(requestId))) &&
    typeof file === "string" &&
    file.length > 0 &&
    (root === "data" || root === "home") &&
    (op === "read" || typeof revision === "string");
  if (!wellFormed) throw new Refused("bad-request");
  if (op === "read") {
    if (raw.pointers === undefined) return { op, file, root };
    if (!isPointerList(raw.pointers)) throw new Refused("bad-request");
    return { op, file, root, pointers: raw.pointers };
  }
  if (op === "rollback") return { op, file, root, revision: revision as string };
  if (!isRecord(set)) throw new Refused("bad-request");
  const entries = Object.entries(set);
  if (entries.length === 0 || entries.length > MAX_REQUEST_FIELDS) throw new Refused("bad-request");
  return { op, file, root, revision: revision as string, set: new Map(entries) };
}

// ---------------------------------------------------------------------------------------------
// Refusals.
// ---------------------------------------------------------------------------------------------

/** A refusal on its way to the reply. */
class Refused extends Error {
  constructor(
    readonly code: RefusalCode,
    readonly line?: number,
    /** Replaces the code's standard message. */
    readonly detail?: string,
  ) {
    super(code);
  }
}

const MESSAGES: Record<RefusalCode, string> = {
  "unsupported-format":
    "The agent has no reader for this file's format. Apply the newest plan with an OpsCrew that supports it.",
  "unsupported-content":
    "The file holds content its format's reader doesn't accept (such as a comment in JSON, an anchor in YAML, a DOCTYPE in XML, a table made by code in Lua, or a line that isn't a setting, a comment or a section), or a field to add has no place in it: its parent object, block or section is missing, or an array is on its path. Fix the file by hand, then read it again.",
  ambiguous:
    "A granted field appears more than once in the file, or again with other letter case, so the agent can't tell which one the game reads. Remove the extra one by hand, then read the file again.",
  "not-granted":
    "The approved plan doesn't grant this file or field. Use a granted one, or grant it in the plan's writableConfigs and apply the plan.",
  "read-only":
    "The plan grants this field read-only. Change it by hand, or grant it read-write in a new plan.",
  sensitive:
    "The value holds a secret-shaped setting or a known secret, so the agent neither shows nor changes it. Change it by hand, or with a new plan.",
  "invalid-value":
    "A value doesn't fit its field: the wrong type, outside the limits the plan grants, or with a character or a line break the file can't hold there. Send a plain value within the field's limits.",
  "stale-revision":
    "The file changed since you read it, or the agent restarted. Read it again, then repeat the change.",
  "bad-request":
    "The request isn't a typed config request: op must be read, patch or rollback with a file (and root: home for a file in the game user's home folder), a read may name 1 to 50 different fields in pointers, a patch needs a revision and 1 to 50 fields in set, a rollback a revision, and path and updates belong to legacy requests. Fix the request, then send it again.",
  "missing-file":
    "The file doesn't exist. Start the game once so it writes its config, then try again.",
  "missing-folder":
    "The file doesn't exist, and the agent can't create it: its folder isn't there, or belongs to another user. Start the game once so it makes the folder, or make the folder belong to the user the agent writes as, then try again.",
  "path-escape":
    "The file's path leaves the folder it starts in or passes through a link, so the agent leaves it alone. Make every folder on the way a real folder, then try again.",
  "not-regular-file":
    "The file isn't a plain file with a single link (it is a link, a folder, a pipe, or has another hard link), so the agent leaves it alone. Make it a plain file, then try again.",
  "too-many-fields":
    "The plan grants more than 50 fields of this file, too many for one reply. Name up to 50 of them in pointers, then read again.",
  "owner-mismatch":
    "The agent may not read or write this file as its owner. Make the file belong to the user the agent writes as, then try again.",
  "too-large":
    "The file is over 1 MiB or has too many lines or settings; the agent edits only small config files. Make the file smaller by hand, then try again.",
  "game-running":
    "The game rewrites this file while it runs, so the agent changes it only while the game is stopped. Stop the game, then try again.",
  busy: "Another change to the game's files is in progress. Try again when it ends.",
  "changed-during-write":
    "The file changed while the agent wrote it, so the agent left it as it is. Read it again, then repeat the change.",
  "changed-after-write":
    "The file changed right after the agent wrote it, and the agent left it as it is. Read it again to see what it holds.",
  "write-failed":
    "The agent couldn't write the file (the disk may be full), so it is as it was. Free some space, then try again.",
  "no-recovery":
    "There's no change of the agent's to undo: it keeps no recovery copy of this file, or the file changed since the agent wrote it. Read the file, then set the values you want with a patch.",
};

const AFTER_RENAME =
  "The agent wrote the file but couldn't finish syncing it or keeping its recovery copy. Read the file again before another change.";

/** A refusal for `error`, or `error` again when it is a fault rather than a refusal. */
function refusalOf(error: unknown): Refused {
  if (error instanceof Refused) return error;
  if (errorCode(error) === "path-escape") return new Refused("path-escape");
  throw error;
}

/**
 * Refuses an entry whose path isn't plain ({@link isPlainConfigPath}) or names a file a shell or
 * the system reads ({@link NOT_GAME_FILE}), or in the home folder anything but a game's settings
 * ({@link isHomeConfigPath}), whatever the plan's schema already refused.
 */
function checkEntryPath({ path, root }: GameConfigEntry): void {
  if (!isPlainConfigPath(path)) throw new Refused("path-escape");
  if (NOT_GAME_FILE.test(path)) {
    throw new Refused(
      "path-escape",
      undefined,
      `${path} is read by LinuxGSM or the system as commands, settings or secrets, not as a game config, so the agent never reads or edits it. Remove it from the plan's writableConfigs, then apply the plan.`,
    );
  }
  if (root === "home" && !isHomeConfigPath(path)) {
    throw new Refused(
      "path-escape",
      undefined,
      `${path} in the game user's home folder isn't a file the agent may read or edit: it belongs to the game's data, LinuxGSM, OpsCrew or the system, or may hold secrets. Remove it from the plan's writableConfigs, then apply the plan.`,
    );
  }
}

/** Errors opening a file that mean it isn't one the agent edits. */
const NOT_REGULAR = new Set(["ELOOP", "EISDIR", "ENXIO"]);

// ---------------------------------------------------------------------------------------------
// The editor.
// ---------------------------------------------------------------------------------------------

/** The adapters, by format (plan.md D3 and D9 to D12). */
export const ADAPTERS: Record<GameConfigFormat, GameConfigAdapter<ParsedConfig>> = {
  json: jsonAdapter,
  ini: iniAdapter,
  properties: propertiesAdapter,
  keyvalue: keyValueAdapter,
  cvars: cvarsAdapter,
  xml: xmlAdapter,
  yaml: yamlAdapter,
  armacfg: armacfgAdapter,
  sii: siiAdapter,
  toml: tomlAdapter,
  lua: luaAdapter,
  unturned: unturnedAdapter,
  miniyaml: miniyamlAdapter,
};

export interface GameConfigEditorOptions {
  /** The typed entries of the root-owned bounds manifest. */
  readonly entries: readonly GameConfigEntry[];
  readonly files: GameConfigFiles;
  /** At least 32 random bytes the agent makes at each start and keeps in memory (research.md R5). */
  readonly revisionKey: Uint8Array;
  readonly checks: ValueChecks;
  /** The clock for the recovery record. */
  readonly now?: () => Date;
}

/** The game's running state, which the agent reads before each request. */
export interface GameConfigState {
  readonly running: boolean;
}

export interface GameConfigEditor {
  /**
   * Answers one typed request: a reply for the caller and an audit entry for the agent's log.
   * Throws only for faults that are neither a refusal nor a write failure.
   */
  handle(request: unknown, state: GameConfigState): Promise<GameConfigResult>;
}

/** A file the core read: its bytes and its metadata from the same open. */
interface OpenedFile {
  readonly bytes: Uint8Array;
  readonly stat: ConfigFileStat;
}

/** A granted file that isn't there, and the mode a new one gets: its folder's, without execute. */
interface MissingFile {
  readonly mode: number;
}

/**
 * One file's recovery copy and record, in the recovery folder. The name comes from its root too
 * (plan.md D13), so the same path in the data and in the home folder never shares them.
 */
function recoveryNames(root: EntryRoot, path: string): { copy: string; record: string } {
  const key = createHash("sha256")
    .update(root === "home" ? `home\0${path}` : path)
    .digest("hex");
  return { copy: `${key}.copy`, record: `${key}.record` };
}

const rootOf = (entry: GameConfigEntry): EntryRoot => entry.root ?? "data";
/** An `.ini` file follows the rules of INI values whatever format its entry names. */
const isIni = ({ path, format }: GameConfigEntry): boolean =>
  format === "ini" || /\.ini$/i.test(path);
/** What a reply, an audit entry and a record say of a file's root: nothing for the data. */
const rootNote = (root: EntryRoot): { root?: "home" } => (root === "home" ? { root } : {});
const folderOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
};
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const inFolder = (folder: string, name: string): string =>
  folder === "" ? name : `${folder}/${name}`;
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));
const TEMP_SUFFIX = /^\.tmp-[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const NO_BYTES = new Uint8Array();

/** The adapter's read of `pointer`; adapters read exactly the fields asked for. */
function readOf(reads: readonly FieldRead[], pointer: string): FieldRead {
  const read = reads.find((candidate) => candidate.pointer === pointer);
  if (read === undefined) throw new Error(`The config adapter didn't read ${pointer}.`);
  return read;
}

/** Makes the edit core for one agent start. */
export function createGameConfigEditor(options: GameConfigEditorOptions): GameConfigEditor {
  const { entries, files, revisionKey, checks, now = () => new Date() } = options;
  if (revisionKey.length < 32) {
    throw new Error("The config revision key must be at least 32 random bytes.");
  }
  /** One change at a time (plan.md D7): set while a patch or a rollback runs. */
  let changing = false;

  const revisionOf = (bytes: Uint8Array): string =>
    `r1.${createHmac("sha256", revisionKey).update(bytes).digest("hex")}`;
  /** The revision of no file: one that no file's bytes give, as they would have to hold a digest. */
  const noFile = revisionOf(createHmac("sha256", revisionKey).update("no file").digest());

  /** Opens, checks and reads a file; `missing` is the refusal when it isn't there. */
  async function readFile(root: ConfigRoot, path: string, missing: RefusalCode) {
    let handle: ConfigFileHandle;
    try {
      handle = await files.open(root, path);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") throw new Refused(missing);
      if (typeof code === "string" && NOT_REGULAR.has(code)) throw new Refused("not-regular-file");
      if (code === "EACCES" || code === "EPERM") throw await unreadable(root, path);
      throw error;
    }
    return closing(handle, async (): Promise<OpenedFile> => {
      await handle.verify();
      let stat = await handle.stat();
      if (stat.nlink === 2 && root !== "recovery") {
        // The temp name of a new file, when the agent stopped before it removed that.
        await removeLeftovers(root, folderOf(path), [baseOf(path)]);
        stat = await handle.stat();
      }
      if (stat.kind !== "file" || stat.nlink !== 1) throw new Refused("not-regular-file");
      if (stat.size > MAX_CONFIG_BYTES) throw new Refused("too-large");
      const bytes = await handle.read();
      if (bytes.length > MAX_CONFIG_BYTES) throw new Refused("too-large");
      return { bytes, stat };
    });
  }

  /** The entry's file, or what is known of one that isn't there but could be created (FR-8988). */
  async function currentOf(
    entry: GameConfigEntry,
    adapter: GameConfigAdapter<ParsedConfig>,
  ): Promise<OpenedFile | MissingFile> {
    const root = rootOf(entry);
    try {
      return await readFile(root, entry.path, "missing-file");
    } catch (error) {
      const missing = error instanceof Refused && error.code === "missing-file";
      if (!missing || adapter.create === undefined) throw error;
    }
    const folder = await files.folder(root, folderOf(entry.path)).catch((error: unknown) => {
      if (errorCode(error) === "path-escape") throw error;
      return undefined;
    });
    if (folder?.kind !== "folder" || folder.uid !== files.uid) throw new Refused("missing-folder");
    return { mode: (folder.mode & 0o666) | 0o600 };
  }

  /** The `owner-mismatch` refusal for a file the agent may not open, naming its owner. */
  async function unreadable(root: ConfigRoot, path: string): Promise<Refused> {
    const stat = await files.lstat(root, path).catch(() => undefined);
    if (stat === undefined) return new Refused("owner-mismatch");
    const name = root === "recovery" ? "A recovery file" : path;
    return new Refused(
      "owner-mismatch",
      undefined,
      `${name} belongs to uid ${stat.uid} and gid ${stat.gid}, and the agent runs as uid ${files.uid}, so it may not open it. Make the file belong to the user the agent writes as, then try again.`,
    );
  }

  /** Writes a new file in full and syncs it; with `owner`, refuses a temp file of another owner. */
  async function writeNew(
    root: ConfigRoot,
    path: string,
    bytes: Uint8Array,
    mode: number,
    owner?: { file: string; stat: ConfigFileStat },
  ): Promise<void> {
    let handle: ConfigFileHandle;
    try {
      handle = await files.create(root, path);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "EACCES" && code !== "EPERM") throw error;
      const folder =
        root === "recovery"
          ? "the recovery folder"
          : folderOf(path) || (root === "home" ? "the game user's home folder" : "the data folder");
      throw new Refused(
        "owner-mismatch",
        undefined,
        `The agent may not create files in ${folder}, where it writes a temp file before it replaces the file. Let the user the agent writes as write to that folder, then try again.`,
      );
    }
    await closing(handle, async () => {
      await handle.verify();
      if (owner !== undefined) {
        const { uid, gid } = await handle.stat();
        if (uid !== owner.stat.uid || gid !== owner.stat.gid) {
          throw new Refused(
            "owner-mismatch",
            undefined,
            `${owner.file} belongs to uid ${owner.stat.uid} and gid ${owner.stat.gid}, and the agent would give it to uid ${uid} and gid ${gid}, so it was left as it is. Make the file belong to the user the agent writes as, then try again.`,
          );
        }
      }
      await handle.write(bytes);
      await handle.chmod(mode);
      await handle.sync();
    });
  }

  /** Removes temp files of `names` in `folder` that are regular and the agent's own. */
  async function removeLeftovers(root: ConfigRoot, folder: string, names: readonly string[]) {
    for (const name of await files.list(root, folder)) {
      const own = names.some(
        (base) => name.startsWith(base) && TEMP_SUFFIX.test(name.slice(base.length)),
      );
      if (!own) continue;
      const stat = await files.lstat(root, inFolder(folder, name));
      if (stat?.kind === "file" && stat.uid === files.uid) {
        await files.remove(root, inFolder(folder, name));
      }
    }
  }

  /**
   * After the created file at `path` was moved to `temp` to be removed: when the game wrote it since
   * the last check, gives it its name back, over no file the game has made there meanwhile.
   */
  async function checkMoved(root: EntryRoot, path: string, temp: string, before: OpenedFile) {
    const moved = await readFile(root, temp, "changed-during-write").catch(() => undefined);
    if (moved !== undefined && sameBytes(moved.bytes, before.bytes)) return;
    try {
      await files.link(root, temp, path);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw new Refused(
          "write-failed",
          undefined,
          `The game wrote ${path} while the agent undid its change, and the agent couldn't put the file back: it is now ${temp} in the same folder. Give it its old name by hand before the next change, which would remove it.`,
        );
      }
    }
    throw new Refused("changed-during-write");
  }

  /**
   * Replaces the file with `bytes` (research.md R6), or creates one that isn't there, never over
   * another (plan.md D18); without `bytes` it removes the file. A patch passes the recovery copy and
   * record to keep; a rollback passes `"drop"`, which removes them once the file is in place.
   */
  async function replace(
    { root: from, path }: { root: EntryRoot; path: string },
    current: OpenedFile | MissingFile,
    bytes: Uint8Array | undefined,
    recovery: { copy: Uint8Array; record: Uint8Array } | "drop",
  ): Promise<void> {
    const folder = folderOf(path);
    const names = recoveryNames(from, path);
    const temps = new Map<string, [ConfigRoot, string]>();
    const tempOf = (key: string, root: ConfigRoot, name: string): string => {
      const temp = `${name}.tmp-${randomBytes(8).toString("hex")}`;
      temps.set(key, [root, temp]);
      return temp;
    };
    const renameTemp = async (key: string, to: string) => {
      const [root, temp] = temps.get(key) as [ConfigRoot, string];
      await files.rename(root, temp, to);
      temps.delete(key);
    };
    let renamed = false;
    try {
      if (recovery !== "drop") await files.prepareRecovery();
      await removeLeftovers(from, folder, [baseOf(path)]);
      await removeLeftovers("recovery", "", [names.copy, names.record]);
      const fileTemp = tempOf("file", from, path);
      if (!("stat" in current)) await writeNew(from, fileTemp, bytes ?? NO_BYTES, current.mode);
      else if (bytes !== undefined) {
        await writeNew(from, fileTemp, bytes, current.stat.mode & 0o777, {
          file: path,
          stat: current.stat,
        });
      }
      if (recovery !== "drop") {
        await writeNew("recovery", tempOf("copy", "recovery", names.copy), recovery.copy, 0o600);
        await writeNew(
          "recovery",
          tempOf("record", "recovery", names.record),
          recovery.record,
          0o600,
        );
      }
      if ("stat" in current) {
        const latest = await files.lstat(from, path);
        const { dev, ino, size, ctimeMs } = current.stat;
        if (
          latest === undefined ||
          latest.dev !== dev ||
          latest.ino !== ino ||
          latest.size !== size ||
          latest.ctimeMs !== ctimeMs
        ) {
          throw new Refused("changed-during-write");
        }
        if (bytes !== undefined) await renameTemp("file", path);
        else {
          await files.rename(from, path, fileTemp);
          await checkMoved(from, path, fileTemp, current).catch((error: unknown) => {
            // Only here is the game's file still under its other name, which is not for removing.
            if (error instanceof Refused && error.code === "write-failed") temps.delete("file");
            throw error;
          });
        }
      } else {
        await files.link(from, fileTemp, path).catch((error: unknown) => {
          throw errorCode(error) === "EEXIST" ? new Refused("stale-revision") : error;
        });
      }
      renamed = true;
      if (temps.has("file")) {
        await files.remove(from, fileTemp);
        temps.delete("file");
      }
      await files.syncFolder(from, folder);
      if (recovery === "drop") {
        await files.remove("recovery", names.record);
        await files.remove("recovery", names.copy);
      } else {
        await renameTemp("copy", names.copy);
        await renameTemp("record", names.record);
      }
      await files.syncFolder("recovery", "");
    } catch (error) {
      for (const [root, temp] of temps.values()) await files.remove(root, temp).catch(() => {});
      if (renamed) throw new Refused("write-failed", undefined, AFTER_RENAME);
      if (error instanceof Refused || errorCode(error) === "path-escape") throw refusalOf(error);
      throw new Refused("write-failed");
    }
    if (bytes === undefined) return;
    // Read back: a game that wrote the file right after the rename keeps its bytes.
    const back = await readFile(from, path, "changed-after-write").catch(() => undefined);
    if (back === undefined || !sameBytes(back.bytes, bytes))
      throw new Refused("changed-after-write");
  }

  function parseDoc(adapter: GameConfigAdapter<ParsedConfig>, bytes: Uint8Array): ParsedConfig {
    const doc = adapter.parse(bytes);
    if (isConfigRefusal(doc)) throw new Refused(doc.code, doc.line);
    return doc;
  }

  /** The adapter's reads of `doc`; without one, the file is missing and so is every field. */
  const readsOf = (
    adapter: GameConfigAdapter<ParsedConfig>,
    doc: ParsedConfig | undefined,
    fields: readonly GameConfigField[],
  ): FieldRead[] =>
    doc === undefined
      ? fields.map(({ pointer }) => ({ pointer, state: "missing" }))
      : adapter.read(doc, fields);

  async function read(
    entry: GameConfigEntry,
    adapter: GameConfigAdapter<ParsedConfig>,
    pointers: readonly string[] | undefined,
    requestId: string | undefined,
    state: GameConfigState,
  ): Promise<GameConfigReadReply> {
    if (pointers === undefined && entry.fields.length > MAX_REQUEST_FIELDS) {
      throw new Refused("too-many-fields");
    }
    const asked = (pointers ?? entry.fields.map((field) => field.pointer)).map((pointer) => {
      const field = entry.fields.find((granted) => granted.pointer === pointer);
      if (field === undefined) throw new Refused("not-granted");
      return field;
    });
    const current = await currentOf(entry, adapter);
    const doc = "stat" in current ? parseDoc(adapter, current.bytes) : undefined;
    const reads = readsOf(adapter, doc, asked);
    const fields = asked.map((field): GameConfigReadField => {
      const checked = checkRead(field, readOf(reads, field.pointer), checks);
      const { pointer, type, access } = field;
      return checked.state === "set"
        ? { pointer, type, access, state: "set", value: checked.value }
        : { pointer, type, access, state: checked.state };
    });
    return {
      ok: true,
      requestId,
      op: "read",
      file: entry.path,
      ...rootNote(rootOf(entry)),
      format: entry.format,
      adapter: `${adapter.id}@${adapter.version}`,
      revision: "stat" in current ? revisionOf(current.bytes) : noFile,
      requireStopped: entry.requireStopped === true,
      running: state.running,
      ...(doc === undefined ? { fileMissing: true } : {}),
      ...(doc !== undefined && adapter.runsOtherFiles?.(doc) === true
        ? { runsOtherFiles: true }
        : {}),
      fields,
    };
  }

  /** Refuses a change while another runs or while a `requireStopped` file's game runs. */
  function startChange(entry: GameConfigEntry, state: GameConfigState): void {
    if (changing) throw new Refused("busy");
    if (entry.requireStopped === true && state.running) throw new Refused("game-running");
    changing = true;
  }

  async function patch(
    entry: GameConfigEntry,
    adapter: GameConfigAdapter<ParsedConfig>,
    request: { revision: string; set: ReadonlyMap<string, unknown> },
    requestId: string | undefined,
    state: GameConfigState,
  ): Promise<GameConfigChangeReply> {
    const fieldOf = (pointer: string) => entry.fields.find((field) => field.pointer === pointer);
    for (const [pointer, value] of request.set) {
      const field = fieldOf(pointer);
      if (field === undefined) throw new Refused("not-granted");
      if (field.access !== "read-write") throw new Refused("read-only");
      const problem =
        typeof value === "string" && isIni(entry) && INI_NOT_WRITABLE.test(value)
          ? "invalid-value"
          : checkNewValue(field, value, checks);
      if (problem !== undefined) throw new Refused(problem);
    }
    startChange(entry, state);
    try {
      const current = await currentOf(entry, adapter);
      const before = "stat" in current ? current.bytes : undefined;
      const revision = before === undefined ? noFile : revisionOf(before);
      if (revision !== request.revision) throw new Refused("stale-revision");
      const doc = before === undefined ? undefined : parseDoc(adapter, before);
      const reads = readsOf(adapter, doc, entry.fields);
      const changes = new Map<string, FieldValue>();
      for (const [pointer, value] of request.set) {
        const read = readOf(reads, pointer);
        const checked = checkRead(fieldOf(pointer) as GameConfigField, read, checks);
        if (checked.state === "sensitive" || checked.state === "ambiguous") {
          throw new Refused(checked.state);
        }
        if (read.state !== "set" || read.value !== value) changes.set(pointer, value as FieldValue);
      }
      const changed = [...changes.keys()];
      if (changed.length === 0) {
        return {
          ok: true,
          requestId,
          op: "patch",
          revision: request.revision,
          changed,
          restartRequired: false,
        };
      }
      const next =
        doc === undefined
          ? adapter.create?.(changes, entry.fields)
          : adapter.patch(doc, changes, entry.fields);
      if (next === undefined) throw new Refused("missing-file");
      if (isConfigRefusal(next)) throw new Refused(next.code, next.line);
      const record = {
        version: 1,
        file: entry.path,
        ...rootNote(rootOf(entry)),
        ...(before === undefined ? { created: true } : {}),
        oldSha256: sha256(before ?? NO_BYTES),
        newSha256: sha256(next),
        time: now().toISOString(),
        requestId,
        changed,
      };
      const recordBytes = new TextEncoder().encode(`${JSON.stringify(record)}\n`);
      await replace({ root: rootOf(entry), path: entry.path }, current, next, {
        copy: before ?? NO_BYTES,
        record: recordBytes,
      });
      return {
        ok: true,
        requestId,
        op: "patch",
        revision: revisionOf(next),
        changed,
        restartRequired: state.running,
      };
    } finally {
      changing = false;
    }
  }

  /** The recovery record of `entry`, or `no-recovery` when it isn't one the agent wrote for it. */
  function parseRecord(
    bytes: Uint8Array,
    entry: GameConfigEntry,
  ): { created: boolean; oldSha256: string; newSha256: string } {
    let record: unknown;
    try {
      record = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Refused("no-recovery");
    }
    if (
      !isRecord(record) ||
      record.file !== entry.path ||
      record.root !== rootNote(rootOf(entry)).root ||
      typeof record.oldSha256 !== "string" ||
      !SHA256.test(record.oldSha256) ||
      typeof record.newSha256 !== "string" ||
      !SHA256.test(record.newSha256)
    ) {
      throw new Refused("no-recovery");
    }
    const { oldSha256, newSha256 } = record;
    return { created: record.created === true, oldSha256, newSha256 };
  }

  async function rollback(
    entry: GameConfigEntry,
    adapter: GameConfigAdapter<ParsedConfig>,
    request: { revision: string },
    requestId: string | undefined,
    state: GameConfigState,
    audit: { pointers?: readonly string[] },
  ): Promise<GameConfigChangeReply> {
    startChange(entry, state);
    try {
      const current = await readFile(rootOf(entry), entry.path, "missing-file");
      if (revisionOf(current.bytes) !== request.revision) throw new Refused("stale-revision");
      const names = recoveryNames(rootOf(entry), entry.path);
      const record = parseRecord(
        (await readFile("recovery", names.record, "no-recovery")).bytes,
        entry,
      );
      // Only while the file is still exactly what the agent wrote, and the copy what it kept.
      if (sha256(current.bytes) !== record.newSha256) throw new Refused("no-recovery");
      const copy = await readFile("recovery", names.copy, "no-recovery");
      if (sha256(copy.bytes) !== record.oldSha256) throw new Refused("no-recovery");
      const restored = record.created ? undefined : adapter.parse(copy.bytes);
      if (restored !== undefined && isConfigRefusal(restored)) throw new Refused("no-recovery");
      const before = adapter.read(parseDoc(adapter, current.bytes), entry.fields);
      const after = readsOf(adapter, restored, entry.fields);
      const changed = entry.fields
        .map((field) => field.pointer)
        .filter(
          (pointer) =>
            JSON.stringify(readOf(before, pointer)) !== JSON.stringify(readOf(after, pointer)),
        );
      audit.pointers = changed;
      const back = record.created ? undefined : copy.bytes;
      await replace({ root: rootOf(entry), path: entry.path }, current, back, "drop");
      return {
        ok: true,
        requestId,
        op: "rollback",
        revision: back === undefined ? noFile : revisionOf(back),
        changed,
        restartRequired: state.running && changed.length > 0,
      };
    } finally {
      changing = false;
    }
  }

  return {
    async handle(raw, state) {
      const { requestId, op } = headOf(raw);
      const audit: {
        file?: string;
        root?: "home";
        adapter?: string;
        pointers?: readonly string[];
      } = {};
      const base = { requestId, action: "config-edit" as const, op };
      try {
        const request = parseRequest(raw);
        if (request.op === "patch") audit.pointers = [...request.set.keys()];
        else if (request.op === "read") audit.pointers = request.pointers;
        const entry = entries.find(
          (candidate) => candidate.path === request.file && rootOf(candidate) === request.root,
        );
        if (entry === undefined) {
          if (audit.pointers !== undefined) audit.pointers = [];
          throw new Refused("not-granted");
        }
        audit.file = entry.path;
        Object.assign(audit, rootNote(request.root));
        checkEntryPath(entry);
        if (audit.pointers !== undefined) {
          audit.pointers = audit.pointers.filter((pointer) =>
            entry.fields.some((field) => field.pointer === pointer),
          );
        }
        const adapter = ADAPTERS[entry.format];
        if (adapter === undefined) throw new Refused("unsupported-format");
        audit.adapter = `${adapter.id}@${adapter.version}`;
        let reply: GameConfigReadReply | GameConfigChangeReply;
        if (request.op === "read")
          reply = await read(entry, adapter, request.pointers, requestId, state);
        else if (request.op === "patch")
          reply = await patch(entry, adapter, request, requestId, state);
        else reply = await rollback(entry, adapter, request, requestId, state, audit);
        const restartRequired = reply.op === "read" ? undefined : reply.restartRequired;
        return { reply, audit: { ...base, ...audit, outcome: "ok", restartRequired } };
      } catch (error) {
        const refusal = refusalOf(error);
        const reply: GameConfigErrorReply = {
          ok: false,
          requestId,
          op,
          code: refusal.code,
          error: refusal.detail ?? MESSAGES[refusal.code],
          line: refusal.line,
        };
        return { reply, audit: { ...base, ...audit, outcome: "refused", code: refusal.code } };
      }
    },
  };
}

/** Runs `use` on an open handle and closes it, keeping the first error. */
async function closing<T>(handle: ConfigFileHandle, use: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await use();
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  await handle.close();
  return result;
}
