// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX sh, not JS templates.
/**
 * Moving an encrypted environment's data in and out of `/srv/crypt/<app>` (feature 081, T8106;
 * Plan design 12, FR-8126, FR-8127):
 * - {@link planCryptMoveIn} and {@link planCryptMoveOut}: hash-bound plans listing every data
 *   folder and named volume by path with its size, downtime estimate (bytes ÷ 100 MB/s, at
 *   least 1 minute, explicitly labelled an estimate), typed confirmation (`<app>-encrypt` for in;
 *   `allowDestroy` + `<app>-encryption` for out), and the unencrypted-backups notice. The hash
 *   leaves the sizes out: a running app changes them;
 * - {@link renderCryptMoveInScript} and {@link renderCryptMoveOutScript}: POSIX `sh` scripts using
 *   `.start.lock` and the unlock script's lock (`flock`), a refusal to copy over a destination that
 *   holds data, byte-and-file-count verification, rollback on any pre-removal failure, a record
 *   (`.crypt-move`) that any later run goes on from after an interruption, preservation of feature
 *   079's `.stopped` state, and full cleanup on move-out. The move in leaves the `encryption` hold
 *   (`@opscrew/core`'s table), which the first deploy of the encrypted plan ends, and that plan's
 *   `snapshot.sh`, which refuses to end it;
 * - {@link applyCryptMoveIn} and {@link applyCryptMoveOut}: enforce plan hash, typed confirmation,
 *   `allowDestroy` (for out), and Compose digest before running on the server.
 */
import type { RemoteExec } from "@opscrew/contracts";
import {
  APP_WAITS_FNS,
  CLOSED_MESSAGE,
  canonicalJson,
  HELD_MESSAGE,
  holdLine,
  isPlanHash,
  LOCKED_HOLD_ID,
  OpsCrewError,
  otherHoldTest,
  sha256Hex,
} from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR, DATA_DIR } from "./constants";
import {
  CRYPT_MARKER_FILE,
  CRYPT_MOVE_FILE,
  CRYPT_TMPFILES_PATH,
  CryptAppNameSchema,
  CryptDeployUserSchema,
  cryptConfigPath,
  cryptFilePath,
  cryptLockPath,
  cryptMapperName,
  cryptMarkerText,
  cryptMountPoint,
  cryptSudoersPath,
  cryptUnitName,
  cryptUnitPath,
  cryptUnlockedMarker,
} from "./crypt-files";
import { readFailure, runAsRoot } from "./privilege";
import { buildScript, shellQuote } from "./shell";

/** Copy throughput assumed for the downtime estimate: 100 MB/s (design 12). */
export const CRYPT_MOVE_BYTES_PER_SECOND = 100 * 1024 * 1024;

/** Required notice about older provider backups and snapshots (T8106 Accept, FR-8126). */
export const CRYPT_MOVE_BACKUP_NOTICE =
  "older provider backups and snapshots still hold the data unencrypted; delete them in the provider's console";

const SafePathSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9/_.-]{1,255}$/, { message: "must be a safe absolute path" })
  .refine((p) => !p.split("/").includes(".."), { message: "must not contain .." });

const DockerVolumeNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/, { message: "must be a valid Docker volume name" });

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** One data folder or named volume included in a move-in or move-out plan. */
export const CryptMoveItemSchema = z.strictObject({
  kind: z.enum(["data", "volume"]),
  name: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/),
  sourcePath: SafePathSchema,
  destPath: SafePathSchema,
  /** Optional Docker named volume to remove after a move-in succeeds. */
  dockerVolume: DockerVolumeNameSchema.optional(),
  bytes: z.int().nonnegative(),
  /**
   * An interrupted move left this source: half of a copy, or the older one of two. The app uses
   * `destPath` already, so the source is only removed.
   */
  finish: z.literal(true).optional(),
});
export type CryptMoveItem = z.infer<typeof CryptMoveItemSchema>;

/** How `.crypt-move` names an item, the same in both directions (`data/db`, `volumes/uploads`). */
export function cryptMoveKey(item: Pick<CryptMoveItem, "kind" | "name">): string {
  return `${item.kind === "data" ? "data" : "volumes"}/${item.name}`;
}

/**
 * A volume without a name that one of the app's containers keeps files in. Docker gives a container
 * that is made again a new, empty one, so the move leaves these files behind.
 */
export const AnonymousVolumeSchema = z.strictObject({
  service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  /** Where the container mounts it. */
  path: z.string().regex(/^\/[^\p{Cc}]{0,255}$/u),
});
export type AnonymousVolume = z.infer<typeof AnonymousVolumeSchema>;

/** Input to {@link planCryptMoveIn} and {@link planCryptMoveOut}. */
export const CryptMoveInputSchema = z.strictObject({
  app: CryptAppNameSchema,
  backing: z.enum(["file", "volume"]),
  deployUser: CryptDeployUserSchema.default("deploy"),
  items: z.array(CryptMoveItemSchema),
  snapshotsBytes: z.int().nonnegative().default(0),
  anonymous: z.array(AnonymousVolumeSchema).default([]),
  composeYaml: z.string().min(1),
  /** The `snapshot.sh` of the plan the app moves to; empty when it has none. */
  snapshotScript: z.string(),
});
export type CryptMoveInput = z.input<typeof CryptMoveInputSchema>;

/** Hash-bound plan for moving an app's data into or out of `/srv/crypt/<app>`. */
export const CryptMovePlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  direction: z.enum(["in", "out"]),
  app: CryptAppNameSchema,
  backing: z.enum(["file", "volume"]),
  deployUser: CryptDeployUserSchema,
  allowDestroy: z.boolean(),
  confirmPhrase: z.string().min(1),
  items: z.array(CryptMoveItemSchema),
  snapshotsBytes: z.int().nonnegative(),
  /** What the move doesn't take along: the app starts with these empty. */
  anonymous: z.array(AnonymousVolumeSchema).default([]),
  totalBytes: z.int().nonnegative(),
  downtimeEstimateMinutes: z.int().min(1),
  backupNotice: z.string().min(1),
  composeSha256: Sha256Schema,
  snapshotScriptSha256: Sha256Schema,
  summary: z.string().min(1),
});
export type CryptMovePlan = z.infer<typeof CryptMovePlanSchema>;

/** Estimates downtime in whole minutes from `totalBytes` at 100 MB/s, at least 1 minute. */
export function estimateCryptMoveMinutes(totalBytes: number): number {
  const seconds = totalBytes / CRYPT_MOVE_BYTES_PER_SECOND;
  return Math.max(1, Math.ceil(seconds / 60));
}

