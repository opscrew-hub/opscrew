// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The program on `app` that creates and deletes an app's servers on demand (feature 100, T10019; ADR
 * 0042, amendment of 2026-12-23, points 4 to 7): its unit, its timer, its script and the host step
 * that installs them.
 *
 * The script holds a lock of its own, never the app's, and touches no container of the app. It checks
 * the recipe and the program against the hashes in root's drop-in, runs the program of
 * `@opscrew/controllers` in the pinned Node image with network access and nothing else, and does the
 * files and the alerts. The credential comes from systemd (`LoadCredential=`) and goes to the program
 * on stdin: never in an argument, a variable of the environment, a log or a file of the deploy user.
 */
import {
  newPoolSlots,
  POOL_SCRIPT,
  POOL_SHA256,
  PoolIdSchema,
  type PoolRecipe,
  PoolRecipeSchema,
} from "@opscrew/controllers";
import { APP_WAITS_FNS, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { autoscalePoolTokenFile, poolSecretsDir } from "./autoscale-pool";
import { APPS_DIR } from "./constants";
import {
  BOOT_ID_SH,
  controllerRunFile,
  controllerRunFns,
  newRunMark,
  refusalFns,
} from "./controller-run";
import { CRASH_LOOP_USER } from "./crash-loop";
import {
  CREATED_SLOTS_SH,
  type CreatedServer,
  createdBootId,
  createdServersList,
} from "./created-boot";
import {
  CREATED_COPIES_SCRIPT,
  CREATED_ENDING_TEXT,
  CREATED_SLOTS_FILE,
  createdCopiesScriptSha256,
  createdSlotsText,
  renderCreatedCopiesScript,
} from "./created-copies";
import type { AutoscaleFacts } from "./facts";
import { LISTED_AWK, POOL_REHEARSAL_FILE, POOL_SLOTS_FILE, POOL_WANTED_FILE } from "./pool-files";
import { PINNED_IMAGE_RE } from "./privilege";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  type DesiredPool,
  DesiredPoolSchema,
  type HostStep,
  Sha256Schema,
} from "./types";

export const POOL_CONTROLLER_VERSION = 1;

/** The script and the program, root's and shared by the server's apps. */
export const POOL_CONTROLLER_SCRIPT = "/usr/local/lib/opscrew/pool.sh";
export const POOL_CONTROLLER_PROGRAM = "/usr/local/lib/opscrew/pool.mjs";
export const POOL_SERVICE_UNIT = "/etc/systemd/system/opscrew-pool@.service";
export const POOL_TIMER_UNIT = "/etc/systemd/system/opscrew-pool@.timer";

/** There once a removal saw the provider's list empty, until a pool is installed again. */
export const POOL_GONE_FILE = "pool.gone";
/** The program's own lock. */
export const POOL_LOCK_FILE = "pool.lock";

/** Anything wrong or unfinished alerts after this long (point 5). */
const ALERT_AFTER_SEC = 600;
/** How long one round may take before it is stopped, and started again a minute later. */
const ROUND_SEC = 180;
const ROUNDS = 4;
/** What stopping the copy on a server that an install tried and left behind may take of one run. */
const STOP_ABANDONED_SEC = 150;
/** How long after the install's last sign of life a worker's copy there may go on with its job. */
const ABANDONED_JOB_SEC = 660;

export const controllersDir = (app: string) => `${APPS_DIR}/${app}/.controllers`;

/** Root's drop-in with the approved hashes. */
export function poolDropInPath(app: string): string {
  return `/etc/systemd/system/opscrew-pool@${app}.service.d/recipe.conf`;
}

export function poolRecipePath(app: string): string {
  return `${controllersDir(app)}/pool.json`;
}

/** Root's (0600): the first-boot file of every server, before `app` fills in what is one server's. */
function firstBootTemplatePath(app: string): string {
  return `${poolSecretsDir(app)}/first-boot.template`;
}

/** Root's: each server the pool may have (`./created-copies`). */
function createdTablePath(app: string): string {
  return `${controllersDir(app)}/${CREATED_SLOTS_FILE}`;
}

export function poolTimer(app: string): string {
  return `opscrew-pool@${app}.timer`;
}

/** The recipe the program holds itself to, always the same bytes for the same bounds. */
export function poolRecipeText(app: string, environment: string, desired: DesiredPool): string {
  const recipe: PoolRecipe = {
    schemaVersion: 1,
    controller: "pool",
    app,
    environment,
    poolId: desired.poolId,
    provider: desired.provider,
    location: desired.location,
    startedHours: desired.startedHours,
    apiPrices: desired.apiPrices,
    slots: desired.slots.map(({ name, serverType, hourlyPrice: { amount, currency } }) => ({
      name,
      serverType,
      hourlyPrice: { amount, currency },
    })),
  };
  return `${JSON.stringify(recipe, null, 2)}\n`;
}

export const POOL_SERVICE_TEXT = `# ${POOL_SERVICE_UNIT}
# Managed by OpsCrew: creates and deletes the servers on demand of %i (ADR 0042).
# \`opscrew destroy\` removes it.
[Unit]
Description=OpsCrew: servers on demand of %i
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service

[Service]
Type=oneshot
User=${CRASH_LOOP_USER}
Group=${CRASH_LOOP_USER}
SupplementaryGroups=docker
Environment=OPSCREW_APP=%i
Environment=OPSCREW_APPS_DIR=${APPS_DIR}
Environment=OPSCREW_POOL_PROGRAM=${POOL_CONTROLLER_PROGRAM}
ExecStart=${POOL_CONTROLLER_SCRIPT}
TimeoutStartSec=900
NoNewPrivileges=yes
`;

export const POOL_TIMER_TEXT = `# ${POOL_TIMER_UNIT}
# Managed by OpsCrew: looks at the servers on demand of %i every 60 seconds (ADR 0042).
[Unit]
Description=OpsCrew: servers on demand of %i, every 60 seconds

[Timer]
OnBootSec=60s
OnUnitActiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
`;

/**
 * Root's drop-in: the approved hashes, the image, and what only root can read: the credential, and
 * the first-boot file of each of `servers`, which has that server's key.
 */
