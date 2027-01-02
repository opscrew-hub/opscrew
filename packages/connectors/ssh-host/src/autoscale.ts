// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * Bounded autoscaling controller on the app's primary server (Feature 058 Wave B, ADR 0042
 * Follow-up PR 6 — Version 1 kept pool).
 *
 * Installs the root-owned POSIX script (`/usr/local/lib/opscrew/autoscale.sh`), the shared bundled
 * decision program (`/usr/local/lib/opscrew/controller-decision.mjs`), the systemd template units
 * (`opscrew-autoscale@.service`, `opscrew-autoscale@.timer`), the per-app root-owned systemd
 * drop-ins baking the approved recipe/bundle/copy-key SHA-256 hashes and timer interval, the
 * pinned `copy-control.known_hosts`, and the app's recipe file
 * (`/srv/apps/<app>/.controllers/autoscale.json`).
 *
 * Removal (`remove: true`, ADR 0042 D10) stops and removes the timer, service, drop-ins, recipe,
 * and state (keeping `actions.log`), starts every stopped copy in the recipe, removes
 * `.controllers/active-copies`, and runs `.controllers/start.sh upstreams` so all copies return to
 * ADR 0039's manual copies with no change in cost.
 */
import type { PoolResource, RemoteExec } from "@opscrew/contracts";
import {
  CONTROLLER_DECISION_SCRIPT,
  CONTROLLER_DECISION_SHA256,
  CONTROLLER_DECISION_VERSION,
} from "@opscrew/controllers";
import { APP_WAITS_FNS, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  POOL_HOST_KEYS,
  POOL_ROUND,
  POOL_SETUP,
  POOL_WEB_ACT,
  POOL_WEB_AVAILABLE,
  POOL_WEB_BUSY,
  POOL_WEB_CLAIM,
  POOL_WEB_LOOK,
  POOL_WEB_START,
} from "./autoscale-on-demand";
import { planPoolCredential } from "./autoscale-pool";
import {
  ALERT_LINE,
  WORKER_SERVERS_AWK,
  WORKERS_AFTER_LOCK,
  WORKERS_END,
  WORKERS_STATE_PART,
  WORKERS_TABLE_AWK,
  workersAct,
  workersBeforeLock,
  workersObserve,
  workersRecipe,
  workersRequest,
} from "./autoscale-workers";
import { APPS_DIR, AUTOSCALE_COPY_PROXY_PORT } from "./constants";
import {
  controllerRunFile,
  controllerRunFns,
  newRunMark,
  refusalFns,
  SEE_WAITS_FN,
} from "./controller-run";
import {
  COPY_CONTROL_BUSY_EXIT,
  COPY_CONTROL_KNOWN_HOSTS_REL,
  COPY_CONTROL_PRIVATE_KEY_REL,
} from "./copy-control";
import { CONTROLLER_DECISION_BUNDLE, CRASH_LOOP_SCRIPT, CRASH_LOOP_USER } from "./crash-loop";
import { CREATED_COPIES_SCRIPT, CREATED_ROUND_SEC } from "./created-copies";
import { type AutoscaleFacts, AutoscaleFactsSchema, type HostFacts } from "./facts";
import { POOL_INSPECT_SNIPPET, parsePoolFacts, poolControllerStep } from "./pool-controller";
import { poolRehearsalStep } from "./pool-rehearsal";
import { type HostPrivilege, PINNED_IMAGE_RE, readAsRoot } from "./privilege";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  type DesiredAutoscale,
  DesiredAutoscaleSchema,
  type DesiredWebAutoscale,
  type DesiredWorkerScaling,
  HealthTimeoutSecondsSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
  type PlanCopies,
  ServerNameSchema,
  Sha256Schema,
} from "./types";

/** The autoscale script and units' version: a step never replaces a newer copy on the server. */
export const AUTOSCALE_SCRIPT_VERSION = 21;

/** The version installed for a recipe with workers (feature 100). */
export const AUTOSCALE_WORKERS_SCRIPT_VERSION = 22;

/** The version for copies on servers made on demand, workers or not. */
export const AUTOSCALE_POOL_SCRIPT_VERSION = 23;

/** The version for kept copies behind a provider load balancer (feature 112); the newest this CLI knows. */
export const AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION = 24;

/** The file's name in `.controllers`: see {@link FINISHING_COPIES_REL}. */
const FINISHING_COPIES = "finishing-copies";

/**
 * In the app's folder on `app`: a line `<worker> <server> <epoch>` per copy that was told to stop on a
 * server where the plan no longer has it and was still at its job. Docker ends it at its grace
 * period, so a line counts until that second (UTC) and then says nothing: `opscrew restore` reads it.
 */
export const FINISHING_COPIES_REL = `.controllers/${FINISHING_COPIES}`;

/** Default timer interval in seconds (ADR 0042 D1). */
export const AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC = 60;

/** Lease duration in milliseconds written under `.start.lock` before invoking the decision container (ADR 0042 D6). */
export const AUTOSCALE_LEASE_TTL_MS = 900_000;

export { AUTOSCALE_COPY_PROXY_PORT };

/** Shared root-owned POSIX autoscaler controller script. */
export const AUTOSCALE_SCRIPT = "/usr/local/lib/opscrew/autoscale.sh";

/** Shared systemd template units (root-owned, mode 0644). */
export const AUTOSCALE_SERVICE_UNIT = "/etc/systemd/system/opscrew-autoscale@.service";
export const AUTOSCALE_TIMER_UNIT = "/etc/systemd/system/opscrew-autoscale@.timer";

/** The user the controller service runs as (ADR 0042 D1). */
export const AUTOSCALE_USER = CRASH_LOOP_USER;

/** What the autoscaler reaches, whatever it holds. */
const AUTOSCALE_REACH =
  "On `app` it can use Docker, which reaches every container and file on that server; with copies, a key on `app` lets it run only OpsCrew's copy command for this app on each copy. It can reach this app's containers in this environment on these servers, and nothing of another app or environment. Anyone with root on these servers, or in their docker group, can use that access beyond the recipe's limits. That includes the deploy runner, so anyone who can push to the branch that deploys, edit the deploy workflow or read the deploy key in the repository's secrets.";

/** Disclosure text required by Constitution I & ADR 0042 D4 in plan, design summary, and guide. */
export const AUTOSCALE_CREDENTIAL_DISCLOSURE = `The autoscaler runs on your server \`app\` as its deploy user. It holds no cloud, GitHub or registry credential. ${AUTOSCALE_REACH}`;

/**
 * {@link AUTOSCALE_CREDENTIAL_DISCLOSURE}, or with servers on demand where their token is too (100).
 * `place`: what holds the pool alone, as its provider names it.
 */
export function autoscaleCredentialDisclosure(pool: boolean, place = "project"): string {
  return pool
    ? `The autoscaler runs on your server \`app\` as its deploy user. It holds no GitHub or registry credential. The token of the pool's own ${place} at your provider is on \`app\` too, in a file that only root can read: OpsCrew's program for servers on demand makes and deletes them with it, and the autoscaler only tells that program which ones it needs. ${AUTOSCALE_REACH}`
    : AUTOSCALE_CREDENTIAL_DISCLOSURE;
}

/** Plain-English cost disclosure required by ADR 0042 D3 & Consequences for version 1 kept pools. */
export const AUTOSCALE_V1_NO_SAVINGS_NOTICE =
  "Version 1 autoscaling runs on a kept pool of servers already in your plan and saves no money: every kept server is billed whether its web container is running or stopped.";

/** Instance service name: `opscrew-autoscale@<app>.service`. */
export function autoscaleService(app: string): string {
  return `opscrew-autoscale@${app}.service`;
}

/** Instance timer name: `opscrew-autoscale@<app>.timer`. */
export function autoscaleTimer(app: string): string {
  return `opscrew-autoscale@${app}.timer`;
}

/** Per-app root-owned systemd drop-in folder for the service. */
export function autoscaleServiceDropInDir(app: string): string {
  return `/etc/systemd/system/opscrew-autoscale@${app}.service.d`;
}

/** Per-app root-owned systemd drop-in file baking approved recipe/bundle/copy-key hashes. */
export function autoscaleServiceDropInPath(app: string): string {
  return `${autoscaleServiceDropInDir(app)}/recipe.conf`;
}

/** Per-app root-owned systemd drop-in folder for the timer interval. */
export function autoscaleTimerDropInDir(app: string): string {
  return `/etc/systemd/system/opscrew-autoscale@${app}.timer.d`;
}

/** Per-app root-owned systemd drop-in file setting the approved timer interval. */
export function autoscaleTimerDropInPath(app: string): string {
  return `${autoscaleTimerDropInDir(app)}/interval.conf`;
}

/** Per-app controllers directory: `/srv/apps/<app>/.controllers`. */
export function autoscaleControllersDir(app: string): string {
  return `${APPS_DIR}/${app}/.controllers`;
}

/** Per-app recipe file: `/srv/apps/<app>/.controllers/autoscale.json`. */
export function autoscaleRecipePath(app: string): string {
  return `${autoscaleControllersDir(app)}/autoscale.json`;
}

/** True when the controller scales the web copies, not only workers. */
export function scalesWeb(desired: DesiredAutoscale): desired is DesiredWebAutoscale {
  return "statelessCopies" in desired;
}

/** Canonical, deterministic recipe JSON for the autoscaler (ADR 0042 D6, D8, D10). */
export function autoscaleRecipeText(app: string, desired: DesiredAutoscale): string {
  const workers =
    desired.workers === undefined
      ? {}
      : { workers: workersRecipe(desired.workers, desired.timerIntervalSec) };
  if (!scalesWeb(desired)) {
    const only = {
      schemaVersion: 1,
      controller: "autoscale",
      server: desired.server,
      ...workers,
      copyKeySha256: desired.copyKeySha256,
    };
    return `${JSON.stringify(only, null, 2)}\n`;
  }
  const pricing =
    desired.pricing.billing === "kept"
      ? {
          billing: "kept" as const,
          provider: desired.pricing.provider,
          serverType: desired.pricing.serverType,
          monthlyTotal: desired.pricing.monthlyTotal,
          currency: desired.pricing.currency,
        }
      : {
          billing: "per-copy" as const,
          provider: desired.pricing.provider,
          serverType: desired.pricing.serverType,
          unitMonthlyCost: desired.pricing.unitMonthlyCost,
          fixedMonthlyCost: desired.pricing.fixedMonthlyCost,
          currency: desired.pricing.currency,
        };
  const recipe = {
    schemaVersion: 1,
    controller: "autoscale",
    server: desired.server,
    cooldownSeconds: desired.cooldownSeconds,
    policy: {
      app,
      environment: desired.environment,
      ...(desired.poolMode !== undefined ? { poolMode: desired.poolMode } : {}),
      billing: desired.billing,
      statelessCopies: [...desired.statelessCopies],
      minCopies: desired.minCopies,
      maxCopies: desired.maxCopies,
      cooldownSeconds: desired.cooldownSeconds,
      triggers: desired.triggers.map((t) => ({
        metric: t.metric,
        scaleOutAbove: t.scaleOutAbove,
        scaleInBelow: t.scaleInBelow,
        sustainedSeconds: t.sustainedSeconds,
      })),
      monthlyBudgetCap: {
        amount: desired.monthlyBudgetCap.amount,
        currency: desired.monthlyBudgetCap.currency,
      },
      allowScaleInRemoval: desired.allowScaleInRemoval,
    },
    pricing,
    pricingAsOf: desired.pricing.asOf,
    copies: desired.copies.map((c) => ({
      name: c.name,
      address: c.address,
      sshPort: c.sshPort,
    })),
    drainSeconds: desired.drainSeconds,
    healthCheckPath: desired.healthCheckPath,
    healthCheckIntervalSeconds: desired.healthCheckIntervalSeconds,
    ...(desired.loadBalancerKind === "provider"
      ? {
          loadBalancerKind: "provider" as const,
          healthCheckRetries: desired.healthCheckRetries ?? 3,
        }
      : {}),
    ...(desired.healthTimeoutSeconds === undefined
      ? {}
      : { healthTimeoutSeconds: desired.healthTimeoutSeconds }),
    ...(desired.primaryHost !== undefined ? { primaryHost: desired.primaryHost } : {}),
    copyProxyPort: AUTOSCALE_COPY_PROXY_PORT,
    copyKeySha256: desired.copyKeySha256,
    ...workers,
  };
  return `${JSON.stringify(recipe, null, 2)}\n`;
}

/** Template service unit (`opscrew-autoscale@.service`, ADR 0042 D1). */
export const AUTOSCALE_SERVICE_TEXT = `# ${AUTOSCALE_SERVICE_UNIT}
# Managed by OpsCrew: bounded autoscaling controller for %i (ADR 0042).
# \`opscrew destroy\` removes it.
[Unit]
Description=OpsCrew bounded autoscaling controller for %i
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
User=${AUTOSCALE_USER}
Group=${AUTOSCALE_USER}
SupplementaryGroups=docker
Environment=OPSCREW_APP=%i
Environment=OPSCREW_APPS_DIR=${APPS_DIR}
Environment=OPSCREW_DECISION_BUNDLE=${CONTROLLER_DECISION_BUNDLE}
ExecStart=${AUTOSCALE_SCRIPT}
TimeoutStartSec=900
NoNewPrivileges=yes
`;

/** Template timer unit (`opscrew-autoscale@.timer`, every 60s by default, ADR 0042 D1). */
export const AUTOSCALE_TIMER_TEXT = `# ${AUTOSCALE_TIMER_UNIT}
# Managed by OpsCrew: runs the autoscaling controller for %i every 60 seconds (ADR 0042 D1).
[Unit]
Description=OpsCrew bounded autoscaling controller for %i, every 60 seconds

[Timer]
OnBootSec=60s
OnUnitActiveSec=${AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC}s
AccuracySec=5s

[Install]
WantedBy=timers.target
`;

/** Per-app root-owned service drop-in baking approved recipe, bundle, copy-key hashes, and Node image. */
export function autoscaleServiceDropInText(options: {
  app: string;
  recipeSha256: string;
  bundleSha256: string;
  copyKeySha256: string;
  nodeImage: string;
  /** With workers: a stop sent on `app` goes on after the run that sent it has ended. */
  workers?: boolean;
  /** The app's copies run on servers made on demand, which this WireGuard interface links to. */
  pool?: { interface: string };
  /** The plan's `deploy.healthTimeoutSeconds`, when it has one: a started copy may take as long. */
  healthTimeoutSeconds?: number | undefined;
}): string {
  const { healthTimeoutSeconds: slow = 0 } = options;
  return [
    `# ${autoscaleServiceDropInPath(options.app)}`,
    `# Managed by OpsCrew: approved recipe, bundle and copy-key hashes for ${options.app} (ADR 0042 D6, D10).`,
    "[Service]",
    `Environment=OPSCREW_RECIPE_SHA256=${options.recipeSha256}`,
    `Environment=OPSCREW_BUNDLE_SHA256=${options.bundleSha256}`,
    `Environment=OPSCREW_COPY_KEY_SHA256=${options.copyKeySha256}`,
    `Environment=OPSCREW_NODE_IMAGE=${options.nodeImage}`,
    ...(options.pool === undefined
      ? []
      : [
          "Environment=OPSCREW_POOL=yes",
          // Only root can read whether the private network works. Never a reason not to run.
          `ExecStartPre=+-/bin/sh ${CREATED_COPIES_SCRIPT} ${options.app} tunnel ${options.pool.interface}`,
          // Bringing the created copies to a release comes on top of a run (`./created-copies`).
          `TimeoutStartSec=${900 + 3 * (CREATED_ROUND_SEC + slow) + slow}`,
        ]),
    ...(options.pool === undefined && slow > 0 ? [`TimeoutStartSec=${900 + slow}`] : []),
    ...(options.workers === true ? ["KillMode=process"] : []),
    "",
  ].join("\n");
}

/** Per-app root-owned timer drop-in setting the approved interval. */
export function autoscaleTimerDropInText(app: string, timerIntervalSec: number): string {
  return [
    `# ${autoscaleTimerDropInPath(app)}`,
    `# Managed by OpsCrew: approved timer interval for ${app} (ADR 0042 D10).`,
    "[Timer]",
    "OnUnitActiveSec=",
    `OnUnitActiveSec=${timerIntervalSec}s`,
    "",
  ].join("\n");
}

/**
 * Readable POSIX `sh` autoscaling controller script (`# opscrew-autoscale version <n>` on line 2).
 *
 * Enforces ADR 0042 D2, D3, D6, D8, and D9:
 * - Verifies recipe and decision bundle SHA-256 against the root-owned unit drop-in before running;
 * - Takes non-blocking `.start.lock` (`flock -n`), then skips silently while the app is held, stopped,
 *   locked, paused or a canary runs ({@link APP_WAITS_FNS});
 * - Observes every declared copy via `opscrew-copy-control` (`status` / `stats`), refusing with
 *   `refused-state` when any copy fails to answer;
 * - Samples `cpu_percent` and `memory_percent` across `app` and active copies (marking a metric
 *   unreported if any active server returns null so scale-in waits), and alerts once a server
 *   without figures has held back a scale-out for the cooldown;
 * - Persists a concurrency lease (`holder`, `expiresAtMs`) under `.start.lock` before invoking the
 *   isolated decision container (`docker run --rm -i --network none --read-only`, no Docker socket);
 * - Double-checks the returned decision independently against the recipe;
 * - Writes `lastScaleAtMs` BEFORE acting so cooldown counts from the attempt even on crash;
 * - A copy server where a deploy or a hold is at work answers `75`: the copy goes back to how it was,
 *   the cooldown is not spent and the next run asks again;
 * - On `scale-out`: `start <the release app runs>` -> wait HTTP health check -> add to `active-copies` ->
 *   `OPSCREW_CONTROLLER_LOCKED=1 .controllers/start.sh upstreams`;
 * - On `scale-in`: remove from `active-copies` -> `start.sh upstreams` -> wait `drainSeconds +
 *   2 * healthCheckIntervalSeconds` -> `stop` copy;
 * - Logs non-noop/non-cooldown actions and refusals to `.controllers/actions.log` (mode `0640`), a
 *   refusal that lasts when it starts and then once an hour;
 * - Leaves its mark in `.controllers/autoscale.run` however it ends ({@link controllerRunFns}).
 *
 * With `workers` (feature 100, version {@link AUTOSCALE_WORKERS_SCRIPT_VERSION}) the same run also
 * reads and scales the recipe's workers (`./autoscale-workers`), and skips every web and edge step
 * when the recipe has only workers; without the option the text is version {@link AUTOSCALE_SCRIPT_VERSION}'s.
 * With `pool`, version {@link AUTOSCALE_POOL_SCRIPT_VERSION}, the copies' servers are made on demand
 * (`./autoscale-on-demand`). That text always has the workers' part too, so a version has one text.
 */
