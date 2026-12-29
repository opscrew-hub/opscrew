// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Self-start fail-open timer for kept web copies behind a provider's load balancer
 * (Feature 112, FR-11204, ADR 0042 amendment of 2026-12-27 point 2, plan.md D4).
 *
 * When a kept copy server has not heard from the autoscaler (`status` call updating
 * `.controllers/last-contact`) for 10 minutes (600 seconds), this timer starts the app's web
 * container through the SAME `/usr/local/sbin/opscrew-copy-control` command that the autoscaler
 * uses, waits until the copy's health check passes on its `app-proxy`, opens its health gate
 * (removes `.controllers/gate/out`), and records `.controllers/self-started` + `.controllers/self-start.log`.
 *
 * Safety bounds enforced on the target (ADR 0042 amendment point 2):
 * - Hard-bounded 10-minute silence threshold (`COPY_SELF_START_SILENCE_SEC = 600`).
 * - Takes `.start.lock` (`flock -n 9`) so it coordinates cleanly with deploys and with the
 *   autoscaler returning mid-start (`opscrew-copy-control` returns exit 75 busy while held).
 * - Refuses to start while ANY marker in `@opscrew/core`'s `APP_WAITS_FNS` is active:
 *   hold (`.snapshots/.held`), move (`.move.waiting`), beside (`.move.beside`), stopped
 *   (`.stopped`), closed (`.maintenance`), locked (`.crypt` without unlocked marker), paused
 *   (`.controllers/paused`), or an active canary rollout.
 * - Never stops, deletes, or modifies any container, volume, database, or other app.
 */
import { APP_WAITS_FNS, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR, AUTOSCALE_COPY_PROXY_PORT } from "./constants";
import { CRASH_LOOP_USER } from "./crash-loop";
import { AppNameSchema, HealthTimeoutSecondsSchema } from "./types";

/** Current version of `/usr/local/lib/opscrew/copy-self-start.sh`. */
export const COPY_SELF_START_VERSION = 1;

/**
 * Mandatory minimum silence duration in seconds before a kept copy may start itself
 * (10 minutes = 600 seconds; ADR 0042 amendment of 2026-12-27 point 2).
 */
export const COPY_SELF_START_SILENCE_SEC = 600;

/** Timer interval in seconds so a stopped copy starts within 11 minutes of `app` failing (SC-11201). */
export const COPY_SELF_START_TIMER_INTERVAL_SEC = 60;

/** Shared root-owned self-start POSIX script (`root:root`, mode `0755`). */
export const COPY_SELF_START_SCRIPT = "/usr/local/lib/opscrew/copy-self-start.sh";

/** Shared systemd template units (`root:root`, mode `0644`). */
export const COPY_SELF_START_SERVICE_UNIT = "/etc/systemd/system/opscrew-copy-self-start@.service";
export const COPY_SELF_START_TIMER_UNIT = "/etc/systemd/system/opscrew-copy-self-start@.timer";

/** Relative path under `/srv/apps/<app>` updated on every `opscrew-copy-control status` call. */
export const COPY_SELF_START_LAST_CONTACT_REL = ".controllers/last-contact";

/** Relative path under `/srv/apps/<app>` recording the UTC epoch of the latest self-start. */
export const COPY_SELF_START_MARKER_REL = ".controllers/self-started";

/** Relative path under `/srv/apps/<app>` recording append-only JSONL self-start events. */
export const COPY_SELF_START_LOG_REL = ".controllers/self-start.log";

/** Relative path under `/srv/apps/<app>` of the health gate's out marker file. */
export const COPY_GATE_DIR_REL = ".controllers/gate";
export const COPY_GATE_OUT_REL = `${COPY_GATE_DIR_REL}/out`;

/** Strict validation pattern for health-check paths written into systemd drop-in units (L4). */
export const COPY_SELF_START_HEALTH_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;

/** Validated configuration baked into the root-owned systemd drop-in on each kept copy server. */
export const CopySelfStartConfigSchema = z.strictObject({
  proxyAddress: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}$/),
  proxyPort: z.number().int().min(1).max(65535).default(AUTOSCALE_COPY_PROXY_PORT),
  healthCheckPath: z
    .string()
    .regex(
      COPY_SELF_START_HEALTH_PATH_RE,
      'Health check path must start with "/" and contain only [A-Za-z0-9._~/-] (no "%" or spaces).',
    )
    .default("/health"),
  primaryHost: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/)
    .optional(),
  healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional(),
});
export type CopySelfStartConfig = z.infer<typeof CopySelfStartConfigSchema>;
export type CopySelfStartConfigInput = z.input<typeof CopySelfStartConfigSchema>;