export function poolDropInText(o: {
  app: string;
  recipeSha256: string;
  programSha256: string;
  nodeImage: string;
  servers: readonly string[];
}): string {
  return [
    `# ${poolDropInPath(o.app)}`,
    `# Managed by OpsCrew: what you approved for the servers on demand of ${o.app} (ADR 0042).`,
    "[Service]",
    `Environment=OPSCREW_RECIPE_SHA256=${o.recipeSha256}`,
    `Environment=OPSCREW_POOL_PROGRAM_SHA256=${o.programSha256}`,
    `Environment=OPSCREW_NODE_IMAGE=${o.nodeImage}`,
    `LoadCredential=controller-token:${autoscalePoolTokenFile(o.app)}`,
    ...o.servers.map(
      (name) => `LoadCredential=first-boot-${name}:${poolSecretsDir(o.app)}/first-boot-${name}`,
    ),
    "",
  ].join("\n");
}

/**
 * Keeps `TROUBLE_FILE`, a line `<since> <key> <action> <reason>` for each thing that is wrong or
 * unfinished. It reads what the run said (`trouble <key> <action> <reason>`, `still <key>`), then the
 * file as it was. With `known=no` the run couldn't look, so what it didn't mention stays.
 */
const TROUBLE_AWK = `
  FNR == 1 { part++ }
  part == 1 && $1 == "trouble" { key = $2; sub(/^trouble [^ ]+ /, ""); said[key] = $0; next }
  part == 1 && $1 == "still" { if (!($2 in said)) said[$2] = ""; next }
  part == 1 { next }
  $1 !~ /^[0-9]+$/ || NF < 3 { next }
  { since = ($1 + 0 > now + 0 ? now : $1); key = $2; sub(/^[^ ]+ [^ ]+ /, "") }
  key in said { if (said[key] == "") said[key] = $0; from[key] = since; next }
  known == "no" { print since " " key " " $0 }
  END { for (key in said) if (said[key] != "") print (key in from ? from[key] : now) " " key " " said[key] }
`;

/**
 * `pool_free <file>`: whether `pool.slots` says that the provider's list had nothing of the pool, and
 * no slot has or may have a server. One that was asked for, or whose create had no clear end, may.
 */
const POOL_FREE_SH = `pool_free() { # file, the start of app it must be from (any without one)
  [ -f "$1" ] && [ ! -L "$1" ] && awk -v boot="\${2:-}" '
    NR == 1 { if ($0 !~ /^slots 1 0 [0-9a-f-]+ ([0-9]+|-)$/ || (boot != "" && $4 != boot)) bad = 1; next }
    whole { bad = 1 }
    $0 == "end" { whole = 1; next }
    $2 != "none" && $2 != "waiting" { bad = 1 }
    END { exit (bad || !whole) }' "$1"
}
`;
export const POOL_FREE_FN = `${BOOT_ID_SH}
${POOL_FREE_SH}`;