export function renderAutoscaleScript(o: AutoscaleScriptOptions = {}): string {
  const lb = o.providerLb === true;
  const w = o.workers === true || o.pool === true;
  const p = o.pool === true;
  const unreach = w ? '"$WEB_UNREACH_MS"' : '""';
  const webRequest = `DECISION_REQ=$(printf '{"controller":"autoscale","policy":%s,"state":{"activeStatelessCopies":%s%s,"lease":{"holder":"%s","expiresAtMs":%s}},"metrics":%s,"pricing":%s,"nowMs":%s,"lease":{"holder":"%s","expiresAtMs":%s}}' \\
  "$POLICY_JSON" "$OBSERVED_JSON" "$_last_scale_field" "$_esc_state_lh" "$STATE_LEASE_EXP" "$METRICS_JSON" "$PRICING_JSON" "$NOW_MS" "$_esc_caller_lh" "$_caller_exp")
`;
  return `#!/bin/sh
# opscrew-autoscale version ${autoscaleScriptVersion(o)}
# Managed by OpsCrew: bounded autoscaling controller for one app (ADR 0042).
# Runs every 60s as the deploy user via opscrew-autoscale@<app>.timer. Holds no cloud, GitHub or
# registry credential. Enforces the approved recipe SHA-256 on every run, coordinates on .start.lock,
# observes live copy state via opscrew-copy-control, writes a concurrency lease before calling the
# isolated decision bundle (--network none --read-only, no Docker socket), double-checks every
# decision field, drains before stopping copies, and keeps actions.log (0640, no secrets).
set -eu
LC_ALL=C
export LC_ALL

APP="\${OPSCREW_APP:-}"
APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"
BUNDLE_FILE="\${OPSCREW_DECISION_BUNDLE:-${CONTROLLER_DECISION_BUNDLE}}"
EXPECTED_RECIPE_SHA="\${OPSCREW_RECIPE_SHA256:-}"
EXPECTED_BUNDLE_SHA="\${OPSCREW_BUNDLE_SHA256:-}"
EXPECTED_COPY_KEY_SHA="\${OPSCREW_COPY_KEY_SHA256:-}"
NODE_IMAGE="\${OPSCREW_NODE_IMAGE:-}"
LEASE_TTL_MS=${AUTOSCALE_LEASE_TTL_MS}

case "$APP" in ''|-*|*[!a-z0-9-]*) echo "autoscale: invalid OPSCREW_APP" >&2; exit 2 ;; esac
case "$EXPECTED_RECIPE_SHA" in ''|*[!0-9a-f]*) echo "autoscale: invalid OPSCREW_RECIPE_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_RECIPE_SHA}" -eq 64 ] || { echo "autoscale: invalid OPSCREW_RECIPE_SHA256 length" >&2; exit 2; }
case "$EXPECTED_BUNDLE_SHA" in ''|*[!0-9a-f]*) echo "autoscale: invalid OPSCREW_BUNDLE_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_BUNDLE_SHA}" -eq 64 ] || { echo "autoscale: invalid OPSCREW_BUNDLE_SHA256 length" >&2; exit 2; }
case "$EXPECTED_COPY_KEY_SHA" in ''|*[!0-9a-f]*) echo "autoscale: invalid OPSCREW_COPY_KEY_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_COPY_KEY_SHA}" -eq 64 ] || { echo "autoscale: invalid OPSCREW_COPY_KEY_SHA256 length" >&2; exit 2; }
case "$NODE_IMAGE" in *@sha256:*) ;; *) echo "autoscale: OPSCREW_NODE_IMAGE must be pinned by @sha256:" >&2; exit 2 ;; esac

APP_DIR="$APPS_DIR/$APP"
CTRL_DIR="$APP_DIR/.controllers"
RECIPE_FILE="$CTRL_DIR/autoscale.json"
STATE_FILE="$CTRL_DIR/autoscale.state.json"
ACTIVE_FILE="$CTRL_DIR/active-copies"
ALERTED_FILE="$CTRL_DIR/autoscale.alerted"
ACTIONS_LOG="$CTRL_DIR/actions.log"
START_SCRIPT="$CTRL_DIR/start.sh"
COPY_KEY="$APP_DIR/${COPY_CONTROL_PRIVATE_KEY_REL}"
KNOWN_HOSTS="$APP_DIR/${COPY_CONTROL_KNOWN_HOSTS_REL}"
LOCK_FILE="$APP_DIR/.start.lock"

HOLDER="\${INVOCATION_ID:-pid-$$}"
HOLDER=$(printf '%s' "$HOLDER" | tr -cd 'A-Za-z0-9._:-')
[ -n "$HOLDER" ] || HOLDER="pid-$$"

NOW_PAIR=$(date -u '+%Y-%m-%dT%H:%M:%SZ %s')
NOW_ISO=\${NOW_PAIR% *}
NOW_SEC=\${NOW_PAIR#* }
case "$NOW_SEC" in ''|*[!0-9]*) echo "autoscale: date -u +%s failed" >&2; exit 2 ;; esac
NOW_MS="\${NOW_SEC}000"

json_escape() {
  printf '%s' "$1" | awk '{ gsub(/\\\\/, "\\\\\\\\"); gsub(/"/, "\\\\\\""); gsub(/\\r/, ""); printf "%s", $0 }'
}

log_action() {
  _aa_action=$1 _aa_reason=$2 _aa_copies_json=$3 _aa_alert=$4 _aa_hash=$5${lb ? " _aa_extra=${6:-}" : ""}
  [ -d "$CTRL_DIR" ] && [ ! -L "$CTRL_DIR" ] || return 0
  [ ! -L "$ACTIONS_LOG" ] || return 0
  _aa_esc_reason=$(json_escape "$_aa_reason")
  _aa_esc_holder=$(json_escape "$HOLDER")
  _aa_copies_part=""
  if [ -n "$_aa_copies_json" ]; then
    _aa_copies_part=",\\"copies\\":$_aa_copies_json"
  fi
  _aa_alert_part=""
  if [ "$_aa_alert" = true ]; then
    _aa_alert_part=",\\"alertOwner\\":true"
  fi
  (
    umask 027
    printf '{"time":"%s","controller":"autoscale","recipeHash":"%s","action":"%s","reason":"%s"%s,"holder":"%s"%s${lb ? "%s" : ""}}\\n' \\
      "$NOW_ISO" "$_aa_hash" "$_aa_action" "$_aa_esc_reason" "$_aa_copies_part" "$_aa_esc_holder" "$_aa_alert_part"${lb ? ' "$_aa_extra"' : ""} >> "$ACTIONS_LOG"
    chmod 0640 "$ACTIONS_LOG" 2>/dev/null || true
  )
}

# append_action: log_action, but a refusal is said when it starts and then once an hour while it lasts.
append_action() {
  case "$1" in
    refused-* | recipe-changed)
      RUN=refused
      if said_lately "$1:$4:$2" "$4"; then return 0; fi
      ;;
  esac
  log_action "$@"
}

${refusalFns("autoscale")}
${controllerRunFns("autoscale")}${SEE_WAITS_FN}
_copies_tmp=""
end_run() { # exit code
  forget_refusals "$1"
  mark_run "$1"
  rm -f ${w ? '"$BACKLOG_FILE" "$BACKLOG_FILE.code" "$BACKLOG_FILE.run" ' : ""}"$_copies_tmp"
}
# A copy's own server is at work: what it was asked for waits for the next run.
busy_server() { if [ "$RUN" = ok ]; then RUN=busy; fi; }
${w ? 'BACKLOG_FILE=""\n' : ""}trap 'end_run $? || true' EXIT

# alert_open: whether an earlier run left an alert open${
    w ? ", and in ALERT_WORKER the worker it names" : ""
  }. This run's own stays.
alert_open() {
  _ao_last=$(newest_action)
  case "$_ao_last" in ${ALERT_LINE}) ;; *) return 1 ;; esac
  case "$_ao_last" in *'"holder":"'"$HOLDER"'"'* | *'"holder":"'"$HOLDER:"*) return 1 ;; esac
${
  w
    ? `  ALERT_WORKER=$(printf '%s\\n' "$_ao_last" | sed -n 's/^.*"holder":"[^"]*:\\([a-z][a-z0-9-]*\\)".*$/\\1/p')
}
scaled_worker() {
  case " $(printf '%s' "$WORKER_NAMES" | tr '\\n' ' ') " in *" \${1:-,} "*) return 0 ;; esac
  return 1
`
    : ""
}}
# A fault that lasts is said again.
close_alert() { append_action "resumed" "The autoscaler works again." "" false "$EXPECTED_RECIPE_SHA"; }

sha_of() {
  sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1
}

# Reject symlinks on all controlled paths.
for _p in "$APP_DIR" "$CTRL_DIR" "$RECIPE_FILE" "$BUNDLE_FILE" "$STATE_FILE" "$ACTIVE_FILE" "$ALERTED_FILE" "$ACTIONS_LOG" "$START_SCRIPT" "$COPY_KEY" "$KNOWN_HOSTS"; do
  if [ -L "$_p" ]; then
    echo "autoscale: refusing symlink $_p" >&2
    exit 2
  fi
done

# 1. Verify recipe and decision bundle SHA-256 against root-owned drop-in before acting (ADR 0042 D6).
if [ ! -f "$RECIPE_FILE" ]; then
  append_action "recipe-changed" "Autoscaler recipe file is missing." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
fi
ACTUAL_RECIPE_SHA=$(sha_of "$RECIPE_FILE")
if [ "$ACTUAL_RECIPE_SHA" != "$EXPECTED_RECIPE_SHA" ]; then
  append_action "recipe-changed" "Autoscaler recipe SHA-256 does not match the approved drop-in." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
fi
if [ ! -f "$BUNDLE_FILE" ] || [ "$(sha_of "$BUNDLE_FILE")" != "$EXPECTED_BUNDLE_SHA" ]; then
  append_action "recipe-changed" "Controller decision bundle SHA-256 does not match the approved drop-in." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
fi

${APP_WAITS_FNS}
paused() { deploys_paused "$APP_DIR" && RUN=paused; }
${
  lb
    ? `# Extract copies table and contact-refresh helper before locking or wait checks (B1):
# keeps every reachable kept copy's .controllers/last-contact fresh even while app is busy,
# held, paused, or draining so copies never self-start while this controller is still alive.
COPIES_TABLE=$(awk '
  /^  "copies": \\[/ { in_c = 1; next }
  in_c && /^  \\]/ { in_c = 0; next }
  in_c && /"name":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); name=v }
  in_c && /"address":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); addr=v }
  in_c && /"sshPort":/ { v=$0; sub(/^.*:[ \\t]*/, "", v); sub(/,?[ \\t]*$/, "", v); port=v; if (name != "" && addr != "") { print name " " addr " " port; name=""; addr=""; port="" } }
' "$RECIPE_FILE")

copy_ssh() {
  _cs_addr=$1 _cs_port=$2 _cs_cmd=$3
  # A copy that hangs on a question must not keep the next ones waiting. A start or a stop may take
  # as long as the app needs (stop_grace_period), so nothing cuts it off here.
  _cs_limit=""
  case "$_cs_cmd" in status|stats) _cs_limit="timeout 20" ;; esac
  $_cs_limit ssh -n -o ServerAliveInterval=5 -o ServerAliveCountMax=2 -i "$COPY_KEY" \\
    -o BatchMode=yes \\
    -o StrictHostKeyChecking=yes \\
    -o UserKnownHostsFile="$KNOWN_HOSTS" \\
    -o ConnectTimeout=10 \\
    -p "$_cs_port" \\
    "deploy@$_cs_addr" "$_cs_cmd"
}

touch_all_copies() {
  if [ ! -f "$COPY_KEY" ] || [ ! -f "$KNOWN_HOSTS" ]; then return 0; fi
  _tc_tmp=$(mktemp "$CTRL_DIR/.touch.XXXXXX") || return 0
  printf '%s\\n' "$COPIES_TABLE" > "$_tc_tmp"
  while IFS=' ' read -r _tc_name _tc_addr _tc_port || [ -n "$_tc_name" ]; do
    [ -n "$_tc_name" ] || continue
    copy_ssh "$_tc_addr" "$_tc_port" status >/dev/null 2>&1 || true
  done < "$_tc_tmp"
  rm -f "$_tc_tmp"
}

touch_all_copies
`
    : ""
}${p ? POOL_ROUND : ""}${w ? workersBeforeLock(p) : ""}# 2. Coordinate with deploys, snapshots, drills, and crash-loop on .start.lock (ADR 0042 D6).
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  RUN=busy
  exit 0
fi

# Skip while something else has the app's containers: a restore, a rotation, a move, a promotion,
# opscrew stop (079), locked data (081), a canary or paused deploys.
if see_waits || paused; then exit 0; fi

${w ? WORKERS_AFTER_LOCK : ""}# 3. Parse verified recipe fields (pure POSIX awk; zero eval).
recipe_int() {
  KEY="$1" awk '
    $0 ~ "^  \\"" ENVIRON["KEY"] "\\":" {
      v = $0; sub(/^[^:]*:[ \\t]*/, "", v); sub(/,.*$/, "", v); print v; exit
    }
  ' "$RECIPE_FILE"
}
recipe_str() {
  KEY="$1" awk '
    $0 ~ "^  \\"" ENVIRON["KEY"] "\\":" {
      v = $0; sub(/^[^:]*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); print v; exit
    }
  ' "$RECIPE_FILE"
}
COOLDOWN_SEC=$(recipe_int cooldownSeconds)
DRAIN_SEC=$(recipe_int drainSeconds)
HEALTH_PATH=$(recipe_str healthCheckPath)
HEALTH_INTERVAL_SEC=$(recipe_int healthCheckIntervalSeconds)${
    lb ? "\nHEALTH_RETRIES=$(recipe_int healthCheckRetries)" : ""
  }
HEALTH_TIMEOUT_SEC=$(recipe_int healthTimeoutSeconds)
PRIMARY_HOST=$(recipe_str primaryHost)
COPY_PROXY_PORT=$(recipe_int copyProxyPort)
ALLOW_SCALE_IN=$(awk '/"allowScaleInRemoval":/ { if ($0 ~ /true/) print "true"; else print "false"; exit }' "$RECIPE_FILE")
MIN_COPIES=$(awk '/"minCopies":/ { v = $0; sub(/^[^:]*:[ \t]*/, "", v); sub(/,.*$/, "", v); print v; exit }' "$RECIPE_FILE")
MAX_COPIES=$(awk '/"maxCopies":/ { v = $0; sub(/^[^:]*:[ \t]*/, "", v); sub(/,.*$/, "", v); print v; exit }' "$RECIPE_FILE")

case "$COOLDOWN_SEC" in ''|*[!0-9]*) COOLDOWN_SEC=300 ;; esac
case "$DRAIN_SEC" in ''|*[!0-9]*) DRAIN_SEC=15 ;; esac
case "$HEALTH_INTERVAL_SEC" in ''|*[!0-9]*) HEALTH_INTERVAL_SEC=10 ;; esac${
    lb ? "\ncase \"$HEALTH_RETRIES\" in ''|*[!0-9]*) HEALTH_RETRIES=3 ;; esac" : ""
  }
# A run that may wait longer for a slow app holds its lease longer, as its unit's limit does.
case "$HEALTH_TIMEOUT_SEC" in ''|*[!0-9]*) HEALTH_TIMEOUT_SEC="" ;; *) LEASE_TTL_MS=$((LEASE_TTL_MS + 1000 * HEALTH_TIMEOUT_SEC)) ;; esac
case "$COPY_PROXY_PORT" in ''|*[!0-9]*) COPY_PROXY_PORT=${AUTOSCALE_COPY_PROXY_PORT} ;; esac
${w ? 'if [ "$WEB" = yes ]; then\n' : ""}case "$MIN_COPIES" in ''|*[!0-9]*) append_action "refused-state" "Recipe is missing a valid minCopies bound." "" true "$EXPECTED_RECIPE_SHA"; exit 1 ;; esac
case "$MAX_COPIES" in ''|*[!0-9]*) append_action "refused-state" "Recipe is missing a valid maxCopies bound." "" true "$EXPECTED_RECIPE_SHA"; exit 1 ;; esac
${w ? "fi\n" : ""}[ -n "$HEALTH_PATH" ] || HEALTH_PATH="/"

${
  lb
    ? ""
    : `# Extract copies list: lines of "name address sshPort"
COPIES_TABLE=$(awk '
  /^  "copies": \\[/ { in_c = 1; next }
  in_c && /^  \\]/ { in_c = 0; next }
  in_c && /"name":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); name=v }
  in_c && /"address":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); addr=v }
  in_c && /"sshPort":/ { v=$0; sub(/^.*:[ \\t]*/, "", v); sub(/,?[ \\t]*$/, "", v); port=v; if (name != "" && addr != "") { print name " " addr " " port; name=""; addr=""; port="" } }
' "$RECIPE_FILE")`
}

# Extract triggers table: lines of "metric scaleOutAbove scaleInBelow"
TRIGGERS_TABLE=$(awk '
  /"triggers": \\[/ { in_t = 1; next }
  in_t && /^    \\]/ { in_t = 0; next }
  in_t && /"metric":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); m=v }
  in_t && /"scaleOutAbove":/ { v=$0; sub(/^.*:[ \\t]*/, "", v); sub(/,?[ \\t]*$/, "", v); hi=v }
  in_t && /"scaleInBelow":/ { v=$0; sub(/^.*:[ \\t]*/, "", v); sub(/,?[ \\t]*$/, "", v); lo=v; if (m != "") { print m " " hi " " lo; m=""; hi=""; lo="" } }
