import {
  GAME_CONFIG_FORMAT_EXTENSIONS,
  GAME_CONFIG_FORMATS,
  GAME_CONFIG_LIMITS,
  gameConfigTakesBooleanText,
} from "@opscrew/plan-schema";
import { GAME_BACKUP_PIN, GAME_CONFIG_EDIT_CHECKS, GAME_CONFIG_PATCH } from "./game-agent-script";
import { LINUXGSM_RCON_DATA } from "./native-game-rcon";

/** A key must name exactly one plain assignment, never a comment, section or escape. */
export const NATIVE_CONFIG_KEY = /^[A-Za-z0-9_.-]{1,128}$/;

/** The game user's recovery folder for typed edits, beside `serverfiles` (spec FR-8934). */
export const NATIVE_CONFIG_RECOVERY_DIR = ".opscrew-config-recovery";

/** Each format's extensions, and the formats whose booleans take no spellings: plan-schema's. */
const TYPED_FORMATS = `
const CONFIG_FORMATS = ${JSON.stringify(GAME_CONFIG_FORMAT_EXTENSIONS)};
const OWN_BOOLEANS = ${JSON.stringify(GAME_CONFIG_FORMATS.filter((format) => !gameConfigTakesBooleanText(format)))};`;

/**
 * Checks of a typed `writableConfigs` entry and its fields, the same limits as plan-schema's
 * (spec FR-8901 to FR-8904). Only in typed mode.
 */
const TYPED_BOUNDS = String.raw`${TYPED_FORMATS}
const CONFIG_POINTER = /^(?:\/[\x20\x21\x23-\x5b\x5d-\x7e]*){1,8}$/;
const CONFIG_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cs}/u;
const typedEntry = (cfg) => Object.hasOwn(cfg, "fields");
const configRoot = (cfg) => cfg.root ?? "data";
// Where a typed entry's path may lead: in the game user's home folder, only to a game's settings.
const typedPath = (cfg) => configRoot(cfg) === "home"
  ? typeof cfg.path === "string" && globalThis.OpsCrewGameConfig.isHomeConfigPath(cfg.path)
  : relative(cfg.path) && !NOT_GAME_FILE.test(cfg.path);

function validTypedField(f, format) {
  const int = (n) => Number.isSafeInteger(n);
  const finite = (n) => typeof n === "number" && Number.isFinite(n);
  const text = (t, max) => typeof t === "string" && t.length >= 1 && t.length <= max && !CONFIG_TEXT.test(t);
  if (!f || typeof f !== "object" || typeof f.pointer !== "string" || f.pointer.length > 256 ||
      !CONFIG_POINTER.test(f.pointer) || (f.access !== "read" && f.access !== "read-write")) return false;
  if (f.type === "string") {
    return int(f.maxLength) && f.maxLength >= 1 && f.maxLength <= 256 && (f.enum === undefined ||
      (Array.isArray(f.enum) && f.enum.length >= 1 && f.enum.length <= 32 && f.enum.every((v) => text(v, 64))));
  }
  if (f.type === "integer") return int(f.min) && int(f.max) && f.min <= f.max;
  if (f.type === "number") return finite(f.min) && finite(f.max) && f.min <= f.max;
  return f.type === "boolean" && (f.text === undefined || (!OWN_BOOLEANS.includes(format) &&
    Array.isArray(f.text) && f.text.length === 2 &&
    f.text[0] !== f.text[1] && f.text.every((t) => typeof t === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(t))));
}

// The manifest spells out every field's access (plan-schema's parsed output): none is assumed.
function validTypedConfig(cfg) {
  return Object.keys(cfg).every((key) => ["path", "root", "format", "fields", "requireStopped"].includes(key)) &&
    ["data", "home"].includes(configRoot(cfg)) &&
    Object.hasOwn(CONFIG_FORMATS, cfg.format) &&
    CONFIG_FORMATS[cfg.format].some((extension) => cfg.path.toLowerCase().endsWith(extension)) &&
    (cfg.requireStopped === undefined || typeof cfg.requireStopped === "boolean") &&
    Array.isArray(cfg.fields) && cfg.fields.length >= 1 && cfg.fields.length <= ${GAME_CONFIG_LIMITS.fieldsPerFile} &&
    cfg.fields.every((f) => validTypedField(f, cfg.format)) && new Set(cfg.fields.map((f) => f.pointer)).size === cfg.fields.length;
}
`;