/** The script of \`opscrew-pool@<app>\`: \`sh\` for dash and BusyBox. */
export function renderPoolScript(): string {
  return `#!/bin/sh
# opscrew-pool version ${POOL_CONTROLLER_VERSION}
# Managed by OpsCrew: creates and deletes the servers on demand of one app (ADR 0042).
# Runs every 60s as the deploy user via opscrew-pool@<app>.timer. It holds a lock of its own, never
# the app's, and touches no container of the app. The program it runs checks every server against the
# approved recipe, and takes the provider's own list for what exists. The credential comes from systemd
# and goes to the program on stdin only.
set -eu
LC_ALL=C
export LC_ALL

APP="\${OPSCREW_APP:-}"
APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"
PROGRAM="\${OPSCREW_POOL_PROGRAM:-${POOL_CONTROLLER_PROGRAM}}"
EXPECTED_RECIPE_SHA="\${OPSCREW_RECIPE_SHA256:-}"
EXPECTED_PROGRAM_SHA="\${OPSCREW_POOL_PROGRAM_SHA256:-}"
NODE_IMAGE="\${OPSCREW_NODE_IMAGE:-}"
CREDENTIALS="\${CREDENTIALS_DIRECTORY:-}"

case "$APP" in ''|-*|*[!a-z0-9-]*) echo "pool: invalid OPSCREW_APP" >&2; exit 2 ;; esac
for _sha in "$EXPECTED_RECIPE_SHA" "$EXPECTED_PROGRAM_SHA"; do
  case "$_sha" in *[!0-9a-f]*) echo "pool: invalid SHA-256 in the drop-in" >&2; exit 2 ;; esac
  [ "\${#_sha}" -eq 64 ] || { echo "pool: invalid SHA-256 in the drop-in" >&2; exit 2; }
done
case "$NODE_IMAGE" in *@sha256:*) ;; *) echo "pool: OPSCREW_NODE_IMAGE must be pinned by @sha256:" >&2; exit 2 ;; esac

APP_DIR="$APPS_DIR/$APP"
CTRL_DIR="$APP_DIR/.controllers"
RECIPE_FILE="$CTRL_DIR/pool.json"
WANTED_FILE="$CTRL_DIR/${POOL_WANTED_FILE}"
SLOTS_FILE="$CTRL_DIR/${POOL_SLOTS_FILE}"
TROUBLE_FILE="$CTRL_DIR/pool.trouble"
ALERTED_FILE="$CTRL_DIR/pool.alerted"
ACTIONS_LOG="$CTRL_DIR/actions.log"
LOCK_FILE="$CTRL_DIR/${POOL_LOCK_FILE}"
REHEARSAL_FILE="$CTRL_DIR/${POOL_REHEARSAL_FILE}"
CREATED_COPIES="\${OPSCREW_CREATED_COPIES:-${CREATED_COPIES_SCRIPT}}"
NAME="opscrew-pool-$APP"

for _p in "$APP_DIR" "$CTRL_DIR" "$RECIPE_FILE" "$PROGRAM" "$WANTED_FILE" "$SLOTS_FILE" "$TROUBLE_FILE" "$ALERTED_FILE" "$ACTIONS_LOG" "$LOCK_FILE" "$REHEARSAL_FILE"; do
  if [ -L "$_p" ]; then echo "pool: refusing symlink $_p" >&2; exit 2; fi
done
[ -d "$CTRL_DIR" ] || exit 0

HOLDER=$(printf '%s' "\${INVOCATION_ID:-pid-$$}" | tr -cd 'A-Za-z0-9._:-')
[ -n "$HOLDER" ] || HOLDER="pid-$$"
NOW_PAIR=$(date -u '+%Y-%m-%dT%H:%M:%SZ %s')
NOW_ISO=\${NOW_PAIR% *}
NOW_SEC=\${NOW_PAIR#* }
case "$NOW_SEC" in ''|*[!0-9]*) echo "pool: date -u +%s failed" >&2; exit 2 ;; esac
# Which start of app this is: a file from an earlier one says nothing now.
${BOOT_ID_SH}

log_action() { # action, reason, alertOwner
  _la_reason=$(printf '%s' "$2" | tr '\\t\\r\\n' '   ' | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')
  _la_alert=""
  if [ "$3" = true ]; then _la_alert=',"alertOwner":true'; fi
  (
    umask 027
    printf '{"time":"%s","controller":"pool","recipeHash":"%s","action":"%s","reason":"%s","holder":"%s"%s}\\n' \\
      "$NOW_ISO" "$EXPECTED_RECIPE_SHA" "$1" "$_la_reason" "$HOLDER" "$_la_alert" >> "$ACTIONS_LOG"
    chmod 0640 "$ACTIONS_LOG" 2>/dev/null || true
  )
}

${refusalFns("pool")}
${controllerRunFns("pool")}
SAID=""
end_run() { # exit code
  forget_refusals "$1"
  mark_run "$1"
  if [ -n "$SAID" ]; then rm -f "$SAID"; fi
}
trap 'end_run $? || true' EXIT

# One run at a time. Whoever started a program that is still there is gone, so it is ended first: it
# starts again from what is on disk and from the provider's list.
exec 8>"$LOCK_FILE"
if ! flock -n 8; then
  RUN=busy
  exit 0
fi
docker rm -f "$NAME" >/dev/null 2>&1 || true

# The approved recipe and program, before anything else.
sha_of() { sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1; }
refuse_changed() { # reason
  RUN=refused
  if ! said_lately "recipe-changed:$1" true; then log_action recipe-changed "$1" true; fi
  exit 1
}
if [ ! -f "$RECIPE_FILE" ] || [ "$(sha_of "$RECIPE_FILE")" != "$EXPECTED_RECIPE_SHA" ]; then
  refuse_changed "The recipe of the servers on demand (.controllers/pool.json) isn't the one you approved, so none is made or deleted. Run \\\`npx opscrew provision\\\` to put it back."
fi
if [ ! -f "$PROGRAM" ] || [ "$(sha_of "$PROGRAM")" != "$EXPECTED_PROGRAM_SHA" ]; then
  refuse_changed "The program for servers on demand ($PROGRAM) isn't the one you approved, so none is made or deleted. Run \\\`npx opscrew provision\\\` to put it back."
fi

${POOL_FREE_SH}
# An install makes one server to try it, and holds a lock on this file until that server is deleted.
# With nobody at it the install was cut off, or it couldn't delete the server: it goes now, whatever it
# runs. A worker's copy gets the time to end its job first.
ABANDONED=no
if [ -r "$REHEARSAL_FILE" ]; then
  exec 6< "$REHEARSAL_FILE"
  if flock -n 6; then ABANDONED=yes; fi
  exec 6<&-
fi
if [ "$ABANDONED" = yes ] && [ "$(head -n 1 "$WANTED_FILE" 2>/dev/null)" != "remove 1 $BOOT" ]; then
  _ab_said=$(OPSCREW_POOL_GOES=1 timeout ${STOP_ABANDONED_SEC} sh "$CREATED_COPIES" "$APP" stop-all < /dev/null 2>/dev/null 8>&-) || true
  _ab_age=$((NOW_SEC - $(stat -c %Y "$REHEARSAL_FILE" 2>/dev/null || echo 0)))
  case "$_ab_said" in
    *"${CREATED_ENDING_TEXT}"*) if [ "$_ab_age" -ge 0 ] && [ "$_ab_age" -lt ${ABANDONED_JOB_SEC} ]; then ABANDONED=ending; fi ;;
  esac
  if [ "$ABANDONED" = yes ]; then
    _ab_tmp=$(mktemp "$CTRL_DIR/.pool-wanted.XXXXXX")
    printf 'remove 1 %s\\nend\\n' "$BOOT" > "$_ab_tmp"
    chmod 0640 "$_ab_tmp"
    mv -f "$_ab_tmp" "$WANTED_FILE"
  fi
fi

# printf is the shell's own, so nothing of this is an argument that others on the server can see.
b64() { base64 < "$1" | tr -d '\\n'; }
file_line() { # key, file; "-" says that there is none, which isn't an empty one
  if [ -f "$2" ] && [ ! -L "$2" ] && [ -r "$2" ]; then printf '%s %s\\n' "$1" "$(b64 "$2")"; else printf '%s -\\n' "$1"; fi
}
${APP_WAITS_FNS}
# While the app is stopped, closed or its deploys are paused, no copy starts. A server that only waits for its
# first one isn't kept for that: it goes at the end of its paid hour, and is asked for again later. A
# promotion's hold marks the app as stopped too, for its few minutes only.
wanted_line() {
  if [ -f "$WANTED_FILE" ] && { { app_stopped "$APP_DIR" && ! app_held "$APP_DIR"; } || app_closed "$APP_DIR" || deploys_paused "$APP_DIR"; }; then
    printf 'wanted %s\\n' "$(sed -e '/^[^ ]* new$/d' -e '/^[^ ]* new /d' "$WANTED_FILE" | base64 | tr -d '\\n')"
  else
    file_line wanted "$WANTED_FILE"
  fi
}
program_input() {
  printf 'recipe %s\\nrecipe-sha256 %s\\n' "$(b64 "$RECIPE_FILE")" "$EXPECTED_RECIPE_SHA"
  printf 'boot %s\\n' "$BOOT"
  wanted_line
  file_line slots "$SLOTS_FILE"
  printf 'run %s\\n' "$HOLDER-$RUN_ID"
  printf 'credential %s\\n' "$(head -n 1 "$CREDENTIALS/controller-token")"
  for _pi_file in "$CREDENTIALS"/first-boot-*; do
    if [ -f "$_pi_file" ]; then printf 'first-boot %s %s\\n' "\${_pi_file##*/first-boot-}" "$(b64 "$_pi_file")"; fi
  done
  echo end
}
run_program() {
  program_input | timeout -k 10 ${ROUND_SEC} docker run --rm -i --name "$NAME" --log-driver none \\
    --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 \\
    --memory 256m --pids-limit 64 \\
    --mount "type=bind,src=$PROGRAM,dst=/pool.mjs,readonly" \\
    "$NODE_IMAGE" node /pool.mjs 2>/dev/null 8>&-
}
save_slots() { # what the program said
  _ss_tmp=$(mktemp "$CTRL_DIR/.slots.XXXXXX")
  printf '%s\\n' "$1" | sed -n 's/^file //p' > "$_ss_tmp"
  # Nothing is made or deleted unless what comes next is on disk, whole.
  if [ "$(tail -n 1 "$_ss_tmp")" != end ]; then rm -f "$_ss_tmp"; return 1; fi
  chmod 0640 "$_ss_tmp"
  mv -f "$_ss_tmp" "$SLOTS_FILE"
}

SAID=$(mktemp "$CTRL_DIR/.said.XXXXXX")
KNOWN=yes
trouble() { printf 'trouble %s refused-state %s\\n' "$1" "$2" >> "$SAID"; KNOWN=no RUN=refused; }
ROUND=0
MORE=yes
if [ -z "$CREDENTIALS" ] || [ ! -r "$CREDENTIALS/controller-token" ]; then
  MORE=no
  trouble credential "The credential of the servers on demand isn't there for the program, so none is made or deleted. Run \\\`npx opscrew rotate controller-token\\\` to put it there again."
fi
while [ "$MORE" = yes ] && [ "$ROUND" -lt ${ROUNDS} ]; do
  MORE=no
  ROUND=$((ROUND + 1))
  # A long run isn't taken for one that stopped.
  if [ "$ROUND" -gt 1 ]; then mark_run 0 || true; fi
  OUT=$(run_program) || OUT=""
  case "$(printf '%s\\n' "$OUT" | tail -n 1)" in
    "result ok") ;;
    "result refused") RUN=refused ;;
    *)
      docker rm -f "$NAME" >/dev/null 2>&1 || true
      trouble program "The program for servers on demand didn't finish, so it can't tell what exists. It tries again every minute. Check Docker on app: docker ps."
      break
      ;;
  esac
  case "
$OUT" in
    *"
file "*)
      if ! save_slots "$OUT"; then
        trouble disk "What the program knows of the servers on demand (.controllers/${POOL_SLOTS_FILE}) can't be written, so none is made or deleted. Check that app's disk isn't full: df -h."
        break
      fi
      ;;
  esac
  printf '%s\\n' "$OUT" | sed -n '/^trouble /p; /^still /p' >> "$SAID"
  # Without a list nobody knows how the rest is.
  if printf '%s\\n' "$OUT" | grep -qE '^trouble (list|recipe|credential|provider) '; then KNOWN=no; fi
  printf '%s\\n' "$OUT" | sed -n 's/^note //p' > "$SAID.notes"
  while read -r _note_action _note_reason; do
    log_action "$_note_action" "$_note_reason" false
  done < "$SAID.notes"
  rm -f "$SAID.notes"
  if printf '%s\\n' "$OUT" | grep -qxF again; then MORE=yes; fi
done

# Nothing is left of the server that an install tried. Its file goes last, so this is done again if cut.
# Without its file a removal of the whole pool has taken over, and what is in pool.wanted is that one's.
if [ "$ABANDONED" = yes ] && [ "$KNOWN" = yes ] && [ -e "$REHEARSAL_FILE" ] && pool_free "$SLOTS_FILE" "$BOOT"; then
  rm -f "$WANTED_FILE"
  rm -f "$REHEARSAL_FILE"
fi

# What has been wrong or unfinished for ten minutes alerts, then once an hour while it lasts.
_tf_tmp=$(mktemp "$CTRL_DIR/.trouble.XXXXXX")
if [ -f "$TROUBLE_FILE" ]; then _tf_from=$TROUBLE_FILE; else _tf_from=/dev/null; fi
# The first line only makes sure that awk sees two files.
{ echo said; cat "$SAID"; } > "$SAID.all"
awk -v now="$NOW_SEC" -v known="$KNOWN" '${TROUBLE_AWK}' "$SAID.all" "$_tf_from" | sort -k 2 > "$_tf_tmp"
rm -f "$SAID.all"
chmod 0640 "$_tf_tmp"
mv -f "$_tf_tmp" "$TROUBLE_FILE"
ALERTS=no
while read -r _t_since _t_key _t_action _t_reason; do
  if [ $((NOW_SEC - _t_since)) -lt ${ALERT_AFTER_SEC} ]; then continue; fi
  ALERTS=yes
  if ! said_lately "$_t_key" true; then log_action "$_t_action" "$_t_reason" true; fi
done < "$TROUBLE_FILE"
# Over only when nothing at all is wrong or on its way: what comes next for a server is another line
# of the same trouble, and starts its own ten minutes.
if [ "$ALERTS" = no ] && [ "$KNOWN" = yes ] && [ ! -s "$TROUBLE_FILE" ] && newest_alerts; then
  log_action resumed "The servers on demand are as they should be again." false
fi
`;
}

