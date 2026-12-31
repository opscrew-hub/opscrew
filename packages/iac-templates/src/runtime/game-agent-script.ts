import {
  type DockerCommandRconProtocol,
  GAME_CONFIG_LIMITS,
  GAME_RCON_PASSWORD_MIN_LENGTH,
  type GameConfigFormat,
  type GameRconDialectId,
  type GameServerAgent,
} from "@opscrew/plan-schema";
import {
  GAME_CONFIG_SCRIPT,
  GAME_CONTROLS_SCRIPT,
  GAME_QUERY_SCRIPT,
  GAME_RCON_DIALECT_SCRIPTS,
  GAME_RCON_SCRIPT,
} from "@opscrew/server-agent";
import { CONSOLE_RELAY_PIPE, CONSOLE_RELAY_REPLY } from "./console-relay-script";
import { START_SECRETS } from "./game-start-secrets";

/**
 * Feature 091's new mode (plan.md D7): `rcon.protocol`, `rcon.dialect` or `controls`, and #666's
 * `rcon.commands` and `rcon.zeroId`, whose replies need its receipts. Only then do the bounds take version 3 and the
 * agents render their controls mode. On
 * bare metal (`native`) any `rcon` does: #600's, whose protocol may be left out.
 */
export function usesControls(agent: GameServerAgent, native = false): boolean {
  return (
    (native && agent.rcon !== undefined) ||
    agent.rcon?.protocol !== undefined ||
    agent.rcon?.dialect !== undefined ||
    agent.rcon?.commands !== undefined ||
    agent.rcon?.zeroId !== undefined ||
    agent.controls !== undefined
  );
}

/** Shared recursive value redaction. Each runtime supplies its own secrets and output patterns. */
export const GAME_REDACTOR = `
function redactString(rawText, maxLen) {
  let text = String(rawText);
  for (const secret of secretValues) {
    if (secret.length < 8) continue;
    text = text.split(secret).join("[REDACTED]");
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret && escaped.length >= 8) {
      text = text.split(escaped).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (_m, prefix) => (prefix ? \`\${prefix}[REDACTED]\` : "[REDACTED]"));
  }
  if (typeof maxLen === "number" && text.length > maxLen) {
    text = \`\${text.slice(0, maxLen)}...[truncated]\`;
  }
  return text;
}

function redactValue(value, maxLen) {
  if (typeof value === "string") return redactString(value, maxLen);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, maxLen));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = redactValue(v, maxLen);
    }
    return out;
  }
  return value;
}`;

/**
 * The masking of a private key a game's console holds over several lines, written into both
 * agents: a full line by its length (PEM 64, OpenSSH 70, older tools 76), and the lines after a
 * full or a first one by what came before them. The lines are redacted already; one stays one.
 */
export const GAME_KEY_LINES = String.raw`
const KEY_LINE = /(?<=^|[^\w+/]|\\n|\x1b\[[\d;]*m)(?<!sha384-)(?:[A-Za-z0-9+/=]{76}|[A-Za-z0-9+/=]{70}|[A-Za-z0-9+/=]{64})(?![\w+/=])/g;
const KEY_LAST = /(?<=^|[^\w+/]|\x1b\[[\d;]*m)(?<!sha384-|\x1b\[[\d;]{0,20})[A-Za-z0-9+/]{1,75}={0,2}(?=(?:["',;\s\]}]|\x1b\[[\d;]*m)*$)/;
function maskKeyLines(lines) {
  const mixed = (run) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[\d=]/.test(run);
  let near = 0;
  return lines.map((line) => {
    let key = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(line);
    let shown = line.replace(KEY_LINE, (run) => {
      if (!mixed(run)) return run;
      key = true;
      return "[REDACTED]";
    });
    if (!key && near > 0) {
      shown = line.replace(KEY_LAST, (run) => {
        if (near === 4 ? /^(?:[A-Z]?[a-z]+|[A-Z]+|\d+)$/.test(run) : !mixed(run)) return run;
        key = run.length >= 40;
        near = 0;
        return "[REDACTED]";
      });
    }
    near = key ? 4 : line.includes("-----END ") ? 0 : near - 1;
    return shown;
  });
}`;

/**
 * Script source of the shared config-edit checks, written into both agents.
 *
 * The path rule keeps files that a shell, tmux or the system reads out of the grants: LinuxGSM
 * sources its `lgsm` and `config-lgsm` folders and keeps secrets in `secrets-*` files, and in a
 * LinuxGSM image the data folder is the game user's home, where dotfiles, `pip.conf` and the
 * `tmux`, `environment.d`, `systemd`, `user-tmpfiles.d`, `.config/containers`, `pip`/`.pip` and
 * `gnupg`/`.gnupg` folders are read as commands or settings. Such a file is never edited or read as
 * a build marker.
 *
 * The value rule keeps an edit on its one line and keeps `$` and backticks from expanding: text or
 * a finite number (written with `String(n)`), at most 1024 characters, no control characters or
 * line separators, no `;` (Source `.cfg` files run what follows it as another console command),
 * and no backslash at the end, which would continue the line. In an `.ini` file a value also
 * follows the server agent's rules for INI values (`INI_NOT_WRITABLE` and `joinedLines` there). It doesn't make a
 * value safe for a shell; the path rule keeps shell-read files out.
 */
export const GAME_CONFIG_EDIT_CHECKS = String.raw`
const NOT_GAME_FILE = /(?:^|\/)(?:lgsm|config-lgsm|tmux|environment\.d|systemd|user-tmpfiles\.d|\.config\/containers|\.?pip|\.?gnupg)\/|(?:^|\/)(?:(?:secrets-|\.)[^\/]*|pip\.conf)$/i;
const CONFIG_CONTINUED = /\0|\\(?:\r?\n|$)|\r(?!\n)/;
const CONFIG_VALUE_REFUSED = /[\x00-\x1f\x7f-\x9f\u2028\u2029$\`;]|\\$/;
const INI_VALUE_REFUSED = /[{}]|\\$|\|(?:\s*\[|[^|]*=)/;
const CONFIG_VALUE_RULE = "text or a finite number of up to 1024 characters on one line, without control characters, $, \` or ;, and not ending in \\ (in an .ini file also without { or }, and without = or [ after a |)";
const isIniFile = (file) => /\.ini$/i.test(file);
function validConfigValue(file, value) {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  return typeof text === "string" && text.length <= 1024 && !CONFIG_VALUE_REFUSED.test(text) &&
    !(isIniFile(file) && INI_VALUE_REFUSED.test(text));
}
// Whether a line continues on the next one; in an .ini file also by a { outside quotes.
function continuesLines(file, text) {
  if (CONFIG_CONTINUED.test(text)) return true;
  return isIniFile(file) && text.split("\n").some((line) => {
    let depth = 0;
    let quoted = false;
    for (let at = 0; at < line.length; at++) {
      const char = line[at];
      if (quoted && char === "\\" && /["\\]/.test(line[at + 1] || "")) at++;
      else if (char === '"') quoted = !quoted;
      else if (!quoted && char === "{") depth++;
      else if (!quoted && char === "}" && depth > 0) depth--;
      else if (!quoted && depth > 0 && char === "/" && line[at + 1] === "/") return true;
    }
    return depth > 0;
  });
}`;

/**
 * The pinned backup (feature 101), written into both agents: an option of `world-backup` and
 * `game-update` that keeps the backup they take through rotation, within `maxCount`. The record is
 * `.pin.json` beside the backups. Each agent defines `BACKUP_ID` and `writeAtomic` itself.
 */
export const GAME_BACKUP_PIN = String.raw`
const PIN_FILE = ".pin.json";
const PIN_MIN_SECONDS = 60;
const PIN_MAX_SECONDS = 86400;

// Why a request's pin options are refused, or undefined when they are fine or it has none.
function pinRefusal(bounds, action, request) {
  const { pinSeconds, releasePin } = request;
  if (releasePin !== undefined) {
    if (action !== "world-backup" || pinSeconds !== undefined) {
      return "releasePin goes with world-backup and no other option. Send it alone.";
    }
    return typeof releasePin === "string" && BACKUP_ID.test(releasePin)
      ? undefined : "releasePin must be the backupId of a pinned world backup.";
  }
  if (pinSeconds === undefined) return undefined;
  if (!Number.isInteger(pinSeconds) || pinSeconds < PIN_MIN_SECONDS || pinSeconds > PIN_MAX_SECONDS) {
    return "pinSeconds must be a whole number from " + PIN_MIN_SECONDS + " to " + PIN_MAX_SECONDS + ".";
  }
  return bounds.backupLimits?.maxCount >= 2
    ? undefined
    : "A pinned backup needs backupLimits.maxCount of at least 2, so that later backups still have room. Raise it in the plan and apply it, or send the request without pinSeconds.";
}

// The pin beside the backups in root, or undefined: a record that is missing, unreadable, invalid or
// over, or that names no backup there, is no pin.
function readPin(root, now) {
  let fd;
  try {
    fd = fs.openSync(path.join(root, PIN_FILE), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1024) return undefined;
    const { backupId, until } = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (typeof backupId !== "string" || !BACKUP_ID.test(backupId) || typeof until !== "string") return undefined;
    const end = new Date(until);
    const left = end.getTime() - now;
    return end.toISOString() === until && left > 0 && left <= PIN_MAX_SECONDS * 1000 &&
      fs.lstatSync(path.join(root, backupId)).isDirectory() ? { backupId, until } : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Pins backupId in place of any earlier pin.
function setPin(root, backupId, pinSeconds, now) {
  const replacedPin = readPin(root, now)?.backupId;
  const pinnedUntil = new Date(now + pinSeconds * 1000).toISOString();
  writeAtomic(path.join(root, PIN_FILE), JSON.stringify({ backupId, until: pinnedUntil }) + "\n", 0o600);
  return { pinnedUntil, ...(replacedPin === undefined ? {} : { replacedPin }) };
}

// Drops the pin when it is backupId's. False when that backup isn't pinned.
function dropPin(root, backupId, now) {
  if (readPin(root, now)?.backupId !== backupId) return false;
  fs.rmSync(path.join(root, PIN_FILE));
  return true;
}

// The backups in root: real folders with a backup's exact name. Nothing else there is the agent's.
function listBackups(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && BACKUP_ID.test(entry.name)).map((entry) => entry.name);
}

// The oldest backups to remove so that maxCount remain: never the newest one, just taken, nor the
// pinned one, which counts too. With room for one copy alone, no pin holds.
function backupsToPrune(root, newest, maxCount, now) {
  const pinned = maxCount >= 2 ? readPin(root, now)?.backupId : undefined;
  const names = listBackups(root);
  return names.filter((name) => name !== newest && name !== pinned).sort()
    .slice(0, Math.max(0, names.length - maxCount));
}

// The hello's pin capability. updates: whether a game-update can pin its backup.
function pinHello(bounds, updates) {
  const pins = bounds.allowedActions.includes("world-backup") ||
    (updates && bounds.allowedActions.includes("game-update"));
  return pins && bounds.backupLimits?.maxCount >= 2 ? { backupPin: { maxSeconds: PIN_MAX_SECONDS } } : {};
}`;

/** Shared key=value patch, after each backend has validated the path, keys and values. */
export const GAME_CONFIG_PATCH = `
  // The final newline ends the last line; it starts no empty one.
  const lines = current.length === 0 ? [] : current.replace(/\\r?\\n$/, "").split(/\\r?\\n/);
  const remaining = new Map(Object.entries(updates || {}));
  const next = lines.map((line) => {
    const idx = line.indexOf("=");
    if (idx <= 0 || line.trimStart().startsWith("#")) return line;
    const key = line.slice(0, idx).trim();
    if (!remaining.has(key)) return line;
    const val = String(remaining.get(key)).replace(/[\\r\\n\\0]/g, "");
    remaining.delete(key);
    return \`\${key}=\${val}\`;
  });
  for (const [key, val] of remaining.entries()) {
    next.push(\`\${key}=\${String(val).replace(/[\\r\\n\\0]/g, "")}\`);
  }`;

