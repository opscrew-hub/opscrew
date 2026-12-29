// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * ADR 0042 Follow-up PR 5: Copy control for multi-server scaling controllers.
 *
 * - {@link renderCopyControlScript}: POSIX `sh` forced-command script installed at
 *   `/usr/local/sbin/opscrew-copy-control` (`root:root`, `0755`) on each copy server in
 *   `app.servers` (outside `app`). Bound via `restrict,command="/usr/local/sbin/opscrew-copy-control <app>"`
 *   in the deploy user's `authorized_keys`, parsing `SSH_ORIGINAL_COMMAND` with zero `eval` and a
 *   strict allowlist (`status`, `stats`, `start <image>`, `stop`). A start and a stop take the
 *   server's deploy lock, and answer {@link COPY_CONTROL_BUSY_EXIT} while a deploy or a hold has it.
 * - {@link buildCopyControlStep} / {@link planCopyControl} / {@link copyControlStepScripts}:
 *   hash-approved `copy-control` host step that installs, updates, and removes the script and its
 *   forced-command `authorized_keys` line while enforcing ADR 0042 D4 isolation (`otherApps` empty
 *   and public key never placed outside this app's copies or without its forced command).
 */
import { closedTest, holdTest, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { appDirs } from "./constants";
import {
  COPY_GATE_DIR_REL,
  COPY_GATE_OUT_REL,
  COPY_SELF_START_LAST_CONTACT_REL,
  COPY_SELF_START_MARKER_REL,
  COPY_SELF_START_SCRIPT,
  COPY_SELF_START_SERVICE_TEXT,
  COPY_SELF_START_SERVICE_UNIT,
  COPY_SELF_START_SILENCE_SEC,
  COPY_SELF_START_TIMER_TEXT,
  COPY_SELF_START_TIMER_UNIT,
  type CopySelfStartConfigInput,
  CopySelfStartConfigSchema,
  copySelfStartDropInDir,
  copySelfStartDropInPath,
  copySelfStartDropInText,
  copySelfStartFileHashes,
  copySelfStartService,
  copySelfStartTimer,
  renderCopySelfStartScript,
} from "./copy-self-start";
import { type HostFacts, otherActiveApps } from "./facts";
import { APT_FUNCTIONS, buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostFinding,
  type HostPlan,
  type HostStep,
  PublicKeyLineSchema,
  Sha256Schema,
} from "./types";

/** Current version of the `opscrew-copy-control` script (line 2 comment). */
export const COPY_CONTROL_VERSION = 5;

/** The version installed on a server whose key line names workers (feature 100). */
export const COPY_CONTROL_WORKERS_VERSION = 6;

/** The version installed on a kept web copy behind a provider load balancer (feature 112). */
export const COPY_CONTROL_GATE_VERSION = 7;

/** The version installed on a kept copy that supports multi-server crash-loop rollback (feature 115). */
export const COPY_CONTROL_ROLLBACK_VERSION = 8;

/**
 * In an app's folder on a copy server: an empty file per worker the controller stopped there. A
 * deploy on that server reads it (`IDLE_WORKERS_DIR` in iac-templates).
 */
export const COPY_CONTROL_IDLE_WORKERS_REL = ".controllers/idle-workers";

const WorkerNamesSchema = z
  .array(z.string().regex(/^[a-z][a-z0-9-]*$/))
  .min(1)
  .max(10)
  .refine((names) => new Set(names).size === names.length);

/** Root-owned forced-command script installed on each copy server (`root:root`, mode `0755`). */
export const COPY_CONTROL_SCRIPT = "/usr/local/sbin/opscrew-copy-control";

/** Relative path of the copy-control private key on `app` (mode `0600`, deploy user; never in repo/plan/logs). */
export const COPY_CONTROL_PRIVATE_KEY_REL = ".controllers/copy-control.key";

/** Relative path of the pinned `known_hosts` file for copy servers on `app`. */
export const COPY_CONTROL_KNOWN_HOSTS_REL = ".controllers/copy-control.known_hosts";

/** Absolute path of the copy-control private key on `app`: `/srv/apps/<app>/.controllers/copy-control.key`. */
export function copyControlPrivateKeyPath(app: string): string {
  AppNameSchema.parse(app);
  return `${appDirs(app).app}/${COPY_CONTROL_PRIVATE_KEY_REL}`;
}

/** Comment prefix marking a copy-control key in the deploy user's `authorized_keys`. */
export const COPY_CONTROL_KEY_COMMENT = "opscrew-copy-control:";

/** Comment marking `app`'s copy-control key in `authorized_keys`: `opscrew-copy-control:<app>`. */
export function copyControlKeyComment(app: string): string {
  AppNameSchema.parse(app);
  return `${COPY_CONTROL_KEY_COMMENT}${app}`;
}

/** A public key without its comment: `<type> <base64>`. */
const BarePublicKeySchema = z.string().regex(/^[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,3}$/, {
  message: "must be one OpenSSH public key (<type> <base64>)",
});

/** Extracts `<type> <base64>` from a single OpenSSH public key line, rejecting private keys. */
export function normalizeCopyControlPublicKey(publicKey: string): string {
  const trimmed = publicKey.trim();
  if (/PRIVATE KEY/i.test(trimmed)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The copy-control host step accepts a public key only, never a private key.",
    );
  }
  const checked = PublicKeyLineSchema.safeParse(trimmed);
  if (!checked.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The copy-control public key must be a single OpenSSH public key line.",
    );
  }
  const parts = trimmed.split(/\s+/);
  const bare = `${parts[0] ?? ""} ${parts[1] ?? ""}`;
  return BarePublicKeySchema.parse(bare);
}

/** SHA-256 of the normalized bare copy-control public key (`<type> <base64>`). */
export function copyControlPublicKeySha256(publicKey: string): string {
  return sha256Hex(normalizeCopyControlPublicKey(publicKey));
}

/** Extracts the base64 key blob from an `authorized_keys` line (with or without leading options). */
function authorizedKeyBlob(line: string): string | undefined {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return undefined;
  const match =
    /(?:^|\s)(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/]+={0,3})(?:\s|$)/.exec(
      trimmed,
    );
  return match?.[1];
}

/**
 * The copy-control key line in the copy server's deploy user `authorized_keys`:
 * `restrict,command="/usr/local/sbin/opscrew-copy-control <app>" <type> <base64> opscrew-copy-control:<app>`.
 * With `workers` (feature 100) the command is `opscrew-copy-control <app> --workers <a>,<b>`: the
 * server then accepts only the worker commands, for only those workers.
 */
export function copyControlKeyLine(
  publicKey: string,
  app: string,
  workers?: readonly string[],
): string {
  AppNameSchema.parse(app);
  const bare = normalizeCopyControlPublicKey(publicKey);
  const allowed =
    workers === undefined ? "" : ` --workers ${WorkerNamesSchema.parse([...workers]).join(",")}`;
  return `restrict,command="${COPY_CONTROL_SCRIPT} ${app}${allowed}" ${bare} ${copyControlKeyComment(app)}`;
}

