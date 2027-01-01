import {
  GAME_RCON_PROTOCOLS,
  LINUXGSM_RCON_FORMATS,
  LINUXGSM_RCON_PROTOCOLS,
  linuxGsmRconGame,
  linuxGsmRconTransport,
} from "@opscrew/plan-schema";
import { GAME_RCON_SCRIPT } from "@opscrew/server-agent";
import { FIVEM_SILENT, RUST_CLOSED, TELNET_SILENT } from "./game-agent-script";

/**
 * RCON for the bare-metal games of plan-schema's `LINUXGSM_RCON_GAMES` (#600, #601, ADR 0043's
 * 2026-12-25 amendments), as parts of the native agent's script. They render only for such a game, so the
 * script of every other plan, Arma Reforger's dialect included, keeps its bytes.
 *
 * Which files and settings are the game's comes from its entry in the root-owned bounds: in
 * `rcon.game` with `console: rcon`, and without RCON in `rconOff`, with which the agent takes an
 * earlier plan's settings back. No request names a file, a setting or a port.
 */

/** Module level, for every game with controls or RCON: the agent's own small file. */
export const KEEP_FILE = `// Writes a file only the agent's own user reads, or removes it.
function keepFile(file, text) {
  if (text === undefined) return fs.rmSync(file, { force: true });
  const next = file + ".new";
  fs.rmSync(next, { force: true });
  fs.writeFileSync(next, text, { flag: "wx", mode: 0o600 });
  fs.renameSync(next, file);
}
`;

/** Inside `createAgent`, for the same games: the refused password, remembered over a restart. */
export const RCON_REFUSAL = String.raw`  // A refusal outlasts the agent: some games ban an address after a few. The file holds a salted
  // hash of the refused password and the game's start, never the password.
  const refusalFile = path.posix.join(path.posix.dirname(env.OPSCREW_GAME_CREDENTIALS_FILE), "game-agent.rcon-refused");
  const refusalHash = (password, salt) => createHash("sha256").update(salt + password).digest("hex");
  function setRefusal(start, password) {
    rconRefusedStart = start;
    const salt = randomBytes(16).toString("hex");
    try {
      keep(refusalFile, start === undefined ? undefined : [salt, refusalHash(password, salt), start, ""].join("\n"));
    } catch {}
  }
  function readRefusal(password) {
    try {
      const [, salt, hash, start] = /^([0-9a-f]{32})\n([0-9a-f]{64})\n(\d{0,16})\n$/.exec(read(refusalFile, true));
      if (refusalHash(password, salt) === hash) return start;
    } catch {}
    return undefined;
  }
`;

