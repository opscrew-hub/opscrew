// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * mailcow's data (feature 103, FR-10311 and FR-10312): the host steps that put the app's snapshots
 * on the mail server and that restore one.
 *
 * mailcow brings its own backup tool, `helper-scripts/backup_and_restore.sh`. It has no flags for a
 * restore, only questions, and it exits 0 whatever fails. So both scripts here run it with
 * {@link GUARD}, which notes each container of it that fails, and which answers only the questions
 * OpsCrew expects: any other one stops it.
 *
 * - `mailcow-snapshots` installs `snapshot.sh`, which the deploy user's cron and
 *   `opscrew snapshot` run, and {@link backupScript}, which it runs as root.
 * - `mailcow-restore` closes every port first and stops mailcow, and only then replaces its data.
 *   From there to its end the mark `restoring` is on the server: neither another copy nor the step
 *   that opens the ports runs while it is there. `mailcow-admin` and `mailcow-open` follow it,
 *   because the database brings the admin password of its time back.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { appDirs, snapshotScheduleTag, snapshotsDir } from "./constants";
import {
  invalidStep,
  MAILCOW_SCRIPT_FUNCTIONS,
  type MailcowFacts,
  mailcowAccessSteps,
  scriptParams,
} from "./mailcow";
import { MAILCOW_BACKUP_SCRIPT, mailcowSnapshotCron } from "./mailcow-constants";
import { callOptions, type HostPrivilege, readAsRoot, readFailure, rootCall } from "./privilege";
import { APT_FUNCTIONS, buildScript, type ScriptParams } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  HostnameSchema,
  type HostPlan,
  type HostStep,
} from "./types";

const MINUTE = 60_000;

/** How long a copy or a restore of all the mail may take. */
const DATA_TIMEOUT_MS = 6 * 60 * MINUTE;

/**
 * What mailcow's own backup copies, each in a file of the snapshot, `mailcow-<set>.tar.zst`. A copy
 * of `MAILCOW_SETS` in `@opscrew/iac-templates`' `workflow/mailcow-snapshots.ts`.
 */
export const MAILCOW_SETS = ["vmail", "crypt", "redis", "rspamd", "postfix", "mariadb"] as const;

/** The snapshot's file with `mailcow.conf`, the user's own files and the release they are of. */
export const MAILCOW_SETTINGS_FILE = "mailcow-settings.tar";

/**
 * The files a user adds to mailcow, by its documentation, as `git ls-files` patterns: everything
 * there that isn't mailcow's own. The rest git doesn't know, mailcow writes again at each start.
 */
const USER_FILES = [
  "docker-compose.override.yml",
  "data/assets/ssl",
  "data/conf/acme/dns-01.conf",
  "data/conf/clamav/whitelist.ign2",
  "data/conf/dovecot/extra.conf",
  "data/conf/nginx/*.conf",
  "data/conf/nginx/*.custom",
  "data/conf/postfix/extra.cf",
  "data/conf/postfix/custom_postscreen_whitelist.cidr",
  "data/conf/postfix/custom_transport.pcre",
  "data/conf/postfix/dns_blocklists.cf",
  "data/conf/rspamd/custom",
  "data/conf/rspamd/local.d",
  "data/conf/rspamd/override.d",
  "data/conf/sogo/custom-*",
  "data/hooks",
  "data/web/css/build/0081-custom-mailcow.css",
  "data/web/css/themes",
  "data/web/inc/vars.local.inc.php",
];

/** Files of mailcow's own that its web page changes: the lists of allowed and refused senders. */
const EDITED_FILES = "data/conf/rspamd/custom";

/**
 * The settings of `mailcow.conf` a restore takes from the snapshot. The others stay the server's
 * own: its ports, addresses and networks, its Redis password and its API key; mailcow's restore
 * takes the database's passwords itself.
 */
const RESTORED_SETTINGS = [
  "ACL_ANYONE",
  "ACME_ACCOUNT_EMAIL",
  "ACME_DNS_CHALLENGE",
  "ACME_DNS_PROVIDER",
  "ACME_KEY_TYPE",
  "ADDITIONAL_SAN",
  "ADDITIONAL_SERVER_NAMES",
  "ALLOW_ADMIN_EMAIL_LOGIN",
  "AUTODISCOVER_SAN",
  "ENABLE_SSL_SNI",
  "FTS_HEAP",
  "FTS_PROCS",
  "LOG_LINES",
  "MAILCOW_PASS_SCHEME",
  "MAILDIR_GC_TIME",
  "NGINX_MAX_BODY_SIZE",
  "SKIP_CLAMD",
  "SKIP_FTS",
  "SKIP_HTTP_VERIFICATION",
  "SKIP_IP_CHECK",
  "SKIP_LETS_ENCRYPT",
  "SKIP_OLEFY",
  "SKIP_SOGO",
  "SKIP_UNBOUND_HEALTHCHECK",
  "SOGO_EXPIRE_SESSION",
  "SOGO_URL_ENCRYPTION_KEY",
  "SPAMHAUS_DQS_KEY",
  "TZ",
  "USE_WATCHDOG",
  "WATCHDOG_EXTERNAL_CHECKS",
  "WATCHDOG_NOTIFY_BAN",
  "WATCHDOG_NOTIFY_EMAIL",
  "WATCHDOG_NOTIFY_START",
  "WATCHDOG_NOTIFY_WEBHOOK",
  "WATCHDOG_NOTIFY_WEBHOOK_BODY",
  "WATCHDOG_SUBJECT",
  "WATCHDOG_VERBOSE",
  "WEBAUTHN_ONLY_TRUSTED_VENDORS",
];

/** The database's settings, which mailcow's own restore reads from the snapshot's `mailcow.conf`. */
const DATABASE_SETTINGS = ["DBNAME", "DBUSER", "DBPASS", "DBROOT"];

/** The characters a value may hold without quotes, in a bracket expression. */
const PLAIN = "[A-Za-z0-9_.,:/@%+=~^#!*?-]*";

/** What may follow a value: spaces, or a comment after one. */
const AFTER = "( +#.*| *)";

/**
 * What a restored setting's value may be, as an extended regular expression: mailcow's own scripts
 * run `mailcow.conf` as shell commands, so nothing that would start one. A restore leaves any other
 * value out and names the setting.
 */
