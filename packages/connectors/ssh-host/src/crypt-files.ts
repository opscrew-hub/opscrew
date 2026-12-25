// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX sh, not JS templates.
/**
 * Server-side files and renderers for encryption at rest (feature 081, T8103; ADR 0044):
 * - path constants (`CRYPT_DIR`, `CRYPT_FILE_DIR`, `UNLOCK_SCRIPT`, `HEADER_SCRIPT`,
 *   `UNLOCKED_DIR`, `CRYPT_LOG`, `CRYPT_MARKER_FILE`, `CRYPT_TMPFILES_LINE`);
 * - `/usr/local/sbin/opscrew-unlock` (bounded POSIX sh unlock script; key on stdin only);
 * - `/usr/local/sbin/opscrew-crypt-header` (read-only LUKS2 header backup script);
 * - `/etc/systemd/system/opscrew-crypt-<app>.service` (oneshot Compose start/stop unit);
 * - `/etc/opscrew/crypt/<app>.conf` (root-owned 0600 backing config);
 * - `/etc/sudoers.d/opscrew-crypt-<app>` (four fixed-argument command lines);
 * - SHA-256 helpers for hash-bound host plans.
 */
import {
  CLOSED_FILE,
  describeHold,
  HOLD_FILE,
  holdLine,
  otherHoldTest,
  parseHold,
  sha256Hex,
} from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR, OPSCREW_DIR } from "./constants";

/** Script and unit format version: a step never silently replaces a newer copy on the server. */
export const CRYPT_SCRIPT_VERSION = 3;

/** Parent directory of every encrypted environment's mount point (`/srv/crypt/<app>`). */
export const CRYPT_DIR = "/srv/crypt";
/** Root-only (0700) directory holding pre-allocated LUKS2 backing files (`<app>.luks`, 0600). */
export const CRYPT_FILE_DIR = "/srv/opscrew-crypt";
/** Root-only directory holding per-app LUKS2 backing configs (`<app>.conf`, 0600). */
export const CRYPT_CONFIG_DIR = `${OPSCREW_DIR}/crypt`;
/** Shared bounded unlock script installed as root 0755. */
export const UNLOCK_SCRIPT = "/usr/local/sbin/opscrew-unlock";
/** Shared read-only LUKS2 header backup script installed as root 0755. */
export const HEADER_SCRIPT = "/usr/local/sbin/opscrew-crypt-header";
/** Tmpfs runtime directory for locks and transient header backup subdirectories. */
export const CRYPT_RUN_DIR = "/run/opscrew";
/** Tmpfs directory holding per-app unlocked markers (`/run/opscrew/unlocked/<app>`). */
export const UNLOCKED_DIR = `${CRYPT_RUN_DIR}/unlocked`;
/** Relative path of the append-only unlock log inside `/srv/apps/<app>`. */
export const CRYPT_LOG = ".crypt/unlock.log";
/** Marker file placed at the root of the decrypted ext4 filesystem (`/srv/crypt/<app>/.opscrew-crypt`). */
export const CRYPT_MARKER_FILE = ".opscrew-crypt";

/**
 * In `/srv/apps/<app>` while a move of the data into the volume or out of it is unfinished. Its first
 * line is `opscrew-crypt-move 1 <in|out> <copying|switching|switched>`; each further line names what
 * is moved (`data/<name>`, `volumes/<name>`, `snapshots`). With the side the server's compose.yaml
 * uses it tells the app's data from a half-made or older copy. It is on the server's disk, so it can
 * be read while the volume is locked and after it is gone.
 */
export const CRYPT_MOVE_FILE = ".crypt-move";
/** Filesystem label for ext4 inside OpsCrew's LUKS2 container. */
export const CRYPT_FS_LABEL = "opscrew-crypt";
/** Mount options for the decrypted filesystem (no `discard` to avoid leaking free-space maps). */
export const CRYPT_MOUNT_OPTIONS = "nodev,nosuid";
/** Sudoers drop-in directory. */
export const CRYPT_SUDOERS_DIR = "/etc/sudoers.d";
/** Systemd tmpfiles drop-in path creating {@link UNLOCKED_DIR} on boot. */
export const CRYPT_TMPFILES_PATH = "/etc/tmpfiles.d/opscrew-crypt.conf";
/** Line written to {@link CRYPT_TMPFILES_PATH}. */
export const CRYPT_TMPFILES_LINE = `d ${UNLOCKED_DIR} 0755 root root -`;
/** Systemd unit directory. */
export const CRYPT_SYSTEMD_DIR = "/etc/systemd/system";
/** Stopped-app marker written by feature 079 (`opscrew stop`). */
const STOPPED_MARKER = ".stopped";