/** Module level: the fragment, and the check of version 3 bounds. */
export function linuxGsmRconHeader(): string {
  const protocols = [...GAME_RCON_PROTOCOLS, ...LINUXGSM_RCON_PROTOCOLS];
  const udpProtocols = protocols.filter(
    (protocol) => linuxGsmRconTransport({ protocol }) === "udp",
  );
  return String.raw`// RCON of a bare-metal game (#600): the settings' files, the console client and the listener check,
// which set only globalThis.OpsCrewGameRcon.
${GAME_RCON_SCRIPT.replace(/\n$/, "")}
const GAME_RCON = globalThis.OpsCrewGameRcon;
// RCON's passwords read since the start: a rotated one may still be in the game's output.
const rconPasswords = new Set();

${KEEP_FILE}
const RCON_FORMATS = ${JSON.stringify(LINUXGSM_RCON_FORMATS)};
const RCON_PROTOCOLS = ${JSON.stringify(protocols)};
const RCON_UDP = ${JSON.stringify(udpProtocols)};
const RCON_FLAGS = ["whenStopped", "emptyIsOff", "adminPassword", "keepPassword", "logsPassword", "token", "zeroId"];
function validRconGame(game) {
  const only = (value, keys) => value !== null && typeof value === "object" && Object.keys(value).every((key) => keys.includes(key));
  const pointer = (value) => value === undefined || (typeof value === "string" && /^\/[ -~]{1,200}$/.test(value));
  const file = (value) => typeof value === "string" && value.length <= 200 &&
    value.split("/").every((part) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part));
  return only(game, ["writes", ...RCON_FLAGS]) && RCON_FLAGS.every((flag) => game[flag] === undefined || game[flag] === true) &&
    // Only a game whose console takes a token it makes itself has no setting to write.
    Array.isArray(game.writes) && game.writes.length <= 4 && (game.writes.length === 0) === (game.token === true) &&
    game.writes.every((write) => only(write, ["root", "file", "format", "password", "port", "defaultPort", "enabled", "address", "create"]) &&
      (write.root === "data" || write.root === "home") && file(write.file) && RCON_FORMATS.includes(write.format) &&
      pointer(write.password) && pointer(write.port) && pointer(write.address) &&
      (write.defaultPort === undefined || (Number.isInteger(write.defaultPort) && write.defaultPort >= 1 && write.defaultPort <= 65535)) &&
      (write.create === undefined || write.create === true) &&
      (write.enabled === undefined || (only(write.enabled, ["pointer", "text"]) && pointer(write.enabled.pointer) &&
        Array.isArray(write.enabled.text) && write.enabled.text.length === 2 &&
        write.enabled.text.every((text) => typeof text === "string" && /^[A-Za-z0-9]{1,16}$/.test(text)))));
}

// console-command runs over RCON or in the game's tmux session, as the approved plan says.
function validateControlBounds(b) {
  requireSafe(b.controls === undefined || Array.isArray(b.controls));
  const { rcon } = b;
  if (rcon === undefined) {
    requireSafe(b.console === "linuxgsm" && validRconGame(b.rconOff));
    return;
  }
  const dialectOk = rcon.dialect === undefined
    ? b.console === "rcon"
    : (b.console === "rcon" || b.console === "linuxgsm") &&
      Object.hasOwn(GAME_CONTROLS.dialects, rcon.dialect) &&
      GAME_CONTROLS.dialects[rcon.dialect].protocol === rcon.protocol;
  requireSafe(b.rconOff === undefined && rcon !== null && typeof rcon === "object" &&
    RCON_PROTOCOLS.includes(rcon.protocol) && dialectOk &&
    Number.isInteger(rcon.port) && rcon.port >= 1 && rcon.port <= 65535 && validRconGame(rcon.game));
}
`;
}

/**
 * The data helper's side, as the game's user: the game's settings in its own files. The agent sends
 * the password on standard input, whether the game runs and since when. The marker beside
 * `serverfiles` holds SHA-256 hashes of the password OpsCrew wrote last, so that a later agent
 * knows its own password from a user's, and its time says whether the running game is older.
 *
 * It answers `{ state, changed }`: `ready`, or `restart` (the running game hasn't read the
 * settings), `stop` (nothing is safe to write until it is stopped), `missing` (no config yet),
 * `foreign` (a password OpsCrew didn't write, which stays), `logged` (the game would send its log,
 * the password in it, to another server), `unread` (a config the game runs can't be read, so nobody
 * knows whether it would) or `unsafe`.
 */
