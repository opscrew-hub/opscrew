// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * One-time crash-loop rollback controller on one server (Feature 058 Wave B, ADR 0042 Follow-up PR 3).
 *
 * Installs the root-owned POSIX script (`/usr/local/lib/opscrew/crash-loop.sh`), the bundled
 * decision program (`/usr/local/lib/opscrew/controller-decision.mjs`), the systemd template units
 * (`opscrew-crash-loop@.service`, `opscrew-crash-loop@.timer`), the per-app root-owned systemd
 * drop-in baking the approved recipe and bundle SHA-256 hashes, and the app's recipe file
 * (`/srv/apps/<app>/.controllers/crash-loop.json`).
 *
 * Also supports hash-approved removal (`remove: true`, keeping `actions.log`) and re-arming
 * (`rearm: true`, clearing `.controllers/paused` and setting `disarmed: false` for
 * `opscrew rollback --resume`, ADR 0042 D7).
 */
import type { RemoteExec } from "@opscrew/contracts";
import {
  CONTROLLER_DECISION_SCRIPT,
  CONTROLLER_DECISION_SHA256,
  CONTROLLER_DECISION_VERSION,
} from "@opscrew/controllers";
import { APP_WAITS_FNS, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import {
  controllerRunFile,
  controllerRunFns,
  newRunMark,
  REFUSAL_REPEAT_SEC,
  SEE_WAITS_FN,
} from "./controller-run";
import {
  CRASH_LOOP_KNOWN_HOSTS_REL,
  CRASH_LOOP_MULTI_SCRIPT_VERSION,
  renderCrashLoopMultiScript,
} from "./crash-loop-multi";
import { type CrashLoopFacts, CrashLoopFactsSchema, type HostFacts } from "./facts";
import { type HostPrivilege, PINNED_IMAGE_RE, readAsRoot } from "./privilege";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  type DesiredCrashLoop,
  DesiredCrashLoopSchema,
  HealthTimeoutSecondsSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
  ServerNameSchema,
  Sha256Schema,
} from "./types";

/** The crash-loop script and units' version: a step never replaces a newer copy on the server. */
export const CRASH_LOOP_SCRIPT_VERSION = 10;

export { CRASH_LOOP_KNOWN_HOSTS_REL, CRASH_LOOP_MULTI_SCRIPT_VERSION };

/** Default timer interval in seconds (ADR 0042 D1). */
export const CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC = 30;

/** Lease duration in milliseconds written under `.start.lock` before invoking the decision container (ADR 0042 D6). */
export const CRASH_LOOP_LEASE_TTL_MS = 900_000;

/** Shared root-owned POSIX controller script. */
export const CRASH_LOOP_SCRIPT = "/usr/local/lib/opscrew/crash-loop.sh";

/** Shared root-owned bundled decision program (`controller-decision.mjs`). */
export const CONTROLLER_DECISION_BUNDLE = "/usr/local/lib/opscrew/controller-decision.mjs";

/** Shared systemd template units (root-owned, mode 0644). */
export const CRASH_LOOP_SERVICE_UNIT = "/etc/systemd/system/opscrew-crash-loop@.service";
export const CRASH_LOOP_TIMER_UNIT = "/etc/systemd/system/opscrew-crash-loop@.timer";

/** The user the controller service runs as (ADR 0042 D1). */
export const CRASH_LOOP_USER = "deploy";

/** Disclosure text required by Constitution I & ADR 0042 D4 in plan, design summary, and guide. */
export const CRASH_LOOP_CREDENTIAL_DISCLOSURE =
  "The crash-loop rollback runs on your server `app` as its deploy user. It holds no cloud, GitHub or registry credential. On `app` it can use Docker, which reaches every container and file on that server. It can reach this app's containers in this environment on this server, and nothing of another app or environment. Anyone with root on this server, or in its docker group, can use that access beyond the recipe's limits. That includes the deploy runner, so anyone who can push to the branch that deploys, edit the deploy workflow or read the deploy key in the repository's secrets.";

/**
 * Credential disclosure for single-server (identical to {@link CRASH_LOOP_CREDENTIAL_DISCLOSURE})
 * or multi-server (Feature 115, ADR 0042 D4 & Amendment of 2026-12-27 point 4).
 */
export function crashLoopCredentialDisclosure(copies?: readonly string[]): string {
  if (copies === undefined || copies.length === 0) return CRASH_LOOP_CREDENTIAL_DISCLOSURE;
  return `The crash-loop rollback runs on your server \`app\` as its deploy user. It holds no cloud, GitHub or registry credential. On \`app\` it can use Docker, which reaches every container and file on that server; a key on \`app\` lets it run only OpsCrew's copy command for this app on each kept copy (${copies.join(", ")}), which accepts \`rollback\` only to the previous release that copy's own server recorded. It can reach this app's containers in this environment on these servers, and nothing of another app or environment. Anyone with root on these servers, or in their docker group, can use that access beyond the recipe's limits. That includes the deploy runner, so anyone who can push to the branch that deploys, edit the deploy workflow or read the deploy key in the repository's secrets.`;
}

/** Instance service name: `opscrew-crash-loop@<app>.service`. */
export function crashLoopService(app: string): string {
  return `opscrew-crash-loop@${app}.service`;
}

/** Instance timer name: `opscrew-crash-loop@<app>.timer`. */
export function crashLoopTimer(app: string): string {
  return `opscrew-crash-loop@${app}.timer`;
}

/** Per-app root-owned systemd drop-in folder for the service. */
export function crashLoopServiceDropInDir(app: string): string {
  return `/etc/systemd/system/opscrew-crash-loop@${app}.service.d`;
}

/** Per-app root-owned systemd drop-in file baking recipe/bundle SHA-256 and pinned Node image. */
export function crashLoopServiceDropInPath(app: string): string {
  return `${crashLoopServiceDropInDir(app)}/recipe.conf`;
}

/** Per-app root-owned systemd drop-in folder for the timer interval. */
export function crashLoopTimerDropInDir(app: string): string {
  return `/etc/systemd/system/opscrew-crash-loop@${app}.timer.d`;
}

/** Per-app root-owned systemd drop-in file setting the approved timer interval. */
export function crashLoopTimerDropInPath(app: string): string {
  return `${crashLoopTimerDropInDir(app)}/interval.conf`;
}

/** Per-app controllers directory: `/srv/apps/<app>/.controllers`. */
export function crashLoopControllersDir(app: string): string {
  return `${APPS_DIR}/${app}/.controllers`;
}

/** Per-app recipe file: `/srv/apps/<app>/.controllers/crash-loop.json`. */
export function crashLoopRecipePath(app: string): string {
  return `${crashLoopControllersDir(app)}/crash-loop.json`;
}

/** True when `desired` configures multi-server crash-loop rollback (Feature 115). */
function isMultiServerCrashLoop(desired: Pick<DesiredCrashLoop, "copies">): boolean {
  return desired.copies !== undefined && desired.copies.length > 0;
}

/** Canonical, deterministic recipe JSON for the crash-loop controller (ADR 0042 D6). */
export function crashLoopRecipeText(app: string, desired: DesiredCrashLoop): string {
  if (!isMultiServerCrashLoop(desired)) {
    const recipe = {
      schemaVersion: 1,
      controller: "crash-loop",
      server: desired.server,
      policy: {
        app,
        environment: desired.environment,
        restartThreshold: desired.restartThreshold,
        observationWindowSeconds: desired.observationWindowSeconds,
        previousReleaseSource: desired.previousReleaseSource,
      },
      ...(desired.healthTimeoutSeconds === undefined
        ? {}
        : { healthTimeoutSeconds: desired.healthTimeoutSeconds }),
    };
    return `${JSON.stringify(recipe, null, 2)}\n`;
  }
  const recipe = {
    schemaVersion: 1,
    controller: "crash-loop",
    server: desired.server,
    policy: {
      app,
      environment: desired.environment,
      restartThreshold: desired.restartThreshold,
      observationWindowSeconds: desired.observationWindowSeconds,
      previousReleaseSource: desired.previousReleaseSource,
    },
    copies: (desired.copies ?? []).map((c) => ({
      name: c.name,
      address: c.address,
      sshPort: c.sshPort,
      role: c.role,
    })),
    loadBalancerKind: desired.loadBalancerKind ?? "edge",
    copyKeySha256: desired.copyKeySha256,
    ...(desired.drainSeconds === undefined ? {} : { drainSeconds: desired.drainSeconds }),
    ...(desired.healthCheckIntervalSeconds === undefined
      ? {}
      : { healthCheckIntervalSeconds: desired.healthCheckIntervalSeconds }),
    ...(desired.healthCheckRetries === undefined
      ? {}
      : { healthCheckRetries: desired.healthCheckRetries }),
    ...(desired.healthCheckPath === undefined ? {} : { healthCheckPath: desired.healthCheckPath }),
    ...(desired.primaryHost === undefined ? {} : { primaryHost: desired.primaryHost }),
    ...(desired.copyProxyPort === undefined ? {} : { copyProxyPort: desired.copyProxyPort }),
    ...(desired.healthTimeoutSeconds === undefined
      ? {}
      : { healthTimeoutSeconds: desired.healthTimeoutSeconds }),
  };
  return `${JSON.stringify(recipe, null, 2)}\n`;
}

/** Template service unit (`opscrew-crash-loop@.service`, ADR 0042 D1). */
export const CRASH_LOOP_SERVICE_TEXT = `# ${CRASH_LOOP_SERVICE_UNIT}
# Managed by OpsCrew: checks %i after each deploy and rolls back once on a crash loop (ADR 0042).
# \`opscrew destroy\` removes it.
[Unit]
Description=OpsCrew crash-loop rollback controller for %i
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
User=${CRASH_LOOP_USER}
Group=${CRASH_LOOP_USER}
SupplementaryGroups=docker
Environment=OPSCREW_APP=%i
Environment=OPSCREW_APPS_DIR=${APPS_DIR}
Environment=OPSCREW_DECISION_BUNDLE=${CONTROLLER_DECISION_BUNDLE}
ExecStart=${CRASH_LOOP_SCRIPT}
TimeoutStartSec=900
NoNewPrivileges=yes
`;

/** Template timer unit (`opscrew-crash-loop@.timer`, every 30s by default, ADR 0042 D1). */
export const CRASH_LOOP_TIMER_TEXT = `# ${CRASH_LOOP_TIMER_UNIT}
# Managed by OpsCrew: runs the crash-loop controller for %i every 30 seconds (ADR 0042 D1).
[Unit]
Description=OpsCrew crash-loop rollback controller for %i, every 30 seconds

[Timer]
OnBootSec=30s
OnUnitActiveSec=${CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC}s
AccuracySec=5s

[Install]
WantedBy=timers.target
`;