/** Allowed caller sources passed as `$2` to {@link UNLOCK_SCRIPT}. */
export const CRYPT_UNLOCK_SOURCES = ["check", "deploy", "user"] as const;
export type CryptUnlockSource = (typeof CRYPT_UNLOCK_SOURCES)[number];

/** Fixed outcomes appended to {@link CRYPT_LOG} (nothing secret can ever reach the log). */
export const CRYPT_UNLOCK_OUTCOMES = [
  "unlocked",
  "already",
  "wrong-key",
  "wrong-volume",
  "failed",
] as const;
export type CryptUnlockOutcome = (typeof CRYPT_UNLOCK_OUTCOMES)[number];

/** Strict pattern every line in {@link CRYPT_LOG} matches. */
export const CRYPT_LOG_LINE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z (check|deploy|user) (unlocked|already|wrong-key|wrong-volume|failed)$/;

/** Encrypted app folder name: lowercase ASCII letters, digits and hyphens, 1–41 chars. */
export const CryptAppNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, {
  message: "must be 1–41 lowercase letters, digits or hyphens starting with a letter or digit",
});

/** POSIX deploy username accepted in rendered sudoers rules. */
export const CryptDeployUserSchema = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/, {
  message: "must be a valid POSIX username",
});

/** Key identifier stored in plans and `/etc/opscrew/crypt/<app>.conf`: first 12 hex of SHA-256. */
export const CryptKeyIdSchema = z.string().regex(/^[0-9a-f]{12}$/, {
  message: "must be 12 lowercase hexadecimal characters",
});