export const LINUXGSM_RCON_DATA = String.raw`
const RCON_PASSWORD = /^[A-Za-z0-9]{24,128}$/;
const RCON_MARKER = ".opscrew-rcon";
// BattlEye renames its config while the game runs, and gives the name back when it stops.
const BATTLEYE_COPY = /^beserver_x64_active_[0-9a-f]{1,32}\.cfg$/i;

// One file of the game's entry: its bytes, or none yet; and whether its folder is there.
function readRconFile(data, write) {
  const root = write.root === "home" ? path.dirname(data) : data;
  const parts = write.file.split("/");
  const missing = (error) => {
    if (error?.code !== "ENOENT") throw error;
  };
  let folder;
  try {
    folder = directory(root, parts.slice(0, -1).join("/"));
  } catch (error) {
    missing(error);
    return { write };
  }
  const target = path.join(folder, parts.at(-1));
  try {
    return { write, folder, target, own: true, ...readData(root, write.file) };
  } catch (error) {
    missing(error);
  }
  if (write.format === "battleye") {
    const copies = fs.readdirSync(folder).filter((name) => BATTLEYE_COPY.test(name))
      .map((name) => ({ name, at: fs.lstatSync(path.join(folder, name)).mtimeMs })).sort((a, b) => b.at - a.at);
    if (copies.length > 0) {
      const copy = readData(root, [...parts.slice(0, -1), copies[0].name].join("/"));
      return { write, folder, target, bytes: copy.bytes };
    }
  }
  return { write, folder, target };
}

function writeRconFile({ target, st, own }, bytes) {
  // The password is in it: only the game's user reads it from now on.
  if (!own) return writeAtomic(target, bytes, 0o600);
  const { uid, gid, ino, dev, ctimeMs, mode } = st;
  replaceData({ target, st: { uid, gid, ino, dev, ctimeMs, mode: mode & 0o700 } }, bytes);
}

// "logged" when a config the game runs sends its log to another server, "unread" when one can't be
// read safely, else undefined. The game runs valve.rc by itself when it starts. It looks for a
// config in its own folder, then in serverfiles itself, then in valve.
function logSentAway(data, file) {
  const runs = [path.posix.basename(file), "autoexec.cfg", "valve.rc"];
  let state;
  for (let at = 0; at < runs.length; at++) {
    const name = runs[at];
    // The game refuses a name with a backslash.
    if (at < 32 && name.includes("\\")) continue;
    if (at === 32 || !name.split("/").every((part) => /^[A-Za-z0-9_+-][A-Za-z0-9._+-]*$/.test(part))) {
      state = "unread";
      if (at === 32) break;
      continue;
    }
    const places = [path.posix.dirname(file) + "/", "", "valve/"].flatMap((folder) => [name, name.toLowerCase()].map((one) => folder + one));
    for (const place of places) {
      try {
        const log = GAME_RCON.gameLog(readData(data, place).bytes);
        if (log.away) return "logged";
        runs.push(...log.runs.filter((one) => !runs.includes(one)));
        break;
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        state = "unread";
        break;
      }
    }
  }
  return state;
}

function syncRcon(data, b, input) {
  const on = b.rcon !== undefined;
  const game = on ? b.rcon.game : b.rconOff;
  requireSafe(Object.keys(input).sort().join() === (on ? "action,password,running,startedAt" : "action,running,startedAt") &&
    typeof input.running === "boolean" && Number.isSafeInteger(input.startedAt) && input.startedAt >= 0 &&
    (!on || (typeof input.password === "string" && RCON_PASSWORD.test(input.password))));
  const home = path.dirname(data);
  const marker = path.join(home, RCON_MARKER);
  const marked = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (!on && !marked) return { state: "ready", changed: false };
  const known = marked ? readData(home, RCON_MARKER).bytes.toString("latin1").split("\n").filter((line) => /^[0-9a-f]{64}$/.test(line)) : [];
  const hashOf = (text) => createHash("sha256").update(text).digest("hex");
  const files = game.writes.map((write) => readRconFile(data, write))
    // Nothing to take back from a file that isn't there.
    .filter((file) => on || file.bytes !== undefined);
  if (files.some((file) => file.folder === undefined)) return { state: "missing", changed: false };
  const away = on && game.logsPassword ? logSentAway(data, game.writes[0].file) : undefined;
  if (away !== undefined) {
    // The running game may follow that config until its next start, also once the line has gone.
    if (marked && input.running) fs.utimesSync(marker, new Date(), new Date());
    return { state: away, changed: false };
  }
  const next = GAME_RCON.setRconFiles(
    { ...game, writes: files.map((file) => file.write) },
    files.map((file) => file.bytes),
    on ? { port: b.rcon.port, password: input.password } : { off: randomBytes(24).toString("hex") },
    (text) => known.includes(hashOf(text)),
  );
  if (next.refused !== undefined) {
    const states = { "missing-file": "missing", "password-in-use": "foreign" };
    return { state: states[next.refused] ?? "unsafe", changed: false };
  }
  // A copy BattlEye renamed counts as the file only while the game runs.
  const due = files.map((file, index) => ({ file, ...next.files[index] }))
    .filter(({ file, changed }) => changed || (!file.own && !(input.running && file.bytes !== undefined)));
  if (due.length > 0 && input.running && game.whenStopped) return { state: "stop", changed: false };
  const hash = on ? hashOf(input.password) : undefined;
  if (on && (due.length > 0 || !known.includes(hash))) writeAtomic(marker, [...known.slice(-2), hash, ""].join("\n"), 0o600);
  for (const { file, bytes } of due) writeRconFile(file, bytes);
  if (!on) {
    fs.rmSync(marker);
    return { state: "ready", changed: due.length > 0 };
  }
  // The game may have written its file again, readable by others.
  for (const file of files) {
    if (file.own && !due.some((one) => one.file === file) && (file.st.mode & 0o077) !== 0) writeRconFile(file, file.bytes);
  }
  if (due.length > 0) writeAtomic(marker, hash + "\n", 0o600);
  const stale = input.running && input.startedAt > 0 && fs.lstatSync(marker).mtimeMs >= input.startedAt;
  return { state: !stale ? "ready" : game.whenStopped ? "stop" : "restart", changed: due.length > 0 };
}

// Reads a dialect's file-backed ban list (at most 1 MiB, regular file, no links), as the game user.
function readBanList(data, b, input) {
  requireSafe(Object.keys(input).join() === "action" && b.rcon?.dialect !== undefined &&
    Array.isArray(b.controls) && b.controls.some((c) => c.handler === "bans.list" || c.handler === "bans.remove"));
  const file = GAME_CONTROLS.dialects[b.rcon.dialect]?.banListFile;
  requireSafe(typeof file === "string" && relative(file));
  try {
    return { ok: true, text: readData(data, file).bytes.toString("utf8") };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, code: "missing-file" };
    return { ok: false, code: "read-failed" };
  }
}
`;