/** Per-app root-owned service drop-in baking the approved recipe SHA-256, bundle SHA-256, and Node image. */
export function crashLoopServiceDropInText(options: {
  app: string;
  recipeSha256: string;
  bundleSha256: string;
  nodeImage: string;
  /** The plan's `deploy.healthTimeoutSeconds`, when it has one. */
  healthTimeoutSeconds?: number | undefined;
  /** Multi-server copy-control key SHA-256 (Feature 115; omitted on single server). */
  copyKeySha256?: string | undefined;
  /** Multi-server kept copy count for TimeoutStartSec scaling (Feature 115). */
  copyCount?: number | undefined;
}): string {
  const copyCount = options.copyCount ?? 0;
  const timeoutSec =
    copyCount > 0
      ? 900 + (1 + copyCount) * (300 + 2 * (options.healthTimeoutSeconds ?? 0))
      : options.healthTimeoutSeconds === undefined
        ? undefined
        : 900 + 2 * options.healthTimeoutSeconds;
  return [
    `# ${crashLoopServiceDropInPath(options.app)}`,
    `# Managed by OpsCrew: approved recipe and bundle hashes for ${options.app} (ADR 0042 D6, D10).`,
    "[Service]",
    `Environment=OPSCREW_RECIPE_SHA256=${options.recipeSha256}`,
    `Environment=OPSCREW_BUNDLE_SHA256=${options.bundleSha256}`,
    ...(options.copyKeySha256 === undefined
      ? []
      : [`Environment=OPSCREW_COPY_KEY_SHA256=${options.copyKeySha256}`]),
    `Environment=OPSCREW_NODE_IMAGE=${options.nodeImage}`,
    // The rollback waits that long for the previous version, and again when it puts this one back.
    ...(timeoutSec === undefined ? [] : [`TimeoutStartSec=${timeoutSec}`]),
    "",
  ].join("\n");
}

/** Per-app root-owned timer drop-in setting the approved interval. */
export function crashLoopTimerDropInText(app: string, timerIntervalSec: number): string {
  return [
    `# ${crashLoopTimerDropInPath(app)}`,
    `# Managed by OpsCrew: approved timer interval for ${app} (ADR 0042 D10).`,
    "[Timer]",
    "OnUnitActiveSec=",
    `OnUnitActiveSec=${timerIntervalSec}s`,
    "",
  ].join("\n");
}

/**
 * Readable POSIX `sh` crash-loop controller script (`# opscrew-crash-loop version <n>` on line 2).
 *
 * Enforces ADR 0042 D2, D6, D7, and D9:
 * - Verifies recipe and decision bundle SHA-256 against the root-owned unit drop-in before running;
 * - Takes non-blocking `.start.lock` (`flock -n`), then skips silently while the app is held, stopped,
 *   locked, paused or a canary runs ({@link APP_WAITS_FNS}); once an automatic rollback disarmed it,
 *   paused deploys don't silence it, as it then only alerts;
 * - Exits immediately outside the post-deploy observation window;
 * - Records a lease (`holder`, `expiresAtMs`) under `.start.lock` before invoking the isolated
 *   decision container (`docker run --rm -i --network none --read-only`, no Docker socket);
 * - Double-checks the returned decision independently against the recipe and `.env.previous`;
 * - On `rollback-once`, runs `OPSCREW_CONTROLLER_ROLLBACK=1 .controllers/start.sh <digest> rollback`,
 *   writes `.controllers/paused` and disarmed state, and appends a redacted JSONL line to
 *   `.controllers/actions.log` (mode `0640`);
 * - Closes its own alert that paused nothing with one `resolved` line: when a later release passes
 *   its health checks, or the recipe matches again. `rollback --resume` closes a rollback's;
 * - Leaves its mark in `.controllers/crash-loop.run` however it ends ({@link controllerRunFns}).
 */