export function poolControllerHashes() {
  return {
    script: sha256Hex(renderPoolScript()),
    program: POOL_SHA256,
    service: sha256Hex(POOL_SERVICE_TEXT),
    timer: sha256Hex(POOL_TIMER_TEXT),
    copies: createdCopiesScriptSha256(),
  };
}

const CreatedServersSchema = DesiredPoolSchema.shape.created.shape.servers;
const WIREGUARD_KEY = /^[A-Za-z0-9+/]{43}=$/;

const PoolStepParamsSchema = z.strictObject({
  app: AppNameSchema,
  /** The approved bounds, as \`pool.json\` has them. */
  recipe: z.string().min(2),
  recipeSha256: Sha256Schema,
  scriptVersion: z.number().int().positive(),
  scriptSha256: Sha256Schema,
  programSha256: Sha256Schema,
  serviceSha256: Sha256Schema,
  timerSha256: Sha256Schema,
  copiesSha256: Sha256Schema,
  nodeImage: z.string().regex(PINNED_IMAGE_RE),
  /** Every server's first-boot file, without what `app` fills in. */
  firstBoot: z.string().min(1),
  firstBootSha256: Sha256Schema,
  /** `[{name, address, service}]` */
  servers: z.string().min(2),
  /** Public keys that are given up, with a space between. */
  retiredKeys: z.string().optional(),
});