/**
 * The agent's side, inside `createAgent`: when the settings are written, RCON's state, and with
 * `console: rcon` the command itself. The agent never restarts the game on its own.
 */
export const LINUXGSM_RCON_AGENT = String.raw`  // RCON's settings reach the game's files through the game user's data helper: at the start, when
  // the deploy delivers another password, and for a game that writes its files itself whenever it
  // has started or stopped, since OpsCrew writes those only while it is stopped.
  const rconGame = bounds.rcon?.game ?? bounds.rconOff;
  const RCON_ANSWER = /^\{"state":"(ready|restart|stop|missing|foreign|logged|unread|unsafe)","changed":(true|false)\}\n$/;
  let rconPassword;
  // What the helper last answered, or failed.
  let rconFact;
  // The sync while it runs, which another change waits for: it is the agent's own, and short.
  let rconSyncing;
  let rconSyncAt = bounds.rcon === undefined && !updatePins ? Infinity : 0;
  let rconLooking = false;
  let rconLookAt = 0;
  // The game's start at the last sync, "" when it didn't run.
  let rconSeen;
  // The running game's start on systemd's monotonic clock, "" while it doesn't run, undefined
  // before the first look.
  let gameStart;
  // The start of the game that still has RCON's settings from before, or that refused the password.
  let rconStaleStart;
  let rconRefusedStart;
${RCON_REFUSAL}
`;

/**
 * Sets RCON up and runs `start`, `stop` and `restart` around it. `wait` is how long the agent waits
 * for systemd's `action`, and `startWait` how much longer a start takes with a start script (#609):
 * the settings are written before that script runs, never beside it.
 */