/** Instance service name: `opscrew-copy-self-start@<app>.service`. */
export function copySelfStartService(app: string): string {
  AppNameSchema.parse(app);
  return `opscrew-copy-self-start@${app}.service`;
}

/** Instance timer name: `opscrew-copy-self-start@<app>.timer`. */
export function copySelfStartTimer(app: string): string {
  AppNameSchema.parse(app);
  return `opscrew-copy-self-start@${app}.timer`;
}

/** Per-app root-owned systemd drop-in folder for self-start. */
export function copySelfStartDropInDir(app: string): string {
  AppNameSchema.parse(app);
  return `/etc/systemd/system/opscrew-copy-self-start@${app}.service.d`;
}

/** Per-app root-owned systemd drop-in file for self-start. */
export function copySelfStartDropInPath(app: string): string {
  return `${copySelfStartDropInDir(app)}/self-start.conf`;
}

/** Template service unit (`opscrew-copy-self-start@.service`). */
export const COPY_SELF_START_SERVICE_TEXT = `# ${COPY_SELF_START_SERVICE_UNIT}
# Managed by OpsCrew: fail-open self-start for kept web copies behind a provider load balancer
# (Feature 112, ADR 0042 amendment of 2026-12-27 point 2).
[Unit]
Description=OpsCrew copy self-start check for %i
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
User=${CRASH_LOOP_USER}
Group=${CRASH_LOOP_USER}
SupplementaryGroups=docker
Environment=OPSCREW_APP=%i
Environment=OPSCREW_APPS_DIR=${APPS_DIR}
ExecStart=${COPY_SELF_START_SCRIPT}
TimeoutStartSec=300
NoNewPrivileges=yes
`;

/** Template timer unit (`opscrew-copy-self-start@.timer`, every 60 seconds). */
export const COPY_SELF_START_TIMER_TEXT = `# ${COPY_SELF_START_TIMER_UNIT}
# Managed by OpsCrew: checks every 60 seconds whether a kept copy has been silent for 10 minutes.
[Unit]
Description=OpsCrew copy self-start timer for %i

[Timer]
OnBootSec=60s
OnUnitActiveSec=${COPY_SELF_START_TIMER_INTERVAL_SEC}s
AccuracySec=5s
Persistent=false

[Install]
WantedBy=timers.target
`;