' "$RECIPE_FILE")

# Extract raw policy and pricing JSON blocks from the verified recipe.
POLICY_JSON=$(awk '
  /^  "policy": \\{/ { in_p = 1; depth = 1; print "{"; next }
  in_p {
    line = $0
    o = gsub(/\\{/, "{", line); c = gsub(/\\}/, "}", line)
    depth = depth + o - c
    if (depth <= 0) { sub(/,[ \\t]*$/, "", line); print line; in_p = 0; next }
    print line
  }
' "$RECIPE_FILE")

PRICING_JSON=$(awk '
  /^  "pricing": \\{/ { in_p = 1; depth = 1; print "{"; next }
  in_p {
    line = $0
    o = gsub(/\\{/, "{", line); c = gsub(/\\}/, "}", line)
    depth = depth + o - c
    if (depth <= 0) { sub(/,[ \\t]*$/, "", line); print line; in_p = 0; next }
    print line
  }
' "$RECIPE_FILE")

# Helper to look up a copy's "address port" from COPIES_TABLE.
copy_addr_port() {
  printf '%s\\n' "$COPIES_TABLE" | TARGET="$1" awk '$1 == ENVIRON["TARGET"] { print $2 " " $3; exit }'
}

# Helper to verify a copy name is declared in COPIES_TABLE (and never app).
is_declared_copy() {
  [ "$1" != "app" ] || return 1
  _found=$(copy_addr_port "$1")
  [ -n "$_found" ]
}

${
  lb
    ? ""
    : `# Helper to call opscrew-copy-control on a copy server over WireGuard SSH.
copy_ssh() {
  _cs_addr=$1 _cs_port=$2 _cs_cmd=$3
${p ? POOL_HOST_KEYS : ""}  # -n: ssh would read the list the callers' loops still go through.
  ssh -n ${w ? "-o ServerAliveInterval=5 -o ServerAliveCountMax=6 " : ""}-i "$COPY_KEY" \\
    -o BatchMode=yes \\
    -o StrictHostKeyChecking=${p ? '"$_cs_check"' : "yes"} \\
    -o UserKnownHostsFile="${p ? "$_cs_hosts" : "$KNOWN_HOSTS"}" \\
    -o ConnectTimeout=10 \\
    -p "$_cs_port" \\
    "deploy@$_cs_addr" "$_cs_cmd"
}`
}

# Helper to read prior state fields from STATE_FILE.
PREV_LAST_SCALE_MS=""
PREV_LEASE_HOLDER=""
PREV_LEASE_EXPIRES_MS=""
PREV_CPU_HOT_MS=""
PREV_CPU_COOL_MS=""
PREV_MEM_HOT_MS=""
PREV_MEM_COOL_MS=""
PREV_UNREACHABLE_MS=""
PREV_NO_FIGURES_MS=""
# When a run without a scaling attempt last tried to update the front proxy, unless that worked.
UPSTREAMS_TRIED_MS=""${lb ? '\nPREV_SELF_START_SEEN=""\nNEW_SELF_START_SEEN=""' : ""}

if [ -f "$STATE_FILE" ]; then
  _st_vals=$(awk '
    { buf = buf " " $0 }
    function num(k,   m) {
      if (match(buf, "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*[0-9]+")) {
        m = substr(buf, RSTART, RLENGTH); sub(/^[^:]*:[ \\t\\r\\n]*/, "", m); return m
      }
      return ""
    }
    function str(k,   m) {
      if (match(buf, "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\"[^\\"]*\\"")) {
        m = substr(buf, RSTART, RLENGTH); sub(/^[^:]*:[ \\t\\r\\n]*"/, "", m); sub(/"$/, "", m); return m
      }
      return ""
    }
    END {
      printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n${lb ? "%s\\n" : ""}", \\
        num("lastScaleAtMs"), str("holder"), num("expiresAtMs"), \\
        num("cpuHotSinceMs"), num("cpuCoolSinceMs"), \\
        num("memHotSinceMs"), num("memCoolSinceMs"), \\
        num("unreachableSinceMs"), num("noFiguresSinceMs"), \\
        num("upstreamsTriedAtMs")${lb ? ', str("selfStartSeen")' : ""}
    }
  ' "$STATE_FILE")
  PREV_LAST_SCALE_MS=$(printf '%s\\n' "$_st_vals" | sed -n '1p')
  PREV_LEASE_HOLDER=$(printf '%s\\n' "$_st_vals" | sed -n '2p')
  PREV_LEASE_EXPIRES_MS=$(printf '%s\\n' "$_st_vals" | sed -n '3p')
  PREV_CPU_HOT_MS=$(printf '%s\\n' "$_st_vals" | sed -n '4p')
  PREV_CPU_COOL_MS=$(printf '%s\\n' "$_st_vals" | sed -n '5p')
  PREV_MEM_HOT_MS=$(printf '%s\\n' "$_st_vals" | sed -n '6p')
  PREV_MEM_COOL_MS=$(printf '%s\\n' "$_st_vals" | sed -n '7p')
  PREV_UNREACHABLE_MS=$(printf '%s\\n' "$_st_vals" | sed -n '8p')
  PREV_NO_FIGURES_MS=$(printf '%s\\n' "$_st_vals" | sed -n '9p')
  UPSTREAMS_TRIED_MS=$(printf '%s\\n' "$_st_vals" | sed -n '10p')${
    lb
      ? `\n  PREV_SELF_START_SEEN=$(printf '%s\\n' "$_st_vals" | sed -n '11p')\n  NEW_SELF_START_SEEN="$PREV_SELF_START_SEEN"`
      : ""
  }
fi
NEW_NO_FIGURES_MS="$PREV_NO_FIGURES_MS"

# Format a space-separated list of copy names as a JSON array.
names_to_json_array() {
  _out="["
  _first=1
  for _n in $1; do
    if [ "$_first" -eq 1 ]; then _first=0; else _out="$_out,"; fi
    _out="$_out\\"$_n\\""
  done
  printf '%s]' "$_out"
}

# Atomically write STATE_FILE (0640).
write_state() {
  _ws_active_json=$1
  _ws_last_scale=$2
  _ws_lease_holder=$3
  _ws_lease_exp=$4
  _ws_cpu_hot=$5
  _ws_cpu_cool=$6
  _ws_mem_hot=$7
  _ws_mem_cool=$8
  _ws_unreach=$9

  _ws_tmp=$(mktemp "$CTRL_DIR/.autoscale-state.XXXXXX")
  _ws_extra=""
  if [ -n "$_ws_last_scale" ]; then _ws_extra="$_ws_extra,\\"lastScaleAtMs\\":$_ws_last_scale"; fi
  if [ -n "$_ws_lease_holder" ] && [ -n "$_ws_lease_exp" ]; then
    _ws_esc_lh=$(json_escape "$_ws_lease_holder")
    _ws_extra="$_ws_extra,\\"lease\\":{\\"holder\\":\\"$_ws_esc_lh\\",\\"expiresAtMs\\":$_ws_lease_exp}"
  fi
  if [ -n "$_ws_cpu_hot" ]; then _ws_extra="$_ws_extra,\\"cpuHotSinceMs\\":$_ws_cpu_hot"; fi
  if [ -n "$_ws_cpu_cool" ]; then _ws_extra="$_ws_extra,\\"cpuCoolSinceMs\\":$_ws_cpu_cool"; fi
  if [ -n "$_ws_mem_hot" ]; then _ws_extra="$_ws_extra,\\"memHotSinceMs\\":$_ws_mem_hot"; fi
  if [ -n "$_ws_mem_cool" ]; then _ws_extra="$_ws_extra,\\"memCoolSinceMs\\":$_ws_mem_cool"; fi
  if [ -n "$_ws_unreach" ]; then _ws_extra="$_ws_extra,\\"unreachableSinceMs\\":$_ws_unreach"; fi
  if [ -n "$NEW_NO_FIGURES_MS" ]; then _ws_extra="$_ws_extra,\\"noFiguresSinceMs\\":$NEW_NO_FIGURES_MS"; fi
  if [ -n "$UPSTREAMS_TRIED_MS" ]; then _ws_extra="$_ws_extra,\\"upstreamsTriedAtMs\\":$UPSTREAMS_TRIED_MS"; fi${
    lb
      ? `\n  if [ -n "$NEW_SELF_START_SEEN" ]; then _ws_esc_ss=$(json_escape "$NEW_SELF_START_SEEN"); _ws_extra="$_ws_extra,\\"selfStartSeen\\":\\"$_ws_esc_ss\\""; fi`
      : ""
  }
${w ? WORKERS_STATE_PART : ""}
  printf '{"armed":true,"cooldownSeconds":%s,"activeStatelessCopies":%s%s}\\n' \\
    "$COOLDOWN_SEC" "$_ws_active_json" "$_ws_extra" > "$_ws_tmp"
  chmod 0640 "$_ws_tmp" 2>/dev/null || true
  mv -f "$_ws_tmp" "$STATE_FILE"
}

# Atomically write ACTIVE_FILE (one server name per line, in declared order).
write_active_copies() {
  _wac_tmp=$(mktemp "$CTRL_DIR/.active-copies.XXXXXX")
  : > "$_wac_tmp"
  for _wac_n in $1; do
    printf '%s\\n' "$_wac_n" >> "$_wac_tmp"
  done
  chmod 0640 "$_wac_tmp" 2>/dev/null || true
  mv -f "$_wac_tmp" "$ACTIVE_FILE"
}

if [ ! -f "$COPY_KEY" ] || ${
    // A created server's host key is taken when it first answers.
    p
      ? '{ [ "${OPSCREW_POOL:-no}" != yes ] && [ ! -f "$KNOWN_HOSTS" ]; }'
      : '[ ! -f "$KNOWN_HOSTS" ]'
  }; then
  append_action "refused-state" "Copy-control SSH key or known_hosts is missing on app." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
fi

update_upstreams() {
  if [ ! -f "$START_SCRIPT" ] || ! OPSCREW_CONTROLLER_LOCKED=1 sh "$START_SCRIPT" upstreams >/dev/null 2>&1; then return 1; fi
  UPSTREAMS_TRIED_MS=""
}

# An update may ask for a certificate too, and those are limited: one that failed waits for the cooldown.
upstreams_due() {
  if [ -z "$UPSTREAMS_TRIED_MS" ] || [ "$UPSTREAMS_TRIED_MS" -gt "$NOW_MS" ]; then return 0; fi
  [ $(( (NOW_MS - UPSTREAMS_TRIED_MS) / 1000 )) -ge "$COOLDOWN_SEC" ]
}

${p ? POOL_SETUP : ""}${w ? `${workersObserve(p)}web_observe() {\n` : ""}# 4. Observe live status of every declared copy (ADR 0042 D6: observed, not remembered).
ACTIVE_LIST_FILE_PRESENT=no
FILE_ACTIVE_SET=" "
if [ -f "$ACTIVE_FILE" ]; then
  ACTIVE_LIST_FILE_PRESENT=yes
  while IFS= read -r _al || [ -n "$_al" ]; do
    case "$_al" in ''|-*|*[!a-z0-9-]*) continue ;; esac
    FILE_ACTIVE_SET="\${FILE_ACTIVE_SET}\${_al} "
  done < "$ACTIVE_FILE"
fi

OBSERVED_ACTIVE=""
UNREACHABLE_COPY=""
# A copy that should be off, and that runs or whose server may still be there.
LEFT_COPY=""
_copies_tmp=$(mktemp "$CTRL_DIR/.copies.XXXXXX")
printf '%s\\n' "$COPIES_TABLE" > "$_copies_tmp"

${
  p
    ? POOL_WEB_LOOK
    : lb
      ? `ADOPTED_SELF_START=no
SELF_STARTED_ENTRIES=""
CURRENT_SELF_START_SEEN=""
while IFS=' ' read -r _c_name _c_addr _c_port || [ -n "$_c_name" ]; do
  [ -n "$_c_name" ] || continue
  _c_out=$(copy_ssh "$_c_addr" "$_c_port" status 2>/dev/null) || { if [ -z "$UNREACHABLE_COPY" ]; then UNREACHABLE_COPY="$_c_name"; fi; continue; }
  _c_running=$(printf '%s' "$_c_out" | awk '{ if ($0 ~ /"running"[ \\t]*:[ \\t]*true/) print "true"; else if ($0 ~ /"running"[ \\t]*:[ \\t]*false/) print "false" }')
  if [ "$_c_running" != true ] && [ "$_c_running" != false ]; then
    if [ -z "$UNREACHABLE_COPY" ]; then UNREACHABLE_COPY="$_c_name"; fi
    continue
  fi
  _c_gate=$(printf '%s' "$_c_out" | awk '{ if ($0 ~ /"gate"[ \\t]*:[ \\t]*"closed"/) print "closed"; else print "open" }')
  _c_self_at=$(printf '%s' "$_c_out" | awk '{ if (match($0, /"selfStartedAt"[ \\t]*:[ \\t]*[0-9]+/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*/, "", m); print m } }')
  if [ -n "$_c_self_at" ]; then
    _ss_tok="$_c_name:$_c_self_at"
    CURRENT_SELF_START_SEEN="\${CURRENT_SELF_START_SEEN:+$CURRENT_SELF_START_SEEN }$_ss_tok"
  fi
  if [ "$_c_running" = true ] && [ "$_c_gate" = open ]; then
    OBSERVED_ACTIVE="\${OBSERVED_ACTIVE:+$OBSERVED_ACTIVE }$_c_name"
    if [ "$ACTIVE_LIST_FILE_PRESENT" = yes ]; then
      case "$FILE_ACTIVE_SET" in
        *" $_c_name "*) ;;
        *) ADOPTED_SELF_START=yes ;;
      esac
    fi
    if [ -n "$_c_self_at" ]; then
      _ss_tok="$_c_name:$_c_self_at"
      case " $PREV_SELF_START_SEEN " in
        *" $_ss_tok "*) ;;
        *)
          SELF_STARTED_ENTRIES="\${SELF_STARTED_ENTRIES:+$SELF_STARTED_ENTRIES }$_ss_tok"
          ADOPTED_SELF_START=yes
          ;;
      esac
    fi
  elif [ "$_c_running" = true ] && [ "$_c_gate" = closed ]; then
    LEFT_COPY=$_c_name
  fi
done < "$_copies_tmp"
if [ -z "$UNREACHABLE_COPY" ]; then
  NEW_SELF_START_SEEN="$CURRENT_SELF_START_SEEN"
fi
`
      : `while IFS=' ' read -r _c_name _c_addr _c_port || [ -n "$_c_name" ]; do
  [ -n "$_c_name" ] || continue
  _c_out=$(copy_ssh "$_c_addr" "$_c_port" status 2>/dev/null) || { UNREACHABLE_COPY="$_c_name"; break; }
  _c_running=$(printf '%s' "$_c_out" | awk '{ if ($0 ~ /"running"[ \\t]*:[ \\t]*true/) print "true"; else if ($0 ~ /"running"[ \\t]*:[ \\t]*false/) print "false" }')
  if [ "$_c_running" != true ] && [ "$_c_running" != false ]; then
    UNREACHABLE_COPY="$_c_name"
    break
  fi
  if [ "$_c_running" = true ]; then
    if [ "$ACTIVE_LIST_FILE_PRESENT" = no ]; then
      OBSERVED_ACTIVE="\${OBSERVED_ACTIVE:+$OBSERVED_ACTIVE }$_c_name"
    else
      case "$FILE_ACTIVE_SET" in
        *" $_c_name "*) OBSERVED_ACTIVE="\${OBSERVED_ACTIVE:+$OBSERVED_ACTIVE }$_c_name" ;;
        *) LEFT_COPY=$_c_name ;;
      esac
    fi
  fi
done < "$_copies_tmp"
`
}
if [ -n "$UNREACHABLE_COPY" ]; then
  _unreach_since="\${PREV_UNREACHABLE_MS:-$NOW_MS}"
  _unreach_elapsed=$(( (NOW_MS - _unreach_since) / 1000 ))
  _alert_now=false
  if [ "$_unreach_elapsed" -ge "$COOLDOWN_SEC" ]; then _alert_now=true; fi
  _obs_json=$(names_to_json_array "$OBSERVED_ACTIVE")
  write_state "$_obs_json" "$PREV_LAST_SCALE_MS" "$PREV_LEASE_HOLDER" "$PREV_LEASE_EXPIRES_MS" "$PREV_CPU_HOT_MS" "$PREV_CPU_COOL_MS" "$PREV_MEM_HOT_MS" "$PREV_MEM_COOL_MS" "$_unreach_since"
  append_action "refused-state" "Copy server $UNREACHABLE_COPY did not answer status check.${p ? "$POOL_HINT" : ""}" "" "$_alert_now" "$EXPECTED_RECIPE_SHA"
  ${w ? 'WEB_UNREACH_MS="$_unreach_since"\n  return 0' : "exit 0"}
fi

# Seed active-copies on first run if absent.
if [ "$ACTIVE_LIST_FILE_PRESENT" = no ]; then
  write_active_copies "$OBSERVED_ACTIVE"
fi${
    lb
      ? `
# FR-11204 / FR-11205: adopt copies that self-started while the controller was away and honor the
# usual cooldown before scaling in.
if [ "$ADOPTED_SELF_START" = yes ]; then
  write_active_copies "$OBSERVED_ACTIVE"
  if [ -z "$PREV_LAST_SCALE_MS" ] || [ "$PREV_LAST_SCALE_MS" -lt "$NOW_MS" ]; then
    PREV_LAST_SCALE_MS="$NOW_MS"
  fi
  _ss_obs_json=$(names_to_json_array "$OBSERVED_ACTIVE")
  for _ss_entry in $SELF_STARTED_ENTRIES; do
    _ss_name=\${_ss_entry%%:*}
    _ss_at=\${_ss_entry#*:}
    append_action "self-start" "Copy $_ss_name started itself after 10 minutes without controller contact." "$_ss_obs_json" false "$EXPECTED_RECIPE_SHA" ",\\"selfStartedAt\\":$_ss_at"
  done
fi`
      : ""
  }

${p ? POOL_WEB_BUSY : ""}OBSERVED_TOTAL_COPIES=1
for _oc_n in $OBSERVED_ACTIVE; do
  OBSERVED_TOTAL_COPIES=$((OBSERVED_TOTAL_COPIES + 1))
done

# 5. Sample cpu_percent and memory_percent across app and all active copies (ADR 0042 D8).
_app_cid=$(docker compose -p "$APP" -f "$APP_DIR/compose.yaml" ps -q app 2>/dev/null | head -n 1 || true)
_cpu_vals=""
_mem_vals=""
# The servers that gave no figure for each metric.
_cpu_missing=""
_mem_missing=""

if [ -n "$_app_cid" ]; then
  _app_raw=$(docker stats --no-stream --format '{{.CPUPerc}} {{.MemPerc}}' "$_app_cid" 2>/dev/null | head -n 1 || true)
  _app_cpu=$(printf '%s' "$_app_raw" | awk '{ v=$1; sub(/%$/, "", v); if (v ~ /^[0-9]+(\\.[0-9]+)?$/) print v }')
  _app_mem=$(printf '%s' "$_app_raw" | awk '{ v=$2; sub(/%$/, "", v); if (v ~ /^[0-9]+(\\.[0-9]+)?$/) print v }')
  if [ -n "$_app_cpu" ]; then _cpu_vals="$_app_cpu"; else _cpu_missing=app; fi
  if [ -n "$_app_mem" ]; then _mem_vals="$_app_mem"; else _mem_missing=app; fi
else
  _cpu_missing=app
  _mem_missing=app
fi

for _ac_name in $OBSERVED_ACTIVE; do
  _ap=$(copy_addr_port "$_ac_name")
  _ac_addr=\${_ap% *}
  _ac_port=\${_ap#* }
  _ac_stats=$(copy_ssh "$_ac_addr" "$_ac_port" stats 2>/dev/null || true)
  _ac_cpu=$(printf '%s' "$_ac_stats" | awk '{ if (match($0, /"cpuPercent"[ \\t]*:[ \\t]*[0-9]+(\\.[0-9]+)?/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*/, "", m); print m } }')
  _ac_mem=$(printf '%s' "$_ac_stats" | awk '{ if (match($0, /"memoryPercent"[ \\t]*:[ \\t]*[0-9]+(\\.[0-9]+)?/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*/, "", m); print m } }')
  if [ -n "$_ac_cpu" ]; then _cpu_vals="\${_cpu_vals:+$_cpu_vals }$_ac_cpu"; else _cpu_missing="\${_cpu_missing:+$_cpu_missing }$_ac_name"; fi
  if [ -n "$_ac_mem" ]; then _mem_vals="\${_mem_vals:+$_mem_vals }$_ac_mem"; else _mem_missing="\${_mem_missing:+$_mem_missing }$_ac_name"; fi
done

CPU_AVG=""
MEM_AVG=""
if [ -z "$_cpu_missing" ] && [ -n "$_cpu_vals" ]; then
  CPU_AVG=$(printf '%s\\n' "$_cpu_vals" | awk '{ s=0; for(i=1;i<=NF;i++) s+=$i; printf "%.2f", s/NF }')
fi
if [ -z "$_mem_missing" ] && [ -n "$_mem_vals" ]; then
  MEM_AVG=$(printf '%s\\n' "$_mem_vals" | awk '{ s=0; for(i=1;i<=NF;i++) s+=$i; printf "%.2f", s/NF }')
fi

# Update per-metric sustained timers and build metrics JSON.
NEW_CPU_HOT_MS=""
NEW_CPU_COOL_MS=""
NEW_MEM_HOT_MS=""
NEW_MEM_COOL_MS=""
METRICS_PARTS=""

calc_metric() {
  _cm_name=$1 _cm_avg=$2 _cm_prev_hot=$3 _cm_prev_cool=$4
  _cm_row=$(printf '%s\\n' "$TRIGGERS_TABLE" | TARGET="$_cm_name" awk '$1 == ENVIRON["TARGET"] { print $2 " " $3; exit }')
  [ -n "$_cm_row" ] || return 0
  [ -n "$_cm_avg" ] || return 0
  _cm_hi=\${_cm_row% *}
  _cm_lo=\${_cm_row#* }
  _cm_band=$(awk -v v="$_cm_avg" -v hi="$_cm_hi" -v lo="$_cm_lo" 'BEGIN { if (v > hi) print "hot"; else if (v < lo) print "cool"; else print "steady" }')
  _cm_hot=""
  _cm_cool=""
  _cm_sust=0
  if [ "$_cm_band" = hot ]; then
    _cm_hot="\${_cm_prev_hot:-$NOW_MS}"
    _cm_sust=$(( (NOW_MS - _cm_hot) / 1000 ))
  elif [ "$_cm_band" = cool ]; then
    _cm_cool="\${_cm_prev_cool:-$NOW_MS}"
    _cm_sust=$(( (NOW_MS - _cm_cool) / 1000 ))
  fi
  if [ "$_cm_name" = cpu_percent ]; then
    NEW_CPU_HOT_MS="$_cm_hot"
    NEW_CPU_COOL_MS="$_cm_cool"
  else
    NEW_MEM_HOT_MS="$_cm_hot"
    NEW_MEM_COOL_MS="$_cm_cool"
  fi
  _cm_entry="\\"$_cm_name\\":{\\"value\\":$_cm_avg,\\"sustainedSeconds\\":$_cm_sust}"
  METRICS_PARTS="\${METRICS_PARTS:+$METRICS_PARTS,}$_cm_entry"
}

calc_metric cpu_percent "$CPU_AVG" "$PREV_CPU_HOT_MS" "$PREV_CPU_COOL_MS"
calc_metric memory_percent "$MEM_AVG" "$PREV_MEM_HOT_MS" "$PREV_MEM_COOL_MS"
METRICS_JSON="{$METRICS_PARTS}"

# Without a figure from every server a metric doesn't count, so nothing scales out on it. Say so once
# the servers that do answer would have asked for a copy for the whole cooldown.
no_figures() { # metric, the servers without one, the other servers' figures; prints them when they hold a copy back
  [ -n "$2" ] || return 0
  _nf_high=$(printf '%s\\n' "$TRIGGERS_TABLE" | TARGET="$1" awk '$1 == ENVIRON["TARGET"] { print $2; exit }')
  [ -n "$_nf_high" ] || return 0
  if [ -z "$3" ] || printf '%s\\n' "$3" | awk -v hi="$_nf_high" '{ s = 0; for (i = 1; i <= NF; i++) s += $i; exit !(s / NF > hi) }'; then printf '%s\\n' $2; fi
}
NO_FIGURES=$({ no_figures cpu_percent "$_cpu_missing" "$_cpu_vals"; no_figures memory_percent "$_mem_missing" "$_mem_vals"; } | awk '!seen[$0]++ { printf "%s%s", (n++ ? ", " : ""), $0 }')
NEW_NO_FIGURES_MS=""
NO_FIGURES_SAID=no
if [ -n "$NO_FIGURES" ] && [ "$OBSERVED_TOTAL_COPIES" -lt "$MAX_COPIES" ]; then
  NEW_NO_FIGURES_MS="\${PREV_NO_FIGURES_MS:-$NOW_MS}"
  if [ $(( (NOW_MS - NEW_NO_FIGURES_MS) / 1000 )) -ge "$COOLDOWN_SEC" ]; then
    NO_FIGURES_SAID=yes
    append_action "refused-state" "No CPU or memory figures come from $NO_FIGURES, so the web copies can't scale out. Check that the app's container runs there, then its Docker." "" true "$EXPECTED_RECIPE_SHA"
  fi
fi
${
  w
    ? `WEB_ASKED=yes
}
if [ "$WEB" = yes ]; then web_observe; fi
# Without workers nothing is left to decide.
if [ "$WEB_ASKED$WORKER_NAMES" = no ]; then exit 0; fi
`
    : ""
}
# 6. Acquire/check concurrency lease in STATE_FILE BEFORE calling the decision container (ADR 0042 D6).
STATE_LEASE_HOLDER="$HOLDER"
STATE_LEASE_EXP=$(( NOW_MS + LEASE_TTL_MS ))
OWNED_LEASE=yes
if [ -n "$PREV_LEASE_HOLDER" ] && [ -n "$PREV_LEASE_EXPIRES_MS" ] && [ "$PREV_LEASE_EXPIRES_MS" -gt "$NOW_MS" ] && [ "$PREV_LEASE_HOLDER" != "$HOLDER" ]; then
  STATE_LEASE_HOLDER="$PREV_LEASE_HOLDER"
  STATE_LEASE_EXP="$PREV_LEASE_EXPIRES_MS"
  OWNED_LEASE=no
fi

OBSERVED_JSON=$(names_to_json_array "$OBSERVED_ACTIVE")
write_state "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$STATE_LEASE_HOLDER" "$STATE_LEASE_EXP" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS" ${unreach}

# 7. Invoke isolated decision container (--network none --read-only, no Docker socket, ADR 0042 D2).
_esc_state_lh=$(json_escape "$STATE_LEASE_HOLDER")
_esc_caller_lh=$(json_escape "$HOLDER")
_caller_exp=$(( NOW_MS + LEASE_TTL_MS ))
_last_scale_field=""
if [ -n "$PREV_LAST_SCALE_MS" ]; then _last_scale_field=",\\"lastScaleAtMs\\":$PREV_LAST_SCALE_MS"; fi

${p ? POOL_WEB_AVAILABLE : ""}${w ? `if [ -n "$WORKER_NAMES" ]; then\n${workersRequest(p)}else\n${webRequest}fi\n` : webRequest}
DECISION_OUT=$(printf '%s' "$DECISION_REQ" | docker run --rm -i --network none --read-only \\
  --mount "type=bind,src=$BUNDLE_FILE,dst=/controller-decision.mjs,readonly" \\
  "$NODE_IMAGE" node /controller-decision.mjs 2>/dev/null) || {
  if [ "$OWNED_LEASE" = yes ]; then
    write_state "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "" "" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS" ${unreach}
  fi
  append_action "refused-state" "Decision container failed to evaluate autoscaling policy." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
}

${w ? workersAct(p) : ""}# 8. Parse and independently verify every decision field against the recipe (ADR 0042 D2).
DEC_ACTION=$(printf '%s' "$DECISION_OUT" | awk '{ if (match($0, /"action"[ \\t]*:[ \\t]*"[^"]*"/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*"/, "", m); sub(/"$/, "", m); print m } }')
DEC_REASON=$(printf '%s' "$DECISION_OUT" | awk '{ if (match($0, /"reason"[ \\t]*:[ \\t]*"([^"\\\\]|\\\\.)*"/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*"/, "", m); sub(/"$/, "", m); gsub(/\\\\"/, "\\"", m); gsub(/\\\\\\\\/, "\\\\", m); print m } }')
DEC_ENSURE=$(printf '%s' "$DECISION_OUT" | awk '{ if (match($0, /"ensureCopy"[ \\t]*:[ \\t]*"[^"]*"/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*"/, "", m); sub(/"$/, "", m); print m } }')
DEC_REMOVE=$(printf '%s' "$DECISION_OUT" | awk '{ if (match($0, /"removeCopy"[ \\t]*:[ \\t]*"[^"]*"/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*"/, "", m); sub(/"$/, "", m); print m } }')

release_lease() {
  _rl_active=$1 _rl_last=$2 _rl_ch=$3 _rl_cc=$4 _rl_mh=$5 _rl_mc=$6
  if [ "$OWNED_LEASE" = yes ]; then
    write_state "$_rl_active" "$_rl_last" "" "" "$_rl_ch" "$_rl_cc" "$_rl_mh" "$_rl_mc" ""
  else
    write_state "$_rl_active" "$_rl_last" "$STATE_LEASE_HOLDER" "$STATE_LEASE_EXP" "$_rl_ch" "$_rl_cc" "$_rl_mh" "$_rl_mc" ""
  fi
}

if [ -z "$DEC_ACTION" ]; then
  release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
  append_action "refused-state" "Decision container returned an invalid response." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
fi

# Independent copy-bounds helpers (ADR 0042 D2: decision container is a second check, never the only one).
is_observed_active() {
  case " $OBSERVED_ACTIVE " in
    *" $1 "*) return 0 ;;
    *) return 1 ;;
  esac
}

# The load asks for a copy more or less, so an attempt follows, and says how it ends.
scaling_due() {
  if [ -n "$NEW_CPU_HOT_MS$NEW_MEM_HOT_MS" ]; then
    [ "$OBSERVED_TOTAL_COPIES" -lt "$MAX_COPIES" ]
    return
  fi
  if [ "$ALLOW_SCALE_IN" != true ] || [ "$OBSERVED_TOTAL_COPIES" -le "$MIN_COPIES" ]; then return 1; fi
  [ "$(printf '%s\\n' "$NEW_CPU_COOL_MS" "$NEW_MEM_COOL_MS" | grep -c .)" = "$(printf '%s\\n' "$TRIGGERS_TABLE" | grep -c .)" ]
}

# A long wait leaves its mark in between, so it isn't taken for a controller that stopped.
wait_marked() {
  _wm_left=$1
  while [ "$_wm_left" -gt ${lb ? "60" : "300"} ]; do
    sleep ${lb ? "60" : "300"}
    _wm_left=$((_wm_left - ${lb ? "60" : "300"}))
    mark_run 0 || true${lb ? "\n    touch_all_copies" : ""}
  done
  if [ "$_wm_left" -gt 0 ]; then sleep "$_wm_left"; fi
}

# stop_unused <seconds>: stops the copy that was started and doesn't serve, <seconds> after the front
# proxy surely sends nothing to it. Otherwise it runs on, and its alert stays open.
stop_unused() {
  if ! update_upstreams; then return 0; fi
  wait_marked "$1"
  copy_ssh "$_t_addr" "$_t_port" stop >/dev/null 2>&1 || true
}

${p ? POOL_WEB_ACT : ""}case "$DEC_ACTION" in
  noop|cooldown)
    _closing=no
    # A cooldown only puts off an attempt, perhaps one that failed before. The front proxy may still
    # have another list than this controller, which an update that works puts right.
    if [ "$DEC_ACTION" = noop ] && [ "$NO_FIGURES_SAID$LEFT_COPY" = no ] && ! scaling_due && alert_open${
      w ? ' && ! scaled_worker "$ALERT_WORKER"' : ""
    }${lb ? "" : " && upstreams_due"}; then
      # Noted before the try, so that one cut off counts too.
      _closing=yes${lb ? "" : " UPSTREAMS_TRIED_MS=$NOW_MS"}
    fi
    release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
    if [ "$_closing" = yes ]${lb ? "" : " && update_upstreams"}; then
      close_alert
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
    fi
${p ? "    stop_left\n" : ""}    exit 0
    ;;
  refused-budget)
    release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
    append_action "refused-budget" "\${DEC_REASON:-Scale-out refused by monthlyBudgetCap.}" "" true "$EXPECTED_RECIPE_SHA"
    exit 0
    ;;
  refused-state)
    release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
    append_action "refused-state" "\${DEC_REASON:-Autoscaler refused due to invalid or locked state.}" "" true "$EXPECTED_RECIPE_SHA"
    exit 0
    ;;
  scale-out)
    if ! is_declared_copy "$DEC_ENSURE"; then
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Decision named an undeclared copy for scale-out." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    if is_observed_active "$DEC_ENSURE"; then
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Decision requested scale-out of copy $DEC_ENSURE which is already active." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    if [ $((OBSERVED_TOTAL_COPIES + 1)) -gt "$MAX_COPIES" ]; then
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Decision requested scale-out past approved maxCopies ($MAX_COPIES)." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
${p ? POOL_WEB_CLAIM : ""}    # Write lastScaleAtMs BEFORE acting so cooldown counts from attempt (ADR 0042 D6).
    write_state "$OBSERVED_JSON" "$NOW_MS" "$STATE_LEASE_HOLDER" "$STATE_LEASE_EXP" "" "$NEW_CPU_COOL_MS" "" "$NEW_MEM_COOL_MS" ""
    _ap=$(copy_addr_port "$DEC_ENSURE")
    _t_addr=\${_ap% *}
    _t_port=\${_ap#* }
    # Only the release app runs starts there, by name: a copy that missed a deploy never serves an old one.
    _start_code=0${p ? ' _start_said=""' : ""}
${p ? POOL_WEB_START : ""}    copy_ssh "$_t_addr" "$_t_port" "start $(sed -n 's/^APP_IMAGE=//p' "$APP_DIR/.env" 2>/dev/null | head -n 1)" >/dev/null 2>&1 || _start_code=$?
${p ? "    fi\n" : ""}    if [ "$_start_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
      # A deploy or a hold is at work there and nothing changed: the next run asks again.
      busy_server
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      exit 0
    fi
    if [ "$_start_code" != 0 ]; then
      release_lease "$OBSERVED_JSON" "$NOW_MS" "" "$NEW_CPU_COOL_MS" "" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Starting copy $DEC_ENSURE failed${p ? "${_start_said:+: $_start_said}" : ""}." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    # Wait for copy health check through its app-proxy (ADR 0042 D8): 30 attempts, or as long as
    # the plan's deploy.healthTimeoutSeconds.
    _health_url="http://\${_t_addr}:\${COPY_PROXY_PORT}\${HEALTH_PATH}"
    _healthy=0
    _attempt=0
    if [ -n "$HEALTH_TIMEOUT_SEC" ]; then _health_until=$(( $(date +%s) + HEALTH_TIMEOUT_SEC )); fi
    while if [ -n "$HEALTH_TIMEOUT_SEC" ]; then [ "$(date +%s)" -lt "$_health_until" ]; else [ "$_attempt" -lt 30 ]; fi; do
      if [ -n "$PRIMARY_HOST" ]; then
        if curl -fsS --max-time 5 -H "Host: $PRIMARY_HOST" "$_health_url" >/dev/null 2>&1; then _healthy=1; break; fi
      else
        if curl -fsS --max-time 5 "$_health_url" >/dev/null 2>&1; then _healthy=1; break; fi
      fi
      _attempt=$((_attempt + 1))
      if [ $((_attempt % 40)) -eq 0 ]; then mark_run 0 || true; fi${
        lb ? "\n      if [ $((_attempt % 30)) -eq 0 ]; then touch_all_copies; fi" : ""
      }
      sleep 2
    done
    if [ "$_healthy" -ne 1 ]; then
      release_lease "$OBSERVED_JSON" "$NOW_MS" "" "$NEW_CPU_COOL_MS" "" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Copy $DEC_ENSURE did not pass health check after start." "" true "$EXPECTED_RECIPE_SHA"
      ${lb ? 'copy_ssh "$_t_addr" "$_t_port" stop >/dev/null 2>&1 || true' : "stop_unused 0"}
      exit 1
    fi
    ${
      lb
        ? `# Open the health gate on the copy so the provider load balancer admits it (FR-11203).
    _gate_code=0
    copy_ssh "$_t_addr" "$_t_port" gate-open >/dev/null 2>&1 || _gate_code=$?
    if [ "$_gate_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
      busy_server
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      exit 0
    fi
    if [ "$_gate_code" != 0 ]; then
      copy_ssh "$_t_addr" "$_t_port" stop >/dev/null 2>&1 || true
      release_lease "$OBSERVED_JSON" "$NOW_MS" "" "$NEW_CPU_COOL_MS" "" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Opening health gate for copy $DEC_ENSURE failed." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    NEXT_ACTIVE=""
    while IFS=' ' read -r _dn _da _dp || [ -n "$_dn" ]; do
      [ -n "$_dn" ] || continue
      if [ "$_dn" = "$DEC_ENSURE" ]; then
        NEXT_ACTIVE="\${NEXT_ACTIVE:+$NEXT_ACTIVE }$_dn"
      else
        case " $OBSERVED_ACTIVE " in
          *" $_dn "*) NEXT_ACTIVE="\${NEXT_ACTIVE:+$NEXT_ACTIVE }$_dn" ;;
        esac
      fi
    done < "$_copies_tmp"
    write_active_copies "$NEXT_ACTIVE"`
        : `# Add copy to active-copies in declared order and reload front edge via start.sh upstreams.
    NEXT_ACTIVE=""
    while IFS=' ' read -r _dn _da _dp || [ -n "$_dn" ]; do
      [ -n "$_dn" ] || continue
      if [ "$_dn" = "$DEC_ENSURE" ]; then
        NEXT_ACTIVE="\${NEXT_ACTIVE:+$NEXT_ACTIVE }$_dn"
      else
        case " $OBSERVED_ACTIVE " in
          *" $_dn "*) NEXT_ACTIVE="\${NEXT_ACTIVE:+$NEXT_ACTIVE }$_dn" ;;
        esac
      fi
    done < "$_copies_tmp"
    write_active_copies "$NEXT_ACTIVE"
    if ! update_upstreams; then
      write_active_copies "$OBSERVED_ACTIVE"
      release_lease "$OBSERVED_JSON" "$NOW_MS" "" "$NEW_CPU_COOL_MS" "" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Updating front upstreams for copy $DEC_ENSURE failed; reverted active-copies." "" true "$EXPECTED_RECIPE_SHA"
      stop_unused $(( DRAIN_SEC + 2 * HEALTH_INTERVAL_SEC ))
      exit 1
    fi`
    }
    NEXT_JSON=$(names_to_json_array "$NEXT_ACTIVE")
    release_lease "$NEXT_JSON" "$NOW_MS" "" "" "" ""
    append_action "scale-out" "\${DEC_REASON:-Scaled out copy $DEC_ENSURE.}" "$NEXT_JSON" false "$EXPECTED_RECIPE_SHA"
    exit 0
    ;;
  scale-in)
    if ${p ? '{ [ "$REPLACING" = no ] && [ "$ALLOW_SCALE_IN" != true ]; }' : '[ "$ALLOW_SCALE_IN" != true ]'} || ! is_declared_copy "$DEC_REMOVE"; then
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Decision requested scale-in outside approved recipe bounds." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    if ! is_observed_active "$DEC_REMOVE"; then
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Decision requested scale-in of copy $DEC_REMOVE which is not active." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    if ${p ? '[ "$REPLACING" = no ] && ' : ""}[ $((OBSERVED_TOTAL_COPIES - 1)) -lt "$MIN_COPIES" ]; then
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      append_action "refused-state" "Decision requested scale-in below approved minCopies ($MIN_COPIES)." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    # Write lastScaleAtMs BEFORE acting (ADR 0042 D6).
    write_state "$OBSERVED_JSON" "$NOW_MS" "$STATE_LEASE_HOLDER" "$STATE_LEASE_EXP" "$NEW_CPU_HOT_MS" "" "$NEW_MEM_HOT_MS" "" ""
    ${
      lb
        ? `_ap=$(copy_addr_port "$DEC_REMOVE")
    _t_addr=\${_ap% *}
    _t_port=\${_ap#* }
    # 1. Close health gate first so the provider load balancer stops sending new traffic (FR-11203, D3).
    _gate_code=0
    copy_ssh "$_t_addr" "$_t_port" gate-close >/dev/null 2>&1 || _gate_code=$?
    if [ "$_gate_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
      busy_server
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      exit 0
    fi
    if [ "$_gate_code" != 0 ]; then
      release_lease "$OBSERVED_JSON" "$NOW_MS" "$NEW_CPU_HOT_MS" "" "$NEW_MEM_HOT_MS" ""
      append_action "refused-state" "Closing health gate for copy $DEC_REMOVE failed." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    NEXT_ACTIVE=""
    for _on in $OBSERVED_ACTIVE; do
      [ "$_on" = "$DEC_REMOVE" ] && continue
      NEXT_ACTIVE="\${NEXT_ACTIVE:+$NEXT_ACTIVE }$_on"
    done
    write_active_copies "$NEXT_ACTIVE"
    # 2. Wait for the provider balancer's health check (interval * retries) plus drain time (D3).
    wait_marked $(( HEALTH_INTERVAL_SEC * HEALTH_RETRIES + DRAIN_SEC ))
    # 3. Stop copy via opscrew-copy-control.
    _stop_code=0
    copy_ssh "$_t_addr" "$_t_port" stop >/dev/null 2>&1 || _stop_code=$?
    if [ "$_stop_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
      copy_ssh "$_t_addr" "$_t_port" gate-open >/dev/null 2>&1 || true
      write_active_copies "$OBSERVED_ACTIVE"
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      busy_server
      exit 0
    fi`
        : `# 1. Remove copy from active-copies and reload front edge via start.sh upstreams (ADR 0042 D8).
    NEXT_ACTIVE=""
    for _on in $OBSERVED_ACTIVE; do
      [ "$_on" = "$DEC_REMOVE" ] && continue
      NEXT_ACTIVE="\${NEXT_ACTIVE:+$NEXT_ACTIVE }$_on"
    done
    write_active_copies "$NEXT_ACTIVE"
    if ! update_upstreams; then
      write_active_copies "$OBSERVED_ACTIVE"
      release_lease "$OBSERVED_JSON" "$NOW_MS" "$NEW_CPU_HOT_MS" "" "$NEW_MEM_HOT_MS" ""
      append_action "refused-state" "Removing copy $DEC_REMOVE from front upstreams failed; reverted active-copies." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    # 2. Drain: wait deploy.drainSeconds + 2 * healthCheckIntervalSeconds (ADR 0042 D8).
    wait_marked $(( DRAIN_SEC + 2 * HEALTH_INTERVAL_SEC ))
    # 3. Stop copy via opscrew-copy-control.
    _ap=$(copy_addr_port "$DEC_REMOVE")
    _t_addr=\${_ap% *}
    _t_port=\${_ap#* }
    _stop_code=0
    copy_ssh "$_t_addr" "$_t_port" stop >/dev/null 2>&1 || _stop_code=$?
    if [ "$_stop_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
      # A deploy or a hold is at work there, so the copy still runs: it goes back behind the edge.
      write_active_copies "$OBSERVED_ACTIVE"
      if ! OPSCREW_CONTROLLER_LOCKED=1 sh "$START_SCRIPT" upstreams >/dev/null 2>&1; then
        release_lease "$OBSERVED_JSON" "$NOW_MS" "$NEW_CPU_HOT_MS" "" "$NEW_MEM_HOT_MS" ""
        append_action "refused-state" "Copy $DEC_REMOVE keeps running, as a deploy or a hold is at work there, but putting it back in the front upstreams failed. The next deploy puts it back." "" true "$EXPECTED_RECIPE_SHA"
        exit 1
      fi
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      busy_server
      exit 0
    fi`
    }
    if [ "$_stop_code" != 0 ]; then
      release_lease "$(names_to_json_array "$NEXT_ACTIVE")" "$NOW_MS" "$NEW_CPU_HOT_MS" "" "$NEW_MEM_HOT_MS" ""
      append_action "refused-state" "Stopping drained copy $DEC_REMOVE failed." "" true "$EXPECTED_RECIPE_SHA"
      exit 1
    fi
    NEXT_JSON=$(names_to_json_array "$NEXT_ACTIVE")
    release_lease "$NEXT_JSON" "$NOW_MS" "" "" "" ""
    append_action "scale-in" "\${DEC_REASON:-Drained and stopped copy $DEC_REMOVE.}" "$NEXT_JSON" false "$EXPECTED_RECIPE_SHA"
    exit 0
    ;;
  *)
    release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
    append_action "refused-state" "Decision container returned an unexpected action." "" true "$EXPECTED_RECIPE_SHA"
    exit 1
    ;;