export const linuxGsmRconSync = (
  wait: string,
  startWait: string,
): string => String.raw`  // The game's start, "" while it doesn't run, undefined while systemd can't tell. A unit that is up
  // with no task left has no game.
  async function lookAtGame() {
    if (!(await readGameStart())) return undefined;
    const start = gameStart;
    return start !== "" && !(await gameRunning()) ? "" : start;
  }
  function syncRconConfig(password) {
    if (bounds.rcon !== undefined && password !== rconPassword) {
      rconPassword = password;
      rconFact = rconStaleStart = rconRefusedStart = undefined;
      rconSyncAt = 0;
      if (password !== undefined) {
        rconPasswords.add(password);
        rconRefusedStart = readRefusal(password);
        if (rconRefusedStart === undefined) setRefusal(undefined);
      }
    }
    if (rconGame.token) {
      // Nothing to write: the game made the token and keeps it itself.
      if (password !== undefined) rconFact = "ready";
      return;
    }
    if (rconSyncing || mutating || (bounds.rcon === undefined ? rconFact === "ready" : password === undefined)) return;
    if (now() >= rconSyncAt) {
      mutating = true;
      rconSyncing = runRconSync(password).catch(() => 60000).then((wait) => {
        mutating = false;
        rconSyncing = undefined;
        // Another password may have come meanwhile: that one still needs its own sync.
        if (password === rconPassword) rconSyncAt = now() + wait;
      });
    } else if ((rconGame.whenStopped || rconGame.logsPassword) && updatePins && !rconLooking && now() >= rconLookAt) {
      rconLooking = true;
      lookAtGame().catch(() => undefined).then((start) => {
        rconLooking = false;
        rconLookAt = now() + 10000;
        if (start !== undefined && start !== rconSeen) rconSyncAt = 0;
      });
    }
  }
  // One sync, and how long until the next in milliseconds. The password goes on the helper's
  // standard input alone.
  async function runRconSync(password) {
    const start = await lookAtGame();
    if (start === undefined) {
      if (rconGame.logsPassword) rconFact = "failed";
      return 5000;
    }
    // The start by the wall clock, which the helper compares with its last change of the files.
    const startedAt = start === "" ? 0 : Math.max(0, Math.round(now() - (monotonic() - Number(start)) / 1000));
    const input = { action: "rcon-config", ...(bounds.rcon === undefined ? {} : { password }), running: start !== "", startedAt };
    const response = await dataHelper(input, 10000);
    if (password !== rconPassword) return 0;
    const answer = response.code === 0 ? RCON_ANSWER.exec(response.stdout) : null;
    const before = rconFact;
    // A game that started while the helper wrote may not have read the settings.
    const missed = start === "" && (await lookAtGame()) !== "";
    rconFact = missed ? undefined : answer ? answer[1] : "failed";
    rconSeen = start;
    rconStaleStart = rconFact === "restart" ? start : undefined;
    if (answer?.[2] === "true") recordLast({ action: "rcon-config", outcome: "ok" });
    else if (RCON_HELD.includes(rconFact) && rconFact !== before) {
      recordLast({ action: "rcon-config", outcome: "failed", ...(rconFact === "failed" ? {} : { reason: RCON_REASONS[rconFact] }) });
    }
    if (missed) return 1000;
    if (RCON_HELD.includes(rconFact)) return 60000;
    // A game that writes its files itself also does so soon after its start: look once more.
    const age = now() - startedAt;
    return rconGame.whenStopped && start !== "" && age < 120000 ? 120000 - age : Infinity;
  }

  // What keeps the settings out of the game's files until someone acts.
  const RCON_HELD = ["failed", "missing", "foreign", "logged", "unread", "unsafe"];
  // Why RCON isn't ready, beside the state: only for what the state alone doesn't say.
  const RCON_REASONS = { stop: "stop-first", missing: "no-config", foreign: "password-in-use", logged: "remote-log", unread: "log-unchecked", unsafe: "config-unsafe" };
  // Each state but off lasts until the game has started again (spec FR-9114, FR-9115).
  function rconState() {
    if (bounds.rcon === undefined || rconPassword === undefined) return "off";
    if (rconRefusedStart !== undefined && gameStart !== undefined && rconRefusedStart !== gameStart) setRefusal(undefined);
    if (rconStaleStart !== undefined && rconStaleStart !== gameStart) {
      rconStaleStart = undefined;
      if (rconFact === "restart") rconFact = "ready";
    }
    if (rconRefusedStart !== undefined) return "refused";
    if (rconFact === "ready") return "ready";
    return rconFact === "restart" || rconFact === "stop" ? "restart-needed" : "off";
  }
  function rconHello() {
    if (bounds.rcon === undefined) return { state: "off" };
    const state = rconState();
    const reason = state === "ready" || state === "refused" ? undefined
      : rconGame.token ? "no-token" : RCON_REASONS[rconFact];
    return {
      protocol: bounds.rcon.protocol,
      ...(bounds.rcon.dialect === undefined ? {} : { dialect: bounds.rcon.dialect }),
      state,
      ...(reason === undefined ? {} : { reason }),
    };
  }
  // start, stop and restart as an owner asked for them. RCON's settings go in right before a start.
  // A game that writes its files itself may have changed them since the last look, so each restart
  // stops it, writes them and starts it: only with stop and start granted as well.
  const canCycle = ["stop", "start"].every((action) => bounds.allowedActions.includes(action));
  async function runService(action) {
    const service = (verb, timeout) => execute(SUDO, ["-n", SYSTEMCTL, verb, unit], timeout);
    const pendingRcon = updatePins && !rconGame.token && (bounds.rcon === undefined ? rconFact !== "ready" : rconPassword !== undefined);
    const sync = async () => {
      if (pendingRcon) rconSyncAt = now() + (await runRconSync(rconPassword).catch(() => 60000));
    };
    if (action === "restart" && pendingRcon && rconGame.whenStopped && canCycle) {
      const stopped = await service("stop", 60000);
      if (stopped.code !== 0) return stopped;
      await sync();
      return service("start", 60000${startWait});
    }
    if (action === "start") await sync();
    return service(action, ${wait});
  }
`;

const PUBLIC_NOT_LISTENING =
  "If this stays, the game listens on another port than the plan's gameServer.agent.rcon.port.";