/**
 * What a typed-mode agent announces in its hello (spec FR-8931): the protocol of typed
 * `config-edit` requests and the version of the fragment's adapter for each format, which its
 * replies name too (`json@1`). `readPointers` is the most fields a read may name in `pointers`,
 * and `newFiles` has the formats whose missing file a patch creates (spec FR-8988).
 */
export const GAME_CONFIG_CAPABILITY = {
  protocol: 1,
  formats: {
    json: 1,
    ini: 2,
    properties: 1,
    keyvalue: 1,
    cvars: 1,
    xml: 1,
    yaml: 1,
    armacfg: 1,
    sii: 1,
    toml: 1,
    lua: 1,
    unturned: 1,
    miniyaml: 1,
  } satisfies Record<GameConfigFormat, number>,
  readPointers: GAME_CONFIG_LIMITS.fieldsPerRequest,
  newFiles: [
    "ini",
    "properties",
    "keyvalue",
    "cvars",
    "yaml",
    "armacfg",
    "toml",
    "unturned",
    "miniyaml",
  ],
} as const;

/** Typed mode's modules: the fragment loads Node's built-ins with `require`. */
const TYPED_IMPORTS = `import { createRequire } from "node:module";
`;

/**
 * The fragment and its `require`, right after the imports. Read at render time only, so modules
 * that load this one without typed mode never touch `GAME_CONFIG_SCRIPT`.
 */
const typedFragment = (): string => `
// Typed config-edit (feature 089): OpsCrew's config adapters and edit core, which set only
// globalThis.OpsCrewGameConfig and load Node's built-ins with require.
const require = createRequire(import.meta.url);
${GAME_CONFIG_SCRIPT.replace(/\n$/, "")}
const TYPED_CONFIG = globalThis.OpsCrewGameConfig;
const CONFIG_CAPABILITY = ${JSON.stringify(GAME_CONFIG_CAPABILITY)};
`;

/** The typed requests' routes, after the legacy `applyConfigEdit`. */
const TYPED_ROUTES = `
// Typed config-edit (feature 089): read, patch and rollback of the typed entries' granted fields.
// One edit core per bounds, so one per agent start, with a revision key kept in memory only; it
// refuses a second change at once (busy), and the recovery copies stay in RECOVERY_ROOT, which
// only this container mounts.
const CONFIG_REVISION_KEY = randomBytes(32);
// A config-edit request's own keys: the typed ones, and the legacy path and updates, which the
// edit core refuses beside op. Any other key of the message (its envelope) stays here.
const CONFIG_REQUEST_KEYS = ["action", "op", "file", "root", "pointers", "revision", "set", "path", "updates"];
const TYPED_OPS = ["read", "patch", "rollback"];
const configEditors = new WeakMap();

function typedConfigEntries(bounds) {
  return (bounds.writableConfigs || []).filter((entry) => Array.isArray(entry.fields));
}

function typedConfigEditor(bounds) {
  let editor = configEditors.get(bounds);
  if (editor === undefined) {
    editor = TYPED_CONFIG.createGameConfigEditor({
      entries: typedConfigEntries(bounds),
      files: TYPED_CONFIG.nodeConfigFiles({ dataRoot: DATA_ROOT, recoveryRoot: RECOVERY_ROOT }),
      revisionKey: CONFIG_REVISION_KEY,
      // The secrets the agent knows at each request: its token and the game's environment.
      checks: {
        get knownSecrets() {
          return [...secretValues];
        },
        redact: (text) => redactString(text),
      },
    });
    configEditors.set(bounds, editor);
  }
  return editor;
}

// A typed request: only its own keys reach the edit core, never the message's envelope. A patch or
// a rollback is refused with busy while a game-update runs; a read is still served. Every request,
// answered or refused, appends one audit entry, which never holds a value.
async function handleTypedConfig(bounds, request, requestId, info) {
  const op = TYPED_OPS.includes(request.op) ? request.op : undefined;
  const typed = { requestId };
  for (const key of CONFIG_REQUEST_KEYS) {
    if (Object.hasOwn(request, key)) typed[key] = request[key];
  }
  // Every file here is in the game's data: a request for another root finds none.
  const entry = (request.root ?? "data") !== "data" ? undefined
    : typedConfigEntries(bounds).find((candidate) => candidate.path === request.file);
  const file = entry === undefined ? {} : { file: entry.path };
  if ((op === "patch" || op === "rollback") && updateInFlight) {
    appendAudit({ requestId, action: "config-edit", op, ...file, outcome: "refused", code: "busy" });
    return {
      ok: false,
      requestId,
      op,
      code: "busy",
      error: "A game update is in progress, and the agent changes no config file meanwhile. Try again when it ends.",
    };
  }
  // Unknown counts as running: a file the game rewrites is then left alone.
  const running = info?.State?.Running !== false;
  let result;
  try {
    result = await typedConfigEditor(bounds).handle(typed, { running });
  } catch (err) {
    appendAudit({
      requestId,
      action: "config-edit",
      op,
      ...file,
      outcome: "failed",
      reason: redactString(err instanceof Error ? err.message : String(err)),
    });
    return {
      ok: false,
      requestId,
      op,
      error: "The agent couldn't answer this config request because of an unexpected error on the server. Read the file again before another change; if it keeps failing, check docker compose logs opscrew-game-agent in the app's folder on the server.",
    };
  }
  appendAudit(result.audit);
  return result.reply;
}
`;

/** Typed mode's start of `config-edit`: typed requests to the edit core, legacy ones kept off typed files. */
const TYPED_CONFIG_EDIT = `      if (TYPED_CONFIG.isTypedConfigRequest(request)) {
        return await handleTypedConfig(bounds, request, requestId, info);
      }
      if (typedConfigEntries(bounds).some((entry) => entry.path === request.path)) {
        throw new Error(
          \`Config file \${request.path} is granted as a typed file, so the agent changes it only through typed requests: read it with op "read", then send op "patch" with the revision.\`,
        );
      }
`;

/** Typed mode's check of the bounds' version: only version 2 bounds, with a plain error. */
const TYPED_VERSION_CHECK = `  if (parsed.schemaVersion !== 2) {
    throw new Error(
      \`Refusing to start: the bounds manifest at \${BOUNDS_PATH} has schema version \${JSON.stringify(parsed.schemaVersion)}, and this agent, which serves typed config grants, loads only version 2: the bounds and the agent come from different plans. Apply the newest plan (opscrew provision), then deploy again.\`,
    );
  }
`;

/**
 * The game query fragment, right after typed mode's (feature 090). Read at render time only, so
 * modules that load this one without query mode never touch `GAME_QUERY_SCRIPT`.
 */
const queryFragment = (): string => `
// Game query (feature 090): OpsCrew's A2S_INFO client, which sets only globalThis.OpsCrewGameQuery
// and reaches nothing but the UDP socket maker the agent hands it.
${GAME_QUERY_SCRIPT.replace(/\n$/, "")}
const GAME_QUERY = globalThis.OpsCrewGameQuery;
`;

/** Query mode's host: the game's Compose service, on `game-query`, which only it and the agent join. */
const QUERY_HOST_LINE = `// The game's query port, by its Compose service's name (on game-query, which only it and the agent join).
const QUERY_HOST = SERVICE;
`;

/**
 * The game query's helpers both agents share (feature 090): the query made from the bounds, the
 * sample for `status` and the hello's capability. Each agent defines `GAME_QUERY`, `QUERY_HOST`
 * and `dgram` before it.
 */
export const GAME_QUERY_HELPERS = `// Game query (feature 090): the bounds name the protocol and the port, never a request. One query
// per bounds, so one per agent start, made inside a try: a bad query in the bounds reads as
// unsupported and never fails status. The fragment shares one frozen sample in its reuse window;
// each reply gets its own copy.
const QUERY_PROTOCOL_NAME = /^[a-z0-9-]{1,32}$/;
const gameQueries = new WeakMap();

function gameQueryOf(bounds) {
  if (!gameQueries.has(bounds)) {
    let query;
    try {
      const { protocol, port } = bounds.query;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("The bounds' query port must be an integer from 1 to 65535.");
      }
      query = GAME_QUERY.createGameQuery({
        query: { protocol, port },
        host: QUERY_HOST,
        createSocket: (type) => dgram.createSocket(type),
        now: () => Date.now(),
      });
    } catch {
      query = undefined;
    }
    gameQueries.set(bounds, query);
  }
  return gameQueries.get(bounds);
}

// The protocol a sample and the hello name: the bounds', when it is a protocol name at all.
function queryProtocolOf(bounds) {
  const protocol = bounds.query?.protocol;
  return typeof protocol === "string" && QUERY_PROTOCOL_NAME.test(protocol) ? protocol : "unknown";
}

async function gameQuerySample(bounds, running) {
  const query = gameQueryOf(bounds);
  if (query === undefined) {
    return {
      v: 1,
      protocol: queryProtocolOf(bounds),
      state: "unsupported",
      sampledAt: new Date().toISOString(),
    };
  }
  return { ...(await query.sample(running)) };
}

// The hello's query capability, only with a query in the bounds.
function queryHello(bounds) {
  return bounds.query === undefined ? {} : { query: { v: 1, protocol: queryProtocolOf(bounds) } };
}`;

/** Query mode's sample for `status` and its hello, after the config routes. */
const QUERY_ROUTES = `
${GAME_QUERY_HELPERS}
`;

/** Query mode's `status`, with a query in the bounds: the sample after the fields it had. */
const QUERY_STATUS = `      if (bounds.query !== undefined) {
        // Only a running game is queried. The sample can only add query: ok, status and image
        // stay as they are, and the audit records its state alone.
        const sample = await gameQuerySample(bounds, state === "running");
        appendAudit({ requestId, action, outcome: "ok", query: sample.state });
        return { ok: true, requestId, status: state, image: redactString(info?.Image || ""), ...statusClock(info), query: sample };
      }
`;

/**
 * The legacy Source RCON client (ADR 0043, 2026-12-11 amendment): one connection, one command and
 * its first answer. Rendered only without feature 091's fields, so those plans keep their bytes
 * (plan.md D2, D7); controls mode reaches RCON through the fragment's adapters instead.
 */