/** A size in plain words that says it is no exact figure (`about 47.7 MB`). */
export function aboutSize(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `about ${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/**
 * Deterministic SHA-256 hash of what a {@link CryptMovePlan} does: which data goes where, and the
 * Compose file and the `snapshot.sh` it switches to. The sizes, and the texts that name them, are
 * left out: they change while the app runs, and the approval would be void before it is given.
 */
export function cryptMovePlanHash(plan: CryptMovePlan): string {
  const {
    items,
    snapshotsBytes,
    totalBytes: _total,
    downtimeEstimateMinutes: _downtime,
    summary: _summary,
    ...bound
  } = CryptMovePlanSchema.parse(plan);
  return sha256Hex(
    canonicalJson({
      ...bound,
      items: items.map(({ bytes: _bytes, ...item }) => item),
      snapshots: snapshotsBytes > 0,
    }),
  );
}

function buildMovePlan(
  direction: "in" | "out",
  rawInput: CryptMoveInput,
): { plan: CryptMovePlan; planHash: string } {
  const input = CryptMoveInputSchema.parse(rawInput);
  const items = [...input.items].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
  const itemsBytes = items.reduce((sum, item) => sum + (item.finish === true ? 0 : item.bytes), 0);
  const totalBytes = itemsBytes + input.snapshotsBytes;
  const downtimeEstimateMinutes = estimateCryptMoveMinutes(totalBytes);
  const allowDestroy = direction === "out";
  const confirmPhrase = direction === "in" ? `${input.app}-encrypt` : `${input.app}-encryption`;
  const composeSha256 = sha256Hex(input.composeYaml);
  const snapshotScriptSha256 = sha256Hex(input.snapshotScript);

  const itemLines =
    items.length === 0
      ? ["  (no data folders or named volumes)"]
      : items.map((item) =>
          item.finish === true
            ? `  - ${item.kind} ${item.name}: ${item.sourcePath}, left by an interrupted move, is only removed. The app uses ${item.destPath}`
            : `  - ${item.kind} ${item.name}: ${item.sourcePath} -> ${item.destPath} (${aboutSize(item.bytes)})`,
        );
  if (input.snapshotsBytes > 0) {
    itemLines.push(`  - snapshots: ${aboutSize(input.snapshotsBytes)}`);
  }
  for (const { service, path } of input.anonymous) {
    itemLines.push(
      `  - NOT moved: what ${service} keeps in ${path}, a Docker volume without a name. ${service} starts with that folder empty; the old files stay in Docker's folder on the server's disk, unencrypted`,
    );
  }

  const heading =
    direction === "in"
      ? `Move "${input.app}" data into encrypted mount ${cryptMountPoint(input.app)}`
      : `Turn off encryption for "${input.app}" and move data back to ${DATA_DIR}/${input.app}`;

  const summary = [
    `${heading}:`,
    ...itemLines,
    "OpsCrew's own files in the app's folder change with it: compose.yaml and snapshot.sh.",
    `Estimated downtime: about ${downtimeEstimateMinutes} ${downtimeEstimateMinutes === 1 ? "minute" : "minutes"} (estimate based on ${aboutSize(totalBytes)} at 100 MB/s).`,
    `Notice: ${CRYPT_MOVE_BACKUP_NOTICE}.`,
    `Confirmation required: type "${confirmPhrase}"${allowDestroy ? " (destroy-class change: requires allowDestroy)" : ""}.`,
  ].join("\n");

  const plan = CryptMovePlanSchema.parse({
    schemaVersion: 1,
    direction,
    app: input.app,
    backing: input.backing,
    deployUser: input.deployUser,
    allowDestroy,
    confirmPhrase,
    items,
    snapshotsBytes: input.snapshotsBytes,
    anonymous: input.anonymous,
    totalBytes,
    downtimeEstimateMinutes,
    backupNotice: CRYPT_MOVE_BACKUP_NOTICE,
    composeSha256,
    snapshotScriptSha256,
    summary,
  });
  return { plan, planHash: cryptMovePlanHash(plan) };
}

/** Plans moving an existing app's data into `/srv/crypt/<app>` (FR-8126). */
export function planCryptMoveIn(input: CryptMoveInput): { plan: CryptMovePlan; planHash: string } {
  return buildMovePlan("in", input);
}

/** Plans moving an encrypted app's data back out and removing encryption artifacts (FR-8127). */
export function planCryptMoveOut(input: CryptMoveInput): { plan: CryptMovePlan; planHash: string } {
  return buildMovePlan("out", input);
}

/** The app's own proxy in a Compose file that OpsCrew rendered, which 0.2.12 and older had not. */
const APP_PROXY_LINE = "^  app-proxy:";
const SHARED_PROXY_FN = `shared_proxy() {
  [ -f "$APP_DIR/compose.yaml" ] && ! grep -q '${APP_PROXY_LINE}' "$APP_DIR/compose.yaml"
}`;

const FAIL = `fail() {
  echo "opscrew: $1" >&2 || true
  exit "\${2:-1}"
}`;

/** What is on the server and what an unfinished move says of it: for the moves and the inventory. */
const MOVE_HELPERS = `# A folder that can't be read is no empty one: its data would be left behind, or lost.
holds_data() {
  _hold=''
  # The app's hold is no snapshot.
  case "$1" in "$SNAP" | "$VSNAP") _hold="$1/.held" ;; esac
  [ -d "$1" ] || return 1
  _rc=0
  _found=$(find "$1" -ignore_readdir_race -type f ! -path "$_hold" ! -path "$_hold.new" -print -quit 2>/dev/null) || _rc=1
  [ -z "$_found" ] || return 0
  [ "$_rc" = 0 ] || fail "OpsCrew could not read $1 on the server, so it can't tell whether it holds data. Check the server's disk or volume, then run the command again."
  return 1
}
real_folder() {
  [ -d "$1" ] && [ ! -L "$1" ]
}

# What an unfinished move says of itself: its direction, how far it came, and what it moves. A
# record that is damaged says nothing: then both copies are the app's data, and nobody picks one.
MOVE_FILE="$APP_DIR/${CRYPT_MOVE_FILE}"
SNAP="$APP_DIR/.snapshots"
VSNAP="$MOUNT_POINT/snapshots"
m_dir='' m_phase=''
if [ -f "$MOVE_FILE" ]; then
  _record=$(head -n 1 "$MOVE_FILE" 2>/dev/null | tr -d '\\000')
  case "$_record" in
    "opscrew-crypt-move 1 in copying" | "opscrew-crypt-move 1 in switching" | "opscrew-crypt-move 1 in switched" | "opscrew-crypt-move 1 out copying" | "opscrew-crypt-move 1 out switching" | "opscrew-crypt-move 1 out switched")
      m_phase="\${_record##* }"
      m_dir="\${_record#opscrew-crypt-move 1 }"
      m_dir="\${m_dir% *}" ;;
    "opscrew-crypt-move "[2-9]*)
      fail "A newer version of OpsCrew began a move of this app's data ($MOVE_FILE), so this version changed nothing. Update OpsCrew, then run the command again." ;;
  esac
fi

# What is left of a move of the snapshots; OpsCrew 0.2.17 gave them other names.
SNAP_OLD="$SNAP.crypt-old" SNAP_NEW="$SNAP.crypt-new"
if [ ! -e "$SNAP_OLD" ] && [ -e "$SNAP.crypt-move.bak" ]; then SNAP_OLD="$SNAP.crypt-move.bak"; fi
if [ ! -e "$SNAP_NEW" ] && [ -e "$SNAP.crypt-move.new" ]; then SNAP_NEW="$SNAP.crypt-move.new"; fi
old_snapshots() {
  # A link there was to take the folder's place, and didn't yet.
  [ -e "$SNAP_OLD" ] && [ ! -L "$SNAP_OLD" ]
}
moved_keys() {
  [ -z "$m_dir" ] || sed 1d "$MOVE_FILE"
}
listed() {
  moved_keys | grep -qxF "$1"
}

# The copy the app uses, or would start on.
SIDE=disk
if grep -qF "/crypt/$APP/" "$APP_DIR/compose.yaml" 2>/dev/null; then SIDE=volume; fi

# The copy of a moved item that isn't the app's data: half of it, or older than the other one.
stale_side() {
  listed "$1" || return 0
  case "$m_dir $m_phase $SIDE" in
    "in copying "* | "in switching disk") echo volume ;;
    "in switching volume" | "in switched volume") echo disk ;;
    "out copying "* | "out switching volume") echo disk ;;
    "out switching disk" | "out switched disk") echo volume ;;
  esac
}
# Whether that copy is half of one.
half() {
  case "$m_dir $m_phase $SIDE" in
    "in copying "* | "in switching disk" | "out copying "* | "out switching volume") return 0 ;;
  esac
  return 1
}
# The volume's snapshots are half a copy, or older than the ones on the disk. Whole ones on both
# sides have \`$SNAP_OLD\` beside them.
volume_snapshots_stale() {
  [ ! -L "$SNAP" ] && ! old_snapshots || return 1
  holds_data "$SNAP" || [ -e "$SNAP_NEW" ] || return 1
  if listed snapshots; then return 0; fi
  case "$m_dir $m_phase $SIDE" in "out switching disk" | "out switched disk") return 0 ;; esac
  return 1
}
# The app runs on the disk's copy, whole, so a move out needs nothing of the volume any more.
only_teardown_left() {
  case "$m_dir $m_phase $SIDE" in "out switching disk" | "out switched disk") ;; *) return 1 ;; esac
  [ ! -L "$SNAP" ]
}`;

/**
 * Whether the open volume can be read: one whose disk was detached stays mounted, and its folders
 * would look empty.
 */
const VOLUME_READABLE = `volume_readable() {
  _disk=$(sed -n 's/^target=//p' "$CONFIG_PATH" 2>/dev/null || true)
  [ -z "$_disk" ] || [ -e "$_disk" ] || return 1
  [ "$(head -c 256 "$MOUNT_POINT/${CRYPT_MARKER_FILE}" 2>/dev/null | head -n 1)" = "$MARKER" ] || return 1
  _top=$(ls -A "$MOUNT_POINT" 2>/dev/null) || return 1
  for _sub in $_top; do
    case "$_sub" in data | volumes | snapshots) ls -A "$MOUNT_POINT/$_sub" >/dev/null 2>&1 || return 1 ;; esac
  done
}
if mountpoint -q "$MOUNT_POINT"; then
  volume_readable || fail "OpsCrew could not read the encrypted volume at $MOUNT_POINT, or it isn't the app's, so it changed nothing. Check that its disk is still attached to the server. If it wasn't, attach it, restart the server, unlock the data, then run the command again."
fi`;

/** What both moves do: the helpers of the two scripts, for a move from `$FROM` to `$TO`. */
const MOVE_STEPS = `# Counts regular files and sums their byte sizes deterministically across filesystems.
dir_stats() {
  if [ ! -d "$1" ]; then
    echo "0 0"
    return 0
  fi
  _count=$(find "$1" -type f 2>/dev/null | wc -l | tr -d ' ')
  _bytes=$(find "$1" -type f -exec stat -c %s {} + 2>/dev/null | awk '{ s += $1 } END { printf "%.0f", s + 0 }')
  echo "$_count $_bytes"
}
empty_folder() {
  [ -d "$1" ] || return 0
  find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
}
copy_whole() {
  mkdir -p "$2" && empty_folder "$2" && cp -a "$1/." "$2/" || return 1
  [ "$(dir_stats "$1")" = "$(dir_stats "$2")" ]
}
to_disk() {
  sync >/dev/null 2>&1 || true
}