const SAFE_VALUE = `('[^']*'|"([^"\\\\\`$]|\\\\.|\\$\\{[A-Za-z_]+\\}|\\$[A-Za-z_]+)*"|${PLAIN})${AFTER}`;

/** The same for the database's settings, which mailcow's own restore writes without quotes. */
const DATABASE_VALUE = `('${PLAIN}'|"${PLAIN}"|${PLAIN})${AFTER}`;

const SnapshotIdSchema = z.string().regex(/^[0-9A-Za-z]{1,80}$/, { message: "must be an id" });

const NamedSchema = z.strictObject({
  app: AppNameSchema,
  hostname: HostnameSchema,
  domain: HostnameSchema,
});

const SnapshotsParamsSchema = z.strictObject({
  app: AppNameSchema,
  hostname: HostnameSchema,
  /** `snapshot.sh`, rendered from the plan. */
  script: z
    .string()
    .min(1)
    .max(256 * 1024),
  /** Its hourly line in the deploy user's crontab, which takes a snapshot in the plan's hours. */
  schedule: z.boolean(),
  /** The off-server copy's settings: none, those there, or new ones given at the apply. */
  offsite: z.enum(["off", "kept", "new"]),
});

const RestoreParamsSchema = NamedSchema.extend({
  id: SnapshotIdSchema,
  /** The SHA-256 of the snapshot's `about.json`, so exactly the one approved is restored. */
  about: z.string().regex(/^[0-9a-f]{64}$/),
  /** The snapshot of what was there before, taken just before this step. */
  safety: SnapshotIdSchema.optional(),
});

/** What {@link mailcowSnapshotsStep} puts on the server. */
export interface DesiredMailcowSnapshots {
  app: string;
  hostname: string;
  script: string;
  schedule: boolean;
  /** `offsite.env`'s text, given to the apply as `mailcowOffsiteEnv` when it changes. */
  offsiteEnv?: string;
}

function dataParams(app: string, hostname: string, more: ScriptParams = {}): ScriptParams {
  return scriptParams(app, hostname, {
    APP_DIR: appDirs(app).app,
    SNAPSHOTS: snapshotsDir(app),
    SETS: MAILCOW_SETS.join(" "),
    SETTINGS_FILE: MAILCOW_SETTINGS_FILE,
    KEYS: RESTORED_SETTINGS.join(" "),
    DATABASE: DATABASE_SETTINGS.join(" "),
    SAFE_VALUE,
    DATABASE_VALUE,
    ...more,
  });
}

/**
 * What bash reads before mailcow's own tool: `docker` notes a container that fails (`problems`) and
 * each data set that went through (`done`), and has Redis write its data to the disk again when it
 * did not, which mailcow's tool doesn't look at; `read` answers the restore's four questions, each once,
 * and stops the tool at any other question.
 */
const GUARD = `docker() {
  if [ "$1" = exec ] && [ "\${*: -2}" = 'redis-cli save' ]; then
    # A copy it makes by itself at that moment is the usual reason: soon over.
    for _try in 1 2 3 4 5 6 7 8 9 10 11 12; do
      _said=$(command docker "$@" 2>&1)
      printf '%s\\n' "$_said"
      [ "\${_said##*$'\\n'}" != OK ] || return 0
      sleep 5
    done
    echo "Redis did not save its data, which holds the DKIM keys" >> "$OPSCREW_WORK/problems"
    return 1
  fi
  command docker "$@"
  _opscrew=$?
  if [ "$_opscrew" -gt "$OPSCREW_ALLOWED" ] && { [ "$1" = run ] || [ "$1" = compose ]; }; then
    echo "docker $1 stopped with code $_opscrew" >> "$OPSCREW_WORK/problems"
  elif [ "$1" = run ]; then
    for _set in $OPSCREW_SETS; do
      case "$*" in *"/backup/backup_$_set.tar"*) echo "$_set" >> "$OPSCREW_WORK/done" ;; esac
    done
  fi
  return "$_opscrew"
}
read() {
  case "\${1:-}" in -*p) ;; *) builtin read "$@"; return ;; esac
  _answer=''
  if [ "$OPSCREW_MODE" = restore ] && [ "$#" = 3 ]; then
    case "$2" in
      'Select a restore point: ') _answer=1 ;;
      'Select a dataset to restore: ') _answer=0 ;;
      'mailcow will be stopped and the currently active mailcow.conf will be modified to use the DB parameters found in '*'/mailcow.conf - do you want to proceed? [Y|n] ') _answer=y ;;
      'Force a resync now? [y|N] ') _answer=n ;;
    esac
  fi
  if [ -z "$_answer" ] || grep -qxF -- "$2" "$OPSCREW_WORK/asked"; then
    echo "it asked something OpsCrew does not expect" >> "$OPSCREW_WORK/problems"
    exit 97
  fi
  printf '%s\\n' "$2" >> "$OPSCREW_WORK/asked"
  printf -v "$3" '%s' "$_answer"
}`;

/**
 * `run_tool backup|restore <allowed> [<argument>]`: mailcow's own tool in the root-only `$work`,
 * whose output goes to `$work/log` without the names of the mails. `tool_done <sets>`: nothing in
 * it failed and each data set went through; else its last lines go to the log, and why to `$why`.
 * `setting <folder> <KEY>`: a setting of the `mailcow.conf` there. `last_settings <file> <KEYS>`:
 * the line that counts of each of these settings. `unsafe <file> <value's expression>`: the
 * settings in it whose value a restore can't take, their lines. `names`: only their names, which
 * are no secret. `restoring_id`: the snapshot whose restore stopped halfway.
 */