/** What keeps a game from listening for RCON, beyond a start that isn't finished yet. */
const NOT_LISTENING: Readonly<Record<string, string>> = {
  cs2server:
    "If this stays, restart the game and check rcon_password in serverfiles/game/csgo/cfg/cs2server.cfg. If it still does not listen, try adding -usercon to startparameters in lgsm/config-lgsm/cs2server/cs2server.cfg, as OpsCrew's guide shows, and restart the game.",
  arma3server:
    "If this stays, BattlEye is off, or the game reads its config from another folder than serverfiles/battleye, such as serverfiles/battleye/launch.",
  dayzserver:
    "If this stays, BattlEye is off, or the game reads its config from another folder than serverfiles/battleye.",
};

const notListening = (serverScript: string): string =>
  NOT_LISTENING[serverScript] ??
  (linuxGsmRconGame(serverScript)?.port === "public"
    ? PUBLIC_NOT_LISTENING
    : "If this stays, RCON is off in the game's own settings or start parameters.");

/** Listener owner lookup for a bare-metal game's RCON port (#600, #634). */
export const RCON_ADDRESS_LOOKUP = String.raw`  function rconAddress() {
    try {
      const uid = readKernel("/etc/passwd").split("\n").map((line) => line.split(":")).find(([name]) => name === user)?.[2];
      if (!/^\d+$/.test(uid)) return { code: "rcon-port-unknown" };
      const { protocol, port } = bounds.rcon;
      const transport = RCON_UDP.includes(protocol) ? "udp" : "tcp";
      const table = "/proc/net/" + transport;
      const tables = [table, table + "6"].map((file) => {
        try {
          return readKernel(file);
        } catch (error) {
          // A server without IPv6 has no second table.
          if (file !== table && error?.code === "ENOENT") return "";
          throw error;
        }
      });
      return GAME_RCON.rconEndpoint(transport, port, Number(uid), tables);
    } catch {
      return { code: "rcon-port-unknown" };
    }
  }
`;

