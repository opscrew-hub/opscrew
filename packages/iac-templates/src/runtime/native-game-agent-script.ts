import {
  type DeployPlan,
  GAME_CONFIG_LIMITS,
  GAME_RCON_DIALECTS,
  type GameRconDialect,
  type GameRconDialectId,
  type GameServerAction,
  gameNeedsSteamLogin,
  gameServerAgentOf,
  linuxGsmOf,
  linuxGsmRconGame,
} from "@opscrew/plan-schema";
import {
  GAME_CONFIG_SCRIPT,
  GAME_CONTROLS_SCRIPT,
  GAME_QUERY_SCRIPT,
  GAME_RCON_DIALECT_SCRIPTS,
} from "@opscrew/server-agent";
import {
  GAME_CONFIG_CAPABILITY,
  GAME_KEY_LINES,
  GAME_QUERY_HELPERS,
  GAME_REDACTOR,
  usesControls,
} from "./game-agent-script";
import { NATIVE_START_SECRETS, START_SECRETS, START_SECRETS_AGENT } from "./game-start-secrets";
import { hasRemoteServices } from "./linuxgsm";
import { renderNativeGameData } from "./native-game-data";
import {
  KEEP_FILE,
  LINUXGSM_RCON_AGENT,
  LINUXGSM_RCON_DIALECT,
  linuxGsmRconConsole,
  linuxGsmRconHeader,
  linuxGsmRconSync,
  RCON_ADDRESS_LOOKUP,
  RCON_REFUSAL,
} from "./native-game-rcon";
import {
  GAME_START_SCRIPT_MINUTES,
  hasStartScript,
  START_SCRIPT_AGENT,
  START_SCRIPT_READER,
  START_SCRIPT_STATUS,
  START_SCRIPT_WAIT,
  serviceWait,
} from "./native-game-start-script";

/** Shared Bash ERE and JS regexp. Allow URI path characters and percent escapes,
 * but never credentials in the authority, a query string or a fragment. */
export const NATIVE_GAME_URL_PATTERN = String.raw`^wss://([a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(:[0-9]{1,5})?(/([a-zA-Z0-9_.!$&'()*+,~;=:@/-]|%[a-fA-F0-9]{2})*)?$`;

/**
 * The form of a token a game makes for its own console (#601, Satisfactory's application token): a
 * payload in base64, a point and a key in hexadecimal digits. Shared Bash ERE and JS regexp.
 */
export const GAME_CONSOLE_TOKEN_FORM = String.raw`[A-Za-z0-9+/_=-]{8,512}\.[A-Fa-f0-9]{32,256}`;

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

/** What a mode that loads only its own bounds version says about another plan's. */
const STALE_BOUNDS = `const STALE_BOUNDS = "The game agent's approved bounds and its script come from different plans. Apply the newest plan, then the agent starts again.";`;

/**
 * Typed mode's module-level part (feature 089): the config fragment, given `require` first, and
 * the checks of a typed request and of what the game user's helper answers. Built only when typed
 * mode renders, so the fragment is read only then.
 */