const DATA_FUNCTIONS = `restoring_id() { cut -d ' ' -f 1 < "$STATE_DIR/restoring"; }
setting() { (MAILCOW_DIR=$1; conf_value "$2"); }
last_settings() {
  awk -F = -v keys="$2" '
    BEGIN { count = split(keys, key, " "); for (i = 1; i <= count; i++) wanted[key[i]] = 1 }
    $1 in wanted { last[$1] = $0 }
    END { for (i = 1; i <= count; i++) if (key[i] in last) print last[key[i]] }
  ' "$1"
}
unsafe() { grep -avE "^[A-Z_]+=$2\\$" "$1" || true; }
names() { cut -d = -f 1 | tr '\\n' ' ' | sed 's/ $//'; }
run_tool() {
  cat > "$work/guard.sh" <<'GUARD'
${GUARD}
GUARD
  for note in problems done asked; do : > "$work/$note"; done
  mode=$1
  allowed=$2
  shift 2
  {
    (
      MAILCOW_BACKUP_LOCATION="$work/out" OPSCREW_WORK="$work" OPSCREW_MODE="$mode" OPSCREW_SETS="$SETS" OPSCREW_ALLOWED="$allowed" BASH_ENV="$work/guard.sh"
      export MAILCOW_BACKUP_LOCATION OPSCREW_WORK OPSCREW_MODE OPSCREW_SETS OPSCREW_ALLOWED BASH_ENV
      cd "$MAILCOW_DIR" && exec bash ./helper-scripts/backup_and_restore.sh "$mode" "$@"
    ) </dev/null 2>&1 || echo "it stopped with code $?" >> "$work/problems"
  } | grep -vE '^/?(vmail|crypt|redis|rspamd|postfix|backup_mariadb)(/|$)' > "$work/log" || true
}
tool_done() {
  why=$(head -n 1 "$work/problems")
  for set in $1; do
    [ -n "$why" ] || grep -qx "$set" "$work/done" || why="it left out the $set data"
  done
  [ -n "$why" ] || return 0
  tail -n 40 "$work/log" >> "$LOG"
  return 1
}
volume_dir() {
  place=$(docker volume inspect --format '{{.Mountpoint}}' "\${PROJECT}_$1-vol-1" 2>/dev/null) || return 1
  case "$place" in /*/_data) ;; *) return 1 ;; esac
  [ -d "$place" ] && [ ! -L "$place" ] || return 1
  printf '%s' "$place"
}
log_file() {
  install -d -m 0700 "$(dirname "$LOG")"
  touch "$LOG"
  chmod 600 "$LOG"
}`;

/**
 * `MAILCOW_BACKUP_SCRIPT`: `backup.sh <folder>`, run as root by `snapshot.sh` for the
 * snapshot's folder it is making. All of mailcow's data in one run of mailcow's own backup, plus
 * `mailcow.conf` and the user's own files, moved into the folder as the deploy user's once every
 * part is there; what a stopped run left goes at the next one.
 */
export function mailcowBackupScript(app: string, hostname: string): string {
  return buildScript(
    "mailcow.backup",
    dataParams(app, hostname, {
      USER_FILES: USER_FILES.join(" "),
      EDITED_FILES,
    }),
    `${MAILCOW_SCRIPT_FUNCTIONS}
${DATA_FUNCTIONS}
${ARCHIVE_CHECKS}
folder=\${1:-}
case "$folder" in ''|.*|*[!0-9A-Za-z.]*) fail "OpsCrew's copy of mailcow needs the snapshot's folder." ;; esac
target="$SNAPSHOTS/$folder"
[ -d "$target" ] && [ ! -L "$target" ] || fail "There is no folder $target for the copy of mailcow."
lock
is_ours && marked installed || fail "mailcow is not set up on this server yet, so there is nothing to copy. Run opscrew provision."
! marked restoring || fail "A restore of the snapshot $(restoring_id) stopped halfway, so mailcow's data is not copied. Finish that restore first."
running || fail "mailcow does not run, so its data can't be copied. Run opscrew status."
log_file
work="$APP_DIR/.mailcow-backup"
rm -rf "$work"
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
install -d -m 0700 "$work"
install -d -m 0755 "$work/out"
need=1048576
for volume in vmail crypt redis rspamd postfix mysql; do
  place=$(volume_dir "$volume") || fail "mailcow's volume $volume is not where Docker says, so OpsCrew copied nothing."
  size=$(du -sk "$place" 2>/dev/null | cut -f 1) || size=0
  need=$((need + \${size:-0}))
  # The database is copied as it is first, then packed.
  [ "$volume" != mysql ] || need=$((need + \${size:-0}))
done
free=$(df -Pk "$APP_DIR" | awk 'NR == 2 { print $4 }')
[ "$free" -gt "$need" ] ||
  fail "A copy of mailcow can take $((need / 1048576 + 1)) GiB here and $((free / 1048576)) GiB is free, so OpsCrew took none: a full disk stops the mail. Delete old snapshots or enlarge the disk."
# Its settings first: what a restore needs to read the rest.
settings="$work/settings"
install -d -m 0700 "$settings"
cat "$MAILCOW_DIR/mailcow.conf" > "$settings/mailcow.conf"
commit=$(git -C "$MAILCOW_DIR" merge-base HEAD origin/master 2>/dev/null) || commit=$(git -C "$MAILCOW_DIR" rev-parse HEAD)
release=$(git -C "$MAILCOW_DIR" describe --tags --abbrev=0 "$commit" 2>/dev/null) || release=unknown
case "$release" in ''|*[!0-9a-z-]*) release=unknown ;; esac
printf '%s\\n' "$commit" > "$settings/commit"
uname -m > "$settings/arch"
# Said now, and not only at a restore: the settings one can't take from here.
last_settings "$settings/mailcow.conf" "$DATABASE" > "$work/database"
last_settings "$settings/mailcow.conf" "$KEYS" > "$work/wanted"
left=$({ unsafe "$work/database" "$DATABASE_VALUE"; unsafe "$work/wanted" "$SAFE_VALUE"; } | names)
(
  cd "$MAILCOW_DIR"
  set -f
  git ls-files -z --others -- $USER_FILES
  git diff --name-only --diff-filter=d -z HEAD -- "$EDITED_FILES"
) > "$work/found" || fail "OpsCrew could not list the files you added to mailcow, so it copied nothing."
# Not links: mailcow's containers can't follow them, and a restore takes plain files only.
(
  cd "$MAILCOW_DIR"
  xargs -0 -r sh -c 'for file; do if [ -f "$file" ] && [ ! -L "$file" ]; then printf "%s\\0" "$file"; fi; done' _
) < "$work/found" > "$work/files" || fail "OpsCrew could not list the files you added to mailcow, so it copied nothing."
tar -C "$MAILCOW_DIR" --hard-dereference --null --no-recursion -T "$work/files" -cf "$settings/files.tar" 2>>"$LOG" ||
  fail "OpsCrew could not copy the files you added to mailcow. See $LOG."
# mailcow runs meanwhile, and a container could put a link in a folder's place after the files were
# listed, which would bring a file of the server from elsewhere into the snapshot. One that also
# puts the folder back before this check goes unseen.
plain_files "$settings/files.tar" ||
  fail "A file you added to mailcow became a link or a folder while OpsCrew copied it, so it took no snapshot. Take it again."
install -d -m 0700 "$work/new"
tar -C "$work/new" -xf "$settings/files.tar" 2>>"$LOG" ||
  fail "OpsCrew could not check its copy of the files you added to mailcow, so it took no snapshot. Check the free disk space. See $LOG."
plain_folders ||
  fail "$(stray) became a link or a file while OpsCrew copied what is in it, so it took no snapshot. Put a plain folder in its place, then take the snapshot again."
# A file that changes while it is read is mail that arrives: tar's code 1.
run_tool backup 1 all
tool_done "$SETS" || fail "mailcow's own backup failed: $why. See $LOG."
[ "$(grep -c 'completed OK!' "$work/log")" -ge 2 ] || {
  tail -n 40 "$work/log" >> "$LOG"
  fail "mailcow's own backup did not confirm the copy of its database. See $LOG."
}
made=''
for each in "$work"/out/mailcow-*/; do made=$each; done
for set in $SETS; do
  [ -s "\${made}backup_$set.tar.zst" ] || fail "mailcow's own backup has no copy of its $set data. See $LOG."
done
tar -C "$settings" -cf "$target/$SETTINGS_FILE" mailcow.conf commit arch files.tar
for set in $SETS; do mv -f "\${made}backup_$set.tar.zst" "$target/mailcow-$set.tar.zst"; done
printf ',"release":"%s","commit":"%s","hostname":"%s","maildir":"%s"' "$release" "$commit" "$HOST" \\
  "$(conf_value MAILDIR_SUB | tr -cd 'A-Za-z0-9._/-')" > "$target/mailcow-settings.meta"
[ -z "$left" ] || printf ',"leftOut":"%s"' "$left" >> "$target/mailcow-settings.meta"
for file in "$target"/mailcow-*; do
  chown deploy:deploy "$file"
  chmod 600 "$file"
done`,
  );
}

