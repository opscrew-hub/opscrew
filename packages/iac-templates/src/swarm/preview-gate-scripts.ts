// biome-ignore-all lint/suspicious/noTemplateCurlyInString: generated Node.js and POSIX shell, not JS templates.
/**
 * The two programs of the preview gate (feature 113, plan.md D7, ADR 0026's amendment of
 * 2026-12-30), which lets GitHub start and remove the previews of a Docker Swarm in the user's
 * Portainer. The front reads what comes from the internet and has no Docker access; the runner has
 * Docker access, and no network leads to it or from it. A request crosses between them as one small
 * file in a folder, its answer as one in another folder that the front can only read.
 */
import { SWARM_PREVIEW_HELPER_PATH } from "./previews";

/** Where the runner is mounted; it takes the root of every path it uses from its own. */
export const PREVIEW_GATE_RUNNER_PATH = "/usr/local/libexec/opscrew-preview-runner";

/** Where the front is mounted. */
export const PREVIEW_GATE_FRONT_PATH = "/opt/opscrew/preview-gate.mjs";

/** The one path the front answers on. */
export const PREVIEW_GATE_REQUEST_PATH = "/v1/previews";

/** The front's port, on the gate's own network only. */
export const PREVIEW_GATE_PORT = 8080;

/** The front's user and group; the runner has the same group, and the front's files its rights. */
export const PREVIEW_GATE_UID = 1000;

/** What the front allows, which the plan and the approval name. */
export const PREVIEW_GATE_LIMITS = {
  /** The longest request, in bytes: `up`, six digits and a digest take 82. */
  bodyBytes: 128,
  /** Requests a minute with the right token. */
  perMinute: 30,
  /** Requests a minute without it, counted apart so that guessing can't use up GitHub's. */
  refusedPerMinute: 60,
  /** Requests that wait for the runner at once. */
  waiting: 8,
  /** Requests the runner works on at once. */
  running: 4,
} as const;

/** What OpsCrew asks the runner, as its one argument, before it removes the gate. */
export const PREVIEW_GATE_CLOSE = "close";

/** Where both halves find each other's files, and the runner its recipe and its own. */
export const PREVIEW_GATE_PATHS = {
  requests: "/run/opscrew/requests",
  answers: "/run/opscrew/answers",
  work: "/run/opscrew/work",
  recipe: "/run/opscrew/recipe",
} as const;

/**
 * The front (Node.js, no package): `POST /v1/previews` with the gate's token and one line, `up <n>
 * sha256:<64 hex>`, `down <n>` or `list`. It knows only the token's SHA-256. A request without the
 * right token gets the same `401` whatever it asks, before its body is read. The answer is the
 * runner's text, whose last line is `exit <code>`; until it comes, an empty line every 10 seconds
 * keeps Cloudflare from ending the request.
 */