/** Every file of root's the step writes, with its mode, for an app and an approved recipe. */
function poolFiles(o: {
  app: string;
  recipe: string;
  nodeImage: string;
  firstBoot: string;
  servers: readonly CreatedServer[];
}) {
  const dropIn = poolDropInText({
    app: o.app,
    recipeSha256: sha256Hex(o.recipe),
    programSha256: POOL_SHA256,
    nodeImage: o.nodeImage,
    servers: o.servers.map((server) => server.name),
  });
  return [
    { path: POOL_CONTROLLER_SCRIPT, mode: "755", text: renderPoolScript() },
    { path: POOL_CONTROLLER_PROGRAM, mode: "644", text: POOL_SCRIPT },
    { path: POOL_SERVICE_UNIT, mode: "644", text: POOL_SERVICE_TEXT },
    { path: POOL_TIMER_UNIT, mode: "644", text: POOL_TIMER_TEXT },
    { path: poolDropInPath(o.app), mode: "644", text: dropIn },
    { path: poolRecipePath(o.app), mode: "644", text: o.recipe },
    { path: CREATED_COPIES_SCRIPT, mode: "755", text: renderCreatedCopiesScript() },
    { path: firstBootTemplatePath(o.app), mode: "600", text: o.firstBoot },
  ];
}

/** The step that installs the program with the approved bounds, or updates it. */
export function poolControllerStep(
  facts: AutoscaleFacts | undefined,
  options: { app: string; environment: string; nodeImage: string; desired: DesiredPool },
): HostStep {
  const { app, desired, nodeImage } = options;
  const { firstBoot, servers, retiredKeys = [] } = desired.created;
  if (servers.map((s) => s.name).join() !== desired.slots.map((s) => s.name).join()) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The pool's servers and their first-boot files aren't the same ones.",
    );
  }
  const recipe = poolRecipeText(app, options.environment, desired);
  const hashes = poolControllerHashes();
  const firstBootSha256 = sha256Hex(firstBoot);
  const installed = facts?.pool;
  const keys = installed?.keys?.[app] ?? {};
  const table = createdSlotsText(
    servers.map(({ name, address, service }) => ({
      name,
      address,
      service,
      boot: createdBootId({
        templateSha256: firstBootSha256,
        address,
        service,
        publicKey: keys[name] ?? "",
      }),
    })),
  );
  const inPlace =
    installed !== undefined &&
    installed.timers[app] === true &&
    // Until this step takes it back, the program deletes every server and nothing scales.
    installed.going?.includes(app) !== true &&
    servers.every(({ name }) => keys[name] !== undefined && !retiredKeys.includes(keys[name])) &&
    [
      ...poolFiles({ app, recipe, nodeImage, firstBoot, servers }),
      { path: createdTablePath(app), mode: "644", text: table },
    ].every(({ path, mode, text }) => {
      const file = installed.files[path];
      return file?.owner === "root" && file.mode === mode && file.sha256 === sha256Hex(text);
    });
  const prices = [
    ...new Set(
      desired.slots.map(
        (slot) =>
          `${slot.serverType} at ${slot.hourlyPrice.amount} ${slot.hourlyPrice.currency} an hour`,
      ),
    ),
  ];
  return {
    id: "pool",
    title: `Install the program that makes and deletes ${app}'s servers on demand (at most ${desired.slots.length}, at ${desired.provider} in ${desired.location})`,
    scope: "app",
    state: inPlace ? "in-place" : "change",
    reason: inPlace
      ? "The program, its timer and the approved recipe are already in place."
      : `Installs ${POOL_CONTROLLER_SCRIPT}, its program, a timer that runs it every 60 seconds, and ${poolRecipePath(app)}. The pool's own id is ${desired.poolId}: every server, address and disk that the program makes carries it at your provider, and the program counts, uses and deletes nothing without it. It makes only ${desired.slots.map((slot) => slot.name).join(", ")} (${prices.join("; ")}), one at a time, and deletes one once the scaling controller saw its copy stopped. Each gets a key of its own for the app's private network, made on app. It goes only into the data that server starts with, which your provider keeps while the server exists.${retiredKeys.length === 0 ? "" : ` ${retiredKeys.length === 1 ? "One earlier key is" : `${retiredKeys.length} earlier keys are`} given up for new ones, and a server that started with one is replaced.`} ${CREATED_COPIES_SCRIPT} keeps their copies on the release and the settings that app runs.`,
    params: {
      app,
      recipe,
      recipeSha256: sha256Hex(recipe),
      scriptVersion: POOL_CONTROLLER_VERSION,
      scriptSha256: hashes.script,
      programSha256: hashes.program,
      serviceSha256: hashes.service,
      timerSha256: hashes.timer,
      copiesSha256: hashes.copies,
      nodeImage,
      firstBoot,
      firstBootSha256,
      servers: JSON.stringify(
        servers.map(({ name, address, service }) => ({ name, address, service })),
      ),
      ...(retiredKeys.length === 0 ? {} : { retiredKeys: retiredKeys.join(" ") }),
    },
  };
}