# Writes the record in one step: a move that stops leaves the old one or the new one.
KEYS=''
mark() {
  mkdir -p "$APP_DIR/.crypt" || return 1
  {
    echo "opscrew-crypt-move 1 $DIRECTION $1"
    for _k in $KEYS; do echo "$_k"; done
  } > "$APP_DIR/.crypt/move" || return 1
  to_disk
  mv -f "$APP_DIR/.crypt/move" "$MOVE_FILE" || return 1
  to_disk
}

# What this run does with each item, as \`<key>:<what>\`.
todo=' '
is() {
  case "$todo" in *" $1:$2 "*) return 0 ;; esac
  return 1
}
any() {
  case "$todo" in *":$1 "*) return 0 ;; esac
  return 1
}
decide() {
  _stale=$(stale_side "$1") _what=folders
  if [ "$opened" = no ]; then
    _what=drop
  elif holds_data "$2"; then
    if holds_data "$3"; then
      case "$_stale" in
        "$FROM") _what=drop ;;
        "$TO") _what=copy ;;
        *) fail "$3 already holds data, and so does $2. OpsCrew copies over neither, so it changed nothing." ;;
      esac
    elif [ "$_stale" = "$FROM" ] && half; then
      fail "$2 is an incomplete copy, and $3 holds no data. OpsCrew takes no half copy for the app's data, so it changed nothing."
    else
      _what=copy
    fi
  elif holds_data "$3"; then
    if [ "$_stale" = "$TO" ] && half; then
      fail "$3 is an incomplete copy, and $2 holds no data. OpsCrew takes no half copy for the app's data, so it changed nothing."
    fi
    _what=skip
  fi
  _removed=no
  [ "$_what" != drop ] || _removed=yes
  [ "$_removed" = "$4" ] || fail "What is on the server changed since this plan was made ($2), so OpsCrew changed nothing. Run the command again for a new plan."
  todo="$todo$1:$_what "
}

containers() {
  docker ps "$@" --filter "label=com.docker.compose.project=$APP"
}
stop_app() {
  if [ "$DIRECTION" = out ]; then
    systemctl stop "$UNIT_NAME" || [ "$was_stopped" = yes ] || return 1
  fi
  if [ "$was_stopped" = no ] && [ -f "$APP_DIR/compose.yaml" ]; then
    docker compose --project-directory "$APP_DIR" stop -t 120 || return 1
  fi
  # Those the server's Compose file doesn't know, after a move that stopped half way.
  _ids=$(containers -q) || return 1
  [ -z "$_ids" ] || docker stop -t 120 $_ids >/dev/null
}
# Nothing can start on the copy that is left behind, a restart or an unlock included.
remove_containers() {
  _ids=$(containers -aq) || return 1
  [ -z "$_ids" ] || docker rm -f $_ids >/dev/null
}
# The app's own proxy finds the app by its container's name, and remembers it. A deploy leaves the
# container with another number than the one Compose gives a new one.
aim_proxy() {
  _state=$(docker volume inspect --format '{{.Mountpoint}}' "\${APP}_kamal-proxy-config" 2>/dev/null) || return 0
  _state="$_state/kamal-proxy.state"
  [ -f "$_state" ] || return 0
  _target=$(grep -o "\\"$APP-app-[0-9][0-9]*:" "$_state" | head -n 1 | tr -d '":') || return 0
  _names=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" --format '{{.Names}}') || return 1
  if [ -z "$_target" ] || printf '%s\\n' "$_names" | grep -qxF "$_target"; then return 0; fi
  _name=$(printf '%s\\n' "$_names" | grep -x "$APP-app-[0-9][0-9]*" | head -n 1)
  [ -n "$_name" ] || _name="$APP-app-1"
  # A proxy that runs would write its own over it.
  docker compose --project-directory "$APP_DIR" stop app-proxy >/dev/null 2>&1 || true
  cp -p "$_state" "$_state.opscrew" || return 1
  sed "s/\\"$APP-app-[0-9][0-9]*:/\\"$_name:/g" "$_state" > "$_state.opscrew" || return 1
  mv -f "$_state.opscrew" "$_state"
}
# As \`up --wait\`, which Compose before 5.1 fails for a service whose health check is turned off, as a
# worker's is. One that runs once, for a setting of the server, has ended well. Five looks in a row
# have to find the same: a container that crashes soon after each start runs between two crashes.
wait_app() {
  _services=$(docker compose --project-directory "$APP_DIR" config --services) || return 1
  _services=" $(echo $_services) "
  _left=120 _looks=0 _before=''
  while [ "$_left" -gt 0 ]; do
    sleep 1
    _left=$((_left - 1))
    _states=$(containers -a --filter label=com.docker.compose.oneoff=False --format '{{.Label "com.docker.compose.service"}} {{.State}} {{.Status}}') || return 1
    _ready=yes
    while read -r _s _state _status; do
      [ -n "$_s" ] || continue
      case "$_services" in *" $_s "*) ;; *) continue ;; esac
      case "$_state $_status" in
        "exited Exited (0)"* | "running "*"(healthy)"*) ;;
        exited* | dead* | *"(unhealthy)"*)
          echo "The app's service $_s did not start properly: $_status" >&2
          return 1
          ;;
        *"(health: starting)"*) _ready=no ;;
        running*) ;;
        *) _ready=no ;;
      esac
    done <<EOT
$_states
EOT
    _ids=$(containers -aq) || return 1
    _starts=''
    # One of them may be gone by now.
    [ -z "$_ids" ] || _starts=$(docker inspect --format '{{.State.StartedAt}}' $_ids 2>/dev/null || true)
    [ "$_ready" = yes ] && [ "$_starts" = "$_before" ] || _looks=0
    _before="$_starts"
    if [ "$_ready" = yes ]; then _looks=$((_looks + 1)); fi
    [ "$_looks" -lt 5 ] || return 0
  done
  return 1
}
started=no
start_app() {
  started=yes
  [ -f "$APP_DIR/compose.yaml" ] || return 0
  _aimed=yes
  aim_proxy || _aimed=no
  if [ "$was_stopped" = yes ]; then
    # \`opscrew start\` starts the containers that are there.
    docker compose --project-directory "$APP_DIR" up --no-start || return 1
  else
    docker compose --project-directory "$APP_DIR" up -d && wait_app || return 1
  fi
  [ "$_aimed" = yes ]
}

SCRIPT="$APP_DIR/snapshot.sh"
SCRIPT_BACKUP="$SCRIPT.crypt-move.bak"
# Keeps the script a move in replaces, once: a later run finds the new one there. An empty file says
# that there was none.
keep_script() {
  [ ! -e "$SCRIPT_BACKUP" ] || return 0
  if [ -f "$SCRIPT" ]; then
    cp -a "$SCRIPT" "$SCRIPT.crypt-new" || return 1
  else
    : > "$SCRIPT.crypt-new" || return 1
  fi
  to_disk
  mv -f "$SCRIPT.crypt-new" "$SCRIPT_BACKUP"
}
# As a deploy uploads it.
put_script() {
  if [ -z "$_SCRIPT_B64" ]; then
    rm -f "$SCRIPT"
    return
  fi
  printf '%s' "$_SCRIPT_B64" | base64 -d > "$SCRIPT.crypt-new" || return 1
  [ "$(sha256sum "$SCRIPT.crypt-new" | cut -d ' ' -f 1)" = "$SCRIPT_SHA256" ] || return 1
  chmod 0600 "$SCRIPT.crypt-new" && own "$SCRIPT.crypt-new" || return 1
  to_disk
  mv -f "$SCRIPT.crypt-new" "$SCRIPT"
}
old_script() {
  if [ -s "$SCRIPT_BACKUP" ]; then
    mv -f "$SCRIPT_BACKUP" "$SCRIPT"
  elif [ -e "$SCRIPT_BACKUP" ]; then
    rm -f "$SCRIPT" && rm -f "$SCRIPT_BACKUP"
  fi
}