/** Per-app root-owned drop-in baking the copy's health-check endpoint and timeout. */
export function copySelfStartDropInText(app: string, config: CopySelfStartConfigInput): string {
  AppNameSchema.parse(app);
  const parsed = CopySelfStartConfigSchema.parse(config);
  const lines = [
    `# ${copySelfStartDropInPath(app)}`,
    `# Managed by OpsCrew: approved self-start bounds for ${app} (silence >= ${COPY_SELF_START_SILENCE_SEC}s).`,
    "[Service]",
    `Environment=OPSCREW_SELF_START_PROXY_ADDR=${parsed.proxyAddress}`,
    `Environment=OPSCREW_SELF_START_PROXY_PORT=${parsed.proxyPort}`,
    `Environment=OPSCREW_SELF_START_HEALTH_PATH=${parsed.healthCheckPath}`,
    ...(parsed.primaryHost !== undefined
      ? [`Environment=OPSCREW_SELF_START_PRIMARY_HOST=${parsed.primaryHost}`]
      : []),
    ...(parsed.healthTimeoutSeconds !== undefined
      ? [
          `Environment=OPSCREW_SELF_START_HEALTH_TIMEOUT_SEC=${parsed.healthTimeoutSeconds}`,
          `TimeoutStartSec=${Math.max(300, parsed.healthTimeoutSeconds + 120)}`,
        ]
      : []),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Renders `/usr/local/lib/opscrew/copy-self-start.sh` (POSIX `sh`, `set -euf`, zero `eval`).
 *
 * Strictly enforces:
 * - 10-minute (`600` s) silence since `.controllers/last-contact` before acting;
 * - `.start.lock` (`flock -n 9`) coordination with deploys and returning autoscaler calls;
 * - refusal whenever ANY marker in `APP_WAITS_FNS` (hold, move, beside, stopped, closed, locked,
 *   paused, canary) is active;
 * - single start path: delegates `start <image>` and `gate-open` to `/usr/local/sbin/opscrew-copy-control`
 *   (D4: one way to start a copy), and NEVER stops or deletes anything.
 */
export function renderCopySelfStartScript(): string {
  return `#!/bin/sh
# opscrew-copy-self-start version ${COPY_SELF_START_VERSION}
# Managed by OpsCrew (Feature 112, ADR 0042 amendment of 2026-12-27 point 2).
# Starts this kept copy on the release in .env and opens its health gate ONLY after
# ${COPY_SELF_START_SILENCE_SEC} seconds without controller contact, and never while held, stopped,
# closed, locked, paused, or in a canary. Never stops or deletes anything.
set -euf
umask 022
LC_ALL=C
export LC_ALL
trap "" PIPE

APP="\${OPSCREW_APP:-}"
APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"
COPY_CONTROL="\${OPSCREW_COPY_CONTROL_BIN:-/usr/local/sbin/opscrew-copy-control}"
PROXY_ADDR="\${OPSCREW_SELF_START_PROXY_ADDR:-}"
PROXY_PORT="\${OPSCREW_SELF_START_PROXY_PORT:-${AUTOSCALE_COPY_PROXY_PORT}}"
HEALTH_PATH="\${OPSCREW_SELF_START_HEALTH_PATH:-/health}"
PRIMARY_HOST="\${OPSCREW_SELF_START_PRIMARY_HOST:-}"
HEALTH_TIMEOUT_SEC="\${OPSCREW_SELF_START_HEALTH_TIMEOUT_SEC:-}"
UPTIME_FILE="\${OPSCREW_SELF_START_UPTIME_FILE:-/proc/uptime}"
SILENCE_SEC=${COPY_SELF_START_SILENCE_SEC}

case "$APP" in
  "" | -* | *[!a-z0-9-]*) exit 2 ;;
esac
if [ "\${#APP}" -gt 41 ]; then exit 2; fi

APP_DIR="$APPS_DIR/$APP"
CTRL_DIR="$APP_DIR/.controllers"
LAST_CONTACT_FILE="$APP_DIR/${COPY_SELF_START_LAST_CONTACT_REL}"
GATE_DIR="$APP_DIR/${COPY_GATE_DIR_REL}"
GATE_OUT_FILE="$APP_DIR/${COPY_GATE_OUT_REL}"
SELF_STARTED_FILE="$APP_DIR/${COPY_SELF_START_MARKER_REL}"
SELF_START_LOG="$APP_DIR/${COPY_SELF_START_LOG_REL}"
LOCK_FILE="$APP_DIR/.start.lock"
COMPOSE_FILE="$APP_DIR/compose.yaml"

# Refuse symlinks or missing app folder.
for _p in "$APPS_DIR" "$APP_DIR" "$CTRL_DIR" "$LOCK_FILE" "$APP_DIR/.env" "$APP_DIR/.snapshots" "$LAST_CONTACT_FILE" "$GATE_DIR" "$GATE_OUT_FILE" "$SELF_STARTED_FILE" "$SELF_START_LOG"; do
  if [ -L "$_p" ]; then exit 2; fi
done
if [ ! -d "$APP_DIR" ] || [ ! -f "$COMPOSE_FILE" ]; then exit 0; fi

# Read controller last-contact epoch (strict digits only).
read_contact() {
  if [ ! -f "$LAST_CONTACT_FILE" ]; then return 1; fi
  _rc=$(head -n 1 "$LAST_CONTACT_FILE" 2>/dev/null | tr -d ' \\t\\r\\n')
  case "$_rc" in "" | *[!0-9]*) return 1 ;; esac
  printf '%s' "$_rc"
}

# After a reboot, .controllers/last-contact can look old before the autoscaler polls again (L3).
# Never self-start until the server itself has been up for at least SILENCE_SEC (10 minutes).
uptime_ready() {
  if [ ! -r "$UPTIME_FILE" ] || [ -L "$UPTIME_FILE" ]; then return 0; fi
  _up=$(cut -d ' ' -f 1 "$UPTIME_FILE" 2>/dev/null | cut -d '.' -f 1)
  case "$_up" in "" | *[!0-9]*) return 0 ;; esac
  [ "$_up" -ge "$SILENCE_SEC" ]
}

uptime_ready || exit 0
LAST_CONTACT=$(read_contact) || exit 0
NOW_SEC=$(date -u +%s)
case "$NOW_SEC" in "" | *[!0-9]*) exit 1 ;; esac
ELAPSED=$((NOW_SEC - LAST_CONTACT))
if [ "$ELAPSED" -lt "$SILENCE_SEC" ]; then
  exit 0
fi

${APP_WAITS_FNS}

# Take .start.lock non-blocking so deploys and a returning autoscaler never collide.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  exit 0
fi

# Re-check uptime and controller contact under the lock in case status arrived just before we locked.
uptime_ready || exit 0
LAST_CONTACT=$(read_contact) || exit 0
NOW_SEC=$(date -u +%s)
case "$NOW_SEC" in "" | *[!0-9]*) exit 1 ;; esac
ELAPSED=$((NOW_SEC - LAST_CONTACT))
if [ "$ELAPSED" -lt "$SILENCE_SEC" ]; then
  exit 0
fi

# Never self-start while any marker in OpsCrew's one marker table forbids it:
# hold, move, beside, stopped, closed, locked, paused, or canary.
if app_waits "$APP_DIR" "$APP"; then
  exit 0
fi

# Check whether this copy is already running with its gate open (idempotent; never stops anything).
_running=no
_cids=$(docker compose -p "$APP" -f "$COMPOSE_FILE" ps -q app 2>/dev/null || true)
if [ -n "$_cids" ]; then
  for _cid in $_cids; do
    case "$_cid" in "" | *[!a-zA-Z0-9_-]*) continue ;; esac
    if [ "$(docker inspect --format '{{.State.Running}}' "$_cid" 2>/dev/null || echo false)" = "true" ]; then
      _running=yes
      break
    fi
  done
fi
if [ "$_running" = yes ] && [ ! -e "$GATE_OUT_FILE" ]; then
  exit 0
fi

# Read the release digest already deployed on this copy (.env).
if [ ! -f "$APP_DIR/.env" ]; then exit 1; fi
ENV_IMAGE=$(sed -n 's/^APP_IMAGE=//p' "$APP_DIR/.env" | head -n 1)
case "$ENV_IMAGE" in
  *@sha256:*)
    _hex="\${ENV_IMAGE##*@sha256:}"
    case "$_hex" in "" | *[!0-9a-f]*) exit 1 ;; esac
    if [ "\${#_hex}" -ne 64 ]; then exit 1; fi
    ;;
  *) exit 1 ;;
esac

# Start via the SAME copy-control command that the autoscaler uses (D4: one way to start a copy).
if [ "$_running" != yes ]; then
  OPSCREW_COPY_CONTROL_LOCKED=1 SSH_ORIGINAL_COMMAND="start $ENV_IMAGE" "$COPY_CONTROL" "$APP" >/dev/null 9>&- || exit 1
fi

# Wait for the copy's health check through its app-proxy before opening the gate (FR-11203).
if [ -n "$PROXY_ADDR" ]; then
  _health_url="http://\${PROXY_ADDR}:\${PROXY_PORT}\${HEALTH_PATH}"
  _healthy=0
  _attempt=0
  case "$HEALTH_TIMEOUT_SEC" in ''|*[!0-9]*) HEALTH_TIMEOUT_SEC="" ;; esac
  if [ -n "$HEALTH_TIMEOUT_SEC" ]; then _health_until=$(( $(date -u +%s) + HEALTH_TIMEOUT_SEC )); fi
  while if [ -n "$HEALTH_TIMEOUT_SEC" ]; then [ "$(date -u +%s)" -lt "$_health_until" ]; else [ "$_attempt" -lt 30 ]; fi; do
    if [ -n "$PRIMARY_HOST" ]; then
      if curl -fsS --max-time 5 -H "Host: $PRIMARY_HOST" "$_health_url" >/dev/null 2>&1; then _healthy=1; break; fi
    else
      if curl -fsS --max-time 5 "$_health_url" >/dev/null 2>&1; then _healthy=1; break; fi
    fi
    _attempt=$((_attempt + 1))
    sleep 2
  done
  if [ "$_healthy" -ne 1 ]; then
    exit 1
  fi
fi

# Open the health gate via copy-control so the provider's balancer admits this copy.
OPSCREW_COPY_CONTROL_LOCKED=1 SSH_ORIGINAL_COMMAND="gate-open" "$COPY_CONTROL" "$APP" >/dev/null 9>&- || exit 1

# Record the self-start atomically so autoscale.sh and opscrew status show that it happened.
mkdir -p "$CTRL_DIR"
_now_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
_tmp=$(mktemp "$CTRL_DIR/.self-started.XXXXXX")
printf '%s\\n' "$NOW_SEC" > "$_tmp"
chmod 0644 "$_tmp" 2>/dev/null || true
mv -f "$_tmp" "$SELF_STARTED_FILE"
printf '{"time":"%s","app":"%s","action":"self-start","image":"%s","silentSeconds":%s}\\n' \\
  "$_now_iso" "$APP" "$ENV_IMAGE" "$ELAPSED" >> "$SELF_START_LOG"
chmod 0640 "$SELF_START_LOG" 2>/dev/null || true
exit 0
`;
}

/** SHA-256 hashes of the shared self-start files rendered by this OpsCrew release. */
export function copySelfStartFileHashes() {
  return {
    script: sha256Hex(renderCopySelfStartScript()),
    service: sha256Hex(COPY_SELF_START_SERVICE_TEXT),
    timer: sha256Hex(COPY_SELF_START_TIMER_TEXT),
  };
}