/** At most 8 typed files, each file granted once (spec FR-8908). */
const TYPED_LIMITS = String.raw`    requireSafe(b.writableConfigs.filter(typedEntry).length <= 8 &&
      new Set(b.writableConfigs.map((cfg) => configRoot(cfg) + ":" + cfg.path)).size === b.writableConfigs.length);
`;

/**
 * The game user's side of a typed request (spec FR-8934): it loads the root-owned bounds again,
 * runs the edit core under `serverfiles`, or for `root: home` files in the home folder (FR-8965),
 * and keeps the recovery copy where no grant reaches. The agent sends the revision key on standard
 * input; the helper never sees the agent's token.
 */
const TYPED_DATA = String.raw`
async function editTyped(data, b, input) {
  requireSafe(Object.keys(input).sort().join() === "action,request,revisionKey,running" &&
    /^[0-9a-f]{64}$/.test(input.revisionKey) && typeof input.running === "boolean" &&
    input.request !== null && typeof input.request === "object" && !Array.isArray(input.request));
  const { createGameConfigEditor, nodeConfigFiles } = globalThis.OpsCrewGameConfig;
  const editor = createGameConfigEditor({
    entries: b.writableConfigs.filter(typedEntry),
    files: nodeConfigFiles({
      dataRoot: data,
      homeRoot: path.dirname(data),
      recoveryRoot: path.join(path.dirname(data), ${JSON.stringify(NATIVE_CONFIG_RECOVERY_DIR)}),
    }),
    revisionKey: Buffer.from(input.revisionKey, "hex"),
    checks: { knownSecrets: [], redact: (text) => redact(text) },
  });
  try {
    const { reply, audit } = await editor.handle(input.request, { running: input.running });
    return { reply, adapter: audit.adapter };
  } catch {
    // A fault that is neither a refusal nor a write failure: the agent replies and audits it.
    return { reply: { ok: false, error: "The game config edit failed." } };
  }
}
`;

const REPLACE_DATA = `// Replaces the file readData read whole, as its owner and with its mode, unless it has changed.
function replaceData({ target, st }, bytes) {
  const temp = target + ".tmp-" + randomBytes(8).toString("hex");
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      const owner = fs.fstatSync(fd);
      requireSafe(owner.uid === st.uid && owner.gid === st.gid);
      fs.writeFileSync(fd, bytes);
      fs.fchmodSync(fd, st.mode & 0o777);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const latest = fs.lstatSync(target);
    requireSafe(latest.ino === st.ino && latest.dev === st.dev && latest.ctimeMs === st.ctimeMs);
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
`;

/**
 * RCON's settings in a dialect's own config file (feature 091, spec FR-9113): the agent sends only
 * the password, on standard input, and when the running game started; the file, the fields, the
 * port and the permission come from the root-owned bounds and the dialect table in the fragment.
 * The marker beside `serverfiles` says when OpsCrew last changed the file, so a later agent still
 * knows that the running game hasn't read it, and only a config OpsCrew wrote to is ever turned off.
 */
function rconData(configDialect?: string): string {
  return `
const RCON_ADDRESS = "127.0.0.1";
const RCON_PASSWORD = /^[A-Za-z0-9]{24,128}$/;
const RCON_MARKER = ".opscrew-rcon";
const RCON_CONFIG_DIALECT = ${JSON.stringify(configDialect ?? null)};

function rconConfigFile(dialect) {
  return Object.hasOwn(GAME_CONTROLS.dialects, dialect)
    ? GAME_CONTROLS.dialects[dialect].configFile
    : undefined;
}

${REPLACE_DATA}
// Answers { changed } alone: whether the game that runs still has RCON's settings from before.
function syncRcon(data, b, input) {
  const { rcon } = b;
  const keys = Object.keys(input).sort().join();
  requireSafe(Number.isSafeInteger(input.startedAt) && input.startedAt >= 0);
  const marker = path.join(path.dirname(data), RCON_MARKER);
  const marked = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (rcon === undefined) {
    requireSafe(keys === "action,startedAt");
    if (!marked) return { changed: false };
    const dialect = RCON_CONFIG_DIALECT;
    const configFile = typeof dialect === "string" ? rconConfigFile(dialect) : undefined;
    requireSafe(typeof configFile === "string");
    const file = readData(data, configFile);
    const off = GAME_CONTROLS.setDialectRconConfig(dialect, file.bytes, "off");
    requireSafe(off);
    if (off.changed) replaceData(file, off.bytes);
    fs.rmSync(marker);
    return { changed: off.changed };
  }
  const configFile = rconConfigFile(rcon.dialect);
  requireSafe(keys === "action,password,startedAt" && typeof configFile === "string" &&
    rcon.configFile === configFile &&
    typeof input.password === "string" && RCON_PASSWORD.test(input.password));
  const file = readData(data, configFile);
  const next = GAME_CONTROLS.setDialectRconConfig(rcon.dialect, file.bytes, {
    address: RCON_ADDRESS, port: rcon.port, password: input.password, permission: rcon.permission,
  });
  requireSafe(next);
  if (next.changed || !marked) writeAtomic(marker, "", 0o600);
  if (next.changed) replaceData(file, next.bytes);
  return { changed: next.changed || (marked !== undefined && input.startedAt > 0 && marked.mtimeMs >= input.startedAt) };
}
`;
}

