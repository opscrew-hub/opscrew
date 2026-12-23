import { type DeployPlan, type GameServerAction, gameServerAgentOf } from "@opscrew/plan-schema";
import { GAME_CONFIG_SCRIPT, GAME_QUERY_SCRIPT } from "@opscrew/server-agent";
import { GAME_CONFIG_CAPABILITY, GAME_QUERY_HELPERS, GAME_REDACTOR } from "./game-agent-script";
import { renderNativeGameData } from "./native-game-data";

/** Shared Bash ERE and JS regexp. Allow URI path characters and percent escapes,
 * but never credentials in the authority, a query string or a fragment. */
export const NATIVE_GAME_URL_PATTERN = String.raw`^wss://([a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(:[0-9]{1,5})?(/([a-zA-Z0-9_.!$&'()*+,~;=:@/-]|%[a-fA-F0-9]{2})*)?$`;

/** Only actions with an explicit target-enforced native backend. */
const NATIVE_GAME_ACTIONS: readonly GameServerAction[] = [
  "status",
  "start",
  "stop",
  "restart",
  "console-command",
  "console-stream",
  "config-edit",
  "world-backup",
  "game-update",
];

/**
 * Typed mode's module-level part (feature 089): the config fragment, given `require` first, and
 * the checks of a typed request and of what the game user's helper answers. Built only when typed
 * mode renders, so the fragment is read only then.
 */