# The app's data is in the volume, but the branch may still have the workflow that knows nothing of
# it, and its deploy would start the app empty. This holds the app until the encrypted plan's.
write_hold() {
  printf '%s\\n' "$2" > "$1/.held.new" && chmod 0644 "$1/.held.new" && mv -f "$1/.held.new" "$1/.held" || {
    rm -f "$1/.held.new"
    return 1
  }
}
# \`.snapshots\` leads into the volume, so while that is locked, the hold has to be found below its
# mount point: there, on the server's disk, it stays as long as there is a volume.
hold_below() { # write | clear
  _below="\${LOCK_FILE%/*}/crypt-$APP.below"
  umount "$_below" >/dev/null 2>&1 || true
  mkdir -p "$_below" && mount --bind "\${MOUNT_POINT%/*}" "$_below" || return 1
  _rc=0
  chattr -i "$_below/$APP" >/dev/null 2>&1 || true
  if [ "$1" = write ]; then
    mkdir -p "$_below/$APP/snapshots" && write_hold "$_below/$APP/snapshots" "${holdLine("encryption", LOCKED_HOLD_ID)}" || _rc=1
  else
    rm -f "$_below/$APP/snapshots/.held" "$_below/$APP/snapshots/.held.new" || _rc=1
    rmdir "$_below/$APP/snapshots" 2>/dev/null || true
  fi
  chattr +i "$_below/$APP" >/dev/null 2>&1 || _rc=1
  umount "$_below" || return 1
  rmdir "$_below" || true
  return "$_rc"
}
hold_app() {
  hold_below write || return 1
  _line="encryption $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  mkdir -p "$VSNAP" && write_hold "$VSNAP" "$_line" || return 1
  if real_folder "$SNAP"; then
    write_hold "$SNAP" "$_line" || return 1
  elif [ ! -L "$SNAP" ]; then
    ln -s "$VSNAP" "$SNAP" || return 1
  fi
  to_disk
}
release_app() {
  for _held in "$SNAP/.held" "$VSNAP/.held"; do
    if grep -q '^encryption ' "$_held" 2>/dev/null; then rm -f "$_held" || return 1; fi
  done
}

# After a move in, the new file stays root's on purpose: an older version's upload, which may have
# passed its checks before the hold was there, then stops at it, and can't put back the folders the
# app has no data in any more. The encrypted plan's upload takes the file over first.
switched=no
switch_compose() {
  rm -f "$BACKUP" || return 1
  if [ -f "$APP_DIR/compose.yaml" ]; then cp -a "$APP_DIR/compose.yaml" "$BACKUP" || return 1; fi
  printf '%s' "$_COMPOSE_B64" | base64 -d > "$APP_DIR/compose.yaml.crypt-new" || return 1
  [ "$(sha256sum "$APP_DIR/compose.yaml.crypt-new" | cut -d ' ' -f 1)" = "$COMPOSE_SHA256" ] || return 1
  chmod 0644 "$APP_DIR/compose.yaml.crypt-new" || return 1
  mv -f "$APP_DIR/compose.yaml.crypt-new" "$APP_DIR/compose.yaml" || return 1
  switched=yes
  to_disk
}

empty_copy() {
  if is "$1" copy; then empty_folder "$3" || left=yes; fi
}
# Takes back what this run did, and says in $after what the app runs on. What it can't take back
# stays recorded, so the next run knows which copy is whole.
undo() {
  after="Run the command again: it goes on from there."
  if [ "$switched" = yes ] || [ "$SIDE" = "$TO" ]; then
    if [ "$was_stopped" = no ]; then docker compose --project-directory "$APP_DIR" stop -t 120 >/dev/null 2>&1 || true; fi
    remove_containers || return 0
    if any copy; then mark copying || return 0; fi
  fi
  if [ "$SIDE" = "$FROM" ] && ! any drop; then
    if [ "$switched" = yes ]; then
      if [ -f "$BACKUP" ]; then mv -f "$BACKUP" "$APP_DIR/compose.yaml" || return 0; else rm -f "$APP_DIR/compose.yaml" || return 0; fi
    fi
    if [ "$DIRECTION" = in ]; then
      # Before the hold goes, which the old script would end.
      old_script || return 0
      release_app && hold_below clear || true
    fi
    after="OpsCrew took back what it had copied, and the app is as it was before."
    start_app >/dev/null 2>&1 || after="OpsCrew took back what it had copied, so the app's data is where it was before. But the app did not start properly there either: see what is wrong with opscrew status, then deploy it again."
    if [ "$unit_active" = yes ]; then systemctl start "$UNIT_NAME" >/dev/null 2>&1 || true; fi
  elif [ "$SIDE" = "$TO" ]; then
    after="OpsCrew took back what it had copied. The app stays stopped, because its compose.yaml already names the place the data was to move to. Run the command again to move the data and start it."
  else
    after="The app stays stopped, because part of its data is $NEW_PLACE already. Run the command again to go on."
  fi
  if any drop && ! any copy; then return 0; fi
  left=no
  each_item empty_copy
  if [ "$volume_snapshots_stale" = yes ]; then empty_folder "$VSNAP" || left=yes; fi
  [ "$left" = no ] || return 0
  rm -f "$BACKUP" "$APP_DIR/compose.yaml.crypt-new" "$SCRIPT.crypt-new" && rm -f "$MOVE_FILE" || true
}

copy_item() {
  if is "$1" copy; then
    copy_whole "$2" "$3" || {
      undo
      fail "Failed to copy or verify $2 -> $3. $after"
    }
  elif is "$1" folders && [ -d "$2" ]; then
    # Empty folders keep their owners.
    mkdir -p "$3" && cp -a "$2/." "$3/" || {
      undo
      fail "Failed to copy $2 -> $3. $after"
    }
  fi
}
list_copy() {
  if is "$1" copy; then KEYS="$KEYS $1"; fi
}

# Puts an interrupted move of the snapshots right: they are in the volume behind a link, or in a
# folder on the disk.
settle_snapshots() {
  if [ -L "$SNAP_OLD" ]; then rm -f "$SNAP_OLD" || return 1; fi
  if old_snapshots; then
    if holds_data "$SNAP_OLD" && ! holds_data "$VSNAP"; then cp -a "$SNAP_OLD/." "$VSNAP/" || return 1; fi
    # The volume has these already. A snapshot taken since is added to them.
    if real_folder "$SNAP"; then
      cp -a "$SNAP/." "$VSNAP/" || return 1
      to_disk
      rm -rf "$SNAP" || return 1
    fi
    [ -L "$SNAP" ] || ln -s "$VSNAP" "$SNAP" || return 1
    rm -rf "$SNAP_OLD" || return 1
  fi
  if [ -e "$SNAP_NEW" ]; then
    if [ -L "$SNAP" ]; then
      rm -rf "$SNAP_NEW" || return 1
    elif [ ! -e "$SNAP" ]; then
      mv "$SNAP_NEW" "$SNAP" || return 1
    else
      cp -a "$SNAP_NEW/." "$SNAP/" || return 1
      to_disk
      rm -rf "$SNAP_NEW" || return 1
    fi
  fi
}
# Puts the link to the volume in the place of the snapshots' folder in one step where the server can
# (coreutils 9.5, else Python), so that the hold in there is never missing.
link_snapshots() {
  ln -s "$VSNAP" "$SNAP_OLD" || return 1
  mv --exchange -T "$SNAP_OLD" "$SNAP" 2>/dev/null && return 0
  python3 -c 'import ctypes, os, sys
a, b = map(os.fsencode, sys.argv[1:])
sys.exit(ctypes.CDLL(None).renameat2(-100, a, -100, b, 2) != 0)' "$SNAP_OLD" "$SNAP" 2>/dev/null && return 0
  rm -f "$SNAP_OLD" && mv "$SNAP" "$SNAP_OLD" && ln -s "$VSNAP" "$SNAP"
}`;

/** Checks, locks and decisions, before anything changes; then the copy and the switch. */
const MOVE_HEAD = `${FAIL}

_COMPOSE_B64=''
IFS= read -r _COMPOSE_B64 || true
[ -n "$_COMPOSE_B64" ] || fail "Missing compose.yaml payload on standard input." 2
[ "$(printf '%s' "$_COMPOSE_B64" | base64 -d 2>/dev/null | sha256sum | cut -d ' ' -f 1)" = "$COMPOSE_SHA256" ] || fail "compose.yaml SHA-256 does not match the approved plan." 2
_SCRIPT_B64=''
IFS= read -r _SCRIPT_B64 || true
[ "$(printf '%s' "$_SCRIPT_B64" | base64 -d 2>/dev/null | sha256sum | cut -d ' ' -f 1)" = "$SCRIPT_SHA256" ] || fail "snapshot.sh SHA-256 does not match the approved plan." 2

# A connection that breaks doesn't stop the move.
trap '' HUP PIPE

# No deploy, start or unlock touches the app until the move is done.
mkdir -p "$APP_DIR" "\${LOCK_FILE%/*}"
# What root writes in the app's folder, its deploy user has to be able to replace: a deploy does.
own() {
  chown -h "$(stat -c %u:%g "$APP_DIR")" "$1"
}
exec 7>"$APP_DIR/.start.lock"
own "$APP_DIR/.start.lock" || true
flock -w 120 7 || fail "Could not acquire $APP_DIR/.start.lock within 120 seconds."
exec 8>"$LOCK_FILE"
flock -w 120 8 || fail "Could not acquire $LOCK_FILE within 120 seconds."
if ${otherHoldTest("$APP_DIR")}; then fail "${HELD_MESSAGE}"; fi
${APP_WAITS_FNS}
# The move starts the whole app on its data's new place.
if app_closed "$APP_DIR"; then fail "${CLOSED_MESSAGE}"; fi
# A canary is no container that Compose starts again, and the proxy sends it a part of the traffic.
if canary_runs "$APP"; then fail "A canary takes part of the app's traffic, or Docker could not say, so nothing was changed. See it with opscrew canary status. Finish it with opscrew canary promote or end it with opscrew canary abort, then run the command again."; fi
# An app that OpsCrew 0.2.12 or older deployed is behind the server's own proxy, which only a deploy
# moves on to the app's.
${SHARED_PROXY_FN}
if [ "$DIRECTION" = in ] && [ "$(printf '%s' "$_COMPOSE_B64" | base64 -d | grep -c '${APP_PROXY_LINE}')" != 0 ] && shared_proxy; then
  fail "The app still runs behind the server's shared proxy, as OpsCrew 0.2.12 and older deployed it, so nothing was changed. Turn encryption off in the plan and deploy it once with this version, then turn encryption on again."