export function renderCrashLoopScript(o: { multiServer?: boolean } = {}): string {
  if (o.multiServer === true) {
    return renderCrashLoopMultiScript({
      decisionBundle: CONTROLLER_DECISION_BUNDLE,
      leaseTtlMs: CRASH_LOOP_LEASE_TTL_MS,
    });
  }
  return `#!/bin/sh
# opscrew-crash-loop version ${CRASH_LOOP_SCRIPT_VERSION}
# Managed by OpsCrew: one-time crash-loop auto-rollback controller for one app (ADR 0042).
# Runs every 30s as the deploy user via opscrew-crash-loop@<app>.timer. Holds no cloud, GitHub or
# registry credential. Enforces the approved recipe SHA-256 on every run, coordinates on .start.lock,
# writes a concurrency lease before calling the isolated decision bundle (--network none --read-only,
# no Docker socket), double-checks every decision field, and keeps actions.log (0640, no secrets).
set -eu
LC_ALL=C
export LC_ALL

APP="\${OPSCREW_APP:-}"
APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"
BUNDLE_FILE="\${OPSCREW_DECISION_BUNDLE:-${CONTROLLER_DECISION_BUNDLE}}"
EXPECTED_RECIPE_SHA="\${OPSCREW_RECIPE_SHA256:-}"
EXPECTED_BUNDLE_SHA="\${OPSCREW_BUNDLE_SHA256:-}"
NODE_IMAGE="\${OPSCREW_NODE_IMAGE:-}"
LEASE_TTL_MS=${CRASH_LOOP_LEASE_TTL_MS}

case "$APP" in ''|-*|*[!a-z0-9-]*) echo "crash-loop: invalid OPSCREW_APP" >&2; exit 2 ;; esac
case "$EXPECTED_RECIPE_SHA" in ''|*[!0-9a-f]*) echo "crash-loop: invalid OPSCREW_RECIPE_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_RECIPE_SHA}" -eq 64 ] || { echo "crash-loop: invalid OPSCREW_RECIPE_SHA256 length" >&2; exit 2; }
case "$EXPECTED_BUNDLE_SHA" in ''|*[!0-9a-f]*) echo "crash-loop: invalid OPSCREW_BUNDLE_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_BUNDLE_SHA}" -eq 64 ] || { echo "crash-loop: invalid OPSCREW_BUNDLE_SHA256 length" >&2; exit 2; }
case "$NODE_IMAGE" in *@sha256:*) ;; *) echo "crash-loop: OPSCREW_NODE_IMAGE must be pinned by @sha256:" >&2; exit 2 ;; esac

APP_DIR="$APPS_DIR/$APP"
CTRL_DIR="$APP_DIR/.controllers"
RECIPE_FILE="$CTRL_DIR/crash-loop.json"
STATE_FILE="$CTRL_DIR/crash-loop.state.json"
ALERTED_FILE="$CTRL_DIR/crash-loop.alerted"
PAUSED_FILE="$CTRL_DIR/paused"
ACTIONS_LOG="$CTRL_DIR/actions.log"
START_SCRIPT="$CTRL_DIR/start.sh"
LOCK_FILE="$APP_DIR/.start.lock"
RELEASE_FILE="$APP_DIR/.release"
PREV_RELEASE_FILE="$APP_DIR/.release.previous"
ENV_PREVIOUS="$APP_DIR/.env.previous"

HOLDER="\${INVOCATION_ID:-pid-$$}"
HOLDER=$(printf '%s' "$HOLDER" | tr -cd 'A-Za-z0-9._:-')
[ -n "$HOLDER" ] || HOLDER="pid-$$"

NOW_PAIR=$(date -u '+%Y-%m-%dT%H:%M:%SZ %s')
NOW_ISO=\${NOW_PAIR% *}
NOW_SEC=\${NOW_PAIR#* }
case "$NOW_SEC" in ''|*[!0-9]*) echo "crash-loop: date -u +%s failed" >&2; exit 2 ;; esac
NOW_MS="\${NOW_SEC}000"

${APP_WAITS_FNS}
${controllerRunFns("crash-loop")}${SEE_WAITS_FN}
# json_clean <text>: strip characters that could break single-line JSON strings.
json_clean() {
  printf '%s' "$1" | tr '\\r\\n\\t' '   ' | tr -d '"\\\\'
}

# digits <value>: whole non-negative integer.
digits() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
}

# valid_digest <ref>: <repo>@sha256:<64 hex>, no quotes/whitespace.
valid_digest() {
  case "$1" in
    ''|*[!a-z0-9._/@:-]*|*@*@*) return 1 ;;
    *@sha256:*) ;;
    *) return 1 ;;
  esac
  _vd_hex=\${1#*@sha256:}
  case "$_vd_hex" in *[!0-9a-f]*) return 1 ;; esac
  [ "\${#_vd_hex}" -eq 64 ]
}

# valid_hex64 <hex>: 64 lowercase hex characters.
valid_hex64() {
  case "$1" in ''|*[!0-9a-f]*) return 1 ;; esac
  [ "\${#1}" -eq 64 ]
}

# file_sha256 <path>: prints lowercase 64-hex SHA-256 or empty.
file_sha256() {
  if [ ! -f "$1" ] || [ -L "$1" ]; then return 1; fi
  _h=$(sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1) || return 1
  valid_hex64 "$_h" || return 1
  printf '%s' "$_h"
}

# append_action <action> <reason> <alertOwner:true|false> [fromDigest] [toDigest]
append_action() {
  _aa_act=$(json_clean "$1")
  _aa_rsn=$(json_clean "$2")
  _aa_alert=$3
  _aa_from=$(json_clean "\${4:-}")
  _aa_to=$(json_clean "\${5:-}")
  if [ -d "$CTRL_DIR" ] && [ ! -L "$CTRL_DIR" ]; then
    _aa_extra=''
    if [ -n "$_aa_from" ]; then _aa_extra="$_aa_extra,\\"from\\":\\"$_aa_from\\""; fi
    if [ -n "$_aa_to" ]; then _aa_extra="$_aa_extra,\\"to\\":\\"$_aa_to\\""; fi
    (
      umask 027
      printf '{"time":"%s","controller":"crash-loop","recipeHash":"%s","action":"%s","reason":"%s","alertOwner":%s,"holder":"%s"%s}\\n' \\
        "$NOW_ISO" "$EXPECTED_RECIPE_SHA" "$_aa_act" "$_aa_rsn" "$_aa_alert" "$HOLDER" "$_aa_extra" >> "$ACTIONS_LOG"
      chmod 0640 "$ACTIONS_LOG" 2>/dev/null || true
    )
  fi
}

# append_action_once <dedupeKey> <action> <reason> <alertOwner:true|false> [fromDigest] [toDigest]
# Said when it starts, then once an hour while it lasts: ALERTED_FILE holds its key and when.
append_action_once() {
  _aao_key=$1
  shift
  case "$1" in refused-* | recipe-changed) RUN=refused ;; esac
  if [ -f "$ALERTED_FILE" ] && [ ! -L "$ALERTED_FILE" ]; then
    _aao_prev=$(sed -n 1p "$ALERTED_FILE" 2>/dev/null || true)
    _aao_at=$(sed -n 2p "$ALERTED_FILE" 2>/dev/null || true)
    if [ "$_aao_prev" = "$_aao_key" ] && digits "$_aao_at" && [ "$_aao_at" -le "$NOW_SEC" ] && [ $((NOW_SEC - _aao_at)) -lt ${REFUSAL_REPEAT_SEC} ]; then
      return 0
    fi
  fi
  append_action "$@"
  if [ -d "$CTRL_DIR" ] && [ ! -L "$CTRL_DIR" ]; then
    (
      umask 027
      _aao_tmp=$(mktemp "$CTRL_DIR/.alerted.XXXXXX")
      printf '%s\\n%s\\n' "$_aao_key" "$NOW_SEC" > "$_aao_tmp"
      chmod 0640 "$_aao_tmp" 2>/dev/null || true
      mv -f "$_aao_tmp" "$ALERTED_FILE"
    )
  fi
}

# newest_action: this controller's newest line in actions.log, which says whether an alert is open.
newest_action() {
  if [ ! -f "$ACTIONS_LOG" ] || [ -L "$ACTIONS_LOG" ]; then return 0; fi
  tail -n 200 "$ACTIONS_LOG" 2>/dev/null | grep '"controller":"crash-loop"' | tail -n 1 || true
}

# resolve_alert <reason>: closes the open alert; the same one is said again if it comes back.
resolve_alert() {
  append_action "resolved" "$1" false
  rm -f "$ALERTED_FILE"
}

# recipe_is_back: closes the alert about a changed recipe or program, once both match again. After a
# rollback, or while deploys are paused, it waits for \`rollback --resume\`.
recipe_is_back() {
  if [ "$(json_str_of action "$(newest_action)")" = "recipe-changed" ] && [ "$(json_bool_of disarmed "$(cat "$STATE_FILE" 2>/dev/null || true)")" != "true" ] && ! deploys_paused "$APP_DIR"; then
    EARLIER=$(tail -n 200 "$ACTIONS_LOG" 2>/dev/null | grep '"controller":"crash-loop"' | grep -v '"action":"recipe-changed"' | tail -n 1 || true)
    if [ "$(json_bool_of alertOwner "$EARLIER")" = "true" ]; then
      # An alert from before is still open: its line comes last again, as it was.
      printf '%s\\n' "$EARLIER" >> "$ACTIONS_LOG"
      rm -f "$ALERTED_FILE"
    else
      resolve_alert "The recipe and the decision program match the approved hashes again."
    fi
  fi
}

# write_paused <fromDigest> <toDigest> <reason>
write_paused() {
  _wp_from=$(json_clean "$1")
  _wp_to=$(json_clean "$2")
  _wp_rsn=$(json_clean "$3")
  (
    umask 022
    _p_tmp=$(mktemp "$CTRL_DIR/.paused.XXXXXX")
    printf '{"fromDigest":"%s","toDigest":"%s","pausedAt":"%s","reason":"%s"}\\n' \\
      "$_wp_from" "$_wp_to" "$NOW_ISO" "$_wp_rsn" > "$_p_tmp"
    mv -f "$_p_tmp" "$PAUSED_FILE"
  )
}

# json_str <key> <file_or_stdin>: extracts string value for "<key>":"<value>" (POSIX awk).
json_str_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\"[^\\"]*\\""
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*"/, "", m)
        sub(/"$/, "", m)
        print m
      }
    }'
}

# json_num_of <key> <text>: extracts non-negative integer value for "<key>":<digits>.
json_num_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*[0-9]+"
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m)
        print m
      }
    }'
}

# json_bool_of <key> <text>: extracts true|false for "<key>":true|false.
json_bool_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*(true|false)"
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m)
        print m
      }
    }'
}

# json_str_array_of <key> <text>: extracts a JSON array of quoted strings like ["a","b"] or [].
json_str_array_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\\\[[^\\\\]]*\\\\]"
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m)
        gsub(/[ \\t\\r\\n]/, "", m)
        print m
      }
    }'
}

# write_state <disarmed> <disarmedReason> <rolledBackJson> <leaseHolder> <leaseExpiresMs> [lastRollbackAt]
write_state() {
  _ws_dis=$1
  _ws_arm=true
  if [ "$_ws_dis" = "true" ]; then _ws_arm=false; fi
  _ws_rsn=$(json_clean "$2")
  _ws_arr=$3
  _ws_lh=$(json_clean "$4")
  _ws_le=$5
  _ws_lra=$(json_clean "\${6:-}")
  [ -n "$_ws_arr" ] || _ws_arr='[]'
  _ws_body="{\\"armed\\":$_ws_arm,\\"disarmed\\":$_ws_dis"
  if [ -n "$_ws_rsn" ]; then
    _ws_body="$_ws_body,\\"disarmedReason\\":\\"$_ws_rsn\\""
  fi
  if [ -n "$_ws_lra" ]; then
    _ws_body="$_ws_body,\\"lastRollbackAt\\":\\"$_ws_lra\\""
  fi
  _ws_body="$_ws_body,\\"rolledBackReleases\\":$_ws_arr"
  if [ -n "$_ws_lh" ] && digits "$_ws_le"; then
    _ws_body="$_ws_body,\\"lease\\":{\\"holder\\":\\"$_ws_lh\\",\\"expiresAtMs\\":$_ws_le}"
  fi
  _ws_body="$_ws_body}"
  (
    umask 027
    _ws_tmp=$(mktemp "$CTRL_DIR/.state.XXXXXX")
    printf '%s\\n' "$_ws_body" > "$_ws_tmp"
    mv -f "$_ws_tmp" "$STATE_FILE"
  )
}

trap 'mark_run $? || true' EXIT

# 1. Verify recipe and decision bundle SHA-256 against the root-owned unit hashes (ADR 0042 D6).
ACTUAL_RECIPE_SHA=$(file_sha256 "$RECIPE_FILE" || true)
if [ "$ACTUAL_RECIPE_SHA" != "$EXPECTED_RECIPE_SHA" ]; then
  append_action_once "recipe-changed:\${ACTUAL_RECIPE_SHA:-missing}" "recipe-changed" "Recipe file SHA-256 differs from the approved unit hash; refusing to run." true
  echo "crash-loop: recipe hash mismatch for $APP" >&2
  exit 2
fi
ACTUAL_BUNDLE_SHA=$(file_sha256 "$BUNDLE_FILE" || true)
if [ "$ACTUAL_BUNDLE_SHA" != "$EXPECTED_BUNDLE_SHA" ]; then
  append_action_once "bundle-changed:\${ACTUAL_BUNDLE_SHA:-missing}" "recipe-changed" "Decision bundle SHA-256 differs from the approved unit hash; refusing to run." true
  echo "crash-loop: decision bundle hash mismatch for $APP" >&2
  exit 2
fi

RECIPE_TEXT=$(cat "$RECIPE_FILE")
R_APP=$(json_str_of app "$RECIPE_TEXT")
R_ENV=$(json_str_of environment "$RECIPE_TEXT")
R_THRESHOLD=$(json_num_of restartThreshold "$RECIPE_TEXT")
R_WINDOW=$(json_num_of observationWindowSeconds "$RECIPE_TEXT")
R_SOURCE=$(json_str_of previousReleaseSource "$RECIPE_TEXT")
R_HEALTH=$(json_num_of healthTimeoutSeconds "$RECIPE_TEXT")
if [ "$R_APP" != "$APP" ] || [ -z "$R_ENV" ] || ! digits "$R_THRESHOLD" || ! digits "$R_WINDOW" || [ "$R_SOURCE" != "recorded-digest" ]; then
  append_action_once "recipe-invalid:$ACTUAL_RECIPE_SHA" "recipe-changed" "Recipe file contents failed validation; refusing to run." true
  echo "crash-loop: invalid recipe contents for $APP" >&2
  exit 2
fi

# A rollback of an app that may start slowly takes longer, as its unit's limit does.
if digits "$R_HEALTH"; then LEASE_TTL_MS=$((LEASE_TTL_MS + 2000 * R_HEALTH)); fi

# 2. Take non-blocking .start.lock (ADR 0042 D6). Skip silently when held or app folder absent.
[ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] || exit 0
exec 9>"$LOCK_FILE"
flock -n 9 || { RUN=busy; exit 0; }

recipe_is_back

# Skip silently while a restore, a rotation, a move or a promotion changes the app's data, the app
# is stopped on purpose (079), its encrypted data is locked (081) or a canary runs (ADR 0042 D6).
if see_waits; then exit 0; fi

# 3. Read .release (PR #181 schema) and return immediately outside the observation window (D1, D7).
if [ ! -f "$RELEASE_FILE" ] || [ -L "$RELEASE_FILE" ]; then
  exit 0
fi
REL_TEXT=$(cat "$RELEASE_FILE")
REL_DIGEST=$(json_str_of digest "$REL_TEXT")
REL_FINISHED_MS=$(json_num_of finishedAtMs "$REL_TEXT")
REL_OUTCOME=$(json_str_of outcome "$REL_TEXT")
REL_MIG=$(json_str_of migrationRecord "$REL_TEXT")

valid_digest "$REL_DIGEST" || exit 0
digits "$REL_FINISHED_MS" && [ "$REL_FINISHED_MS" -gt 0 ] || exit 0
[ "$REL_OUTCOME" = "finished" ] || exit 0

ELAPSED_MS=$((NOW_MS - REL_FINISHED_MS))
WINDOW_MS=$((R_WINDOW * 1000))
if [ "$ELAPSED_MS" -lt 0 ] || [ "$ELAPSED_MS" -gt "$WINDOW_MS" ]; then
  exit 0
fi

# 4. Read existing controller state and honor any unexpired lease (ADR 0042 D6).
DISARMED=false
DISARMED_REASON=''
LAST_ROLLBACK_AT=''
ROLLED_BACK_JSON='[]'
EXISTING_LEASE_HOLDER=''
EXISTING_LEASE_EXPIRES_MS=''
if [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ]; then
  STATE_TEXT=$(cat "$STATE_FILE")
  _st_dis=$(json_bool_of disarmed "$STATE_TEXT")
  _st_arm=$(json_bool_of armed "$STATE_TEXT")
  if [ "$_st_dis" = "true" ] || [ "$_st_arm" = "false" ]; then DISARMED=true; fi
  DISARMED_REASON=$(json_str_of disarmedReason "$STATE_TEXT")
  LAST_ROLLBACK_AT=$(json_str_of lastRollbackAt "$STATE_TEXT")
  _st_arr=$(json_str_array_of rolledBackReleases "$STATE_TEXT")
  if [ -n "$_st_arr" ]; then ROLLED_BACK_JSON=$_st_arr; fi
  EXISTING_LEASE_HOLDER=$(json_str_of holder "$STATE_TEXT")
  EXISTING_LEASE_EXPIRES_MS=$(json_num_of expiresAtMs "$STATE_TEXT")
fi

# Deploys paused by hand or by a rollback: change nothing. A disarmed controller can only alert (D9).
if [ "$DISARMED" != "true" ] && deploys_paused "$APP_DIR"; then
  RUN=paused
  exit 0
fi

if [ -n "$EXISTING_LEASE_HOLDER" ] && digits "$EXISTING_LEASE_EXPIRES_MS" && [ "$EXISTING_LEASE_EXPIRES_MS" -gt "$NOW_MS" ]; then
  RUN=busy
  exit 0
fi

# 5. Gather live RestartCount sum (only for web containers running this release's digest),
#    .release.previous migration record, and verified .env.previous image.
RESTART_COUNT=0
WEB_CIDS=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" -q 2>/dev/null || true)
for cid in $WEB_CIDS; do
  _info=$(docker inspect --format '{{.Config.Image}} {{.RestartCount}}' "$cid" 2>/dev/null || true)
  case "$_info" in *' '*) ;; *) continue ;; esac
  _img=\${_info% *}
  _rc=\${_info#* }
  [ "$_img" = "$REL_DIGEST" ] || continue
  if digits "$_rc"; then
    RESTART_COUNT=$((RESTART_COUNT + _rc))
  fi
done

PREV_MIG=''
if [ -f "$PREV_RELEASE_FILE" ] && [ ! -L "$PREV_RELEASE_FILE" ]; then
  PREV_REL_TEXT=$(cat "$PREV_RELEASE_FILE")
  PREV_MIG=$(json_str_of migrationRecord "$PREV_REL_TEXT")
fi

PREV_IMAGE=''
if [ -f "$ENV_PREVIOUS" ] && [ ! -L "$ENV_PREVIOUS" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      APP_IMAGE=*)
        PREV_IMAGE=\${line#APP_IMAGE=}
        PREV_IMAGE=\${PREV_IMAGE%\\r}
        break
        ;;
    esac
  done < "$ENV_PREVIOUS"
fi

VERIFIED_PREV_IMAGE=''
if [ -n "$PREV_IMAGE" ] && valid_digest "$PREV_IMAGE"; then
  if docker image inspect "$PREV_IMAGE" >/dev/null 2>&1; then
    VERIFIED_PREV_IMAGE=$PREV_IMAGE
  fi
fi

# 6. Write lease under .start.lock BEFORE invoking the decision container (ADR 0042 D6).
LEASE_EXPIRES_MS=$((NOW_MS + LEASE_TTL_MS))
write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$LAST_ROLLBACK_AT"

# Build the JSON input document for the pure decision container.
MARKERS_JSON='{'
_m_sep=''
if valid_hex64 "$REL_MIG"; then
  MARKERS_JSON="$MARKERS_JSON\\"currentMigrationRecord\\":\\"$REL_MIG\\""
  _m_sep=','
fi
if valid_hex64 "$PREV_MIG"; then
  MARKERS_JSON="$MARKERS_JSON\${_m_sep}\\"previousMigrationRecord\\":\\"$PREV_MIG\\""
fi
MARKERS_JSON="$MARKERS_JSON}"

STATE_IN_JSON="{\\"disarmed\\":$DISARMED"
if [ -n "$DISARMED_REASON" ]; then
  STATE_IN_JSON="$STATE_IN_JSON,\\"disarmedReason\\":\\"$(json_clean "$DISARMED_REASON")\\""
fi
STATE_IN_JSON="$STATE_IN_JSON,\\"rolledBackReleases\\":$ROLLED_BACK_JSON}"

SOURCES_JSON='{}'
if [ -n "$VERIFIED_PREV_IMAGE" ]; then
  SOURCES_JSON="{\\"recordedDigestImage\\":\\"$VERIFIED_PREV_IMAGE\\"}"
fi

# Step 3 already verified REL_OUTCOME=finished, which deploy writes only after the initial health check passes.
INPUT_JSON="{\\"controller\\":\\"crash-loop\\",\\"policy\\":{\\"app\\":\\"$R_APP\\",\\"environment\\":\\"$R_ENV\\",\\"restartThreshold\\":$R_THRESHOLD,\\"observationWindowSeconds\\":$R_WINDOW,\\"previousReleaseSource\\":\\"$R_SOURCE\\"},\\"state\\":$STATE_IN_JSON,\\"observation\\":{\\"releaseDigest\\":\\"$REL_DIGEST\\",\\"initialHealthCheckPassed\\":true,\\"deployedAtMs\\":$REL_FINISHED_MS,\\"restartCount\\":$RESTART_COUNT,\\"releaseMarkers\\":$MARKERS_JSON},\\"sources\\":$SOURCES_JSON,\\"nowMs\\":$NOW_MS}"

# 7. Run bundled decision program in isolated pinned Node container (no Docker socket, no network, read-only, dropped caps, non-root, bounded pids/mem).
DECISION_JSON=$(printf '%s\\n' "$INPUT_JSON" | docker run --rm -i --pull=never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 64 --memory 128m -v "$BUNDLE_FILE:/controller/decision.mjs:ro" "$NODE_IMAGE" node /controller/decision.mjs 2>/dev/null) || DECISION_JSON=''

DEC_ACTION=$(json_str_of action "$DECISION_JSON")
DEC_REASON=$(json_str_of reason "$DECISION_JSON")
DEC_FROM=$(json_str_of fromDigest "$DECISION_JSON")
DEC_TO=$(json_str_of toDigest "$DECISION_JSON")
DEC_DB_STEP=$(json_str_of databaseStep "$DECISION_JSON")
DEC_KEEP_SERVERS=$(json_bool_of keepServers "$DECISION_JSON")
DEC_KEEP_VOLUMES=$(json_bool_of keepDataVolumes "$DECISION_JSON")
DEC_DISARM=$(json_bool_of disarmController "$DECISION_JSON")

# 8. Double-check the decision independently against the recipe and observed facts (ADR 0042 D2).
case "$DEC_ACTION" in
  noop)
    write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT"
    # The controller is armed and no deploy is paused: a release that finished after the alert passed
    # its health checks. That also closes a rollback's alert which an older version's --resume left.
    NEWEST=$(newest_action)
    if [ "$DISARMED" = "false" ] && [ "$(json_bool_of alertOwner "$NEWEST")" = "true" ] &&
       awk -v alert="$(json_str_of time "$NEWEST")" -v release="$(json_str_of finishedAt "$REL_TEXT")" 'BEGIN { exit !(release "" > alert "") }'; then
      resolve_alert "A later release passed its health checks."
    fi
    exit 0
    ;;
  rollback-once)
    if [ "$DISARMED" = "true" ] || [ "$RESTART_COUNT" -lt "$R_THRESHOLD" ] || \\
       [ "$DEC_FROM" != "$REL_DIGEST" ] || [ -z "$VERIFIED_PREV_IMAGE" ] || [ "$DEC_TO" != "$VERIFIED_PREV_IMAGE" ] || \\
       [ "$DEC_TO" = "$DEC_FROM" ] || [ "$DEC_DB_STEP" != "keep" ] || \\
       [ "$DEC_KEEP_SERVERS" != "true" ] || [ "$DEC_KEEP_VOLUMES" != "true" ] || [ "$DEC_DISARM" != "true" ]; then
      write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT"
      append_action_once "refused-decision:$REL_DIGEST:$DEC_TO" "refused-decision" "Decision container returned an invalid or out-of-bounds rollback decision; refusing to act." true "$REL_DIGEST" "$DEC_TO"
      exit 3
    fi
    if [ ! -f "$START_SCRIPT" ] || [ -L "$START_SCRIPT" ] || [ ! -x "$START_SCRIPT" ]; then
      write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT"
      append_action_once "missing-start:$DEC_FROM" "refused-decision" "Kept deploy start script (.controllers/start.sh) is missing or not executable; refusing to roll back." true "$DEC_FROM" "$DEC_TO"
      exit 3
    fi
    if [ "$ROLLED_BACK_JSON" = "[]" ]; then
      NEXT_ROLLED_JSON="[\\"$DEC_FROM\\"]"
    else
      NEXT_ROLLED_JSON="\${ROLLED_BACK_JSON%]},\\"$DEC_FROM\\"]"
    fi
    # Persist disarmed state and active lease BEFORE calling start.sh so a failed or killed
    # rollback never retries automatically (ADR 0042 D6 step 3, D7 "once").
    write_state true "rolled back $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$NOW_ISO"
    # Execute feature 019 rollback switch with OPSCREW_CONTROLLER_ROLLBACK=1 (never touches DB, servers, or volumes).
    (cd "$APP_DIR" && OPSCREW_CONTROLLER_ROLLBACK=1 "$START_SCRIPT" "$DEC_TO" rollback) &
    _rb_pid=$!
    _rb_sec=0
    while kill -0 "$_rb_pid" 2>/dev/null; do
      sleep 1
      _rb_sec=$((_rb_sec + 1))
      # A long one isn't taken for a controller that stopped.
      if [ $((_rb_sec % 240)) -eq 0 ]; then mark_run 0 || true; fi
    done
    if ! wait "$_rb_pid"; then
      write_paused "$DEC_FROM" "$DEC_TO" "crash-loop-rollback-failed"
      write_state true "rollback failed from $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$NOW_ISO"
      rm -f "$ALERTED_FILE" 2>/dev/null || true
      append_action "rollback-failed" "The rollback switch failed; controller disarmed and deploys paused until manual intervention." true "$DEC_FROM" "$DEC_TO"
      exit 1
    fi
    # Write .controllers/paused (PR #181 canonical JSON format) and clear the lease while keeping disarmed state.
    write_paused "$DEC_FROM" "$DEC_TO" "crash-loop-rollback"
    write_state true "rolled back $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" '' '' "$NOW_ISO"
    rm -f "$ALERTED_FILE" 2>/dev/null || true
    append_action "rollback-once" "\${DEC_REASON:-Rolled back once on crash loop}" true "$DEC_FROM" "$DEC_TO"
    exit 0
    ;;
  stop-schema-unknown | stop-invalid-target | disarmed | already-rolled-back)
    write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT"
    # Only the newest line is the alert: the one that says a rollback failed stays it.
    if [ "$DISARMED" != "true" ] || [ "$(json_str_of action "$(newest_action)")" != "rollback-failed" ]; then
      append_action_once "$DEC_ACTION:$REL_DIGEST:$VERIFIED_PREV_IMAGE" "$DEC_ACTION" "\${DEC_REASON:-Stopped without rolling back}" true "$REL_DIGEST" "$VERIFIED_PREV_IMAGE"
    fi
    exit 0
    ;;
  *)
    write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT"
    append_action_once "unexpected-decision:$REL_DIGEST:\${DEC_ACTION:-empty}" "refused-decision" "Decision container returned an unexpected action or failed; refusing to act." true "$REL_DIGEST" ""
    exit 3
    ;;
esac
`;
}