function typedHeader(): string {
  return String.raw`
const require = createRequire(import.meta.url);
${GAME_CONFIG_SCRIPT}
const STALE_BOUNDS = "The game agent's approved bounds and its script come from different plans. Apply the newest plan, then the agent starts again.";
const CONFIG_HELLO = ${JSON.stringify(GAME_CONFIG_CAPABILITY)};
const CONFIG_REQUEST = ["requestId", "action", "op", "file", "revision", "set"];
const CONFIG_STATES = new Set(["set", "missing", "invalid", "ambiguous", "sensitive", "redacted"]);
const CONFIG_REVISION = /^r1\.[0-9a-f]{64}$/;
const CONFIG_CODES = new Set([
  "unsupported-format", "unsupported-content", "ambiguous", "not-granted", "read-only", "sensitive",
  "invalid-value", "stale-revision", "bad-request", "missing-file", "path-escape", "not-regular-file",
  "owner-mismatch", "too-large", "game-running", "busy", "changed-during-write", "changed-after-write",
  "write-failed", "no-recovery",
]);
const CONFIG_REFUSALS = {
  "bad-request": "The request isn't a typed config request: op must be read, patch or rollback with a file, a patch needs a revision and 1 to 50 fields in set, a rollback a revision, and path and updates belong to legacy requests. Fix the request, then send it again.",
  "not-granted": "The approved plan doesn't grant this file or field. Use a granted one, or grant it in the plan's writableConfigs and apply the plan.",
  "read-only": "The plan grants this field read-only. Change it by hand, or grant it read-write in a new plan.",
  "invalid-value": "A value doesn't fit its field: the wrong type, outside the limits the plan grants, or with a control character or a line break. Send a value within the field's limits.",
  sensitive: "The value holds a secret-shaped setting or a known secret, so the agent neither shows nor changes it. Change it by hand, or with a new plan.",
  busy: "Another change to the game's files is in progress. Try again when it ends.",
};
const CONFIG_FAILED = "The game config edit failed. Check the game's files and the server audit, then try again.";

// A value the field allows: its type and limits, and no control character or line break.
function fitsConfigField(f, value) {
  if (f.type === "string") {
    return typeof value === "string" && Buffer.byteLength(value) <= f.maxLength &&
      (f.enum === undefined || f.enum.includes(value)) && !CONFIG_TEXT.test(value);
  }
  if (f.type === "boolean") return typeof value === "boolean";
  return (f.type === "integer" ? Number.isSafeInteger(value) : typeof value === "number" && Number.isFinite(value)) &&
    value >= f.min && value <= f.max;
}
const holdsToken = (value, token) => typeof value === "string" && token.length >= 8 && value.includes(token);

// Only typed, validated fields of the helper's one line reach the reply and the audit. The
// types, access and limits come from the bounds, never from the helper.
function typedResult(cfg, request, running, response, token) {
  const op = request.op;
  let out;
  try {
    if (response.code === 0 && /^[^\n]+\n$/.test(response.stdout)) out = JSON.parse(response.stdout);
  } catch {}
  const reply = out?.reply;
  const adapter = typeof out?.adapter === "string" && new RegExp("^" + cfg.format + "@[1-9][0-9]{0,3}$").test(out.adapter)
    ? out.adapter : undefined;
  const base = adapter ? { adapter } : {};
  const failed = { reply: { ok: false, op, error: CONFIG_FAILED }, audit: { ...base, outcome: "failed" } };
  if (!reply || typeof reply !== "object") return failed;
  if (reply.ok === false) {
    if (!CONFIG_CODES.has(reply.code) || typeof reply.error !== "string" || !/^[ -~]{1,1024}$/.test(reply.error) ||
        (reply.line !== undefined && !(Number.isSafeInteger(reply.line) && reply.line > 0))) return failed;
    return {
      reply: { ok: false, op, code: reply.code, error: reply.error, ...(reply.line ? { line: reply.line } : {}) },
      audit: { ...base, outcome: "refused", code: reply.code },
    };
  }
  if (reply.ok !== true || reply.op !== op || !adapter || typeof reply.revision !== "string" ||
      !CONFIG_REVISION.test(reply.revision)) return failed;
  if (op === "read") {
    if (reply.file !== cfg.path || reply.format !== cfg.format || reply.adapter !== adapter ||
        !Array.isArray(reply.fields) || reply.fields.length !== cfg.fields.length) return failed;
    const fields = [];
    for (const [index, f] of cfg.fields.entries()) {
      const got = reply.fields[index];
      if (got?.pointer !== f.pointer || !CONFIG_STATES.has(got.state) ||
          (got.state === "set" && !fitsConfigField(f, got.value))) return failed;
      const state = got.state === "set" && holdsToken(got.value, token) ? "sensitive" : got.state;
      fields.push({ pointer: f.pointer, type: f.type, access: f.access, state, ...(state === "set" ? { value: got.value } : {}) });
    }
    return {
      reply: {
        ok: true, op, file: cfg.path, format: cfg.format, adapter, revision: reply.revision,
        requireStopped: cfg.requireStopped === true, running, fields,
      },
      audit: { ...base, outcome: "ok" },
    };
  }
  const changed = reply.changed;
  const allowed = op === "patch" ? Object.keys(request.set) : cfg.fields.map((f) => f.pointer);
  if (!Array.isArray(changed) || new Set(changed).size !== changed.length ||
      changed.some((pointer) => !allowed.includes(pointer))) return failed;
  const restartRequired = running && changed.length > 0;
  return {
    reply: { ok: true, op, revision: reply.revision, changed, restartRequired },
    audit: { ...base, ...(op === "rollback" ? { pointers: changed } : {}), outcome: "ok", restartRequired },
  };
}`;
}

/**
 * Typed mode's part of the agent (feature 089), inside `createAgent`: the revision key, the
 * unprivileged running state, and the typed route, which checks the request's shape and grant and
 * hands it to the game user's data helper. Patches and rollbacks are changes; reads are not.
 */