/** Prints the names of a recipe's servers, one per line, for the file given after it. */
export const POOL_NAMES_SED = `sed -n 's/^      "name": "\\([a-z][a-z0-9-]*\\)",$/\\1/p'`;

/**
 * Read-only part of the autoscaler's inspection: `pool <path> <mode> <owner> <sha256>` for each file
 * of the program that is there, `pool-timer <app>` for each timer that is on, `pool-key <app> <server>
 * <public key>` for each server it can make, `pool-token <app>` for each credential, `pool-set <app>`
 * for each app with settings for the copies on such servers, `pool-release <app>` where they have a
 * release, `pool-rehearsed <app> <provider> <location>` where an install tried one, `pool-going <app>`
 * where a removal began to take the pool away, `pool-recipe <app> <pool's id> <provider> <location>
 * <name>…`, and `pool-listed <app> <name>/<id>…` with what the program's last list had. It needs the
 * snippet's `stat_hash`.
 */
export const POOL_INSPECT_SNIPPET = `
for f in ${POOL_CONTROLLER_SCRIPT} ${POOL_CONTROLLER_PROGRAM} ${POOL_SERVICE_UNIT} ${POOL_TIMER_UNIT} /etc/systemd/system/opscrew-pool@*.service.d/recipe.conf ${APPS_DIR}/*/.controllers/pool.json ${APPS_DIR}/*/.controllers/${CREATED_SLOTS_FILE} ${CREATED_COPIES_SCRIPT} ${firstBootTemplatePath("*")}; do
  s=$(stat_hash "$f"); [ -n "$s" ] && echo "pool $f $s"
done
for f in /etc/systemd/system/opscrew-pool@*.service.d; do
  [ -d "$f" ] || continue
  a=\${f#/etc/systemd/system/opscrew-pool@}
  a=\${a%.service.d}
  if systemctl is-enabled --quiet "opscrew-pool@$a.timer" 2>/dev/null && systemctl is-active --quiet "opscrew-pool@$a.timer" 2>/dev/null; then echo "pool-timer $a"; fi
done
for f in ${poolSecretsDir("*")}/slot-*.pub; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  d=\${f%/*} n=\${f##*/slot-}
  n=\${n%.pub}
  if [ "$(stat -c %u:%a "$d/slot-$n.key" 2>/dev/null)" = 0:600 ] && [ "$(stat -c %u:%a "$d/first-boot-$n" 2>/dev/null)" = 0:600 ]; then echo "pool-key \${d##*/} $n $(head -n 1 "$f")"; fi
done
for f in ${autoscalePoolTokenFile("*")}; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  a=\${f%/controller-token}
  echo "pool-token \${a##*/}"
done
for f in ${APPS_DIR}/*/.controllers/created; do
  [ -d "$f" ] || continue
  a=\${f%/.controllers/created}
  echo "pool-set \${a##*/}"
done
for f in ${poolSecretsDir("*")}/rehearsed; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  a=\${f%/rehearsed}
  echo "pool-rehearsed \${a##*/} $(head -n 1 "$f")"
done
for f in ${APPS_DIR}/*/.controllers/created/image; do
  [ -f "$f" ] || continue
  a=\${f%/.controllers/created/image}
  echo "pool-release \${a##*/}"
done
for f in ${APPS_DIR}/*/.controllers/${POOL_WANTED_FILE}; do
  [ -f "$f" ] && [ ! -L "$f" ] && [ ! -e "\${f%/*}/${POOL_REHEARSAL_FILE}" ] || continue
  a=\${f%/.controllers/*}
  case "$(head -n 1 "$f")" in "remove 1" | "remove 1 "*) echo "pool-going \${a##*/}" ;; esac
done
for f in ${APPS_DIR}/*/.controllers/pool.json; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  a=\${f#${APPS_DIR}/}
  c=\${f%/*}
  if [ -f "$c/${POOL_SLOTS_FILE}" ] && [ ! -L "$c/${POOL_SLOTS_FILE}" ]; then echo "pool-listed \${a%%/*} $(awk '${LISTED_AWK}' "$c/${POOL_SLOTS_FILE}" | tr '\\n' ' ')"; fi
  echo "pool-recipe \${a%%/*} $(sed -n -e 's/^  "poolId": "\\([^"]*\\)",$/\\1/p' -e 's/^  "provider": "\\([^"]*\\)",$/\\1/p' -e 's/^  "location": "\\([^"]*\\)",$/\\1/p' "$f" | tr '\\n' ' ')$(${POOL_NAMES_SED} "$f" | tr '\\n' ' ')"
done`.trim();

/** A server as {@link LISTED_AWK} has it: its name, and its id at the provider or `-`. */
const LISTED_SERVER = /^([a-z][a-z0-9-]*)\/([^\s/]+)$/;