const LEGACY_RCON_CLIENT = `// A Source RCON packet (Valve's framing): size, id, type, the body and two NULs, little-endian.
function rconPacket(id, type, body) {
  const text = Buffer.from(body, "utf8");
  const packet = Buffer.alloc(14 + text.length);
  packet.writeInt32LE(10 + text.length, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  text.copy(packet, 12);
  return packet;
}

// One command on its own connection to the game's RCON: log in (type 3), send the command (type
// 2), take the first packet that answers it (type 0, the command's id) and close. A refused login
// (an answer with id -1), a malformed or oversized packet, a closed connection or no answer within
// RCON_TIMEOUT_MS is an error.
function rconCommand(port, password, command) {
  const AUTH_ID = 1;
  const EXEC_ID = 2;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: RCON_HOST, port });
    let settled = false;
    let authed = false;
    let buffer = Buffer.alloc(0);
    const finish = (err, reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(reply);
    };
    const timer = setTimeout(
      () => finish(new Error(\`The game's RCON gave no answer within \${RCON_TIMEOUT_MS / 1000} seconds, so the command may not have reached the game.\`)),
      RCON_TIMEOUT_MS,
    );
    socket.on("connect", () => socket.write(rconPacket(AUTH_ID, 3, password)));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (!settled && buffer.length >= 4) {
        const size = buffer.readInt32LE(0);
        if (size < 10 || size > RCON_MAX_BODY_BYTES + 10) {
          finish(new Error(\`The game's RCON sent a malformed or oversized packet (\${size} bytes, at most \${RCON_MAX_BODY_BYTES + 10}), so its answer was not read.\`));
          return;
        }
        if (buffer.length < 4 + size) return;
        // Every packet ends with two NULs: the body's terminator and the empty string's.
        if (buffer[4 + size - 2] !== 0 || buffer[4 + size - 1] !== 0) {
          finish(new Error(\`The game's RCON sent a malformed packet (it does not end with the two NUL bytes RCON packets end with), so its answer was not read.\`));
          return;
        }
        const id = buffer.readInt32LE(4);
        const type = buffer.readInt32LE(8);
        const body = buffer.toString("utf8", 12, 4 + size - 2);
        buffer = buffer.subarray(4 + size);
        if (!authed) {
          // Source games send an empty answer (type 0) before the login's (type 2).
          if (type !== 2) continue;
          if (id !== AUTH_ID && id !== -1) {
            finish(new Error(\`The game's RCON answered the login with an unexpected id (\${id}), so the command was not sent. Check that the port in gameServer.agent.rcon.port is the game's RCON port.\`));
            return;
          }
          if (id === -1) {
            finish(new Error(\`The game's RCON refused the password in the game's environment. Check that the game reads RCON's password from the variable gameServer.agent.rcon.passwordVar names.\`));
            return;
          }
          authed = true;
          socket.write(rconPacket(EXEC_ID, 2, command));
        } else if (type === 0 && id === EXEC_ID) {
          finish(undefined, body);
        }
      }
    });
    socket.on("error", (err) => finish(new Error(\`The agent could not reach the game's RCON on port \${port} (\${err.code || err.message}). Check that the game is running and listens for RCON on that port.\`)));
    socket.on("close", () => finish(new Error("The game's RCON closed the connection before it answered the command.")));
  });
}

`;

/** The game's answer as a reply: redacted, and without a part of RCON's password at its end. */
const RCON_REPLY = `function rconReply(answer, password) {
  // A game can answer with its start parameters.
  const text = redactString(maskStartSecrets(String(answer)));
  // Quotes and whitespace may follow the part.
  for (let end = text.length; end >= 4; end--) {
    for (let length = Math.min(password.length, end); length >= 4; length--) {
      if (text.endsWith(password.slice(0, length), end)) return \`\${text.slice(0, end - length)}[REDACTED]\${text.slice(end)}\`;
    }
    if (!/[\\s"'\\x60]/.test(text.charAt(end - 1))) break;
  }
  return text;
}
`;

/** `console-command` over the legacy client: today's reply and audit entry (spec FR-9133). */
const LEGACY_RCON_CONSOLE = `      if (bounds.console === "rcon") {
        // ok: the game's RCON answered the command. The audit keeps the answer's length alone.
        let answer;
        let password;
        try {
          password = rconPassword(bounds, info);
          answer = await rconCommand(bounds.rcon.port, password, rawCmd);
        } catch (err) {
          const reason = redactString(err instanceof Error ? err.message : String(err));
          appendAudit({
            requestId,
            action,
            command: redactString(rawCmd),
            delivery: "rcon",
            outcome: "failed",
            reason,
          });
          return { ok: false, requestId, delivery: "rcon", error: reason };
        }
        appendAudit({
          requestId,
          action,
          command: redactString(rawCmd),
          delivery: "rcon",
          outcome: "ok",
          replyLength: answer.length,
        });
        return { ok: true, requestId, delivery: "rcon", reply: rconReply(answer, password) };
      }
`;

/** The legacy client's limits; controls mode takes the fragment's (`RCON_LIMITS`). */
const LEGACY_RCON_LIMITS = "const RCON_TIMEOUT_MS = 5_000;\nconst RCON_MAX_BODY_BYTES = 4096;\n";

/** `main`'s own rate window; controls mode keeps it at module level, where controls read it. */
const LOCAL_RATE_WINDOW = "  let windowStart = Date.now();\n  let windowCount = 0;\n";

/**
 * Controls mode's fragment, after typed mode's, which already defines `require` when both render.
 * Read at render time only, so modules that load this one without controls mode never touch
 * `GAME_CONTROLS_SCRIPT`. Embeds at most one per-dialect fragment (T9138): none when `dialect`
 * is absent.
 */
const controlsFragment = (typed: boolean, dialect?: GameRconDialectId): string => {
  const dialectScript = dialect === undefined ? undefined : GAME_RCON_DIALECT_SCRIPTS[dialect];
  if (dialect !== undefined && dialectScript === undefined) {
    throw new Error(`No generated RCON dialect fragment for "${dialect}".`);
  }
  return `
// Game controls and RCON (feature 091): OpsCrew's RCON adapters and control core${dialect === undefined ? "" : `, plus the ${dialect} dialect`}, which
// set only globalThis.OpsCrewGameControls and load Node's built-ins with require.
${typed ? "" : "const require = createRequire(import.meta.url);\n"}${GAME_CONTROLS_SCRIPT.replace(/\n$/, "")}
${dialectScript === undefined ? "" : `${dialectScript.replace(/\n$/, "")}\n`}const GAME_CONTROLS = globalThis.OpsCrewGameControls;
`;
};

/** Rust's client takes the `ws` package's interface: this gives it Node's own WebSocket. */
const RCON_WEB_SOCKET = `
// Node's WebSocket for RCON's client. An error says nothing of the address, which has the password.
class RconWebSocket {
  constructor(url) {
    this.socket = new WebSocket(url);
  }
  on(event, listener) {
    this.socket.addEventListener(event, (got) => {
      listener(event === "message" ? got.data : event === "error" ? new Error("connection failed") : undefined);
    });
  }
  send(text) {
    this.socket.send(text);
  }
  terminate() {
    this.socket.close();
  }
}
`;

/** A protocol the Docker agent speaks through the bare-metal agent's client; `source` with `zeroId`. */
type RconClient = DockerCommandRconProtocol | "source";

/**
 * With `rcon.commands` in one of the bare-metal protocols (#666), or a game with `zeroId`: the
 * bare-metal agent's clients, after controls mode's fragment, which defines `require`.
 */
const rconClientFragment = (client: RconClient): string => `
// RCON over ${client} (#666): the clients of OpsCrew's agent for games without Docker, which set only
// globalThis.OpsCrewGameRcon.
${GAME_RCON_SCRIPT.replace(/\n$/, "")}
const GAME_RCON = globalThis.OpsCrewGameRcon;
${client === "webrcon" ? RCON_WEB_SOCKET : ""}`;

/** Controls mode's check of the bounds: only version 3, then RCON and the controls (plan.md D1). */
const CONTROLS_VERSION_CHECK = `  if (parsed.schemaVersion !== 3) {
    throw new Error(
      \`Refusing to start: the bounds manifest at \${BOUNDS_PATH} has schema version \${JSON.stringify(parsed.schemaVersion)}, and this agent, which serves game controls and RCON protocols, loads only version 3: the bounds and the agent come from different plans. Apply the newest plan (opscrew provision), then deploy again.\`,
    );
  }
  checkControlBounds(parsed);
`;

/** Controls mode's route for a control, before the actions' check: `control` is no action. */
const CONTROL_ROUTE = `  // A control is no action: the controls in the bounds are its grant (spec FR-9143).
  if (action === "control") return await handleControl(bounds, request, requestId);
  // Every entry here comes after the action's work, or refuses it: one the log can't take, as on a
  // full disk, never hides what the action did.
  const appendAudit = appendLastAudit;
`;

/** The audit log's write. */
const AUDIT_WRITE = `    fs.writeSync(fd, line, undefined, "utf8");
`;

/** Controls mode's: a disk that fills up can take a part of an entry, which counts as none. */
const AUDIT_WRITE_CHECKED = `    const written = fs.writeSync(fd, line, undefined, "utf8");
    if (written !== Buffer.byteLength(line)) throw new Error("The action log took only a part of the entry.");
`;

/** With `commands` (#666), the grant that sends `console-command` over RCON beside `console: rcon`. */
const orCommands = (commands: boolean): string =>
  commands ? ' || (bounds.console === "linuxgsm" && bounds.rcon?.commands === true)' : "";

/** Controls mode's `console-command` over RCON: the adapter of the bounds' protocol, with receipts. */
const controlsRconConsole = (
  commands: boolean,
): string => `      if (bounds.console === "rcon"${orCommands(commands)}) return await rconConsoleCommand(bounds, info, requestId, rawCmd);
`;

/** #666's check of the bounds: `rcon.commands` is `true` beside `console: linuxgsm`, or absent. */
const COMMANDS_CHECK = `  if (rcon?.commands !== undefined && (rcon.commands !== true || bounds.console !== "linuxgsm")) {
    throw new Error(
      \`Refusing to start: the bounds manifest at \${BOUNDS_PATH} has rcon.commands without console: linuxgsm. Apply the newest plan (opscrew provision), then deploy again.\`,
    );
  }
`;

/**
 * #666's reply: the game's whole answer, its packets joined, masked first and cut only then to
 * 16 KiB, never inside a character, with `truncated: true` when a part is missing.
 */
const RCON_WHOLE_REPLY = `const MAX_RCON_REPLY_BYTES = 16_384;

function rconWholeReply(answer, password) {
  const reply = rconReply(answer, password);
  const bytes = Buffer.from(reply, "utf8");
  if (bytes.length <= MAX_RCON_REPLY_BYTES) return { reply };
  let end = MAX_RCON_REPLY_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { reply: bytes.toString("utf8", 0, end), truncated: true };
}

`;

/** What FiveM's silence can mean too: its server drops messages after a few wrong passwords (T9141). */
export const FIVEM_SILENT =
  "After several wrong passwords FiveM gives no answer at all for a while, so this can also mean that the password is wrong: compare rcon_password in server.cfg with RCON's. ";

/** What a login 7 Days to Die doesn't answer can mean too: it refuses only the first wrong password. */
export const TELNET_SILENT =
  "After a first wrong password 7 Days to Die doesn't answer later ones, so this can also mean that the password is wrong: compare TelnetPassword in the game's config with RCON's. ";

/** What a connection Rust doesn't take can mean too: it closes one with a wrong password at once. */
export const RUST_CLOSED =
  "Rust closes a connection with a wrong password without a word, so this can also mean that the password is wrong: compare rcon.password in the game's start parameters with RCON's. ";

/** FiveM's, in the Docker agent's reply. */
const FIVEM_SILENCE = `    if (result.code === "timeout-after-send") {
      return "The command reached the game's RCON, but no answer came in time, so it may have run. ${FIVEM_SILENT}Check the game before you send it again; the agent never sends a command twice.";
    }
`;

/** #666's reason for an answer past what the adapter joins: the command left all the same. */
const OVERSIZED_ANSWER = `    if (result.code === "oversized") {
      return "The command reached the game's RCON, but the answer was too long for the agent to take, so it may have run. Check the game before you send it again; the agent never sends a command twice.";
    }
`;

/** The rest of `rconAdapterOf`: controls mode's own adapters, by the bounds' protocol. */
const OWN_ADAPTER = `  return GAME_CONTROLS.createRconAdapter({
    protocol: bounds.rcon.protocol ?? "source",
    host: RCON_HOST,
    port: bounds.rcon.port,
  });
}
`;

/**
 * The same for the one protocol of a script with {@link rconClientFragment}. Each step of a session
 * gets a connection of its own and no step ends by an id: with `zeroId` a late answer to one command
 * looks like the next one's, and here it finds its connection closed. The client's pause ends every
 * answer, whatever `endProbe` or `complete` a step names, and one cut short is `truncated`.
 */