const TYPED_AGENT = String.raw`  const revisionKey = randomBytes(32).toString("hex");
  // Unprivileged, so no sudo rule is added. A oneshot unit may stay active with no game tasks;
  // a state it can't tell counts as running.
  async function gameRunning() {
    const state = await execute(SYSTEMCTL, ["is-active", unit], 4000);
    const text = state.stdout.trim();
    if (state.code !== 0 || text !== "active") return !(state.code === 3 && /^(inactive|failed)$/.test(text));
    const tasks = await execute(SYSTEMCTL, ["show", "--property=TasksCurrent", "--value", unit], 4000);
    return !(tasks.code === 0 && tasks.stdout.trim() === "0");
  }
  async function typedEdit(raw, token) {
    // Only the request's own keys go on: an envelope field never makes it a bad request.
    const request = {};
    for (const key of CONFIG_REQUEST) if (Object.hasOwn(raw, key)) request[key] = raw[key];
    const { op, file, revision, set } = request;
    const cfg = bounds.writableConfigs.find((c) => typedEntry(c) && c.path === file);
    const keys = op === "patch" && set && typeof set === "object" && !Array.isArray(set) ? Object.keys(set) : undefined;
    const entry = { requestId: request.requestId, action: "config-edit" };
    if (["read", "patch", "rollback"].includes(op)) entry.op = op;
    if (cfg) entry.file = cfg.path;
    if (cfg && keys) entry.pointers = keys.filter((pointer) => cfg.fields.some((f) => f.pointer === pointer));
    const done = (reply, extra) => {
      record({ ...entry, ...extra });
      return reply;
    };
    const refuse = (code) => done({ ok: false, ...(entry.op ? { op } : {}), code, error: CONFIG_REFUSALS[code] }, { outcome: "refused", code });
    if (!entry.op || Object.hasOwn(raw, "path") || Object.hasOwn(raw, "updates") || request.action !== "config-edit" ||
        typeof file !== "string" || !file || (op === "read") !== (revision === undefined) ||
        (revision !== undefined && typeof revision !== "string") || (op === "patch") !== (set !== undefined) ||
        (op === "patch" && (!keys || keys.length < 1 || keys.length > 50))) return refuse("bad-request");
    if (!cfg) return refuse("not-granted");
    for (const pointer of keys ?? []) {
      const field = cfg.fields.find((f) => f.pointer === pointer);
      if (!field) return refuse("not-granted");
      if (field.access !== "read-write") return refuse("read-only");
      if (!fitsConfigField(field, set[pointer])) return refuse("invalid-value");
      if (holdsToken(set[pointer], token)) return refuse("sensitive");
    }
    const changes = op !== "read";
    if (pending >= 4 || (changes && mutating)) return refuse("busy");
    if (changes) record({ ...entry, outcome: "requested" });
    pending++;
    if (changes) mutating = true;
    try {
      const running = await gameRunning();
      const helper = "/usr/local/libexec/opscrew-linuxgsm-data-" + app;
      // The revision key goes on standard input, never in an argument or the environment.
      const input = { action: "config-edit", revisionKey, running, request };
      const response = await execute(SUDO, ["-n", "-u", user, helper], 10000, JSON.stringify(input) + "\n");
      const result = typedResult(cfg, request, running, response, token);
      return done(result.reply, result.audit);
    } finally {
      pending--;
      if (changes) mutating = false;
    }
  }
`;

/** Query mode's import (feature 090): the UDP socket maker the agent hands the fragment. */
const QUERY_IMPORT = 'import dgram from "node:dgram";\n';

/**
 * Query mode's module-level part (feature 090): the game query fragment, the fixed loopback host
 * and the sample for `status` and the hello. Built only when query mode renders, so
 * `GAME_QUERY_SCRIPT` is read only then.
 */
function queryHeader(): string {
  return `
// Game query (feature 090): OpsCrew's A2S_INFO client, which sets only globalThis.OpsCrewGameQuery
// and reaches nothing but the UDP socket maker the agent hands it.
${GAME_QUERY_SCRIPT.replace(/\n$/, "")}
const GAME_QUERY = globalThis.OpsCrewGameQuery;
// The game's query port on this server's loopback address, from the agent's own process.
const QUERY_HOST = "127.0.0.1";

${GAME_QUERY_HELPERS}`;
}

/**
 * Query mode's `status` (feature 090), with a query in the bounds: after a status that worked, the
 * game's sample (`stopped` unless it runs, `unsupported` for a bad query). It can only add `query`,
 * and the audit records the sample's state alone.
 */
const QUERY_STATUS = `        if (bounds.query !== undefined && result.ok) {
          // Only a running game is queried. The sample never changes ok or status.
          result = { ...result, query: await gameQuerySample(bounds, result.status === "running") };
          entry.query = result.query.state;
        }
`;