esac${w ? WORKERS_END : "\n"}`;
}

/** What the plan's controller scales, which decides the script's text and version. */
export interface AutoscaleScriptOptions {
  workers?: boolean;
  /** The copies run on servers made on demand. */
  pool?: boolean;
  /** Kept web copies sit behind a provider's load balancer with the health gate (Feature 112). */
  providerLb?: boolean;
}

/**
 * The version of the script for a recipe. No other app on the server can need another one: a controller
 * is refused where `/srv/apps` holds another app (`controllerInstallIssues`, ADR 0042 D4).
 */
function autoscaleScriptVersion(o: AutoscaleScriptOptions): number {
  if (o.providerLb === true) return AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION;
  if (o.pool === true) return AUTOSCALE_POOL_SCRIPT_VERSION;
  return o.workers === true ? AUTOSCALE_WORKERS_SCRIPT_VERSION : AUTOSCALE_SCRIPT_VERSION;
}

/** SHA-256 hashes of the autoscale controller's shared files rendered by this OpsCrew version. */
export function autoscaleFileHashes(o: AutoscaleScriptOptions = {}) {
  return {
    script: sha256Hex(renderAutoscaleScript(o)),
    bundle: CONTROLLER_DECISION_SHA256,
    service: sha256Hex(AUTOSCALE_SERVICE_TEXT),
    timer: sha256Hex(AUTOSCALE_TIMER_TEXT),
  };
}

/**
 * Read-only inspection snippet run as root (or through Docker on cloud VPS) to inspect installed
 * autoscale shared files and per-app instances (drop-ins, recipe, timer state).
 */
export const AUTOSCALE_INSPECT_SNIPPET = `
stat_hash() {
  if [ -f "$1" ] && [ ! -L "$1" ]; then
    printf '%s %s %s\\n' "$(stat -c '%a' "$1" 2>/dev/null)" "$(stat -c '%U' "$1" 2>/dev/null)" "$(sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1)"
  fi
}
if [ -f "${AUTOSCALE_SCRIPT}" ] && [ ! -L "${AUTOSCALE_SCRIPT}" ]; then
  v=$(sed -n '2s/^# opscrew-autoscale version \\([0-9][0-9]*\\)$/\\1/p' "${AUTOSCALE_SCRIPT}")
  [ -n "$v" ] && echo "version $v"
  s=$(stat_hash "${AUTOSCALE_SCRIPT}"); [ -n "$s" ] && echo "script $s"