const clientAdapter = (
  client: RconClient,
): string => `  return GAME_CONTROLS.createCommandSessionAdapter("${client}", (command, password) =>
    GAME_RCON.runCommand({
      protocol: "${client}",
      host: RCON_HOST,
      port: bounds.rcon.port,
      mask: (text) => redactString(text),${client === "webrcon" ? "\n      WebSocket: RconWebSocket," : ""}${client === "source" ? "\n      zeroId: true," : ""}
    }, command, password),
  );
}
`;

/** Controls mode's RCON, `console-command` over it, the control core's ports and the hello. */
const controlsRoutes = (commands: boolean, client?: RconClient): string => `
// Game controls and RCON (feature 091, plan.md D2, D4): the bounds name RCON's protocol, dialect
// and port and the granted controls, never a request. Each RCON session opens its own socket,
// logs in once and never sends a command twice.
// The WebSocket loop's 60-a-minute window, which controls share without counting again.
let windowStart = Date.now();
let windowCount = 0;
// The game container's inspect at the latest control: RCON's state and whether the game runs.
let latestGameInfo;
// The StartedAt of the game container whose RCON refused the password: no login until it changes.
let rconRefusedAt;
const RCON_PASSWORD_RULE = /^[A-Za-z0-9]{24,128}$/;
const controlDispatchers = new WeakMap();

// The D1 table again at start: a protocol and a dialect this agent speaks, the dialect's own
// protocol, and RCON for console-command or a dialect's controls. Anything else keeps it down.
function checkControlBounds(bounds) {
  const rcon = bounds.rcon;
${commands ? COMMANDS_CHECK : ""}  const dialects = GAME_CONTROLS.dialects;
  const protocol = rcon?.protocol ?? "source";
  const rconFits =
    rcon === undefined
      ? bounds.console !== "rcon"
      : ${client === undefined ? "GAME_CONTROLS.protocols.includes(protocol)" : `protocol === "${client}"${client === "source" ? " &&\n        rcon.zeroId === true" : ""}`} &&
        Number.isInteger(rcon.port) &&
        rcon.port >= 1 &&
        rcon.port <= 65535 &&
        typeof rcon.passwordVar === "string" &&
        (rcon.dialect === undefined
          ? bounds.console === "rcon"${orCommands(commands)}
          : Object.hasOwn(dialects, rcon.dialect) &&
            dialects[rcon.dialect].docker === true &&
            dialects[rcon.dialect].protocol === protocol);
  if (!rconFits || (bounds.controls !== undefined && !Array.isArray(bounds.controls))) {
    throw new Error(
      \`Refusing to start: the bounds manifest at \${BOUNDS_PATH} names RCON settings or controls this agent doesn't run together. Apply the newest plan (opscrew provision), then deploy again.\`,
    );
  }
}

// RCON's password: the game's own variable from its inspect, as the legacy client reads it, and
// only 24 to 128 letters and digits, as OpsCrew generates it. Anything else sends nothing.
function controlsRconPassword(bounds, info) {
  const password = rconPassword(bounds, info);
  if (!RCON_PASSWORD_RULE.test(password)) {
    throw new Error(
      \`RCON's password in \${bounds.rcon.passwordVar} isn't 24 to 128 letters and digits, so the agent won't use it. Leave \${bounds.rcon.passwordVar} to OpsCrew, which generates it, and run opscrew provision again.\`,
    );
  }
  return password;
}

// RCON's state (spec FR-9115): refused after a refused login until the game's container starts
// again (its StartedAt changes), so the agent never tries the password twice; off without RCON.
function rconState(bounds, info) {
  if (bounds.rcon === undefined) return "off";
  const startedAt = info?.State?.StartedAt;
  if (rconRefusedAt !== undefined && typeof startedAt === "string" && startedAt !== rconRefusedAt) {
    rconRefusedAt = undefined;
  }
  return rconRefusedAt === undefined ? "ready" : "refused";
}

function noteRconLogin(result, info) {
  ${client === "webrcon" ? "// Rust closes the connection on a wrong password, sometimes only after the command.\n  " : ""}if (result.code === "login-refused"${client === "webrcon" ? ' || result.code === "closed-after-send"' : ""}) rconRefusedAt = info?.State?.StartedAt ?? "";
}

function rconAdapterOf(bounds) {
${client === undefined ? OWN_ADAPTER : clientAdapter(client)}
// Reads a dialect's local ban list file (at most 1 MiB, regular file, no links) from DATA_ROOT.
function readBanListFileSync(relativeFile) {
  try {
    const target = path.join(DATA_ROOT, relativeFile);
    const fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) return { ok: false, code: "not-regular-file" };
      if (st.size > 1_048_576) return { ok: false, code: "too-large" };
      const buf = Buffer.alloc(st.size + 1);
      const got = fs.readSync(fd, buf, 0, buf.length, 0);
      if (got !== st.size) return { ok: false, code: "read-failed" };
      return { ok: true, text: buf.subarray(0, st.size).toString("utf8") };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { ok: false, code: err?.code === "ENOENT" ? "missing-file" : "read-failed" };
  }
}

function banListFilePresent(relativeFile) {
  try {
    const st = fs.lstatSync(path.join(DATA_ROOT, relativeFile));
    return st.isFile() && st.nlink === 1 && st.size <= 1_048_576;
  } catch {
    return false;
  }
}

// The bounds' dialect over its adapter, names redacted before they leave; undefined without one.
function rconDialectOf(bounds) {
  if (bounds.rcon?.dialect === undefined) return undefined;
  const spec = GAME_CONTROLS.dialects[bounds.rcon.dialect];
  const banListFile = spec?.banListFile;
  return GAME_CONTROLS.createRconDialect(bounds.rcon.dialect, {
    adapter: rconAdapterOf(bounds),
    redact: (text) => redactString(text),
    ...(banListFile !== undefined
      ? {
          readBanListFile: async () => readBanListFileSync(banListFile),
          hasBanListFile: () => banListFilePresent(banListFile),
        }
      : {}),
  });
}

// Why a console-command over RCON didn't go through, and what to do next. With unknown it may
// have run, so the owner checks the game before sending it again.
function rconConsoleError(bounds, result) {
  if (result.receipt === "unknown") {
${commands || client !== undefined ? OVERSIZED_ANSWER : ""}${client === "fivem" ? FIVEM_SILENCE : ""}    return "The command reached the game's RCON, but no answer came in time, so it may have run. Check the game (its console log or its state) before you send it again; the agent never sends a command twice.";
  }
  const port = bounds.rcon.port;
  let why;
  switch (result.code) {
    case "login-refused":
      why = "The game refused RCON's password, so the agent logs in again only once the game's container has started again. Check that the game reads RCON's password from the variable gameServer.agent.rcon.passwordVar names, then restart the game.";
      break;
    case "rcon-refused":
      why = "The game refused RCON's password before, so the agent didn't log in again. Restart the game, then try again.";
      break;
    case "login-timeout":
      why = \`The game's RCON on port \${port} didn't answer the login. ${client === "telnet" ? TELNET_SILENT : ""}Check that RCON is on in the game and speaks the protocol gameServer.agent.rcon.protocol names.\`;
      break;
    case "malformed":
    case "oversized":
      why = \`The game's RCON on port \${port} answered with a packet the agent couldn't read. Check that the port and gameServer.agent.rcon.protocol are the game's.\`;
      break;
    default:
      why = \`The agent could not reach the game's RCON on port \${port}. ${client === "webrcon" ? RUST_CLOSED : ""}Check that the game is running and listens for RCON on that port.\`;
  }
  return \`\${why} Nothing reached the game, so it is safe to send the command again once that is fixed.\`;
}

${commands || client !== undefined ? RCON_WHOLE_REPLY : ""}// console-command over RCON (spec FR-9130, FR-9161): one session with the one command, over the
// adapter of the bounds' protocol, its receipt in the reply and the audit. After a refused login,
// no login until the game starts again. Nothing is sent before the audit log has its requested
// entry; an entry that fails after that never hides what the command did.
async function rconConsoleCommand(bounds, info, requestId, rawCmd) {
  const entry = {
    requestId,
    action: "console-command",
    command: redactString(rawCmd),
    delivery: "rcon",
  };
  const recorded = (fields) => {
    try {
      appendAudit({ ...entry, ...fields });
      return true;
    } catch {
      return false;
    }
  };
  let result;
  let password = "";
  if (rconState(bounds, info) === "refused") {
    result = { receipt: "none", code: "rcon-refused" };
  } else {
    try {
      password = controlsRconPassword(bounds, info);
    } catch (err) {
      const reason = redactString(err instanceof Error ? err.message : String(err));
      recorded({ outcome: "failed", receipt: "none", reason });
      return { ok: false, requestId, delivery: "rcon", receipt: "none", error: reason };
    }
    if (!recorded({ outcome: "requested" })) {
      const error = "The agent couldn't write to its action log, so nothing was sent; free disk space on the server, then try again.";
      return { ok: false, requestId, delivery: "rcon", receipt: "none", code: "audit-unavailable", error };
    }
    const results = await rconAdapterOf(bounds).runSession([{ command: rawCmd${commands ? ', multiPacket: true, endProbe: "quiet-window"' : ""} }], { password });
    result = results[0];
    noteRconLogin(result, info);
  }
  if (result.receipt === "answered" || result.receipt === "acknowledged") {
    const answer = result.answer ?? "";
    recorded({ outcome: "ok", receipt: result.receipt, replyLength: answer.length });
    return {
      ok: true,
      requestId,
      delivery: "rcon",
      receipt: result.receipt,
      ...(result.receipt === "answered" ? ${commands || client !== undefined ? "rconWholeReply(answer, password)" : "{ reply: rconReply(answer, password) }"} : {}),${commands || client !== undefined ? "\n      ...(result.truncated === true ? { truncated: true } : {})," : ""}
    };
  }
  const error = rconConsoleError(bounds, result);
  recorded({ outcome: "failed", receipt: result.receipt, code: result.code, reason: error });
  return { ok: false, requestId, delivery: "rcon", receipt: result.receipt, code: result.code, error };
}

// An action's own entry, after its work: whether the log took it changes nothing in the reply.
function appendLastAudit(entry) {
  try {
    appendAudit(entry);
  } catch {}
}

// The game's RCON for the control core: its state, the dialect's handlers, whether the game runs,
// and one session per control, with the password read from the latest inspect.
function controlRconPort(bounds) {
  if (bounds.rcon === undefined) return undefined;
  return {
    state: () => rconState(bounds, latestGameInfo),
    supports: (handler) => rconDialectOf(bounds)?.supports(handler) === true,
    gameRunning: async () => latestGameInfo?.State?.Running === true,
    run: async (handler, args) => {
      const info = latestGameInfo;
      let password;
      try {
        password = controlsRconPassword(bounds, info);
      } catch (err) {
        const error = redactString(err instanceof Error ? err.message : String(err));
        return { ok: false, receipt: "none", code: "rcon-off", error };
      }
      const reply = await rconDialectOf(bounds).run(handler, args, { password });
      noteRconLogin(reply, info);
      return reply;
    },
  };
}

// A control request (spec FR-9143, plan.md D4): the fragment's control core runs D4's checks in
// order, each refusal sending nothing, then the handler: an action as it runs today, test.ping's
// echo, or the dialect over RCON. One core per bounds, so one control at a time.
async function handleControl(bounds, request, requestId) {
  latestGameInfo = await refreshSecretsFromContainer();
  let dispatch = controlDispatchers.get(bounds);
  if (dispatch === undefined) {
    dispatch = GAME_CONTROLS.createControlDispatcher(bounds, {
      withinRateLimit: () => windowCount <= RATE_LIMIT_MAX_REQUESTS,
      hostBusy: () => updateInFlight,
      runAction: (action, args, id) => handleAction(bounds, { ...args, requestId: id, action }),
      rcon: controlRconPort(bounds),
      audit: (entry) => appendAudit(entry),
    });
    controlDispatchers.set(bounds, dispatch);
  }
  // Whatever the control answers passes the redactor: an action's own error text, an echoed value.
  return redactValue(
    await dispatch({
      requestId,
      controlId: request.controlId,
      controlVersion: request.controlVersion,
      args: request.args,
    }),
  );
}

// The hello's controls and RCON (spec FR-9144): the granted controls this agent can run, by id and
// version, and RCON's protocol, dialect and state.
function controlsHello(bounds) {
  const handlers = GAME_CONTROLS.handlers;
  const dialect = rconDialectOf(bounds);
  const controls = (bounds.controls ?? [])
    .filter((control) => {
      if (!Object.hasOwn(handlers, control.handler)) return false;
      const handler = handlers[control.handler];
      if (handler.action !== undefined) return bounds.allowedActions.includes(handler.action);
      return control.handler === "test.ping" || dialect?.supports(control.handler) === true;
    })
    .map(({ id, version }) => ({ id, version }));
  return { controls, rcon: rconHello(bounds, latestGameInfo) };
}

// RCON's protocol, dialect and state (spec FR-9114, FR-9144), in the hello and in status.
function rconHello(bounds, info) {
  if (bounds.rcon === undefined) return { state: "off" };
  return {
    protocol: bounds.rcon.protocol ?? "source",
    ...(bounds.rcon.dialect === undefined ? {} : { dialect: bounds.rcon.dialect }),
    state: rconState(bounds, info),
  };
}
`;