/**
 * Host-plan payload, installed root-owned, never uploaded by a workflow. The Debian
 * node-ws package provides an authenticated WebSocket upgrade on supported hosts.
 * Bind requests to the approved manifest each time, including after token rotation.
 *
 * Typed mode (plan.md D8) renders only when `plan` grants a typed `writableConfigs` entry: the
 * config fragment, the typed route, the hello's `config` and the unprivileged running state, with
 * bounds of schema version 2. Without one, the script has none of that and loads only version 1
 * bounds.
 *
 * Query mode (feature 090) renders only when `plan` has `gameServer.agent.query`: the query
 * fragment and `node:dgram`, and with a query in its bounds, `query` in a working `status` reply
 * (one A2S_INFO exchange with `127.0.0.1` on the bounds' port alone, for a running game, reused for
 * 10 seconds) and in the hello. It works with either bounds version, adds no sudo rule, and never
 * changes `ok` or `status`. Without a query, the script has none of that.
 *
 * A working `status` reply carries the agent's clock (`at`) and, while the game runs, its process's
 * start (`startedAt`, feature 101), read as the agent's own user and left out when unknown. An
 * `exited` game whose unit is still up has `endedByItself: true`.
 */
export function renderNativeGameAgentScript(plan?: DeployPlan): string {
  const agent = plan === undefined ? undefined : gameServerAgentOf(plan);
  const typed = (agent?.writableConfigs ?? []).some((entry) => "fields" in entry);
  const query = agent?.query !== undefined;
  return String.raw`// Generated by OpsCrew (ADR 0043). Runs unprivileged under systemd.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
${query ? QUERY_IMPORT : ""}import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ACTIONS = new Set(${JSON.stringify(NATIVE_GAME_ACTIONS)});
const ENDPOINT = new RegExp(${JSON.stringify(NATIVE_GAME_URL_PATTERN)});
const MAX_BYTES = 65536;
const SYSTEMCTL = "/usr/bin/systemctl";
const SUDO = "/usr/bin/sudo";
const noLinks = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
${typed ? typedHeader() : ""}${query ? queryHeader() : ""}${renderNativeGameData(typed)}

function read(file, credentials) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noLinks);
  try {
    const st = fs.fstatSync(fd);
    const owner = credentials ? process.getuid() : 0;
    if (!st.isFile() || st.uid !== owner || st.nlink !== 1 ||
        (credentials ? (st.mode & 0o777) !== 0o600 : (st.mode & 0o022) !== 0) ||
        st.size > MAX_BYTES) throw new Error("Unsafe agent file.");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (size !== st.size) throw new Error("Incomplete agent file.");
    return buffer.toString("utf8", 0, size);
  } finally {
    fs.closeSync(fd);
  }
}

function audit(file, entry) {
  const fd = fs.openSync(file, noLinks | fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || (st.mode & 0o027) !== 0) {
      throw new Error("Unsafe audit file.");
    }
    fs.writeFileSync(fd, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  } finally {
    fs.closeSync(fd);
  }
}

// No shell, inherited credentials, helper arguments from the request, or stderr in replies.
function execute(file, args, timeout, input = "") {
  return new Promise((resolve) => {
    const child = execFile(file, args, {
      timeout, maxBuffer: MAX_BYTES, encoding: "utf8",
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C", SYSTEMD_PAGER: "cat" },
    }, (error, stdout) => resolve({ code: error ? error.code : 0, stdout }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const SECRET_PATTERNS = [
  /()opscrew_game_agent_[\w-]+/g,
  /()-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
  /(\bBearer\s+)\S+/gi,
  /((?:password|pass|pw|pwd|secret|token|key|auth|credential|webhook|dsn|cookie|session|salt)[\w.-]*["']?\s*[:=]\s*)[^\r\n]*/gi,
];
function redact(value, token) {
  const secretValues = token ? [token] : [];
${GAME_REDACTOR.slice(1)}
  return redactValue(value);
}

function loadBounds(env, read) {
  const app = env.OPSCREW_GAME_APP;
  const user = env.OPSCREW_GAME_USER;
  const unit = "opscrew-gamesrv-" + app + ".service";
  const hash = env.OPSCREW_GAME_BOUNDS_SHA256;
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(app || "") || !/^gamesrv-[a-z0-9-]{1,24}$/.test(user || "")) {
    throw new Error("Invalid agent identity.");
  }
  const text = read(env.OPSCREW_GAME_BOUNDS_FILE, false);
  if (createHash("sha256").update(text).digest("hex") !== hash) throw new Error("Bounds changed.");
  const b = JSON.parse(text);
${typed ? "  if (b.schemaVersion !== 2) throw new Error(STALE_BOUNDS);\n" : ""}  if (b.schemaVersion !== ${typed ? 2 : 1} || b.app !== app || b.service !== unit || b.console !== "linuxgsm" ||
      typeof b.environment !== "string" || !b.environment || !Array.isArray(b.allowedActions) ||
      !b.allowedActions.length || b.allowedActions.some((a) => !ACTIONS.has(a))) {
    throw new Error("Invalid approved actions.");
  }
  validateDataBounds(b);
  return b;
}

const PIN_END = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

// Only report typed, validated fields. Never forward raw game-user process output.
function dataResult(action, response, entry, { pinSeconds, releasePin } = {}) {
  const lines = response.stdout.trim().split("\n");
  const parse = (line) => {
    try { return JSON.parse(line); } catch { return undefined; }
  };
  const before = parse(lines[0]);
  const after = parse(lines[1]);
  const update = action === "game-update";
  if (action === "world-backup" && before?.ok === false && before.error === BACKUP_RUNNING) {
    entry.reason = BACKUP_RUNNING;
    return { ok: false, error: BACKUP_RUNNING };
  }
  const metadata = {};
  if (before?.ok === true) {
    if (typeof before.backupId === "string" && BACKUP_ID.test(before.backupId)) metadata.backupId = before.backupId;
    if (pinSeconds !== undefined) {
      if (typeof before.pinnedUntil === "string" && PIN_END.test(before.pinnedUntil)) metadata.pinnedUntil = before.pinnedUntil;
      if (typeof before.replacedPin === "string" && BACKUP_ID.test(before.replacedPin)) entry.replacedPin = before.replacedPin;
    }
    if (releasePin !== undefined && typeof before.released === "boolean") metadata.released = before.released;
    if (update && typeof before.buildBefore === "string" && BUILD_ID.test(before.buildBefore)) metadata.buildBefore = before.buildBefore;
  }
  if (update && after?.ok === true && typeof after.buildAfter === "string" && BUILD_ID.test(after.buildAfter)) {
    metadata.buildAfter = after.buildAfter;
  }
  Object.assign(entry, metadata);
  const answered = action === "config-edit" || (releasePin !== undefined
    ? metadata.released !== undefined
    : metadata.backupId && (pinSeconds === undefined || metadata.pinnedUntil));
  if (response.code !== 0 || before?.ok !== true || lines.length !== (update ? 2 : 1) ||
      !answered || (update && (!metadata.buildBefore || !metadata.buildAfter))) {
    return {
      ok: false,
      error: "The game data action failed. Check the approved limits, game files and server audit.",
      ...(update && metadata.backupId ? { backupId: metadata.backupId } : {}),
    };
  }
  return { ok: true, ...metadata };
}

// What runs beside the game in its unit: LinuxGSM's tmux, its console log's writer, and shells.
const NOT_THE_GAME = /(?:^|\/)-?(?:tmux|sh|bash|dash|cat|gawk)$/;

// A kernel file's text, or only its first limit bytes: a process sets its own command line, so that
// can be megabytes long.
function readKernelFile(file, limit) {
  if (limit === undefined) return fs.readFileSync(file, "utf8");
  const fd = fs.openSync(file, "r");
  try {
    const bytes = Buffer.alloc(limit);
    return bytes.toString("utf8", 0, fs.readSync(fd, bytes, 0, limit, 0));
  } finally {
    fs.closeSync(fd);
  }
}

// When the game's own process started (feature 101), from the kernel's world-readable files about
// the unit's processes. Undefined unless exactly one process of the unit can be the game: with a
// wrapper or a second process, which one is the game would be a guess.
function gameStartedAt(controlGroup, unit, readKernel) {
  try {
    const group = controlGroup.trim();
    if (!/^(?:\/[A-Za-z0-9_.@:-]+)+$/.test(group) || group.split("/").includes("..") || path.posix.basename(group) !== unit) return undefined;
    const pids = readKernel("/sys/fs/cgroup" + group + "/cgroup.procs").trim().split("\n");
    if (pids.length > 512 || pids.some((pid) => !/^[1-9]\d{0,9}$/.test(pid))) return undefined;
    const games = pids.filter((pid) => {
      const program = readKernel("/proc/" + pid + "/cmdline", 4096).split("\0", 1)[0];
      return program !== "" && !NOT_THE_GAME.test(program);
    });
    if (games.length !== 1) return undefined;
    // Field 22 is the start in clock ticks (100 a second) since the boot; field 2, the name, may
    // hold spaces and parentheses, so the fields are counted after its last one.
    const stat = readKernel("/proc/" + games[0] + "/stat");
    const ticks = /^\d+$/.exec(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    const boot = /^btime (\d+)$/m.exec(readKernel("/proc/stat"));
    return ticks && boot ? new Date((Number(boot[1]) + Math.floor(Number(ticks[0]) / 100)) * 1000).toISOString() : undefined;
  } catch {
    // A process that just ended, or a server that hides other users' processes.
    return undefined;
  }
}

function createAgent({ env, read, execute, audit, WebSocket, now = Date.now, readKernel = readKernelFile }) {
  const bounds = loadBounds(env, read);
  const app = bounds.app;
  const unit = bounds.service;
  const user = env.OPSCREW_GAME_USER;
  function credentials() {
    const text = read(env.OPSCREW_GAME_CREDENTIALS_FILE, true);
    const match = /^OPSCREW_GAME_AGENT_URL=([^\r\n]+)\nOPSCREW_GAME_AGENT_TOKEN=(opscrew_game_agent_[a-zA-Z0-9_-]{43,128})\n$/.exec(text);
    if (!match || match[0] !== text || !ENDPOINT.test(match[1])) throw new Error("Missing or malformed credentials.");
    const url = new URL(match[1]);
    if (!url.hostname || url.username || url.password || url.search || url.hash) throw new Error("Invalid game endpoint.");
    return { url: url.href, token: match[2] };
  }
  const record = (entry) => audit(env.OPSCREW_GAME_AUDIT_LOG, redact(entry, current?.token));
  const dataHelper = (input, timeout) => {
    const helper = "/usr/local/libexec/opscrew-linuxgsm-data-" + app;
    return execute(SUDO, ["-n", "-u", user, helper], timeout, JSON.stringify(input) + "\n");
  };
  // The update helper takes no input, so a game-update's backup is pinned through the data helper,
  // which is installed only for config-edit or world-backup.
  const updatePins = ["config-edit", "world-backup"].some((action) => bounds.allowedActions.includes(action));
  let pending = 0;
  let mutating = false;
  let windowStart = now();
  let count = 0;
${typed ? TYPED_AGENT : ""}  async function dispatch(request, token) {
    const { requestId, action } = request;
    const allowed = bounds.allowedActions.includes(action);
    const entry = { requestId, action: ACTIONS.has(action) ? action : "unknown" };
    const refuse = (reason) => {
      record({ ...entry, outcome: "refused", reason });
      return { ok: false, error: reason };
    };
    if (!allowed) return refuse("Action outside the approved bounds.");
${typed ? '    if (action === "config-edit" && globalThis.OpsCrewGameConfig.isTypedConfigRequest(request)) return typedEdit(request, token);\n' : ""}    if (action === "config-edit") {
      if (!validEdit(bounds, request)) return refuse("Use an approved config file and keys, each value " + CONFIG_VALUE_RULE + ".");
      entry.target = request.path;
      entry.keys = Object.keys(request.updates);
    }
    if (action === "world-backup" || action === "game-update") {
      const refusal = pinRefusal(bounds, action, request);
      if (refusal !== undefined) return refuse(refusal);
      if (action === "game-update" && request.pinSeconds !== undefined && !updatePins) {
        return refuse("This plan can't pin a game update's backup: grant world-backup as well and apply the plan, or send the request without pinSeconds.");
      }
      entry.releasePin = request.releasePin;
    }
    const command = request.command;
    if (action === "console-command" &&
        (typeof command !== "string" || !command.trim() || !/^[ -~]{1,256}$/.test(command))) {
      return refuse("Console commands must fit on one printable ASCII line of up to 256 characters.");
    }
    const changes = action !== "status" && action !== "console-stream";
    if (pending >= 4 || (changes && mutating)) return refuse("Another game action is in progress.");
    if (changes) record({ ...entry, outcome: "requested" });
    pending++;
    if (changes) mutating = true;
    let result = { ok: false, error: "The game action failed. Check the game service on the server." };
    try {
      if (action === "status") {
        const state = await execute(SUDO, ["-n", SYSTEMCTL, "is-active", unit], 4000);
        if (state.code === 3 && /^(inactive|failed|deactivating|activating)$/.test(state.stdout.trim())) {
          result = { ok: true, status: state.stdout.trim() === "inactive" ? "exited" : state.stdout.trim() };
        } else if (state.code === 0 && state.stdout.trim() === "active") {
          // A oneshot unit with RemainAfterExit may have no live game tasks.
          const tasks = await execute(SYSTEMCTL, ["show", "--property=TasksCurrent", "--value", unit], 4000);
          if (tasks.code === 0 && /^\d+$/.test(tasks.stdout.trim())) {
            // The unit is up with no process left: nobody stopped it, the game ended by itself.
            result = Number(tasks.stdout) > 0
              ? { ok: true, status: "running" }
              : { ok: true, status: "exited", endedByItself: true };
          }
        }
${query ? QUERY_STATUS : ""}        if (result.ok) {
          let startedAt;
          if (result.status === "running") {
            const group = await execute(SYSTEMCTL, ["show", "--property=ControlGroup", "--value", unit], 4000);
            if (group.code === 0) startedAt = gameStartedAt(group.stdout, unit, readKernel);
          }
          result = { ...result, at: new Date(now()).toISOString(), ...(startedAt ? { startedAt } : {}) };
        }
      } else if (action === "start" || action === "stop" || action === "restart") {
        const changed = await execute(SUDO, ["-n", SYSTEMCTL, action, unit], action === "restart" ? 125000 : 60000);
        if (changed.code === 0) result = { ok: true, status: 204 };
      } else if (action === "config-edit" || action === "world-backup") {
        const data = action === "config-edit" ? { action, path: request.path, updates: request.updates }
          : { action, pinSeconds: request.pinSeconds, releasePin: request.releasePin };
        const timeout = action === "config-edit" ? 10000 : 16 * 60000;
        result = dataResult(action, await dataHelper(data, timeout), entry, data);
      } else if (action === "game-update") {
        // Only the fixed root wrapper can take the update lock, stop the game, run
        // both stages as the game user and restore the previous service state.
        const helper = "/usr/local/libexec/opscrew-linuxgsm-update-" + app;
        // Outlast the transient unit's RuntimeMaxSec (135 min) and TimeoutStopSec (6 min).
        const response = await execute(SUDO, ["-n", helper], 150 * 60000);
        result = dataResult(action, response, entry);
        // Also after a failed update, which is when its backup is needed.
        if (request.pinSeconds !== undefined && result.backupId) {
          const pin = { action, backupId: result.backupId, pinSeconds: request.pinSeconds };
          const pinned = dataResult("world-backup", await dataHelper(pin, 60000), entry, pin);
          if (pinned.ok) result = { ...result, pinnedUntil: pinned.pinnedUntil };
          else entry.pin = "failed";
        }
      } else if (action === "console-command") {
        const helper = "/usr/local/libexec/opscrew-linuxgsm-send-" + app;
        const sent = await execute(SUDO, ["-n", "-u", user, helper], 5000, command + "\n");
        result = sent.code === 0
          ? { ok: true, delivery: "console" }
          : { ...result, delivery: "console" };
      } else if (action === "console-stream") {
        const helper = "/usr/local/libexec/opscrew-linuxgsm-tail-" + app;
        const tail = await execute(SUDO, ["-n", "-u", user, helper], 5000);
        if (tail.code === 0) {
          const limit = Number.isInteger(request.tail) ? Math.max(1, Math.min(200, request.tail)) : 100;
          const lines = redact(tail.stdout, token).trimEnd().split(/\r?\n/).slice(-limit)
            .map((line) => line.slice(0, 4096));
          while (lines.length && Buffer.byteLength(JSON.stringify(lines)) > MAX_BYTES - 512) lines.shift();
          result = { ok: true, lines };
        }
      }
      record({ ...entry, outcome: result.ok ? "ok" : "failed", delivery: result.delivery });
      return result;
    } finally {
      pending--;
      if (changes) mutating = false;
    }
  }

  let socket;
  let current;
  let delay = 1000;
  let retryAt = 0;
  function disconnect() {
    const stale = socket;
    socket = current = undefined;
    retryAt = 0;
    stale?.terminate();
  }
  function authorized() {
    try {
      loadBounds(env, read);
      const next = credentials();
      if (current && (next.token !== current.token || next.url !== current.url)) disconnect();
      return next;
    } catch {
      disconnect();
      return undefined;
    }
  }
  return function tick() {
    const next = authorized();
    if (!next || socket || now() < retryAt) return;
    current = next;
    const ws = new WebSocket(next.url, {
      headers: { Authorization: "Bearer " + next.token },
      maxPayload: MAX_BYTES, followRedirects: false, perMessageDeflate: false, handshakeTimeout: 10000,
    });
    socket = ws;
    ws.on("open", () => {
      if (!authorized() || socket !== ws) return;
      delay = 1000;
      ws.send(JSON.stringify({ type: "hello", app, environment: bounds.environment, ...pinHello(bounds, updatePins), actions: bounds.allowedActions${typed ? ", config: CONFIG_HELLO" : ""}${query ? ", ...queryHello(bounds)" : ""} }));
    });
    ws.on("message", async (data, binary) => {
      if (!authorized() || socket !== ws) return;
      const send = (reply) => {
        if (socket === ws && ws.bufferedAmount <= MAX_BYTES) ws.send(JSON.stringify(redact({ type: "result", ...reply }, next.token)));
      };
      try {
        if (now() - windowStart >= 60000) { count = 0; windowStart = now(); }
        if (++count > 60) {
          if (count === 61) record({ action: "rate-limit", outcome: "refused" });
          send({ ok: false, error: "Rate limit exceeded." });
          return;
        }
        if (binary || data.length > MAX_BYTES) throw new Error();
        const request = JSON.parse(data.toString("utf8"));
        const id = request?.requestId;
        if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) || id.includes("opscrew_game_agent_")) throw new Error();
        const reply = await dispatch(request, next.token);
        if (authorized()) send({ requestId: id, ...reply });
      } catch {
        send({ ok: false, error: "Invalid request or unavailable game agent." });
      }
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      if (socket !== ws) return;
      socket = undefined;
      retryAt = now() + delay;
      delay = Math.min(30000, delay * 2);
    });
  };
}

// Start the approved service or one of its fixed helpers.
try {
  requireSafe(process.getuid() !== 0);
  if (process.argv.length === 2) {
    const tick = createAgent({
      env: process.env, read, audit, execute,
      WebSocket: createRequire(import.meta.url)("/usr/share/nodejs/ws"),
    });
    tick();
    setInterval(tick, 1000);
  } else {
    const mode = process.argv[2];
    requireSafe(process.argv.length === 3 && ["--data", "--backup-before-update", "--build-after-update"].includes(mode));
    const input = mode === "--data" ? await readRequest() : undefined;
    const bounds = loadBounds(process.env, read);
    const result = ${typed ? "await " : ""}runData(process.env, bounds, mode, input);
    process.stdout.write(JSON.stringify(result) + "\n");
  }
} catch${typed ? " (error)" : ""} {
  console.error(${typed ? "error?.message === STALE_BOUNDS ? STALE_BOUNDS : " : ""}"Native game agent failed. Check the approved bounds, permissions, game data and system packages.");
  process.exitCode = 1;
}
`;
}