fi`;

/** {@link MOVE_HEAD}'s second part, once `$opened` says whether the volume is open. */
const MOVE_COPY = `was_stopped=no
[ ! -f "$APP_DIR/.stopped" ] || was_stopped=yes
BACKUP="$APP_DIR/compose.yaml.crypt-move.bak"
volume_snapshots_stale=no
if volume_snapshots_stale; then volume_snapshots_stale=yes; fi
# Both hold snapshots, and nothing says which ones count.
if [ "$opened" = yes ] && real_folder "$SNAP" && holds_data "$SNAP" && holds_data "$VSNAP" && ! old_snapshots && [ "$volume_snapshots_stale" = no ]; then
  fail "$VSNAP already holds data, and so does $SNAP. OpsCrew copies over neither, so it changed nothing."
fi
each_item decide
check_all_planned
# An unfinished move of the app's own data may have left the app stopped.
unfinished=no
if [ -n "$m_dir" ] && [ "$m_dir $m_phase $(moved_keys)" != "in copying snapshots" ]; then unfinished=yes; fi
unit_active=no
if [ "$DIRECTION" = out ] && systemctl is-active --quiet "$UNIT_NAME"; then unit_active=yes; fi

# On a move out that goes on, the unit may have started the app: Compose does from here on.
if [ "$unit_active" = yes ] && [ "$SIDE" = "$TO" ]; then
  systemctl stop "$UNIT_NAME" || fail "Could not stop $UNIT_NAME, so OpsCrew changed nothing."
fi

need_switch=no
if [ "$SIDE" != "$TO" ] && { [ "$DIRECTION" = out ] || [ "$todo" != ' ' ]; }; then need_switch=yes; fi
# Only a deploy brings the files that the new compose.yaml mounts from the app's folder. Docker would
# make an empty folder of root's in the place of each, which no deploy can replace.
if [ "$need_switch" = yes ]; then
  for _file in $(printf '%s' "$_COMPOSE_B64" | base64 -d | sed -n 's|^ *- "*[.]/\\([^:" ]*\\):.*|\\1|p' | sort -u); do
    if [ ! -e "$APP_DIR/$_file" ] && ! grep -qF "./$_file:" "$APP_DIR/compose.yaml" 2>/dev/null; then
      if [ "$DIRECTION" = in ]; then _now=off _then=on; else _now=on _then=off; fi
      fail "The new version of the app mounts $_file from its folder on the server, which only a deploy brings, so nothing was changed. Turn encryption $_now in the plan and deploy it once with this version, then turn encryption $_then again."
    fi
  done
fi

# 1. What an interrupted move left: a copy that isn't the app's data goes, an older one only once
# the app is healthy on the other.
drop_item() {
  if is "$1" drop && [ "$opened" = yes ]; then
    remove_source "$@" || fail "OpsCrew could not remove $2, which the app doesn't use any more. Run the command again."
  fi
}
if any drop; then
  if half; then
    if [ "$need_switch" = yes ]; then
      stop_app && remove_containers || fail "Could not stop the app before moving its data. Nothing was moved."
    fi
  elif [ "$m_phase" = switching ]; then
    start_app || fail "The app did not become healthy on its data $NEW_PLACE, where an interrupted move had copied it. Nothing was removed: the older copy is still $OLD_PLACE."
    KEYS=$(moved_keys)
    mark switched || fail "Could not write $MOVE_FILE. Run the command again."
    m_phase=switched
  fi
  each_item drop_item
fi

# 2. Copy, then switch the app over.
KEYS=''
each_item list_copy
if [ "$volume_snapshots_stale" = yes ] || [ "$move_snapshots" = yes ]; then KEYS="$KEYS snapshots"; fi
if any copy || [ "$need_switch" = yes ]; then
  # Before the app stops, so that a later run knows that it has to start it again.
  if any copy || [ -z "$m_dir" ]; then
    mark copying || { undo; fail "Could not write $MOVE_FILE. $after"; }
  fi
  stop_app || { undo; fail "Could not stop the app before moving its data. $after"; }
  if [ "$SIDE" = "$TO" ]; then
    # The app already starts where the data goes: not while it is copied there.
    remove_containers || { undo; fail "Could not remove the app's containers before moving its data. $after"; }
  fi
  each_item copy_item
  to_disk
  remove_containers || { undo; fail "Could not remove the app's containers before the switch. $after"; }
  if any copy; then
    mark switching || { undo; fail "Could not write $MOVE_FILE. $after"; }
  fi
  if [ "$need_switch" = yes ]; then
    if [ "$DIRECTION" = in ]; then
      hold_app || { undo; fail "Could not hold the app's deploys until the pull request that turns encryption on is merged. $after"; }
      keep_script && put_script || { undo; fail "Could not write the new snapshot.sh. $after"; }
    fi
    switch_compose || { undo; fail "Could not write the new compose.yaml. $after"; }
  fi
  start_app || { undo; fail "The app did not become healthy on its data $NEW_PLACE. $after"; }
  if any copy; then
    m_dir=$DIRECTION m_phase=switched
    mark switched || fail "The app runs on its data $NEW_PLACE, but OpsCrew could not write $MOVE_FILE. Run the command again: it finishes the move."
  fi
elif [ "$started" = no ] && { [ "$DIRECTION" = out ] || [ "$unfinished" = yes ]; }; then
  start_app || fail "The app did not become healthy on its data $NEW_PLACE. Nothing was removed. Run the command again once it starts."
fi`;

/**
 * Removes the volume's mount point, `$<name>` in the script, once nothing is mounted there: a folder
 * with nothing but the hold of {@link MOVE_STEPS}' `hold_below` in it.
 */
export function removeMountPoint(name: string): string {
  return `chattr -i "$${name}" >/dev/null 2>&1 || true
rm -f "$${name}/snapshots/.held" "$${name}/snapshots/.held.new" 2>/dev/null || true
rmdir "$${name}/snapshots" "$${name}" >/dev/null 2>&1 || true`;
}

/** The items as calls of the shell function `$1`: key, source, destination, only removed, volume. */
function eachItem(items: readonly CryptMoveItem[]): string {
  const calls = items.map(
    (item) =>
      `  "$1" ${[cryptMoveKey(item), item.sourcePath, item.destPath, item.finish === true ? "yes" : "no", item.dockerVolume ?? ""].map(shellQuote).join(" ")}`,
  );
  return ["each_item() {", ...(calls.length === 0 ? ["  :"] : calls), "}"].join("\n");
}

/** Parameters both scripts take. */
function moveParams(plan: CryptMovePlan): Record<string, string> {
  return {
    APP: plan.app,
    APP_DIR: `${APPS_DIR}/${plan.app}`,
    MOUNT_POINT: cryptMountPoint(plan.app),
    MARKER: cryptMarkerText(plan.app),
    CONFIG_PATH: cryptConfigPath(plan.app),
    COMPOSE_SHA256: plan.composeSha256,
    SCRIPT_SHA256: plan.snapshotScriptSha256,
    UNIT_NAME: cryptUnitName(plan.app),
    LOCK_FILE: cryptLockPath(plan.app),
    DIRECTION: plan.direction,
    ...(plan.direction === "in"
      ? {
          FROM: "disk",
          TO: "volume",
          OLD_PLACE: "on the server's disk",
          NEW_PLACE: "in the encrypted volume",
        }
      : {
          FROM: "volume",
          TO: "disk",
          OLD_PLACE: "in the encrypted volume",
          NEW_PLACE: "on the server's disk",
        }),
  };
}

/**
 * Renders the POSIX `sh` script that moves an app's data into `/srv/crypt/<app>` (FR-8126). Both
 * locks (`.start.lock` and the unlock script's) are held to the end. It checks and refuses, stops
 * the app, copies and verifies, removes the containers, switches compose.yaml, starts and checks
 * health (a stopped app stays stopped), removes the disk's copies, and moves `.snapshots` last,
 * without stopping the app. A failure before the app is healthy takes everything back. A script
 * that is cut off leaves `.crypt-move`, which says for each item whose copy is whole: any later run,
 * in either direction, goes on from there.
 */
export function renderCryptMoveInScript(plan: CryptMovePlan): string {
  const p = CryptMovePlanSchema.parse(plan);
  if (p.direction !== "in") {
    throw new OpsCrewError("INVALID_INPUT", "Expected a move-in plan for renderCryptMoveInScript.");
  }
  return buildScript(
    "crypt-move-in",
    { ...moveParams(p), DATA_DIR: `${DATA_DIR}/${p.app}` },
    `${MOVE_HEAD}
