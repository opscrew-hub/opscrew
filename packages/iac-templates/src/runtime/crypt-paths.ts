/**
 * Server-side path constants for encryption at rest (feature 081, T8107; Plan design 7).
 *
 * Mirrored from `@opscrew/connector-ssh-host` so `@opscrew/iac-templates` stays decoupled from
 * connectors. `packages/agents/src/crypt/paths-parity.test.ts` asserts every constant here equals
 * ssh-host's definition.
 */

/** Parent directory of every encrypted environment's mount point (`/srv/crypt/<app>`). */
export const CRYPT_DIR = "/srv/crypt";

/** Root-only (0700) directory holding pre-allocated LUKS2 backing files (`<app>.luks`, 0600). */
export const CRYPT_FILE_DIR = "/srv/opscrew-crypt";

/** Shared bounded unlock script installed as root 0755. */
export const UNLOCK_SCRIPT = "/usr/local/sbin/opscrew-unlock";

/** Shared read-only LUKS2 header backup script installed as root 0755. */
export const HEADER_SCRIPT = "/usr/local/sbin/opscrew-crypt-header";

/** Tmpfs directory holding per-app unlocked markers (`/run/opscrew/unlocked/<app>`). */
export const UNLOCKED_DIR = "/run/opscrew/unlocked";

/** Relative path of the append-only unlock log inside `/srv/apps/<app>`. */
export const CRYPT_LOG = ".crypt/unlock.log";

/** Marker file placed at the root of the decrypted ext4 filesystem (`/srv/crypt/<app>/.opscrew-crypt`). */
export const CRYPT_MARKER_FILE = ".opscrew-crypt";

/**
 * In `/srv/apps/<app>` while a move of the data into the volume or out of it is unfinished: which
 * way it goes, how far it came and what it moves.
 */
export const CRYPT_MOVE_FILE = ".crypt-move";

/** Line written to `/etc/tmpfiles.d/opscrew-crypt.conf` creating {@link UNLOCKED_DIR} on boot. */
export const CRYPT_TMPFILES_LINE = `d ${UNLOCKED_DIR} 0755 root root -`;

/** Mount point of an encrypted environment's decrypted ext4 filesystem: `/srv/crypt/<app>`. */
export function cryptMountPoint(app: string): string {
  return `${CRYPT_DIR}/${app}`;
}

/** Tmpfs unlocked marker file for `app`: `/run/opscrew/unlocked/<app>`. */
export function cryptUnlockedMarker(app: string): string {
  return `${UNLOCKED_DIR}/${app}`;
}

/** Named-volume bind device path inside the encrypted mount: `/srv/crypt/<app>/volumes/<volume>`. */
export function cryptVolumeDevice(app: string, volume: string): string {
  return `${cryptMountPoint(app)}/volumes/${volume}`;
}

/** Distinct Docker volume name for an encrypted named volume: `<app>_crypt_<volume>` (avoids collision with `<app>_<volume>` during move-in/move-out). */
export function cryptVolumeName(app: string, volume: string): string {
  return `${app}_crypt_${volume}`;
}

/** Restore drill directory inside the encrypted mount: `/srv/crypt/<app>/drill`. */
export function cryptDrillDir(app: string): string {
  return `${cryptMountPoint(app)}/drill`;
}