/** Stable `/dev/disk/by-id/` path for volume-backed LUKS2 containers. */
export const CryptDevicePathSchema = z
  .string()
  .regex(/^\/dev\/disk\/by-id\/[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/, {
    message: "must be a /dev/disk/by-id/ path",
  })
  .refine((value) => !value.includes(".."), {
    message: "must not contain ..",
  });

/** Pre-allocated LUKS2 file path under {@link CRYPT_FILE_DIR}. */
export const CryptFilePathSchema = z
  .string()
  .regex(/^\/srv\/opscrew-crypt\/[a-z0-9][a-z0-9-]{0,40}\.luks$/, {
    message: "must be /srv/opscrew-crypt/<app>.luks",
  });

/** Input to {@link renderCryptConfig}. */
export const CryptConfigInputSchema = z.union([
  z
    .strictObject({
      app: CryptAppNameSchema,
      backing: z.literal("file"),
      filePath: CryptFilePathSchema.optional(),
      keyId: CryptKeyIdSchema,
    })
    .refine(
      (cfg) => cfg.filePath === undefined || cfg.filePath === `${CRYPT_FILE_DIR}/${cfg.app}.luks`,
      {
        message: "filePath must match /srv/opscrew-crypt/<app>.luks",
        path: ["filePath"],
      },
    ),
  z.strictObject({
    app: CryptAppNameSchema,
    backing: z.literal("volume"),
    devicePath: CryptDevicePathSchema,
    keyId: CryptKeyIdSchema,
  }),
]);
export type CryptConfigInput = z.input<typeof CryptConfigInputSchema>;

function checkApp(app: string): string {
  return CryptAppNameSchema.parse(app);
}

/** Mount point `/srv/crypt/<app>`. */
export function cryptMountPoint(app: string): string {
  return `${CRYPT_DIR}/${checkApp(app)}`;
}

/** Backing file `/srv/opscrew-crypt/<app>.luks`. */
export function cryptFilePath(app: string): string {
  return `${CRYPT_FILE_DIR}/${checkApp(app)}.luks`;
}

/** Root-owned config `/etc/opscrew/crypt/<app>.conf`. */
export function cryptConfigPath(app: string): string {
  return `${CRYPT_CONFIG_DIR}/${checkApp(app)}.conf`;
}

/** Device-mapper name `opscrew-<app>`. */
export function cryptMapperName(app: string): string {
  return `opscrew-${checkApp(app)}`;
}

/** Device-mapper path `/dev/mapper/opscrew-<app>`. */
export function cryptMapperPath(app: string): string {
  return `/dev/mapper/${cryptMapperName(app)}`;
}

/** Systemd unit name `opscrew-crypt-<app>.service`. */
export function cryptUnitName(app: string): string {
  return `opscrew-crypt-${checkApp(app)}.service`;
}

/** Systemd unit file `/etc/systemd/system/opscrew-crypt-<app>.service`. */
export function cryptUnitPath(app: string): string {
  return `${CRYPT_SYSTEMD_DIR}/${cryptUnitName(app)}`;
}

/** Sudoers drop-in path `/etc/sudoers.d/opscrew-crypt-<app>`. */
export function cryptSudoersPath(app: string): string {
  return `${CRYPT_SUDOERS_DIR}/opscrew-crypt-${checkApp(app)}`;
}

/** Tmpfs unlocked marker `/run/opscrew/unlocked/<app>`. */
export function cryptUnlockedMarker(app: string): string {
  return `${UNLOCKED_DIR}/${checkApp(app)}`;
}

/** Flock path `/run/opscrew/crypt-<app>.lock`. */
export function cryptLockPath(app: string): string {
  return `${CRYPT_RUN_DIR}/crypt-${checkApp(app)}.lock`;
}

/** Unlock log path `/srv/apps/<app>/.crypt/unlock.log`. */
export function cryptLogPath(app: string): string {
  return `${APPS_DIR}/${checkApp(app)}/${CRYPT_LOG}`;
}

/** Expected first line of `/srv/crypt/<app>/.opscrew-crypt`: `opscrew-crypt 1 <app>`. */
export function cryptMarkerText(app: string): string {
  return `opscrew-crypt 1 ${checkApp(app)}`;
}

/**
 * Renders `/etc/opscrew/crypt/<app>.conf` (root 0600). Parsed strictly line-by-line by
 * {@link renderUnlockScript} and {@link renderHeaderScript} (never `source`d).
 */
export function renderCryptConfig(input: CryptConfigInput): string {
  const cfg = CryptConfigInputSchema.parse(input);
  const target = cfg.backing === "file" ? (cfg.filePath ?? cryptFilePath(cfg.app)) : cfg.devicePath;
  return [
    "schemaVersion=1",
    `app=${cfg.app}`,
    `backing=${cfg.backing}`,
    `target=${target}`,
    `mapper=${cryptMapperName(cfg.app)}`,
    `keyId=${cfg.keyId}`,
    "",
  ].join("\n");
}

/** SHA-256 digest of {@link renderCryptConfig} for hash-bound host plans. */
export function cryptConfigSha256(input: CryptConfigInput): string {
  return sha256Hex(renderCryptConfig(input));
}

/** Shared config validation and fd-3 parsing block used by both scripts (never touches stdin fd 0). */
const PARSE_CONFIG_SH = `
case "$APP" in '' | -* | *[!a-z0-9-]*) exit 1 ;; esac
[ "\${#APP}" -le 41 ] || exit 1

CONF="${CRYPT_CONFIG_DIR}/$APP.conf"
[ -f "$CONF" ] && [ ! -L "$CONF" ] || exit 1
conf_meta=$(stat -c '%u %a' "$CONF" 2>/dev/null) || exit 1
[ "$conf_meta" = "0 600" ] || exit 1

cfg_ver=''
cfg_app=''
cfg_backing=''
cfg_target=''
cfg_mapper=''
cfg_key_id=''
exec 3<"$CONF"
while IFS='=' read -r k v <&3 || [ -n "$k" ]; do
  case "$k" in
    '') continue ;;
    schemaVersion) cfg_ver="$v" ;;
    app) cfg_app="$v" ;;
    backing) cfg_backing="$v" ;;
    target) cfg_target="$v" ;;
    mapper) cfg_mapper="$v" ;;
    keyId) cfg_key_id="$v" ;;
    *) exec 3<&-; exit 1 ;;
  esac
done
exec 3<&-

[ "$cfg_ver" = "1" ] || exit 1
[ "$cfg_app" = "$APP" ] || exit 1
[ "$cfg_mapper" = "opscrew-$APP" ] || exit 1
case "$cfg_key_id" in '' | *[!0-9a-f]*) exit 1 ;; esac
[ "\${#cfg_key_id}" -eq 12 ] || exit 1
case "$cfg_backing" in
  file)
    [ "$cfg_target" = "${CRYPT_FILE_DIR}/$APP.luks" ] || exit 1 ;;
  volume)
    case "$cfg_target" in
      /dev/disk/by-id/*) ;;
      *) exit 1 ;;
    esac
    case "$cfg_target" in *..* | *[!A-Za-z0-9/._:@+-]*) exit 1 ;; esac ;;
  *) exit 1 ;;
esac
`.trim();

/** What the unlock script says after who holds the app, when it opened the data and started nothing. */
export const UNLOCKED_BUT_HELD = " holds the app, so nothing was started.";

/** The sh `case` arms that print who holds the app, from the first line of {@link HOLD_FILE}. */
const HOLDER_ARMS = (
  [
    ["'' | restore", ""],
    ["'rotation '*", "rotation x"],
    ["'move '*", holdLine("move", "x")],
    ["'promotion '*", holdLine("promotion", "x")],
    ["*", "x"],
  ] as const
)
  .map(([pattern, line]) => `    ${pattern}) echo "${describeHold(parseHold(line)).who}" ;;`)
  .join("\n");

/**
 * Renders `/usr/local/sbin/opscrew-unlock <app> <check|deploy|user>` (POSIX `sh`, `set -eu`,
 * never `set -x`). While something but its own encryption holds the app ({@link otherHoldTest}), it
 * opens the data, starts nothing and says who holds it: the hold's end starts the app. While the app
 * is closed ({@link CLOSED_FILE}) it starts only what closing it didn't stop, its databases included:
 * `opscrew maintenance off` starts the rest. Passes standard input straight through to `cryptsetup open --key-file=-`
 * without ever reading or storing the key in the script.
 */
export function renderUnlockScript(): string {
  return `#!/bin/sh
# opscrew-unlock version ${CRYPT_SCRIPT_VERSION}
# Managed by OpsCrew: opens one app's LUKS2 data container with the key on standard input,
# mounts it at ${CRYPT_DIR}/<app>, verifies its marker, writes ${UNLOCKED_DIR}/<app>, starts
# opscrew-crypt-<app>.service unless ${STOPPED_MARKER}, ${CLOSED_FILE} or ${HOLD_FILE} exists, and records one log line.
set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

[ "$#" -eq 2 ] || exit 1
APP="$1"
SOURCE="$2"
case "$SOURCE" in check | deploy | user) ;; *) exit 1 ;; esac

${PARSE_CONFIG_SH}

MNT="${CRYPT_DIR}/$APP"
MAPPER_DEV="/dev/mapper/$cfg_mapper"
UNLOCKED_FILE="${UNLOCKED_DIR}/$APP"
UNIT="opscrew-crypt-$APP.service"
APP_DIR="${APPS_DIR}/$APP"
LOG_FILE="$APP_DIR/${CRYPT_LOG}"
STOPPED_FILE="$APP_DIR/${STOPPED_MARKER}"
CLOSED_FILE="$APP_DIR/${CLOSED_FILE}"
EXPECTED_MARKER="opscrew-crypt 1 $APP"

# A closed app's databases run on: all that closing it didn't stop starts, as its marker says.
start_closed() {
  if [ -f "$STOPPED_FILE" ] || ! grep -qF '"services"' "$CLOSED_FILE"; then return 0; fi
  for _service in $(docker compose --project-directory "$APP_DIR" ps -a --services 2>/dev/null); do
    if ! grep -qF "\\"$_service\\"" "$CLOSED_FILE"; then
      docker compose --project-directory "$APP_DIR" start "$_service" >/dev/null 2>&1 || true
    fi
  done
}

log_outcome() {
  [ ! -L "$APP_DIR" ] && [ ! -L "$APP_DIR/.crypt" ] && [ ! -L "$LOG_FILE" ] || exit 1
  mkdir -p "$APP_DIR/.crypt"
  [ ! -L "$APP_DIR/.crypt" ] && [ ! -L "$LOG_FILE" ] || exit 1
  (umask 022 && printf '%s %s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SOURCE" "$1" >> "$LOG_FILE")
}

holder() {
  case "$(head -n 1 "$APP_DIR/${HOLD_FILE}" 2>/dev/null || true)" in
${HOLDER_ARMS}
  esac
}
say_held() {
  echo "The encrypted data of $APP is unlocked. $(holder)${UNLOCKED_BUT_HELD} Finish or undo it, which starts the app again. If that finds a database that isn't running, start only that one first: as the deploy user, run docker compose start <its service> in $APP_DIR."
}

mkdir -p "${CRYPT_RUN_DIR}" "${UNLOCKED_DIR}"
exec 9>"${CRYPT_RUN_DIR}/crypt-$APP.lock"
if ! flock -w 120 9; then
  log_outcome failed
  exit 1
fi

if [ -f "$UNLOCKED_FILE" ] && [ -e "$MAPPER_DEV" ] && mountpoint -q "$MNT"; then
  cat >/dev/null
  if ${otherHoldTest("$APP_DIR")}; then
    say_held
  elif [ -f "$CLOSED_FILE" ]; then
    start_closed
  elif [ ! -f "$STOPPED_FILE" ] && ! systemctl is-active --quiet "$UNIT"; then
    systemctl start "$UNIT" >/dev/null 2>&1 || true
  fi
  log_outcome already
  exit 0
fi

attached_loop=''
if [ "$cfg_backing" = "file" ]; then
  if [ ! -f "$cfg_target" ]; then
    log_outcome failed
    exit 1
  fi
  dev=$(losetup -j "$cfg_target" 2>/dev/null | awk -F: 'NR==1{print $1}')
  if [ -z "$dev" ]; then
    dev=$(losetup --find --show --nooverlap "$cfg_target") || {
      log_outcome failed
      exit 1
    }
    attached_loop="$dev"
  fi
else
  if [ ! -b "$cfg_target" ]; then
    log_outcome failed
    exit 1
  fi
  dev="$cfg_target"
fi

rc=0
cryptsetup open --type luks2 --key-file=- "$dev" "$cfg_mapper" || rc=$?
if [ "$rc" -ne 0 ]; then
  [ -z "$attached_loop" ] || losetup -d "$attached_loop" 2>/dev/null || true
  if [ "$rc" -eq 2 ]; then
    log_outcome wrong-key
    exit 2
  fi
  log_outcome failed
  exit 1
fi

if ! mount -o ${CRYPT_MOUNT_OPTIONS} "$MAPPER_DEV" "$MNT"; then
  cryptsetup close "$cfg_mapper" 2>/dev/null || true
  [ -z "$attached_loop" ] || losetup -d "$attached_loop" 2>/dev/null || true
  log_outcome failed
  exit 1
fi

marker=''
if [ -f "$MNT/${CRYPT_MARKER_FILE}" ] && [ ! -L "$MNT/${CRYPT_MARKER_FILE}" ]; then
  exec 3<"$MNT/${CRYPT_MARKER_FILE}"
  IFS= read -r marker <&3 || true
  exec 3<&-
fi
if [ "$marker" != "$EXPECTED_MARKER" ]; then
  umount "$MNT" 2>/dev/null || true
  cryptsetup close "$cfg_mapper" 2>/dev/null || true
  [ -z "$attached_loop" ] || losetup -d "$attached_loop" 2>/dev/null || true
  log_outcome wrong-volume
  exit 3
fi

(umask 022 && printf '%s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SOURCE" > "$UNLOCKED_FILE")
if ${otherHoldTest("$APP_DIR")}; then
  say_held
elif [ -f "$CLOSED_FILE" ]; then
  start_closed
elif [ ! -f "$STOPPED_FILE" ]; then
  if ! systemctl start "$UNIT"; then
    log_outcome failed
    exit 1
  fi
fi

log_outcome unlocked
exit 0
`;
}

/** SHA-256 digest of {@link renderUnlockScript} for hash-bound host plans. */
export function unlockScriptSha256(): string {
  return sha256Hex(renderUnlockScript());
}

/**
 * Renders `/usr/local/sbin/opscrew-crypt-header <app>` (POSIX `sh`, read-only): validates the app
 * and its root-owned config, writes the LUKS2 header backup only inside a `umask 077` temporary
 * directory under `/run/opscrew`, prints it to stdout, and removes it on exit.
 */
export function renderHeaderScript(): string {
  return `#!/bin/sh
# opscrew-crypt-header version ${CRYPT_SCRIPT_VERSION}
# Managed by OpsCrew: read-only LUKS2 header backup for snapshots. Needs no key and changes nothing.
set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

[ "$#" -eq 1 ] || exit 1
APP="$1"

${PARSE_CONFIG_SH}

if [ "$cfg_backing" = "file" ]; then
  [ -f "$cfg_target" ] || exit 1
else
  [ -b "$cfg_target" ] || exit 1
fi

mkdir -p "${CRYPT_RUN_DIR}"
tmpdir=$(umask 077 && mktemp -d "${CRYPT_RUN_DIR}/crypt-header.XXXXXX")
trap 'rm -rf "$tmpdir"' EXIT HUP INT TERM
cryptsetup luksHeaderBackup --header-backup-file "$tmpdir/header.img" "$cfg_target" >/dev/null
cat "$tmpdir/header.img"
`;
}

/** SHA-256 digest of {@link renderHeaderScript} for hash-bound host plans. */
export function headerScriptSha256(): string {
  return sha256Hex(renderHeaderScript());
}

/**
 * Renders `/etc/systemd/system/opscrew-crypt-<app>.service` (design 6): `Type=oneshot`,
 * `RemainAfterExit=yes`, requires `docker.service` and `/srv/crypt/<app>`, stops the app's Compose
 * project cleanly at shutdown, and has no `[Install]` section so it never starts at boot.
 */
export function renderCryptUnit(app: string): string {
  const name = checkApp(app);
  const mount = cryptMountPoint(name);
  const appDir = `${APPS_DIR}/${name}`;
  return `# opscrew-crypt-unit version ${CRYPT_SCRIPT_VERSION}
# Managed by OpsCrew: starts and stops an encrypted environment's Compose project once its LUKS2
# mount is open, and stops it cleanly before Docker shuts down. Never enabled at boot.
[Unit]
Description=OpsCrew encrypted data stack for ${name}
Requires=docker.service
After=docker.service
RequiresMountsFor=${mount}

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=/usr/bin/mountpoint -q ${mount}
ExecStart=-/usr/bin/docker compose --project-directory ${appDir} start
ExecStop=/usr/bin/docker compose --project-directory ${appDir} stop
`;
}

/** SHA-256 digest of {@link renderCryptUnit} for hash-bound host plans. */
export function cryptUnitSha256(app: string): string {
  return sha256Hex(renderCryptUnit(app));
}

/**
 * Renders `/etc/sudoers.d/opscrew-crypt-<app>` (design 5, SC-8103): disables sudo I/O logging for
 * the unlock script so keys on stdin are never logged, followed by exactly four fixed-argument
 * command lines for `deployUser`, checked with `visudo -cf` before installation. `sudoRs`: for
 * Ubuntu 26.04's sudo-rs, which never logs what a command reads or writes and refuses a file with
 * those settings, so they are left out.
 */
export function renderCryptSudoers(
  app: string,
  deployUser: string,
  options: { sudoRs?: boolean } = {},
): string {
  const name = checkApp(app);
  const user = CryptDeployUserSchema.parse(deployUser);
  return `# Managed by OpsCrew: bounded unlock and header-backup commands for ${name}.
# Checked with visudo -cf before installation; removed when encryption is turned off.
${options.sudoRs === true ? "" : `Defaults!${UNLOCK_SCRIPT} !log_input, !log_output\n`}${user} ALL=(root) NOPASSWD: ${UNLOCK_SCRIPT} ${name} check
${user} ALL=(root) NOPASSWD: ${UNLOCK_SCRIPT} ${name} deploy
${user} ALL=(root) NOPASSWD: ${UNLOCK_SCRIPT} ${name} user
${user} ALL=(root) NOPASSWD: ${HEADER_SCRIPT} ${name}
`;
}

/** SHA-256 digest of {@link renderCryptSudoers} for hash-bound host plans. */
export function cryptSudoersSha256(app: string, deployUser: string): string {
  return sha256Hex(renderCryptSudoers(app, deployUser));
}

/** SHA-256 digest of {@link CRYPT_TMPFILES_LINE} (with trailing newline) for hash-bound plans. */
export function cryptTmpfilesSha256(): string {
  return sha256Hex(`${CRYPT_TMPFILES_LINE}\n`);
}

/**
 * Evaluates sudo's exact literal-argument matching rules against a rendered OpsCrew sudoers file
 * (each rule has fixed arguments and no wildcards, so `argv` must match `[command, ...args]`
 * verbatim for `user`). Used by offline tests of SC-8103.
 */
export function cryptSudoersAllows(
  sudoersText: string,
  user: string,
  argv: readonly string[],
): boolean {
  if (argv.length === 0) return false;
  const wanted = argv.join(" ");
  for (const raw of sudoersText.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([a-z_][a-z0-9_-]{0,31})\s+ALL=\(root\)\s+NOPASSWD:\s+(.+)$/.exec(line);
    if (match === null) continue;
    if (match[1] !== user) continue;
    for (const spec of (match[2] ?? "").split(",")) {
      if (spec.trim() === wanted) return true;
    }
  }
  return false;
}