/** SHA-256 of the shared files this version writes. */
export function crashLoopFileHashes(o: { multiServer?: boolean } = {}): {
  script: string;
  bundle: string;
  service: string;
  timer: string;
} {
  return {
    script: sha256Hex(renderCrashLoopScript(o)),
    bundle: CONTROLLER_DECISION_SHA256,
    service: sha256Hex(CRASH_LOOP_SERVICE_TEXT),
    timer: sha256Hex(CRASH_LOOP_TIMER_TEXT),
  };
}

/**
 * Read-only inspection snippet (`crash-loop` section of `inspectHost` and standalone
 * `inspectCrashLoop`): reports the shared files' mode, owner and SHA-256, script version, and
 * each app's drop-ins, recipe file, timer state, paused marker, and disarmed flag.
 */
export const CRASH_LOOP_INSPECT_SNIPPET = `hashed() {
  if [ -f "$2" ] && [ ! -L "$2" ]; then echo "$1 $(stat -c '%a %U' "$2") $(sha256sum "$2" | cut -d ' ' -f 1)"; fi
}
app_name() {
  case "$1" in ''|-*|*[!a-z0-9-]*) return 1 ;; esac
  [ "\${#1}" -le 41 ]
}
hashed script ${CRASH_LOOP_SCRIPT}
hashed bundle ${CONTROLLER_DECISION_BUNDLE}
hashed service ${CRASH_LOOP_SERVICE_UNIT}
hashed timer ${CRASH_LOOP_TIMER_UNIT}
if [ -f ${CRASH_LOOP_SCRIPT} ] && [ ! -L ${CRASH_LOOP_SCRIPT} ]; then
  sed -n '2s/^# opscrew-crash-loop version \\([0-9][0-9]*\\)$/version \\1/p' ${CRASH_LOOP_SCRIPT}
fi
apps=''
for d in /etc/systemd/system/opscrew-crash-loop@*.service.d; do
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  a=\${d#/etc/systemd/system/opscrew-crash-loop@}
  a=\${a%.service.d}
  app_name "$a" || continue
  case " $apps " in *" $a "*) ;; *) apps="$apps $a" ;; esac
done
if [ -d ${APPS_DIR} ] && [ ! -L ${APPS_DIR} ]; then
  for d in ${APPS_DIR}/*; do
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    a=\${d##*/}
    app_name "$a" || continue
    c="$d/.controllers"
    if [ -d "$c" ] && [ ! -L "$c" ]; then
      if [ -f "$c/crash-loop.json" ] || [ -f "$c/paused" ] || [ -f "$c/crash-loop.state.json" ]; then
        case " $apps " in *" $a "*) ;; *) apps="$apps $a" ;; esac
      fi
    fi
  done
fi
for a in $apps; do
  echo "app $a"
  hashed "dropin $a" "/etc/systemd/system/opscrew-crash-loop@$a.service.d/recipe.conf"
  hashed "timerdropin $a" "/etc/systemd/system/opscrew-crash-loop@$a.timer.d/interval.conf"
  hashed "recipe $a" "${APPS_DIR}/$a/.controllers/crash-loop.json"
  en=$(systemctl is-enabled "opscrew-crash-loop@$a.timer") || true
  ac=$(systemctl is-active "opscrew-crash-loop@$a.timer") || true
  echo "unit $a \${en:--} \${ac:--}"
  if [ -f "${APPS_DIR}/$a/.controllers/paused" ] && [ ! -L "${APPS_DIR}/$a/.controllers/paused" ]; then
    echo "paused $a yes"
  else
    echo "paused $a no"
  fi
  if [ -f "${APPS_DIR}/$a/.controllers/crash-loop.state.json" ] && [ ! -L "${APPS_DIR}/$a/.controllers/crash-loop.state.json" ]; then
    if grep -qE '"disarmed"[[:space:]]*:[[:space:]]*true|"armed"[[:space:]]*:[[:space:]]*false' "${APPS_DIR}/$a/.controllers/crash-loop.state.json" 2>/dev/null; then
      echo "disarmed $a yes"
    else
      echo "disarmed $a no"
    fi
  else
    echo "disarmed $a no"
  fi
done`;

