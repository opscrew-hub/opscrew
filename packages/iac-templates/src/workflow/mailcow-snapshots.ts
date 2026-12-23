// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * The snapshots of a mail server (feature 103, FR-10311). mailcow's own backup copies all its data
 * in one run, so the first part, {@link MAILCOW_SETTINGS_PART}, has root run
 * {@link MAILCOW_BACKUP_SCRIPT}, which puts every part's file in the snapshot's folder; the others
 * only say that theirs is there. `opscrew restore` puts one back with a host plan, never
 * `snapshot.sh`: nothing here restores.
 */
import { IMAGES } from "../pins";

/**
 * What mailcow's own backup copies, each in a file of the snapshot. A copy of `MAILCOW_SETS` in
 * `@opscrew/connector-ssh-host`'s `mailcow-data.ts`, whose script makes them.
 */
export const MAILCOW_SETS = ["vmail", "crypt", "redis", "rspamd", "postfix", "mariadb"] as const;

/** Root's script on the server that makes the copy: `backup.sh <the snapshot's folder>`. */
export const MAILCOW_BACKUP_SCRIPT = "/etc/opscrew/mailcow/backup.sh";

/** The part with `mailcow.conf`, the user's own files and the release they are of. */
export const MAILCOW_SETTINGS_PART = "mailcow-settings";

/** One part of a mail server's snapshot. */
export interface MailcowPart {
  name: string;
  kind: "mailcow";
  file: string;
  /** mailcow's own tool copies while it runs. */
  online: true;
}

/** The parts of a mail server's snapshot, the one that makes the copy first. */
export function mailcowParts(): MailcowPart[] {
  const part = (name: string, file: string): MailcowPart => ({
    name,
    kind: "mailcow",
    file,
    online: true,
  });
  return [
    part(MAILCOW_SETTINGS_PART, `${MAILCOW_SETTINGS_PART}.tar`),
    ...MAILCOW_SETS.map((set) => part(`mailcow-${set}`, `mailcow-${set}.tar.zst`)),
  ];
}

/**
 * The lines of `name`'s copy into `file`, `$2` the snapshot's folder. Root runs the copy, through
 * a container in the server's own namespaces, as OpsCrew's host steps get root for the deploy user.
 */
export function mailcowTake(name: string, file: string, log: string): string[] {
  if (name !== MAILCOW_SETTINGS_PART) return [`[ -s ${file} ] || return 1`];
  return [
    `docker run --rm -i --privileged --pid=host --net=host --ipc=host --uts=host ${IMAGES.caddy.ref} nsenter -t 1 -m -u -i -n -p -- sh ${MAILCOW_BACKUP_SCRIPT} "$2" < /dev/null >> ${log} || return 1`,
    `[ -s ${file} ] || return 1`,
  ];
}
