/** Where mailcow's host steps keep it on the server, and what it needs there (feature 103). */
import { appDirs, snapshotScheduleTag } from "./constants";

/** mailcow's folder, where its own documentation puts it: its settings, code and `mailcow.conf`. */
export const MAILCOW_DIR = "/opt/mailcow-dockerized";

/** The root-only folder of the clone while it is installed: its files hold secrets for a moment. */
export const MAILCOW_WORK_DIR = "/opt/.opscrew-mailcow";

/** OpsCrew's root-only marks: the app mailcow is, and the steps that finished. */
export const MAILCOW_STATE_DIR = "/etc/opscrew/mailcow";

/**
 * The root-only script that copies mailcow's data into a snapshot. Also `MAILCOW_BACKUP_SCRIPT` in
 * `@opscrew/iac-templates`' `workflow/mailcow-snapshots.ts`, whose `snapshot.sh` runs it.
 */
export const MAILCOW_BACKUP_SCRIPT = `${MAILCOW_STATE_DIR}/backup.sh`;

/** The app's hourly line in the deploy user's crontab, as a deploy writes it for every other app. */
export function mailcowSnapshotCron(app: string): string {
  return `0 * * * * sh ${appDirs(app).app}/snapshot.sh take scheduled > /dev/null 2>&1${snapshotScheduleTag(app)}`;
}

/** mailcow's Compose project, as its installer names it. */
export const MAILCOW_PROJECT = "mailcowdockerized";

/** The install's log, root-only: a dropped SSH session can't stop a command that writes to it. */
export const MAILCOW_LOG = "/var/log/opscrew/mailcow.log";

/**
 * The ports mailcow answers the internet on; a copy of plan-schema's `MAIL_SERVER_PORTS`, which
 * `@opscrew/agents` compares it with.
 */
export const MAIL_SERVER_HOST_PORTS = [25, 80, 110, 143, 443, 465, 587, 993, 995, 4190] as const;

/** What the server must have; a copy of plan-schema's `MAIL_SERVER_NEEDS` (`diskGb` is free). */
export const MAIL_SERVER_HOST_NEEDS = { memoryMb: 5632, swapMb: 1000, diskGb: 20 } as const;

/** The services without which mailcow isn't running. */
export const MAILCOW_SERVICES = [
  "nginx-mailcow",
  "php-fpm-mailcow",
  "mysql-mailcow",
  "redis-mailcow",
  "postfix-mailcow",
  "dovecot-mailcow",
] as const;