${MOVE_HELPERS}
${eachItem(p.items)}
${MOVE_STEPS}

mountpoint -q "$MOUNT_POINT" || fail "$MOUNT_POINT is not mounted; unlock the encrypted container first."
[ -f "$MOUNT_POINT/${CRYPT_MARKER_FILE}" ] && [ "$(head -c 256 "$MOUNT_POINT/${CRYPT_MARKER_FILE}" | head -n 1)" = "$MARKER" ] || fail "$MOUNT_POINT does not hold the expected OpsCrew marker ($MARKER)."
opened=yes
check_all_planned() { :; }
remove_source() {
  if [ -n "$5" ]; then
    empty_folder "$2" || return 1
    docker volume rm "$5" >/dev/null 2>&1 || true
  else
    rm -rf "$2"
  fi
}
move_snapshots=no
if real_folder "$SNAP" && holds_data "$SNAP" && ! old_snapshots; then move_snapshots=yes; fi

${MOVE_COPY}

# 3. The disk's copies go once the app is healthy on the volume's.
clean_source() {
  [ -d "$2" ] || return 0
  if holds_data "$2" && ! holds_data "$3"; then
    fail "$3 holds no data, so OpsCrew kept $2. Run the command again."
  fi
  remove_source "$@" || fail "The app runs on its encrypted data, but OpsCrew could not remove the unencrypted copy in $2. Run the command again."
}
if [ "$SIDE" = "$TO" ] || [ "$switched" = yes ]; then
  each_item clean_source
  rmdir "$DATA_DIR" 2>/dev/null || true
fi
rm -f "$BACKUP" "$APP_DIR/compose.yaml.crypt-new" "$SCRIPT_BACKUP" "$SCRIPT.crypt-new"

# 4. The snapshots, while the app runs.
snapshots_left="The app's data is in the encrypted volume, but its snapshots could not be moved: they are still unencrypted on the server's disk. Run the command again."
settle_snapshots || fail "$snapshots_left"
if real_folder "$SNAP" && holds_data "$SNAP"; then
  KEYS=snapshots
  mark copying || fail "$snapshots_left"
  copy_whole "$SNAP" "$VSNAP" || {
    empty_folder "$VSNAP" && rm -f "$MOVE_FILE" || true
    fail "$snapshots_left"
  }
  to_disk
  link_snapshots || fail "$snapshots_left"
  settle_snapshots || fail "$snapshots_left"
elif [ ! -L "$SNAP" ]; then
  mkdir -p "$VSNAP" "$SNAP" && link_snapshots && settle_snapshots || fail "$snapshots_left"
fi
# The hold is in there, and the encrypted deploy ends it.
own "$VSNAP" || fail "$snapshots_left"
# Once more: an older version's upload that began before the hold may have put its own back.
put_script || fail "The app runs on its encrypted data, but OpsCrew could not write its snapshot.sh. Run the command again."
rm -f "$MOVE_FILE"
fstrim -v / >/dev/null 2>&1 || true`,
    { finishes: true },
  );
}

/**
 * Renders the POSIX `sh` script that moves an encrypted app's data back to unencrypted paths and
 * removes the server-side encryption artifacts (FR-8127): as the move in, the other way round, then
 * the snapshots, then the volume. That is taken down in an order a later run can finish at any
 * point, also when there is no volume left to open: containers' volumes, mount, mapper, loop and
 * backing file, unit, sudoers, tmpfiles (with the last encrypted app), mount point, config, and
 * `.crypt-move` as the very last.
 */
export function renderCryptMoveOutScript(plan: CryptMovePlan): string {
  const p = CryptMovePlanSchema.parse(plan);
  if (p.direction !== "out") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Expected a move-out plan for renderCryptMoveOutScript.",
    );
  }
  return buildScript(
    "crypt-move-out",
    {
      ...moveParams(p),
      APPS_DIR,
      BACKING: p.backing,
      FILE_PATH: cryptFilePath(p.app),
      MAPPER: cryptMapperName(p.app),
      UNIT_PATH: cryptUnitPath(p.app),
      SUDOERS_PATH: cryptSudoersPath(p.app),
      TMPFILES_PATH: CRYPT_TMPFILES_PATH,
      UNLOCKED_FILE: cryptUnlockedMarker(p.app),
    },
    `${MOVE_HEAD}
${MOVE_HELPERS}
${eachItem(p.items)}
${MOVE_STEPS}

${VOLUME_READABLE}
opened=yes
if ! mountpoint -q "$MOUNT_POINT"; then
  only_teardown_left || fail "$MOUNT_POINT is not mounted; unlock the encrypted container before turning encryption off."
  opened=no
fi
# Whatever this plan doesn't move out would go with the volume.
check_all_planned() {
  for _dir in "$MOUNT_POINT"/data/* "$MOUNT_POINT"/data/.[!.]* "$MOUNT_POINT"/volumes/*; do
    [ -d "$_dir" ] || continue
    _key="\${_dir#"$MOUNT_POINT"/}"
    case "$todo" in *" $_key:"*) continue ;; esac
    if holds_data "$_dir"; then
      fail "$_dir holds data that this plan doesn't move out, so OpsCrew changed nothing. Run the command again for a new plan."
    fi
  done
}
remove_source() {
  empty_folder "$2"
}
move_snapshots=no

${MOVE_COPY}

# 3. From here on the app runs on the disk's copy, and the volume's is the older one.
if [ "$m_dir $m_phase" != "out switched" ]; then
  if [ "$m_dir" = out ]; then KEYS=$(moved_keys); fi
  mark switched || fail "The app runs on its data on the server's disk, but OpsCrew could not write $MOVE_FILE. Run the command again: it finishes the move."
fi
put_script && { [ ! -f "$APP_DIR/compose.yaml" ] || own "$APP_DIR/compose.yaml"; } || fail "The app runs on its data on the server's disk, but OpsCrew could not write its snapshot.sh and give compose.yaml back to the deploy user. Run the command again."
rm -f "$BACKUP" "$APP_DIR/compose.yaml.crypt-new" "$SCRIPT_BACKUP" "$SCRIPT.crypt-new"
release_app || fail "The app runs on its data on the server's disk, but OpsCrew could not end the hold that waits for the encrypted deploy. Run the command again."

# 4. The snapshots, while the app runs.
snapshots_left="The app runs on its data on the server's disk, but its snapshots could not be moved out of the encrypted volume, so OpsCrew kept the volume. Run the command again."
settle_snapshots || fail "$snapshots_left"
if [ "$opened" = yes ]; then
  if [ ! -L "$SNAP" ] && ! holds_data "$SNAP" && holds_data "$VSNAP" && [ "$volume_snapshots_stale" = no ]; then
    rm -rf "$SNAP" && ln -s "$VSNAP" "$SNAP" || fail "$snapshots_left"
  fi
  if [ -L "$SNAP" ]; then
    if holds_data "$VSNAP"; then
      copy_whole "$VSNAP" "$SNAP_NEW" || {
        rm -rf "$SNAP_NEW" || true
        fail "$snapshots_left"
      }
    else
      mkdir -p "$SNAP_NEW"
    fi
    to_disk
    rm -f "$SNAP" && settle_snapshots || fail "$snapshots_left"
  fi
  to_disk
fi
if real_folder "$SNAP"; then own "$SNAP" || fail "$snapshots_left"; fi

# 5. The encrypted volume, last what tells the next run that it isn't gone yet.
not_down="The app runs on its data on the server's disk, but the encrypted volume isn't removed yet"
for _volume in $(docker volume ls -q --filter "label=com.docker.compose.project=$APP" 2>/dev/null || true); do
  case "$_volume" in "\${APP}_crypt_"*) docker volume rm "$_volume" >/dev/null 2>&1 || true ;; esac
done
if mountpoint -q "$MOUNT_POINT"; then
  umount "$MOUNT_POINT" || fail "$not_down: could not unmount $MOUNT_POINT. Run the command again."
fi
if cryptsetup status "$MAPPER" >/dev/null 2>&1; then
  cryptsetup close "$MAPPER" || fail "$not_down: could not close LUKS2 mapper $MAPPER. Run the command again."
fi
if [ "$BACKING" = "file" ]; then
  _loop=$(losetup -j "$FILE_PATH" 2>/dev/null | awk -F: 'NR==1{print $1}')
  [ -z "$_loop" ] || losetup -d "$_loop" >/dev/null 2>&1 || true
  rm -f "$FILE_PATH" || fail "$not_down: could not remove $FILE_PATH. Run the command again."
fi
rm -f "$UNIT_PATH" "$SUDOERS_PATH" "$UNLOCKED_FILE"
rm -rf "$APP_DIR/.crypt"

_other_crypt=no
for _d in "$APPS_DIR"/*/.crypt; do
  if [ -d "$_d" ]; then
    _other_crypt=yes
    break
  fi
done
if [ "$_other_crypt" = no ]; then
  rm -f "$TMPFILES_PATH"
fi

# A move in that was cut off may have left this (\`hold_below\`).
_below="\${LOCK_FILE%/*}/crypt-$APP.below"
umount "$_below" >/dev/null 2>&1 || true
rmdir "$_below" >/dev/null 2>&1 || true
${removeMountPoint("MOUNT_POINT")}
systemctl daemon-reload >/dev/null 2>&1 || true
rm -f "$CONFIG_PATH" "$LOCK_FILE"
rm -f "$MOVE_FILE"`,
    { finishes: true },
  );
}

export interface ApplyCryptMoveOptions {
  approvedHash: string;
  confirmPhrase: string;
  composeYaml: string;
  snapshotScript: string;
  /** Required (`true`) when applying a move-out plan (destroy-class). */
  allowDestroy?: boolean;
  /** Pinned image used when the login becomes root through Docker (ADR 0022). */
  rootImage?: string;
  timeoutMs?: number;
}

/** What both scripts read on standard input: each file in Base64 on a line of its own. */
export function cryptMoveInput(
  files: Pick<ApplyCryptMoveOptions, "composeYaml" | "snapshotScript">,
): string {
  return [files.composeYaml, files.snapshotScript]
    .map((text) => `${Buffer.from(text, "utf8").toString("base64")}\n`)
    .join("");
}

async function applyMove(
  direction: "in" | "out",
  remote: RemoteExec,
  plan: CryptMovePlan,
  options: ApplyCryptMoveOptions,
): Promise<void> {
  const valid = CryptMovePlanSchema.parse(plan);
  if (valid.direction !== direction) {
    throw new OpsCrewError("INVALID_INPUT", `Expected a move-${direction} plan.`);
  }
  const hash = cryptMovePlanHash(valid);
  if (!isPlanHash(options.approvedHash) || options.approvedHash.toLowerCase() !== hash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "This data move plan is not the one that was approved, so OpsCrew changed nothing.",
      { hint: "Review the current plan and approve it by its SHA-256 hash." },
    );
  }
  if (direction === "out" && options.allowDestroy !== true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Turning encryption off is a destroy-class change and requires allowDestroy.",
      { hint: `Confirm with allowDestroy and type "${valid.confirmPhrase}".` },
    );
  }
  if (options.confirmPhrase !== valid.confirmPhrase) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Expected confirmation "${valid.confirmPhrase}", got "${options.confirmPhrase}", so OpsCrew changed nothing.`,
      { hint: `Type "${valid.confirmPhrase}" to confirm.` },
    );
  }
  if (sha256Hex(options.composeYaml) !== valid.composeSha256) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The supplied compose.yaml does not match the digest approved in the move plan.",
      { hint: "Make a fresh move plan from the current rendered compose.yaml." },
    );
  }
  if (sha256Hex(options.snapshotScript) !== valid.snapshotScriptSha256) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The supplied snapshot.sh does not match the digest approved in the move plan.",
      { hint: "Make a fresh move plan from the current rendered snapshot.sh." },
    );
  }
  const script =
    direction === "in" ? renderCryptMoveInScript(valid) : renderCryptMoveOutScript(valid);
  const input = cryptMoveInput(options);
  const res = await runAsRoot(remote, script, {
    input,
    rootImage: options.rootImage,
    timeoutMs: options.timeoutMs ?? 30 * 60_000,
  });
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || `exited with code ${res.exitCode}`;
    throw new OpsCrewError("COMMAND_FAILED", `Data move (${direction}) failed: ${detail}`);
  }
}

