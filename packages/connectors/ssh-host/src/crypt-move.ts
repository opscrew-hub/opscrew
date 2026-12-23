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
 *   `.start.lock` (`flock`), a refusal to copy over a destination that holds data,
 *   byte-and-file-count verification, rollback on any pre-removal failure,
 *   preservation of feature 079's `.stopped` state, and full cleanup on move-out;
 * - {@link applyCryptMoveIn} and {@link applyCryptMoveOut}: enforce plan hash, typed confirmation,
 *   `allowDestroy` (for out), and Compose digest before running on the server.
 */
import type { RemoteExec } from "@opscrew/contracts";
import {
  canonicalJson,
  HELD_MESSAGE,
  holdTest,
  isPlanHash,
  OpsCrewError,
  sha256Hex,
} from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR, DATA_DIR } from "./constants";
import {
  CRYPT_MARKER_FILE,
  CRYPT_MOVE_UNFINISHED,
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
import { runAsRoot } from "./privilege";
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
});
export type CryptMoveItem = z.infer<typeof CryptMoveItemSchema>;

/** Input to {@link planCryptMoveIn} and {@link planCryptMoveOut}. */
export const CryptMoveInputSchema = z.strictObject({
  app: CryptAppNameSchema,
  backing: z.enum(["file", "volume"]),
  deployUser: CryptDeployUserSchema.default("deploy"),
  items: z.array(CryptMoveItemSchema),
  snapshotsBytes: z.int().nonnegative().default(0),
  composeYaml: z.string().min(1),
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
  totalBytes: z.int().nonnegative(),
  downtimeEstimateMinutes: z.int().min(1),
  backupNotice: z.string().min(1),
  composeSha256: Sha256Schema,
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
 * Compose file it switches to. The sizes, and the texts that name them, are left out: they change
 * while the app runs, and the approval would be void before it is given.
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
  const itemsBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  const totalBytes = itemsBytes + input.snapshotsBytes;
  const downtimeEstimateMinutes = estimateCryptMoveMinutes(totalBytes);
  const allowDestroy = direction === "out";
  const confirmPhrase = direction === "in" ? `${input.app}-encrypt` : `${input.app}-encryption`;
  const composeSha256 = sha256Hex(input.composeYaml);

  const itemLines =
    items.length === 0
      ? ["  (no data folders or named volumes)"]
      : items.map(
          (item) =>
            `  - ${item.kind} ${item.name}: ${item.sourcePath} -> ${item.destPath} (${aboutSize(item.bytes)})`,
        );
  if (input.snapshotsBytes > 0) {
    itemLines.push(`  - snapshots: ${aboutSize(input.snapshotsBytes)}`);
  }

  const heading =
    direction === "in"
      ? `Move "${input.app}" data into encrypted mount ${cryptMountPoint(input.app)}`
      : `Turn off encryption for "${input.app}" and move data back to ${DATA_DIR}/${input.app}`;

  const summary = [
    `${heading}:`,
    ...itemLines,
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
    totalBytes,
    downtimeEstimateMinutes,
    backupNotice: CRYPT_MOVE_BACKUP_NOTICE,
    composeSha256,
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

const MOVE_HELPERS = `fail() { echo "opscrew: $1" >&2; exit "\${2:-1}"; }

# Counts regular files and sums their byte sizes deterministically across filesystems.
dir_stats() {
  _dir="$1"
  if [ ! -d "$_dir" ]; then
    echo "0 0"
    return 0
  fi
  _count=$(find "$_dir" -type f 2>/dev/null | wc -l | tr -d ' ')
  _bytes=$(find "$_dir" -type f -exec stat -c %s {} + 2>/dev/null | awk '{ s += $1 } END { printf "%.0f", s + 0 }')
  echo "$_count $_bytes"
}

holds_data() {
  [ -n "$(find "$1" -type f 2>/dev/null | head -n 1)" ]
}

# What an interrupted move left in the destinations is no data.
retried=no
[ ! -f "$UNFINISHED" ] || retried=yes

# Before anything changes: data on both sides is never copied over.
check_destination() {
  if [ "$retried" = no ] && holds_data "$1" && holds_data "$2"; then
    fail "$2 already holds data, and so does $1. OpsCrew copies over neither, so it changed nothing."
  fi
}

copied=''
copy_and_verify() {
  _src="$1" _dst="$2"
  [ -d "$_src" ] || return 0
  # An empty folder never replaces data.
  if [ "$retried" = no ] && holds_data "$_dst" && ! holds_data "$_src"; then return 0; fi
  copied="$copied $_dst"
  mkdir -p "$_dst"
  find "$_dst" -mindepth 1 -maxdepth 1 -exec rm -rf {} + || return 1
  cp -a "$_src/." "$_dst/" || return 1
  _s=$(dir_stats "$_src")
  _d=$(dir_stats "$_dst")
  [ "$_s" = "$_d" ] || return 1
  return 0
}

# A failed move leaves no copy behind: the next one finds the destinations empty again.
empty_copied() {
  _left=no
  for _c in $copied; do
    if [ -d "$_c" ]; then
      find "$_c" -mindepth 1 -maxdepth 1 -exec rm -rf {} + || _left=yes
    fi
  done
  [ "$_left" = yes ] || rm -f "$UNFINISHED"
}`;

/**
 * Renders the POSIX `sh` script that moves an app's data into `/srv/crypt/<app>` (FR-8126):
 * lock -> refuse a filled destination -> stop -> copy & verify counts/bytes -> switch compose &
 * `.snapshots` -> start & health
 * check (unless `.stopped`) -> remove old data folders, old named volumes, `fstrim -v /`.
 * Any failure before removal restores the previous `compose.yaml` and `.snapshots`, restarts the
 * app on the old data and empties what it copied.
 */
export function renderCryptMoveInScript(plan: CryptMovePlan): string {
  const p = CryptMovePlanSchema.parse(plan);
  if (p.direction !== "in") {
    throw new OpsCrewError("INVALID_INPUT", "Expected a move-in plan for renderCryptMoveInScript.");
  }
  const appDir = `${APPS_DIR}/${p.app}`;
  const dataDir = `${DATA_DIR}/${p.app}`;
  const mountPoint = cryptMountPoint(p.app);

  const checkSteps = p.items.map(
    (item) => `check_destination ${shellQuote(item.sourcePath)} ${shellQuote(item.destPath)}`,
  );
  const copySteps = p.items.map(
    (item) =>
      `copy_and_verify ${shellQuote(item.sourcePath)} ${shellQuote(item.destPath)} || { rollback_in; fail ${shellQuote(`Failed to copy or verify ${item.sourcePath} -> ${item.destPath}; previous app restored.`)}; }`,
  );
  const cleanupSteps = [
    ...p.items
      .filter((item) => item.kind === "data")
      .map((item) => `rm -rf ${shellQuote(item.sourcePath)}`),
    ...p.items
      .filter((item) => item.kind === "volume" && item.dockerVolume !== undefined)
      .map(
        (item) => `docker volume rm ${shellQuote(item.dockerVolume ?? "")} >/dev/null 2>&1 || true`,
      ),
    `rmdir ${shellQuote(dataDir)} 2>/dev/null || true`,
  ];

  return buildScript(
    "crypt-move-in",
    {
      APP: p.app,
      APP_DIR: appDir,
      MOUNT_POINT: mountPoint,
      MARKER: cryptMarkerText(p.app),
      COMPOSE_SHA256: p.composeSha256,
      DEPLOY_USER: p.deployUser,
      UNFINISHED: `${mountPoint}/${CRYPT_MOVE_UNFINISHED.in}`,
    },
    `${MOVE_HELPERS}
_COMPOSE_B64=''
IFS= read -r _COMPOSE_B64 || true
[ -n "$_COMPOSE_B64" ] || fail "Missing compose.yaml payload on standard input." 2

mkdir -p "$APP_DIR"
exec 7>"$APP_DIR/.start.lock"
flock -w 120 7 || fail "Could not acquire $APP_DIR/.start.lock within 120 seconds."
if ${holdTest("$APP_DIR")}; then fail "${HELD_MESSAGE}"; fi

mountpoint -q "$MOUNT_POINT" || fail "$MOUNT_POINT is not mounted; unlock the encrypted container first."
[ -f "$MOUNT_POINT/${CRYPT_MARKER_FILE}" ] && [ "$(head -c 256 "$MOUNT_POINT/${CRYPT_MARKER_FILE}" | head -n 1)" = "$MARKER" ] || fail "$MOUNT_POINT does not hold the expected OpsCrew marker ($MARKER)."
${checkSteps.join("\n")}
if [ -d "$APP_DIR/.snapshots" ] && [ ! -L "$APP_DIR/.snapshots" ]; then
  check_destination "$APP_DIR/.snapshots" "$MOUNT_POINT/snapshots"
fi

was_stopped=no
[ -f "$APP_DIR/.stopped" ] && was_stopped=yes

had_compose=no
if [ -f "$APP_DIR/compose.yaml" ]; then
  cp -a "$APP_DIR/compose.yaml" "$APP_DIR/compose.yaml.crypt-move.bak"
  had_compose=yes
fi
moved_snap_bak=no

rollback_in() {
  if [ "$moved_snap_bak" = yes ] && [ -d "$APP_DIR/.snapshots.crypt-move.bak" ]; then
    rm -f "$APP_DIR/.snapshots"
    mv "$APP_DIR/.snapshots.crypt-move.bak" "$APP_DIR/.snapshots"
  fi
  if [ "$had_compose" = yes ] && [ -f "$APP_DIR/compose.yaml.crypt-move.bak" ]; then
    mv -f "$APP_DIR/compose.yaml.crypt-move.bak" "$APP_DIR/compose.yaml"
  fi
  if [ "$was_stopped" = no ]; then
    docker compose --project-directory "$APP_DIR" up -d --wait --wait-timeout 120 >/dev/null 2>&1 || true
  fi
  empty_copied
}

if [ "$was_stopped" = no ]; then
  docker compose --project-directory "$APP_DIR" stop -t 120 || { rollback_in; fail "Could not stop the app before moving data."; }
fi

: > "$UNFINISHED"
${copySteps.join("\n")}

# Move .snapshots content into the encrypted mount if it is currently a real directory.
if [ -d "$APP_DIR/.snapshots" ] && [ ! -L "$APP_DIR/.snapshots" ]; then
  copy_and_verify "$APP_DIR/.snapshots" "$MOUNT_POINT/snapshots" || { rollback_in; fail "Failed to copy or verify .snapshots into $MOUNT_POINT/snapshots; previous app restored."; }
  mv "$APP_DIR/.snapshots" "$APP_DIR/.snapshots.crypt-move.bak"
  ln -s "$MOUNT_POINT/snapshots" "$APP_DIR/.snapshots"
  moved_snap_bak=yes
elif [ ! -e "$APP_DIR/.snapshots" ] && [ ! -L "$APP_DIR/.snapshots" ]; then
  mkdir -p "$MOUNT_POINT/snapshots"
  ln -s "$MOUNT_POINT/snapshots" "$APP_DIR/.snapshots"
fi

# Switch compose.yaml to the encrypted definition verified against the approved SHA-256.
_ctmp=$(mktemp "$APP_DIR/.compose.crypt-move.XXXXXX")
printf '%s' "$_COMPOSE_B64" | base64 -d > "$_ctmp" || { rm -f "$_ctmp"; rollback_in; fail "Could not decode compose.yaml payload."; }
if [ "$(sha256sum "$_ctmp" | cut -d ' ' -f 1)" != "$COMPOSE_SHA256" ]; then
  rm -f "$_ctmp"
  rollback_in
  fail "compose.yaml SHA-256 does not match the approved plan." 2
fi
chmod 0644 "$_ctmp"
# The copy is whole, and from here on the app may write to it.
rm -f "$UNFINISHED"
mv -f "$_ctmp" "$APP_DIR/compose.yaml"

# Start on encrypted paths and wait for health (unless the app was stopped on purpose).
if [ "$was_stopped" = no ]; then
  if ! docker compose --project-directory "$APP_DIR" up -d --wait --wait-timeout 120; then
    rollback_in
    fail "The app did not become healthy on the encrypted data, so OpsCrew restored the previous compose.yaml and restarted it on the old data."
  fi
fi

# Cleanup old unencrypted copies only after the new copy is healthy.
rm -f "$APP_DIR/compose.yaml.crypt-move.bak"
rm -rf "$APP_DIR/.snapshots.crypt-move.bak"
${cleanupSteps.join("\n")}
fstrim -v / >/dev/null 2>&1 || true`,
  );
}

/**
 * Renders the POSIX `sh` script that moves an encrypted app's data back to unencrypted paths and
 * removes the server-side encryption artifacts (FR-8127):
 * lock -> refuse a filled destination -> stop -> reverse copy & verify counts/bytes -> replace
 * `.snapshots` symlink & switch
 * compose -> start & health check (unless `.stopped`) -> stop unit, unmount, close mapper, detach
 * loop, remove backing file (if file backing), config, unit, sudoers, tmpfiles (if last encrypted
 * app), `chattr -i` and remove mount point.
 */
export function renderCryptMoveOutScript(plan: CryptMovePlan): string {
  const p = CryptMovePlanSchema.parse(plan);
  if (p.direction !== "out") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Expected a move-out plan for renderCryptMoveOutScript.",
    );
  }
  const appDir = `${APPS_DIR}/${p.app}`;
  const mountPoint = cryptMountPoint(p.app);
  const filePath = cryptFilePath(p.app);

  const checkSteps = p.items.map(
    (item) => `check_destination ${shellQuote(item.sourcePath)} ${shellQuote(item.destPath)}`,
  );
  const copySteps = p.items.map(
    (item) =>
      `copy_and_verify ${shellQuote(item.sourcePath)} ${shellQuote(item.destPath)} || { rollback_out; fail ${shellQuote(`Failed to copy or verify ${item.sourcePath} -> ${item.destPath}; encrypted app restored.`)}; }`,
  );
  const cleanupVolumeSteps = p.items
    .filter((item) => item.kind === "volume" && item.dockerVolume !== undefined)
    .map(
      (item) => `docker volume rm ${shellQuote(item.dockerVolume ?? "")} >/dev/null 2>&1 || true`,
    );

  return buildScript(
    "crypt-move-out",
    {
      APP: p.app,
      APPS_DIR,
      APP_DIR: appDir,
      BACKING: p.backing,
      FILE_PATH: filePath,
      MOUNT_POINT: mountPoint,
      MAPPER: cryptMapperName(p.app),
      UNIT_NAME: cryptUnitName(p.app),
      UNIT_PATH: cryptUnitPath(p.app),
      CONFIG_PATH: cryptConfigPath(p.app),
      SUDOERS_PATH: cryptSudoersPath(p.app),
      TMPFILES_PATH: CRYPT_TMPFILES_PATH,
      UNLOCKED_FILE: cryptUnlockedMarker(p.app),
      LOCK_FILE: cryptLockPath(p.app),
      COMPOSE_SHA256: p.composeSha256,
      UNFINISHED: `${mountPoint}/${CRYPT_MOVE_UNFINISHED.out}`,
      UNFINISHED_IN: `${mountPoint}/${CRYPT_MOVE_UNFINISHED.in}`,
    },
    `${MOVE_HELPERS}
_COMPOSE_B64=''
IFS= read -r _COMPOSE_B64 || true
[ -n "$_COMPOSE_B64" ] || fail "Missing compose.yaml payload on standard input." 2

mkdir -p "$APP_DIR"
exec 7>"$APP_DIR/.start.lock"
flock -w 120 7 || fail "Could not acquire $APP_DIR/.start.lock within 120 seconds."
if ${holdTest("$APP_DIR")}; then fail "${HELD_MESSAGE}"; fi

mountpoint -q "$MOUNT_POINT" || fail "$MOUNT_POINT is not mounted; unlock the encrypted container before turning encryption off."
# Half a move in left no data of the app's here: the server's disk still has all of it.
half_in=no
[ ! -f "$UNFINISHED_IN" ] || half_in=yes
if [ "$half_in" = no ]; then
  :
${checkSteps.map((line) => `  ${line}`).join("\n")}
fi

was_stopped=no
[ -f "$APP_DIR/.stopped" ] && was_stopped=yes

had_compose=no
if [ -f "$APP_DIR/compose.yaml" ]; then
  cp -a "$APP_DIR/compose.yaml" "$APP_DIR/compose.yaml.crypt-move.bak"
  had_compose=yes
fi
replaced_snap_link=no

rollback_out() {
  if [ "$replaced_snap_link" = yes ]; then
    rm -rf "$APP_DIR/.snapshots"
    ln -s "$MOUNT_POINT/snapshots" "$APP_DIR/.snapshots"
  fi
  rm -rf "$APP_DIR/.snapshots.crypt-move.new"
  if [ "$had_compose" = yes ] && [ -f "$APP_DIR/compose.yaml.crypt-move.bak" ]; then
    mv -f "$APP_DIR/compose.yaml.crypt-move.bak" "$APP_DIR/compose.yaml"
  fi
  if [ "$was_stopped" = no ]; then
    docker compose --project-directory "$APP_DIR" up -d --wait --wait-timeout 120 >/dev/null 2>&1 || true
    systemctl start "$UNIT_NAME" >/dev/null 2>&1 || true
  fi
  empty_copied
}

if [ "$was_stopped" = no ]; then
  systemctl stop "$UNIT_NAME" || { rollback_out; fail "Could not stop $UNIT_NAME before moving data out."; }
  docker compose --project-directory "$APP_DIR" stop -t 120 || { rollback_out; fail "Could not stop the app before moving data out."; }
else
  systemctl stop "$UNIT_NAME" >/dev/null 2>&1 || true
fi

if [ "$half_in" = no ]; then
  : > "$UNFINISHED"
${copySteps.map((line) => `  ${line}`).join("\n")}
fi

# Replace .snapshots symlink with a real folder containing the copied snapshots.
if [ -L "$APP_DIR/.snapshots" ]; then
  mkdir -p "$APP_DIR/.snapshots.crypt-move.new"
  if [ -d "$MOUNT_POINT/snapshots" ]; then
    copy_and_verify "$MOUNT_POINT/snapshots" "$APP_DIR/.snapshots.crypt-move.new" || { rollback_out; fail "Failed to copy or verify snapshots back to $APP_DIR/.snapshots."; }
  fi
  rm -f "$APP_DIR/.snapshots"
  mv "$APP_DIR/.snapshots.crypt-move.new" "$APP_DIR/.snapshots"
  replaced_snap_link=yes
fi

_ctmp=$(mktemp "$APP_DIR/.compose.crypt-move.XXXXXX")
printf '%s' "$_COMPOSE_B64" | base64 -d > "$_ctmp" || { rm -f "$_ctmp"; rollback_out; fail "Could not decode compose.yaml payload."; }
if [ "$(sha256sum "$_ctmp" | cut -d ' ' -f 1)" != "$COMPOSE_SHA256" ]; then
  rm -f "$_ctmp"
  rollback_out
  fail "compose.yaml SHA-256 does not match the approved plan." 2
fi
chmod 0644 "$_ctmp"
# The copy is whole, and from here on the app may write to it.
rm -f "$UNFINISHED"
mv -f "$_ctmp" "$APP_DIR/compose.yaml"

if [ "$was_stopped" = no ]; then
  if ! docker compose --project-directory "$APP_DIR" up -d --wait --wait-timeout 120; then
    rollback_out
    fail "The app did not become healthy on the unencrypted data, so OpsCrew restored the encrypted compose.yaml and kept the encrypted container intact."
  fi
fi

# Tear down the encrypted container and artifacts only after health succeeded.
rm -f "$APP_DIR/compose.yaml.crypt-move.bak"
${cleanupVolumeSteps.join("\n")}
umount "$MOUNT_POINT" || fail "Could not unmount $MOUNT_POINT."
cryptsetup close "$MAPPER" || fail "Could not close LUKS2 mapper $MAPPER."
if [ "$BACKING" = "file" ]; then
  _loop=$(losetup -j "$FILE_PATH" 2>/dev/null | awk -F: 'NR==1{print $1}')
  [ -z "$_loop" ] || losetup -d "$_loop" >/dev/null 2>&1 || true
  rm -f "$FILE_PATH"
fi
rm -f "$CONFIG_PATH" "$UNIT_PATH" "$SUDOERS_PATH" "$UNLOCKED_FILE" "$LOCK_FILE"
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

chattr -i "$MOUNT_POINT" >/dev/null 2>&1 || true
rmdir "$MOUNT_POINT" >/dev/null 2>&1 || true
systemctl daemon-reload >/dev/null 2>&1 || true`,
  );
}

export interface ApplyCryptMoveOptions {
  approvedHash: string;
  confirmPhrase: string;
  composeYaml: string;
  /** Required (`true`) when applying a move-out plan (destroy-class). */
  allowDestroy?: boolean;
  /** Pinned image used when the login becomes root through Docker (ADR 0022). */
  rootImage?: string;
  timeoutMs?: number;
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
  const script =
    direction === "in" ? renderCryptMoveInScript(valid) : renderCryptMoveOutScript(valid);
  const input = `${Buffer.from(options.composeYaml, "utf8").toString("base64")}\n`;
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

/** Inventory of data folders, named Docker volumes, and snapshots ready to move in or out. */
export interface CryptMoveInventory {
  items: CryptMoveItem[];
  snapshotsBytes: number;
  /** The source paths among them (the snapshots' folder too) that hold data, not only folders. */
  filled: string[];
}

const INVENTORY_HELPERS = `dir_bytes() { du -sb "$1" 2>/dev/null | awk '{print $1}'; }
note_data() {
  if [ -n "$(find "$1" -type f 2>/dev/null | head -n 1)" ]; then printf 'holds\\t%s\\n' "$1"; fi
}`;

/**
 * Renders the read-only inventory script used before planning a move-in or move-out (FR-8126,
 * FR-8127). Emits tab-separated `data\t...`, `volume\t...`, and `snapshots\t<bytes>` lines, and
 * `holds\t<path>` for each that holds a file. A half-made copy in the volume holds nothing.
 */
export function renderCryptMoveInventoryScript(app: string, direction: "in" | "out"): string {
  const name = CryptAppNameSchema.parse(app);
  const appDir = `${APPS_DIR}/${name}`;
  const dataDir = `${DATA_DIR}/${name}`;
  const mountPoint = cryptMountPoint(name);
  if (direction === "in") {
    return buildScript(
      "crypt-move-inventory-in",
      { APP: name, APP_DIR: appDir, DATA_DIR: dataDir, MOUNT_POINT: mountPoint },
      `${INVENTORY_HELPERS}
if [ -d "$DATA_DIR" ]; then
  for _d in "$DATA_DIR"/*; do
    [ -d "$_d" ] || continue
    _n=$(basename "$_d")
    _b=$(dir_bytes "$_d")
    printf 'data\\t%s\\t%s\\t%s\\t%s\\n' "$_n" "$_d" "$MOUNT_POINT/data/$_n" "\${_b:-0}"
    note_data "$_d"
  done
fi
if command -v docker >/dev/null 2>&1; then
  for _v in $(docker volume ls -q --filter "label=com.docker.compose.project=$APP" 2>/dev/null || true); do
    case "$_v" in "\${APP}_crypt_"*) continue ;; esac
    _info=$(docker volume inspect --format '{{index .Labels "com.docker.compose.volume"}}\t{{.Mountpoint}}' "$_v" 2>/dev/null || true)
    _vk=$(printf '%s' "$_info" | cut -f 1)
    _mp=$(printf '%s' "$_info" | cut -f 2)
    [ -n "$_vk" ] && [ "$_vk" != "kamal-proxy-config" ] && [ -n "$_mp" ] && [ -d "$_mp" ] || continue
    _b=$(dir_bytes "$_mp")
    printf 'volume\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$_vk" "$_mp" "$MOUNT_POINT/volumes/$_vk" "$_v" "\${_b:-0}"
    note_data "$_mp"
  done
fi
if [ -d "$APP_DIR/.snapshots" ] && [ ! -L "$APP_DIR/.snapshots" ]; then
  _sb=$(dir_bytes "$APP_DIR/.snapshots")
  printf 'snapshots\\t%s\\n' "\${_sb:-0}"
  note_data "$APP_DIR/.snapshots"
fi`,
      { tolerant: true },
    );
  }
  return buildScript(
    "crypt-move-inventory-out",
    {
      APP: name,
      DATA_DIR: dataDir,
      MOUNT_POINT: mountPoint,
      UNFINISHED: `${mountPoint}/${CRYPT_MOVE_UNFINISHED.in}`,
    },
    `${INVENTORY_HELPERS}
if [ -f "$UNFINISHED" ]; then note_data() { :; }; fi
if [ -d "$MOUNT_POINT/data" ]; then
  for _d in "$MOUNT_POINT/data"/*; do
    [ -d "$_d" ] || continue
    _n=$(basename "$_d")
    _b=$(dir_bytes "$_d")
    printf 'data\\t%s\\t%s\\t%s\\t%s\\n' "$_n" "$_d" "$DATA_DIR/$_n" "\${_b:-0}"
    note_data "$_d"
  done
fi
if [ -d "$MOUNT_POINT/volumes" ]; then
  for _d in "$MOUNT_POINT/volumes"/*; do
    [ -d "$_d" ] || continue
    _n=$(basename "$_d")
    _b=$(dir_bytes "$_d")
    printf 'volume\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$_n" "$_d" "/var/lib/docker/volumes/\${APP}_\${_n}/_data" "\${APP}_crypt_\${_n}" "\${_b:-0}"
    note_data "$_d"
  done
fi
if [ -d "$MOUNT_POINT/snapshots" ]; then
  _sb=$(dir_bytes "$MOUNT_POINT/snapshots")
  printf 'snapshots\\t%s\\n' "\${_sb:-0}"
  note_data "$MOUNT_POINT/snapshots"
fi`,
    { tolerant: true },
  );
}

/** Parses stdout of {@link renderCryptMoveInventoryScript} into a {@link CryptMoveInventory}. */
export function parseCryptMoveInventory(stdout: string): CryptMoveInventory {
  const items: CryptMoveItem[] = [];
  const filled: string[] = [];
  let snapshotsBytes = 0;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts[0] === "data" && parts.length === 5) {
      const bytes = /^\d+$/.test(parts[4] ?? "") ? Number(parts[4]) : 0;
      const parsed = CryptMoveItemSchema.safeParse({
        kind: "data",
        name: parts[1],
        sourcePath: parts[2],
        destPath: parts[3],
        bytes,
      });
      if (parsed.success) items.push(parsed.data);
    } else if (parts[0] === "volume" && parts.length === 6) {
      const bytes = /^\d+$/.test(parts[5] ?? "") ? Number(parts[5]) : 0;
      const parsed = CryptMoveItemSchema.safeParse({
        kind: "volume",
        name: parts[1],
        sourcePath: parts[2],
        destPath: parts[3],
        dockerVolume: parts[4],
        bytes,
      });
      if (parsed.success) items.push(parsed.data);
    } else if (parts[0] === "snapshots" && parts.length === 2 && /^\d+$/.test(parts[1] ?? "")) {
      snapshotsBytes = Number(parts[1]);
    } else if (parts[0] === "holds" && parts.length === 2) {
      const path = SafePathSchema.safeParse(parts[1]);
      if (path.success) filled.push(path.data);
    }
  }
  return { items, snapshotsBytes, filled };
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
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not inventory data to move (${direction}) on the server (exit code ${res.exitCode}).`,
      { hint: "Check SSH connectivity and try again." },
    );
  }
  return parseCryptMoveInventory(res.stdout);
}