/** The step that puts the snapshots' files on the server, from what `current` says is there. */
export function mailcowSnapshotsStep(
  desired: DesiredMailcowSnapshots,
  current: Pick<MailcowFacts, "snapshots">,
): HostStep {
  const { app, hostname, script, schedule, offsiteEnv } = desired;
  const there = current.snapshots;
  const params = SnapshotsParamsSchema.parse({
    app,
    hostname,
    script,
    schedule,
    offsite:
      offsiteEnv === undefined
        ? "off"
        : there !== undefined && there.offsite === sha256Hex(offsiteEnv)
          ? "kept"
          : "new",
  });
  const done =
    there !== undefined &&
    there.backup === sha256Hex(mailcowBackupScript(app, hostname)) &&
    there.script === sha256Hex(script) &&
    there.scheduled === schedule &&
    params.offsite !== "new" &&
    (params.offsite === "kept" || there.offsite === "none");
  const parts = [
    "Installs the scripts that copy mailcow's data and settings into the app's folder, one of them root's own.",
    schedule
      ? "The deploy user's crontab starts them each hour, and they take a snapshot when the plan's schedule says so."
      : "Nothing runs on a schedule.",
    params.offsite === "off"
      ? ""
      : "The key of the off-server copy goes into a file only the deploy user can read.",
  ];
  return {
    id: "mailcow-snapshots",
    title: schedule
      ? "Set up mailcow's snapshots, on the plan's schedule and by hand"
      : "Set up mailcow's snapshots by hand",
    state: done ? "in-place" : "change",
    scope: "app",
    params,
    reason: done ? "Already set up." : parts.filter((part) => part !== "").join(" "),
  };
}

/** `plan` with the snapshots' step last, once nothing blocks the mail server itself. */
export function withMailcowSnapshots(
  plan: HostPlan,
  desired: DesiredMailcowSnapshots,
  current: Pick<MailcowFacts, "snapshots">,
): HostPlan {
  const step = mailcowSnapshotsStep(desired, current);
  const blocked = plan.findings.length > 0 && step.state === "change";
  return { ...plan, steps: [...plan.steps, blocked ? { ...step, state: "blocked" } : step] };
}

/** True in a script when the server's mailcow has the commit `$COMMIT` in its history. */
const RELEASE_FITS = `git -C "$MAILCOW_DIR" merge-base --is-ancestor "$COMMIT" HEAD 2>/dev/null`;

/** What the server's mailcow says before a restore ({@link inspectMailcowRestore}). */
export interface MailcowRestoreFacts {
  /** Its release holds the snapshot's (`same` or newer), or is older than it. */
  release: "ok" | "older";
  /** Its folder for a mailbox's mails, which a restore can't change. */
  maildir: string;
}

/** Whether a snapshot of the release `commit` fits the mailcow on the server; changes nothing. */
export async function inspectMailcowRestore(
  remote: RemoteExec,
  options: {
    app: string;
    hostname: string;
    commit: string;
    privilege: HostPrivilege;
    rootImage?: string;
  },
): Promise<MailcowRestoreFacts> {
  const { app, hostname } = NamedSchema.pick({ app: true, hostname: true }).parse({
    app: options.app,
    hostname: options.hostname,
  });
  const commit = z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .parse(options.commit);
  const result = await readAsRoot(
    remote,
    options.privilege,
    options.rootImage,
    buildScript(
      "mailcow.restore.inspect",
      dataParams(app, hostname, { COMMIT: commit }),
      `${MAILCOW_SCRIPT_FUNCTIONS}
is_ours || fail "There is no mailcow of OpsCrew's on this server."
if ${RELEASE_FITS}; then echo release=ok; else echo release=older; fi
echo "maildir=$(conf_value MAILDIR_SUB | tr -cd 'A-Za-z0-9._/-')"`,
      { tolerant: true },
    ),
    "OpsCrew could not read which mailcow the server runs.",
  );
  const release = /^release=(ok|older)$/m.exec(result.stdout)?.[1];
  if (result.exitCode !== 0 || release === undefined) {
    throw readFailure(
      result,
      "OpsCrew could not read which mailcow the server runs.",
      "Check that the server answers over SSH, then try again.",
    );
  }
  return {
    release: release === "ok" ? "ok" : "older",
    maildir: /^maildir=(.*)$/m.exec(result.stdout)?.[1]?.trim() ?? "",
  };
}