function typedHeader(): string {
  return String.raw`
const require = createRequire(import.meta.url);
${GAME_CONFIG_SCRIPT}
${STALE_BOUNDS}
const CONFIG_HELLO = ${JSON.stringify(GAME_CONFIG_CAPABILITY)};
const CONFIG_REQUEST = ["requestId", "action", "op", "file", "root", "pointers", "revision", "set"];
// The most fields one patch sets or one read answers for.
const MAX_CONFIG_FIELDS = ${GAME_CONFIG_LIMITS.fieldsPerRequest};
const CONFIG_STATES = new Set(["set", "missing", "invalid", "ambiguous", "sensitive", "redacted"]);
const CONFIG_REVISION = /^r1\.[0-9a-f]{64}$/;
const CONFIG_CODES = new Set([
  "unsupported-format", "unsupported-content", "ambiguous", "not-granted", "read-only", "sensitive",
  "invalid-value", "stale-revision", "bad-request", "missing-file", "missing-folder", "path-escape", "not-regular-file",
  "owner-mismatch", "too-large", "too-many-fields", "game-running", "busy", "changed-during-write", "changed-after-write",
  "write-failed", "no-recovery",
]);
const CONFIG_REFUSALS = {
  "bad-request": "The request isn't a typed config request: op must be read, patch or rollback with a file (and root: home for a file in the game user's home folder), a read may name 1 to 50 different fields in pointers, a patch needs a revision and 1 to 50 fields in set, a rollback a revision, and path and updates belong to legacy requests. Fix the request, then send it again.",
  "not-granted": "The approved plan doesn't grant this file or field. Use a granted one, or grant it in the plan's writableConfigs and apply the plan.",
  "read-only": "The plan grants this field read-only. Change it by hand, or grant it read-write in a new plan.",
  "invalid-value": "A value doesn't fit its field: the wrong type, outside the limits the plan grants, or with a control character or a line break. Send a value within the field's limits.",
  sensitive: "The value holds a secret-shaped setting or a known secret, so the agent neither shows nor changes it. Change it by hand, or with a new plan.",
  "too-many-fields": "The plan grants more than 50 fields of this file, too many for one reply. Name up to 50 of them in pointers, then read again.",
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

// A home file's root, in replies and the audit; nothing for a file in the game's data.
const homeOf = (cfg) => configRoot(cfg) === "home" ? { root: "home" } : {};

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
    if (reply.file !== cfg.path || reply.root !== homeOf(cfg).root || reply.format !== cfg.format || reply.adapter !== adapter ||
        !Array.isArray(reply.fields)) return failed;
    // The fields the request named, in its order, or all of them.
    const asked = request.pointers === undefined ? cfg.fields
      : request.pointers.map((pointer) => cfg.fields.find((f) => f.pointer === pointer));
    if (reply.fields.length !== asked.length) return failed;
    const fields = [];
    for (const [index, f] of asked.entries()) {
      const got = reply.fields[index];
      if (got?.pointer !== f.pointer || !CONFIG_STATES.has(got.state) ||
          (got.state === "set" && !fitsConfigField(f, got.value))) return failed;
      const state = got.state === "set" && holdsToken(got.value, token) ? "sensitive" : got.state;
      fields.push({ pointer: f.pointer, type: f.type, access: f.access, state, ...(state === "set" ? { value: got.value } : {}) });
    }
    const fileMissing = reply.fileMissing === true;
    if (fileMissing && !(CONFIG_HELLO.newFiles.includes(cfg.format) && fields.every((f) => f.state === "missing"))) return failed;
    return {
      reply: {
        ok: true, op, file: cfg.path, ...homeOf(cfg), format: cfg.format, adapter, revision: reply.revision,
        requireStopped: cfg.requireStopped === true, running, ...(fileMissing ? { fileMissing } : {}),
        ...(cfg.format === "cvars" && reply.runsOtherFiles === true ? { runsOtherFiles: true } : {}), fields,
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

/** Whether the game runs, for typed requests (feature 089) and RCON's controls (feature 091). */
const GAME_RUNNING = `  // Unprivileged, so no sudo rule is added. A oneshot unit may stay active with no game tasks;
  // a state it can't tell counts as running.
  async function gameRunning() {
    const state = await execute(SYSTEMCTL, ["is-active", unit], 4000);
    const text = state.stdout.trim();
    if (state.code !== 0 || text !== "active") return !(state.code === 3 && /^(inactive|failed)$/.test(text));
    const tasks = await execute(SYSTEMCTL, ["show", "--property=TasksCurrent", "--value", unit], 4000);
    return !(tasks.code === 0 && tasks.stdout.trim() === "0");
  }
`;

/**
 * Typed mode's part of the agent (feature 089), inside `createAgent`: the revision key, the
 * unprivileged running state, and the typed route, which checks the request's shape and grant and
 * hands it to the game user's data helper. Patches and rollbacks are changes; reads are not.
 */
const typedAgent = (
  start: boolean,
  controls: boolean,
): string => String.raw`  const revisionKey = randomBytes(32).toString("hex");
${GAME_RUNNING}  async function typedEdit(raw, token) {
    // Only the request's own keys go on: an envelope field never makes it a bad request.
    const request = {};
    for (const key of CONFIG_REQUEST) if (Object.hasOwn(raw, key)) request[key] = raw[key];
    const { op, file, root = "data", pointers, revision, set } = request;
    const cfg = bounds.writableConfigs.find((c) => typedEntry(c) && c.path === file && configRoot(c) === root);
    // The fields the request names: a patch's in set, a read's in pointers.
    const keys = op === "patch" && set && typeof set === "object" && !Array.isArray(set) ? Object.keys(set)
      : op === "read" && Array.isArray(pointers) ? pointers : undefined;
    const entry = { requestId: request.requestId, action: "config-edit" };
    if (["read", "patch", "rollback"].includes(op)) entry.op = op;
    if (cfg) Object.assign(entry, { file: cfg.path }, homeOf(cfg));
    if (cfg && keys) entry.pointers = [...new Set(keys)].filter((pointer) => cfg.fields.some((f) => f.pointer === pointer));
    const done = (reply, extra) => {
      record({ ...entry, ...extra });
      return reply;
    };
    const refuse = (code) => done({ ok: false, ...(entry.op ? { op } : {}), code, error: CONFIG_REFUSALS[code] }, { outcome: "refused", code });
    if (!entry.op || Object.hasOwn(raw, "path") || Object.hasOwn(raw, "updates") || request.action !== "config-edit" ||
        typeof file !== "string" || !file || (root !== "data" && root !== "home") || (op === "read") !== (revision === undefined) ||
        (revision !== undefined && typeof revision !== "string") || (op === "patch") !== (set !== undefined) ||
        (op !== "read" && pointers !== undefined) || ((op === "patch" || pointers !== undefined) && (!keys || keys.length < 1 || keys.length > MAX_CONFIG_FIELDS ||
          new Set(keys).size !== keys.length || keys.some((pointer) => typeof pointer !== "string")))) return refuse("bad-request");
    if (!cfg) return refuse("not-granted");
    if (op === "read" && !keys && cfg.fields.length > MAX_CONFIG_FIELDS) return refuse("too-many-fields");
    for (const pointer of keys ?? []) {
      const field = cfg.fields.find((f) => f.pointer === pointer);
      if (!field) return refuse("not-granted");
      if (op === "read") continue;
      if (field.access !== "read-write") return refuse("read-only");
      if (!fitsConfigField(field, set[pointer])) return refuse("invalid-value");
      if (holdsToken(set[pointer], token)) return refuse("sensitive");
    }
    const changes = op !== "read";
${controls ? "    if (changes) await rconSyncing;\n" : ""}${start ? '    if (changes && !mutating && await gameStarts("config-edit")) return refuse("busy");\n' : ""}    if (pending >= 4 || (changes && mutating)) return refuse("busy");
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

/**
 * Controls mode's module-level part (feature 091, T9138): the dialect-free controls and RCON
 * fragment, optionally followed by the one dialect fragment this plan uses, and the check of
 * version 3 bounds. Built only when controls mode renders.
 */
function controlsHeader(
  typed: boolean,
  linuxGsmRcon: boolean,
  dialect?: GameRconDialectId,
): string {
  const dialectScript = dialect === undefined ? undefined : GAME_RCON_DIALECT_SCRIPTS[dialect];
  if (dialect !== undefined && dialectScript === undefined) {
    throw new Error(`No generated RCON dialect fragment for "${dialect}".`);
  }
  return `${typed ? "" : `\nconst require = createRequire(import.meta.url);\n${STALE_BOUNDS}`}
// Game controls and RCON (feature 091): OpsCrew's control core and RCON adapters${dialect === undefined ? "" : `, plus the ${dialect} dialect`}, which set only
// globalThis.OpsCrewGameControls and reach only the game's RCON on the loopback address.
${GAME_CONTROLS_SCRIPT.replace(/\n$/, "")}
${dialectScript === undefined ? "" : `${dialectScript.replace(/\n$/, "")}\n`}const GAME_CONTROLS = globalThis.OpsCrewGameControls;
${linuxGsmRcon ? linuxGsmRconHeader() : ARMA_RCON_HEADER}`;
}

/** RCON of Arma Reforger's dialect at module level, and what no RCON at all renders too. */
const ARMA_RCON_HEADER = `// RCON's passwords read since the start: a rotated one may still be in the game's output.
const rconPasswords = new Set();

${KEEP_FILE}
// RCON natively is a dialect's own protocol and LinuxGSM server, for controls alone.
function validateControlBounds(b) {
  requireSafe(b.controls === undefined || Array.isArray(b.controls));
  const { rcon } = b;
  if (rcon === undefined) return;
  const configFile = rconConfigFile(rcon.dialect);
  requireSafe(rcon !== null && typeof rcon === "object" && Object.hasOwn(GAME_CONTROLS.dialects, rcon.dialect) &&
    GAME_CONTROLS.dialects[rcon.dialect].protocol === rcon.protocol &&
    typeof configFile === "string" && rcon.configFile === configFile &&
    Number.isInteger(rcon.port) && rcon.port >= 1 && rcon.port <= 65535 &&
    (rcon.permission === "monitor" || rcon.permission === "admin"));
}
`;

/**
 * Controls mode's part of the agent (feature 091, plan.md D3, D4), inside `createAgent`: the sync
 * of RCON's settings into the game's config, RCON's state, and the control core over the agent's
 * own actions and RCON. `console-command` stays on the game's tmux; no command goes from one to the
 * other.
 */
const CONTROLS_AGENT = (
  linuxGsmRcon: boolean,
  start: boolean,
  rconScript?: string,
  hasDialect = false,
): string =>
  linuxGsmRcon
    ? `${RECORD_LAST}${LINUXGSM_RCON_AGENT}${readGameStart(start)}${linuxGsmRconSync(serviceWait(start), start ? START_SCRIPT_WAIT : "")}${rconScript === undefined ? (hasDialect ? RCON_ADDRESS_LOOKUP : "") : linuxGsmRconConsole(rconScript)}${hasDialect ? LINUXGSM_RCON_DIALECT : NO_DIALECT}${CONTROL_CORE}`
    : `${RECORD_LAST}${ARMA_RCON_STATE}${readGameStart(start)}${ARMA_RCON_AGENT}${CONTROL_CORE}`;

/** The moderation handlers come only with a dialect. */
const NO_DIALECT = `  const rconDialect = undefined;
  const rconPort = undefined;
`;

const RECORD_LAST = String.raw`  // An action's last entry: one the log can't take, as on a full disk, never hides what the action
  // did. Its requested entry came first.
  function recordLast(entry) {
    try {
      record(entry);
    } catch {}
  }
`;

const ARMA_RCON_STATE = String.raw`  // RCON's settings reach the game's config through the game user's data helper, at the start and
  // when the deploy delivers another password. The game reads its config only when it starts.
  let rconPassword;
  let rconSynced = bounds.rcon === undefined && !updatePins;
  // The sync while it runs, which another change waits for: it is the agent's own, and short.
  let rconSyncing;
  let rconSyncAt = 0;
  let rconSyncFailed = false;
  // The running game's start on systemd's monotonic clock, "" while it doesn't run, undefined
  // before the first look.
  let gameStart;
  // The start of the game that still has RCON's settings from before, or that refused the password.
  let rconStaleStart;
  let rconRefusedStart;
${RCON_REFUSAL}
`;

const readGameStart = (
  start: boolean,
): string => String.raw`  // Unprivileged. False when systemd doesn't answer, or while the game starts or stops.
  async function readGameStart() {
    const shown = await execute(SYSTEMCTL, ["show", "--property=ActiveState", "--property=ActiveEnterTimestampMonotonic", ${start ? '"--property=Job", ' : ""}unit], 4000);
    const state = /^ActiveState=([a-z-]+)$/m.exec(shown.stdout)?.[1];
    const entered = /^ActiveEnterTimestampMonotonic=(\d{1,16})$/m.exec(shown.stdout)?.[1];
    if (shown.code !== 0 || !state || !entered) return false;
    gameStart = state === "active" ? entered : "";
    return ["active", "inactive", "failed"].includes(state)${start ? " && !/^Job=[1-9]/m.test(shown.stdout)" : ""};
  }
`;

const ARMA_RCON_AGENT = String.raw`  // Starts the sync when one is due. Its password goes on the helper's standard input alone.
  function syncRconConfig(password) {
    if (bounds.rcon !== undefined && password !== rconPassword) {
      rconPassword = password;
      rconRefusedStart = undefined;
      rconSynced = false;
      rconSyncAt = 0;
      if (password !== undefined) {
        rconPasswords.add(password);
        rconRefusedStart = readRefusal(password);
        if (rconRefusedStart === undefined) setRefusal(undefined);
      }
    }
    if (rconSynced || rconSyncing || mutating || now() < rconSyncAt || (bounds.rcon !== undefined && password === undefined)) return;
    mutating = true;
    rconSyncing = runRconSync(password).catch(() => 60000).then((wait) => {
      mutating = false;
      rconSyncing = undefined;
      rconSyncAt = now() + wait;
      // Another password may have come meanwhile: that one still needs its own sync.
      if (wait === 0 && (bounds.rcon === undefined || password === rconPassword)) rconSynced = true;
    });
  }
  // One sync: 0 when it is done, or how long to wait before the next try, in milliseconds.
  async function runRconSync(password) {
    if (!(await readGameStart())) return 5000;
    const start = gameStart;
    // The start by the wall clock, which the helper compares with its last change of the file.
    const startedAt = start === "" ? 0 : Math.max(0, Math.round(now() - (monotonic() - Number(start)) / 1000));
    const input = bounds.rcon === undefined ? { action: "rcon-config", startedAt } : { action: "rcon-config", password, startedAt };
    const response = await dataHelper(input, 10000);
    const answer = response.code === 0 ? /^\{"changed":(true|false)\}\n$/.exec(response.stdout) : null;
    if (!answer) {
      if (!rconSyncFailed) record({ action: "rcon-config", outcome: "failed" });
      rconSyncFailed = true;
      return 60000;
    }
    rconSyncFailed = false;
    const changed = answer[1] === "true";
    rconStaleStart = changed && start !== "" ? start : undefined;
    if (changed) record({ action: "rcon-config", outcome: "ok" });
    return 0;
  }

  // Each of the two states lasts until the game has started again (spec FR-9114, FR-9115).
  function rconState() {
    if (bounds.rcon === undefined || rconPassword === undefined) return "off";
    if (rconRefusedStart !== undefined && gameStart !== undefined && rconRefusedStart !== gameStart) setRefusal(undefined);
    if (rconStaleStart !== undefined && rconStaleStart !== gameStart) rconStaleStart = undefined;
    // Said first: the sync that follows a refused login changes nothing until the game's next start.
    if (rconRefusedStart !== undefined) return "refused";
    if (!rconSynced) return "off";
    return rconStaleStart === undefined ? "ready" : "restart-needed";
  }
  function rconHello() {
    if (bounds.rcon === undefined) return { state: "off" };
    return { protocol: bounds.rcon.protocol, dialect: bounds.rcon.dialect, state: rconState() };
  }
  // While the game doesn't listen, any user of the server can take its RCON port and collect the
  // password. So before each login every UDP socket that gets what is sent to the port on the
  // loopback address must be the game user's: 127.0.0.1, any address, and both as IPv6 has them.
  const RCON_LISTENS = /^(?:0100007F|0{8}|0{32}|0{16}FFFF0000(?:0100007F|0{8}))$/;
  function rconPortRefusal() {
    try {
      const uid = readKernel("/etc/passwd").split("\n").map((line) => line.split(":")).find(([name]) => name === user)?.[2];
      if (!/^\d+$/.test(uid)) return "rcon-port-unknown";
      const port = bounds.rcon.port.toString(16).toUpperCase().padStart(4, "0");
      const owners = [];
      for (const file of ["/proc/net/udp", "/proc/net/udp6"]) {
        let table;
        try {
          table = readKernel(file);
        } catch (err) {
          // A server without IPv6 has no second table.
          if (file === "/proc/net/udp6" && err?.code === "ENOENT") continue;
          throw err;
        }
        for (const line of table.split("\n").slice(1)) {
          // The second field is the local address and port; the eighth is the socket's user.
          const fields = line.trim().split(/\s+/);
          const [address, at] = (fields[1] ?? "").split(":");
          if (at === port && RCON_LISTENS.test(address)) owners.push(fields[7]);
        }
      }
      if (owners.length === 0) return "rcon-not-listening";
      return owners.every((owner) => owner === uid) ? undefined : "rcon-port-taken";
    } catch {
      return "rcon-port-unknown";
    }
  }
  function guardedRconAdapter() {
    const adapter = GAME_CONTROLS.createRconAdapter({ protocol: bounds.rcon.protocol, host: RCON_ADDRESS, port: bounds.rcon.port });
    return {
      ...adapter,
      runSession: async (steps, options) => {
        const code = rconPortRefusal();
        return code === undefined ? adapter.runSession(steps, options) : steps.map(() => ({ receipt: "none", code }));
      },
    };
  }
  const rconDialect = bounds.rcon === undefined ? undefined : GAME_CONTROLS.createRconDialect(bounds.rcon.dialect, {
    adapter: guardedRconAdapter(),
    redact: (text) => redact(text, current?.token),
  });
  // A read changes nothing, so it runs beside another action; every other one holds the agent.
  const RCON_READS = new Set(["players.list", "bans.list"]);
  const rconPort = rconDialect === undefined ? undefined : {
    state: rconState,
    supports: (handler) => rconDialect.supports(handler),
    gameRunning,
    run: async (handler, args) => {
      const password = rconPassword;
      const start = gameStart;
      const changes = !RCON_READS.has(handler);
      pending++;
      if (changes) mutating = true;
      try {
        const reply = await rconDialect.run(handler, args, { password });
        if (reply.code === "login-refused" && password === rconPassword) {
          // The game runs with another password than its config should hold: write the settings
          // again, so that its next start reads the right one.
          setRefusal(start ?? "", password);
          rconSynced = false;
          rconSyncAt = 0;
        }
        return reply;
      } finally {
        pending--;
        if (changes) mutating = false;
      }
    },
  };
`;

const CONTROL_CORE = String.raw`  const dispatchControl = GAME_CONTROLS.createControlDispatcher(bounds, {
    // The WebSocket loop has already counted this request.
    withinRateLimit: () => count <= 60,
    hostBusy: () => mutating || pending >= 4,
    runAction: (action, args, requestId) => dispatch({ ...args, requestId, action }, current?.token),
    rcon: rconPort,
    audit: record,
  });
  async function handleControl({ requestId, controlId, controlVersion, args }) {
    await rconSyncing;
    if (bounds.rcon !== undefined) await readGameStart();
    return dispatchControl({ requestId, controlId, controlVersion, args });
  }
  // The granted controls this agent can run, by id and version (spec FR-9144).
  function controlsHello() {
    const controls = (bounds.controls ?? []).filter(({ handler: name }) => {
      if (!Object.hasOwn(GAME_CONTROLS.handlers, name)) return false;
      const { action } = GAME_CONTROLS.handlers[name];
      if (action !== undefined) return bounds.allowedActions.includes(action);
      return name === "test.ping" || rconDialect?.supports(name) === true;
    });
    return { controls: controls.map(({ id, version }) => ({ id, version })), rcon: rconHello() };
  }
`;

/** Controls mode's `status` (feature 091): RCON's state, after the game's own. */
const CONTROLS_STATUS = `        if (result.ok) {
          if (bounds.rcon !== undefined) await readGameStart();
          result = { ...result, rcon: rconHello() };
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

/** `console-command` in the game's tmux session, or over its RCON (#600); never one for the other. */
const TMUX_COMMAND = `        const helper = "/usr/local/libexec/opscrew-linuxgsm-send-" + app;
        const sent = await execute(SUDO, ["-n", "-u", user, helper], 5000, command + "\\n");
        result = sent.code === 0
          ? { ok: true, delivery: "console" }
          : { ...result, delivery: "console" };
`;
const RCON_COMMAND = `        result = await rconCommand(command, token, entry);
`;

/**
 * Held mode's reader (feature 093): what OpsCrew's hold in the app's folder says, or undefined
 * without one. An unreadable one counts as a hold.
 */
const HOLD_READER = `
function readHold(file) {
  try {
    return fs.readFileSync(file, "utf8").slice(0, 200).trim();
  } catch (error) {
    return error?.code === "ENOENT" ? undefined : "unreadable";
  }
}
`;

/**
 * Held mode's refusal: a restore stops the game while its database on another server is replaced,
 * so nothing may start it before the restore ends. The hold of a data encryption stops no start.
 */
const HOLD_REFUSAL = `    if (action === "start" || action === "restart" || action === "game-update") {
      const hold = heldBy(path.posix.join(path.posix.dirname(env.OPSCREW_GAME_CREDENTIALS_FILE), ".snapshots/.held"));
      if (hold !== undefined && !hold.startsWith("encryption ")) {
        return refuse("OpsCrew holds the game while it restores or changes its data. Try again once that has finished.");
      }
    }
`;

/** Rendered only for a game with a Steam login (#636): the update helper says why Steam refused. */
const STEAM_REFUSAL = String.raw`    if (update && after?.ok === false && typeof after.steam === "string" && /^[ -~]{1,600}$/.test(after.steam)) {
      entry.reason = "Steam refused the game's login or its files.";
      return { ok: false, error: after.steam, ...(metadata.backupId ? { backupId: metadata.backupId } : {}) };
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
 * Controls mode (feature 091) renders only when `plan` has `rcon.protocol`, `rcon.dialect` or
 * `controls`, with bounds of schema version 3: the controls and RCON fragment, the control route,
 * the sync of RCON's settings into the game's config, and `controls` and `rcon` in the hello. It
 * adds no sudo rule: the sync goes through the data helper's own.
 *
 * For a game of plan-schema's `LINUXGSM_RCON_GAMES` (#600), controls mode renders the game's own
 * RCON in place of the dialect's: the sync of its settings, and with `console: rcon` the command
 * over RCON, without the helper for its tmux session.
 *
 * Held mode (feature 093) renders only when `plan` runs a service of the game on another server:
 * `start`, `restart` and `game-update` are refused while OpsCrew's hold is in the app's folder.
 *
 * Start-script mode (issue #609) renders only when `plan` has `linuxgsm.startScript`: longer waits
 * for a start, and the root-owned helper's record of the last one in `status` and failed replies
 * (`native-game-start-script.ts`). It adds no sudo rule and nothing to the bounds.
 *
 * `console-stream` masks a password or token among the game's start parameters by its form and by
 * its value (`game-start-secrets.ts`).
 *
 * A working `status` reply carries the agent's clock (`at`) and, while the game runs, its process's
 * start (`startedAt`, feature 101), read as the agent's own user and left out when unknown. An
 * `exited` game whose unit is still up has `endedByItself: true`.
 */
export function renderNativeGameAgentScript(plan?: DeployPlan): string {
  const agent = plan === undefined ? undefined : gameServerAgentOf(plan);
  const typed = (agent?.writableConfigs ?? []).some((entry) => "fields" in entry);
  const query = agent?.query !== undefined;
  const native = plan === undefined ? undefined : linuxGsmOf(plan);
  const controls = agent !== undefined && usesControls(agent, native !== undefined);
  // #600, #601: a game whose RCON OpsCrew sets up, and whether console-command goes over it. A game
  // whose console needs only a token has nothing to take back without RCON.
  const rconGame = controls ? linuxGsmRconGame(native?.serverScript) : undefined;
  const rconConsole = rconGame !== undefined && agent?.console === "rcon";
  const hasDialect = rconGame !== undefined && agent?.rcon?.dialect !== undefined;
  const linuxGsmRcon = rconConsole || (rconGame !== undefined && rconGame.writes.length > 0);
  const configDialect =
    controls && !linuxGsmRcon && native?.serverScript !== undefined
      ? (Object.entries(GAME_RCON_DIALECTS).find(([, spec]) => {
          const dialect: GameRconDialect = spec;
          return (
            dialect.configFile !== undefined &&
            dialect.nativeServerScripts?.includes(native.serverScript) === true
          );
        })?.[0] as GameRconDialectId | undefined)
      : undefined;
  const embeddedDialect: GameRconDialectId | undefined = controls
    ? (agent?.rcon?.dialect ?? configDialect)
    : undefined;
  const rconSecret =
    rconConsole && rconGame.token === true ? GAME_CONSOLE_TOKEN_FORM : "[A-Za-z0-9]{24,128}";
  const held = plan !== undefined && hasRemoteServices(plan);
  const start = hasStartScript(plan);
  // #636: why Steam refused an update, in the update helper's own words.
  const steam = plan !== undefined && gameNeedsSteamLogin(plan);
  const wait = start ? START_SCRIPT_WAIT : "";
  const redacted = "redact(maskStartSecrets(tail.stdout), token)";
  const version = controls ? 3 : typed ? 2 : 1;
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
${typed ? typedHeader() : ""}${controls ? controlsHeader(typed, linuxGsmRcon, embeddedDialect) : ""}${query ? queryHeader() : ""}${renderNativeGameData(typed, controls, linuxGsmRcon, configDialect)}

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

${held ? `${HOLD_READER.slice(1)}\n` : ""}// No shell, inherited credentials, helper arguments from the request, or stderr in replies.
function execute(file, args, timeout, input = ""${hasDialect ? ", maxBuffer = MAX_BYTES" : ""}) {
  return new Promise((resolve) => {
    const child = execFile(file, args, {
      timeout, maxBuffer: ${hasDialect ? "maxBuffer" : "MAX_BYTES"}, encoding: "utf8",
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
  /((?:password|pass|pw|pwd|secret|token|key|auth|credential|webhook|dsn|cookie|session|salt)[\w.-]{0,256}["']?\s*[:=]\s*)[^\r\n]*/gi,
];
${START_SECRETS}${NATIVE_START_SECRETS}function redact(value, token) {
  const secretValues = [token, ${controls ? "...rconPasswords, " : ""}...startSecrets].filter(Boolean);
${GAME_REDACTOR.slice(1)}
  return redactValue(value);
}
${GAME_KEY_LINES.slice(1)}${start ? START_SCRIPT_READER : ""}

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
${typed || controls ? `  if (b.schemaVersion !== ${version}) throw new Error(STALE_BOUNDS);\n` : ""}  if (b.schemaVersion !== ${version} || b.app !== app || b.service !== unit || ${linuxGsmRcon ? '!["linuxgsm", "rcon"].includes(b.console)' : 'b.console !== "linuxgsm"'} ||
      typeof b.environment !== "string" || !b.environment || !Array.isArray(b.allowedActions) ||
      !b.allowedActions.length || b.allowedActions.some((a) => !ACTIONS.has(a))) {
    throw new Error("Invalid approved actions.");
  }
  validateDataBounds(b);
${controls ? "  validateControlBounds(b);\n" : ""}  return b;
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
${steam ? STEAM_REFUSAL : ""}    return {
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

function createAgent({ env, read, execute, audit, WebSocket, now = Date.now, readKernel = readKernelFile${held ? ", readHold: heldBy = readHold" : ""}${controls ? ", monotonic = () => Number(process.hrtime.bigint() / 1000n)" : ""}${controls ? ", keep = keepFile" : ""} }) {
  const bounds = loadBounds(env, read);
  const app = bounds.app;
  const unit = bounds.service;
  const user = env.OPSCREW_GAME_USER;
  function credentials() {
    const text = read(env.OPSCREW_GAME_CREDENTIALS_FILE, true);
    const match = /^OPSCREW_GAME_AGENT_URL=([^\r\n]+)\nOPSCREW_GAME_AGENT_TOKEN=(opscrew_game_agent_[a-zA-Z0-9_-]{43,128})\n${controls ? `(?:OPSCREW_GAME_RCON_PASSWORD=(${rconSecret})\\n)?` : ""}$/.exec(text);
    if (!match || match[0] !== text || !ENDPOINT.test(match[1])) throw new Error("Missing or malformed credentials.");
    const url = new URL(match[1]);
    if (!url.hostname || url.username || url.password || url.search || url.hash) throw new Error("Invalid game endpoint.");
    return { url: url.href, token: match[2]${controls ? ", rconPassword: match[3]" : ""} };
  }
  const record = (entry) => audit(env.OPSCREW_GAME_AUDIT_LOG, redact(entry, current?.token));
  const dataHelper = (input, timeout${hasDialect ? ", maxBuffer" : ""}) => {
    const helper = "/usr/local/libexec/opscrew-linuxgsm-data-" + app;
    return execute(SUDO, ["-n", "-u", user, helper], timeout, JSON.stringify(input) + "\n"${hasDialect ? ", maxBuffer" : ""});
  };
  // The update helper takes no input, so a game-update's backup is pinned through the data helper,
  // which is installed only for config-edit or world-backup.
  const updatePins = ["config-edit", "world-backup"].some((action) => bounds.allowedActions.includes(action));
  let pending = 0;
  let mutating = false;
  let windowStart = now();
  let count = 0;
${start ? START_SCRIPT_AGENT : ""}${typed ? typedAgent(start, controls) : ""}${controls && !typed ? GAME_RUNNING : ""}${controls ? CONTROLS_AGENT(linuxGsmRcon, start, rconConsole ? native?.serverScript : undefined, hasDialect) : ""}${START_SECRETS_AGENT}  async function dispatch(request, token) {
    const { requestId, action } = request;
${controls ? '    // A control is no action: the controls in the bounds are its grant (spec FR-9143).\n    if (action === "control") return handleControl(request);\n' : ""}    const allowed = bounds.allowedActions.includes(action);
    const entry = { requestId, action: ACTIONS.has(action) ? action : "unknown" };
    const refuse = (reason) => {
      record({ ...entry, outcome: "refused", reason });
      return { ok: false, error: reason };
    };
    if (!allowed) return refuse("Action outside the approved bounds.");
${held ? HOLD_REFUSAL : ""}${typed ? '    if (action === "config-edit" && globalThis.OpsCrewGameConfig.isTypedConfigRequest(request)) return typedEdit(request, token);\n' : ""}    if (action === "config-edit") {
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
${controls ? "    if (changes) await rconSyncing;\n" : ""}${start ? "    const ends = mutating && await endsStart(action);\n    if (changes && !mutating && await gameStarts(action)) return refuse(GAME_STARTS);\n" : ""}    if (pending >= 4 || (changes && mutating${start ? " && !ends" : ""})) return refuse("Another game action is in progress.");
    if (changes) record({ ...entry, outcome: "requested" });
    pending++;
    if (changes) mutating = true;
${start ? '    if (changes) changing++;\n    if (["start", "restart", "game-update"].includes(action)) starting = entry;\n' : ""}    let result = { ok: false, error: "The game action failed. Check the game service on the server." };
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
${query ? QUERY_STATUS : ""}${controls ? CONTROLS_STATUS : ""}        if (result.ok) {
          let startedAt;
          if (result.status === "running") {
            const group = await execute(SYSTEMCTL, ["show", "--property=ControlGroup", "--value", unit], 4000);
            if (group.code === 0) startedAt = gameStartedAt(group.stdout, unit, readKernel);
          }
          result = { ...result, at: new Date(now()).toISOString(), ...(startedAt ? { startedAt } : {}) };
${start ? START_SCRIPT_STATUS : ""}        }
      } else if (action === "start" || action === "stop" || action === "restart") {
${start ? "        const since = now();\n" : ""}        const changed = await ${linuxGsmRcon ? "runService(action)" : `execute(SUDO, ["-n", SYSTEMCTL, action, unit], ${serviceWait(start)})`};
        if (changed.code === 0) result = { ok: true, status: 204 };
${start ? '        else if (action !== "stop") result = await withStartScript(result, entry, since, token);\n' : ""}      } else if (action === "config-edit" || action === "world-backup") {
        const data = action === "config-edit" ? { action, path: request.path, updates: request.updates }
          : { action, pinSeconds: request.pinSeconds, releasePin: request.releasePin };
        const timeout = action === "config-edit" ? 10000 : 16 * 60000;
        result = dataResult(action, await dataHelper(data, timeout), entry, data);
      } else if (action === "game-update") {
        // Only the fixed root wrapper can take the update lock, stop the game, run
        // both stages as the game user and restore the previous service state.
        const helper = "/usr/local/libexec/opscrew-linuxgsm-update-" + app;
        // Outlast the transient unit's RuntimeMaxSec (135 min) and TimeoutStopSec (6 min).
${start ? `        // Both, and this wait, are ${GAME_START_SCRIPT_MINUTES} min longer for the start script.\n        const since = now();\n` : ""}        const response = await execute(SUDO, ["-n", helper], 150 * 60000${wait});
        result = ${start ? "await withStartScript(" : ""}dataResult(action, response, entry)${start ? ", entry, since, token)" : ""};
        // Also after a failed update, which is when its backup is needed.
        if (request.pinSeconds !== undefined && result.backupId) {
          const pin = { action, backupId: result.backupId, pinSeconds: request.pinSeconds };
          const pinned = dataResult("world-backup", await dataHelper(pin, 60000), entry, pin);
          if (pinned.ok) result = { ...result, pinnedUntil: pinned.pinnedUntil };
          else entry.pin = "failed";
        }
      } else if (action === "console-command") {
${rconConsole ? RCON_COMMAND : TMUX_COMMAND}      } else if (action === "console-stream") {
        const helper = "/usr/local/libexec/opscrew-linuxgsm-tail-" + app;
        await readStartSecrets();
        const tail = await execute(SUDO, ["-n", "-u", user, helper], 5000);
        if (tail.code === 0) {
          await readStartSecrets();
          const limit = Number.isInteger(request.tail) ? Math.max(1, Math.min(200, request.tail)) : 100;
          const lines = maskKeyLines(withoutCutSecret(${rconConsole ? `wholeLines(${redacted})` : redacted}).trimEnd().split(/\r?\n/)).slice(-limit)
            .map((line) => line.slice(0, 4096));
          while (lines.length && Buffer.byteLength(JSON.stringify(lines)) > MAX_BYTES - 512) lines.shift();
          result = { ok: true, lines };
        }
      }
      ${controls ? "recordLast" : "record"}({ ...entry, outcome: result.ok ? "ok" : "failed", delivery: result.delivery });
      return ${start ? "starting === entry ? { ...result, ...waitingScript() } : result" : "result"};
    } finally {
      pending--;
${start ? "      if (starting === entry) starting = undefined;\n" : ""}      if (changes${start ? " && --changing === 0" : ""}) mutating = false;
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
${controls ? "    if (next) syncRconConfig(next.rconPassword);\n    // The hello waits for the first sync, which its RCON state comes from.\n    if (rconSyncing) return;\n" : ""}    if (!next || socket || now() < retryAt) return;
    current = next;
    const ws = new WebSocket(next.url, {
      headers: { Authorization: "Bearer " + next.token },
      maxPayload: MAX_BYTES, followRedirects: false, perMessageDeflate: false, handshakeTimeout: 10000,
    });
    socket = ws;
    ws.on("open", () => {
      if (!authorized() || socket !== ws) return;
      delay = 1000;
      ws.send(JSON.stringify({ type: "hello", app, environment: bounds.environment, runtime: "linuxgsm", ...pinHello(bounds, updatePins), actions: bounds.allowedActions${typed ? ", config: CONFIG_HELLO" : ""}${query ? ", ...queryHello(bounds)" : ""}${controls ? ", ...controlsHello()" : ""} }));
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
} catch${typed || controls ? " (error)" : ""} {
  console.error(${typed || controls ? "error?.message === STALE_BOUNDS ? STALE_BOUNDS : " : ""}"Native game agent failed. Check the approved bounds, permissions, game data and system packages.");
  process.exitCode = 1;
}
`;
}