/** Applies an approved move-in plan on `remote` (FR-8126). */
export function applyCryptMoveIn(
  remote: RemoteExec,
  plan: CryptMovePlan,
  options: ApplyCryptMoveOptions,
): Promise<void> {
  return applyMove("in", remote, plan, options);
}

/** Applies an approved move-out plan on `remote` (FR-8127, requires `allowDestroy`). */
export function applyCryptMoveOut(
  remote: RemoteExec,
  plan: CryptMovePlan,
  options: ApplyCryptMoveOptions,
): Promise<void> {
  return applyMove("out", remote, plan, options);
}

/** A copy an interrupted move left: half of one (`partial`), or the older of two (`old`). */
export interface StaleCopy {
  path: string;
  why: "partial" | "old";
}

/** Inventory of data folders, named Docker volumes, and snapshots ready to move in or out. */
export interface CryptMoveInventory {
  items: CryptMoveItem[];
  snapshotsBytes: number;
  /**
   * The source paths among them (the snapshots' folder too) that hold data, not only folders. What
   * an interrupted move left beside the app's data isn't among them, but in {@link stale}.
   */
  filled: string[];
  stale: StaleCopy[];
  /** The volumes without a name that hold files, which no move takes along. */
  anonymous: AnonymousVolume[];
  /** The unfinished move, as `.crypt-move` records it. */
  marker?: { direction: "in" | "out"; phase: "copying" | "switching" | "switched" };
  /** Only `in`: the app is still behind the server's shared proxy, as 0.2.12 and older had it. */
  sharedProxy?: true;
  /** Only `out`: the volume is locked, and still needed. */
  locked: boolean;
  /** When the newest file of a path was last written, in seconds since 1970. */
  newest: Record<string, number>;
}

const INVENTORY_HELPERS = `dir_bytes() { du -sb "$1" 2>/dev/null | awk '{print $1}'; }
note_newest() {
  _at=$(find "$1" -type f -exec stat -c %Y {} + 2>/dev/null | sort -n | tail -n 1)
  [ -z "$_at" ] || printf 'newest\\t%s\\t%s\\n' "$1" "$_at"
}
# An item's data on this side, and whether an interrupted move left it: key, path, other side.
note_data() {
  holds_data "$2" || return 0
  if [ "$(stale_side "$1")" = "$HERE" ] && { half || holds_data "$3" || ! mountpoint -q "$MOUNT_POINT"; }; then
    if half; then _why=partial; else _why=old; fi
    printf 'stale\\t%s\\t%s\\n' "$2" "$_why"
    # The other one is the app's data.
    if holds_data "$3"; then printf 'finish\\t%s\\n' "$2"; fi
  else
    printf 'holds\\t%s\\n' "$2"
  fi
  note_newest "$2"
}
note_snapshots() {
  _b=$(dir_bytes "$1")
  printf 'snapshots\\t%s\\n' "\${_b:-0}"
  if holds_data "$1"; then
    printf 'holds\\t%s\\n' "$1"
    note_newest "$1"
  fi
}
# Docker names a volume nobody named by 64 hex digits, and makes a new one with each container.
note_anonymous() {
  command -v docker >/dev/null 2>&1 || return 0
  for _c in $(docker ps -aq --filter "label=com.docker.compose.project=$APP" 2>/dev/null || true); do
    docker inspect --format '{{$s := index .Config.Labels "com.docker.compose.service"}}{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{$s}} {{.Source}} {{.Destination}}{{println}}{{end}}{{end}}' "$_c" 2>/dev/null | while read -r _v _s _from _at; do
      [ "\${#_v}" = 64 ] || continue
      case "$_v" in *[!0-9a-f]*) continue ;; esac
      if holds_data "$_from"; then printf 'anonymous\\t%s\\t%s\\n' "$_s" "$_at"; fi
    done || exit 1
  done
}
if [ -n "$m_dir" ]; then printf 'marker\\t%s\\t%s\\n' "$m_dir" "$m_phase"; fi`;

/**
 * Renders the read-only inventory script used before planning a move-in or move-out (FR-8126,
 * FR-8127). Emits tab-separated `data\t...`, `volume\t...`, and `snapshots\t<bytes>` lines, and for
 * each that holds a file `holds\t<path>`, or `stale\t<path>\t<partial|old>` when an interrupted
 * move left it (with `finish\t<path>` where it is only to be removed), and `anonymous\t<service>\t<path>`
 * for a volume without a name that holds files. `shared-proxy`: the app has no proxy of its own.
 */