/** Parses {@link CRASH_LOOP_INSPECT_SNIPPET}'s output into validated {@link CrashLoopFacts}. */
export function parseCrashLoopFacts(text: string): CrashLoopFacts {
  const hashed = (rest: string[]) =>
    rest.length === 3 && /^[0-7]{3,4}$/.test(rest[0] ?? "") && /^[0-9a-f]{64}$/.test(rest[2] ?? "")
      ? { mode: rest[0] ?? "", owner: rest[1] ?? "", sha256: rest[2] ?? "" }
      : null;
  const files: Record<string, { mode: string; owner: string; sha256: string } | null> = {};
  let version: number | null = null;
  const byApp = new Map<
    string,
    {
      dropIn: { mode: string; owner: string; sha256: string } | null;
      timerDropIn: { mode: string; owner: string; sha256: string } | null;
      recipe: { mode: string; owner: string; sha256: string } | null;
      timer: { enabled: boolean; active: boolean };
      paused: boolean;
      disarmed: boolean;
    }
  >();
  const ensure = (app: string) => {
    let found = byApp.get(app);
    if (found === undefined) {
      found = {
        dropIn: null,
        timerDropIn: null,
        recipe: null,
        timer: { enabled: false, active: false },
        paused: false,
        disarmed: false,
      };
      byApp.set(app, found);
    }
    return found;
  };
  for (const line of text.split("\n")) {
    const [kind = "", ...rest] = line.trim().split(/\s+/);
    if (kind === "script" || kind === "bundle" || kind === "service" || kind === "timer") {
      files[kind] = hashed(rest);
    } else if (kind === "version" && /^[1-9]\d{0,5}$/.test(rest[0] ?? "")) {
      version = Number(rest[0]);
    } else if (kind === "app" && AppNameSchema.safeParse(rest[0]).success) {
      ensure(rest[0] as string);
    } else if (AppNameSchema.safeParse(rest[0]).success) {
      const [app = "", ...values] = rest;
      if (kind === "dropin") ensure(app).dropIn = hashed(values);
      else if (kind === "timerdropin") ensure(app).timerDropIn = hashed(values);
      else if (kind === "recipe") ensure(app).recipe = hashed(values);
      else if (kind === "unit") {
        ensure(app).timer = { enabled: values[0] === "enabled", active: values[1] === "active" };
      } else if (kind === "paused") ensure(app).paused = values[0] === "yes";
      else if (kind === "disarmed") ensure(app).disarmed = values[0] === "yes";
    }
  }
  return CrashLoopFactsSchema.parse({
    version,
    script: files.script ?? null,
    bundle: files.bundle ?? null,
    service: files.service ?? null,
    timer: files.timer ?? null,
    instances: [...byApp]
      .map(([app, data]) => ({ app, ...data }))
      .sort((a, b) => a.app.localeCompare(b.app)),
  });
}

/** Standalone read-only inspection of the crash-loop controller state on a server. */
export async function inspectCrashLoop(
  remote: RemoteExec,
  privilege: HostPrivilege = "root",
  rootImage?: string,
): Promise<CrashLoopFacts> {
  const script = buildScript("crash-loop.inspect", {}, CRASH_LOOP_INSPECT_SNIPPET, {
    tolerant: true,
  });
  const res = await readAsRoot(
    remote,
    privilege,
    rootImage,
    script,
    "OpsCrew could not inspect the crash-loop controller on the server.",
  );
  return parseCrashLoopFacts(res.stdout);
}

/** Validated `crash-loop` install step parameters (all bound into `hostPlanHash`). */
export const CrashLoopInstallParamsSchema = z.strictObject({
  app: AppNameSchema,
  environment: z.string().min(1),
  server: ServerNameSchema,
  restartThreshold: z.number().int().min(2).max(20),
  observationWindowSeconds: z.number().int().min(60).max(3600),
  previousReleaseSource: z.literal("recorded-digest"),
  timerIntervalSec: z.number().int().min(10).max(300),
  healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional(),
  scriptVersion: z.union([
    z.literal(CRASH_LOOP_SCRIPT_VERSION),
    z.literal(CRASH_LOOP_MULTI_SCRIPT_VERSION),
  ]),
  scriptSha256: Sha256Schema,
  bundleVersion: z.literal(CONTROLLER_DECISION_VERSION),
  bundleSha256: Sha256Schema,
  serviceSha256: Sha256Schema,
  timerSha256: Sha256Schema,
  recipeSha256: Sha256Schema,
  nodeImage: z.string().regex(PINNED_IMAGE_RE, {
    message: "must be a pinned image digest (<repo>@sha256:<64 hex>)",
  }),
  /** Feature 115 multi-server params (all omitted on single-server apps, SC-11504). */
  copyKeySha256: Sha256Schema.optional(),
  copiesJson: z.string().min(2).optional(),
  loadBalancerKind: z.enum(["edge", "provider"]).optional(),
  drainSeconds: z.number().int().min(0).max(3600).optional(),
  healthCheckIntervalSeconds: z.number().int().min(5).max(300).optional(),
  healthCheckRetries: z.number().int().min(1).max(10).optional(),
  healthCheckPath: z.string().startsWith("/").optional(),
  primaryHost: z.string().min(1).optional(),
  copyProxyPort: z.number().int().min(1).max(65535).optional(),
  knownHostsSha256: Sha256Schema.optional(),
  knownHostsB64: z.string().optional(),
});

/** Validated `crash-loop` removal step parameters. */
export const CrashLoopRemoveParamsSchema = z.strictObject({
  remove: z.literal(true),
  apps: z.string(),
  shared: z.boolean(),
});

/** Validated `crash-loop` re-arm step parameters (`opscrew rollback --resume`, ADR 0042 D7). */
export const CrashLoopRearmParamsSchema = z.strictObject({
  rearm: z.literal(true),
  app: AppNameSchema,
});

function rootOwned(file: { mode: string; owner: string } | null | undefined, mode: string) {
  return file?.mode === mode && file.owner === "root";
}

function sharedInPlace(facts: CrashLoopFacts | undefined, multiServer = false): boolean {
  if (facts === undefined || facts.version === null) return false;
  const expectedVer = multiServer ? CRASH_LOOP_MULTI_SCRIPT_VERSION : CRASH_LOOP_SCRIPT_VERSION;
  const hashes = crashLoopFileHashes({ multiServer });
  return (
    facts.version === expectedVer &&
    facts.script?.sha256 === hashes.script &&
    facts.bundle?.sha256 === hashes.bundle &&
    facts.service?.sha256 === hashes.service &&
    facts.timer?.sha256 === hashes.timer &&
    rootOwned(facts.script, "755") &&
    rootOwned(facts.bundle, "644") &&
    rootOwned(facts.service, "644") &&
    rootOwned(facts.timer, "644")
  );
}

/** Builds pinned `known_hosts` text for multi-server copy servers (when host keys are provided). */
function crashLoopKnownHostsText(desired: DesiredCrashLoop): string | undefined {
  const lines = (desired.copies ?? [])
    .map((c) => c.hostKey?.trim())
    .filter((line): line is string => line !== undefined && line.length > 0);
  if (lines.length === 0) return undefined;
  return `${[...new Set(lines)].sort().join("\n")}\n`;
}

function setupReason(app: string, desired: DesiredCrashLoop, recipeSha256: string): string {
  const interval = desired.timerIntervalSec;
  const multi = isMultiServerCrashLoop(desired);
  const ver = multi ? CRASH_LOOP_MULTI_SCRIPT_VERSION : CRASH_LOOP_SCRIPT_VERSION;
  const copyNames = (desired.copies ?? []).map((c) => c.name);
  const serversNote = multi
    ? ` across servers "${desired.server}", ${copyNames.join(", ")} (load balancer: ${desired.loadBalancerKind ?? "edge"})`
    : ` on server "${desired.server}"`;
  return [
    `Installs ${CRASH_LOOP_SCRIPT} (v${ver}), ${CONTROLLER_DECISION_BUNDLE} (v${CONTROLLER_DECISION_VERSION}), template units ${CRASH_LOOP_SERVICE_UNIT} and ${CRASH_LOOP_TIMER_UNIT}, root-owned drop-ins under ${crashLoopServiceDropInDir(app)} and ${crashLoopTimerDropInDir(app)}, and ${crashLoopRecipePath(app)} (SHA-256 ${recipeSha256.slice(0, 12)}).`,
    `Bounds${serversNote}: environment "${desired.environment}", restartThreshold ${desired.restartThreshold}, observationWindowSeconds ${desired.observationWindowSeconds}s, previousReleaseSource "${desired.previousReleaseSource}", timer interval ${interval}s.`,
    `Enables ${crashLoopTimer(app)} as ${CRASH_LOOP_USER}.`,
    crashLoopCredentialDisclosure(copyNames),
  ].join(" ");
}