/** Dialect port for a bare-metal game of `LINUXGSM_RCON_GAMES` with `rcon.dialect` (#634). */
export const LINUXGSM_RCON_DIALECT = String.raw`  function dialectAdapter() {
    const { protocol, port } = bounds.rcon;
    // Mask only known passwords/tokens before parsing so a player name such as "key: x" cannot
    // break JSON or table columns; the dialect redacts each player name before it leaves.
    const mask = (text) => [...new Set([current?.token, ...rconPasswords])].reduce(
      (all, secret) => (typeof secret === "string" && secret.length > 0 ? all.replaceAll(secret, "[REDACTED]") : all),
      text,
    );
    if ((protocol === "source" && rconGame.zeroId !== true) || protocol === "bercon") {
      return {
        protocol,
        version: 1,
        runSession: async (steps, options) => {
          const { address, code } = rconAddress();
          if (code !== undefined) return steps.map(() => ({ receipt: "none", code }));
          return GAME_CONTROLS.createRconAdapter({ protocol, host: address, port }).runSession(steps, options);
        },
      };
    }
    const maxAnswerBytes = protocol === "webrcon" ? 131072 : 65536;
    return GAME_CONTROLS.createCommandSessionAdapter(protocol, async (command, password) => {
      const { address, code } = rconAddress();
      if (code !== undefined) return { receipt: "none", code };
      return GAME_RCON.runCommand({ protocol, host: address, port, zeroId: rconGame.zeroId === true, mask, maxAnswerBytes, WebSocket }, command, password);
    });
  }
  const rconDialectSpec = bounds.rcon?.dialect === undefined ? undefined : GAME_CONTROLS.dialects[bounds.rcon.dialect];
  const rconDialect = bounds.rcon?.dialect === undefined ? undefined : GAME_CONTROLS.createRconDialect(bounds.rcon.dialect, {
    adapter: dialectAdapter(),
    redact: (text) => redact(text, current?.token),
    ...(rconDialectSpec?.banListFile !== undefined ? {
      readBanListFile: async () => {
        const res = await dataHelper({ action: "rcon-banlist" }, 5000, 2 * 1024 * 1024);
        try {
          const parsed = res.code === 0 ? JSON.parse(res.stdout) : undefined;
          if (parsed?.ok === true && typeof parsed.text === "string") return { ok: true, text: parsed.text };
          if (parsed?.ok === false && typeof parsed.code === "string") return { ok: false, code: parsed.code };
        } catch {}
        return { ok: false, code: "read-failed" };
      },
    } : {}),
  });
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
        if ((reply.code === "login-refused" || (bounds.rcon.protocol === "webrcon" && reply.code === "closed-after-send")) && password === rconPassword) {
          setRefusal(start ?? "", password);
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

/** With `console: rcon`: the command over RCON, its receipt and what to do next. */
export const linuxGsmRconConsole = (
  serverScript: string,
): string => String.raw`  const wholeLines = (text) => [...rconPasswords].reduce((all, password) => GAME_RCON.withoutParts(all, password), text);
  const rconFiles = () => bounds.rcon.game.writes.map((write) => (write.root === "data" ? "serverfiles/" : "") + write.file).join(" and ");
  const NEW_TOKEN = "make a new one in the game's own console with server.GenerateAPIToken, store it with opscrew values set " + bounds.rcon.passwordVar + " and run the deploy workflow again";
  const RCON_ERRORS = {
    "game-stopped": () => "The game isn't running. Start it, then try again.",
    "rcon-refused": () => rconGame.token
      ? "The game refused the token of its console, so the agent doesn't send it again until the game has started again or a deploy delivers another. If the token was revoked, " + NEW_TOKEN + "."
      : bounds.rcon.protocol === "webrcon"
      ? "The game closed the connection, as it does with a wrong password, so the agent logs in again only once the game has started again. OpsCrew has written the settings again: restart the game, then try again."
      : "The game refused RCON's password, so the agent logs in again only once the game has started again. OpsCrew has written the settings again: restart the game, then try again.",
    "restart-needed": () => rconFact !== "stop"
      ? "The game hasn't read RCON's settings yet: it reads them only when it starts. Restart it, then try again."
      : "The game hasn't read RCON's settings yet. It writes its settings itself, so OpsCrew changes them only while it is stopped. " +
        (canCycle && bounds.allowedActions.includes("restart")
          ? "Restart it through this agent, which writes them in between, then try again."
          : "Stop it, wait half a minute and start it again, then try again; a restart alone isn't enough."),
    "rcon-off": () => rconGame.token
      ? "The agent has no token for the game's console yet: " + NEW_TOKEN + "."
      : ({
      missing: "RCON isn't set up yet: " + rconFiles() + " isn't there. The game writes it when it first starts, so start the game once; OpsCrew looks again every minute.",
      foreign: rconGame.keepPassword
        ? "RCON isn't set up: " + rconFiles() + " already has an RCON password that OpsCrew didn't write, so it stays. To let OpsCrew set its own, empty it there; OpsCrew looks again every minute."
        : "RCON isn't set up: the game's admin password is RCON's password too, and " + rconFiles() + " already has one that OpsCrew didn't write, so it stays. To let OpsCrew set its own, empty it there while the game is stopped; OpsCrew looks again every minute.",
      logged: "RCON isn't set up: the game writes RCON's password to its log with each command, and " + rconFiles() + ", autoexec.cfg, valve.rc or a config one of them runs sends that log to another server (logaddress_add or logaddress). Remove that line and restart the game to use RCON; OpsCrew looks again every minute.",
      unread: "RCON isn't set up: the game writes RCON's password to its log with each command, and OpsCrew couldn't read every config the game runs, so it can't tell whether one sends that log to another server. In " + rconFiles() + ", autoexec.cfg and valve.rc, look for an exec of a file that is a link, that the game's user can't read, that has an unusual name or that is over 1 MiB, or for more than 32 configs in all, and fix it; then restart the game. OpsCrew looks again every minute.",
      unsafe: "RCON isn't set up: OpsCrew couldn't change its settings in " + rconFiles() + " safely, so the file stays as it is. Look for a setting that is there twice or a line that is broken, and fix it; OpsCrew looks again every minute.",
    })[rconFact] ?? "RCON isn't set up yet. OpsCrew delivers its password with a deploy and writes it into the game's config; check the agent's action log on the server if this stays.",
    "rcon-not-listening": () => "The game doesn't listen for RCON on port " + bounds.rcon.port + ". It may still be starting. " + ${JSON.stringify(notListening(serverScript))},
    "rcon-port-taken": () => "Another program on this server holds RCON's port " + bounds.rcon.port + ", so the agent didn't send the password. Find it with ss -lntup and stop it, or give the game another port in the plan.",
    "rcon-port-unknown": () => "The agent couldn't check which program holds RCON's port " + bounds.rcon.port + ", so it didn't send the password.",
    "login-refused": () => rconGame.token
      ? "The game refused the token of its console. If it was revoked, " + NEW_TOKEN + "."
      : "The game refused RCON's password. OpsCrew writes the settings again now: restart the game, then try again.",
    "login-timeout": () => "The game's RCON on port " + bounds.rcon.port + " didn't answer the login. " +
      (bounds.rcon.protocol === "goldsrc" ? "After five wrong passwords it ignores an address until it starts again. " : bounds.rcon.protocol === "telnet" ? ${JSON.stringify(TELNET_SILENT)} : "") + "Check the game's console log.",
    unreachable: () => "The agent couldn't reach the game's RCON on port " + bounds.rcon.port + ". " +
      (bounds.rcon.protocol === "webrcon" ? ${JSON.stringify(RUST_CLOSED)} : "") + "The game may still be starting.",
  };