fi
s=$(stat_hash "${CONTROLLER_DECISION_BUNDLE}"); [ -n "$s" ] && echo "bundle $s"
s=$(stat_hash "${AUTOSCALE_SERVICE_UNIT}"); [ -n "$s" ] && echo "service $s"
s=$(stat_hash "${AUTOSCALE_TIMER_UNIT}"); [ -n "$s" ] && echo "timer $s"
apps=''
for d in /etc/systemd/system/opscrew-autoscale@*.service.d ${APPS_DIR}/*/.controllers/autoscale.json; do
  [ -e "$d" ] || continue
  case "$d" in
    /etc/systemd/system/opscrew-autoscale@*.service.d)
      a=\${d#/etc/systemd/system/opscrew-autoscale@}
      a=\${a%.service.d}
      ;;
    ${APPS_DIR}/*/.controllers/autoscale.json)
      a=\${d#${APPS_DIR}/}
      a=\${a%/.controllers/autoscale.json}
      ;;
    *) continue ;;
  esac
  case "$a" in ''|-*|*[!a-z0-9-]*) continue ;; esac
  case " $apps " in *" $a "*) ;; *) apps="$apps $a" ;; esac
done
for a in $apps; do
  echo "app $a"
  s=$(stat_hash "/etc/systemd/system/opscrew-autoscale@$a.service.d/recipe.conf"); [ -n "$s" ] && echo "app $a dropIn $s"
  s=$(stat_hash "/etc/systemd/system/opscrew-autoscale@$a.timer.d/interval.conf"); [ -n "$s" ] && echo "app $a timerDropIn $s"
  s=$(stat_hash "${APPS_DIR}/$a/.controllers/autoscale.json"); [ -n "$s" ] && echo "app $a recipe $s"
  en=no; ac=no
  if systemctl is-enabled --quiet "opscrew-autoscale@$a.timer" 2>/dev/null; then en=yes; fi
  if systemctl is-active --quiet "opscrew-autoscale@$a.timer" 2>/dev/null; then ac=yes; fi
  echo "app $a timer $en $ac"
