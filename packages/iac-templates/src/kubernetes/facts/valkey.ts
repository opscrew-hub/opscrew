/**
 * Valkey in a cluster. All it holds is in memory. It has numbered databases, of which the app gets the
 * sixteen a server has by default; a restore moves those, at once and as one change, to sixteen others.
 */
import { createHash } from "node:crypto";
import { serviceSpec } from "../../catalog";
import { catalogCommand, refused } from "./shared";
import { type DatabaseSwap, type KubernetesDatabase, SET_ASIDE } from "./types";

const PORT = serviceSpec("valkey").port;
/** The databases of the app: 0 to 15. What is aside is in the sixteen after them. */
const APP = 16;
/** The one that holds the name of what is aside. */
const NAMES = APP * 2;
/** Where a load reads the copy, with a server of its own. */
const OWN_PORT = 6380;

const cli = (host: string, more = "") => `valkey-cli -h ${host}${more}`;
/** Lua that runs as one change, which the server's log has whole or not at all. It answers `OK`. */
const change = (host: string, lua: string, ...args: string[]) =>
  `[ "$(${cli(host)} EVAL "${lua} return 'OK'" 0 ${args.join(" ")})" = OK ]`;

const IS_ASIDE = `redis.call('SELECT', ${NAMES}) if redis.call('EXISTS', ARGV[1]) == 1 then`;
const FORGET = `redis.call('SELECT', ${NAMES}) redis.call('DEL', ARGV[1]) end`;
const DROP = `${IS_ASIDE} for i = ${APP}, ${NAMES - 1} do redis.call('SELECT', i) redis.call('FLUSHDB') end ${FORGET}`;

/** Sends one page of the keys of a database of the load's own server to the same one at `ARGV[2]`. */
const SEND = [
  "local r = redis.call('SCAN', ARGV[1], 'COUNT', 100)",
  `if #r[2] > 0 then redis.call('MIGRATE', ARGV[2], ${PORT}, '', ARGV[3], 600000, 'COPY', 'REPLACE', 'AUTH2', 'default', ARGV[4], 'KEYS', unpack(r[2])) end`,
  "return r[1]",
].join(" ");

const SWAP: DatabaseSwap = {
  needs: "memory",
  copies: false,
  answers: (host) => `[ "$(${cli(host)} PING)" = PONG ]`,
  // A cache makes its own room, by what it used least.
  room: (host) =>
    `${cli(host)} INFO memory | tr -d '\\r' | awk -F: '{ of[$1] = $2 } END { if (!of["maxmemory"]) exit 1; free = of["maxmemory"] - of["used_memory"]; if (of["maxmemory_policy"] != "noeviction") free = 1e15; printf "%.0f %.0f\\n", (free > 0 ? free : 0) / 1024, of["used_memory"] / 1024 }'`,
  left: (host) => `${cli(host, ` -n ${NAMES}`)} --scan --pattern '${SET_ASIDE}*'`,
  aside: (host, name) =>
    change(
      host,
      `for i = 0, ${APP - 1} do redis.call('SWAPDB', i, i + ${APP}) end redis.call('SELECT', ${NAMES}) redis.call('SET', ARGV[1], 1)`,
      name,
    ),
  back: (host, name) =>
    change(
      host,
      `${IS_ASIDE} for i = 0, ${APP - 1} do redis.call('SELECT', i) redis.call('FLUSHDB') redis.call('SWAPDB', i, i + ${APP}) end ${FORGET}`,
      name,
    ),
  done: (host, name) => change(host, DROP, name),
  byHand: (name) => ({
    save: `sh -c 'REDISCLI_AUTH="$VALKEY_PASSWORD" valkey-cli --rdb -'`,
    drop: `sh -c 'REDISCLI_AUTH="$VALKEY_PASSWORD" valkey-cli EVAL "${DROP.replaceAll("'", '\\"')}" 0 ${name}'`,
  }),
};