${RCON_ADDRESS_LOOKUP}  // One login and the command once. ok only when the game answered it; never the tmux session in
  // its place. Its receipt goes to the reply and the audit, the answer only to the reply.
  async function rconCommand(command, token, entry) {
    const password = rconPassword;
    // Masked before it is cut, or the cut could leave most of a secret.
    const mask = (text) => maskKeyLines(redact(maskStartSecrets(text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")), token).split("\n")).join("\n");
    let result;
    if (rconGame.logsPassword && password !== undefined) {
      // Someone may have changed the game's configs since the last look.
      const wait = await runRconSync(password).catch(() => {
        rconFact = "failed";
        return 60000;
      });
      rconSyncAt = now() + wait;
    }
    await readGameStart();
    const start = gameStart;
    const state = rconState();
    if (!(await gameRunning())) result = { receipt: "none", code: "game-stopped" };
    else if (state !== "ready") result = { receipt: "none", code: { off: "rcon-off", refused: "rcon-refused" }[state] ?? state };
    else {
      const { protocol, port } = bounds.rcon;
      const { address, code } = rconAddress();
      if (code !== undefined) result = { receipt: "none", code };
      else if (protocol !== "bercon") result = await GAME_RCON.runCommand({ protocol, host: address, port, zeroId: rconGame.zeroId === true, mask, WebSocket }, command, password);
      else {
        [result] = await GAME_CONTROLS.createRconAdapter({ protocol, host: address, port }).runSession([{ command }], { password });
        if (result.receipt === "answered") result = { ...result, ...GAME_RCON.maskedAnswer(result.answer, { mask, secret: password, maxBytes: 16384 }) };
      }
      // Rust closes the connection on a wrong password, sometimes only after the command.
      if ((result.code === "login-refused" || (protocol === "webrcon" && result.code === "closed-after-send")) && password === rconPassword) {
        // Write the settings again, so that the game's next start reads the right password.
        setRefusal(start ?? "", password);
        rconSyncAt = 0;
      }
    }
    const { receipt, code } = result;
    Object.assign(entry, { receipt, ...(code === undefined ? {} : { code }) });
    const cut = result.truncated ? { truncated: true } : {};
    if (receipt === "acknowledged") return { ok: true, delivery: "rcon", receipt, ...cut };
    if (receipt === "answered") {
      entry.replyLength = result.answer.length;
      if (!result.failed) return { ok: true, delivery: "rcon", receipt, reply: result.answer, ...cut };
      entry.code = "command-failed";
      return { ok: false, delivery: "rcon", receipt, code: entry.code, error: "The game says that the command failed: " + result.answer, ...cut };
    }
    const error = code === "refused-or-limited"
      ? "The game answered with its one message for a wrong password and for " +
        (bounds.rcon.protocol === "darkplaces" ? "a login that others' requests pushed out" : "too many commands at once") +
        ", which anyone on the internet can cause on its public port, so the command most likely didn't run. Check the game before you send it again; the agent never sends a command twice. If this stays, restart the game: it reads RCON's password when it starts."
      : receipt === "unknown"
      ? "The command reached the game's RCON, but the game confirmed nothing in time, so it may have run. " +
        (bounds.rcon.protocol === "fivem" ? ${JSON.stringify(FIVEM_SILENT)} : "Some games don't answer a command they don't know. ") + "Check the game before you send it again; the agent never sends a command twice."
      : (RCON_ERRORS[code] ?? (() => "The game's RCON on port " + bounds.rcon.port + " answered with something the agent couldn't read. Check that the port is RCON's."))() +
        " Nothing was sent to the game.";
    return { ok: false, delivery: "rcon", receipt, code, error };
  }
`;