/** Options of {@link renderGameAgentScript}. */
export interface GameAgentScriptOptions {
  /**
   * Typed mode (feature 089), only when the bounds have a typed `writableConfigs` entry: the
   * script embeds `GAME_CONFIG_SCRIPT`, serves typed `config-edit` requests, announces them in its
   * hello and loads only version 2 bounds. Without it, the script has none of that and loads
   * only version 1 bounds.
   */
  readonly typedConfigs?: boolean;
  /**
   * Query mode (feature 090), only when the plan has `gameServer.agent.query`: the script embeds
   * `GAME_QUERY_SCRIPT`, imports `node:dgram`, and with a query in its bounds adds the game's
   * player counts to `status` and announces them in its hello. Without it, the script has
   * none of that.
   */
  readonly query?: boolean;
  /**
   * Controls mode (feature 091), only when the plan's agent has `controls`, `rcon.protocol`,
   * `rcon.dialect`, `rcon.commands` or `rcon.zeroId`: the script embeds `GAME_CONTROLS_SCRIPT` instead of its own
   * Source RCON
   * client, serves `control` requests, answers `console-command` over RCON with a receipt,
   * announces its controls and RCON in its hello and loads only version 3 bounds. Without it, the
   * script renders byte for byte as before controls mode.
   */
  readonly controls?: boolean;
  /**
   * Only with `rcon.commands` in the plan (#666), beside {@link controls}: with
   * `console: linuxgsm` and that field in its bounds, the script sends `console-command` over RCON
   * and never through the console relay. Without it, the script has none of that.
   */
  readonly rconCommands?: boolean;
  /**
   * The protocol of {@link rconCommands} when it is one of the bare-metal games' (#666): the script
   * then also embeds `GAME_RCON_SCRIPT`, whose client reaches the game on the same private network,
   * and speaks that protocol alone.
   */
  readonly rconClient?: DockerCommandRconProtocol;
  /**
   * Only beside {@link controls}, for a game whose Source RCON answers have id 0 or the login's
   * (`gameRconZeroId`): the script also embeds `GAME_RCON_SCRIPT`, whose client takes those answers,
   * and starts only with bounds that have `rcon.zeroId`. Without it, the script renders as before.
   */
  readonly rconZeroId?: boolean;
  /**
   * The plan's `rcon.dialect` (feature 091, T9138), only beside {@link controls}: embeds only
   * that one dialect's fragment right after `GAME_CONTROLS_SCRIPT`. Absent when the plan has no
   * dialect, so no dialect code is embedded.
   */
  readonly dialect?: GameRconDialectId;
}

/**
 * Generates the self-contained Node 24 ESM script (`game-agent/game-agent.mjs`) installed into
 * `opscrew-game-agent` (ADR 0043 D2–D4).
 *
 * The script enforces every bound locally against the root-owned read-only bounds manifest:
 * - fails closed if `OPSCREW_GAME_BOUNDS_SHA256` is missing, malformed, or does not match the
 *   mounted manifest (and refuses symlinks);
 * - connects outbound-only over `wss://` (refusing `ws://`) when `OPSCREW_GAME_AGENT_URL` and
 *   `OPSCREW_GAME_AGENT_TOKEN` are present (stands by cleanly without crashing when unset);
 * - rate-limits inbound WebSocket requests and bounds audit field lengths so a leaked token
 *   cannot exhaust disk space;
 * - confines config edits inside `/game-data` to allowlisted `key=value` files (`.properties`,
 *   `.ini`, `.cfg`, `.conf`, `.txt`) and keys using `O_NOFOLLOW`, `realpathSync`, preserved file
 *   modes, temp file + fsync + atomic rename. An edit keeps the file's owner and group: when the
 *   agent's temp file would get another uid or gid, the file is left as it is and the edit refused;
 * - stores backups in the isolated `/game-backups` sibling mount (never mounted by `app`),
 *   enforcing `maxCount` and `minFreeDiskMb`;
 * - pins the backup a `world-backup` or `game-update` with `pinSeconds` takes, within `maxCount`, and
 *   drops the pin on `releasePin` ({@link GAME_BACKUP_PIN}, feature 101);
 * - serializes `game-update` with an in-flight lock, stops the container before backing up for a
 *   consistent world snapshot, then writes the request id atomically to
 *   `/game-control/update-request` (never on a failed backup) and starts the container, whose
 *   entrypoint runs the game's own update once per new id, and audits `backupId`, `updateRequestId`,
 *   `buildBefore`, and `buildAfter` (from `buildMarkerPath` or `Image@StartedAt`); when the build
 *   file still says the same as before, `buildAfter` is left out of both the reply and the audit
 *   entry (the update may still be running; the next update's `buildBefore` shows the new build);
 *   the reply carries the builds only from `buildMarkerPath`;
 * - implements bounded redacted `console-stream` and single-line `console-command`, refusing a
 *   newline or a control character. How the line reaches the game follows the bounds' `console`
 *   (`gameServer.agent.console`, absent for `attach`):
 *   - `attach` (the default) writes it to the game container's stdin through Docker's attach API.
 *     Its reply's `ok` means only that the attach call succeeded, so the reply and the audit entry
 *     say `delivery: "unconfirmed"`;
 *   - `linuxgsm` writes `<id> <command>` to the console relay's named pipe in `/game-console`
 *     (one line at a time, opened without blocking) and waits up to 5 seconds for its
 *     `<id> <exit>`. `ok` means exit 0: the relay typed the line into the game's tmux session.
 *     Another exit, a relay that isn't running, or no reply is an error, never `ok`. The reply and
 *     the audit entry say `delivery: "console"`;
 *   - `rcon` opens one TCP connection to the game's RCON (`app:<rcon.port>`, on the private
 *     network only the game and the agent join, though the app's other services on `internal` reach
 *     the port too, behind the password) per command: it logs in with the password in the
 *     game container's `rcon.passwordVar` (read from its inspect and redacted; missing or shorter
 *     than {@link GAME_RCON_PASSWORD_MIN_LENGTH} characters fails closed), sends the command and
 *     reads the one packet that answers it (Valve's Source RCON framing, at most 4 KiB of text),
 *     all within 5 seconds, then closes. `ok` means the game answered; a refused login, a timeout,
 *     a malformed or oversized packet or a closed connection is an error, never `ok`. The reply
 *     carries the game's answer, redacted, and says `delivery: "rcon"`; the audit entry records
 *     the answer's length, never its text;
 * - answers `status` with the agent's clock (`at`) and, for a running game, the container's start
 *   (`startedAt`, feature 101);
 * - recursively redacts secrets (including JSON-escaped forms) before serializing replies or
 *   appending JSONL audit entries via `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW`;
 * - in typed mode ({@link GameAgentScriptOptions.typedConfigs}), answers typed `config-edit`
 *   requests (`op`: `read`, `patch`, `rollback`) with the fragment's edit core on `/game-data`,
 *   keeping recovery copies in `/game-config-recovery`, passing it only the request's own keys,
 *   the game container's running state and the secrets the agent knows, and refusing a patch or
 *   a rollback while a `game-update` runs. A legacy request on a typed file, and a typed request
 *   on a legacy one, are refused;
 * - in query mode ({@link GameAgentScriptOptions.query}), with a query in its bounds, adds `query`
 *   to `status`: for a running game, one A2S_INFO exchange with `app` on the bounds' port alone
 *   (never a host, port or protocol from the request), over `game-query`, reused for 10 seconds;
 *   `stopped`, `unsupported` (a protocol it doesn't speak, or a bad query in the bounds) and the
 *   failures send nothing more and never change `ok`, `status` or `image`. The audit entry
 *   records the sample's state alone;
 * - in controls mode ({@link GameAgentScriptOptions.controls}), runs a `control` request through
 *   the fragment's control core: plan.md D4's checks in order (the 60-a-minute window it shares
 *   with every request, a `game-update` running, a control not granted or at another version, a
 *   handler this agent lacks, arguments outside their limits, RCON refused or off, the game
 *   stopped), each refusal sending nothing, then an action as it runs today, `test.ping`'s echo, or
 *   the bounds' dialect over RCON. `console-command` over RCON uses the adapter of the bounds'
 *   `rcon.protocol` (Source over TCP, BattlEye over UDP) and replies with a receipt (`none`,
 *   `unknown`, `acknowledged`, `answered`), saying what to do next on `none` and `unknown`. After
 *   a refused login, RCON is `refused` and the agent logs in again only once the game's container
 *   has started again. The hello carries the controls it can run and RCON's state;
 * - with `rcon.commands` in its bounds beside `console: linuxgsm`
 *   ({@link GameAgentScriptOptions.rconCommands}, #666), sends `console-command` the same way as
 *   with `console: rcon`. A failure is the reply; the line never goes to the relay after it. In
 *   Rust's, 7 Days to Die's or FiveM's protocol ({@link GameAgentScriptOptions.rconClient}) the
 *   bare-metal agent's client sends it;
 * - for a game whose answers have id 0 or the login's
 *   ({@link GameAgentScriptOptions.rconZeroId}), that client also carries all of its Source RCON.
 */