export const VALKEY: KubernetesDatabase = {
  command: ({ plan, service, folder }) =>
    catalogCommand(plan, service, folder, ["--dir", folder, "--databases", String(NAMES + 1)]),
  user: { runAsUser: 999, runAsGroup: 1000 },
  dataFolder: "valkey",
  environment: () => ({}),
  writable: ["/tmp"],
  // While it reads its data it says so. A password that changed since the Pod started is no reason.
  ready: [
    "sh",
    "-c",
    `REDISCLI_AUTH="$VALKEY_PASSWORD" ${cli("127.0.0.1")} PING 2>&1 | grep -Eq 'PONG|WRONGPASS'`,
  ],
  // A stop of a queue writes all of its data to the disk.
  stopGraceSeconds: 120,
  clientMemoryMb: 64,
  // The copy in a server of its own, while it is sent.
  loadMemoryMb: ({ memoryMb }) => memoryMb + 64,
  login: () => 'export REDISCLI_AUTH="$VALKEY_PASSWORD"',
  // A login of Valkey's sends the password as it is: the app's own do so every time they connect.
  passwords: (host) => {
    const answers = (side: string) =>
      `[ "$(printf 'AUTH default %s\\n' "$${side}_VALKEY_PASSWORD" | ${cli(host)} 2>&1)" = OK ]`;
    return [
      `if ! ${answers("TO")}; then`,
      `  ${answers("FROM")} || ${refused(`${host} takes neither the old nor the new password. Nothing was changed in it.`)}`,
      `  printf 'AUTH default %s\\nACL SETUSER default resetpass %s\\n' "$FROM_VALKEY_PASSWORD" "$SET_VALKEY_PASSWORD" | ${cli(host)} > /dev/null`,
      `  ${answers("TO")} || ${refused(`${host} did not take the new password.`)}`,
      "fi",
      // Also when it had the new one already: a try before this may have ended between the two.
      `[ "$(printf 'AUTH default %s\\nACL SAVE\\n' "$TO_VALKEY_PASSWORD" | ${cli(host)} | grep -cx OK)" = 2 ] || ${refused(`${host} has the new password, but could not keep it for a restart.`)}`,
    ].join("\n");
  },
  stored: (password) => `#${createHash("sha256").update(password).digest("hex")}`,
  size: (host) =>
    `${cli(host)} INFO memory | tr -d '\\r' | awk -F: '$1 == "used_memory" { printf "%.0f\\n", $2 / 1024 + 1; found = 1 } END { exit !found }'`,
  load: (_part, host, file) => {
    const [folder, name] = [
      file.slice(0, file.lastIndexOf("/")),
      file.slice(file.lastIndexOf("/") + 1),
    ];
    return [
      'password="$REDISCLI_AUTH"; unset REDISCLI_AUTH',
      `valkey-server --port ${OWN_PORT} --bind 127.0.0.1 --save "" --appendonly no --databases ${NAMES + 1} --dir ${folder} --dbfilename ${name} > /tmp/source.log 2>&1 &`,
      "source=$!",
      `until [ "$(valkey-cli -p ${OWN_PORT} PING 2> /dev/null)" = PONG ]; do`,
      '  kill -0 "$source" 2> /dev/null || { echo "ERROR: the copy is no whole Valkey file." >&2; exit 1; }',
      "  sleep 1",
      "done",
      `db=0; while [ "$db" -lt ${APP} ]; do`,
      "  cursor=0",
      "  while :; do",
      `    cursor="$(printf 'EVAL "%s" 0 %s %s %s %s\\n' ${`"${SEND}"`} "$cursor" ${host} "$db" "$password" | valkey-cli -p ${OWN_PORT} -n "$db")"`,
      '    case "$cursor" in',
      "      0) break ;;",
      `      "" | *[!0-9]*) echo "ERROR: $cursor" >&2; kill "$source"; exit 1 ;;`,
      "    esac",
      "  done",
      "  db=$((db + 1))",
      "done",
      'kill "$source"; wait "$source"; true',
    ].join("\n");
  },
  restore: SWAP,
};