/** Reads the lines of {@link POOL_INSPECT_SNIPPET}; undefined when there are none. */
export function parsePoolFacts(text: string): AutoscaleFacts["pool"] {
  const files: NonNullable<AutoscaleFacts["pool"]>["files"] = {};
  const timers: Record<string, boolean> = {};
  const keys: Record<string, Record<string, string>> = {};
  const tokens: string[] = [];
  const sets: string[] = [];
  const releases: string[] = [];
  const going: string[] = [];
  const listed: NonNullable<NonNullable<AutoscaleFacts["pool"]>["listed"]> = {};
  const rehearsed: Record<string, string> = {};
  const recipes: NonNullable<NonNullable<AutoscaleFacts["pool"]>["recipes"]> = {};
  for (const line of text.split(/\r?\n/)) {
    const words = line.trim().split(/\s+/);
    const [kind, name = "", mode, owner, sha256] = words;
    if (kind === "pool" && mode && owner && sha256 && Sha256Schema.safeParse(sha256).success) {
      files[name] = { mode, owner, sha256 };
    } else if (kind === "pool-timer" && AppNameSchema.safeParse(name).success) {
      timers[name] = true;
    } else if (kind === "pool-key" && AppNameSchema.safeParse(name).success && mode && owner) {
      if (WIREGUARD_KEY.test(owner)) keys[name] = { ...keys[name], [mode]: owner };
    } else if (kind === "pool-token" && AppNameSchema.safeParse(name).success) {
      tokens.push(name);
    } else if (kind === "pool-set" && AppNameSchema.safeParse(name).success) {
      sets.push(name);
    } else if (kind === "pool-release" && AppNameSchema.safeParse(name).success) {
      releases.push(name);
    } else if (kind === "pool-going" && AppNameSchema.safeParse(name).success) {
      going.push(name);
    } else if (kind === "pool-listed" && AppNameSchema.safeParse(name).success) {
      const there = words.slice(2).flatMap((word) => {
        const [, server, id] = LISTED_SERVER.exec(word) ?? [];
        return server === undefined ? [] : [id === "-" ? { name: server } : { name: server, id }];
      });
      if (there.length > 0) listed[name] = there;
    } else if (kind === "pool-rehearsed" && AppNameSchema.safeParse(name).success) {
      if (words.length === 4) rehearsed[name] = `${mode} ${owner}`;
    } else if (kind === "pool-recipe" && AppNameSchema.safeParse(name).success) {
      const [, , id, provider, location, ...slots] = words;
      const poolId = PoolIdSchema.safeParse(id).data;
      if (poolId !== undefined && provider && location && slots.length > 0) {
        recipes[name] = { poolId, provider, location, slots };
      }
    }
  }
  const found = [Object.keys(files), Object.keys(timers), tokens, sets];
  if (found.every((each) => each.length === 0)) return undefined;
  return {
    files,
    timers,
    ...(Object.keys(keys).length === 0 ? {} : { keys }),
    ...(tokens.length === 0 ? {} : { tokens }),
    ...(sets.length === 0 ? {} : { sets }),
    ...(releases.length === 0 ? {} : { releases }),
    ...(going.length === 0 ? {} : { going }),
    ...(Object.keys(listed).length === 0 ? {} : { listed }),
    ...(Object.keys(rehearsed).length === 0 ? {} : { rehearsed }),
    ...(Object.keys(recipes).length === 0 ? {} : { recipes }),
  };
}

const FAIL_FN = `fail() { echo "$1" >&2; exit "\${2:-1}"; }\n`;