/**
 * Shared by the outbound agent (request validation only) and its fixed game-user
 * helpers. Only --data accepts input. Neither update stage accepts a request, so the agent pins a
 * game-update's backup through --data once the update is over (feature 101). With `typed`
 * (bounds with a typed entry, plan.md D8) it also checks typed entries and runs typed requests;
 * without it, the text has none of that. With `controls` (feature 091's version 3 bounds) --data
 * also takes the one `rcon-config` operation: Arma Reforger's, or with `linuxGsmRcon` (#600) that of a
 * game of plan-schema's `LINUXGSM_RCON_GAMES`.
 */
export function renderNativeGameData(
  typed: boolean,
  controls = false,
  linuxGsmRcon = false,
  configDialect?: string,
): string {
  return String.raw`
const CONFIG_KEY = ${NATIVE_CONFIG_KEY};
const BACKUP_ID = /^world-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{12}$/;
const BUILD_ID = /^sha256:[0-9a-f]{64}$/;
${GAME_CONFIG_EDIT_CHECKS.slice(1)}
${GAME_BACKUP_PIN.slice(1)}

function requireSafe(ok) {
  if (!ok) throw new Error("Invalid game data or action bounds.");
}

// All relative names come from the root-owned, digest-checked, schema-validated manifest.
function relative(name) {
  return typeof name === "string" && !/^opscrew(?:\/|$)/i.test(name) &&
    name.split("/").every((part) => /^[A-Za-z0-9._-]+$/.test(part) &&
      !/^(?:\.|\.\.|\.ssh|\.git|secrets|\.netrc|authorized_keys)$/i.test(part) &&
      !/^(?:\.env|secrets|id_rsa|id_ed25519|id_ecdsa)(?:\.|$)|\.(?:env|pem|key|p12|pfx|jks)$/i.test(part));
}

function validateDataBounds(b) {
  const actions = b.allowedActions;
  if (actions.includes("config-edit")) {
    requireSafe(Array.isArray(b.writableConfigs) && b.writableConfigs.length &&
      b.writableConfigs.every((cfg) => ${typed ? "typedEntry(cfg) ? typedPath(cfg) && validTypedConfig(cfg) :\n        " : ""}relative(cfg.path) && !NOT_GAME_FILE.test(cfg.path) &&
        /\.(properties|ini|cfg|conf|txt)$/i.test(cfg.path) &&
        Array.isArray(cfg.allowedKeys) && cfg.allowedKeys.length &&
        cfg.allowedKeys.every((key) => typeof key === "string" && CONFIG_KEY.test(key))));
${typed ? TYPED_LIMITS : ""}  }
  const validSpace = (mb) => Number.isSafeInteger(mb) && mb >= 100;
  if (actions.includes("world-backup") || actions.includes("game-update")) {
    const limits = b.backupLimits;
    requireSafe(relative(b.worldDir) && relative(limits?.dir) && validSpace(limits.minFreeDiskMb) &&
      Number.isInteger(limits.maxCount) && limits.maxCount >= 1 && limits.maxCount <= 100);
  }
  if (actions.includes("game-update")) {
    const limits = b.updateLimits;
    requireSafe(limits?.requireBackupFirst === true && validSpace(limits.minFreeDiskMb) &&
      Number.isSafeInteger(limits.minIntervalSeconds) && limits.minIntervalSeconds >= 60 &&
      (limits.buildMarkerPath === undefined ||
        (relative(limits.buildMarkerPath) && !NOT_GAME_FILE.test(limits.buildMarkerPath))));
  }
}

function validEdit(b, request) {
  const allowed = b.writableConfigs?.find((cfg) => cfg.path === request.path${typed ? " && !typedEntry(cfg)" : ""});
  const values = request.updates;
  if (!allowed || !values || typeof values !== "object" || Array.isArray(values)) return false;
  const entries = Object.entries(values);
  return entries.length > 0 && entries.length <= 50 && entries.every(([key, value]) =>
    allowed.allowedKeys.includes(key) && validConfigValue(request.path, value));
}

function directory(root, name = "", create = false) {
  requireSafe(path.isAbsolute(root) && fs.realpathSync(root) === root && fs.lstatSync(root).isDirectory());
  let current = root;
  if (!name) return current;
  for (const part of name.split("/")) {
    current = path.join(current, part);
    if (create) {
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (err) { if (err.code !== "EEXIST") throw err; }
    }
    requireSafe(fs.lstatSync(current).isDirectory());
  }
  return current;
}

function readData(data, name) {
  const parent = directory(data, name.split("/").slice(0, -1).join("/"));
  const target = path.join(parent, path.basename(name));
  const fd = fs.openSync(target, fs.constants.O_RDONLY | noLinks);
  try {
    const st = fs.fstatSync(fd);
    requireSafe(st.isFile() && st.nlink === 1 && st.size <= 1048576);
    const bytes = Buffer.alloc(st.size + 1);
    requireSafe(fs.readSync(fd, bytes, 0, bytes.length, 0) === st.size);
    return { target, st, bytes: bytes.subarray(0, st.size) };
  } finally {
    fs.closeSync(fd);
  }
}

function editConfig(data, bounds, request) {
  requireSafe(validEdit(bounds, request));
  const { target, st, bytes } = readData(data, request.path);
  const current = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  // Appending or rewriting one line of a continued assignment could change a different key.
  requireSafe(!continuesLines(request.path, current));
  const updates = request.updates;
${GAME_CONFIG_PATCH.slice(1)}
  const temp = target + ".tmp-" + randomBytes(8).toString("hex");
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      const owner = fs.fstatSync(fd);
      requireSafe(owner.uid === st.uid && owner.gid === st.gid);
      fs.writeFileSync(fd, next.join("\n") + "\n");
      fs.fchmodSync(fd, st.mode & 0o777);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const latest = fs.lstatSync(target);
    requireSafe(latest.ino === st.ino && latest.dev === st.dev && latest.ctimeMs === st.ctimeMs);
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  return { ok: true };
}

// Never expose raw build markers. A game with no explicit marker gets a fingerprint
// of the installation's top-level file metadata, not a claim of a specific game version.
function buildId(data, marker) {
  const hash = createHash("sha256");
  if (marker) {
    const { bytes } = readData(data, marker);
    requireSafe(bytes.length > 0);
    hash.update(bytes);
  } else {
    const entries = fs.readdirSync(data).sort();
    requireSafe(entries.length > 0 && entries.length <= 4096);
    for (const name of entries) {
      const st = fs.lstatSync(path.join(data, name));
      hash.update(JSON.stringify([name, st.size, st.mtimeMs]));
    }
  }
  return "sha256:" + hash.digest("hex");
}

// Writes text to target whole: a new temp file beside it, synced, then renamed into place.
function writeAtomic(target, text, mode) {
  const temp = target + ".tmp-" + randomBytes(8).toString("hex");
  const fd = fs.openSync(temp, "wx", mode);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

// A copy in progress: .pending-<its helper's pid>-<mkdtemp's suffix>. Before 101 it had no pid.
const STAGING = /^\.pending-(?:([1-9]\d{0,9})-)?[A-Za-z0-9]{6}$/;
// A helper is killed after 15 minutes (its timeout), so an older folder's pid is another process's.
// So is one's from an hour ahead, left before the clock was set back.
const STAGING_MAX_MS = 3600000;
const BACKUP_RUNNING = "Another backup is still running. Try again when it has finished.";

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// One backup at a time, also after an agent restart during an update: two could remove each other's
// copies. Called once the caller's own staging folder is there, so of two that start together at
// least one sees the other. Removes what killed helpers left, never a link.
function claimBackup(root, own) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const match = STAGING.exec(entry.name);
    if (!match || entry.name === own || !entry.isDirectory()) continue;
    const folder = path.join(root, entry.name);
    const st = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!st) continue;
    if (Math.abs(Date.now() - st.mtimeMs) <= STAGING_MAX_MS) {
      if (!match[1]) continue;
      if (running(Number(match[1]))) throw new Error(BACKUP_RUNNING);
    }
    try {
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      // Not removable: no reason to fail this backup.
    }
  }
}

// The new backup's id and, with pinSeconds, its pin. An earlier pin goes only once it is complete.
function backup(data, backups, b, updating, pinSeconds) {
  const limits = b.backupLimits;
  const world = directory(data, b.worldDir);
  requireSafe(path.dirname(data) === path.dirname(backups) && data !== backups);
  const root = directory(backups, limits.dir, true);
  const reserve = Math.max(limits.minFreeDiskMb, updating ? b.updateLimits.minFreeDiskMb : 0) * 1048576;
  const space = (dir, required = 0) => {
    const st = fs.statfsSync(dir);
    requireSafe(st.bavail * st.bsize >= reserve + required);
  };
  const backupId = "world-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(6).toString("hex");
  const staging = fs.mkdtempSync(path.join(root, ".pending-" + process.pid + "-"));
  const copy = path.join(staging, "world");
  let files = 0;
  try {
    claimBackup(root, path.basename(staging));
    space(data);
    space(root);
    fs.cpSync(world, copy, {
      recursive: true, force: false, errorOnExist: true,
      filter(source) {
        const st = fs.lstatSync(source);
        requireSafe(st.isDirectory() || (st.isFile() && st.nlink === 1));
        if (st.isFile()) { space(root, st.size); files++; }
        return true;
      },
    });
    requireSafe(files > 0);
    space(data);
    space(root);
    fs.renameSync(copy, path.join(root, backupId));
    // Never prune an old copy until a complete replacement is in place.
    for (const id of backupsToPrune(root, backupId, limits.maxCount, Date.now())) {
      fs.rmSync(path.join(root, id), { recursive: true });
    }
    return { backupId, ...(pinSeconds === undefined ? {} : setPin(root, backupId, pinSeconds, Date.now())) };
  } finally {
    // Only after pruning and pinning: until then it keeps other backups out.
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// world-backup with its pin options, and the pin of the backup a game-update has just taken.
function backupRequest(data, backups, b, input) {
  const { action, pinSeconds, releasePin } = input;
  requireSafe(pinRefusal(b, action, input) === undefined);
  const root = () => directory(backups, b.backupLimits.dir, true);
  if (action === "game-update") {
    const { backupId } = input;
    requireSafe(pinSeconds !== undefined && typeof backupId === "string" && BACKUP_ID.test(backupId));
    const dir = root();
    requireSafe(fs.lstatSync(path.join(dir, backupId)).isDirectory());
    return { ok: true, backupId, ...setPin(dir, backupId, pinSeconds, Date.now()) };
  }
  requireSafe(action === "world-backup");
  if (releasePin !== undefined) return { ok: true, released: dropPin(root(), releasePin, Date.now()) };
  try {
    return { ok: true, ...backup(data, backups, b, false, pinSeconds) };
  } catch (err) {
    // The one failure the agent passes on.
    if (err.message === BACKUP_RUNNING) return { ok: false, error: BACKUP_RUNNING };
    throw err;
  }
}

function runData(env, b, mode, input) {
  validateDataBounds(b);
  const data = directory(env.OPSCREW_GAME_DATA_ROOT);
  const backups = env.OPSCREW_GAME_BACKUPS_ROOT;
  if (mode === "--data") {
${controls ? '    if (input.action === "rcon-config") return syncRcon(data, b, input);\n' : ""}${controls && linuxGsmRcon ? '    if (input.action === "rcon-banlist") return readBanList(data, b, input);\n' : ""}    requireSafe(b.allowedActions.includes(input.action));
${typed ? '    if (input.action === "config-edit" && Object.hasOwn(input, "request")) return editTyped(data, b, input);\n' : ""}    if (input.action === "config-edit") return editConfig(data, b, input);
    return backupRequest(data, backups, b, input);
  }
  requireSafe(b.allowedActions.includes("game-update"));
  const build = buildId(data, b.updateLimits.buildMarkerPath);
  if (mode === "--build-after-update") return { ok: true, buildAfter: build };
  requireSafe(mode === "--backup-before-update");
  return { ok: true, ...backup(data, backups, b, true), buildBefore: build };
}

async function readRequest() {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    requireSafe(size <= MAX_BYTES);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
${typed ? TYPED_BOUNDS + TYPED_DATA : ""}${controls ? (linuxGsmRcon ? `\n${REPLACE_DATA}${LINUXGSM_RCON_DATA}` : rconData(configDialect)) : ""}`;
}