/**
 * The host plan that restores the snapshot `id` (FR-10312): the data, then the admin password and
 * the ports again, each of which asks mailcow itself. `safety`: the snapshot of what was there.
 */
export function planMailcowRestore(input: {
  app: string;
  hostname: string;
  domain: string;
  id: string;
  /** The SHA-256 of the snapshot's `about.json`, without its last line break. */
  about: string;
  safety?: string;
}): HostPlan {
  const params = RestoreParamsSchema.parse(input);
  const { app, hostname, domain, id } = params;
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings: [],
    steps: [
      {
        id: "mailcow-restore",
        title: `Replace all of mailcow's data with the snapshot ${id}: its mail, mailboxes, domains, calendars, contacts and settings`,
        state: "change",
        scope: "app",
        params,
        reason:
          "Checks the snapshot first. Then puts every port on the server itself, stops mailcow, deletes what it holds and runs mailcow's own restore.",
      },
      ...mailcowAccessSteps({ app, hostname, domain }),
    ],
  };
}

/**
 * `tool_known`: the questions in mailcow's own tool are exactly those {@link GUARD} answers, and
 * the two that a given backup folder keeps it from asking. Read before a restore changes anything.
 */
const TOOL_KNOWN = `tool_known() {
  [ "$(sed -n 's/.*read -e\\{0,1\\}p "\\([^"]*\\)".*/\\1/p' "$MAILCOW_DIR/helper-scripts/backup_and_restore.sh" | LC_ALL=C sort)" = "$(LC_ALL=C sort <<'KNOWN'
Backup location (absolute path, starting with /): 
Create it now? [y|N] 
Force a resync now? [y|N] 
Select a dataset to restore: 
Select a restore point: 
mailcow will be stopped and the currently active mailcow.conf will be modified to use the DB parameters found in \${RESTORE_LOCATION}/mailcow.conf - do you want to proceed? [Y|n] 
KNOWN
)" ]
}`;

/** A `case` pattern for the files a snapshot may put into mailcow's folder. */
const USER_FILE_PATTERN = USER_FILES.flatMap((path) => [path, `${path}/*`]).join("|");

/**
 * `plain_files <archive>`: it holds plain files only, no folder, link or device. `user_files
 * <archive>`: only files a user adds to mailcow, none outside its folder. `plain_folders`: each
 * folder of the user's files (unpacked in `$work/new`) that is in mailcow's folder already is a
 * plain folder there, reached through no link, not even one that stays inside: mailcow's containers
 * can write to some of them, and root unpacks there beside the scripts it runs. Else the first that
 * is not is in `$work/stray`, which `stray` prints.
 */
const ARCHIVE_CHECKS = `plain_files() {
  listed=$(tar -tvf "$1" 2>>"$LOG" </dev/null) || return 1
  [ -z "$(printf '%s\\n' "$listed" | grep . | grep -v '^-')" ]
}
user_files() {
  names=$(tar -tf "$1" 2>>"$LOG" </dev/null) || return 1
  while IFS= read -r name; do
    case "$name" in /*) return 1 ;; esac
    case "/$name/" in */../*) return 1 ;; esac
    case "$name" in ''|${USER_FILE_PATTERN}) ;; *) return 1 ;; esac
  done <<EOF
$names
EOF
}
plain_folders() {
  root=$(readlink -f "$MAILCOW_DIR") || return 1
  (cd "$work/new" && find . -mindepth 1 -type d -exec sh -c '
    root=$1
    shift
    for each; do
      each=\${each#./}
      [ -e "$root/$each" ] || [ -L "$root/$each" ] || continue
      real=""
      [ ! -d "$root/$each" ] || real=$(readlink -f "$root/$each") || real=""
      [ "$real" = "$root/$each" ] || { printf "%s\\n" "$each"; exit 0; }
    done' _ "$root" {} +) > "$work/stray" && [ ! -s "$work/stray" ]
}
stray() { printf '%s/%s' "$MAILCOW_DIR" "$(head -n 1 "$work/stray" | tr -d '[:cntrl:]')"; }`;

