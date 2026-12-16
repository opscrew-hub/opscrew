import { GAME_CONFIG_EDIT_CHECKS, GAME_CONFIG_PATCH } from "./game-agent-script";

/** A key must name exactly one plain assignment, never a comment, section or escape. */
export const NATIVE_CONFIG_KEY = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Shared by the outbound agent (request validation only) and its fixed game-user
 * helpers. Only --data accepts input. Neither update stage accepts a request.
 */
export const NATIVE_GAME_DATA = String.raw`
const CONFIG_KEY = ${NATIVE_CONFIG_KEY};
const BACKUP_ID = /^world-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{12}$/;
const BUILD_ID = /^sha256:[0-9a-f]{64}$/;
${GAME_CONFIG_EDIT_CHECKS.slice(1)}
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
      b.writableConfigs.every((cfg) => relative(cfg.path) && !LINUXGSM_OWN_CONFIG.test(cfg.path) &&
        /\.(properties|ini|cfg|conf|txt)$/i.test(cfg.path) &&
        Array.isArray(cfg.allowedKeys) && cfg.allowedKeys.length &&
        cfg.allowedKeys.every((key) => typeof key === "string" && CONFIG_KEY.test(key))));
  }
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
        (relative(limits.buildMarkerPath) && !LINUXGSM_OWN_CONFIG.test(limits.buildMarkerPath))));
  }
}

function validEdit(b, request) {
  const allowed = b.writableConfigs?.find((cfg) => cfg.path === request.path);
  const values = request.updates;
  if (!allowed || !values || typeof values !== "object" || Array.isArray(values)) return false;
  const entries = Object.entries(values);
  return entries.length > 0 && entries.length <= 50 && entries.every(([key, value]) =>
    allowed.allowedKeys.includes(key) && validConfigValue(value));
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
  requireSafe(!/\0|\\(?:\r?\n|$)|\r(?!\n)/.test(current));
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

function backup(data, backups, b, updating) {
  const limits = b.backupLimits;
  const world = directory(data, b.worldDir);
  requireSafe(path.dirname(data) === path.dirname(backups) && data !== backups);
  const root = directory(backups, limits.dir, true);
  const reserve = Math.max(limits.minFreeDiskMb, updating ? b.updateLimits.minFreeDiskMb : 0) * 1048576;
  const space = (dir, required = 0) => {
    const st = fs.statfsSync(dir);
    requireSafe(st.bavail * st.bsize >= reserve + required);
  };
  space(data);
  space(root);
  const backupId = "world-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(6).toString("hex");
  const staging = fs.mkdtempSync(path.join(root, ".pending-"));
  const copy = path.join(staging, "world");
  let files = 0;
  try {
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
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  // Never prune an old copy until a complete replacement is in place.
  const old = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== backupId && BACKUP_ID.test(entry.name))
    .map((entry) => entry.name).sort();
  for (const id of old.slice(0, Math.max(0, old.length - limits.maxCount + 1))) {
    fs.rmSync(path.join(root, id), { recursive: true });
  }
  return backupId;
}

function runData(env, b, mode, input) {
  validateDataBounds(b);
  const data = directory(env.OPSCREW_GAME_DATA_ROOT);
  const backups = env.OPSCREW_GAME_BACKUPS_ROOT;
  if (mode === "--data") {
    requireSafe(b.allowedActions.includes(input.action));
    if (input.action === "config-edit") return editConfig(data, b, input);
    requireSafe(input.action === "world-backup");
    return { ok: true, backupId: backup(data, backups, b, false) };
  }
  requireSafe(b.allowedActions.includes("game-update"));
  const build = buildId(data, b.updateLimits.buildMarkerPath);
  if (mode === "--build-after-update") return { ok: true, buildAfter: build };
  requireSafe(mode === "--backup-before-update");
  return { ok: true, backupId: backup(data, backups, b, true), buildBefore: build };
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
`;