export function renderGameAgentScript(options: GameAgentScriptOptions = {}): string {
  const typed = options.typedConfigs === true;
  const query = options.query === true;
  const controls = options.controls === true;
  const rconCommands = options.rconCommands === true;
  const rconClient: RconClient | undefined =
    controls && options.rconZeroId === true
      ? "source"
      : rconCommands
        ? options.rconClient
        : undefined;
  const dialect = controls ? options.dialect : undefined;
  return `// Generated by OpsCrew (ADR 0043): bounded outbound-only game-server action agent.
// Enforces root-owned read-only bounds on the target; never opens an inbound port.
import { createHash, randomBytes } from "node:crypto";
${query ? 'import dgram from "node:dgram";\n' : ""}import fs from "node:fs";
import http from "node:http";
${controls ? "" : 'import net from "node:net";\n'}import path from "node:path";
${typed || controls ? TYPED_IMPORTS : ""}${typed ? typedFragment() : ""}${controls ? controlsFragment(typed, dialect) : ""}${rconClient === undefined ? "" : rconClientFragment(rconClient)}${query ? queryFragment() : ""}
const BOUNDS_PATH = process.env.OPSCREW_GAME_BOUNDS_FILE || "/etc/opscrew/game-agent.bounds.json";
const EXPECTED_SHA256 = process.env.OPSCREW_GAME_BOUNDS_SHA256 || "";
const AUDIT_PATH = process.env.OPSCREW_GAME_AUDIT_LOG || "/var/log/opscrew/game-agent.audit.jsonl";
const DATA_ROOT = "/game-data";
const BACKUP_ROOT = "/game-backups";
const CONTROL_ROOT = "/game-control";
const CONSOLE_ROOT = "/game-console";
${typed ? 'const RECOVERY_ROOT = "/game-config-recovery";\n' : ""}const RELAY_PIPE = "${CONSOLE_RELAY_PIPE}";
const RELAY_REPLY = "${CONSOLE_RELAY_REPLY}";
const RELAY_REPLY_TIMEOUT_MS = 5_000;
const UPDATE_REQUEST_FILE = "update-request";
const UPDATE_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROJECT = process.env.OPSCREW_PROJECT || "";
const SERVICE = process.env.OPSCREW_GAME_SERVICE || "app";
const CONTAINER_NAME = \`\${PROJECT}-\${SERVICE}-1\`;
// The game's RCON, by its Compose service's name (on game-rcon, which only it and the agent join).
const RCON_HOST = SERVICE;
${controls ? "" : LEGACY_RCON_LIMITS}const RCON_PASSWORD_MIN_LENGTH = ${GAME_RCON_PASSWORD_MIN_LENGTH};
${query ? QUERY_HOST_LINE : ""}const DOCKER_SOCKET = (process.env.DOCKER_HOST || "unix:///run/opscrew-game-docker/docker.sock")
  .replace(/^unix:\\/\\//, "");
const AGENT_URL = process.env.OPSCREW_GAME_AGENT_URL || "";
const AGENT_TOKEN = process.env.OPSCREW_GAME_AGENT_TOKEN || "";

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;
const ALLOWED_CONFIG_EXTS = new Set([".properties", ".ini", ".cfg", ".conf", ".txt"]);
${GAME_CONFIG_EDIT_CHECKS.slice(1)}
const BACKUP_ID = /^world-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z-[0-9a-f]{6}$/;
const MAX_WS_MESSAGE_BYTES = 65_536;
const MAX_CONSOLE_OUTPUT_BYTES = 65_536;
const MAX_CONSOLE_CMD_CHARS = 256;
const MAX_AUDIT_STRING_CHARS = 256;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /(Bearer\\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /((?:PASSWORD|PASS|PW|PWD|SECRET|TOKEN|KEY|AUTH|CREDENTIAL|WEBHOOK|DSN|COOKIE|SESSION|SALT)[A-Z0-9_.-]{0,256}\\s*[:=]\\s*)([^\\s"']+)/gi,
];

function loadBounds() {
  if (!/^[0-9a-f]{64}$/.test(EXPECTED_SHA256)) {
    throw new Error("Refusing to start: OPSCREW_GAME_BOUNDS_SHA256 must be a 64-character SHA-256 hex digest.");
  }
  const st = fs.lstatSync(BOUNDS_PATH);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(\`Refusing to start: \${BOUNDS_PATH} must be a regular file.\`);
  }
  const raw = fs.readFileSync(BOUNDS_PATH, "utf8");
  const digest = createHash("sha256").update(raw).digest("hex");
  if (digest !== EXPECTED_SHA256) {
    throw new Error(
      \`Refusing to start: \${BOUNDS_PATH} SHA-256 (\${digest}) does not match plan-approved hash (\${EXPECTED_SHA256}).\`,
    );
  }
  const parsed = JSON.parse(raw);
${controls ? CONTROLS_VERSION_CHECK : typed ? TYPED_VERSION_CHECK : ""}  if (parsed.schemaVersion !== ${controls ? 3 : typed ? 2 : 1} || !Array.isArray(parsed.allowedActions) || parsed.allowedActions.length === 0) {
    throw new Error(\`Refusing to start: invalid bounds manifest at \${BOUNDS_PATH}.\`);
  }
  return Object.freeze(parsed);
}

const secretValues = new Set();
if (AGENT_TOKEN.length >= 8) secretValues.add(AGENT_TOKEN);

${GAME_REDACTOR.slice(1)}
${GAME_KEY_LINES}

function redact(value) {
  return typeof value === "string"
    ? redactString(value)
    : redactString(JSON.stringify(redactValue(value)));
}

function appendAudit(entry) {
  const safe = redactValue({ ts: new Date().toISOString(), ...entry }, MAX_AUDIT_STRING_CHARS);
  const line = \`\${redactString(JSON.stringify(safe))}\\n\`;
  const fd = fs.openSync(
    AUDIT_PATH,
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | O_NOFOLLOW,
    0o640,
  );
  try {
${controls ? AUDIT_WRITE_CHECKED : AUDIT_WRITE}  } finally {
    fs.closeSync(fd);
  }
}

function dockerRequestRaw(method, apiPath, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: DOCKER_SOCKET, method, path: apiPath }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        if (total < MAX_CONSOLE_OUTPUT_BYTES * 2) {
          chunks.push(chunk);
          total += chunk.length;
        }
      });
      res.on("end", () => {
        resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(\`Docker proxy request timed out: \${method} \${apiPath}\`));
    });
    req.on("error", reject);
    req.end();
  });
}

async function dockerRequest(method, apiPath, timeoutMs = 30_000) {
  const res = await dockerRequestRaw(method, apiPath, timeoutMs);
  return { status: res.status, body: res.body.toString("utf8") };
}

function dockerAttachCommand(command, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const apiPath = \`/containers/\${encodeURIComponent(CONTAINER_NAME)}/attach?stream=1&stdin=1\`;
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    const req = http.request({
      socketPath: DOCKER_SOCKET,
      method: "POST",
      path: apiPath,
      headers: { Connection: "Upgrade", Upgrade: "tcp" },
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(reject, new Error("Console command attach timed out."));
    });
    req.on("upgrade", (_res, socket) => {
      socket.on("error", (err) => finish(reject, err));
      socket.write(\`\${command}\\n\`, "utf8", () => {
        socket.end();
        finish(resolve, { status: 101 });
      });
    });
    req.on("response", (res) => {
      res.resume();
      finish(resolve, { status: res.statusCode || 0 });
    });
    req.on("error", (err) => finish(reject, err));
    req.end();
  });
}

// The text of a tail of \`asked\` parts, without Docker's timestamps: Docker splits a longer line into
// parts of 16 KiB, so the parts of one stream go together, and the tail can start or end inside a
// line. The parts from such a line on, and those of one older line of the other stream, are all of them.
function demuxDockerLogs(buf, asked = Infinity) {
  if (buf.length < 8) return buf.toString("utf8");
  const streamType = buf[0];
  if ((streamType === 1 || streamType === 2) && buf[1] === 0 && buf[2] === 0 && buf[3] === 0) {
    const lines = [];
    const held = {};
    let parts = 0;
    let offset = 0;
    while (offset + 8 <= buf.length) {
      const stream = buf[offset];
      const size = buf.readUInt32BE(offset + 4);
      offset += 8;
      if (size === 0) continue;
      // A frame the answer's own limit cut is left out: the cut could split a secret.
      if (offset + size > buf.length) break;
      const stamp = /^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{9}Z) /.exec(
        buf.toString("latin1", offset, offset + Math.min(size, 31)),
      );
      const part = buf.subarray(offset + (stamp ? stamp[0].length : 0), offset + size);
      offset += size;
      parts += 1;
      held[stream] ??= { time: stamp ? stamp[1] : "", texts: [] };
      held[stream].texts.push(part);
      const ended = part.at(-1) === 10;
      if (!ended && part.length >= 16_384) continue;
      // A container that stopped can leave last words without a newline.
      const { time, texts } = held[stream];
      const text = Buffer.concat(texts).toString("utf8") + (ended ? "" : "\\n");
      lines.push({ time, text, parts: texts.length });
      delete held[stream];
    }
    // The answer's own limit can stop it before all the parts asked for.
    const reach = buf.length >= MAX_CONSOLE_OUTPUT_BYTES * 2 ? Math.min(asked, parts) : asked;
    let after = parts;
    let longestOlder = 0;
    const cut = new Set();
    for (const line of [...lines].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))) {
      if (after + longestOlder >= reach) cut.add(line);
      after -= line.parts;
      longestOlder = Math.max(longestOlder, line.parts);
    }
    const kept = lines.filter((line) => !cut.has(line));
    const text =
      kept.length > 0 || parts === 0
        ? kept.map((line) => line.text).join("")
        : "[OpsCrew left this line out: only a part of it could be read]\\n";
    // Docker keeps U+FFFD for each byte of a character it split: values are masked with those too. A
    // value with over 256 such characters is left as it is: each adds one more text as long as it.
    for (const value of text.includes("\\ufffd") ? [...secretValues] : []) {
      const chars = value.includes("\\ufffd") ? [] : [...value.matchAll(/[\\u{80}-\\u{10ffff}]/gu)];
      for (const { 0: char, index } of chars.length > 256 ? [] : chars) {
        const split = "\\ufffd".repeat(Buffer.byteLength(char));
        secretValues.add(value.slice(0, index) + split + value.slice(index + char.length));
      }
    }
    if (parts > 0) return text;
  }
  return buf.toString("utf8");
}

/** Lines cut to the console limit: redacted ones only, or the cut could split a secret. */
function capLines(lines) {
  const bytes = Buffer.from(lines.join("\\n"));
  if (bytes.length <= MAX_CONSOLE_OUTPUT_BYTES) return lines;
  return bytes.subarray(0, MAX_CONSOLE_OUTPUT_BYTES).toString("utf8").split("\\n");
}

${START_SECRETS}
async function refreshSecretsFromContainer() {
  try {
    const res = await dockerRequest("GET", \`/containers/\${encodeURIComponent(CONTAINER_NAME)}/json\`);
    if (res.status !== 200) return undefined;
    const info = JSON.parse(res.body);
    const envs = Array.isArray(info?.Config?.Env) ? info.Config.Env : [];
    for (const pair of envs) {
      if (typeof pair !== "string") continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const val = pair.slice(eq + 1);
      if (val.length >= 8) secretValues.add(val);
    }
    // A password in the container's own command, as its image or Compose file gives it.
    for (const list of [info?.Config?.Entrypoint, info?.Config?.Cmd]) {
      for (const val of Array.isArray(list) ? startSecretsOf(list) : []) secretValues.add(val);
    }
    return info;
  } catch {
    return undefined;
  }
}

// One line to the console relay at a time: it answers in a single reply file.
let relayQueue = Promise.resolve();

function relayCommand(command) {
  const run = relayQueue.then(() => sendThroughRelay(command));
  relayQueue = run.catch(() => {});
  return run;
}

// Writes "<id> <command>" to the console relay's pipe and waits for its "<id> <exit>": the exit.
// The pipe opens without blocking, so a relay that isn't running fails at once.
async function sendThroughRelay(command) {
  const id = randomBytes(8).toString("hex");
  let fd;
  try {
    fd = fs.openSync(path.join(CONSOLE_ROOT, RELAY_PIPE), fs.constants.O_WRONLY | O_NONBLOCK | O_NOFOLLOW);
  } catch {
    throw new Error(
      "The console relay is not running, so the command was not sent. Check docker compose logs opscrew-console-relay in the app's folder on the server.",
    );
  }
  try {
    fs.writeSync(fd, \`\${id} \${command}\\n\`, undefined, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  const deadline = Date.now() + RELAY_REPLY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const reply = readRelayReply();
    if (reply !== undefined && reply.id === id) return reply.exit;
  }
  throw new Error(
    \`The console relay gave no reply within \${RELAY_REPLY_TIMEOUT_MS / 1000} seconds, so the command may not have reached the game.\`,
  );
}

function readRelayReply() {
  const raw = readUntrustedFile(path.join(CONSOLE_ROOT, RELAY_REPLY));
  const match = raw === undefined ? null : /^([0-9a-f]{16}) ([0-9]{1,3})\\n$/.exec(raw);
  return match ? { id: match[1], exit: Number(match[2]) } : undefined;
}

// The first 4 KiB of a regular file, else undefined. The game controls what the agent reads from
// the relay's folder and the game's data, so a named pipe or a device there must neither block nor
// be read, and a huge file must not exhaust the agent's memory.
const UNTRUSTED_READ_BYTES = 4096;
function readUntrustedFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return undefined;
    const buf = Buffer.alloc(UNTRUSTED_READ_BYTES);
    return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// RCON's password: the game's own variable, from its container's inspect. A missing or short one
// fails closed; the password joins the redacted values.
function rconPassword(bounds, info) {
  const name = bounds.rcon.passwordVar;
  if (!info) {
    throw new Error("The agent could not read the game's container, so it has no RCON password to log in with.");
  }
  const envs = Array.isArray(info.Config?.Env) ? info.Config.Env : [];
  const pair = envs.find((entry) => typeof entry === "string" && entry.startsWith(\`\${name}=\`));
  if (pair === undefined) {
    throw new Error(
      \`The game's container has no \${name} in its environment, so the agent can't log in to its RCON. Run opscrew provision so the deploy sets it, then try again.\`,
    );
  }
  const password = pair.slice(name.length + 1);
  if (password.length < RCON_PASSWORD_MIN_LENGTH) {
    throw new Error(
      \`RCON's password in \${name} has fewer than \${RCON_PASSWORD_MIN_LENGTH} characters, so the agent won't use it. Leave \${name} to OpsCrew, which generates it, and run opscrew provision again.\`,
    );
  }
  secretValues.add(password);
  return password;
}

${RCON_REPLY}
${controls ? "" : LEGACY_RCON_CLIENT}function resolveInsideDataRoot(relPath) {
  const rootReal = fs.realpathSync(DATA_ROOT);
  const full = path.resolve(rootReal, relPath);
  const parent = path.dirname(full);
  const parentReal = fs.realpathSync(parent);
  if (parentReal !== rootReal && !parentReal.startsWith(\`\${rootReal}\${path.sep}\`)) {
    throw new Error(\`Path escapes \${DATA_ROOT}: \${relPath}\`);
  }
  return path.join(parentReal, path.basename(full));
}

function resolveBackupRoot() {
  const st = fs.lstatSync(BACKUP_ROOT);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(\`Backup root \${BACKUP_ROOT} must be a real directory (not a symlink).\`);
  }
  return fs.realpathSync(BACKUP_ROOT);
}

function resolveControlRoot() {
  const st = fs.lstatSync(CONTROL_ROOT, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(\`game-update refused: its control folder \${CONTROL_ROOT} must be a real directory (not a symlink).\`);
  }
  return fs.realpathSync(CONTROL_ROOT);
}

// Writes text to target whole: a new temp file beside it (mode kept), synced, renamed into
// place. With owner, a temp file of another uid or gid stops it first, since the rename would
// give target that owner. On any failure the temp file is removed before the error goes on.
function writeAtomic(target, text, mode, owner) {
  const tmp = \`\${target}.tmp-\${randomBytes(6).toString("hex")}\`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, mode);
  try {
    try {
      const st = fs.fstatSync(fd);
      if (owner !== undefined && (st.uid !== owner.uid || st.gid !== owner.gid)) {
        throw new Error(
          \`\${target} belongs to uid \${owner.uid} and gid \${owner.gid}, and the agent, as the deploy user, would give it to uid \${st.uid} and gid \${st.gid}, so it was left as it is. Make the game's files belong to the deploy user (with console: linuxgsm, the game's entrypoint does it each time the game starts), then try again.\`,
        );
      }
      fs.writeSync(fd, text, undefined, "utf8");
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// Asks the game for its own update: one line, the request id, renamed into place whole.
function writeUpdateRequest(controlRoot, requestId) {
  writeAtomic(path.join(controlRoot, UPDATE_REQUEST_FILE), \`\${requestId}\\n\`, 0o644);
}

function freeDiskMb(targetDir) {
  const stats = fs.statfsSync(targetDir);
  return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
}

// The game's build from the first line of updateLimits.buildMarkerPath, or undefined when no
// marker is set or its file can't be read.
function readBuildMarker(bounds) {
  const marker = bounds.updateLimits && bounds.updateLimits.buildMarkerPath;
  if (typeof marker !== "string" || marker.length === 0) return undefined;
  let raw;
  try {
    raw = readUntrustedFile(resolveInsideDataRoot(marker));
  } catch {
    return undefined;
  }
  const firstLine = raw?.split(/\\r?\\n/).map((line) => line.trim()).find((line) => line.length > 0);
  return firstLine ? redactString(firstLine, 128) : undefined;
}

// The build the audit records: the marker's, else the container's image and start time, which
// changes at every start and so names no build for the reply.
function auditBuildId(marker, info) {
  if (marker !== undefined) return marker;
  const image = info?.Image || "unknown";
  const startedAt = info?.State?.StartedAt || "unknown";
  return redactString(\`\${image}@\${startedAt}\`, 128);
}

function applyConfigEdit(bounds, relPath, updates) {
  const rule = (bounds.writableConfigs || []).find((entry) => entry.path === relPath);
  if (!rule) throw new Error(\`Config file not allowlisted: \${relPath}\`);
  if (NOT_GAME_FILE.test(relPath)) {
    throw new Error(
      \`Config file \${relPath} is read by LinuxGSM or the system as commands, settings or secrets, not as a game config, so the agent never edits it.\`,
    );
  }
  const ext = path.extname(relPath).toLowerCase();
  if (!ALLOWED_CONFIG_EXTS.has(ext)) {
    throw new Error(\`Config file extension "\${ext || "(none)"}" is not supported for key=value edits.\`);
  }
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
    throw new Error("Config updates must be an object of key=value pairs.");
  }
  const entries = Object.entries(updates);
  if (entries.length === 0 || entries.length > 50) {
    throw new Error("A config edit must change 1 to 50 keys.");
  }
  const allowed = new Set(rule.allowedKeys || []);
  for (const [key, value] of entries) {
    if (!allowed.has(key)) throw new Error(\`Config key not allowlisted: \${key}\`);
    if (!validConfigValue(relPath, value)) {
      throw new Error(\`Config value for "\${key}" must be \${CONFIG_VALUE_RULE}.\`);
    }
  }
  const target = resolveInsideDataRoot(relPath);
  let current;
  let fileMode;
  let owner;
  try {
    // Non-blocking and regular files only: the game owns its data, and a named pipe in a config's
    // place must not stall the agent.
    const fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error(\`Config file is not a regular file: \${relPath}\`);
      if (st.size > 1048576) throw new Error(\`Config file \${relPath} is over 1 MiB; the agent edits only small config files.\`);
      fileMode = st.mode & 0o777;
      owner = { uid: st.uid, gid: st.gid };
      const bytes = fs.readFileSync(fd);
      try {
        current = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(\`Config file \${relPath} isn't valid UTF-8; the agent leaves it as it is.\`);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    // As on a native server, only a file the game already has is edited.
    if (err && err.code === "ENOENT") {
      throw new Error(\`Config file \${relPath} doesn't exist; start the game once so it writes its config, then edit it.\`);
    }
    throw err;
  }
  // Rewriting one line of a continued assignment could change a different key.
  if (continuesLines(relPath, current)) {
    throw new Error(\`Config file \${relPath} has continued lines or stray line breaks; the agent edits only plain key=value lines.\`);
  }
${GAME_CONFIG_PATCH.slice(1)}
  writeAtomic(target, \`\${next.join("\\n")}\\n\`, fileMode, owner);
}
${typed ? TYPED_ROUTES : ""}${query ? QUERY_ROUTES : ""}${controls ? controlsRoutes(rconCommands, rconClient) : ""}${GAME_BACKUP_PIN}

// A copy in progress, beside the backups: no backup until it is complete and renamed.
const STAGING = /^\\.pending-[0-9a-f]{12}$/;

function runWorldBackup(bounds) {
  if (!bounds.backupLimits || !bounds.worldDir) {
    throw new Error("Backup limits or worldDir missing from bounds manifest.");
  }
  const worldPath = resolveInsideDataRoot(bounds.worldDir);
  const worldStat = fs.lstatSync(worldPath);
  if (worldStat.isSymbolicLink()) {
    throw new Error(\`World directory \${bounds.worldDir} must not be a symlink.\`);
  }
  const backupRoot = resolveBackupRoot();
  // What a crash left behind: only this agent's own folders, never a link.
  for (const entry of fs.readdirSync(backupRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && STAGING.test(entry.name)) {
      fs.rmSync(path.join(backupRoot, entry.name), { recursive: true, force: true });
    }
  }
  const freeMb = freeDiskMb(backupRoot);
  if (freeMb < bounds.backupLimits.minFreeDiskMb) {
    throw new Error(\`Insufficient free disk (\${freeMb} MB < \${bounds.backupLimits.minFreeDiskMb} MB).\`);
  }
  const backupId = \`world-\${new Date().toISOString().replace(/[:.]/g, "-")}-\${randomBytes(3).toString("hex")}\`;
  const staging = path.join(backupRoot, \`.pending-\${randomBytes(6).toString("hex")}\`);
  try {
    fs.cpSync(worldPath, staging, { recursive: true, dereference: false });
    fs.renameSync(staging, path.join(backupRoot, backupId));
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  for (const oldest of backupsToPrune(backupRoot, backupId, bounds.backupLimits.maxCount, Date.now())) {
    fs.rmSync(path.join(backupRoot, oldest), { recursive: true, force: true });
  }
  return backupId;
}

// A backup, pinned when the request asks. An earlier pin goes only once this backup is complete.
function takeBackup(bounds, pinSeconds) {
  const backupId = runWorldBackup(bounds);
  return pinSeconds === undefined
    ? { backupId }
    : { backupId, ...setPin(resolveBackupRoot(), backupId, pinSeconds, Date.now()) };
}

// The status reply's times (feature 101): the agent's clock, and for a running game its container's
// start as Docker gives it, left out when Docker names none.
function statusClock(info) {
  const startedAt = info?.State?.Status === "running" ? info.State.StartedAt : undefined;
  const known = typeof startedAt === "string" && !startedAt.startsWith("0001-") &&
    /^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d{1,9})?(?:Z|[+-]\\d\\d:\\d\\d)$/.test(startedAt);
  return { at: new Date().toISOString(), ...(known ? { startedAt } : {}) };
}

let lastUpdateAt = 0;
let updateInFlight = false;

async function handleAction(bounds, request) {
  const { requestId = randomBytes(8).toString("hex"), action } = request || {};
${controls ? CONTROL_ROUTE : ""}  if (!bounds.allowedActions.includes(action)) {
    appendAudit({ requestId, action: String(action), outcome: "refused", reason: "action-not-allowed" });
    return { ok: false, requestId, error: \`Action "\${action}" is outside the approved bounds.\` };
  }
  // A game-update's pinned backup, which a failure after it still names, so it can be released.
  let pinned;
  try {
    if (action === "world-backup" || action === "game-update") {
      const refusal = pinRefusal(bounds, action, request);
      if (refusal !== undefined) throw new Error(refusal);
    }
    const info = await refreshSecretsFromContainer();
    if (action === "status") {
      const state = info?.State?.Status || "unknown";
${query ? QUERY_STATUS : ""}      appendAudit({ requestId, action, outcome: "ok" });
      return { ok: true, requestId, status: state, image: redactString(info?.Image || ""), ...statusClock(info)${controls ? ", rcon: rconHello(bounds, info)" : ""} };
    }
    if (action === "start" || action === "stop" || action === "restart") {
      const res = await dockerRequest("POST", \`/containers/\${encodeURIComponent(CONTAINER_NAME)}/\${action}\`);
      const ok = res.status >= 200 && res.status < 400;
      appendAudit({ requestId, action, outcome: ok ? "ok" : "failed" });
      return { ok, requestId, status: res.status };
    }
    if (action === "console-stream") {
      const requestedTail = Number.isInteger(request?.tail) ? request.tail : 100;
      const tail = Math.max(1, Math.min(500, requestedTail));
      const res = await dockerRequestRaw(
        "GET",
        \`/containers/\${encodeURIComponent(CONTAINER_NAME)}/logs?stdout=1&stderr=1&timestamps=1&tail=\${tail + 2}\`,
      );
      if (res.status < 200 || res.status >= 300) {
        appendAudit({ requestId, action, outcome: "failed", status: res.status });
        return { ok: false, requestId, status: res.status, error: "Could not read game container logs." };
      }
      const rawText = demuxDockerLogs(res.body, tail + 2);
      const lines = capLines(
        maskKeyLines(
          rawText
            .split(/\\r?\\n/)
            .filter((line, idx, arr) => idx < arr.length - 1 || line.length > 0)
            .slice(-tail)
            .map((line) => redactString(maskStartSecrets(line))),
        ),
      );
      appendAudit({ requestId, action, lines: lines.length, outcome: "ok" });
      return { ok: true, requestId, lines };
    }
    if (action === "console-command") {
      const rawCmd = typeof request?.command === "string" ? request.command : "";
      if (
        rawCmd.trim().length === 0 ||
        rawCmd.length > MAX_CONSOLE_CMD_CHARS ||
        /[\\r\\n\\0\\x01-\\x1f\\x7f\\x80-\\x9f]/.test(rawCmd)
      ) {
        throw new Error(
          \`console-command must be a single printable non-empty line up to \${MAX_CONSOLE_CMD_CHARS} characters.\`,
        );
      }
${controls ? controlsRconConsole(rconCommands) : LEGACY_RCON_CONSOLE}      if (bounds.console === "linuxgsm") {
        // ok: the relay typed the line into the game's tmux session (its exit 0).
        let exit;
        try {
          exit = await relayCommand(rawCmd);
        } catch (err) {
          const reason = redactString(err instanceof Error ? err.message : String(err));
          appendAudit({
            requestId,
            action,
            command: redactString(rawCmd),
            delivery: "console",
            outcome: "failed",
            reason,
          });
          return { ok: false, requestId, delivery: "console", error: reason };
        }
        const ok = exit === 0;
        appendAudit({
          requestId,
          action,
          command: redactString(rawCmd),
          delivery: "console",
          ...(ok ? {} : { exit }),
          outcome: ok ? "ok" : "failed",
        });
        return ok
          ? { ok, requestId, delivery: "console" }
          : {
              ok,
              requestId,
              delivery: "console",
              error: \`The game's console did not take the command (the console relay answered exit \${exit}; 3 means the game's tmux session is not running).\`,
            };
      }
      const res = await dockerAttachCommand(rawCmd);
      // ok: Docker took the line on the container's stdin. Nothing tells whether the game read it.
      const ok = res.status === 101 || (res.status >= 200 && res.status < 300);
      const delivery = "unconfirmed";
      appendAudit({ requestId, action, command: redactString(rawCmd), delivery, outcome: ok ? "ok" : "failed" });
      return { ok, requestId, status: res.status, delivery };
    }
    if (action === "config-edit") {
${typed ? TYPED_CONFIG_EDIT : ""}      applyConfigEdit(bounds, request.path, request.updates);
      appendAudit({
        requestId,
        action,
        target: request.path,
        keys: Object.keys(request.updates || {}),
        outcome: "ok",
      });
      return { ok: true, requestId };
    }
    if (action === "world-backup") {
      if (request.releasePin !== undefined) {
        const released = dropPin(resolveBackupRoot(), request.releasePin, Date.now());
        appendAudit({ requestId, action, releasePin: request.releasePin, released, outcome: "ok" });
        return { ok: true, requestId, released };
      }
      const { replacedPin, ...backup } = takeBackup(bounds, request.pinSeconds);
      appendAudit({ requestId, action, ...backup, replacedPin, outcome: "ok" });
      return { ok: true, requestId, ...backup };
    }
    if (action === "game-update") {
      const limits = bounds.updateLimits;
      if (!limits || limits.requireBackupFirst !== true) {
        throw new Error("game-update refused: requireBackupFirst must be true.");
      }
      if (typeof limits.buildMarkerPath === "string" && NOT_GAME_FILE.test(limits.buildMarkerPath)) {
        throw new Error(
          "game-update refused: the build marker is a file LinuxGSM or the system reads as commands, settings or secrets, not a game file.",
        );
      }
      if (typeof requestId !== "string" || !UPDATE_REQUEST_ID.test(requestId)) {
        throw new Error(
          "game-update refused: the request id must be 1 to 128 letters, digits, '.', '_' or '-', starting with a letter or digit.",
        );
      }
      if (updateInFlight) {
        throw new Error("game-update refused: another update is already in flight.");
      }
      const now = Date.now();
      if (now - lastUpdateAt < limits.minIntervalSeconds * 1000) {
        throw new Error(\`game-update refused: minIntervalSeconds (\${limits.minIntervalSeconds}s) not elapsed.\`);
      }
      const dataFreeMb = freeDiskMb(DATA_ROOT);
      if (dataFreeMb < limits.minFreeDiskMb) {
        throw new Error(\`game-update refused: insufficient free disk (\${dataFreeMb} MB < \${limits.minFreeDiskMb} MB).\`);
      }
      const controlRoot = resolveControlRoot();
      // Reserve slot synchronously before the first await so concurrent requests cannot race.
      updateInFlight = true;
      lastUpdateAt = now;
      try {
        const markerBefore = readBuildMarker(bounds);
        const wasRunning = info?.State?.Running === true;
        const stopRes = await dockerRequest(
          "POST",
          \`/containers/\${encodeURIComponent(CONTAINER_NAME)}/stop\`,
          60_000,
        );
        if (stopRes.status !== 204 && stopRes.status !== 304 && (stopRes.status < 200 || stopRes.status >= 400)) {
          throw new Error(\`game-update stop failed with status \${stopRes.status}.\`);
        }
        let backupId;
        try {
          const backup = takeBackup(bounds, request.pinSeconds);
          backupId = backup.backupId;
          if (backup.pinnedUntil !== undefined) pinned = backup;
          // Only once the backup is taken: the game's entrypoint runs its own update at the start.
          writeUpdateRequest(controlRoot, requestId);
        } catch (backupErr) {
          if (wasRunning) {
            await dockerRequest("POST", \`/containers/\${encodeURIComponent(CONTAINER_NAME)}/start\`).catch(() => {});
          }
          throw backupErr;
        }
        const startRes = await dockerRequest(
          "POST",
          \`/containers/\${encodeURIComponent(CONTAINER_NAME)}/start\`,
          60_000,
        );
        if (startRes.status !== 204 && startRes.status !== 304 && (startRes.status < 200 || startRes.status >= 400)) {
          throw new Error(\`game-update start failed with status \${startRes.status}.\`);
        }
        const afterInfo = await refreshSecretsFromContainer();
        const rawMarkerAfter = readBuildMarker(bounds);
        const sameMarker = markerBefore !== undefined && rawMarkerAfter === markerBefore;
        const markerAfter = sameMarker ? undefined : rawMarkerAfter;
        appendAudit({
          requestId,
          action,
          backupId,
          pinnedUntil: pinned?.pinnedUntil,
          replacedPin: pinned?.replacedPin,
          updateRequestId: requestId,
          buildBefore: auditBuildId(markerBefore, info),
          ...(sameMarker ? {} : { buildAfter: auditBuildId(markerAfter, afterInfo) }),
          outcome: "ok",
        });
        // The reply names a build only from the marker, leaving buildAfter out when unchanged.
        return {
          ok: true,
          requestId,
          backupId,
          ...(pinned ? { pinnedUntil: pinned.pinnedUntil } : {}),
          ...(markerBefore !== undefined ? { buildBefore: markerBefore } : {}),
          ...(markerAfter !== undefined ? { buildAfter: markerAfter } : {}),
        };
      } finally {
        updateInFlight = false;
      }
    }
    appendAudit({ requestId, action: String(action), outcome: "refused", reason: "unknown-action" });
    return { ok: false, requestId, error: \`Action "\${action}" is not supported.\` };
  } catch (err) {
    const message = redactString(err instanceof Error ? err.message : String(err));
    appendAudit({ requestId, action: String(action), target: request?.path, ...pinned, outcome: "refused", reason: message });
    return {
      ok: false,
      requestId,
      error: message,
      ...(pinned ? { backupId: pinned.backupId, pinnedUntil: pinned.pinnedUntil } : {}),
    };
  }
}

async function main() {
  const bounds = loadBounds();
  await refreshSecretsFromContainer();
  if (!AGENT_URL || !AGENT_TOKEN) {
    console.log(
      "[opscrew-game-agent] Standing by: set OPSCREW_GAME_AGENT_URL and OPSCREW_GAME_AGENT_TOKEN in game-agent.env to connect outbound.",
    );
    setInterval(() => {}, 60_000);
    return;
  }
  const parsedUrl = new URL(AGENT_URL);
  if (parsedUrl.protocol !== "wss:") {
    throw new Error("Refusing to start: OPSCREW_GAME_AGENT_URL must use wss://.");
  }
  let delayMs = 1000;
${controls ? "" : LOCAL_RATE_WINDOW}  let rateLimitAudited = false;
  const connect = () => {
    const ws = new WebSocket(AGENT_URL, {
      headers: { Authorization: \`Bearer \${AGENT_TOKEN}\` },
    });
    ws.addEventListener("open", () => {
      delayMs = 1000;
      ws.send(JSON.stringify({ type: "hello", app: bounds.app, environment: bounds.environment, runtime: "docker", ...pinHello(bounds, true), actions: bounds.allowedActions${typed ? ", config: CONFIG_CAPABILITY" : ""}${query ? ", ...queryHello(bounds)" : ""}${controls ? ", ...controlsHello(bounds)" : ""} }));
    });
    ws.addEventListener("message", async (event) => {
      const now = Date.now();
      if (now - windowStart >= RATE_LIMIT_WINDOW_MS) {
        windowStart = now;
        windowCount = 0;
        rateLimitAudited = false;
      }
      windowCount += 1;
      if (windowCount > RATE_LIMIT_MAX_REQUESTS) {
        if (!rateLimitAudited) {
          rateLimitAudited = true;
          appendAudit({ action: "rate-limit", outcome: "refused", reason: "rate-limit-exceeded" });
        }
        ws.send(JSON.stringify({ type: "result", ok: false, error: "Rate limit exceeded." }));
        return;
      }
      const raw = String(event.data);
      if (Buffer.byteLength(raw, "utf8") > MAX_WS_MESSAGE_BYTES) {
        ws.send(JSON.stringify({ type: "result", ok: false, error: "Request payload exceeds limit." }));
        return;
      }
      try {
        const msg = JSON.parse(raw);
        const reply = await handleAction(bounds, msg);
        ws.send(redact(JSON.stringify({ type: "result", ...redactValue(reply) })));
      } catch {
        ws.send(JSON.stringify({ type: "result", ok: false, error: "Invalid request payload." }));
      }
    });
    ws.addEventListener("close", () => {
      setTimeout(connect, delayMs);
      delayMs = Math.min(delayMs * 2, 30_000);
    });
    ws.addEventListener("error", () => ws.close());
  };
  connect();
}

main().catch((err) => {
  console.error(redactString(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
`;
}