done
${POOL_INSPECT_SNIPPET}
`.trim();

function parseHashedFile(rest: string): { mode: string; owner: string; sha256: string } | null {
  const parts = rest.trim().split(/\s+/);
  if (parts.length !== 3) return null;
  const [mode, owner, sha256] = parts;
  if (!mode || !owner || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  return { mode, owner, sha256 };
}

/** Parses stdout of {@link AUTOSCALE_INSPECT_SNIPPET} into validated {@link AutoscaleFacts}. */
export function parseAutoscaleFacts(text: string): AutoscaleFacts {
  let version: number | null = null;
  let script: AutoscaleFacts["script"] = null;
  let bundle: AutoscaleFacts["bundle"] = null;
  let service: AutoscaleFacts["service"] = null;
  let timer: AutoscaleFacts["timer"] = null;
  const instances = new Map<string, AutoscaleFacts["instances"][number]>();

  const ensureApp = (app: string) => {
    let item = instances.get(app);
    if (item === undefined) {
      item = {
        app,
        dropIn: null,
        timerDropIn: null,
        recipe: null,
        timer: { enabled: false, active: false },
      };
      instances.set(app, item);
    }
    return item;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.startsWith("version ")) {
      const n = Number(line.slice("version ".length).trim());
      if (Number.isInteger(n) && n > 0) version = n;
    } else if (line.startsWith("script ")) {
      script = parseHashedFile(line.slice("script ".length));
    } else if (line.startsWith("bundle ")) {
      bundle = parseHashedFile(line.slice("bundle ".length));
    } else if (line.startsWith("service ")) {
      service = parseHashedFile(line.slice("service ".length));
    } else if (line.startsWith("timer ")) {
      timer = parseHashedFile(line.slice("timer ".length));
    } else if (line.startsWith("app ")) {
      const rest = line.slice("app ".length).trim();
      const sp = rest.indexOf(" ");
      const app = sp === -1 ? rest : rest.slice(0, sp);
      if (!AppNameSchema.safeParse(app).success) continue;
      const item = ensureApp(app);
      if (sp === -1) continue;
      const sub = rest.slice(sp + 1).trim();
      if (sub.startsWith("dropIn ")) {
        item.dropIn = parseHashedFile(sub.slice("dropIn ".length));
      } else if (sub.startsWith("timerDropIn ")) {
        item.timerDropIn = parseHashedFile(sub.slice("timerDropIn ".length));
      } else if (sub.startsWith("recipe ")) {
        item.recipe = parseHashedFile(sub.slice("recipe ".length));
      } else if (sub.startsWith("timer ")) {
        const [en, ac] = sub.slice("timer ".length).trim().split(/\s+/);
        item.timer = { enabled: en === "yes", active: ac === "yes" };
      }
    }
  }

  return AutoscaleFactsSchema.parse({
    version,
    script,
    bundle,
    service,
    timer,
    instances: [...instances.values()].sort((a, b) => a.app.localeCompare(b.app)),
    pool: parsePoolFacts(text),
  });
}

/** Runs read-only inspection of the autoscale controller on `remote` (cloud or own server). */
export async function inspectAutoscale(
  remote: RemoteExec,
  privilege: HostPrivilege = "root",
  rootImage?: string,
): Promise<AutoscaleFacts> {
  const script = buildScript("autoscale.inspect", {}, AUTOSCALE_INSPECT_SNIPPET, {
    tolerant: true,
  });
  const res = await readAsRoot(
    remote,
    privilege,
    rootImage,
    script,
    "OpsCrew could not inspect the autoscaling controller on the server.",
  );
  return parseAutoscaleFacts(res.stdout);
}

/**
 * `PlanCopies` as a step carries it: the extra servers, space-separated, and per worker
 * `<worker>:<server>,<server>`. Both or neither.
 */
const PLAN_COPIES_PARAMS = {
  planServers: z
    .string()
    .regex(/^([a-z][a-z0-9-]*( [a-z][a-z0-9-]*)*)?$/)
    .optional(),
  planWorkers: z
    .string()
    .regex(/^([a-z][a-z0-9-]*:[a-z0-9,-]*( [a-z][a-z0-9-]*:[a-z0-9,-]*)*)?$/)
    .optional(),
};

function planCopiesParams(copies: PlanCopies | undefined): Record<string, string> {
  if (copies === undefined) return {};
  return {
    planServers: copies.servers.join(" "),
    planWorkers: Object.entries(copies.workers)
      .map(([worker, servers]) => `${worker}:${servers.join(",")}`)
      .join(" "),
  };
}

/** The same for a step's scripts. */
function planCopiesScriptParams(p: {
  planServers?: string | undefined;
  planWorkers?: string | undefined;
}) {
  return {
    PLAN_KNOWN: p.planWorkers === undefined ? "no" : "yes",
    PLAN_SERVERS: p.planServers ?? "",
    PLAN_WORKERS: p.planWorkers ?? "",
  };
}

/** Validated install step params of a controller that scales the web copies. */
const WebInstallParamsSchema = z.strictObject({
  app: AppNameSchema,
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,15}$/),
  server: ServerNameSchema,
  billing: z.enum(["per-copy", "kept"]),
  statelessCopies: z.string().min(1),
  minCopies: z.number().int().min(1).max(50),
  maxCopies: z.number().int().min(1).max(50),
  cooldownSeconds: z.number().int().min(60).max(86_400),
  triggersJson: z.string().min(2),
  budgetAmount: z.number().finite().positive(),
  budgetCurrency: z.enum(["EUR", "USD"]),
  allowScaleInRemoval: z.boolean(),
  pricingJson: z.string().min(2),
  pricingAsOf: z.string().min(1),
  copiesJson: z.string().min(2),
  drainSeconds: z.number().int().min(0).max(3600),
  healthCheckPath: z.string().startsWith("/"),
  healthCheckIntervalSeconds: z.number().int().min(5).max(300),
  healthCheckRetries: z.number().int().min(1).max(10).optional(),
  loadBalancerKind: z.enum(["edge", "provider"]).optional(),
  healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional(),
  primaryHost: z.string().optional(),
  copyKeySha256: Sha256Schema,
  knownHostsSha256: Sha256Schema.optional(),
  knownHostsB64: z.string().optional(),
  timerIntervalSec: z.number().int().min(10).max(3600),
  nodeImage: z.string().regex(PINNED_IMAGE_RE),
  scriptVersion: z.number().int().positive(),
  scriptSha256: Sha256Schema,
  bundleVersion: z.string().min(1),
  bundleSha256: Sha256Schema,
  serviceSha256: Sha256Schema,
  timerSha256: Sha256Schema,
  recipeSha256: Sha256Schema,
  /** The desired `workers` section as JSON (feature 100). */
  workersJson: z.string().min(2).optional(),
  /** The copies run on servers made on demand, which the plan's `pool` step has: the app's interface. */
  onDemand: z
    .string()
    .regex(/^wg-opscrew\d{1,5}$/)
    .optional(),
  ...PLAN_COPIES_PARAMS,
});

/** Validated `autoscale` install step params (every bound hashed into `hostPlanHash`, ADR 0042 D10). */
export const AutoscaleInstallParamsSchema = z.union([
  WebInstallParamsSchema,
  WebInstallParamsSchema.pick({
    app: true,
    environment: true,
    server: true,
    copyKeySha256: true,
    knownHostsSha256: true,
    knownHostsB64: true,
    timerIntervalSec: true,
    nodeImage: true,
    scriptVersion: true,
    scriptSha256: true,
    bundleVersion: true,
    bundleSha256: true,
    serviceSha256: true,
    timerSha256: true,
    recipeSha256: true,
    onDemand: true,
    planServers: true,
    planWorkers: true,
  }).extend({ workersJson: z.string().min(2) }),
]);

export const AutoscaleRemoveParamsSchema = z.strictObject({
  remove: z.literal(true),
  apps: z.string(),
  shared: z.boolean(),
  ...PLAN_COPIES_PARAMS,
});

function fileOk(
  fact: { mode: string; owner: string; sha256: string } | null | undefined,
  mode: string,
  sha256: string,
): boolean {
  return (
    fact !== null &&
    fact !== undefined &&
    fact.mode === mode &&
    fact.owner === "root" &&
    fact.sha256 === sha256
  );
}

function hasInstalledAutoscale(facts: AutoscaleFacts | undefined, app: string): boolean {
  const inst = facts?.instances.find((item) => item.app === app);
  if (inst === undefined) return false;
  return (
    inst.dropIn !== null ||
    inst.timerDropIn !== null ||
    inst.recipe !== null ||
    inst.timer.enabled ||
    inst.timer.active
  );
}

/** Builds the pinned `known_hosts` text for copy servers (when host keys are provided). */
function knownHostsText(desired: DesiredAutoscale): string | undefined {
  const lines = [...(scalesWeb(desired) ? desired.copies : []), ...(desired.workers?.servers ?? [])]
    .map((c) => c.hostKey?.trim())
    .filter((line): line is string => line !== undefined && line.length > 0);
  return lines.length > 0 ? `${lines.join("\n")}\n` : undefined;
}

/** The install step's params that only a controller of the web copies has. */
function webStepParams(parsed: DesiredWebAutoscale) {
  const copiesStripped = parsed.copies.map(({ name, address, sshPort }) => ({
    name,
    address,
    sshPort,
  }));
  const pricingStripped =
    parsed.pricing.billing === "kept"
      ? {
          billing: "kept" as const,
          provider: parsed.pricing.provider,
          serverType: parsed.pricing.serverType,
          monthlyTotal: parsed.pricing.monthlyTotal,
          currency: parsed.pricing.currency,
        }
      : {
          billing: "per-copy" as const,
          provider: parsed.pricing.provider,
          serverType: parsed.pricing.serverType,
          unitMonthlyCost: parsed.pricing.unitMonthlyCost,
          fixedMonthlyCost: parsed.pricing.fixedMonthlyCost,
          currency: parsed.pricing.currency,
        };
  return {
    billing: parsed.billing,
    statelessCopies: parsed.statelessCopies.join(" "),
    minCopies: parsed.minCopies,
    maxCopies: parsed.maxCopies,
    cooldownSeconds: parsed.cooldownSeconds,
    triggersJson: JSON.stringify(parsed.triggers),
    budgetAmount: parsed.monthlyBudgetCap.amount,
    budgetCurrency: parsed.monthlyBudgetCap.currency,
    allowScaleInRemoval: parsed.allowScaleInRemoval,
    pricingJson: JSON.stringify(pricingStripped),
    pricingAsOf: parsed.pricing.asOf,
    copiesJson: JSON.stringify(copiesStripped),
    drainSeconds: parsed.drainSeconds,
    healthCheckPath: parsed.healthCheckPath,
    healthCheckIntervalSeconds: parsed.healthCheckIntervalSeconds,
    ...(parsed.loadBalancerKind === "provider"
      ? {
          loadBalancerKind: "provider" as const,
          healthCheckRetries: parsed.healthCheckRetries ?? 3,
        }
      : {}),
    ...(parsed.healthTimeoutSeconds === undefined
      ? {}
      : { healthTimeoutSeconds: parsed.healthTimeoutSeconds }),
    ...(parsed.primaryHost !== undefined ? { primaryHost: parsed.primaryHost } : {}),
  };
}

/** The desired `workers` as the step carries them: without the host keys, which it holds apart. */
function workersStepParam(workers: DesiredWorkerScaling): string {
  return JSON.stringify({
    ...workers,
    servers: workers.servers.map(({ name, address, sshPort }) => ({ name, address, sshPort })),
  });
}

/** Plans the `autoscale` step on `app` for `planHost` (`DesiredHost.autoscale`) or standalone `planAutoscale`. */
export function autoscaleStep(
  facts: AutoscaleFacts | undefined,
  app: string,
  desired: DesiredAutoscale | undefined,
  planCopies?: PlanCopies,
): HostStep | undefined {
  if (desired === undefined) {
    if (!hasInstalledAutoscale(facts, app)) return undefined;
    const otherApps = (facts?.instances ?? []).filter((item) => item.app !== app);
    return {
      id: "autoscale",
      title: `Remove the bounded autoscaling controller for ${app}`,
      scope: "app",
      state: "change",
      reason:
        "scaling.autoscale is not enabled in the plan; stops and removes the autoscaling timer, drop-ins, recipe, and state (keeping actions.log), starts any stopped copies that the plan still has, and restores all web copies to the front upstreams. If an earlier plan scaled a worker, its copy stops after its current job on each server where this plan no longer has it.",
      params: {
        remove: true,
        apps: app,
        shared: otherApps.length === 0,
        ...planCopiesParams(planCopies),
      },
    };
  }

  const parsed = DesiredAutoscaleSchema.parse(desired);
  const script: AutoscaleScriptOptions = {
    workers: parsed.workers !== undefined,
    pool: parsed.pool !== undefined,
    ...(scalesWeb(parsed) && parsed.loadBalancerKind === "provider" ? { providerLb: true } : {}),
  };
  const hashes = autoscaleFileHashes(script);
  const recipe = autoscaleRecipeText(app, parsed);
  const recipeSha256 = sha256Hex(recipe);
  const dropInSha = sha256Hex(
    autoscaleServiceDropInText({
      app,
      recipeSha256,
      bundleSha256: hashes.bundle,
      copyKeySha256: parsed.copyKeySha256,
      nodeImage: parsed.nodeImage,
      workers: script.workers,
      ...(parsed.pool === undefined ? {} : { pool: { interface: parsed.pool.created.interface } }),
      ...(scalesWeb(parsed) ? { healthTimeoutSeconds: parsed.healthTimeoutSeconds } : {}),
    }),
  );
  const timerDropInSha = sha256Hex(autoscaleTimerDropInText(app, parsed.timerIntervalSec));
  const kh = knownHostsText(parsed);
  const khSha = kh !== undefined ? sha256Hex(kh) : undefined;

  const inst = facts?.instances.find((item) => item.app === app);
  const web = scalesWeb(parsed) ? webStepParams(parsed) : undefined;
  const bounds = [
    ...(scalesWeb(parsed)
      ? [
          `${parsed.minCopies}..${parsed.maxCopies} copies, cap ${parsed.monthlyBudgetCap.amount} ${parsed.monthlyBudgetCap.currency}/mo`,
        ]
      : []),
    ...(parsed.workers?.policy.workers ?? []).map(
      (entry) => `worker ${entry.worker} ${entry.minCopies}..${entry.maxCopies}`,
    ),
  ];
  const title = `Install bounded autoscaling controller for ${app} (${bounds.join("; ")})`;
  const params = {
    app,
    environment: parsed.environment,
    server: parsed.server,
    ...web,
    copyKeySha256: parsed.copyKeySha256,
    ...(kh !== undefined && khSha !== undefined
      ? {
          knownHostsSha256: khSha,
          knownHostsB64: Buffer.from(kh, "utf8").toString("base64"),
        }
      : {}),
    timerIntervalSec: parsed.timerIntervalSec,
    nodeImage: parsed.nodeImage,
    scriptVersion: autoscaleScriptVersion(script),
    scriptSha256: hashes.script,
    bundleVersion: CONTROLLER_DECISION_VERSION,
    bundleSha256: hashes.bundle,
    serviceSha256: hashes.service,
    timerSha256: hashes.timer,
    recipeSha256,
    ...(parsed.workers !== undefined ? { workersJson: workersStepParam(parsed.workers) } : {}),
    ...(parsed.pool === undefined ? {} : { onDemand: parsed.pool.created.interface }),
    ...planCopiesParams(parsed.planCopies),
  };

  if (
    facts !== undefined &&
    facts.version !== null &&
    facts.version > AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION
  ) {
    return {
      id: "autoscale",
      title,
      scope: "app",
      state: "blocked",
      reason: `The server already runs autoscaling controller v${facts.version}, which is newer than this OpsCrew CLI (v${AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION}). Upgrade OpsCrew before updating the controller so the unit hashes match the installed bundle.`,
      params,
    };
  }

  const sharedOk =
    facts !== undefined &&
    fileOk(facts.script, "755", hashes.script) &&
    fileOk(facts.bundle, "644", hashes.bundle) &&
    fileOk(facts.service, "644", hashes.service) &&
    fileOk(facts.timer, "644", hashes.timer);
  const instOk =
    inst !== undefined &&
    fileOk(inst.dropIn, "644", dropInSha) &&
    fileOk(inst.timerDropIn, "644", timerDropInSha) &&
    fileOk(inst.recipe, "644", recipeSha256) &&
    inst.timer.enabled &&
    inst.timer.active;

  return {
    id: "autoscale",
    title,
    scope: "app",
    state: sharedOk && instOk ? "in-place" : "change",
    reason:
      sharedOk && instOk
        ? "Autoscaling controller units, drop-ins, bundle, and hashed recipe are already in place."
        : `Installs ${AUTOSCALE_SCRIPT}, ${CONTROLLER_DECISION_BUNDLE}, systemd timer (${parsed.timerIntervalSec}s), root-owned hash drop-in, and ${autoscaleRecipePath(app)} for ${[
            ...(scalesWeb(parsed)
              ? [`stateless copies [${parsed.statelessCopies.join(", ")}]`]
              : []),
            ...(parsed.workers !== undefined
              ? [`workers [${parsed.workers.policy.workers.map((e) => e.worker).join(", ")}]`]
              : []),
          ].join(" and ")}.${
            parsed.workers !== undefined && inst !== undefined
              ? " A worker's copy on a server where the plan no longer has it stops after its current job; the other stopped copies of a worker that is no longer scaled start again."
              : ""
          }`,
    params,
  };
}

/** Teardown step removing `app`'s autoscale controller (keeping `actions.log`, ADR 0042 D10). */
export function autoscaleTeardownStep(facts: HostFacts, app: string): HostStep | undefined {
  return autoscaleStep(facts.autoscale, app, undefined);
}

/** Undo step removing any leftover autoscale controller instances and shared files. */
export function autoscaleUndoStep(facts: HostFacts): HostStep | undefined {
  const auto = facts.autoscale;
  if (auto === undefined) return undefined;
  const apps = auto.instances.map((item) => item.app);
  const hasShared = auto.script !== null || auto.service !== null || auto.timer !== null;
  if (apps.length === 0 && !hasShared) return undefined;
  return {
    id: "autoscale",
    title: "Remove leftover bounded autoscaling controller files",
    scope: "shared",
    state: "change",
    reason: "Removes leftover OpsCrew autoscaling controller units, scripts, and recipes.",
    params: {
      remove: true,
      apps: apps.join(" "),
      shared: true,
    },
  };
}

/** The step that installs the pool's program; undefined for copies on servers that stay. */
export function poolStepOf(
  facts: AutoscaleFacts | undefined,
  app: string,
  desired: DesiredAutoscale,
): HostStep | undefined {
  const { environment, nodeImage, pool } = desired;
  if (pool === undefined) return undefined;
  return poolControllerStep(facts, { app, environment, nodeImage, desired: pool });
}

/** Options for {@link planAutoscale}. */
export interface PlanAutoscaleOptions {
  app: string;
  desired?: DesiredAutoscale | undefined;
  remove?: boolean | undefined;
  facts?: AutoscaleFacts | undefined;
  /** Where the plan has its workers, for a removal (an install has it in `desired`). */
  planCopies?: PlanCopies | undefined;
  /**
   * The pool's step alone, which makes the created servers' keys. The app's servers learn those
   * before the first server is made.
   */
  only?: "pool" | undefined;
  /**
   * What the provider has of the pool, when this computer could ask it: the program on `app` may not have
   * listed it yet, and what is there before the first server is tried is deleted.
   */
  listed?: readonly PoolResource[] | undefined;
  /** The pool's credential, when this plan puts it on `app` too: its step comes before the pool's. */
  credential?: string | undefined;
}

/** Builds a standalone hash-bindable {@link HostPlan} installing, updating, or removing `autoscale`. */
export function planAutoscale(options: PlanAutoscaleOptions): HostPlan {
  AppNameSchema.parse(options.app);
  const desired = options.remove === true ? undefined : options.desired;
  const steps = [
    ...(desired === undefined || options.credential === undefined
      ? []
      : planPoolCredential({ app: options.app, credential: options.credential }).steps),
    // First, so the controller finds what the pool has from its first run on.
    desired === undefined ? undefined : poolStepOf(options.facts, options.app, desired),
    // Then one server is made and deleted again, before the controller can ask for any.
    options.only === "pool" || desired === undefined
      ? undefined
      : poolRehearsalStep(options.facts, options.app, desired, options.listed),
    options.only === "pool"
      ? undefined
      : autoscaleStep(options.facts, options.app, desired, options.planCopies),
  ].filter((step): step is HostStep => step !== undefined);
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
    steps,
  };
}

const FAIL_FN = `fail() { echo "$1" >&2; exit "\${2:-1}"; }\n`;

/** Prints the recipe's web copies, one per line: name, address, SSH port. */
export const WEB_COPIES_AWK = `
  function val(l) { sub(/^[^:]*: /, "", l); gsub(/[",]/, "", l); return l }
  /^  "copies": \\[$/ { c = 1; next }
  /^  \\]/ { c = 0 }
  c && /^      "name": / { name = val($0); next }
  c && /^      "address": / { addr = val($0); next }
  c && /^      "sshPort": / { print name " " addr " " val($0) }
`;

/**
 * What a recipe that goes, or one that a new recipe replaces, leaves behind. The caller stops the
 * timer and a run in progress first, then `use_recipe <app>`.
 *
 * - `restore_scaled <app> <web> <workers> [<new recipe>]`: what the installed recipe stopped runs
 *   again, the web copies on the release `app` runs, behind the edge as before, and each worker on
 *   every server of its own.
 *   With a new recipe, only the workers it no longer names. Their lists go first, so any deploy
 *   from then on starts them itself; each start holds the app's start lock, and nothing starts
 *   while a deploy has the lock, the app is stopped, its data is locked, or a restore, a rotation, a
 *   move or a promotion holds it.
 * - `stop_left_copies <app> [<new recipe>]`: a worker's copy on a server where the plan no longer has
 *   it is stopped, and one still at its job is written down ({@link FINISHING_COPIES_REL}). Fails,
 *   with the reason in LEFT_WHY, when a server of the plan didn't take the stop.
 *
 * `opscrew.note=` lines tell the user what was left as it is (`ApplyResult.notes`).
 */
export const RESTORE_SCALED_FN = `${APP_WAITS_FNS}note() { printf 'opscrew.note=%s\\n' "$1"; }
worker_names() { awk '${WORKERS_TABLE_AWK}' "$1" | cut -d ' ' -f 1; }
scales_worker() { worker_names "$1" | grep -qxF "$2"; }
worker_servers() { # recipe, worker; its copy servers, without app
  awk '${WORKERS_TABLE_AWK}' "$1" | TARGET="$2" awk '$1 == ENVIRON["TARGET"] { n = split($10, s, ","); for (i = 1; i <= n; i++) if (s[i] != "app") print s[i]; exit }'
}
controls_server() { # recipe, server
  if [ -z "$1" ]; then return 1; fi
  { awk '${WORKER_SERVERS_AWK}' "$1" | cut -d ' ' -f 1; awk '${WEB_COPIES_AWK}' "$1" | cut -d ' ' -f 1; } | grep -qxF "$2"
}
has_worker() { # worker; false once it left the plan or is turned off
  if [ "$PLAN_KNOWN" != yes ]; then return 0; fi
  case " $PLAN_WORKERS" in *" $1:"*) return 0 ;; *) return 1 ;; esac
}
has_copy() { # worker, server, [new recipe]; true where the plan has the worker, scaled or not
  if [ "$PLAN_KNOWN" = yes ]; then
    for _hc in $PLAN_WORKERS; do
      if [ "\${_hc%%:*}" = "$1" ]; then case ",\${_hc#*:}," in *",$2,"*) return 0 ;; esac; fi
    done
    return 1
  fi
  if [ -z "\${3:-}" ] || ! scales_worker "$3" "$1"; then return 0; fi
  worker_servers "$3" "$1" | grep -qxF "$2"
}
left_copies() { # [new recipe]; "worker/server" for each copy of the installed recipe that the plan no longer has
  if [ ! -f "$recipe" ] || [ -L "$recipe" ]; then return 0; fi
  for _lc_w in $(worker_names "$recipe"); do
    for _lc_s in $(worker_servers "$recipe" "$_lc_w"); do
      if ! has_copy "$_lc_w" "$_lc_s" "\${1:-}"; then echo "$_lc_w/$_lc_s"; fi
    done
  done
}
rekeyed_workers() { # new recipe; those with a copy that the controller's key can't reach any more
  for _rk_w in $(worker_names "$recipe"); do
    for _rk_s in $(worker_servers "$recipe" "$_rk_w"); do
      if controls_server "$1" "$_rk_s" && ! worker_servers "$1" "$_rk_w" | grep -qxF "$_rk_s"; then
        echo "$_rk_w"
        break
      fi
    done
  done
}
use_recipe() {
  ctrl="$APPS_DIR/$1/.controllers"
  recipe="$ctrl/autoscale.json"
  key="$APPS_DIR/$1/${COPY_CONTROL_PRIVATE_KEY_REL}"
  kh="$APPS_DIR/$1/${COPY_CONTROL_KNOWN_HOSTS_REL}"
}
# How often a busy server is asked again, over all of them, and how long to wait for the app's own lock.
BUSY_WAITS=12
LOCK_WAIT=30
SILENT_SERVERS=""
worker_command() { # server, command; ssh's or the copy command's exit code, and in WC_OUT what it said
  WC_OUT=""
  case "$SILENT_SERVERS " in *" $1 "*) return 255 ;; esac
  _wc_at=$({ awk '${WORKER_SERVERS_AWK}' "$recipe"; awk '${WEB_COPIES_AWK}' "$recipe"; } | TARGET="$1" awk '$1 == ENVIRON["TARGET"] { print $3 " " $2; exit }')
  _wc_try=1
  while :; do
    _wc_code=0
    WC_OUT=$(timeout 30 ssh -n -i "$key" -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$kh" -o ConnectTimeout=10 -p "\${_wc_at% *}" "deploy@\${_wc_at#* }" "$2" 2>&1) || _wc_code=$?
    if [ "$_wc_code" != ${COPY_CONTROL_BUSY_EXIT} ] || [ "$_wc_try" -ge 6 ] || [ "$BUSY_WAITS" -le 0 ]; then break; fi
    _wc_try=$((_wc_try + 1)) BUSY_WAITS=$((BUSY_WAITS - 1))
    sleep 5
  done
  case "$_wc_code" in 124 | 255) SILENT_SERVERS="$SILENT_SERVERS $1" ;; esac
  return "$_wc_code"
}
# The key's own answer to a worker it doesn't name. Exit code 2 alone says nothing: a shell that can't
# write a file ends with it too.
key_refused() { printf '%s\\n' "$WC_OUT" | grep -qxE 'opscrew-copy-control: refused (worker|command)'; }
# The copy command's own answer on a server where no deploy put the app yet: no copy can run there.
app_missing() { printf '%s\\n' "$WC_OUT" | grep -qxE 'opscrew-copy-control: refused (app-dir|compose-missing)'; }
why_not() { # exit code of worker_command
  if printf '%s\\n' "$WC_OUT" | grep -qxF 'opscrew-copy-control: refused release'; then echo "it has another release than app"; return 0; fi
  if key_refused; then echo "the controller's key there no longer names it"; return 0; fi
  if app_missing; then echo "the app isn't deployed there"; return 0; fi
  case "$1" in
    ${COPY_CONTROL_BUSY_EXIT}) echo "a deploy, a restore or a rotation is at work there" ;;
    124 | 255) echo "the server doesn't answer" ;;
    *) echo "its copy command failed" ;;
  esac
}
# Runs a command under the app's start lock. ${COPY_CONTROL_BUSY_EXIT}: a deploy has the lock. 76: nothing may start, as the app is
# held, stopped on purpose or its data is locked.
under_lock() { # app, command
  _sa_lock="$APPS_DIR/$1/.start.lock"
  if [ -L "$_sa_lock" ]; then return 1; fi
  if [ ! -e "$_sa_lock" ]; then
    : >> "$_sa_lock"
    chown ${AUTOSCALE_USER}:${AUTOSCALE_USER} "$_sa_lock" 2>/dev/null || true
  fi
  if [ ! -r "$_sa_lock" ]; then return 1; fi
  # No subshell: worker_command counts its waits and the silent servers in variables.
  exec 9< "$_sa_lock"
  _sa_code=0
  if ! flock -w "$LOCK_WAIT" 9; then
    _sa_code=${COPY_CONTROL_BUSY_EXIT}
  elif app_stopped "$APPS_DIR/$1" || app_held "$APPS_DIR/$1" || data_locked "$APPS_DIR/$1" "$1"; then
    _sa_code=76
  else
    shift
    "$@" || _sa_code=$?
  fi
  exec 9<&-
  return "$_sa_code"
}
start_on_app() { # app, worker
  docker compose -p "$1" -f "$APPS_DIR/$1/compose.yaml" up -d --no-deps --pull never "$2" </dev/null >/dev/null 2>&1 9>&- || return 1
}
start_web_copies() { # app; each on the release app runs, and no other
  _sc_image=$(sed -n 's/^APP_IMAGE=//p' "$APPS_DIR/$1/.env" 2>/dev/null | head -n 1)
  _sc_provider_lb=no
  if grep -q '"loadBalancerKind": "provider"' "$recipe" 2>/dev/null; then _sc_provider_lb=yes; fi
  for _sc_s in $(awk '${WEB_COPIES_AWK}' "$recipe" | cut -d ' ' -f 1); do
    if [ "$PLAN_KNOWN" = yes ]; then case " $PLAN_SERVERS " in *" $_sc_s "*) ;; *) continue ;; esac; fi
    _sc_code=0
    worker_command "$_sc_s" "start $_sc_image" || _sc_code=$?
    if [ "$_sc_code" != 0 ]; then
      note "The web copies are no longer scaled, but the one on $_sc_s wasn't started: $(why_not "$_sc_code"). The next deploy starts it."
    elif [ "$_sc_provider_lb" = yes ]; then
      worker_command "$_sc_s" gate-open || true
    fi
  done
}
restore_web() { # app
  _rb_code=0
  under_lock "$1" start_web_copies "$1" || _rb_code=$?
  case "$_rb_code" in
    0) ;;
    ${COPY_CONTROL_BUSY_EXIT}) note "The web copies are no longer scaled, but a deploy or a snapshot is at work, so the stopped ones weren't started. The next deploy starts them." ;;
    76) note "The web copies are no longer scaled, but the app is stopped, locked or held by a restore, a rotation, a move or a promotion, so the stopped ones weren't started. They start with the app or its next deploy." ;;
    *) note "The web copies are no longer scaled, but the stopped ones weren't started. The next deploy starts them." ;;
  esac
}
restore_worker() { # app, worker
  if ! has_worker "$2"; then return 0; fi
  _rw_code=0
  under_lock "$1" start_on_app "$1" "$2" || _rw_code=$?
  case "$_rw_code" in
    0) ;;
    ${COPY_CONTROL_BUSY_EXIT})
      LOCK_WAIT=1
      note "Worker $2 is no longer scaled, but a deploy or a snapshot is at work, so its stopped copies weren't started. The next deploy starts them."
      return 0 ;;
    76)
      note "Worker $2 is no longer scaled, but the app is stopped, locked or held by a restore, a rotation, a move or a promotion, so its stopped copies weren't started. They start with the app or its next deploy."
      return 0 ;;
    *) note "Worker $2 is no longer scaled, but its copy on app didn't start. The next deploy starts it." ;;
  esac
  for _rw_s in $(worker_servers "$recipe" "$2"); do
    if ! has_copy "$2" "$_rw_s"; then continue; fi
    _rw_code=0
    worker_command "$_rw_s" "worker-start $2" || _rw_code=$?
    if [ "$_rw_code" != 0 ]; then
      note "Worker $2 is no longer scaled, but its copy on $_rw_s wasn't started: $(why_not "$_rw_code"). The next deploy starts it."
    fi
  done
}
still_runs() { # server, worker; after its stop: says so while the copy ends its job
  for _sr_try in 1 2 3; do
    _sr_code=0
    worker_command "$1" "worker-status $2" || _sr_code=$?
    if [ "$_sr_code" = 0 ]; then case "$WC_OUT" in *'"running":0,'*) return 0 ;; esac; fi
    if [ "$_sr_try" -lt 3 ]; then sleep 2; fi
  done
  # On \`app\`, for \`opscrew restore\`: the server may leave the plan, and Docker ends the copy at its
  # grace period in any case, so the line counts until then and no longer.
  _sr_grace=$(awk '${WORKERS_TABLE_AWK}' "$recipe" | TARGET="$2" awk '$1 == ENVIRON["TARGET"] { print $9; exit }')
  _sr_file="$ctrl/${FINISHING_COPIES}"
  _sr_tmp=$(mktemp "$ctrl/.finishing.XXXXXX")
  if [ -f "$_sr_file" ] && [ ! -L "$_sr_file" ]; then grep -v "^$2 $1 " "$_sr_file" > "$_sr_tmp" || true; fi
  printf '%s %s %s\\n' "$2" "$1" "$(( $(date -u +%s) + \${_sr_grace:-0} + 60 ))" >> "$_sr_tmp"
  chmod 0644 "$_sr_tmp"
  mv -f "$_sr_tmp" "$_sr_file"
  note "Worker $2 still finishes its current job on $1, where the plan no longer has it, then it stops. Until then \\\`opscrew restore\\\` refuses."
}
stop_left_copies() { # app, [new recipe]
  for _sl in $(left_copies "\${2:-}"); do
    _sl_w=\${_sl%/*} _sl_s=\${_sl#*/} _sl_code=0
    _sl_by_hand="docker compose -p $1 -f $APPS_DIR/$1/compose.yaml stop $_sl_w"
    # A server the new recipe gives to something else had its key line changed before this step, and
    # that change stopped the copy: the controller's key can't any more.
    if ! controls_server "\${2:-}" "$_sl_s"; then
      worker_command "$_sl_s" "worker-stop $_sl_w" || _sl_code=$?
      if [ "$_sl_code" = 0 ]; then
        still_runs "$_sl_s" "$_sl_w"
      elif key_refused; then
        note "The plan has no copy of worker $_sl_w on $_sl_s, and the controller's key can't stop one there. If it still runs, stop it on that server: $_sl_by_hand"
      elif app_missing; then
        note "The plan has no copy of worker $_sl_w on $_sl_s, and there was none to stop: the app isn't deployed there."
      else
        case "$PLAN_KNOWN $PLAN_SERVERS " in
          "no "* | *" $_sl_s "*)
            # The way out comes before the list of workers: a long message is cut at its end.
            LEFT_WHY="The plan has no copy of worker $_sl_w on $_sl_s, but the one there couldn't be stopped: $(why_not "$_sl_code"). If $_sl_s is gone for good, take it out of \\\`servers\\\`; if it was recreated, put $_sl_w back on it, run \\\`opscrew provision\\\`, then take $_sl_w off again. The controller goes on with its earlier recipe"
            if [ -n "\${2:-}" ]; then
              _sl_not=$(rekeyed_workers "$2" | tr '\\n' ' ')
              if [ -n "$_sl_not" ]; then LEFT_WHY="$LEFT_WHY, but doesn't scale these until this command finishes: \${_sl_not% }"; fi
            fi
            return 1 ;;
        esac
        note "Worker $_sl_w had a copy on $_sl_s, which left the plan, and it wasn't stopped: $(why_not "$_sl_code"). If that server still exists, stop it there: $_sl_by_hand"
      fi
    fi
    _sl_list="$ctrl/active-workers/$_sl_w"
    if [ -f "$_sl_list" ] && [ ! -L "$_sl_list" ]; then
      _sl_rest=$(grep -vxF "$_sl_s" "$_sl_list") || true
      # Written in place: it stays the deploy user's.
      printf '%s' "\${_sl_rest:+$_sl_rest
}" > "$_sl_list"
    fi
  done
}
restore_scaled() {
  use_recipe "$1"
  # First, so a deploy that takes the lock from here on starts every copy itself.
  if [ "$3" = yes ] && [ -d "$ctrl/active-workers" ] && [ ! -L "$ctrl/active-workers" ]; then
    for w_list in "$ctrl/active-workers"/*; do
      if [ -n "\${4:-}" ] && scales_worker "$4" "\${w_list##*/}"; then continue; fi
      rm -f "$w_list"
    done
    # The folder stays, empty: the server agent's container mounts it until the next deploy, and
    # wouldn't start again without it.
    if [ -z "\${4:-}" ]; then rm -rf "$ctrl/active-workers"/.[!.]* "$ctrl/active-workers"/..?*; fi
  fi
  # ADR 0042 D10: start every stopped copy and put all copies back in front upstreams.
  if [ "$2" = yes ] && [ -f "$recipe" ] && [ ! -L "$recipe" ] && [ -f "$key" ] && [ ! -L "$key" ] && [ -f "$kh" ] && [ ! -L "$kh" ]; then
    restore_web "$1"
  fi
  # Every copy of every worker that is no longer scaled runs again too (feature 100).
  if [ "$3" = yes ] && [ -f "$recipe" ] && [ ! -L "$recipe" ] && grep -q '^  "workers": {$' "$recipe"; then
    for w_name in $(worker_names "$recipe"); do
      if [ "$w_name" = invalid ] || { [ -n "\${4:-}" ] && scales_worker "$4" "$w_name"; }; then continue; fi
      restore_worker "$1" "$w_name"
    done
  fi
  if [ "$2" = yes ]; then rm -f "$ctrl/active-copies"; fi
  if [ "$2" = yes ] && [ -f "$ctrl/start.sh" ] && [ ! -L "$ctrl/start.sh" ]; then
    if command -v runuser >/dev/null 2>&1 && id deploy >/dev/null 2>&1; then
      runuser -u deploy -- sh "$ctrl/start.sh" upstreams >/dev/null 2>&1 || true
    else
      sh "$ctrl/start.sh" upstreams >/dev/null 2>&1 || true
    fi
  fi
}
`;

/**
 * `close_removed_alert <web> [<recipe>]`, after `use_recipe`: writes the line that closes the
 * autoscaler's open alert when it is about something the recipe no longer scales, as no later run
 * would, and a changed recipe's, which the step has just put back. A worker's line names it after
 * the holder; any other is the web copies' or the whole controller's, which says it again if it
 * still holds.
 */
const CLOSE_REMOVED_ALERT_FN = `close_removed_alert() { # yes while the web copies are scaled, [recipe]
  if [ ! -f "$ctrl/actions.log" ] || [ -L "$ctrl/actions.log" ]; then return 0; fi
  _cr_last=$(tail -n 200 "$ctrl/actions.log" | grep '"controller":"autoscale"' | tail -n 1) || _cr_last=''
  case "$_cr_last" in ${ALERT_LINE}) ;; *) return 0 ;; esac
  _cr_why="The approved plan no longer scales this."
  _cr_worker=$(printf '%s\\n' "$_cr_last" | sed -n 's/^.*"holder":"[^"]*:\\([a-z][a-z0-9-]*\\)".*$/\\1/p')
  if [ -n "$_cr_worker" ]; then
    if [ -n "\${2:-}" ] && scales_worker "$2" "$_cr_worker"; then return 0; fi
  elif [ -n "\${2:-}" ] && printf '%s\\n' "$_cr_last" | grep -q '"action":"recipe-changed"'; then
    _cr_why="The approved recipe and decision program are in place again."
  elif [ "$1" = yes ]; then
    return 0
  fi
  _cr_hash=$(printf '%s\\n' "$_cr_last" | sed -n 's/^.*"recipeHash":"\\([0-9a-f]*\\)".*$/\\1/p')
  printf '{"time":"%s","controller":"autoscale","recipeHash":"%s","action":"resolved","reason":"%s","holder":"host-plan%s","alertOwner":false}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_cr_hash" "$_cr_why" "\${_cr_worker:+:$_cr_worker}" >> "$ctrl/actions.log"
}
`;

/** Renders check/apply/verify scripts for the `autoscale` host step (install, update, or removal). */
export function autoscaleStepScripts(step: HostStep): StepScripts {
  // 1. Removal mode (ADR 0042 D10: keeps actions.log, starts stopped copies, restores upstreams).
  if (step.params.remove === true) {
    const parsed = AutoscaleRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "autoscale" removal step is invalid.',
      );
    }
    const apps = parsed.data.apps.split(" ").filter((item) => item !== "");
    for (const a of apps) AppNameSchema.parse(a);
    const scriptParams = {
      APPS: apps.join(" "),
      SHARED: parsed.data.shared ? "yes" : "no",
      APPS_DIR,
      SCRIPT: AUTOSCALE_SCRIPT,
      BUNDLE: CONTROLLER_DECISION_BUNDLE,
      CRASH_LOOP_SCRIPT,
      SERVICE_UNIT: AUTOSCALE_SERVICE_UNIT,
      TIMER_UNIT: AUTOSCALE_TIMER_UNIT,
      ...planCopiesScriptParams(parsed.data),
    };
    return {
      check: buildScript(
        "autoscale.remove.check",
        scriptParams,
        `left=no