/** The scripts of the `pool` step that installs it; `./pool-removal` has those of its removal. */
export function poolControllerStepScripts(step: HostStep): StepScripts {
  const parsed = PoolStepParamsSchema.safeParse(step.params);
  if (!parsed.success) throw new OpsCrewError("INVALID_INPUT", 'The "pool" step is invalid.');
  const p = parsed.data;
  const hashes = poolControllerHashes();
  let recipe: PoolRecipe | undefined;
  let servers: CreatedServer[] | undefined;
  try {
    recipe = PoolRecipeSchema.safeParse(JSON.parse(p.recipe)).data;
    servers = CreatedServersSchema.safeParse(JSON.parse(p.servers)).data;
  } catch {
    // Said below, like any other recipe that isn't one.
  }
  if (recipe === undefined || recipe.app !== p.app || sha256Hex(p.recipe) !== p.recipeSha256) {
    throw new OpsCrewError("INVALID_INPUT", 'The "pool" step\'s recipe is invalid.');
  }
  if (
    servers === undefined ||
    servers.map((s) => s.name).join() !== recipe.slots.map((s) => s.name).join() ||
    sha256Hex(p.firstBoot) !== p.firstBootSha256 ||
    (p.retiredKeys ?? "").split(" ").some((key) => key !== "" && !WIREGUARD_KEY.test(key))
  ) {
    throw new OpsCrewError("INVALID_INPUT", 'The "pool" step\'s servers are invalid.');
  }
  if (
    p.scriptSha256 !== hashes.script ||
    p.programSha256 !== hashes.program ||
    p.serviceSha256 !== hashes.service ||
    p.timerSha256 !== hashes.timer ||
    p.copiesSha256 !== hashes.copies
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      'The "pool" step was made by another OpsCrew version. Plan again before applying it.',
    );
  }
  const files = poolFiles({ ...p, servers });
  const scriptParams = {
    CTRL_DIR: controllersDir(p.app),
    LOCK_FILE: `${controllersDir(p.app)}/${POOL_LOCK_FILE}`,
    RUN_FILE: `${controllersDir(p.app)}/${controllerRunFile("pool")}`,
    SLOTS_FILE: `${controllersDir(p.app)}/${POOL_SLOTS_FILE}`,
    WANTED_FILE: `${controllersDir(p.app)}/${POOL_WANTED_FILE}`,
    RECIPE_FILE: poolRecipePath(p.app),
    POOL_ID: recipe.poolId,
    PLACE: `${recipe.provider} ${recipe.location}`,
    NAMES: recipe.slots.map((slot) => slot.name).join(" "),
    DROPIN_FILE: poolDropInPath(p.app),
    TOKEN_FILE: autoscalePoolTokenFile(p.app),
    SECRETS_DIR: poolSecretsDir(p.app),
    TEMPLATE: firstBootTemplatePath(p.app),
    TEMPLATE_SHA: p.firstBootSha256,
    TABLE_FILE: createdTablePath(p.app),
    SERVERS: createdServersList(servers),
    RETIRE: p.retiredKeys ?? "",
    TIMER_NAME: poolTimer(p.app),
    NODE_IMAGE: p.nodeImage,
    // Each with its mode and hash; no path here has a space or a colon.
    FILES: files.map(({ path, mode, text }) => `${path}:${mode}:${sha256Hex(text)}`).join(" "),
  };
  const split = "path=${item%%:*}; sha=${item##*:}; mode=${item#*:}; mode=${mode%%:*}";
  const ready = `wrong=''
for item in $FILES; do
  ${split}
  if [ ! -f "$path" ] || [ -L "$path" ] || [ "$(stat -c '%a %U' "$path" 2>/dev/null)" != "$mode root" ] || [ "$(sha256sum "$path" | cut -d ' ' -f 1)" != "$sha" ]; then wrong="$wrong $path"; fi
done
`;
  return {
    payload: `${files.map(({ text }) => Buffer.from(text, "utf8").toString("base64")).join("\n")}\n`,
    check: buildScript(
      "pool.check",
      scriptParams,
      `${CREATED_SLOTS_SH}
going=no
# A removal began, unless it is what an install left of the server it tried.
if [ ! -e "$CTRL_DIR/${POOL_REHEARSAL_FILE}" ]; then
  case "$(head -n 1 "$WANTED_FILE" 2>/dev/null)" in "remove 1" | "remove 1 "*) going=yes ;; esac
fi
${ready}if [ "$going" = no ] && [ -z "$wrong" ] && slots_right && [ -f "$SLOTS_FILE" ] && docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 && systemctl is-enabled --quiet "$TIMER_NAME" 2>/dev/null && systemctl is-active --quiet "$TIMER_NAME" 2>/dev/null; then
  echo state=in-place
else
  echo state=change
fi`,
    ),
    apply: buildScript(
      "pool.apply",
      scriptParams,
      `${FAIL_FN}${POOL_FREE_FN}${CREATED_SLOTS_SH}
[ -f "$TOKEN_FILE" ] && [ ! -L "$TOKEN_FILE" ] || fail "The credential of the servers on demand ($TOKEN_FILE) must be on app first."
[ ! -L "$CTRL_DIR" ] || fail "$CTRL_DIR must not be a symlink."
install -d -m 0755 -o root -g root "$(dirname "$DROPIN_FILE")"
install -d -m 0750 -o ${CRASH_LOOP_USER} -g ${CRASH_LOOP_USER} "$(dirname "$CTRL_DIR")" "$CTRL_DIR"
# No run goes on or starts with half of the files.
[ ! -L "$LOCK_FILE" ] || fail "$LOCK_FILE must not be a symlink."
if [ ! -e "$LOCK_FILE" ]; then
  : > "$LOCK_FILE"
  chown ${CRASH_LOOP_USER}:${CRASH_LOOP_USER} "$LOCK_FILE"
fi
exec 8< "$LOCK_FILE"
flock -w 240 8 || fail "The program for servers on demand is still at work. Nothing was changed. Try again in a few minutes."
# A server of an id, a name, a provider or a location that goes would be on no list any more, and cost on.
if [ -f "$RECIPE_FILE" ] && [ ! -L "$RECIPE_FILE" ]; then
  goes=no
  id=$(sed -n 's/^  "poolId": "\\([^"]*\\)",$/\\1/p' "$RECIPE_FILE")
  if [ -n "$id" ] && [ "$id" != "$POOL_ID" ]; then
    fail "The pool on app has the id $id, and this plan has $POOL_ID: another computer installed that one. With this one's id nobody would find its servers at your provider, so the program there stays as it is."
  fi
  was=$(sed -n -e 's/^  "provider": "\\([^"]*\\)",$/\\1/p' -e 's/^  "location": "\\([^"]*\\)",$/\\1/p' "$RECIPE_FILE" | tr '\\n' ' ')
  if [ "\${was% }" != "$PLACE" ]; then goes=yes; fi
  for name in $(${POOL_NAMES_SED} "$RECIPE_FILE"); do
    case " $NAMES " in *" $name "*) ;; *) goes=yes ;; esac
  done
  if [ "$goes" = yes ] && ! pool_free "$SLOTS_FILE" "$BOOT"; then
    fail "The installed pool has servers that the new plan doesn't, and they aren't deleted yet. Nothing was changed. Run the command again: it deletes them first."
  fi
fi
# The pool comes back: an earlier removal asks for nothing any more.
if [ -f "$WANTED_FILE" ] && [ ! -L "$WANTED_FILE" ]; then
  case "$(head -n 1 "$WANTED_FILE")" in "remove 1" | "remove 1 "*) rm -f "$WANTED_FILE" ;; esac
fi
rm -f "$CTRL_DIR/${POOL_GONE_FILE}"
first=yes
if [ -e "$DROPIN_FILE" ]; then first=no; fi
# Each file's text comes on stdin, in this order.
for item in $FILES; do
  ${split}
  IFS= read -r text || fail "The text of $path did not arrive." 2
  [ ! -L "$path" ] || fail "$path must not be a symlink."
  mkdir -p "$(dirname "$path")"
  tmp=$(mktemp "$(dirname "$path")/.opscrew.XXXXXX")
  printf '%s' "$text" | base64 -d > "$tmp"
  chown root:root "$tmp"
  chmod "0$mode" "$tmp"
  if [ "$(sha256sum "$tmp" | cut -d ' ' -f 1)" != "$sha" ]; then rm -f "$tmp"; fail "$path didn't arrive as approved."; fi
  mv -f "$tmp" "$path"
done
# Each server's key stays on app: only its first-boot file has it too.
(umask 077 && make_slots)
# A pool that never was has every slot free. One that lost its files doesn't know: it waits.
if [ "$first" = yes ] && [ ! -e "$SLOTS_FILE" ]; then
  tmp=$(mktemp "$CTRL_DIR/.slots.XXXXXX")
  printf '${newPoolSlots("%s").replaceAll("\n", "\\n")}' "$BOOT" > "$tmp"
  chown ${CRASH_LOOP_USER}:${CRASH_LOOP_USER} "$tmp"
  chmod 0640 "$tmp"
  mv -f "$tmp" "$SLOTS_FILE"
fi
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || docker pull "$NODE_IMAGE"
${newRunMark(CRASH_LOOP_USER)}
systemctl daemon-reload
exec 8<&-
systemctl enable --now --quiet "$TIMER_NAME"`,
    ),
    verify: buildScript(
      "pool.verify",
      scriptParams,
      `${FAIL_FN}${CREATED_SLOTS_SH}
${ready}[ -z "$wrong" ] || fail "Not as approved:$wrong" 5
slots_right || fail "The first-boot files of the servers on demand aren't as approved." 5
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || fail "Pinned Node image $NODE_IMAGE is not present locally." 5
systemctl is-enabled --quiet "$TIMER_NAME" || fail "$TIMER_NAME is not enabled." 5
systemctl is-active --quiet "$TIMER_NAME" || fail "$TIMER_NAME is not active." 5`,
    ),
    doing: `installing the program for ${p.app}'s servers on demand`,
    timeoutMs: 600_000,
  };
}