/** All that can refuse a restore before it changes anything. */
const RESTORE_CHECKS = `${MAILCOW_SCRIPT_FUNCTIONS}
${DATA_FUNCTIONS}
${TOOL_KNOWN}
${ARCHIVE_CHECKS}
lock
is_ours && marked installed || fail "mailcow is not set up on this server yet, so nothing was changed. Run opscrew provision first."
tool_known || fail "mailcow's own restore on this server asks something else than OpsCrew knows, so nothing was changed. Update OpsCrew, then run opscrew restore again."
from="$SNAPSHOTS/$ID"
[ -d "$from" ] ||
  fail "The snapshot $ID is no longer on this server, so nothing was changed. When it was a scheduled one, a newer one took its place meanwhile: opscrew snapshot list shows the others."
[ -f "$from/about.json" ] && [ "$(printf '%s' "$(cat "$from/about.json")" | sha256sum | cut -d ' ' -f 1)" = "$ABOUT" ] ||
  fail "The snapshot $ID on this server is not the one you approved, so nothing was changed. Run opscrew restore again."
for file in "$SETTINGS_FILE" $(for set in $SETS; do echo "mailcow-$set.tar.zst"; done); do
  [ -s "$from/$file" ] && [ ! -L "$from/$file" ] ||
    fail "The snapshot $ID has no $file on this server, so nothing was changed."
  grep -qE "\\"file\\":\\"$file\\",\\"size\\":$(wc -c < "$from/$file" | tr -d ' ')[,}]" "$from/about.json" ||
    fail "The file $file on this server is not as large as the snapshot $ID says, so nothing was changed."
done
log_file
work="$APP_DIR/.mailcow-restore"
rm -rf "$work"
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
install -d -m 0700 "$work"
install -d -m 0755 "$work/out" "$work/out/mailcow-snapshot"
saved="$work/settings"
install -d -m 0700 "$saved"
[ "$(tar -tf "$from/$SETTINGS_FILE" 2>>"$LOG" | tr '\\n' ' ')" = 'mailcow.conf commit arch files.tar ' ] &&
  plain_files "$from/$SETTINGS_FILE" &&
  tar -C "$saved" -xf "$from/$SETTINGS_FILE" 2>>"$LOG" ||
  fail "OpsCrew could not read the settings in the snapshot $ID, so nothing was changed. See $LOG."
plain_files "$saved/files.tar" && user_files "$saved/files.tar" ||
  fail "The snapshot $ID holds a file that is none of those a user adds to mailcow, so nothing was changed."
install -d -m 0700 "$work/new"
tar -C "$work/new" -xf "$saved/files.tar" 2>>"$LOG" ||
  fail "OpsCrew could not unpack the files you added to mailcow from the snapshot $ID, so nothing was changed. Check the free disk space. See $LOG."
plain_folders ||
  fail "The snapshot $ID has files for $(stray), which is not a plain folder on this server but a link or a file, so nothing was changed. Put a plain folder in its place, then run opscrew restore again."
# Of a file with a NUL byte grep may print nothing, which would hide what it holds.
[ "$(tr -d '\\000' < "$saved/mailcow.conf" | wc -c)" -eq "$(wc -c < "$saved/mailcow.conf")" ] ||
  fail "The settings in the snapshot $ID hold a NUL byte, which mailcow never writes, so nothing was changed."
last_settings "$saved/mailcow.conf" "$DATABASE" > "$saved/database"
bad=$(unsafe "$saved/database" "$DATABASE_VALUE" | head -n 1 | names)
[ -z "$bad" ] ||
  fail "The setting $bad in the snapshot $ID holds something that could run as a command, and mailcow's own restore needs it, so nothing was changed."
# Of the others the server keeps its own, unless the two are the same.
last_settings "$saved/mailcow.conf" "$KEYS" > "$saved/wanted"
grep -aE "^[A-Z_]+=$SAFE_VALUE\\$" "$saved/wanted" > "$saved/kept" || true
unsafe "$saved/wanted" "$SAFE_VALUE" > "$saved/unsafe"
left=$({ grep -avxFf "$MAILCOW_DIR/mailcow.conf" "$saved/unsafe" || true; } | names)
[ "$(setting "$saved" MAILCOW_HOSTNAME)" = "$HOST" ] ||
  fail "The snapshot $ID is of another mail server than $HOST, so nothing was changed."
[ "$(setting "$saved" MAILDIR_SUB)" = "$(conf_value MAILDIR_SUB)" ] ||
  fail "The snapshot $ID keeps mails in another folder (MAILDIR_SUB) than this mailcow, so nothing was changed. Set the same MAILDIR_SUB in $MAILCOW_DIR/mailcow.conf."
COMMIT=$(cat "$saved/commit")
case "$COMMIT" in ''|*[!0-9a-f]*) fail "The snapshot $ID does not say which mailcow it is of, so nothing was changed." ;; esac
${RELEASE_FITS} ||
  fail "This server's mailcow is older than the one the snapshot $ID is of, so nothing was changed. Update mailcow here first (./update.sh in $MAILCOW_DIR, as root)."
# The rspamd data of another processor doesn't work here: mailcow leaves it out, and so do we.
arch=$(cat "$saved/arch")
case "$arch" in
  x86_64|aarch64) ;;
  *) fail "The snapshot $ID does not say which processor it is of, so nothing was changed." ;;
esac
sets=$SETS
volumes='vmail vmail-index crypt redis postfix rspamd'
if [ "$arch" != "$(uname -m)" ]; then
  sets='vmail crypt redis postfix mariadb'
  volumes='vmail vmail-index crypt redis postfix'
fi
image=$(sed -n 's/^DEBIAN_DOCKER_IMAGE="\\([A-Za-z0-9./:_@-]*\\)"$/\\1/p' "$MAILCOW_DIR/helper-scripts/backup_and_restore.sh")
[ -n "$image" ] || fail "mailcow's own restore is not as OpsCrew knows it, so nothing was changed."
# Each file is unpacked once to nowhere: whether it is whole, and how much it takes.
sizes=$(docker run --rm --network none -v "$from:/snapshot:ro" --entrypoint= "$image" \\
  sh -c 'exec 3>&1; for file in /snapshot/mailcow-*.tar.zst; do { zstd -dcq "$file" || echo damaged >&3; } | wc -c; done' 2>>"$LOG" </dev/null) ||
  sizes=damaged
case "$sizes" in ''|*[!0-9[:space:]]*) fail "The snapshot $ID is damaged or could not be checked, so nothing was changed. See $LOG." ;; esac
# A mail takes a little more on the disk than in the archive, and mailcow needs room to work.
need=$(printf '%s\\n' "$sizes" | awk '{ bytes += $1 } END { printf "%.0f", bytes / 1024 * 1.05 + 1048576 }')
emptied=0
for volume in $volumes mysql; do
  place=$(volume_dir "$volume") || fail "mailcow's volume $volume is not where Docker says, so nothing was changed."
  # The search index is built again, so its room isn't free for long.
  [ "$volume" != vmail-index ] || continue
  size=$(du -sk "$place" 2>/dev/null | cut -f 1) || size=0
  emptied=$((emptied + \${size:-0}))
done
free=$(df -Pk "$place" | awk 'NR == 2 { print $4 }')
[ "$((free + emptied))" -gt "$need" ] ||
  fail "The snapshot $ID needs $((need / 1048576 + 1)) GiB on this server, and with what it replaces gone $(((free + emptied) / 1048576)) GiB is free, so nothing was changed. Delete old snapshots (opscrew snapshot delete) or enlarge the disk."
folder="$work/out/mailcow-snapshot"
for set in $SETS; do
  ln "$from/mailcow-$set.tar.zst" "$folder/backup_$set.tar.zst" 2>/dev/null ||
    cp "$from/mailcow-$set.tar.zst" "$folder/backup_$set.tar.zst" ||
    fail "OpsCrew could not prepare the snapshot $ID. Check the free disk space. Nothing was changed."
done
: > "$folder/.$arch"
# mailcow's own restore runs this file, for the database's settings alone, and writes them on.
(umask 077 && sed -E "s/^([A-Z_]+)=['\\"]?([^'\\" ]*)['\\"]?( .*)?\\$/\\1=\\2/" "$saved/database" > "$folder/mailcow.conf") &&
  [ -s "$folder/mailcow.conf" ] ||
  fail "The snapshot $ID does not say how to open its database, so nothing was changed."`;