export function renderPreviewGateFront(): string {
  const { bodyBytes, perMinute, refusedPerMinute, waiting } = PREVIEW_GATE_LIMITS;
  return `// OpsCrew's preview gate, the half GitHub reaches. It has no Docker access: it checks each request
// and hands it to the runner as a file of at most ${bodyBytes} bytes.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const { env } = process;
const REQUESTS = env.OPSCREW_GATE_REQUESTS ?? "${PREVIEW_GATE_PATHS.requests}";
const ANSWERS = env.OPSCREW_GATE_ANSWERS ?? "${PREVIEW_GATE_PATHS.answers}";
const PORT = Number(env.OPSCREW_GATE_PORT ?? ${PREVIEW_GATE_PORT});
const WAIT_MS = Number(env.OPSCREW_GATE_MINUTES ?? 120) * 60_000;
const QUIET_MS = Number(env.OPSCREW_GATE_QUIET_MS ?? 10_000);
if (!/^[0-9a-f]{64}$/.test(env.OPSCREW_GATE_TOKEN_SHA256 ?? "")) {
  throw new Error("OPSCREW_GATE_TOKEN_SHA256 is not a SHA-256.");
}
const EXPECTED = Buffer.from(env.OPSCREW_GATE_TOKEN_SHA256, "hex");
const REQUEST = /^(?:up [1-9][0-9]{0,5} sha256:[0-9a-f]{64}|down [1-9][0-9]{0,5}|list)$/;

const log = (what) => console.log(new Date().toISOString() + " " + what);

/** At most \`perMinute\` requests a minute, as many at once. */
function limit(perMinute) {
  let left = perMinute;
  let at = performance.now();
  return () => {
    const now = performance.now();
    left = Math.min(perMinute, left + ((now - at) * perMinute) / 60_000);
    at = now;
    if (left < 1) return false;
    left -= 1;
    return true;
  };
}
const known = limit(${perMinute});
const unknown = limit(${refusedPerMinute});
let waiting = 0;

const HEADERS = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
/** Answers and ends the connection, so that nothing more of the request is read. */
function refuse(res, status, text) {
  if (res.headersSent) return;
  res.writeHead(status, { ...HEADERS, connection: "close" });
  res.end(text + "\\n");
}

/** The runner's answer to the request \`name\`. */
async function answerTo(name, res) {
  const end = performance.now() + WAIT_MS;
  let quiet = performance.now();
  for (;;) {
    try {
      return readFileSync(ANSWERS + "/" + name, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const now = performance.now();
    if (now > end) {
      // Nobody waits for it any more, so it doesn't start later.
      rmSync(REQUESTS + "/" + name, { force: true });
      return "exit 124\\n";
    }
    if (now - quiet >= QUIET_MS && !res.destroyed) {
      quiet = now;
      res.write("\\n");
    }
    await sleep(250);
  }
}

async function ask(request, res) {
  if (!REQUEST.test(request)) {
    log("refused request");
    refuse(res, 400, "refused request");
    return;
  }
  if (waiting >= ${waiting}) {
    log("refused busy");
    refuse(res, 503, "busy");
    return;
  }
  waiting += 1;
  try {
    // The time first, so that the runner takes the requests in their order.
    const name = String(Date.now()).padStart(13, "0") + "-" + randomBytes(16).toString("hex");
    writeFileSync(REQUESTS + "/." + name, request, { flag: "wx", mode: 0o640 });
    renameSync(REQUESTS + "/." + name, REQUESTS + "/" + name);
    log("asked " + request.split(" ").slice(0, 2).join(" "));
    res.writeHead(200, HEADERS);
    res.flushHeaders();
    res.end(await answerTo(name, res));
  } catch (error) {
    log("failed " + (error.code ?? "error"));
    if (res.headersSent) res.end("exit 70\\n");
    else refuse(res, 500, "failed");
  } finally {
    waiting -= 1;
  }
}

function handle(req, res) {
  res.on("error", () => {});
  const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
  // Digests of one length, whatever was sent, compared in a time that says nothing of either.
  if (!timingSafeEqual(createHash("sha256").update(given).digest(), EXPECTED)) {
    if (!unknown()) return refuse(res, 429, "too many requests");
    log("refused token");
    return refuse(res, 401, "unauthorized");
  }
  if (!known()) {
    log("refused rate");
    return refuse(res, 429, "too many requests");
  }
  if (req.url !== "${PREVIEW_GATE_REQUEST_PATH}") {
    log("refused path");
    return refuse(res, 404, "not found");
  }
  if (req.method !== "POST") {
    log("refused method");
    return refuse(res, 405, "method not allowed");
  }
  const tooLong = () => {
    log("refused size");
    refuse(res, 413, "too long");
  };
  if (Number(req.headers["content-length"] ?? 0) > ${bodyBytes}) return tooLong();
  let text = "";
  req.setEncoding("latin1");
  req.on("error", () => {});
  req.on("data", (chunk) => {
    if (text.length > ${bodyBytes}) return;
    text += chunk;
    if (text.length > ${bodyBytes}) tooLong();
  });
  req.on("end", () => {
    if (text.length <= ${bodyBytes}) void ask(text.replace(/\\n$/, ""), res);
  });
}

const server = http.createServer(
  { maxHeaderSize: 8_192, headersTimeout: 10_000, requestTimeout: 15_000, keepAliveTimeout: 5_000 },
  handle,
);
server.maxConnections = 64;
server.listen(PORT, () => log("ready on " + server.address().port));
process.on("SIGTERM", () => process.exit(0));
`;
}