/** True for `app`'s own key line with its forced command, whichever workers it names. */
function isOwnKeyLine(line: string, bare: string, app: string): boolean {
  const plain = copyControlKeyLine(bare, app);
  return line === plain || line.replace(/ --workers [a-z0-9,-]+(?=" )/, "") === plain;
}

/**
 * ERE (and JavaScript RegExp) matching a copy-control key line in OpsCrew's exact forced-command
 * form for any app: preserved by `deploy-key` and parsed into `deployUser.copyControlKeys`.
 */
export const COPY_CONTROL_KEY_LINE_RE = `^restrict,command="${COPY_CONTROL_SCRIPT} [a-z0-9][a-z0-9-]*( --workers [a-z][a-z0-9,-]*)?" [^ ]+ [^ ]+ ${COPY_CONTROL_KEY_COMMENT}[a-z0-9][a-z0-9-]*$`;

/** Parsed JSON output of `opscrew-copy-control <app>` for `status`. */
export const CopyControlStatusSchema = z.strictObject({
  app: AppNameSchema,
  running: z.boolean(),
  status: z.enum([
    "running",
    "exited",
    "restarting",
    "created",
    "paused",
    "dead",
    "removing",
    "missing",
    "unknown",
  ]),
  restarts: z.number().int().nonnegative(),
  /** Health-check gate state on kept copies behind a provider load balancer (feature 112). */
  gate: z.enum(["open", "closed"]).optional(),
  /** UTC epoch seconds of the latest self-start recorded on this copy (feature 112). */
  selfStartedAt: z.number().int().nonnegative().nullable().optional(),
  /** Verified finished release digest on this copy (feature 115, v8). */
  currentDigest: z.string().nullable().optional(),
  /** Running `APP_IMAGE` digest in `.env` on this copy (feature 115, v8). */
  runningDigest: z.string().nullable().optional(),
  /** Recorded previous release digest matching `.env.previous` and `.release.previous` (feature 115, v8). */
  previousDigest: z.string().nullable().optional(),
  /** True when `previousDigest` is present in Docker locally (feature 115, v8). */
  previousImagePresent: z.boolean().optional(),
  /**
   * True when `.release`, `.release.previous`, and live settings files have identical hashes,
   * false when they differ, null when unknown (feature 115 D4; the hash itself is never printed).
   */
  settingsUnchanged: z.boolean().nullable().optional(),
  /** True when `.controllers/start.sh` is an executable regular file (feature 115, v8). */
  hasStartScript: z.boolean().optional(),
  /** True when a deploy, hold, stop, close, pause, or lock is active on this copy (feature 115, v8). */
  busy: z.boolean().optional(),
});
export type CopyControlStatus = z.infer<typeof CopyControlStatusSchema>;

/** Parsed JSON output of `opscrew-copy-control <app>` for `stats`. */
export const CopyControlStatsSchema = z.strictObject({
  app: AppNameSchema,
  running: z.boolean(),
  cpuPercent: z.number().nonnegative().nullable(),
  memoryPercent: z.number().nonnegative().nullable(),
});
export type CopyControlStats = z.infer<typeof CopyControlStatsSchema>;

/** Parsed JSON output of `opscrew-copy-control <app> --workers …` for `worker-status <worker>`. */
export const CopyControlWorkerStatusSchema = z.strictObject({
  app: AppNameSchema,
  worker: z.string(),
  /** Containers of the worker's service, without one-off ones, and how many of them run. */
  containers: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  /** The highest exit code of those that ended (137: Docker had to kill it), or null. */
  exitCode: z.number().int().nullable(),
});
export type CopyControlWorkerStatus = z.infer<typeof CopyControlWorkerStatusSchema>;

const WORKERS_HEADER = `# A key line with "--workers <a>,<b>" accepts only: worker-status, worker-start and worker-stop,
# each with one of those workers' names, and none of the commands above.
`;

/** Takes `--workers <names>` off the arguments, before the check that only the app is left. */
const WORKERS_ARGS = `WORKERS=""
if [ "$#" -eq 3 ] && [ "$2" = "--workers" ]; then
  WORKERS="$3"
  case ",$WORKERS," in
    *,,* | *,-* | *,[0-9]* | *[!a-z0-9,-]*) refuse args 2 ;;
  esac
  set -- "$1"
fi
`;

/** The commands a key line with workers accepts, and the refusal of every other one. */
const WORKERS_COMMAND = `worker=""
if [ -n "$WORKERS" ]; then
  case "$cmd $#" in
    "worker-status 2" | "worker-start 2" | "worker-stop 2") worker="$2" ;;
    "worker-status "* | "worker-start "* | "worker-stop "*) refuse args 2 ;;
    *) refuse command 2 ;;
  esac
  case "$worker" in "" | -* | *[!a-z0-9-]*) refuse worker 2 ;; esac
  case ",$WORKERS," in *",$worker,"*) ;; *) refuse worker 2 ;; esac
  set -- status
  cmd=status
fi
`;

/** Workers command router when v8 rollback is enabled: also permits `status`, `rollback <digest>`, and (when `gate` is enabled) `gate-open` / `gate-close`. */
function workersRollbackCommand(withGate: boolean): string {
  const allowed = withGate
    ? '"status 1" | "rollback 2" | "gate-open 1" | "gate-close 1"'
    : '"status 1" | "rollback 2"';
  const badArgs = withGate
    ? '"status "* | "rollback "* | "gate-open "* | "gate-close "*'
    : '"status "* | "rollback "*';
  return `worker=""
if [ -n "$WORKERS" ]; then
  case "$cmd $#" in
    "worker-status 2" | "worker-start 2" | "worker-stop 2") worker="$2" ;;
    "worker-status "* | "worker-start "* | "worker-stop "*) refuse args 2 ;;
    ${allowed}) ;;
    ${badArgs}) refuse args 2 ;;
    *) refuse command 2 ;;
  esac
  if [ -n "$worker" ]; then
    case "$worker" in "" | -* | *[!a-z0-9-]*) refuse worker 2 ;; esac
    case ",$WORKERS," in *",$worker,"*) ;; *) refuse worker 2 ;; esac
    set -- status
    cmd=status
  fi
fi
`;
}

/** A start and a stop end with this code when a deploy or a hold is at work there. */
export const COPY_CONTROL_BUSY_EXIT = 75;

/**
 * Takes the server's deploy lock for a start or a stop, which change nothing while a deploy has it
 * or something holds or closed the app: a deploy watches the containers it started, and one stopped under it
 * would read as a crash. `$1` is what the answer says besides the app.
 */
export const TAKE_LOCK = `take_lock() {
  if [ -L "$APP_DIR/.start.lock" ] || [ -L "$APP_DIR/.snapshots" ]; then refuse symlink 2; fi
  exec 9>"$APP_DIR/.start.lock"
  if ! flock -n 9 || ${holdTest("$APP_DIR")} || ${closedTest("$APP_DIR")}; then
    printf '{"app":"%s",%s"action":"busy"}\\n' "$APP" "$1"
    exit ${COPY_CONTROL_BUSY_EXIT}
  fi
}
`;

/**
 * Runs a worker command and ends. A start and a stop take the lock first ({@link TAKE_LOCK}). The stop is Docker's own
 * with the worker's grace period, and goes on after the answer without the lock: a long job never
 * holds the controller, or a deploy that waits for it. A container keeps its own grace period, so
 * `docker stop` waits as long as Compose does.
 */
const WORKERS_RUN = `if [ -n "$worker" ]; then
  IDLE_DIR="$APP_DIR/${COPY_CONTROL_IDLE_WORKERS_REL}"
  if [ -L "$APP_DIR/.controllers" ] || [ -L "$IDLE_DIR" ] || [ -L "$IDLE_DIR/$worker" ]; then
    refuse symlink 2
  fi
  case "$SSH_ORIGINAL_COMMAND" in
    "worker-start "* | "worker-stop "*) take_lock "\\"worker\\":\\"$worker\\"," ;;
  esac
  case "$SSH_ORIGINAL_COMMAND" in
    "worker-status "*)
      # One-off containers (a backlog reading) belong to the service too, and never count.
      ids=$(docker ps -aq --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=$worker" --filter label=com.docker.compose.oneoff=False 2>/dev/null) || refuse docker 3
      total=0
      up=0
      code=null
      for cid in $ids; do
        case "$cid" in "" | *[!a-zA-Z0-9_-]*) refuse container 3 ;; esac
        info=$(docker inspect --format '{{.State.Running}} {{.State.ExitCode}}' "$cid" 2>/dev/null) || refuse docker 3
        total=$((total + 1))
        case "$info" in
          "true "*) up=$((up + 1)) ;;
          "false "*)
            ended="\${info#false }"
            case "$ended" in "" | *[!0-9]*) refuse docker 3 ;; esac
            if [ "$code" = null ] || [ "$ended" -gt "$code" ]; then code="$ended"; fi
            ;;
          *) refuse docker 3 ;;
        esac
      done
      printf '{"app":"%s","worker":"%s","containers":%s,"running":%s,"exitCode":%s}\\n' "$APP" "$worker" "$total" "$up" "$code"
      ;;
    "worker-start "*)
      if [ -L "$APP_DIR/.env" ] || [ ! -f "$APP_DIR/.env" ]; then
        refuse env-missing 3
      fi
      env_image=$(sed -n 's/^APP_IMAGE=//p' "$APP_DIR/.env" | head -n 1)
      if ! valid_image_ref "$env_image"; then
        refuse env-invalid 3
      fi
      if ! docker image inspect "$env_image" >/dev/null 2>&1; then
        refuse image-missing 3
      fi
      rm -f "$IDLE_DIR/$worker"
      APP_IMAGE="$env_image" compose up -d --no-deps --pull never "$worker" >/dev/null 9>&-
      printf '{"app":"%s","worker":"%s","action":"start","image":"%s"}\\n' "$APP" "$worker" "$env_image"
      ;;
    "worker-stop "*)
      mkdir -p "$IDLE_DIR"
      : > "$IDLE_DIR/$worker"
      (
        trap "" HUP
        exec 9>&-
        {
          # A release that no longer has the worker here left a compose.yaml without it.
          compose stop "$worker" || {
            ids=$(docker ps -q --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=$worker" --filter label=com.docker.compose.oneoff=False)
            [ -z "$ids" ] || docker stop $ids
          }
        } </dev/null >/dev/null 2>&1 &
      )
      printf '{"app":"%s","worker":"%s","action":"stop"}\\n' "$APP" "$worker"
      ;;
    *) refuse command 2 ;;
  esac
  exit 0
fi

`;

/**
 * Renders `/usr/local/sbin/opscrew-copy-control` (POSIX `sh`, zero `eval`, `set -euf`).
 *
 * Accepts ONLY `SSH_ORIGINAL_COMMAND` matching:
 * - `status`
 * - `stats`
 * - `start <image>@sha256:<64hex>`: the release `app` runs. Another than the last deploy left here
 *   (`.env`) is refused, so a copy never serves an older or a newer version than `app`.
 * - `stop`
 *
 * With `workers` (feature 100, version {@link COPY_CONTROL_WORKERS_VERSION}) a key line that names
 * workers accepts ONLY `worker-status`, `worker-start` and `worker-stop`, each with one of those
 * names; without the option the text is version {@link COPY_CONTROL_VERSION}'s.
 */
/**
 * POSIX helpers for Feature 115 (v8): JSON string extraction, canonical D4 settings hash check
 * (computed on disk and compared locally — never printed), and copy-level busy/wait check.
 */
const ROLLBACK_HELPERS = `json_str_file() {
  if [ -L "$2" ] || [ ! -f "$2" ]; then return 1; fi
  awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\"[^\\"]*\\""
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*"/, "", m)
        sub(/"$/, "", m)
        print m
      }
    }' "$2" 2>/dev/null || true
}

env_image_file() {
  if [ -L "$1" ] || [ ! -f "$1" ]; then return 0; fi
  sed -n 's/^APP_IMAGE=//p' "$1" 2>/dev/null | head -n 1 | tr -d '\\r'
}

live_settings_hash() {
  _lsh_list=$(
    for _sf in app.env release.db.env worker.db.env; do
      if [ -L "$APP_DIR/$_sf" ]; then exit 2; fi
      if [ -f "$APP_DIR/$_sf" ]; then
        _sf_h=""
        if command -v sha256sum >/dev/null 2>&1; then
          _sf_h=$(sha256sum < "$APP_DIR/$_sf" | cut -c 1-64)
        elif command -v shasum >/dev/null 2>&1; then
          _sf_h=$(shasum -a 256 < "$APP_DIR/$_sf" | cut -c 1-64)
        fi
        valid_hex64 "$_sf_h" || exit 2
        printf '%s:%s\\n' "$_sf" "$_sf_h"
      fi
    done
  ) || return 1
  [ -n "$_lsh_list" ] || return 1
  _lsh_hex=""
  if command -v sha256sum >/dev/null 2>&1; then
    _lsh_hex=$(printf '%s\\n' "$_lsh_list" | sha256sum | cut -c 1-64)
  elif command -v shasum >/dev/null 2>&1; then
    _lsh_hex=$(printf '%s\\n' "$_lsh_list" | shasum -a 256 | cut -c 1-64)
  fi
  valid_hex64 "$_lsh_hex" || return 1
  printf '%s' "$_lsh_hex"
}

settings_unchanged_state() {
  if [ -L "$APP_DIR/.release" ] || [ -L "$APP_DIR/.release.previous" ]; then
    printf 'null'
    return 0
  fi
  _su_cur=$(json_str_file settingsHash "$APP_DIR/.release" || true)
  _su_prev=$(json_str_file settingsHash "$APP_DIR/.release.previous" || true)
  _su_live=$(live_settings_hash || true)
  if ! valid_hex64 "$_su_cur" || ! valid_hex64 "$_su_prev" || ! valid_hex64 "$_su_live"; then
    printf 'null'
    return 0
  fi
  if [ "$_su_cur" = "$_su_prev" ] && [ "$_su_cur" = "$_su_live" ]; then
    printf 'true'
  else
    printf 'false'
  fi
}

copy_is_busy() {
  if [ -L "$APP_DIR/.start.lock" ] || [ -L "$APP_DIR/.snapshots" ]; then return 0; fi
  if ${holdTest("$APP_DIR")} || ${closedTest("$APP_DIR")} || [ -f "$APP_DIR/.stopped" ] || [ -f "$APP_DIR/.controllers/paused" ]; then
    return 0
  fi
  if [ -d "$APP_DIR/.crypt" ] && [ ! -f "/run/opscrew-crypt/$APP.unlocked" ]; then
    return 0
  fi
  if ! (exec 9>"$APP_DIR/.start.lock" && flock -n 9) 2>/dev/null; then
    return 0
  fi
  return 1
}
`;

export function renderCopyControlScript(
  o: { workers?: boolean; gate?: boolean; rollback?: boolean } = {},
): string {
  const w = o.workers === true;
  const g = o.gate === true;
  const r = o.rollback === true;
  const version = r
    ? COPY_CONTROL_ROLLBACK_VERSION
    : g
      ? COPY_CONTROL_GATE_VERSION
      : w
        ? COPY_CONTROL_WORKERS_VERSION
        : COPY_CONTROL_VERSION;
  const takeLock = g
    ? `take_lock() {
  if [ -L "$APP_DIR/.start.lock" ] || [ -L "$APP_DIR/.snapshots" ]; then refuse symlink 2; fi
  if [ "\${OPSCREW_COPY_CONTROL_LOCKED:-}" = 1 ] && [ -z "\${SSH_CONNECTION:-}" ]; then
    if ${holdTest("$APP_DIR")} || ${closedTest("$APP_DIR")}; then
      printf '{"app":"%s",%s"action":"busy"}\\n' "$APP" "$1"
      exit ${COPY_CONTROL_BUSY_EXIT}
    fi
    return 0
  fi
  exec 9>"$APP_DIR/.start.lock"
  if ! flock -n 9 || ${holdTest("$APP_DIR")} || ${closedTest("$APP_DIR")}; then
    printf '{"app":"%s",%s"action":"busy"}\\n' "$APP" "$1"
    exit ${COPY_CONTROL_BUSY_EXIT}
  fi
}
`
    : TAKE_LOCK;
  const cmdAllow = r
    ? g
      ? `case "$cmd $#" in
  "status 1" | "stats 1" | "start 2" | "stop 1" | "gate-open 1" | "gate-close 1" | "rollback 2") ;;
  "status "* | "stats "* | "start "* | "stop "* | "gate-open "* | "gate-close "* | "rollback "*) refuse args 2 ;;
  *) refuse command 2 ;;
esac`
      : `case "$cmd $#" in
  "status 1" | "stats 1" | "start 2" | "stop 1" | "rollback 2") ;;
  "status "* | "stats "* | "start "* | "stop "* | "rollback "*) refuse args 2 ;;
  *) refuse command 2 ;;
esac`
    : g
      ? `case "$cmd $#" in
  "status 1" | "stats 1" | "start 2" | "stop 1" | "gate-open 1" | "gate-close 1") ;;
  "status "* | "stats "* | "start "* | "stop "* | "gate-open "* | "gate-close "*) refuse args 2 ;;
  *) refuse command 2 ;;
esac`
      : `case "$cmd $#" in
  "status 1" | "stats 1" | "start 2" | "stop 1") ;;
  "status "* | "stats "* | "start "* | "stop "*) refuse args 2 ;;
  *) refuse command 2 ;;
esac`;
  const rollbackStatusVars = r
    ? `    _run_img=$(env_image_file "$APP_DIR/.env")
    run_json=null
    if valid_image_ref "$_run_img"; then run_json="\\"$_run_img\\""; fi
    _rel_img=$(json_str_file digest "$APP_DIR/.release" || true)
    _rel_out=$(json_str_file outcome "$APP_DIR/.release" || true)
    cur_json=null
    if [ "$_rel_out" = "finished" ] && valid_image_ref "$_rel_img" && [ "$_rel_img" = "$_run_img" ]; then
      cur_json="\\"$_rel_img\\""
    fi
    _prev_env=$(env_image_file "$APP_DIR/.env.previous")
    _prev_rel=$(json_str_file digest "$APP_DIR/.release.previous" || true)
    prev_json=null
    prev_img_ok=false
    if valid_image_ref "$_prev_env" && [ "$_prev_env" = "$_prev_rel" ]; then
      prev_json="\\"$_prev_env\\""
      if docker image inspect "$_prev_env" >/dev/null 2>&1; then prev_img_ok=true; fi
    fi
    set_ok=$(settings_unchanged_state)
    has_start=false
    if [ -f "$APP_DIR/.controllers/start.sh" ] && [ ! -L "$APP_DIR/.controllers/start.sh" ] && [ -x "$APP_DIR/.controllers/start.sh" ]; then
      has_start=true
    fi
    is_busy=false
    if copy_is_busy; then is_busy=true; fi
`
    : "";
  const statusSuffix = g
    ? `    if [ -L "$APP_DIR/.controllers" ] || [ -L "$APP_DIR/${COPY_SELF_START_LAST_CONTACT_REL}" ] || [ -L "$APP_DIR/${COPY_GATE_DIR_REL}" ] || [ -L "$APP_DIR/${COPY_GATE_OUT_REL}" ] || [ -L "$APP_DIR/${COPY_SELF_START_MARKER_REL}" ]; then
      refuse symlink 2
    fi
    mkdir -p "$APP_DIR/.controllers"
    _now_contact=$(date -u +%s 2>/dev/null || true)
    case "$_now_contact" in
      "" | *[!0-9]*) ;;
      *)
        _lc_tmp=$(mktemp "$APP_DIR/.controllers/.last-contact.XXXXXX")
        printf '%s\\n' "$_now_contact" > "$_lc_tmp"
        chmod 0644 "$_lc_tmp" 2>/dev/null || true
        mv -f "$_lc_tmp" "$APP_DIR/${COPY_SELF_START_LAST_CONTACT_REL}"
        ;;
    esac
    gate=open
    if [ -e "$APP_DIR/${COPY_GATE_OUT_REL}" ]; then gate=closed; fi
    self_started=null
    if [ -f "$APP_DIR/${COPY_SELF_START_MARKER_REL}" ]; then
      _ss_raw=$(head -n 1 "$APP_DIR/${COPY_SELF_START_MARKER_REL}" 2>/dev/null | tr -d ' \\t\\r\\n')
      case "$_ss_raw" in "" | *[!0-9]*) ;; *) self_started="$_ss_raw" ;; esac
    fi
${rollbackStatusVars}${
  r
    ? `    printf '{"app":"%s","running":%s,"status":"%s","restarts":%s,"gate":"%s","selfStartedAt":%s,"currentDigest":%s,"runningDigest":%s,"previousDigest":%s,"previousImagePresent":%s,"settingsUnchanged":%s,"hasStartScript":%s,"busy":%s}\\n' "$APP" "$running" "$cstatus" "$restarts" "$gate" "$self_started" "$cur_json" "$run_json" "$prev_json" "$prev_img_ok" "$set_ok" "$has_start" "$is_busy"`
    : `    printf '{"app":"%s","running":%s,"status":"%s","restarts":%s,"gate":"%s","selfStartedAt":%s}\\n' "$APP" "$running" "$cstatus" "$restarts" "$gate" "$self_started"`
}`
    : r
      ? `${rollbackStatusVars}    printf '{"app":"%s","running":%s,"status":"%s","restarts":%s,"currentDigest":%s,"runningDigest":%s,"previousDigest":%s,"previousImagePresent":%s,"settingsUnchanged":%s,"hasStartScript":%s,"busy":%s}\\n' "$APP" "$running" "$cstatus" "$restarts" "$cur_json" "$run_json" "$prev_json" "$prev_img_ok" "$set_ok" "$has_start" "$is_busy"`
      : `    printf '{"app":"%s","running":%s,"status":"%s","restarts":%s}\\n' "$APP" "$running" "$cstatus" "$restarts"`;
  const rollbackBranch = r
    ? `

  rollback)
    if ! valid_image_ref "$2"; then refuse image 2; fi
    for _rp in "$APP_DIR/.env" "$APP_DIR/.env.previous" "$APP_DIR/.release" "$APP_DIR/.release.previous" "$APP_DIR/.controllers" "$APP_DIR/.controllers/start.sh" "$APP_DIR/app.env" "$APP_DIR/release.db.env" "$APP_DIR/worker.db.env"; do
      if [ -L "$_rp" ]; then refuse symlink 2; fi
    done
    take_lock ""
    if [ -f "$APP_DIR/.stopped" ] || [ -f "$APP_DIR/.controllers/paused" ] || { [ -d "$APP_DIR/.crypt" ] && [ ! -f "/run/opscrew-crypt/$APP.unlocked" ]; }; then
      printf '{"app":"%s","action":"busy"}\\n' "$APP"
      exit ${COPY_CONTROL_BUSY_EXIT}
    fi
    if [ ! -f "$APP_DIR/.env.previous" ]; then refuse previous-missing 3; fi
    prev_image=$(env_image_file "$APP_DIR/.env.previous")
    if ! valid_image_ref "$prev_image"; then refuse previous-missing 3; fi
    if [ "$2" != "$prev_image" ]; then refuse digest-mismatch 3; fi
    prev_rel=$(json_str_file digest "$APP_DIR/.release.previous" || true)
    if [ "$prev_rel" != "$prev_image" ]; then refuse release-mismatch 3; fi
    cur_env=$(env_image_file "$APP_DIR/.env")
    if [ "$cur_env" = "$prev_image" ]; then refuse same-release 3; fi
    if [ "$(settings_unchanged_state)" != "true" ]; then refuse settings-changed 3; fi
    if ! docker image inspect "$prev_image" >/dev/null 2>&1; then refuse image-missing 3; fi
    if [ ! -f "$APP_DIR/.controllers/start.sh" ] || [ ! -x "$APP_DIR/.controllers/start.sh" ]; then
      refuse start-script-missing 3
    fi
    if ! OPSCREW_CONTROLLER_ROLLBACK=1 "$APP_DIR/.controllers/start.sh" "$prev_image" rollback >/dev/null 9>&-; then
      refuse rollback-failed 1
    fi
    printf '{"app":"%s","action":"rollback","image":"%s"}\\n' "$APP" "$prev_image"
    ;;`
    : "";
  const gateBranches = g
    ? `

  gate-open)
    take_lock ""
    if [ -L "$APP_DIR/.controllers" ] || [ -L "$APP_DIR/${COPY_GATE_DIR_REL}" ] || [ -L "$APP_DIR/${COPY_GATE_OUT_REL}" ]; then
      refuse symlink 2
    fi
    rm -f "$APP_DIR/${COPY_GATE_OUT_REL}"
    printf '{"app":"%s","action":"gate-open"}\\n' "$APP"
    ;;

  gate-close)
    take_lock ""
    if [ -L "$APP_DIR/.controllers" ] || [ -L "$APP_DIR/${COPY_GATE_DIR_REL}" ] || [ -L "$APP_DIR/${COPY_GATE_OUT_REL}" ]; then
      refuse symlink 2
    fi
    mkdir -p "$APP_DIR/${COPY_GATE_DIR_REL}"
    chmod 0755 "$APP_DIR/${COPY_GATE_DIR_REL}" 2>/dev/null || true
    : > "$APP_DIR/${COPY_GATE_OUT_REL}"
    chmod 0644 "$APP_DIR/${COPY_GATE_OUT_REL}" 2>/dev/null || true
    printf '{"app":"%s","action":"gate-close"}\\n' "$APP"
    ;;`
    : "";
  return `#!/bin/sh
# opscrew-copy-control version ${version}
# Managed by OpsCrew (ADR 0042 D4/D6): forced SSH command on copy servers.
# Bound per app via authorized_keys: restrict,command="${COPY_CONTROL_SCRIPT} <app>".
# Accepts only: status, stats, start <image>@sha256:<digest>, stop${g ? ", gate-open, gate-close" : ""}${r ? ", rollback <image>@sha256:<digest>" : ""}.
${w ? WORKERS_HEADER : ""}# Never touches volumes, databases, or any other app.
set -euf
umask 022
LC_ALL=C
export LC_ALL
trap "" PIPE

refuse() {
  printf 'opscrew-copy-control: refused %s\\n' "$1" >&2
  exit "\${2:-2}"
}

${w ? WORKERS_ARGS : ""}if [ "$#" -ne 1 ]; then
  refuse args 2
fi

APP="$1"
case "$APP" in
  "" | -* | *[!a-z0-9-]*) refuse app 2 ;;
esac
if [ "\${#APP}" -gt 41 ]; then
  refuse app 2
fi

APPS_DIR="/srv/apps"
APP_DIR="$APPS_DIR/$APP"
if [ -L "$APPS_DIR" ] || [ -L "$APP_DIR" ] || [ ! -d "$APP_DIR" ]; then
  refuse app-dir 2
fi

COMPOSE_FILE="$APP_DIR/compose.yaml"
if [ -L "$COMPOSE_FILE" ] || [ ! -f "$COMPOSE_FILE" ]; then
  refuse compose-missing 2
fi

if [ -z "\${SSH_ORIGINAL_COMMAND+set}" ] || [ -z "$SSH_ORIGINAL_COMMAND" ]; then
  refuse request 2
fi

request="$SSH_ORIGINAL_COMMAND"
# Strict single-line allowlist of safe characters; reject leading/trailing/double spaces and '..'.
case "$request" in
  "" | " "* | *" " | *"  "* | *..* | *[!a-z0-9._/@:' '-]*)
    refuse request 2
    ;;
esac

old_ifs=$IFS
IFS=' '
set -- $request
IFS=$old_ifs

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  refuse request 2
fi

cmd="$1"
${w ? (r ? workersRollbackCommand(g) : WORKERS_COMMAND) : ""}${cmdAllow}

valid_hex64() {
  case "$1" in
    "" | *[!0-9a-f]*) return 1 ;;
  esac
  [ "\${#1}" -eq 64 ]
}

valid_image_ref() {
  case "$1" in
    *@sha256:*)
      _repo="\${1%@sha256:*}"
      _hex="\${1##*@sha256:}"
      ;;
    *) return 1 ;;
  esac
  case "$_repo" in
    "" | /* | */ | :* | *: | *//* | *..* | *[!a-z0-9._/:-]*) return 1 ;;
  esac
  valid_hex64 "$_hex"
}

valid_num() {
  case "$1" in
    "" | . | *. | *.*.* | *[!0-9.]*) return 1 ;;
    *) return 0 ;;
  esac
}

compose() {
  docker compose -p "$APP" -f "$COMPOSE_FILE" "$@"
}

${takeLock}${r ? `\n${ROLLBACK_HELPERS}` : ""}
cd "$APP_DIR"

${w ? WORKERS_RUN : ""}case "$cmd" in
  status)
    cids=$(compose ps -aq app 2>/dev/null || true)
    running=false
    cstatus=missing
    restarts=0
    for cid in $cids; do
      case "$cid" in "" | *[!a-zA-Z0-9_-]*) continue ;; esac
      info=$(docker inspect --format '{{.State.Running}} {{.State.Status}} {{.RestartCount}}' "$cid" 2>/dev/null || echo 'false unknown 0')
      old_ifs=$IFS
      IFS=' '
      set -- $info
      IFS=$old_ifs
      c_run="\${1:-false}"
      c_st="\${2:-unknown}"
      c_rst="\${3:-0}"
      case "$c_rst" in "" | *[!0-9]*) c_rst=0 ;; esac
      restarts=$((restarts + c_rst))
      if [ "$c_run" = "true" ]; then
        running=true
        cstatus=running
      elif [ "$running" != "true" ]; then
        case "$c_st" in
          running | exited | restarting | created | paused | dead | removing) cstatus="$c_st" ;;
          *) cstatus=unknown ;;
        esac
      fi
    done
${statusSuffix}
    ;;

  stats)
    cid=$(compose ps -q app 2>/dev/null | head -n 1 || true)
    if [ -z "$cid" ]; then
      printf '{"app":"%s","running":false,"cpuPercent":null,"memoryPercent":null}\\n' "$APP"
      exit 0
    fi
    case "$cid" in *[!a-zA-Z0-9_-]*) refuse container 3 ;; esac
    raw=$(docker stats --no-stream --format '{{.CPUPerc}} {{.MemPerc}}' "$cid" 2>/dev/null | head -n 1 || true)
    old_ifs=$IFS
    IFS=' '
    set -- $raw
    IFS=$old_ifs
    cpu="\${1:-}"
    mem="\${2:-}"
    cpu="\${cpu%\\%}"
    mem="\${mem%\\%}"
    if ! valid_num "$cpu"; then cpu=null; fi
    if ! valid_num "$mem"; then mem=null; fi
    printf '{"app":"%s","running":true,"cpuPercent":%s,"memoryPercent":%s}\\n' "$APP" "$cpu" "$mem"
    ;;

  start)
    if ! valid_image_ref "$2"; then refuse image 2; fi
    take_lock ""
    if [ -L "$APP_DIR/.env" ] || [ ! -f "$APP_DIR/.env" ]; then
      refuse env-missing 3
    fi
    env_image=$(sed -n 's/^APP_IMAGE=//p' "$APP_DIR/.env" | head -n 1)
    if ! valid_image_ref "$env_image"; then
      refuse env-invalid 3
    fi
    # The controller names the release app runs. A copy that missed a deploy has another one here.
    if [ "$2" != "$env_image" ]; then
      refuse release 3
    fi
    if ! docker image inspect "$env_image" >/dev/null 2>&1; then
      refuse image-missing 3
    fi
    APP_IMAGE="$env_image" compose up -d --no-deps --pull never app >/dev/null 9>&-
    printf '{"app":"%s","action":"start","image":"%s"}\\n' "$APP" "$env_image"
    ;;

  stop)
    take_lock ""
    compose stop app >/dev/null 9>&-
    printf '{"app":"%s","action":"stop"}\\n' "$APP"
    ;;${gateBranches}${rollbackBranch}
esac
`;
}

/** SHA-256 of the rendered {@link renderCopyControlScript} output. */
export function copyControlScriptSha256(
  o: { workers?: boolean; gate?: boolean; rollback?: boolean } = {},
): string {
  return sha256Hex(renderCopyControlScript(o));
}

/** Desired copy-control input for `planHost` (`DesiredHost.copyControl`) and {@link planCopyControl}. */
export interface DesiredCopyControlInput {
  /** Public half of the copy-control SSH key (never the private key). */
  publicKey: string;
  /** Optional script version override (defaults to {@link COPY_CONTROL_VERSION}). */
  scriptVersion?: number | undefined;
  /** Optional script SHA-256 override (defaults to {@link copyControlScriptSha256}()). */
  scriptSha256?: string | undefined;
  /** The only workers the key may start and stop there (feature 100); absent on a web copy. */
  workers?: readonly string[] | undefined;
  /**
   * The workers the plan has there, scaled or not. Any other one that the key line named until now
   * is stopped before the line changes, since no controller could stop it afterwards. Absent: none
   * is stopped.
   */
  planWorkers?: readonly string[] | undefined;
  /**
   * Self-start configuration for a kept web copy behind a provider load balancer (Feature 112):
   * enables gate verbs in `opscrew-copy-control` (v7/v8) and installs the 10-minute fail-open
   * `opscrew-copy-self-start@<app>.timer` on this copy server. Absent for edge load balancers
   * (keeping edge host plans byte-identical, SC-11203).
   */
  selfStart?: CopySelfStartConfigInput | undefined;
  /** Enable gate verbs (`gate-open`, `gate-close`) without self-start (Feature 115 behind provider LB without autoscale). */
  gate?: boolean | undefined;
  /** Enable `rollback <digest>` verb and release-status fields in `status` (Feature 115, v8). */
  rollback?: boolean | undefined;
}

/** Validated `copy-control` install step parameters (all bound into `hostPlanHash`). */
const CopyControlInstallParamsSchema = z
  .strictObject({
    app: AppNameSchema,
    scriptVersion: z.number().int().positive(),
    scriptSha256: Sha256Schema,
    publicKey: BarePublicKeySchema,
    publicKeySha256: Sha256Schema,
    /** Comma-separated, as in the key line: a step's parameters are plain values. */
    workers: z
      .string()
      .refine((names) => WorkerNamesSchema.safeParse(names.split(",")).success)
      .optional(),
    /** Comma-separated too; empty when the plan has no worker there. */
    planWorkers: z
      .string()
      .regex(/^([a-z][a-z0-9-]*(,[a-z][a-z0-9-]*)*)?$/)
      .optional(),
    /** Feature 112: gate verbs + fail-open self-start timer on kept copies behind a provider LB. */
    gate: z.literal(true).optional(),
    /** Feature 115: `rollback <digest>` verb + release/settings status fields (v8). */
    rollback: z.literal(true).optional(),
    selfStartJson: z.string().min(2).optional(),
    selfStartSilenceSec: z.literal(COPY_SELF_START_SILENCE_SEC).optional(),
    selfStartScriptSha256: Sha256Schema.optional(),
    selfStartServiceSha256: Sha256Schema.optional(),
    selfStartTimerSha256: Sha256Schema.optional(),
    selfStartDropInSha256: Sha256Schema.optional(),
  })
  .refine((p) => sha256Hex(p.publicKey) === p.publicKeySha256, {
    path: ["publicKeySha256"],
    message: "publicKeySha256 must match SHA-256 of publicKey",
  });

/** Validated `copy-control` removal step parameters. */
const CopyControlRemoveParamsSchema = z.strictObject({
  app: AppNameSchema,
  remove: z.literal(true),
  removeScript: z.boolean(),
});

/** Server inspection view used by {@link copyControlKeyIsolationIssues} (ADR 0042 D4). */
export interface CopyControlIsolationServer {
  name: string;
  role: "app" | "copy" | "other";
  /** On a copy server of scaled workers: those its key line must name. */
  workers?: readonly string[] | undefined;
  facts: Pick<HostFacts, "apps" | "deployUser" | "previews" | "runners">;
}

/**
 * Checks ADR 0042 D4 isolation across inspected servers:
 * 1. Each copy server must host no other active app (`otherApps` empty), no previews, and no
 *    other app's runner.
 * 2. The copy-control public key must NOT appear on any server other than this app's copies, and
 *    on each copy it must appear ONLY with this app's forced command (`opscrew-copy-control <app>`).
 *
 * Returns plain-English refusal messages (empty when isolated).
 */
export function copyControlKeyIsolationIssues(options: {
  app: string;
  publicKey: string;
  servers: readonly CopyControlIsolationServer[];
}): string[] {
  AppNameSchema.parse(options.app);
  const bare = normalizeCopyControlPublicKey(options.publicKey);
  const blob = bare.split(" ")[1] ?? "";
  const issues: string[] = [];

  for (const server of options.servers) {
    const expectedLine = copyControlKeyLine(bare, options.app, server.workers);
    const others = otherActiveApps(server.facts.apps, options.app).map((record) => record.app);
    const otherRunners = server.facts.runners
      .map((runner) => runner.app)
      .filter((runnerApp) => runnerApp !== options.app);
    const plainKeys = server.facts.deployUser?.keys ?? [];
    const copyKeys = server.facts.deployUser?.copyControlKeys ?? [];
    const previewKeys = server.facts.deployUser?.previewKeys ?? [];

    const hasInPlain = plainKeys.some((line) => authorizedKeyBlob(line) === blob);
    const hasInPreviews = previewKeys.some((line) => authorizedKeyBlob(line) === blob);
    const foreignCopyLine = copyKeys.some(
      (line) => authorizedKeyBlob(line) === blob && line !== expectedLine,
    );
    const matchingCopyLine = copyKeys.some((line) => line === expectedLine);

    if (server.role === "copy") {
      if (others.length > 0) {
        issues.push(
          `Copy server "${server.name}" hosts other app(s) (${others.join(", ")}): ADR 0042 D4 forbids copy-control on a shared server.`,
        );
      }
      if (server.facts.previews.length > 0) {
        issues.push(
          `Copy server "${server.name}" hosts pull-request previews: ADR 0042 D4 forbids copy-control on a server shared with previews.`,
        );
      }
      if (otherRunners.length > 0) {
        issues.push(
          `Copy server "${server.name}" runs another app's runner (${otherRunners.join(", ")}): ADR 0042 D4 forbids copy-control on a shared server.`,
        );
      }
      if (hasInPlain || hasInPreviews) {
        issues.push(
          `Copy server "${server.name}" has the copy-control public key installed without its forced command.`,
        );
      }
      if (foreignCopyLine) {
        issues.push(
          `Copy server "${server.name}" has the copy-control public key bound to another app's forced command.`,
        );
      }
    } else if (hasInPlain || hasInPreviews || foreignCopyLine || matchingCopyLine) {
      issues.push(
        `Server "${server.name}" (${server.role}) holds the copy-control public key: ADR 0042 D4 allows it only on this app's copy servers with its forced command.`,
      );
    }
  }
  return issues;
}

/** Single-host D4 isolation check for a copy server before installing `copy-control`. */
function singleCopyIsolationFindings(
  app: string,
  barePublicKey: string,
  facts: Pick<HostFacts, "apps" | "deployUser" | "previews" | "runners"> | undefined,
  extraOtherApps: readonly string[] = [],
): HostFinding[] {
  const findings: HostFinding[] = [];
  const inspectedOthers =
    facts === undefined ? [] : otherActiveApps(facts.apps, app).map((r) => r.app);
  const allOthers = [
    ...new Set([...inspectedOthers, ...extraOtherApps.filter((n) => n !== app)]),
  ].sort();
  if (allOthers.length > 0) {
    findings.push({
      code: "copy-control-shared-server",
      message: `Cannot install copy-control for "${app}" on a server shared with other app(s) (${allOthers.join(", ")}).`,
      hint: "ADR 0042 D4 requires each copy server to host only this app. Use a dedicated copy server or remove the other apps first.",
    });
  }
  if (facts !== undefined) {
    if (facts.previews.length > 0) {
      findings.push({
        code: "copy-control-shared-previews",
        message: `Cannot install copy-control for "${app}" on a server hosting pull-request previews.`,
        hint: "ADR 0042 D4 forbids controllers on servers shared with previews.",
      });
    }
    const otherRunners = facts.runners.map((r) => r.app).filter((name) => name !== app);
    if (otherRunners.length > 0) {
      findings.push({
        code: "copy-control-other-runner",
        message: `Cannot install copy-control for "${app}" on a server running another app's runner (${otherRunners.join(", ")}).`,
        hint: "Move the other app's runner off this server before installing copy-control.",
      });
    }
    const blob = barePublicKey.split(" ")[1] ?? "";
    const plainKeys = facts.deployUser?.keys ?? [];
    const copyKeys = facts.deployUser?.copyControlKeys ?? [];
    const previewKeys = facts.deployUser?.previewKeys ?? [];
    const misplaced =
      plainKeys.some((line) => authorizedKeyBlob(line) === blob) ||
      previewKeys.some((line) => authorizedKeyBlob(line) === blob) ||
      copyKeys.some(
        (line) => authorizedKeyBlob(line) === blob && !isOwnKeyLine(line, barePublicKey, app),
      );
    if (misplaced) {
      findings.push({
        code: "copy-control-key-misplaced",
        message: `The copy-control public key for "${app}" already appears in deploy's authorized_keys without this app's forced command.`,
        hint: "Remove the unrestricted or foreign key line from the deploy user's authorized_keys, or generate a dedicated copy-control key.",
      });
    }
  }
  return findings;
}

/** True when `facts` show copy-control installed for `app` (its key line or the script when last). */
export function copyControlInstalledFor(
  facts: Pick<HostFacts, "deployUser" | "copyControl">,
  app: string,
): { hasKeyForApp: boolean; hasOtherAppKey: boolean; hasScript: boolean } {
  const suffix = ` ${copyControlKeyComment(app)}`;
  const copyKeys = facts.deployUser?.copyControlKeys ?? [];
  const hasKeyForApp = copyKeys.some((line) => line.endsWith(suffix));
  const hasOtherAppKey = copyKeys.some((line) => !line.endsWith(suffix));
  const hasScript = facts.copyControl?.script != null;
  return { hasKeyForApp, hasOtherAppKey, hasScript };
}

/**
 * Builds the `copy-control` {@link HostStep} (and any D4 isolation findings) for {@link planHost}
 * or {@link planCopyControl}.
 */
export function buildCopyControlStep(
  app: string,
  desired: DesiredCopyControlInput | undefined,
  facts:
    | Pick<HostFacts, "apps" | "deployUser" | "copyControl" | "previews" | "runners">
    | undefined,
  extraOtherApps: readonly string[] = [],
): { step: HostStep | undefined; findings: HostFinding[] } {
  AppNameSchema.parse(app);
  const installed =
    facts === undefined
      ? { hasKeyForApp: false, hasOtherAppKey: false, hasScript: false }
      : copyControlInstalledFor(facts, app);

  if (desired === undefined) {
    if (!installed.hasKeyForApp && !(installed.hasScript && !installed.hasOtherAppKey)) {
      return { step: undefined, findings: [] };
    }
    return {
      step: {
        id: "copy-control",
        title: `Remove copy-control command and key for "${app}"`,
        state: "change",
        scope: "app",
        params: {
          app,
          remove: true,
          removeScript: !installed.hasOtherAppKey,
        },
      },
      findings: [],
    };
  }

  const bare = normalizeCopyControlPublicKey(desired.publicKey);
  const workers = desired.workers === undefined ? undefined : [...desired.workers];
  const selfStart =
    desired.selfStart === undefined
      ? undefined
      : CopySelfStartConfigSchema.parse(desired.selfStart);
  const forGate = selfStart !== undefined || desired.gate === true;
  const forRollback = desired.rollback === true;
  const scriptOpts = { workers: workers !== undefined, gate: forGate, rollback: forRollback };
  const scriptVersion =
    desired.scriptVersion ??
    (forRollback
      ? COPY_CONTROL_ROLLBACK_VERSION
      : forGate
        ? COPY_CONTROL_GATE_VERSION
        : scriptOpts.workers
          ? COPY_CONTROL_WORKERS_VERSION
          : COPY_CONTROL_VERSION);
  const scriptSha256 = desired.scriptSha256 ?? copyControlScriptSha256(scriptOpts);
  const publicKeySha256 = sha256Hex(bare);
  const selfStartHashes = selfStart !== undefined ? copySelfStartFileHashes() : undefined;
  const selfStartDropInSha256 =
    selfStart !== undefined ? sha256Hex(copySelfStartDropInText(app, selfStart)) : undefined;

  const parsed = CopyControlInstallParamsSchema.safeParse({
    app,
    scriptVersion,
    scriptSha256,
    publicKey: bare,
    publicKeySha256,
    ...(workers === undefined ? {} : { workers: workers.join(",") }),
    ...(desired.planWorkers === undefined ? {} : { planWorkers: desired.planWorkers.join(",") }),
    ...(forGate ? { gate: true as const } : {}),
    ...(forRollback ? { rollback: true as const } : {}),
    ...(selfStart !== undefined &&
    selfStartHashes !== undefined &&
    selfStartDropInSha256 !== undefined
      ? {
          selfStartJson: JSON.stringify(selfStart),
          selfStartSilenceSec: COPY_SELF_START_SILENCE_SEC,
          selfStartScriptSha256: selfStartHashes.script,
          selfStartServiceSha256: selfStartHashes.service,
          selfStartTimerSha256: selfStartHashes.timer,
          selfStartDropInSha256,
        }
      : {}),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid copy-control host step parameters (${issue?.path.join(".") || "copyControl"}: ${issue?.message ?? "invalid"}).`,
    );
  }

  const findings = singleCopyIsolationFindings(app, bare, facts, extraOtherApps);
  if (findings.length > 0) {
    return {
      step: {
        id: "copy-control",
        title: `Install copy-control command and forced key for "${app}"`,
        state: "blocked",
        scope: "app",
        reason: findings[0]?.message,
        params: parsed.data,
      },
      findings,
    };
  }

  const expectedLine = copyControlKeyLine(bare, app, workers);
  const suffix = ` ${copyControlKeyComment(app)}`;
  const appLines = (facts?.deployUser?.copyControlKeys ?? []).filter((line) =>
    line.endsWith(suffix),
  );
  const keyInPlace = appLines.length === 1 && appLines[0] === expectedLine;
  const scriptFact = facts?.copyControl?.script ?? null;
  const scriptInPlace =
    scriptFact !== null &&
    scriptFact.sha256 === parsed.data.scriptSha256 &&
    scriptFact.mode === "755" &&
    scriptFact.owner === "root:root" &&
    facts?.copyControl?.version === parsed.data.scriptVersion;
  const inPlace = keyInPlace && scriptInPlace;

  const selfStartTitle =
    desired.selfStart !== undefined
      ? `, forced key, and 10-minute fail-open self-start timer for "${app}"`
      : ` and forced key for "${app}"`;
  const reasonParts = [
    ...(desired.selfStart !== undefined
      ? [
          "Installs /usr/local/sbin/opscrew-copy-control and the opscrew-copy-self-start timer so this kept copy may start itself on its current release and open its health gate after 10 minutes without contact from the autoscaling program (never while held, stopped, closed, locked, paused, or in a canary; never stops anything).",
        ]
      : []),
    ...(desired.planWorkers !== undefined && !inPlace
      ? [
          "If an earlier plan scaled a worker here that this plan no longer has on this server, its copy stops after its current job.",
        ]
      : []),
  ];

  return {
    step: {
      id: "copy-control",
      title: inPlace
        ? `Keep copy-control command (v${parsed.data.scriptVersion})${selfStartTitle}`
        : `Install copy-control command (v${parsed.data.scriptVersion})${selfStartTitle}`,
      state: inPlace ? "in-place" : "change",
      scope: "app",
      ...(reasonParts.length > 0 ? { reason: reasonParts.join(" ") } : {}),
      params: parsed.data,
    },
    findings: [],
  };
}

export type PlanCopyControlOptions =
  | {
      app: string;
      enabled: true;
      publicKey: string;
      scriptVersion?: number | undefined;
      scriptSha256?: string | undefined;
      /** The only workers the key may start and stop there (feature 100). */
      workers?: readonly string[] | undefined;
      /** The workers the plan has there ({@link DesiredCopyControlInput.planWorkers}). */
      planWorkers?: readonly string[] | undefined;
      /** Self-start config for a kept web copy behind a provider load balancer (Feature 112). */
      selfStart?: CopySelfStartConfigInput | undefined;
      /** Enable gate verbs without self-start (Feature 115 behind a provider load balancer). */
      gate?: boolean | undefined;
      /** Enable `rollback <digest>` verb and release-status fields (Feature 115, v8). */
      rollback?: boolean | undefined;
      facts?:
        | Pick<HostFacts, "apps" | "deployUser" | "copyControl" | "previews" | "runners">
        | undefined;
      /** Explicit other apps on this copy server (refused if non-empty per ADR 0042 D4). */
      otherApps?: readonly string[] | undefined;
    }
  | {
      app: string;
      enabled: false;
      facts?:
        | Pick<HostFacts, "apps" | "deployUser" | "copyControl" | "previews" | "runners">
        | undefined;
      /** False when inspection confirmed copy-control is already absent. */
      currentPresent?: boolean | undefined;
      /** Whether to remove `/usr/local/sbin/opscrew-copy-control` too (default true). */
      removeScript?: boolean | undefined;
    };

/**
 * Builds a standalone deterministic, hash-bindable {@link HostPlan} to install, update, or remove
 * the `copy-control` forced command and `authorized_keys` line on a copy server (ADR 0042 D10).
 */
export function planCopyControl(options: PlanCopyControlOptions): HostPlan {
  AppNameSchema.parse(options.app);
  if (!options.enabled) {
    const installed =
      options.facts === undefined ? undefined : copyControlInstalledFor(options.facts, options.app);
    const present =
      options.currentPresent ??
      (installed === undefined ? true : installed.hasKeyForApp || installed.hasScript);
    const removeScript =
      options.removeScript ?? (installed === undefined ? true : !installed.hasOtherAppKey);
    const step: HostStep = {
      id: "copy-control",
      title: `Remove copy-control command and key for "${options.app}"`,
      state: present ? "change" : "in-place",
      scope: "app",
      params: { app: options.app, remove: true, removeScript },
    };
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: options.app,
      findings: [],
      steps: [step],
    };
  }

  const { step, findings } = buildCopyControlStep(
    options.app,
    {
      publicKey: options.publicKey,
      scriptVersion: options.scriptVersion,
      scriptSha256: options.scriptSha256,
      workers: options.workers,
      planWorkers: options.planWorkers,
      selfStart: options.selfStart,
      gate: options.gate,
      rollback: options.rollback,
    },
    options.facts,
    options.otherApps ?? [],
  );
  if (step === undefined) {
    throw new OpsCrewError("INTERNAL", "Failed to build copy-control host step.");
  }
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings,
    steps: [step],
  };
}

/** ERE matching any `authorized_keys` line whose trailing comment is `comment`. */
function commentRe(comment: string): string {
  return `[[:space:]]${comment.replaceAll(".", "\\.")}$`;
}

/**
 * Fixed check, apply, and verify root shell scripts for the `copy-control` host step.
 * Always runs as `root` so `/usr/local/sbin/opscrew-copy-control` is `root:root 0755` (immutable
 * to the `deploy` user) and `/home/deploy/.ssh/authorized_keys` is updated atomically (`0600`).
 */
export function copyControlStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const parsed = CopyControlRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "copy-control" removal step is invalid.',
      );
    }
    const scriptParams = {
      USER_NAME: "deploy",
      APP: parsed.data.app,
      SCRIPT_PATH: COPY_CONTROL_SCRIPT,
      KEY_RE: commentRe(copyControlKeyComment(parsed.data.app)),
      REMOVE_SCRIPT: parsed.data.removeScript ? "yes" : "no",
      SS_SCRIPT: COPY_SELF_START_SCRIPT,
      SS_SERVICE_UNIT: COPY_SELF_START_SERVICE_UNIT,
      SS_TIMER_UNIT: COPY_SELF_START_TIMER_UNIT,
      SS_TIMER_NAME: copySelfStartTimer(parsed.data.app),
      SS_SERVICE_NAME: copySelfStartService(parsed.data.app),
      SS_DROPIN_DIR: copySelfStartDropInDir(parsed.data.app),
      GATE_OUT: `${appDirs(parsed.data.app).app}/${COPY_GATE_OUT_REL}`,
    };
    const helpers = `${APT_FUNCTIONS}
keys_file() { printf '%s/.ssh/authorized_keys' "$(getent passwd "$USER_NAME" | cut -d: -f6)"; }
read_others() {
  others=''
  if [ -f "$1" ]; then
    others=$(grep -vE "$KEY_RE" "$1") || [ $? -eq 1 ] || fail "OpsCrew could not read $1, so it changed nothing."
  fi
}`;
    return {
      check: buildScript(
        "copy-control.remove.check",
        scriptParams,
        `${helpers}
k=$(keys_file)
key_gone=yes
if [ -f "$k" ] && grep -qE "$KEY_RE" "$k"; then key_gone=no; fi
script_gone=yes
if [ "$REMOVE_SCRIPT" = yes ] && [ -e "$SCRIPT_PATH" ]; then script_gone=no; fi
ss_gone=yes
if [ -d "$SS_DROPIN_DIR" ] || [ -e "$GATE_OUT" ]; then ss_gone=no; fi
if systemctl is-enabled --quiet "$SS_TIMER_NAME" 2>/dev/null || systemctl is-active --quiet "$SS_TIMER_NAME" 2>/dev/null; then ss_gone=no; fi
if [ "$REMOVE_SCRIPT" = yes ] && { [ -e "$SS_SCRIPT" ] || [ -e "$SS_SERVICE_UNIT" ] || [ -e "$SS_TIMER_UNIT" ]; }; then ss_gone=no; fi
if [ "$key_gone" = yes ] && [ "$script_gone" = yes ] && [ "$ss_gone" = yes ]; then
  echo state=in-place
  exit 0
fi
echo state=change`,
      ),
      apply: buildScript(
        "copy-control.remove.apply",
        scriptParams,
        `${helpers}
systemctl disable --now --quiet "$SS_TIMER_NAME" 2>/dev/null || true
systemctl stop "$SS_SERVICE_NAME" 2>/dev/null || true
rm -rf "$SS_DROPIN_DIR"
if [ -e "$GATE_OUT" ] && [ ! -L "$GATE_OUT" ]; then rm -f "$GATE_OUT"; fi
if getent passwd "$USER_NAME" >/dev/null 2>&1; then
  k=$(keys_file)
  if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
  if [ -f "$k" ] && grep -qE "$KEY_RE" "$k"; then
    read_others "$k"
    if [ -n "$others" ]; then printf '%s\\n' "$others"; fi | write_file "$k" 0600 "$USER_NAME:$USER_NAME"
  fi
fi
if [ "$REMOVE_SCRIPT" = yes ]; then
  rm -f "$SCRIPT_PATH" "$SS_SCRIPT" "$SS_SERVICE_UNIT" "$SS_TIMER_UNIT"
fi
systemctl daemon-reload 2>/dev/null || true`,
      ),
      verify: buildScript(
        "copy-control.remove.verify",
        scriptParams,
        `${helpers}
if getent passwd "$USER_NAME" >/dev/null 2>&1; then
  k=$(keys_file)
  if [ -f "$k" ] && grep -qE "$KEY_RE" "$k"; then
    fail "The copy-control key is still in the deploy user's authorized_keys." 5
  fi
fi
if [ -d "$SS_DROPIN_DIR" ]; then
  fail "The copy self-start drop-in $SS_DROPIN_DIR still exists." 5
fi
if [ "$REMOVE_SCRIPT" = yes ] && [ -e "$SCRIPT_PATH" ]; then
  fail "The copy-control script $SCRIPT_PATH still exists." 5
fi
if [ "$REMOVE_SCRIPT" = yes ] && [ -e "$SS_SCRIPT" ]; then
  fail "The copy self-start script $SS_SCRIPT still exists." 5
fi`,
      ),
      doing: `removing copy-control command and key for ${parsed.data.app}`,
      timeoutMs: 60_000,
    };
  }

  const parsed = CopyControlInstallParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "copy-control" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const forWorkers = parsed.data.workers !== undefined;
  const forGate = parsed.data.gate === true;
  const forRollback = parsed.data.rollback === true;
  const expectedVersion = forRollback
    ? COPY_CONTROL_ROLLBACK_VERSION
    : forGate
      ? COPY_CONTROL_GATE_VERSION
      : forWorkers
        ? COPY_CONTROL_WORKERS_VERSION
        : COPY_CONTROL_VERSION;
  const scriptBody = renderCopyControlScript({
    workers: forWorkers,
    gate: forGate,
    rollback: forRollback,
  });
  const renderedSha = sha256Hex(scriptBody);
  if (parsed.data.scriptSha256 !== renderedSha || parsed.data.scriptVersion !== expectedVersion) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The host plan's copy-control script hash or version does not match this OpsCrew release.",
    );
  }
  const selfStart =
    forGate && parsed.data.selfStartJson !== undefined
      ? CopySelfStartConfigSchema.parse(JSON.parse(parsed.data.selfStartJson))
      : undefined;
  const ssHashes = selfStart !== undefined ? copySelfStartFileHashes() : undefined;
  const ssScriptText = selfStart !== undefined ? renderCopySelfStartScript() : "";
  const ssDropInText =
    selfStart !== undefined ? copySelfStartDropInText(parsed.data.app, selfStart) : "";
  const ssDropInSha = selfStart !== undefined ? sha256Hex(ssDropInText) : "";
  if (
    selfStart !== undefined &&
    ssHashes !== undefined &&
    (parsed.data.selfStartScriptSha256 !== ssHashes.script ||
      parsed.data.selfStartServiceSha256 !== ssHashes.service ||
      parsed.data.selfStartTimerSha256 !== ssHashes.timer ||
      parsed.data.selfStartDropInSha256 !== ssDropInSha)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The host plan's copy self-start script, unit, or drop-in SHA-256 does not match this OpsCrew release.",
    );
  }
  const keyLine = copyControlKeyLine(
    parsed.data.publicKey,
    parsed.data.app,
    parsed.data.workers?.split(","),
  );
  const keyBlob = parsed.data.publicKey.split(" ")[1] ?? "";
  const scriptParams = {
    USER_NAME: "deploy",
    SCRIPT_DIR: "/usr/local/sbin",
    SCRIPT_PATH: COPY_CONTROL_SCRIPT,
    SCRIPT_B64: Buffer.from(scriptBody, "utf8").toString("base64"),
    SCRIPT_SHA256: parsed.data.scriptSha256,
    KEY_RE: commentRe(copyControlKeyComment(parsed.data.app)),
    KEY_BLOB: keyBlob,
    LINE: keyLine,
    APP: parsed.data.app,
    WORKERS: parsed.data.workers ?? "",
    PLAN_WORKERS: parsed.data.planWorkers ?? "",
    PLAN_KNOWN: parsed.data.planWorkers === undefined ? "no" : "yes",
    SS_SCRIPT: COPY_SELF_START_SCRIPT,
    SS_SERVICE_UNIT: COPY_SELF_START_SERVICE_UNIT,
    SS_TIMER_UNIT: COPY_SELF_START_TIMER_UNIT,
    SS_DROPIN_DIR: copySelfStartDropInDir(parsed.data.app),
    SS_TIMER_NAME: copySelfStartTimer(parsed.data.app),
    SS_SERVICE_NAME: copySelfStartService(parsed.data.app),
    SS_GATE_OUT: `${appDirs(parsed.data.app).app}/${COPY_GATE_OUT_REL}`,
    SS_SELF_STARTED: `${appDirs(parsed.data.app).app}/${COPY_SELF_START_MARKER_REL}`,
    ...(selfStart !== undefined && ssHashes !== undefined
      ? {
          WITH_SELF_START: "yes",
          SS_LIB_DIR: "/usr/local/lib/opscrew",
          SS_SCRIPT_B64: Buffer.from(ssScriptText, "utf8").toString("base64"),
          SS_SCRIPT_SHA: ssHashes.script,
          SS_SERVICE_B64: Buffer.from(COPY_SELF_START_SERVICE_TEXT, "utf8").toString("base64"),
          SS_SERVICE_SHA: ssHashes.service,
          SS_TIMER_B64: Buffer.from(COPY_SELF_START_TIMER_TEXT, "utf8").toString("base64"),
          SS_TIMER_SHA: ssHashes.timer,
          SS_DROPIN_FILE: copySelfStartDropInPath(parsed.data.app),
          SS_DROPIN_B64: Buffer.from(ssDropInText, "utf8").toString("base64"),
          SS_DROPIN_SHA: ssDropInSha,
          SS_CTRL_DIR: `${appDirs(parsed.data.app).app}/.controllers`,
          SS_LAST_CONTACT: `${appDirs(parsed.data.app).app}/${COPY_SELF_START_LAST_CONTACT_REL}`,
        }
      : { WITH_SELF_START: "no" }),
  };
  const helpers = `${APT_FUNCTIONS}
keys_file() { printf '%s/.ssh/authorized_keys' "$(getent passwd "$USER_NAME" | cut -d: -f6)"; }
read_others() {
  others=''
  if [ -f "$1" ]; then
    others=$(grep -vE "$KEY_RE" "$1") || [ $? -eq 1 ] || fail "OpsCrew could not read $1, so it changed nothing."
  fi
}`;
  const gateOutCheck = forGate ? "" : '[ -e "$SS_GATE_OUT" ] || ';
  const gateOutRemove = forGate
    ? ""
    : '  if [ -e "$SS_GATE_OUT" ] && [ ! -L "$SS_GATE_OUT" ]; then rm -f "$SS_GATE_OUT"; fi\n';
  const ssCheck =
    selfStart !== undefined
      ? `
ss_ok=no
if [ -f "$SS_SCRIPT" ] && [ ! -L "$SS_SCRIPT" ] && [ "$(sha256sum "$SS_SCRIPT" | cut -d ' ' -f 1)" = "$SS_SCRIPT_SHA" ] && [ "$(stat -c '%u:%g:%a' "$SS_SCRIPT" 2>/dev/null || echo '')" = "0:0:755" ] && [ -f "$SS_SERVICE_UNIT" ] && [ "$(sha256sum "$SS_SERVICE_UNIT" | cut -d ' ' -f 1)" = "$SS_SERVICE_SHA" ] && [ -f "$SS_TIMER_UNIT" ] && [ "$(sha256sum "$SS_TIMER_UNIT" | cut -d ' ' -f 1)" = "$SS_TIMER_SHA" ] && [ -f "$SS_DROPIN_FILE" ] && [ "$(sha256sum "$SS_DROPIN_FILE" | cut -d ' ' -f 1)" = "$SS_DROPIN_SHA" ] && systemctl is-enabled --quiet "$SS_TIMER_NAME" 2>/dev/null && systemctl is-active --quiet "$SS_TIMER_NAME" 2>/dev/null; then
  ss_ok=yes
fi`
      : `
ss_ok=yes
if [ -d "$SS_DROPIN_DIR" ] || ${gateOutCheck}[ -e "$SS_SELF_STARTED" ]; then
  ss_ok=no
fi
if systemctl is-enabled --quiet "$SS_TIMER_NAME" 2>/dev/null || systemctl is-active --quiet "$SS_TIMER_NAME" 2>/dev/null; then
  ss_ok=no
fi`;
  const ssApply =
    selfStart !== undefined
      ? `
if [ -L "$SS_LIB_DIR" ] || [ -L "$SS_SCRIPT" ] || [ -L "$SS_SERVICE_UNIT" ] || [ -L "$SS_TIMER_UNIT" ] || [ -L "$SS_DROPIN_DIR" ] || [ -L "$SS_DROPIN_FILE" ]; then
  fail "A copy self-start path is a symbolic link; OpsCrew does not follow it."
fi
install -d -m 0755 -o root -g root "$SS_LIB_DIR" "$SS_DROPIN_DIR"
printf '%s' "$SS_SCRIPT_B64" | base64 -d | write_file "$SS_SCRIPT" 0755 root:root
printf '%s' "$SS_SERVICE_B64" | base64 -d | write_file "$SS_SERVICE_UNIT" 0644 root:root
printf '%s' "$SS_TIMER_B64" | base64 -d | write_file "$SS_TIMER_UNIT" 0644 root:root
printf '%s' "$SS_DROPIN_B64" | base64 -d | write_file "$SS_DROPIN_FILE" 0644 root:root
if [ -d "$(dirname "$SS_CTRL_DIR")" ] && [ ! -L "$SS_CTRL_DIR" ]; then
  install -d -m 0755 -o "$USER_NAME" -g "$USER_NAME" "$SS_CTRL_DIR"
  if [ ! -f "$SS_LAST_CONTACT" ] && [ ! -L "$SS_LAST_CONTACT" ]; then
    printf '%s\\n' "$(date -u +%s)" | write_file "$SS_LAST_CONTACT" 0644 "$USER_NAME:$USER_NAME"
  fi
fi
systemctl daemon-reload
systemctl enable --now "$SS_TIMER_NAME"`
      : `
# Remove any leftover fail-open self-start timer when selfStart is not configured (keep gate/out when gate is enabled).
if [ -d "$SS_DROPIN_DIR" ] || ${gateOutCheck}[ -e "$SS_SELF_STARTED" ] || systemctl is-enabled --quiet "$SS_TIMER_NAME" 2>/dev/null || systemctl is-active --quiet "$SS_TIMER_NAME" 2>/dev/null; then
  systemctl disable --now --quiet "$SS_TIMER_NAME" 2>/dev/null || true
  systemctl stop "$SS_SERVICE_NAME" 2>/dev/null || true
  rm -rf "$SS_DROPIN_DIR"
${gateOutRemove}  if [ -e "$SS_SELF_STARTED" ] && [ ! -L "$SS_SELF_STARTED" ]; then rm -f "$SS_SELF_STARTED"; fi
  _other_ss=no
  for _d in /etc/systemd/system/opscrew-copy-self-start@*.service.d; do
    if [ -d "$_d" ]; then _other_ss=yes; break; fi
  done
  if [ "$_other_ss" = no ]; then
    rm -f "$SS_SCRIPT" "$SS_SERVICE_UNIT" "$SS_TIMER_UNIT"
  fi
  systemctl daemon-reload 2>/dev/null || true
fi`;
  const ssVerify =
    selfStart !== undefined
      ? `
[ -f "$SS_SCRIPT" ] && [ ! -L "$SS_SCRIPT" ] || fail "Copy self-start script $SS_SCRIPT is missing." 5
[ "$(sha256sum "$SS_SCRIPT" | cut -d ' ' -f 1)" = "$SS_SCRIPT_SHA" ] || fail "Copy self-start script SHA-256 mismatch." 5
[ -f "$SS_DROPIN_FILE" ] && [ ! -L "$SS_DROPIN_FILE" ] || fail "Copy self-start drop-in $SS_DROPIN_FILE is missing." 5
[ "$(sha256sum "$SS_DROPIN_FILE" | cut -d ' ' -f 1)" = "$SS_DROPIN_SHA" ] || fail "Copy self-start drop-in SHA-256 mismatch." 5
systemctl is-enabled --quiet "$SS_TIMER_NAME" || fail "$SS_TIMER_NAME is not enabled." 5
systemctl is-active --quiet "$SS_TIMER_NAME" || fail "$SS_TIMER_NAME is not active." 5`
      : `
[ ! -d "$SS_DROPIN_DIR" ] || fail "Leftover copy self-start drop-in $SS_DROPIN_DIR still exists." 5
if systemctl is-active --quiet "$SS_TIMER_NAME" 2>/dev/null || systemctl is-enabled --quiet "$SS_TIMER_NAME" 2>/dev/null; then
  fail "Leftover copy self-start timer $SS_TIMER_NAME is still enabled or active." 5
fi`;
  return {
    check: buildScript(
      "copy-control.install.check",
      scriptParams,
      `${helpers}
script_ok=no
if [ -f "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ]; then
  actual=$(sha256sum "$SCRIPT_PATH" | cut -d ' ' -f 1)
  owner=$(stat -c '%u:%g:%a' "$SCRIPT_PATH" 2>/dev/null || echo '')
  echo "prev.scriptSha256=$actual"
  if [ "$actual" = "$SCRIPT_SHA256" ] && [ "$owner" = "0:0:755" ]; then
    script_ok=yes
  fi
fi
key_ok=no
if getent passwd "$USER_NAME" >/dev/null 2>&1; then
  k=$(keys_file)
  if [ -f "$k" ] && [ ! -L "$k" ] && [ "$(grep -cE "$KEY_RE" "$k" 2>/dev/null || echo 0)" = 1 ] && grep -qxF -- "$LINE" "$k" && ! (grep -F -- "$KEY_BLOB" "$k" 2>/dev/null | grep -vxF -- "$LINE" >/dev/null 2>&1); then
    key_ok=yes
  fi
fi${ssCheck}
if [ "$script_ok" = yes ] && [ "$key_ok" = yes ] && [ "$ss_ok" = yes ]; then
  echo state=in-place
  exit 0
fi
echo state=change`,
    ),
    apply: buildScript(
      "copy-control.install.apply",
      scriptParams,
      `${helpers}
getent passwd "$USER_NAME" >/dev/null 2>&1 || fail "The $USER_NAME user is missing; OpsCrew creates it first."
h=$(getent passwd "$USER_NAME" | cut -d: -f6)
if [ -z "$h" ] || [ "$h" = / ]; then fail "The $USER_NAME user has no home directory."; fi
if [ -L "$h/.ssh" ]; then fail "$h/.ssh is a symbolic link; OpsCrew does not follow it."; fi
if [ -L "$SCRIPT_DIR" ] || [ -L "$SCRIPT_PATH" ]; then fail "$SCRIPT_PATH must not be a symbolic link."; fi
${STOP_LEFT_COPIES}install -d -m 0755 -o root -g root "$SCRIPT_DIR"
tmp="$SCRIPT_DIR/.opscrew-copy-control.tmp.$$"
rm -f "$tmp"
printf '%s' "$SCRIPT_B64" | base64 -d > "$tmp"
chown root:root "$tmp"
chmod 0755 "$tmp"
actual=$(sha256sum "$tmp" | cut -d ' ' -f 1)
if [ "$actual" != "$SCRIPT_SHA256" ]; then
  rm -f "$tmp"
  fail "Decoded copy-control script SHA-256 ($actual) did not match approved hash ($SCRIPT_SHA256)."
fi
mv -f "$tmp" "$SCRIPT_PATH"
install -d -m 0700 -o "$USER_NAME" -g "$USER_NAME" "$h/.ssh"
k="$h/.ssh/authorized_keys"
if [ -L "$k" ]; then fail "$k is a symbolic link; OpsCrew does not follow it."; fi
read_others "$k"
if [ -n "$others" ] && printf '%s\\n' "$others" | grep -F -- "$KEY_BLOB" >/dev/null 2>&1; then
  fail "The copy-control public key already appears on another line of $k without this app's forced command."
fi
{
  if [ -n "$others" ]; then printf '%s\\n' "$others"; fi
  printf '%s\\n' "$LINE"
} | write_file "$k" 0600 "$USER_NAME:$USER_NAME"
${CHECK_LEFT_COPIES}${ssApply}`,
    ),
    verify: buildScript(
      "copy-control.install.verify",
      scriptParams,
      `${helpers}
[ -f "$SCRIPT_PATH" ] && [ ! -L "$SCRIPT_PATH" ] || fail "Copy-control script $SCRIPT_PATH is missing." 5
owner=$(stat -c '%u:%g:%a' "$SCRIPT_PATH" 2>/dev/null || echo '')
[ "$owner" = "0:0:755" ] || fail "Copy-control script $SCRIPT_PATH must be root:root 0755 (got $owner)." 5
actual=$(sha256sum "$SCRIPT_PATH" | cut -d ' ' -f 1)
[ "$actual" = "$SCRIPT_SHA256" ] || fail "Copy-control script SHA-256 mismatch after install ($actual != $SCRIPT_SHA256)." 5
k=$(keys_file)
[ -f "$k" ] && [ ! -L "$k" ] || fail "$k is missing after copy-control install." 5
[ "$(grep -cE "$KEY_RE" "$k" 2>/dev/null || echo 0)" = 1 ] || fail "Expected exactly one copy-control key line for ${parsed.data.app}." 5
grep -qxF -- "$LINE" "$k" || fail "The copy-control key line in $k does not match the approved plan." 5
if grep -F -- "$KEY_BLOB" "$k" 2>/dev/null | grep -vxF -- "$LINE" >/dev/null 2>&1; then
  fail "The copy-control public key appears on a line of $k other than the approved forced command." 5
fi${ssVerify}`,
    ),
    doing: `installing copy-control command and forced key for ${parsed.data.app}`,
    timeoutMs: 120_000,
  };
}

/**
 * Before the key line changes: each worker that the line named until now, and that the plan no
 * longer has here (not in PLAN_WORKERS), is stopped with the command installed here, as the
 * controller would. Nothing is changed when one can't be, so the next run finds the same line and
 * tries again.
 */
const STOP_LEFT_COPIES = `worker_runs() {
  ids=$(docker ps -q --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=$1" --filter label=com.docker.compose.oneoff=False 2>/dev/null) || return 0
  [ -n "$ids" ]
}
had=''
if [ -f "$h/.ssh/authorized_keys" ] && [ ! -L "$h/.ssh/authorized_keys" ]; then
  had=$(grep -E "$KEY_RE" "$h/.ssh/authorized_keys" | sed -n 's/^.* --workers \\([a-z0-9,-]*\\)".*$/\\1/p' | head -n 1)
fi
# The command that goes with the line in place: another one may replace it below.
had_command=''
if [ -n "$had" ] && [ -f "$SCRIPT_PATH" ]; then had_command=$(cat "$SCRIPT_PATH"); fi
stop_worker() { # worker; the copy command's exit code
  tries=0
  while :; do
    code=0
    if command -v runuser >/dev/null 2>&1; then
      runuser -u "$USER_NAME" -- env SSH_ORIGINAL_COMMAND="worker-stop $1" sh -c "$had_command" "$SCRIPT_PATH" "$APP" --workers "$had" >/dev/null 2>&1 </dev/null || code=$?
    else
      SSH_ORIGINAL_COMMAND="worker-stop $1" sh -c "$had_command" "$SCRIPT_PATH" "$APP" --workers "$had" >/dev/null 2>&1 </dev/null || code=$?
    fi
    tries=$((tries + 1))
    if [ "$code" != ${COPY_CONTROL_BUSY_EXIT} ] || [ "$tries" -ge 6 ]; then return "$code"; fi
    sleep 5
  done
}
dropped=''
stopped=''
for w in $(printf '%s' "$had" | tr ',' ' '); do
  case ",$WORKERS," in *",$w,"*) continue ;; esac
  dropped="$dropped $w"
  if [ "$PLAN_KNOWN" = no ]; then continue; fi
  case ",$PLAN_WORKERS," in *",$w,"*) continue ;; esac
  code=1
  if [ -n "$had_command" ]; then code=0; stop_worker "$w" || code=$?; fi
  if [ "$code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
    fail "This plan has no copy of worker \\"$w\\" on this server, but a deploy, a restore or a rotation is at work here, so the copy could not be stopped and nothing was changed. Wait until that is over."
  fi
  if [ "$code" != 0 ] && worker_runs "$w"; then
    fail "This plan has no copy of worker \\"$w\\" on this server, but the one that runs here could not be stopped, so nothing was changed. Stop it on this server: docker compose -p $APP -f /srv/apps/$APP/compose.yaml stop $w"
  fi
  if [ "$code" = 0 ]; then stopped="$stopped $w"; fi
done
`;

/**
 * After the key line changed: the earlier controller or a deploy may have started a copy again
 * between its stop and the change, and only a deploy still can. So each gets its stop once more,
 * and a copy that isn't on its way out is named: the next run finds the new line and won't ask.
 */
const CHECK_LEFT_COPIES = `for w in $dropped; do echo "copy-control.dropped=$w"; done
for w in $stopped; do
  code=0
  stop_worker "$w" || code=$?
  for _ in 1 2 3; do
    if ! worker_runs "$w"; then break; fi
    sleep 2
  done
  if ! worker_runs "$w"; then continue; fi
  if [ "$code" = 0 ] && [ -f "/srv/apps/$APP/${COPY_CONTROL_IDLE_WORKERS_REL}/$w" ]; then
    echo "opscrew.note=Worker $w still finishes its current job on a server that this plan no longer has it on, then it stops. Wait for that before you restore a snapshot."
  else
    echo "opscrew.note=This plan has no copy of worker $w on one of its earlier servers, but one was started again there and couldn't be stopped. Stop it on that server: docker compose -p $APP -f /srv/apps/$APP/compose.yaml stop $w"
  fi
done`;