/** After {@link RESTORE_CHECKS}: every port on the server itself first, and mailcow stopped. */
const RESTORE_CHANGES = `
cat "$MAILCOW_DIR/mailcow.conf" > "$work/mailcow.conf"
secured=no
! marked secured || secured=yes
rm -f "$STATE_DIR/secured"
set_conf closed
compose down --remove-orphans ||
  fail "OpsCrew could not stop mailcow, so its mail was not changed. Its settings keep its ports on the server itself from its next start on. See $LOG."
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")" ] ||
  fail "Containers of mailcow still run, so its mail was not changed. See $LOG."
# Asked again now that no container of mailcow can change its folders any more.
if ! plain_folders; then
  why="$(stray) became a link or a file while mailcow stopped"
  ! marked restoring ||
    fail "$why, so OpsCrew restored nothing. The restore that stopped halfway before is still not finished, and mailcow is stopped. Put a plain folder in its place, then run opscrew restore again."
  next=$(mktemp "$MAILCOW_DIR/.mailcow.conf.XXXXXX") && cat "$work/mailcow.conf" > "$next" && chmod 600 "$next" && mv -f "$next" "$MAILCOW_DIR/mailcow.conf" ||
    fail "$why, so its mail was not changed. OpsCrew could not write mailcow's settings back, so mailcow is stopped. Check the free disk space, then run opscrew provision."
  [ "$secured" = no ] || mark secured
  compose up -d --remove-orphans ||
    fail "$why, so its mail was not changed, but mailcow did not start again. See $LOG, then run opscrew provision."
  fail "$why, so nothing was changed, and mailcow runs again. Put a plain folder in its place, then run opscrew restore again."
fi
mark restoring "$ID \${SAFETY:-none}"
halt() {
  set_conf closed
  ports_closed || compose down || true
  fail "$1 The restore is not finished, and mailcow's ports are only on the server itself."
}
rm -f "$MAILCOW_DIR/docker-compose.override.yml.restored" "$STATE_DIR/left-out"
tar -C "$MAILCOW_DIR" -xf "$saved/files.tar" 2>>"$LOG" ||
  halt "OpsCrew could not put back the files you added to mailcow. See $LOG."
next=$(mktemp "$MAILCOW_DIR/.mailcow.conf.XXXXXX")
awk -F = -v keys="$KEYS" '
  BEGIN { count = split(keys, key, " "); for (i = 1; i <= count; i++) wanted[key[i]] = 1 }
  FILENAME == ARGV[1] { if ($1 in wanted) saved[$1] = $0; next }
  $1 in saved { if (!($1 in done)) print saved[$1]; done[$1] = 1; next }
  { print }
  END { for (i = 1; i <= count; i++) if ((key[i] in saved) && !(key[i] in done)) print saved[key[i]] }
' "$saved/kept" "$MAILCOW_DIR/mailcow.conf" > "$next" && chmod 600 "$next" && mv -f "$next" "$MAILCOW_DIR/mailcow.conf" ||
  halt "OpsCrew could not write mailcow's settings. Check the free disk space."
[ -z "$left" ] || mark left-out "$left"
set_conf closed
# Where Docker will publish the ports is known before anything starts.
made=yes
compose create || made=no
if [ "$made" = yes ] && ! ports_closed && [ -f "$MAILCOW_DIR/docker-compose.override.yml" ]; then
  mv -f "$MAILCOW_DIR/docker-compose.override.yml" "$MAILCOW_DIR/docker-compose.override.yml.restored"
  compose down --remove-orphans && compose create || made=no
fi
[ "$made" = yes ] || halt "Docker could not make mailcow's containers with the snapshot's settings. See $LOG."
if ! ports_closed; then
  compose down || true
  halt "Docker would publish a port of mailcow to the internet, so OpsCrew did not start it. See $LOG."
fi
for volume in $volumes; do
  place=$(volume_dir "$volume") && find "$place" -mindepth 1 -xdev -delete 2>>"$LOG" ||
    halt "OpsCrew could not empty mailcow's volume $volume. See $LOG."
done
run_tool restore 0
tool_done "$sets" || halt "mailcow's own restore failed: $why. See $LOG."
[ "$(sort -u "$work/asked" | grep -c .)" = 4 ] || halt "mailcow's own restore did not ask what OpsCrew expects. See $LOG."
[ "$(conf_value DBPASS)" = "$(setting "$folder" DBPASS)" ] || halt "mailcow's own restore did not take the database's password over. See $LOG."
# All of it starts anew on the restored data.
set_conf closed
compose down --remove-orphans || halt "OpsCrew could not start mailcow again on the restored data. See $LOG."
started=yes
compose up -d --remove-orphans || started=no
if ! ports_closed; then
  compose down || true
  halt "Docker published a port of mailcow to the internet, so OpsCrew stopped mailcow. See $LOG."
fi
[ "$started" = yes ] || halt "mailcow's containers did not start on the restored data. See $LOG."
wait_ready || halt "mailcow did not answer in time on the restored data. See $LOG."
rm -f "$STATE_DIR/restoring"`;

const SNAPSHOTS_CHECK = `sum_of() { if [ -f "$1" ] && [ ! -L "$1" ]; then sha256sum < "$1" | cut -d ' ' -f 1; else echo none; fi; }
read_tab() {
  tab=''
  command -v crontab >/dev/null 2>&1 || return 0
  if tab=$(crontab -u deploy -l 2>&1); then return 0; fi
  case "$tab" in "no crontab for "*) tab=''; return 0 ;; esac
  return 1
}
scheduled() {
  lines=$(printf '%s\\n' "$tab" | grep -cE "$CRON_RE") || true
  if [ "$SCHEDULE" = true ]; then
    [ "$lines" = 1 ] && printf '%s\\n' "$tab" | grep -qxF "$CRON_LINE"
  else
    [ "$lines" = 0 ]
  fi
}
files_there() {
  [ "$(sum_of "$BACKUP_SCRIPT")" = "$BACKUP_SUM" ] && [ "$(sum_of "$APP_DIR/snapshot.sh")" = "$SCRIPT_SUM" ] || return 1
  if [ "$OFFSITE" = off ]; then [ ! -e "$APP_DIR/offsite.env" ]; else [ -s "$APP_DIR/offsite.env" ]; fi
}`;