function removalStep(apps: readonly string[], shared: boolean, scope: HostStep["scope"]): HostStep {
  const sorted = [...new Set(apps)].sort();
  const whose =
    sorted.length === 1
      ? `the crash-loop controller of "${sorted[0]}"`
      : "the crash-loop controllers";
  return {
    id: "crash-loop",
    title: `Remove ${whose}${shared ? " and the controller's shared script, bundle and units" : ""}`,
    state: "change",
    scope,
    reason: `${sorted.length > 0 ? `Stops and disables ${sorted.map(crashLoopTimer).join(", ")} and removes ${sorted.length === 1 ? "its" : "each one's"} drop-in, recipe, and state (keeping actions.log and any deploy pause marker). ` : ""}${shared ? `No other app's crash-loop controller is left, so ${CRASH_LOOP_SCRIPT}, ${CONTROLLER_DECISION_BUNDLE} and its template units go too.` : "Other apps' crash-loop controllers stay."}`,
    params: { remove: true, apps: sorted.join(" "), shared },
  };
}

/**
 * Builds the `crash-loop` {@link HostStep} for {@link planHost} or {@link planCrashLoop}.
 * Returns `undefined` when `desired` is absent and the app has no installed controller.
 */
export function crashLoopStep(
  facts: CrashLoopFacts | undefined,
  app: string,
  desired: DesiredCrashLoop | undefined,
): HostStep | undefined {
  AppNameSchema.parse(app);
  const instances = facts?.instances ?? [];
  const own = instances.find((item) => item.app === app);
  const hasInstalled =
    own !== undefined &&
    (own.dropIn !== null || own.recipe !== null || own.timer.enabled || own.timer.active);
  const others = instances
    .filter(
      (item) =>
        item.app !== app && (item.dropIn !== null || item.recipe !== null || item.timer.enabled),
    )
    .map((item) => item.app);

  if (desired === undefined) {
    if (!hasInstalled) return undefined;
    return removalStep([app], others.length === 0, "app");
  }

  const parsedDesired = DesiredCrashLoopSchema.safeParse(desired);
  if (!parsedDesired.success) {
    const issue = parsedDesired.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid crash-loop controller configuration (${issue?.path.join(".") || "crashLoop"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const d = parsedDesired.data;
  const multi = isMultiServerCrashLoop(d);
  const scriptVersion = multi ? CRASH_LOOP_MULTI_SCRIPT_VERSION : CRASH_LOOP_SCRIPT_VERSION;
  const hashes = crashLoopFileHashes({ multiServer: multi });
  const recipeText = crashLoopRecipeText(app, d);
  const recipeSha256 = sha256Hex(recipeText);
  const dropInSha = sha256Hex(
    crashLoopServiceDropInText({
      app,
      recipeSha256,
      bundleSha256: hashes.bundle,
      nodeImage: d.nodeImage,
      healthTimeoutSeconds: d.healthTimeoutSeconds,
      ...(multi ? { copyKeySha256: d.copyKeySha256, copyCount: d.copies?.length ?? 0 } : {}),
    }),
  );
  const timerDropInSha = sha256Hex(crashLoopTimerDropInText(app, d.timerIntervalSec));
  const kh = multi ? crashLoopKnownHostsText(d) : undefined;
  const khSha = kh === undefined ? undefined : sha256Hex(kh);

  const params: HostStep["params"] = {
    app,
    environment: d.environment,
    server: d.server,
    restartThreshold: d.restartThreshold,
    observationWindowSeconds: d.observationWindowSeconds,
    previousReleaseSource: d.previousReleaseSource,
    timerIntervalSec: d.timerIntervalSec,
    ...(d.healthTimeoutSeconds === undefined
      ? {}
      : { healthTimeoutSeconds: d.healthTimeoutSeconds }),
    scriptVersion,
    scriptSha256: hashes.script,
    bundleVersion: CONTROLLER_DECISION_VERSION,
    bundleSha256: hashes.bundle,
    serviceSha256: hashes.service,
    timerSha256: hashes.timer,
    recipeSha256,
    nodeImage: d.nodeImage,
    ...(multi
      ? {
          copyKeySha256: d.copyKeySha256,
          copiesJson: JSON.stringify(
            (d.copies ?? []).map((c) => ({
              name: c.name,
              address: c.address,
              sshPort: c.sshPort,
              role: c.role,
            })),
          ),
          loadBalancerKind: d.loadBalancerKind ?? "edge",
          ...(d.drainSeconds === undefined ? {} : { drainSeconds: d.drainSeconds }),
          ...(d.healthCheckIntervalSeconds === undefined
            ? {}
            : { healthCheckIntervalSeconds: d.healthCheckIntervalSeconds }),
          ...(d.healthCheckRetries === undefined
            ? {}
            : { healthCheckRetries: d.healthCheckRetries }),
          ...(d.healthCheckPath === undefined ? {} : { healthCheckPath: d.healthCheckPath }),
          ...(d.primaryHost === undefined ? {} : { primaryHost: d.primaryHost }),
          ...(d.copyProxyPort === undefined ? {} : { copyProxyPort: d.copyProxyPort }),
          ...(kh !== undefined && khSha !== undefined
            ? {
                knownHostsSha256: khSha,
                knownHostsB64: Buffer.from(kh, "utf8").toString("base64"),
              }
            : {}),
        }
      : {}),
  };

  const title = `Crash-loop auto-rollback controller for "${app}" (${d.environment}, ${d.restartThreshold} restarts within ${d.observationWindowSeconds}s, every ${d.timerIntervalSec}s)`;
  if (
    facts !== undefined &&
    facts.version !== null &&
    facts.version > CRASH_LOOP_MULTI_SCRIPT_VERSION
  ) {
    return {
      id: "crash-loop",
      title,
      state: "blocked",
      scope: "app",
      reason: `The server already runs crash-loop controller v${facts.version}, which is newer than this OpsCrew CLI (v${CRASH_LOOP_MULTI_SCRIPT_VERSION}). Upgrade OpsCrew before updating the controller so the unit hashes match the installed bundle.`,
      params,
    };
  }
  const inPlace =
    sharedInPlace(facts, multi) &&
    own !== undefined &&
    rootOwned(own.dropIn, "644") &&
    own.dropIn?.sha256 === dropInSha &&
    rootOwned(own.timerDropIn, "644") &&
    own.timerDropIn?.sha256 === timerDropInSha &&
    rootOwned(own.recipe, "644") &&
    own.recipe?.sha256 === recipeSha256 &&
    own.timer.enabled &&
    own.timer.active &&
    kh === undefined;

  return {
    id: "crash-loop",
    title,
    state: inPlace ? "in-place" : "change",
    scope: "app",
    reason: inPlace
      ? "Already running with the approved recipe."
      : setupReason(app, d, recipeSha256),
    params,
  };
}

/** Teardown step removing the app's crash-loop controller (keeping `actions.log`). */
export function crashLoopTeardownStep(facts: HostFacts, app: string): HostStep | undefined {
  return crashLoopStep(facts.crashLoop, app, undefined);
}

/** Undo step removing any remaining crash-loop controller instances and shared files. */
export function crashLoopUndoStep(facts: HostFacts): HostStep | undefined {
  const cf = facts.crashLoop;
  if (cf === undefined) return undefined;
  const apps = cf.instances
    .filter(
      (item) =>
        item.dropIn !== null || item.recipe !== null || item.timer.enabled || item.timer.active,
    )
    .map((item) => item.app);
  const sharedLeft =
    cf.script !== null || cf.bundle !== null || cf.service !== null || cf.timer !== null;
  if (apps.length === 0 && !sharedLeft) return undefined;
  return removalStep(apps, true, "shared");
}

export type PlanCrashLoopOptions =
  | {
      app: string;
      desired: DesiredCrashLoop;
      facts?: CrashLoopFacts | undefined;
    }
  | {
      app: string;
      remove: true;
      facts?: CrashLoopFacts | undefined;
    };

/**
 * Standalone deterministic, hash-bindable {@link HostPlan} to install, update, or remove the
 * crash-loop rollback controller on a server (used on cloud VPS targets and direct updates).
 */
export function planCrashLoop(options: PlanCrashLoopOptions): HostPlan {
  AppNameSchema.parse(options.app);
  if ("remove" in options) {
    const existing = crashLoopStep(options.facts, options.app, undefined);
    const step: HostStep = existing ?? {
      id: "crash-loop",
      title: `Remove the crash-loop controller of "${options.app}"`,
      state: "in-place",
      scope: "app",
      reason: "Already absent.",
      params: { remove: true, apps: options.app, shared: true },
    };
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: options.app,
      findings: [],
      steps: [step],
    };
  }
  const step = crashLoopStep(options.facts, options.app, options.desired);
  if (step === undefined) {
    throw new OpsCrewError("INTERNAL", "Failed to build crash-loop host step.");
  }
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
    steps: [step],
  };
}

/**
 * Standalone hash-bindable {@link HostPlan} to clear `.controllers/paused` and re-arm the
 * crash-loop controller (`disarmed: false`, keeping `rolledBackReleases` and `actions.log`, where a
 * `resumed` line closes the open alert)
 * during `opscrew rollback --resume` (ADR 0042 D7).
 */
export function planCrashLoopRearm(options: {
  app: string;
  facts?: CrashLoopFacts | undefined;
}): HostPlan {
  AppNameSchema.parse(options.app);
  const own = options.facts?.instances.find((item) => item.app === options.app);
  const needsChange = own === undefined ? true : own.paused || own.disarmed;
  const step: HostStep = {
    id: "crash-loop",
    title: `Clear deploy pause marker and re-arm crash-loop controller for "${options.app}"`,
    state: needsChange ? "change" : "in-place",
    scope: "app",
    reason: needsChange
      ? `Removes ${crashLoopControllersDir(options.app)}/paused and sets disarmed=false in crash-loop.state.json (preserving rolledBackReleases), and adds a \`resumed\` line to actions.log, which closes the controller's open alert. No recipe bound changes.`
      : "Deploy pause marker is absent and crash-loop controller is already armed.",
    params: { rearm: true, app: options.app },
  };
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
    steps: [step],
  };
}

const FAIL_FN = 'fail() { echo "$1" >&2; exit "${2:-1}"; }\n';