for a in $APPS; do
  if [ -d "/etc/systemd/system/opscrew-autoscale@$a.service.d" ] || [ -d "/etc/systemd/system/opscrew-autoscale@$a.timer.d" ] || [ -e "$APPS_DIR/$a/.controllers/autoscale.json" ] || [ -e "$APPS_DIR/$a/.controllers/autoscale.state.json" ] || [ -e "$APPS_DIR/$a/.controllers/autoscale.alerted" ] || [ -e "$APPS_DIR/$a/.controllers/${controllerRunFile("autoscale")}" ] || [ -e "$APPS_DIR/$a/.controllers/active-copies" ] || [ -n "$(ls -A "$APPS_DIR/$a/.controllers/active-workers" 2>/dev/null)" ]; then left=yes; fi
  if systemctl is-enabled --quiet "opscrew-autoscale@$a.timer" 2>/dev/null || systemctl is-active --quiet "opscrew-autoscale@$a.timer" 2>/dev/null; then left=yes; fi
done
if [ "$SHARED" = yes ]; then
  for f in "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"; do
    if [ -e "$f" ] || [ -L "$f" ]; then left=yes; fi
  done
  if [ ! -e "$CRASH_LOOP_SCRIPT" ] && { [ -e "$BUNDLE" ] || [ -L "$BUNDLE" ]; }; then left=yes; fi