const SNAPSHOTS_APPLY = `${MAILCOW_SCRIPT_FUNCTIONS}
${APT_FUNCTIONS}
${SNAPSHOTS_CHECK}
env=''
if [ "$OFFSITE" = new ]; then
  IFS= read -r env || env=''
  [ -n "$env" ] || fail "OpsCrew sent no key for the off-server copy, so it changed nothing."
fi
IFS= read -r backup || backup=''
IFS= read -r script || script=''
lock
is_ours || fail "mailcow is not set up on this server yet, so its snapshots are not either."
put() {
  if [ -L "$1" ] || [ -d "$1" ]; then fail "$1 is not a plain file; OpsCrew does not replace it."; fi
  base64 -d | write_file "$1" "$2" "$3"
}
install -d -m 0755 -o deploy -g deploy "$APP_DIR"
printf '%s' "$backup" | put "$BACKUP_SCRIPT" 700 root:root
printf '%s' "$script" | put "$APP_DIR/snapshot.sh" 644 deploy:deploy
case "$OFFSITE" in
  new) printf '%s' "$env" | put "$APP_DIR/offsite.env" 600 deploy:deploy ;;
  off) rm -f "$APP_DIR/offsite.env" ;;
esac
env=''
read_tab || fail "OpsCrew could not read the deploy user's crontab, so it changed no schedule."
if ! scheduled; then
  rest=$(printf '%s\\n' "$tab" | grep -vE "$CRON_RE") || rest=''
  {
    if [ -n "$rest" ]; then printf '%s\\n' "$rest"; fi
    if [ "$SCHEDULE" = true ]; then printf '%s\\n' "$CRON_LINE"; fi
  } | crontab -u deploy - || fail "OpsCrew could not write the deploy user's crontab."
fi`;

const CRON_INSTALL = `${APT_FUNCTIONS}
if ! command -v crontab >/dev/null 2>&1; then
  apt_get update
  apt_get install --no-install-recommends cron || fail "cron could not be installed, which starts the scheduled snapshots."
  systemctl enable --now cron.service >/dev/null 2>&1 || fail "OpsCrew could not start cron (systemctl enable --now cron.service)."
fi`;

const line64 = (text: string) => `${Buffer.from(text, "utf8").toString("base64")}\n`;

/**
 * Everything `mailcow-restore` checks before it changes anything, alone: the snapshot whole on the
 * server, its settings and files, mailcow's release and the disk. Asked before what is there now
 * is copied, so a snapshot the server refuses doesn't leave a full copy behind at each try. The
 * step checks it all again: the copy takes room too.
 * @throws OpsCrewError `COMMAND_FAILED` with what the restore would say.
 */
export async function checkMailcowRestore(
  remote: RemoteExec,
  options: {
    app: string;
    hostname: string;
    id: string;
    about: string;
    privilege: HostPrivilege;
    rootImage?: string;
  },
): Promise<void> {
  const { app, hostname, id, about } = RestoreParamsSchema.omit({ domain: true }).parse({
    app: options.app,
    hostname: options.hostname,
    id: options.id,
    about: options.about,
  });
  const failed = `OpsCrew could not check the snapshot ${id} on the server, so nothing was changed.`;
  const hint = "Fix what it names, then run the command again.";
  const call = rootCall(
    options.privilege,
    buildScript(
      "mailcow.restore.try",
      dataParams(app, hostname, { ID: id, ABOUT: about }),
      RESTORE_CHECKS,
    ),
    undefined,
    options.rootImage,
  );
  let result: CommandResult;
  try {
    result = await remote.run(call.command, callOptions(call, DATA_TIMEOUT_MS));
  } catch (error) {
    throw new OpsCrewError("COMMAND_FAILED", failed, {
      hint: "Check that the server is reachable over SSH, then run the command again.",
      cause: error,
    });
  }
  if (result.exitCode !== 0) throw readFailure(result, failed, hint);
}

/** The fixed scripts of `mailcow-snapshots` and `mailcow-restore`. They always run as root. */
export function mailcowDataStepScripts(step: HostStep): StepScripts {
  if (step.id === "mailcow-snapshots") {
    const parsed = SnapshotsParamsSchema.safeParse(step.params);
    if (!parsed.success) throw invalidStep(step.id);
    const { app, hostname, script, schedule, offsite } = parsed.data;
    const backup = mailcowBackupScript(app, hostname);
    const params = dataParams(app, hostname, {
      BACKUP_SCRIPT: MAILCOW_BACKUP_SCRIPT,
      BACKUP_SUM: sha256Hex(backup),
      SCRIPT_SUM: sha256Hex(script),
      SCHEDULE: schedule,
      OFFSITE: offsite,
      CRON_LINE: mailcowSnapshotCron(app),
      CRON_RE: `${snapshotScheduleTag(app)}$`,
    });
    const there = "read_tab && scheduled && files_there";
    return {
      check: buildScript(
        "mailcow.snapshots.check",
        params,
        `${SNAPSHOTS_CHECK}
if [ "$OFFSITE" != new ] && ${there}; then echo state=in-place; else echo state=change; fi`,
      ),
      ...(schedule ? { preApply: buildScript("mailcow.snapshots.cron", {}, CRON_INSTALL) } : {}),
      apply: buildScript("mailcow.snapshots.apply", params, SNAPSHOTS_APPLY),
      verify: buildScript(
        "mailcow.snapshots.verify",
        params,
        `${SNAPSHOTS_CHECK}
${there}`,
      ),
      ...(offsite === "new"
        ? { secrets: { names: ["mailcowOffsiteEnv"] as const, required: true } }
        : {}),
      payload: line64(backup) + line64(script),
      doing: "setting up mailcow's snapshots",
      timeoutMs: 10 * MINUTE,
    };
  }
  const parsed = RestoreParamsSchema.safeParse(step.params);
  if (step.id !== "mailcow-restore" || !parsed.success) throw invalidStep(step.id);
  const { app, hostname, id, about, safety } = parsed.data;
  const params = dataParams(app, hostname, {
    ID: id,
    ABOUT: about,
    SAFETY: safety ?? "",
  });
  return {
    // Asked for by hand each time: whatever is there is replaced.
    check: buildScript("mailcow.restore.check", params, "echo state=change"),
    apply: buildScript("mailcow.restore.apply", params, `${RESTORE_CHECKS}${RESTORE_CHANGES}`),
    verify: buildScript(
      "mailcow.restore.verify",
      params,
      `${MAILCOW_SCRIPT_FUNCTIONS}
is_ours && ! marked restoring && running || fail "mailcow does not run on the restored data." 5
ports_closed || fail "a port of mailcow is open before its admin password was checked." 5`,
    ),
    doing: "restoring mailcow",
    timeoutMs: DATA_TIMEOUT_MS,
  };
}