/** Fixed check, apply, and verify root shell scripts for the `crash-loop` host step. */
export function crashLoopStepScripts(step: HostStep): StepScripts {
  // 1. Re-arm mode (`opscrew rollback --resume`, ADR 0042 D7).
  if (step.params.rearm === true) {
    const parsed = CrashLoopRearmParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "crash-loop" re-arm step is invalid.',
      );
    }
    const app = parsed.data.app;
    const ctrlDir = crashLoopControllersDir(app);
    const scriptParams = {
      APP: app,
      APP_DIR: `${APPS_DIR}/${app}`,
      CTRL_DIR: ctrlDir,
      PAUSED_FILE: `${ctrlDir}/paused`,
      STATE_FILE: `${ctrlDir}/crash-loop.state.json`,
      ALERTED_FILE: `${ctrlDir}/crash-loop.alerted`,
      ACTIONS_LOG: `${ctrlDir}/actions.log`,
    };
    return {
      check: buildScript(
        "crash-loop.rearm.check",
        scriptParams,
        `needs=no
if [ -e "$PAUSED_FILE" ] || [ -L "$PAUSED_FILE" ]; then needs=yes; fi
if [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ]; then
  if grep -qE '"disarmed"[[:space:]]*:[[:space:]]*true|"armed"[[:space:]]*:[[:space:]]*false' "$STATE_FILE" 2>/dev/null; then needs=yes; fi
fi
if [ "$needs" = no ]; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript(
        "crash-loop.rearm.apply",
        scriptParams,
        `${FAIL_FN}[ ! -L "$APP_DIR" ] || fail "$APP_DIR must not be a symlink."
[ ! -L "$CTRL_DIR" ] || fail "$CTRL_DIR must not be a symlink."
if [ -d "$APP_DIR" ]; then
  exec 9>"$APP_DIR/.start.lock"
  flock -w 60 9 || fail "Could not acquire $APP_DIR/.start.lock to re-arm crash-loop controller."
fi
rm -f "$PAUSED_FILE" "$ALERTED_FILE"
# The newest line says whether an alert is open: this one closes it.
if [ -f "$ACTIONS_LOG" ] && [ ! -L "$ACTIONS_LOG" ]; then
  newest=$(tail -n 200 "$ACTIONS_LOG" | grep '"controller":"crash-loop"' | tail -n 1) || newest=''
  recipe=$(printf '%s\\n' "$newest" | sed -n 's/^.*"recipeHash":"\\([0-9a-f]*\\)".*$/\\1/p')
  if [ -n "$recipe" ]; then
    printf '{"time":"%s","controller":"crash-loop","recipeHash":"%s","action":"resumed","reason":"The owner resumed deploys and re-armed the controller.","alertOwner":false,"holder":"rollback-resume"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$recipe" >> "$ACTIONS_LOG"
  fi
fi
if [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ]; then
  rolled=$(awk '{ buf = buf " " $0 } END { if (match(buf, /"rolledBackReleases"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\[[^\\]]*\\]/)) { m = substr(buf, RSTART, RLENGTH); sub(/^"rolledBackReleases"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m); gsub(/[ \\t\\r\\n]/, "", m); print m } }' "$STATE_FILE")
  [ -n "$rolled" ] || rolled='[]'
  tmp=$(mktemp "$CTRL_DIR/.state.XXXXXX")
  printf '{"armed":true,"disarmed":false,"rolledBackReleases":%s}\\n' "$rolled" > "$tmp"
  chown ${CRASH_LOOP_USER}:${CRASH_LOOP_USER} "$tmp" 2>/dev/null || true
  chmod 0640 "$tmp"
  mv -f "$tmp" "$STATE_FILE"
fi`,
      ),
      verify: buildScript(
        "crash-loop.rearm.verify",
        scriptParams,
        `${FAIL_FN}[ ! -e "$PAUSED_FILE" ] && [ ! -L "$PAUSED_FILE" ] || fail "Pause marker $PAUSED_FILE still exists." 5
if [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ]; then
  if grep -qE '"disarmed"[[:space:]]*:[[:space:]]*true|"armed"[[:space:]]*:[[:space:]]*false' "$STATE_FILE" 2>/dev/null; then
    fail "Crash-loop controller state $STATE_FILE is still disarmed." 5
  fi
fi`,
      ),
      doing: `re-arming crash-loop controller for ${app}`,
      timeoutMs: 90_000,
    };
  }

  // 2. Removal mode (keeps `actions.log` and any `.controllers/paused` deploy pause per ADR 0042 D10).
  if (step.params.remove === true) {
    const parsed = CrashLoopRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "crash-loop" removal step is invalid.',
      );
    }
    const apps = parsed.data.apps.split(" ").filter((item) => item !== "");
    for (const a of apps) AppNameSchema.parse(a);
    const scriptParams = {
      APPS: apps.join(" "),
      SHARED: parsed.data.shared ? "yes" : "no",
      APPS_DIR,
      SCRIPT: CRASH_LOOP_SCRIPT,
      BUNDLE: CONTROLLER_DECISION_BUNDLE,
      SERVICE_UNIT: CRASH_LOOP_SERVICE_UNIT,
      TIMER_UNIT: CRASH_LOOP_TIMER_UNIT,
    };
    return {
      check: buildScript(
        "crash-loop.remove.check",
        scriptParams,
        `left=no
for a in $APPS; do
  if [ -d "/etc/systemd/system/opscrew-crash-loop@$a.service.d" ] || [ -d "/etc/systemd/system/opscrew-crash-loop@$a.timer.d" ] || [ -e "$APPS_DIR/$a/.controllers/crash-loop.json" ] || [ -e "$APPS_DIR/$a/.controllers/crash-loop.state.json" ] || [ -e "$APPS_DIR/$a/.controllers/crash-loop.alerted" ] || [ -e "$APPS_DIR/$a/.controllers/crash-loop.known_hosts" ] || [ -e "$APPS_DIR/$a/.controllers/${controllerRunFile("crash-loop")}" ]; then left=yes; fi
  if systemctl is-enabled --quiet "opscrew-crash-loop@$a.timer" 2>/dev/null || systemctl is-active --quiet "opscrew-crash-loop@$a.timer" 2>/dev/null; then left=yes; fi
done
if [ "$SHARED" = yes ]; then
  for f in "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"; do
    if [ -e "$f" ] || [ -L "$f" ]; then left=yes; fi
  done
  if [ ! -e "/usr/local/lib/opscrew/autoscale.sh" ] && { [ -e "$BUNDLE" ] || [ -L "$BUNDLE" ]; }; then left=yes; fi
fi
if [ "$left" = no ]; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript(
        "crash-loop.remove.apply",
        scriptParams,
        `# No later run closes the open alert. While deploys are paused, \`rollback --resume\` still does.
close_alert() { # the app's .controllers
  if [ -L "$1" ] || [ -e "$1/paused" ] || [ -L "$1/paused" ] || [ ! -f "$1/actions.log" ] || [ -L "$1/actions.log" ]; then return 0; fi
  newest=$(tail -n 200 "$1/actions.log" | grep '"controller":"crash-loop"' | tail -n 1) || newest=''
  case "$newest" in *'"alertOwner":true'*) ;; *) return 0 ;; esac
  recipe=$(printf '%s\\n' "$newest" | sed -n 's/^.*"recipeHash":"\\([0-9a-f]*\\)".*$/\\1/p')
  printf '{"time":"%s","controller":"crash-loop","recipeHash":"%s","action":"resolved","reason":"The approved plan removed the controller.","alertOwner":false,"holder":"host-plan"}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$recipe" >> "$1/actions.log"
}
for a in $APPS; do
  systemctl disable --now --quiet "opscrew-crash-loop@$a.timer" 2>/dev/null || true
  systemctl stop "opscrew-crash-loop@$a.service" 2>/dev/null || true
  close_alert "$APPS_DIR/$a/.controllers"
  rm -rf "/etc/systemd/system/opscrew-crash-loop@$a.service.d" "/etc/systemd/system/opscrew-crash-loop@$a.timer.d"
  if [ -d "$APPS_DIR/$a/.controllers" ] && [ ! -L "$APPS_DIR/$a/.controllers" ]; then
    rm -f "$APPS_DIR/$a/.controllers/crash-loop.json" "$APPS_DIR/$a/.controllers/crash-loop.state.json" "$APPS_DIR/$a/.controllers/crash-loop.alerted" "$APPS_DIR/$a/.controllers/crash-loop.known_hosts" "$APPS_DIR/$a/.controllers/${controllerRunFile("crash-loop")}"
  fi
done
if [ "$SHARED" = yes ]; then
  rm -f "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"
  if [ ! -e "/usr/local/lib/opscrew/autoscale.sh" ]; then
    rm -f "$BUNDLE"
  fi
fi
systemctl daemon-reload 2>/dev/null || true`,
      ),
      verify: buildScript(
        "crash-loop.remove.verify",
        scriptParams,
        `${FAIL_FN}for a in $APPS; do
  [ ! -e "/etc/systemd/system/opscrew-crash-loop@$a.service.d" ] || fail "Crash-loop drop-in for $a still exists." 5
  [ ! -e "$APPS_DIR/$a/.controllers/crash-loop.json" ] || fail "Crash-loop recipe for $a still exists." 5
  if systemctl is-active --quiet "opscrew-crash-loop@$a.timer" 2>/dev/null; then
    fail "opscrew-crash-loop@$a.timer is still active." 5
  fi
done
if [ "$SHARED" = yes ]; then
  for f in "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"; do
    [ ! -e "$f" ] || fail "Shared crash-loop file $f still exists." 5
  done
  if [ ! -e "/usr/local/lib/opscrew/autoscale.sh" ] && [ -e "$BUNDLE" ]; then
    fail "Shared controller bundle $BUNDLE still exists." 5
  fi
fi`,
      ),
      doing: "removing the crash-loop rollback controller",
      timeoutMs: 60_000,
    };
  }

  // 3. Install / update mode.
  const parsed = CrashLoopInstallParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "crash-loop" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const p = parsed.data;
  const multi = p.scriptVersion === CRASH_LOOP_MULTI_SCRIPT_VERSION || p.copiesJson !== undefined;
  const expectedVersion = multi ? CRASH_LOOP_MULTI_SCRIPT_VERSION : CRASH_LOOP_SCRIPT_VERSION;
  const scriptText = renderCrashLoopScript({ multiServer: multi });
  const hashes = crashLoopFileHashes({ multiServer: multi });
  if (
    p.scriptVersion !== expectedVersion ||
    p.scriptSha256 !== hashes.script ||
    p.bundleSha256 !== hashes.bundle ||
    p.serviceSha256 !== hashes.service ||
    p.timerSha256 !== hashes.timer
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The host plan's crash-loop script, bundle, or unit SHA-256 does not match this OpsCrew version; re-plan before applying.",
    );
  }
  const copies =
    p.copiesJson === undefined
      ? undefined
      : (JSON.parse(p.copiesJson) as DesiredCrashLoop["copies"]);
  const recipeText = crashLoopRecipeText(p.app, {
    environment: p.environment,
    server: p.server,
    restartThreshold: p.restartThreshold,
    observationWindowSeconds: p.observationWindowSeconds,
    previousReleaseSource: p.previousReleaseSource,
    timerIntervalSec: p.timerIntervalSec,
    healthTimeoutSeconds: p.healthTimeoutSeconds,
    nodeImage: p.nodeImage,
    ...(copies === undefined ? {} : { copies }),
    ...(p.copyKeySha256 === undefined ? {} : { copyKeySha256: p.copyKeySha256 }),
    ...(p.loadBalancerKind === undefined ? {} : { loadBalancerKind: p.loadBalancerKind }),
    ...(p.drainSeconds === undefined ? {} : { drainSeconds: p.drainSeconds }),
    ...(p.healthCheckIntervalSeconds === undefined
      ? {}
      : { healthCheckIntervalSeconds: p.healthCheckIntervalSeconds }),
    ...(p.healthCheckRetries === undefined ? {} : { healthCheckRetries: p.healthCheckRetries }),
    ...(p.healthCheckPath === undefined ? {} : { healthCheckPath: p.healthCheckPath }),
    ...(p.primaryHost === undefined ? {} : { primaryHost: p.primaryHost }),
    ...(p.copyProxyPort === undefined ? {} : { copyProxyPort: p.copyProxyPort }),
  });
  if (sha256Hex(recipeText) !== p.recipeSha256) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The host plan's crash-loop recipe SHA-256 does not match its policy bounds.",
    );
  }
  const dropInText = crashLoopServiceDropInText({
    app: p.app,
    recipeSha256: p.recipeSha256,
    bundleSha256: p.bundleSha256,
    nodeImage: p.nodeImage,
    healthTimeoutSeconds: p.healthTimeoutSeconds,
    ...(multi ? { copyKeySha256: p.copyKeySha256, copyCount: copies?.length ?? 0 } : {}),
  });
  const timerDropInText = crashLoopTimerDropInText(p.app, p.timerIntervalSec);
  const dropInSha = sha256Hex(dropInText);
  const timerDropInSha = sha256Hex(timerDropInText);
  const hasKnownHosts = p.knownHostsB64 !== undefined && p.knownHostsSha256 !== undefined;

  const scriptParams = {
    APP: p.app,
    LIB_DIR: "/usr/local/lib/opscrew",
    SCRIPT: CRASH_LOOP_SCRIPT,
    BUNDLE: CONTROLLER_DECISION_BUNDLE,
    SERVICE_UNIT: CRASH_LOOP_SERVICE_UNIT,
    TIMER_UNIT: CRASH_LOOP_TIMER_UNIT,
    DROPIN_DIR: crashLoopServiceDropInDir(p.app),
    DROPIN_FILE: crashLoopServiceDropInPath(p.app),
    TIMER_DROPIN_DIR: crashLoopTimerDropInDir(p.app),
    TIMER_DROPIN_FILE: crashLoopTimerDropInPath(p.app),
    APP_DIR: `${APPS_DIR}/${p.app}`,
    CTRL_DIR: crashLoopControllersDir(p.app),
    RECIPE_FILE: crashLoopRecipePath(p.app),
    KNOWN_HOSTS_FILE: `${APPS_DIR}/${p.app}/${CRASH_LOOP_KNOWN_HOSTS_REL}`,
    HAS_KNOWN_HOSTS: hasKnownHosts ? "yes" : "no",
    KNOWN_HOSTS_SHA: p.knownHostsSha256 ?? "",
    RUN_FILE: `${crashLoopControllersDir(p.app)}/${controllerRunFile("crash-loop")}`,
    TIMER_NAME: crashLoopTimer(p.app),
    NODE_IMAGE: p.nodeImage,
    VERSION: expectedVersion,
    MAX_VERSION: CRASH_LOOP_MULTI_SCRIPT_VERSION,
    SCRIPT_SHA: hashes.script,
    BUNDLE_SHA: hashes.bundle,
    SERVICE_SHA: hashes.service,
    TIMER_SHA: hashes.timer,
    DROPIN_SHA: dropInSha,
    TIMER_DROPIN_SHA: timerDropInSha,
    RECIPE_SHA: p.recipeSha256,
  };

  const payload = [
    Buffer.from(scriptText, "utf8").toString("base64"),
    Buffer.from(CONTROLLER_DECISION_SCRIPT, "utf8").toString("base64"),
    Buffer.from(CRASH_LOOP_SERVICE_TEXT, "utf8").toString("base64"),
    Buffer.from(CRASH_LOOP_TIMER_TEXT, "utf8").toString("base64"),
    Buffer.from(dropInText, "utf8").toString("base64"),
    Buffer.from(timerDropInText, "utf8").toString("base64"),
    Buffer.from(recipeText, "utf8").toString("base64"),
    ...(hasKnownHosts ? [p.knownHostsB64 as string] : []),
    "",
  ].join("\n");

  return {
    payload,
    check: buildScript(
      "crash-loop.install.check",
      scriptParams,
      `${FAIL_FN}match_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  [ "$(stat -c '%a %U' "$1" 2>/dev/null)" = "$2 root" ] || return 1
  [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$3" ]
}
cur_ver=''
if [ -f "$SCRIPT" ] && [ ! -L "$SCRIPT" ]; then
  cur_ver=$(sed -n '2s/^# opscrew-crash-loop version \\([0-9][0-9]*\\)$/\\1/p' "$SCRIPT")
fi
if [ -n "$cur_ver" ] && [ "$cur_ver" -gt "$MAX_VERSION" ]; then
  fail "Server has newer crash-loop controller v$cur_ver than this OpsCrew CLI (v$MAX_VERSION); upgrade OpsCrew first."
fi
kh_ok=yes
if [ "$HAS_KNOWN_HOSTS" = yes ]; then
  if ! match_file "$KNOWN_HOSTS_FILE" 644 "$KNOWN_HOSTS_SHA"; then kh_ok=no; fi
elif [ -e "$KNOWN_HOSTS_FILE" ] || [ -L "$KNOWN_HOSTS_FILE" ]; then
  kh_ok=no
fi
if [ "$kh_ok" = yes ] && match_file "$SCRIPT" 755 "$SCRIPT_SHA" && match_file "$BUNDLE" 644 "$BUNDLE_SHA" && match_file "$SERVICE_UNIT" 644 "$SERVICE_SHA" && match_file "$TIMER_UNIT" 644 "$TIMER_SHA" && match_file "$DROPIN_FILE" 644 "$DROPIN_SHA" && match_file "$TIMER_DROPIN_FILE" 644 "$TIMER_DROPIN_SHA" && match_file "$RECIPE_FILE" 644 "$RECIPE_SHA" && docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 && systemctl is-enabled --quiet "$TIMER_NAME" 2>/dev/null && systemctl is-active --quiet "$TIMER_NAME" 2>/dev/null; then
  echo state=in-place
  exit 0
fi
echo state=change`,
    ),
    apply: buildScript(
      "crash-loop.install.apply",
      scriptParams,
      `${FAIL_FN}IFS= read -r SCRIPT_B64
IFS= read -r BUNDLE_B64
IFS= read -r SERVICE_B64
IFS= read -r TIMER_B64
IFS= read -r DROPIN_B64
IFS= read -r TIMER_DROPIN_B64
IFS= read -r RECIPE_B64
KNOWN_HOSTS_B64=''
if [ "$HAS_KNOWN_HOSTS" = yes ]; then
  IFS= read -r KNOWN_HOSTS_B64
fi
write_b64() {
  _wb_path=$1 _wb_mode=$2 _wb_sha=$3 _wb_b64=$4
  [ ! -L "$_wb_path" ] || fail "$_wb_path must not be a symlink."
  _wb_tmp=$(mktemp "$(dirname "$_wb_path")/.opscrew.XXXXXX")
  printf '%s' "$_wb_b64" | base64 -d > "$_wb_tmp"
  chown root:root "$_wb_tmp"
  chmod "$_wb_mode" "$_wb_tmp"
  _wb_got=$(sha256sum "$_wb_tmp" | cut -d ' ' -f 1)
  if [ "$_wb_got" != "$_wb_sha" ]; then
    rm -f "$_wb_tmp"
    fail "SHA-256 mismatch writing $_wb_path ($_wb_got != $_wb_sha)."
  fi
  mv -f "$_wb_tmp" "$_wb_path"
}
[ ! -L "$LIB_DIR" ] || fail "$LIB_DIR must not be a symlink."
[ ! -L "$APP_DIR" ] || fail "$APP_DIR must not be a symlink."
[ ! -L "$CTRL_DIR" ] || fail "$CTRL_DIR must not be a symlink."
cur_ver=''
if [ -f "$SCRIPT" ] && [ ! -L "$SCRIPT" ]; then
  cur_ver=$(sed -n '2s/^# opscrew-crash-loop version \\([0-9][0-9]*\\)$/\\1/p' "$SCRIPT")
fi
if [ -n "$cur_ver" ] && [ "$cur_ver" -gt "$MAX_VERSION" ]; then
  fail "Server has newer crash-loop controller v$cur_ver than this OpsCrew CLI (v$MAX_VERSION); upgrade OpsCrew first."
fi
install -d -m 0755 -o root -g root "$LIB_DIR" "$DROPIN_DIR" "$TIMER_DROPIN_DIR"
install -d -m 0750 -o ${CRASH_LOOP_USER} -g ${CRASH_LOOP_USER} "$APP_DIR" "$CTRL_DIR"
write_b64 "$SCRIPT" 0755 "$SCRIPT_SHA" "$SCRIPT_B64"
write_b64 "$BUNDLE" 0644 "$BUNDLE_SHA" "$BUNDLE_B64"
write_b64 "$SERVICE_UNIT" 0644 "$SERVICE_SHA" "$SERVICE_B64"
write_b64 "$TIMER_UNIT" 0644 "$TIMER_SHA" "$TIMER_B64"
write_b64 "$DROPIN_FILE" 0644 "$DROPIN_SHA" "$DROPIN_B64"
write_b64 "$TIMER_DROPIN_FILE" 0644 "$TIMER_DROPIN_SHA" "$TIMER_DROPIN_B64"
write_b64 "$RECIPE_FILE" 0644 "$RECIPE_SHA" "$RECIPE_B64"
if [ "$HAS_KNOWN_HOSTS" = yes ]; then
  write_b64 "$KNOWN_HOSTS_FILE" 0644 "$KNOWN_HOSTS_SHA" "$KNOWN_HOSTS_B64"
else
  rm -f "$KNOWN_HOSTS_FILE"
fi
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || docker pull "$NODE_IMAGE"
${newRunMark(CRASH_LOOP_USER)}
systemctl daemon-reload
systemctl enable --now --quiet "$TIMER_NAME"`,
    ),
    verify: buildScript(
      "crash-loop.install.verify",
      scriptParams,
      `${FAIL_FN}verify_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || fail "Expected file $1 is missing." 5
  [ "$(stat -c '%a %U' "$1" 2>/dev/null)" = "$2 root" ] || fail "File $1 must be mode $2 owned by root." 5
  [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$3" ] || fail "File $1 SHA-256 mismatch." 5
}
verify_file "$DROPIN_FILE" 644 "$DROPIN_SHA"
verify_file "$TIMER_DROPIN_FILE" 644 "$TIMER_DROPIN_SHA"
verify_file "$RECIPE_FILE" 644 "$RECIPE_SHA"
if [ "$HAS_KNOWN_HOSTS" = yes ]; then
  verify_file "$KNOWN_HOSTS_FILE" 644 "$KNOWN_HOSTS_SHA"
else
  [ ! -e "$KNOWN_HOSTS_FILE" ] && [ ! -L "$KNOWN_HOSTS_FILE" ] || fail "Stale $KNOWN_HOSTS_FILE still exists." 5
fi
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || fail "Pinned Node image $NODE_IMAGE is not present locally." 5
systemctl is-enabled --quiet "$TIMER_NAME" || fail "$TIMER_NAME is not enabled." 5
systemctl is-active --quiet "$TIMER_NAME" || fail "$TIMER_NAME is not active." 5`,
    ),
    doing: `installing crash-loop rollback controller for ${p.app}`,
    timeoutMs: 300_000,
  };
}