export function renderCryptMoveInventoryScript(app: string, direction: "in" | "out"): string {
  const name = CryptAppNameSchema.parse(app);
  const params = {
    APP: name,
    APP_DIR: `${APPS_DIR}/${name}`,
    DATA_DIR: `${DATA_DIR}/${name}`,
    MOUNT_POINT: cryptMountPoint(name),
    MARKER: cryptMarkerText(name),
    CONFIG_PATH: cryptConfigPath(name),
    HERE: direction === "in" ? "disk" : "volume",
  };
  if (direction === "in") {
    return buildScript(
      "crypt-move-inventory-in",
      params,
      `${FAIL}
${MOVE_HELPERS}
${INVENTORY_HELPERS}
if [ -d "$DATA_DIR" ]; then
  for _d in "$DATA_DIR"/*; do
    [ -d "$_d" ] || continue
    _n=$(basename "$_d")
    _b=$(dir_bytes "$_d")
    printf 'data\\t%s\\t%s\\t%s\\t%s\\n' "$_n" "$_d" "$MOUNT_POINT/data/$_n" "\${_b:-0}"
    note_data "data/$_n" "$_d" "$MOUNT_POINT/data/$_n"
  done
fi
_seen=' '
note_volume() {
  _b=$(dir_bytes "$2")
  printf 'volume\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$1" "$2" "$MOUNT_POINT/volumes/$1" "$3" "\${_b:-0}"
  note_data "volumes/$1" "$2" "$MOUNT_POINT/volumes/$1"
  _seen="$_seen$1 "
}
if command -v docker >/dev/null 2>&1; then
  for _v in $(docker volume ls -q --filter "label=com.docker.compose.project=$APP" 2>/dev/null || true); do
    case "$_v" in "\${APP}_crypt_"*) continue ;; esac
    _info=$(docker volume inspect --format '{{index .Labels "com.docker.compose.volume"}}\t{{.Mountpoint}}' "$_v" 2>/dev/null || true)
    _vk=$(printf '%s' "$_info" | cut -f 1)
    _mp=$(printf '%s' "$_info" | cut -f 2)
    [ -n "$_vk" ] && [ "$_vk" != "kamal-proxy-config" ] && [ -n "$_mp" ] && [ -d "$_mp" ] || continue
    note_volume "$_vk" "$_mp" "$_v"
  done
fi
# What a move out had copied before Docker knew the volume.
for _key in $(moved_keys); do
  case "$_key" in volumes/*) _vk="\${_key#volumes/}" ;; *) continue ;; esac
  case "$_seen" in *" $_vk "*) continue ;; esac
  _mp="/var/lib/docker/volumes/\${APP}_\${_vk}/_data"
  if holds_data "$_mp"; then note_volume "$_vk" "$_mp" "\${APP}_\${_vk}"; fi
done
if old_snapshots; then
  printf 'stale\\t%s\\told\\n' "$SNAP_OLD"
elif real_folder "$SNAP"; then
  note_snapshots "$SNAP"
fi
[ ! -e "$SNAP_NEW" ] || printf 'stale\\t%s\\tpartial\\n' "$SNAP_NEW"
note_anonymous
${SHARED_PROXY_FN}
if shared_proxy; then echo shared-proxy; fi`,
      { tolerant: true },
    );
  }
  return buildScript(
    "crypt-move-inventory-out",
    params,
    `${FAIL}
${MOVE_HELPERS}
${INVENTORY_HELPERS}
${VOLUME_READABLE}
disk_volume() { printf '/var/lib/docker/volumes/%s_%s/_data' "$APP" "$1"; }
if ! mountpoint -q "$MOUNT_POINT"; then
  if ! only_teardown_left; then
    printf 'locked\\n'
    exit 0
  fi
  # The volume is only to be removed: what was in it is known from the move's own record.
  for _key in $(moved_keys); do
    _n="\${_key#*/}" _d="$MOUNT_POINT/$_key"
    case "$_key" in
      data/*) printf 'data\\t%s\\t%s\\t%s\\t0\\n' "$_n" "$_d" "$DATA_DIR/$_n" ;;
      volumes/*) printf 'volume\\t%s\\t%s\\t%s\\t%s\\t0\\n' "$_n" "$_d" "$(disk_volume "$_n")" "\${APP}_crypt_\${_n}" ;;
      *) continue ;;
    esac
    printf 'stale\\t%s\\told\\nfinish\\t%s\\n' "$_d" "$_d"
  done
  exit 0
fi
if [ -d "$MOUNT_POINT/data" ]; then
  for _d in "$MOUNT_POINT/data"/*; do
    [ -d "$_d" ] || continue
    _n=$(basename "$_d")
    _b=$(dir_bytes "$_d")
    printf 'data\\t%s\\t%s\\t%s\\t%s\\n' "$_n" "$_d" "$DATA_DIR/$_n" "\${_b:-0}"
    note_data "data/$_n" "$_d" "$DATA_DIR/$_n"
  done
fi
if [ -d "$MOUNT_POINT/volumes" ]; then
  for _d in "$MOUNT_POINT/volumes"/*; do
    [ -d "$_d" ] || continue
    _n=$(basename "$_d")
    _b=$(dir_bytes "$_d")
    printf 'volume\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$_n" "$_d" "$(disk_volume "$_n")" "\${APP}_crypt_\${_n}" "\${_b:-0}"
    note_data "volumes/$_n" "$_d" "$(disk_volume "$_n")"
  done
fi
if [ -d "$VSNAP" ]; then
  if ! volume_snapshots_stale; then
    note_snapshots "$VSNAP"
  elif holds_data "$VSNAP"; then
    if [ "$m_dir" = in ]; then _why=partial; else _why=old; fi
    printf 'stale\\t%s\\t%s\\n' "$VSNAP" "$_why"
  fi
fi
note_anonymous`,
    { tolerant: true },
  );
}

const InventoryMarkerSchema = z.strictObject({
  direction: z.enum(["in", "out"]),
  phase: z.enum(["copying", "switching", "switched"]),
});

/**
 * Parses stdout of {@link renderCryptMoveInventoryScript} into a {@link CryptMoveInventory}. Data it
 * can't read stops it: left out, it would stay behind without a word.
 * @throws OpsCrewError `PHASE_PRECONDITION`
 */
export function parseCryptMoveInventory(stdout: string): CryptMoveInventory {
  const items: CryptMoveItem[] = [];
  const filled: string[] = [];
  const stale: StaleCopy[] = [];
  const newest: Record<string, number> = {};
  const anonymous = new Map<string, AnonymousVolume>();
  const finish = new Set<string>();
  let marker: CryptMoveInventory["marker"];
  let locked = false;
  let sharedProxy = false;
  let snapshotsBytes = 0;
  const unreadable = (what: string) =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't tell how to move ${what} on the server, so it moves nothing rather than leave it behind.`,
      {
        hint: "A data folder's name can have up to 64 lowercase letters, digits, dots, dashes and underscores. Rename or remove that folder if the app doesn't use it, then run the command again.",
      },
    );
  const pathOf = (value: string | undefined) => {
    const path = SafePathSchema.safeParse(value);
    if (!path.success) throw unreadable(value ?? "an unnamed folder");
    return path.data;
  };
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split("\t");
    const [kind, first, second] = parts;
    if (kind === "data" || kind === "volume") {
      const size = parts.at(-1) ?? "";
      const parsed = CryptMoveItemSchema.safeParse({
        kind,
        name: first,
        sourcePath: second,
        destPath: parts[3],
        ...(kind === "volume" ? { dockerVolume: parts[4] } : {}),
        bytes: /^\d+$/.test(size) ? Number(size) : 0,
      });
      if (!parsed.success || parts.length !== (kind === "data" ? 5 : 6)) {
        throw unreadable(`${first ?? "an unnamed folder"} (${second ?? "no path"})`);
      }
      items.push(parsed.data);
    } else if (kind === "snapshots" && /^\d+$/.test(first ?? "")) {
      snapshotsBytes = Number(first);
    } else if (kind === "holds") {
      filled.push(pathOf(first));
    } else if (kind === "stale" && (second === "partial" || second === "old")) {
      stale.push({ path: pathOf(first), why: second });
    } else if (kind === "finish") {
      finish.add(pathOf(first));
    } else if (kind === "newest" && /^\d+$/.test(second ?? "")) {
      newest[pathOf(first)] = Number(second);
    } else if (kind === "anonymous") {
      const found = AnonymousVolumeSchema.safeParse({ service: first, path: second });
      if (!found.success) throw unreadable(`${second ?? "a folder"} of ${first ?? "a service"}`);
      anonymous.set(`${first} ${second}`, found.data);
    } else if (kind === "marker") {
      marker = InventoryMarkerSchema.parse({ direction: first, phase: second });
    } else if (kind === "shared-proxy") {
      sharedProxy = true;
    } else if (kind === "locked") {
      locked = true;
    }
  }
  return {
    items: items.map((item) => (finish.has(item.sourcePath) ? { ...item, finish: true } : item)),
    snapshotsBytes,
    filled,
    stale,
    anonymous: [...anonymous.keys()].sort().flatMap((key) => anonymous.get(key) ?? []),
    ...(marker === undefined ? {} : { marker }),
    ...(sharedProxy ? { sharedProxy } : {}),
    locked,
    newest,
  };
}

/** Reads the server-side move-in or move-out data inventory as root (read-only). */
export async function inspectCryptMoveInventory(
  remote: RemoteExec,
  app: string,
  direction: "in" | "out",
  options: { rootImage?: string } = {},
): Promise<CryptMoveInventory> {
  const script = renderCryptMoveInventoryScript(app, direction);
  const res = await runAsRoot(remote, script, {
    rootImage: options.rootImage,
    timeoutMs: 120_000,
  });
  if (res.exitCode !== 0) {
    throw readFailure(
      res,
      `Could not inventory data to move (${direction}) on the server (exit code ${res.exitCode}).`,
      "Nothing was changed. Check that the server is reachable over SSH and its disks are fine, then try again.",
    );
  }
  return parseCryptMoveInventory(res.stdout);
}