fi
if [ "$left" = no ]; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript(
        "autoscale.remove.apply",
        scriptParams,
        `${FAIL_FN}${RESTORE_SCALED_FN}${CLOSE_REMOVED_ALERT_FN}for a in $APPS; do
  use_recipe "$a"
  if [ -d "$ctrl" ] && [ ! -L "$ctrl" ] && [ -n "$(left_copies)" ]; then
    # Before anything goes, so the next run finds the same recipe and tries again.
    timer_was=stopped
    if systemctl is-active --quiet "opscrew-autoscale@$a.timer" 2>/dev/null; then timer_was=active; fi
    systemctl stop "opscrew-autoscale@$a.timer" 2>/dev/null || true
    systemctl stop "opscrew-autoscale@$a.service" 2>/dev/null || true
    if ! stop_left_copies "$a"; then
      if [ "$timer_was" = active ]; then systemctl start "opscrew-autoscale@$a.timer" 2>/dev/null || true; fi
      fail "$LEFT_WHY"
    fi
  fi
  systemctl disable --now --quiet "opscrew-autoscale@$a.timer" 2>/dev/null || true
  systemctl stop "opscrew-autoscale@$a.service" 2>/dev/null || true
  rm -rf "/etc/systemd/system/opscrew-autoscale@$a.service.d" "/etc/systemd/system/opscrew-autoscale@$a.timer.d"
  ctrl="$APPS_DIR/$a/.controllers"
  if [ -d "$ctrl" ] && [ ! -L "$ctrl" ]; then
    web=no
    if ! grep -q '^  "workers": {$' "$ctrl/autoscale.json" 2>/dev/null || grep -q '^  "policy": {$' "$ctrl/autoscale.json"; then web=yes; fi
    restore_scaled "$a" "$web" yes
    close_removed_alert no
    rm -f "$ctrl/active-copies" "$ctrl/autoscale.json" "$ctrl/autoscale.state.json" "$ctrl/autoscale.alerted" "$ctrl/${controllerRunFile("autoscale")}"
  fi
done
if [ "$SHARED" = yes ]; then
  rm -f "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"
  if [ ! -e "$CRASH_LOOP_SCRIPT" ]; then
    rm -f "$BUNDLE"
  fi
fi
systemctl daemon-reload 2>/dev/null || true`,
      ),
      verify: buildScript(
        "autoscale.remove.verify",
        scriptParams,
        `${FAIL_FN}for a in $APPS; do
  [ ! -e "/etc/systemd/system/opscrew-autoscale@$a.service.d" ] || fail "Autoscale drop-in for $a still exists." 5
  [ ! -e "$APPS_DIR/$a/.controllers/autoscale.json" ] || fail "Autoscale recipe for $a still exists." 5
  [ ! -e "$APPS_DIR/$a/.controllers/active-copies" ] || fail "active-copies for $a still exists." 5
  [ -z "$(ls -A "$APPS_DIR/$a/.controllers/active-workers" 2>/dev/null)" ] || fail "active-workers for $a still holds a worker's list." 5
  if systemctl is-active --quiet "opscrew-autoscale@$a.timer" 2>/dev/null; then
    fail "opscrew-autoscale@$a.timer is still active." 5
  fi
done
if [ "$SHARED" = yes ]; then
  for f in "$SCRIPT" "$SERVICE_UNIT" "$TIMER_UNIT"; do
    [ ! -e "$f" ] || fail "Shared autoscale file $f still exists." 5
  done
  if [ ! -e "$CRASH_LOOP_SCRIPT" ] && [ -e "$BUNDLE" ]; then
    fail "Shared controller bundle $BUNDLE still exists." 5
  fi
fi`,
      ),
      doing: "removing the bounded autoscaling controller",
      timeoutMs: 300_000,
    };
  }

  // 2. Install / update mode.
  const parsed = AutoscaleInstallParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "autoscale" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const p = parsed.data;
  const script: AutoscaleScriptOptions = {
    workers: p.workersJson !== undefined,
    pool: p.onDemand !== undefined,
    ...("loadBalancerKind" in p && p.loadBalancerKind === "provider" ? { providerLb: true } : {}),
  };
  const scriptText = renderAutoscaleScript(script);
  const hashes = autoscaleFileHashes(script);
  if (
    p.scriptSha256 !== hashes.script ||
    p.bundleSha256 !== hashes.bundle ||
    p.serviceSha256 !== hashes.service ||
    p.timerSha256 !== hashes.timer
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The host plan's autoscale script, bundle, or unit SHA-256 does not match this OpsCrew version; re-plan before applying.",
    );
  }

  const desiredObj = DesiredAutoscaleSchema.parse({
    environment: p.environment,
    server: p.server,
    ...("billing" in p
      ? {
          billing: p.billing,
          statelessCopies: p.statelessCopies.split(" ").filter(Boolean),
          minCopies: p.minCopies,
          maxCopies: p.maxCopies,
          cooldownSeconds: p.cooldownSeconds,
          triggers: JSON.parse(p.triggersJson),
          monthlyBudgetCap: { amount: p.budgetAmount, currency: p.budgetCurrency },
          allowScaleInRemoval: p.allowScaleInRemoval,
          pricing: { ...JSON.parse(p.pricingJson), asOf: p.pricingAsOf },
          copies: JSON.parse(p.copiesJson),
          drainSeconds: p.drainSeconds,
          healthCheckPath: p.healthCheckPath,
          healthCheckIntervalSeconds: p.healthCheckIntervalSeconds,
          ...(p.loadBalancerKind === "provider"
            ? {
                loadBalancerKind: "provider" as const,
                ...(p.healthCheckRetries !== undefined
                  ? { healthCheckRetries: p.healthCheckRetries }
                  : {}),
              }
            : {}),
          healthTimeoutSeconds: p.healthTimeoutSeconds,
          ...(p.primaryHost !== undefined ? { primaryHost: p.primaryHost } : {}),
        }
      : {}),
    ...(p.workersJson !== undefined ? { workers: JSON.parse(p.workersJson) } : {}),
    copyKeySha256: p.copyKeySha256,
    timerIntervalSec: p.timerIntervalSec,
    nodeImage: p.nodeImage,
  });
  const recipeText = autoscaleRecipeText(
    p.app,
    script.pool && scalesWeb(desiredObj) ? { ...desiredObj, poolMode: "on-demand" } : desiredObj,
  );
  if (sha256Hex(recipeText) !== p.recipeSha256) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The host plan's autoscale recipe SHA-256 does not match its policy bounds.",
    );
  }
  const dropInText = autoscaleServiceDropInText({
    app: p.app,
    recipeSha256: p.recipeSha256,
    bundleSha256: p.bundleSha256,
    copyKeySha256: p.copyKeySha256,
    nodeImage: p.nodeImage,
    workers: script.workers,
    ...(p.onDemand === undefined ? {} : { pool: { interface: p.onDemand } }),
    ...("billing" in p ? { healthTimeoutSeconds: p.healthTimeoutSeconds } : {}),
  });
  const timerDropInText = autoscaleTimerDropInText(p.app, p.timerIntervalSec);
  const dropInSha = sha256Hex(dropInText);
  const timerDropInSha = sha256Hex(timerDropInText);

  const hasKnownHosts = p.knownHostsB64 !== undefined && p.knownHostsSha256 !== undefined;
  const scriptParams = {
    APP: p.app,
    LIB_DIR: "/usr/local/lib/opscrew",
    SCRIPT: AUTOSCALE_SCRIPT,
    BUNDLE: CONTROLLER_DECISION_BUNDLE,
    SERVICE_UNIT: AUTOSCALE_SERVICE_UNIT,
    TIMER_UNIT: AUTOSCALE_TIMER_UNIT,
    DROPIN_DIR: autoscaleServiceDropInDir(p.app),
    DROPIN_FILE: autoscaleServiceDropInPath(p.app),
    TIMER_DROPIN_DIR: autoscaleTimerDropInDir(p.app),
    TIMER_DROPIN_FILE: autoscaleTimerDropInPath(p.app),
    APPS_DIR,
    APP_DIR: `${APPS_DIR}/${p.app}`,
    CTRL_DIR: autoscaleControllersDir(p.app),
    RECIPE_FILE: autoscaleRecipePath(p.app),
    RUN_FILE: `${autoscaleControllersDir(p.app)}/${controllerRunFile("autoscale")}`,
    KNOWN_HOSTS_FILE: `${APPS_DIR}/${p.app}/${COPY_CONTROL_KNOWN_HOSTS_REL}`,
    HAS_KNOWN_HOSTS: hasKnownHosts ? "yes" : "no",
    KNOWN_HOSTS_SHA: p.knownHostsSha256 ?? "",
    TIMER_NAME: autoscaleTimer(p.app),
    SERVICE_NAME: `opscrew-autoscale@${p.app}.service`,
    ...planCopiesScriptParams(p),
    SCALES_WEB: scalesWeb(desiredObj) ? "yes" : "no",
    SCALES_WORKERS: script.workers ? "yes" : "no",
    NODE_IMAGE: p.nodeImage,
    // The newest this CLI knows: it also puts an older version back once the plan needs no more.
    VERSION: AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION,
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
    Buffer.from(AUTOSCALE_SERVICE_TEXT, "utf8").toString("base64"),
    Buffer.from(AUTOSCALE_TIMER_TEXT, "utf8").toString("base64"),
    Buffer.from(dropInText, "utf8").toString("base64"),
    Buffer.from(timerDropInText, "utf8").toString("base64"),
    Buffer.from(recipeText, "utf8").toString("base64"),
    ...(hasKnownHosts ? [p.knownHostsB64 as string] : []),
    "",
  ].join("\n");

  return {
    payload,
    check: buildScript(
      "autoscale.install.check",
      scriptParams,
      `${FAIL_FN}match_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  [ "$(stat -c '%a %U' "$1" 2>/dev/null)" = "$2 root" ] || return 1
  [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$3" ]
}
cur_ver=''
if [ -f "$SCRIPT" ] && [ ! -L "$SCRIPT" ]; then
  cur_ver=$(sed -n '2s/^# opscrew-autoscale version \\([0-9][0-9]*\\)$/\\1/p' "$SCRIPT")
fi
if [ -n "$cur_ver" ] && [ "$cur_ver" -gt "$VERSION" ]; then
  fail "Server has newer autoscale controller v$cur_ver than this OpsCrew CLI (v$VERSION); upgrade OpsCrew first."
fi
kh_ok=yes
if [ "$HAS_KNOWN_HOSTS" = yes ]; then
  if [ ! -f "$KNOWN_HOSTS_FILE" ] || [ -L "$KNOWN_HOSTS_FILE" ] || [ "$(sha256sum "$KNOWN_HOSTS_FILE" | cut -d ' ' -f 1)" != "$KNOWN_HOSTS_SHA" ]; then
    kh_ok=no
  fi
fi
if [ "$kh_ok" = yes ] && match_file "$SCRIPT" 755 "$SCRIPT_SHA" && match_file "$BUNDLE" 644 "$BUNDLE_SHA" && match_file "$SERVICE_UNIT" 644 "$SERVICE_SHA" && match_file "$TIMER_UNIT" 644 "$TIMER_SHA" && match_file "$DROPIN_FILE" 644 "$DROPIN_SHA" && match_file "$TIMER_DROPIN_FILE" 644 "$TIMER_DROPIN_SHA" && match_file "$RECIPE_FILE" 644 "$RECIPE_SHA" && docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 && systemctl is-enabled --quiet "$TIMER_NAME" 2>/dev/null && systemctl is-active --quiet "$TIMER_NAME" 2>/dev/null; then
  echo state=in-place
  exit 0
fi
echo state=change`,
    ),
    apply: buildScript(
      "autoscale.install.apply",
      scriptParams,
      `${FAIL_FN}${RESTORE_SCALED_FN}${CLOSE_REMOVED_ALERT_FN}IFS= read -r SCRIPT_B64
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
  cur_ver=$(sed -n '2s/^# opscrew-autoscale version \\([0-9][0-9]*\\)$/\\1/p' "$SCRIPT")
fi
if [ -n "$cur_ver" ] && [ "$cur_ver" -gt "$VERSION" ]; then
  fail "Server has newer autoscale controller v$cur_ver than this OpsCrew CLI (v$VERSION); upgrade OpsCrew first."
fi
install -d -m 0755 -o root -g root "$LIB_DIR" "$DROPIN_DIR" "$TIMER_DROPIN_DIR"
install -d -m 0750 -o ${AUTOSCALE_USER} -g ${AUTOSCALE_USER} "$APP_DIR" "$CTRL_DIR"
# What the installed recipe scaled and the new one doesn't runs everywhere again; a worker's copy on
# a server where the plan no longer has it stops, before the recipe that would let it go.
if [ -f "$RECIPE_FILE" ] && [ ! -L "$RECIPE_FILE" ]; then
  drop_web=no
  drop_workers=no
  left=''
  use_recipe "$APP"
  if [ "$SCALES_WEB" = no ] && grep -q '^  "policy": {$' "$RECIPE_FILE"; then drop_web=yes; fi
  new_recipe=''
  if grep -q '^  "workers": {$' "$RECIPE_FILE"; then
    new_recipe=$(mktemp)
    printf '%s' "$RECIPE_B64" | base64 -d > "$new_recipe"
    for old_worker in $(worker_names "$RECIPE_FILE"); do
      if ! scales_worker "$new_recipe" "$old_worker"; then drop_workers=yes; fi
    done
    left=$(left_copies "$new_recipe")
  fi
  if [ "$drop_web$drop_workers$left" != nono ]; then
    timer_was=stopped
    if systemctl is-active --quiet "$TIMER_NAME" 2>/dev/null; then timer_was=active; fi
    systemctl stop "$TIMER_NAME" 2>/dev/null || true
    # A run in progress would still act on the old recipe.
    systemctl stop "$SERVICE_NAME" 2>/dev/null || true
    if [ -n "$left" ] && ! stop_left_copies "$APP" "$new_recipe"; then
      rm -f "$new_recipe"
      if [ "$timer_was" = active ]; then systemctl start "$TIMER_NAME" 2>/dev/null || true; fi
      fail "$LEFT_WHY"
    fi
    scaled_now=$new_recipe
    if [ "$SCALES_WORKERS" = no ]; then scaled_now=''; fi
    restore_scaled "$APP" "$drop_web" "$drop_workers" "$scaled_now"
  fi
  if [ -n "$new_recipe" ]; then rm -f "$new_recipe"; fi
fi
write_b64 "$SCRIPT" 0755 "$SCRIPT_SHA" "$SCRIPT_B64"
write_b64 "$BUNDLE" 0644 "$BUNDLE_SHA" "$BUNDLE_B64"
write_b64 "$SERVICE_UNIT" 0644 "$SERVICE_SHA" "$SERVICE_B64"
write_b64 "$TIMER_UNIT" 0644 "$TIMER_SHA" "$TIMER_B64"
write_b64 "$DROPIN_FILE" 0644 "$DROPIN_SHA" "$DROPIN_B64"
write_b64 "$TIMER_DROPIN_FILE" 0644 "$TIMER_DROPIN_SHA" "$TIMER_DROPIN_B64"
write_b64 "$RECIPE_FILE" 0644 "$RECIPE_SHA" "$RECIPE_B64"
if [ "$HAS_KNOWN_HOSTS" = yes ]; then
  write_b64 "$KNOWN_HOSTS_FILE" 0644 "$KNOWN_HOSTS_SHA" "$KNOWN_HOSTS_B64"
fi
use_recipe "$APP"
close_removed_alert "$SCALES_WEB" "$RECIPE_FILE"
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || docker pull "$NODE_IMAGE"
${newRunMark(AUTOSCALE_USER)}
systemctl daemon-reload
systemctl enable --now --quiet "$TIMER_NAME"`,
    ),
    verify: buildScript(
      "autoscale.install.verify",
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
fi
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || fail "Pinned Node image $NODE_IMAGE is not present locally." 5
systemctl is-enabled --quiet "$TIMER_NAME" || fail "$TIMER_NAME is not enabled." 5
systemctl is-active --quiet "$TIMER_NAME" || fail "$TIMER_NAME is not active." 5`,
    ),
    doing: `installing bounded autoscaling controller for ${p.app}`,
    timeoutMs: 300_000,
  };
}