/**
 * The runner (POSIX sh, BusyBox): unpacks the approved recipe into memory, then runs
 * `opscrew-swarm-preview`, the own Swarm's helper, for each request the front hands over and every
 * hour for idle previews. It takes the front for hostile: only regular files with the front's kind
 * of name, at most {@link PREVIEW_GATE_LIMITS}' length, and what they ask is for the helper to
 * check, which refuses anything but a number and a digest. A request whose work a restart cut off
 * is still in its folder and starts again. Run with {@link PREVIEW_GATE_CLOSE}, it takes no more of
 * them and removes every preview, for the gate's own removal.
 */
export function renderPreviewGateRunner(): string {
  const { bodyBytes, running } = PREVIEW_GATE_LIMITS;
  return `#!/bin/sh
# OpsCrew's preview gate, the half that runs Docker. No network leads here: a request is a file of at
# most ${bodyBytes} bytes in a folder the front writes, and opscrew-swarm-preview checks and runs it.
set -eu
umask 027
LC_ALL=C
export LC_ALL

case "$0" in
  *${PREVIEW_GATE_RUNNER_PATH}) ROOT="\${0%${PREVIEW_GATE_RUNNER_PATH}}" ;;
  *) echo "Run this as ${PREVIEW_GATE_RUNNER_PATH}." >&2; exit 64 ;;
esac
APP="$OPSCREW_APP"
case "$APP" in "" | -* | *[!a-z0-9-]*) echo "OPSCREW_APP is no app's name." >&2; exit 64 ;; esac
HELPER="$ROOT${SWARM_PREVIEW_HELPER_PATH}"
RECIPE="$ROOT/srv/apps/$APP/previews"
REQUESTS="$ROOT${PREVIEW_GATE_PATHS.requests}"
ANSWERS="$ROOT${PREVIEW_GATE_PATHS.answers}"
WORK="$ROOT${PREVIEW_GATE_PATHS.work}"
# Where the helper keeps a registry login while it runs.
TMPDIR="$WORK"
export TMPDIR
mkdir -p "$WORK/jobs"

# "close", which OpsCrew runs in this container before it removes the gate: it takes no request any
# more, and removes each preview. It ends with 75 while something is left, and is run again. What
# isn't this app's preview the helper refuses, and it stays.
if [ "$#" -gt 0 ]; then
  if [ "$*" != ${PREVIEW_GATE_CLOSE} ]; then echo "Unknown command." >&2; exit 64; fi
  : > "$WORK/closed"
  left=""
  if [ -n "$(ls "$WORK/jobs")" ]; then left=1; fi
  began="$(date +%s)"
  listed="$(timeout 30 "$HELPER" "$APP" list < /dev/null)" || { echo "$listed"; exit 75; }
  for n in $(echo "$listed" | sed -n 's/^\\([1-9][0-9]*\\) .*/\\1/p'); do
    if [ "$(($(date +%s) - began))" -ge 60 ]; then left=1; break; fi
    said="$(timeout 120 "$HELPER" "$APP" down "$n" < /dev/null)" || true
    case "$said" in
      *": removed $n" | *": refused label") ;;
      *) left=1 ;;
    esac
    echo "$n \${said##*: }"
  done
  if [ -n "$left" ]; then exit 75; fi
  exit 0
fi

# The recipe, one file a line: its path and its content in base64. The helper checks each file
# against the approved list before each request.
while read -r path data; do
  case "$path" in
    "" | /* | *..* | *[!A-Za-z0-9._/-]*) echo "The recipe is damaged." >&2; exit 65 ;;
  esac
  mkdir -p "$(dirname "$RECIPE/$path")"
  printf '%s' "$data" | base64 -d > "$RECIPE/$path"
done < "$ROOT${PREVIEW_GATE_PATHS.recipe}"
(umask 077 && printf '%s' "\${OPSCREW_PREVIEW_VALUES:-}" | base64 -d > "$RECIPE/values.env")
token="\${OPSCREW_GHCR_READ_TOKEN:-}"
# No request holds a place for ever: the front has given up by then too.
most="$((\${OPSCREW_GATE_MINUTES:-120} * 60))"
unset OPSCREW_PREVIEW_VALUES OPSCREW_GHCR_READ_TOKEN SSH_ORIGINAL_COMMAND

# <13 digits>-<32 hex digits>, as the front names a request.
name_ok() {
  case "$1" in *[!0-9a-f-]*) return 1 ;; esac
  ms="\${1%%-*}"
  id="\${1#*-}"
  case "$ms" in *[!0-9]*) return 1 ;; esac
  case "$id" in *-*) return 1 ;; esac
  [ "\${#ms}" -eq 13 ] && [ "\${#id}" -eq 32 ]
}

# Runs the request $2 (named $1) and writes its answer: what the helper said, then its exit code.
handle() {
  code=0
  case "$2" in
    up\\ *) said="$(printf '%s\\n' "$token" | SSH_ORIGINAL_COMMAND="$2" timeout "$most" "$HELPER" "$APP")" || code=$? ;;
    *) said="$(SSH_ORIGINAL_COMMAND="$2" timeout "$most" "$HELPER" "$APP" < /dev/null)" || code=$? ;;
  esac
  printf '%s\\nexit %s\\n' "$said" "$code" > "\${ANSWERS:?}/.$1"
  mv -f "\${ANSWERS:?}/.$1" "\${ANSWERS:?}/$1"
  rm -f "\${REQUESTS:?}/\${1:?}"
  rm -f "\${WORK:?}/jobs/\${1:?}"
}

# What the helper recorded since the last look, so that the container's own log shows it: one line for
# each request and each cleanup, with no value and no address in it.
RECORD="$RECIPE/state/previews.log"
recorded() { if [ -f "$RECORD" ]; then wc -l < "$RECORD" | tr -d ' '; else echo 0; fi; }

trap 'exit 0' TERM INT
cleaned=0
shown="$(recorded)"
echo "Ready for the previews of $APP."
while :; do
  : > "$WORK/alive"
  begun=" "
  for file in "$REQUESTS"/*; do
    name="\${file##*/}"
    if [ "$name" = "*" ] || [ -d "$file" ] || [ -e "$WORK/jobs/$name" ]; then continue; fi
    if ! name_ok "$name" || [ -L "$file" ] || [ ! -f "$file" ]; then
      echo "Removed a file that is no request." >&2
      rm -f "\${REQUESTS:?}/\${name:?}"
      continue
    fi
    # The rest waits for its turn.
    if [ "$(ls "$WORK/jobs" | wc -l)" -ge ${running} ]; then break; fi
    # One byte more than a request may have: the helper refuses what is too long like the rest.
    request="$(timeout 2 head -c ${bodyBytes + 1} "$file" 2>/dev/null || true)"
    # Two for one pull request start in their order: the later one with the next look.
    number="\${request#* }"
    number="\${number%% *}"
    case "$begun" in *" $number "*) continue ;; esac
    begun="$begun$number "
    : > "$WORK/jobs/$name"
    if [ -e "$WORK/closed" ]; then
      rm -f "\${WORK:?}/jobs/\${name:?}"
      break
    fi
    handle "$name" "$request" &
  done
  now="$(date +%s)"
  if [ "$((now - cleaned))" -ge 3600 ]; then
    cleaned="$now"
    "$HELPER" "$APP" gc < /dev/null &
  fi
  lines="$(recorded)"
  if [ "$lines" -gt "$shown" ]; then sed -n "$((shown + 1)),\${lines}p" "$RECORD"; fi
  shown="$lines"
  # The front read an answer long before it is this old.
  find "$ANSWERS" -type f -mmin +5 -delete 2>/dev/null || true
  sleep 1
done
`;
}

/** The recipe as the runner unpacks it ({@link renderPreviewGateRunner}): one file a line. */
export function previewGateBundle(recipeFiles: Readonly<Record<string, string>>): string {
  return Object.keys(recipeFiles)
    .sort()
    .map((path) => `${path} ${Buffer.from(recipeFiles[path] ?? "", "utf8").toString("base64")}\n`)
    .join("");
}
