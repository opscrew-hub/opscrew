// OpsCrew's scheduled check. GitHub Actions runs it from .github/workflows/opscrew-check.yml.
//
// It checks what opscrew/check/check.json (next to this file) lists, which OpsCrew generates from
// your plans:
// - each hostname's health path over HTTPS, trying again before it counts a failure;
// - how many days each hostname's certificate has left;
// - each server's disk: over SSH with a key the server lets run only OpsCrew's fixed read-only
//   command (CHECK_COMMAND below), or on the server's own runner (`node check.mjs --only
//   disk:<server id>`);
// - with scheduled snapshots on, whether the last one of each app on each server with its data
//   failed, or its copy off the server did, which the same command reads with the disk;
// - with a PostgreSQL standby, whether it is connected to its primary and can still catch up;
// - in a Kubernetes cluster, whether the app's pods are ready and its scheduled jobs' last runs
//   succeeded, which OpsCrew's CLI reads in a job of its own (`--only pods:<app>/<env>`);
// - with the credentials' ages on, each credential the committed rotation record
//   (opscrew/credentials.yaml, names and dates only) dates more than the plan's age ago.
//
// A failing check opens a GitHub issue labelled opscrew-check, one per check, and closes it when
// the check passes again. With a webhook set (Slack, Discord or ntfy), the same text is posted
// there when an issue opens or closes. That text holds only fixed sentences, names, hostnames,
// status codes, error codes, days, disk figures and snapshot ids and times: never what a server
// answered or a snapshot's log said, never an address and never a secret.
//
// It needs Node.js 20 or later and nothing else. OpsCrew writes the same file into every
// repository, and `opscrew provision` replaces it.

import { execFile } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { pathToFileURL } from "node:url";

/** The label of every issue the check opens. */
const LABEL = "opscrew-check";

/** The hidden marker that ties an issue to its check's key. */
const MARKER = /<!-- opscrew-check:(\S+) -->/;

/** The key of the warning about GitHub's 60-day rule. */
const INACTIVITY_KEY = "inactivity";

/** GitHub turns scheduled workflows off in a public repository after 60 days without activity. */
const GITHUB_INACTIVITY_DAYS = 60;

/** The check warns from this many days without a commit on. */
const INACTIVITY_WARN_DAYS = 50;

const DAY_MS = 86_400_000;

/** The most each webhook takes: Slack's and Discord's in characters, ntfy's in bytes. */
const WEBHOOK_LIMITS = { slack: 4000, discord: 2000, ntfy: 4096 };

const SEE_MORE =
  "To see more, run `npx opscrew status` and `npx opscrew logs` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod.";

const PAUSE_REASONS = {
  retarget:
    "OpsCrew is moving this app to another server (`opscrew retarget`), and the check skips it until the move is finished.",
  destroyed: "This environment was destroyed (`opscrew destroy`), and the check skips it.",
};

/** In {@link CONTROLLER_READ}: the newest open alert, where each controller's newest line counts. */
const NEWEST_ALERT =
  "{last[c]=t s c s act; seq[c]=NR} else {delete last[c]; delete seq[c]}}} END {best=0; out=z; for (c in last) if (seq[c]>best) {best=seq[c]; out=last[c]} if (out!=z) print out}";

/**
 * The same for {@link STANDBY_CHECK_COMMAND}: of the alerts that are open, always the same one, so two
 * that last, each said again every hour, never take turns on the issue. First a crash loop, then the
 * servers on demand, which cost money, then the scaling; of one controller `refused-state` first.
 * - A line that is no alert closes all of its controller's alerts.
 * - Of a crash loop only the newest counts, and `recipe-changed` ends what its controller said before.
 * - Another alert is over when its controller said something else an hour and a half after it.
 */
const LASTING_ALERT =
  "{split(t,p,/[^0-9]/); y=p[1]; m=p[2]-3; if (m<0) {m+=12; y--} n=1440*(365*y+int(y/4)-int(y/100)+int(y/400)+int((153*m+2)/5)+p[3])+60*p[4]+p[5]; if (c ~ /^crash/ || (act s was[c]) ~ /^recipe| recipe/) from[c]=NR; was[c]=act; newest[c]=n; k=c s act; at[k]=n; seq[k]=NR; last[k]=t} else {from[c]=NR+1; was[c]=z}}} END {out=z; for (k in last) {split(k,q,s); c=q[1]; n=newest[c]-at[k]; if (seq[k]<from[c] || n>=90 || n<=-90) continue; r=(c ~ /^crash/ ? 1 : c ~ /^pool/ ? 2 : 3) (q[2] ~ /^refused-state/ ? 1 : q[2] ~ /^refused-budget/ ? 2 : 3) s k; if (out==z || r<best) {best=r; out=last[k] s k}} if (out!=z) print out}";

/**
 * Bounded, double-quote-free POSIX awk read of each app's latest unresolved alerting line from
 * `.controllers/actions.log` (ADR 0042 D9). Uses only strict POSIX awk constructs compatible with
 * Debian/Ubuntu mawk as well as gawk.
 */
const CONTROLLER_READ = `echo scheduled $a controller $(test -f $d.controllers/actions.log && tail -n 200 $d.controllers/actions.log 2>/dev/null | awk -v s=' ' -v Z=Z '{gsub(/\\\\\\042/,z); t=z; c=z; act=z; al=0; if (match($0, /[{,][ \\t]*\\042time\\042[ \\t]*:[ \\t]*\\042[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9](\\.[0-9]+)?Z\\042/)) {t=substr($0,RSTART,RLENGTH); sub(/^.*\\042time\\042[ \\t]*:[ \\t]*\\042/,z,t); sub(/(\\.[0-9]+)?Z\\042$/,z,t); t=t Z} if (match($0, /[{,][ \\t]*\\042controller\\042[ \\t]*:[ \\t]*\\042(crash-loop|autoscale)\\042/)) {c=substr($0,RSTART,RLENGTH); sub(/^.*\\042controller\\042[ \\t]*:[ \\t]*\\042/,z,c); sub(/\\042$/,z,c)} if (match($0, /[{,][ \\t]*\\042action\\042[ \\t]*:[ \\t]*\\042[a-z][a-z0-9-]*\\042/)) {act=substr($0,RSTART,RLENGTH); sub(/^.*\\042action\\042[ \\t]*:[ \\t]*\\042/,z,act); sub(/\\042$/,z,act)} if ($0 ~ /[{,][ \\t]*\\042alertOwner\\042[ \\t]*:[ \\t]*true([ \\t]*[,}])/) al=1; if (t!=z && c!=z && act!=z) {if (al || act ~ /^(rollback-once|stop-schema-unknown|stop-invalid-target|disarmed|already-rolled-back|recipe-changed|refused-state|refused-budget)$/) ${NEWEST_ALERT}');`;

/**
 * Bounded, double-quote-free POSIX awk read of each app's `.stopped` marker (feature 079, T7911).
 */
const STOPPED_READ =
  "echo scheduled $a stopped $(test -f $d.stopped && dd if=$d.stopped bs=4096 count=1 2>/dev/null | awk '{b=b $0} END {if (b ~ /^[ \\t\\r\\n]*\\{/ && b ~ /\\}[ \\t\\r\\n]*$/ && b ~ /[{,][ \\t]*\\042runId\\042[ \\t]*:[ \\t]*\\042[A-Za-z0-9][A-Za-z0-9-]*\\042([ \\t]*[,}])/ && match(b, /[{,][ \\t]*\\042stoppedAt\\042[ \\t]*:[ \\t]*\\042[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z\\042/)) {t=substr(b,RSTART,RLENGTH); sub(/^.*\\042stoppedAt\\042[ \\t]*:[ \\t]*\\042/,z,t); sub(/\\042$/,z,t); print t}}');";

/**
 * The same for {@link STANDBY_CHECK_COMMAND}: a promotion's marker is no stop, as the app runs on
 * under it. One left half way would silence the check otherwise.
 */
const LONG_STOPPED_READ = STOPPED_READ.replace(
  "&& match(b, ",
  "&& b !~ /[{,][ \\t]*\\042runId\\042[ \\t]*:[ \\t]*\\042promotion-/ && match(b, ",
);

/**
 * Double-quote-free read of an encrypted app's lock state from `/run/opscrew/unlocked/<app>`
 * (feature 081, ADR 0044 D2). Emits nothing for apps without `.crypt/`.
 */
const CRYPT_READ =
  "if test -d $d.crypt; then if test -f /run/opscrew/unlocked/$a; then echo scheduled $a crypt unlocked $(stat -c %Y /run/opscrew/unlocked/$a 2>/dev/null || echo 0); else echo scheduled $a crypt locked; echo scheduled $a crypt boot $(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0); fi; fi;";

/**
 * What each server runs for the check: the check key's forced command there (a copy of
 * `CHECK_KEY_COMMAND` in OpsCrew's `@opscrew/connector-ssh-host`), which the server's own runner
 * runs here. It only reads. It prints `df -P -B1 /`, then the line `scheduled` (which an older
 * OpsCrew's key, which ran only `df`, never prints), then, for each app folder with a scheduled
 * snapshot's log, lines that start with `scheduled <app> `: `at <Unix seconds>` (when the log was
 * last written), `id <id>` (its last scheduled snapshot id line, if any), `after <n>` (how many
 * non-empty lines follow it, all of them without one: {@link scheduledLog}) and `running` (a
 * snapshot is being taken: a `.partial` folder while the app's start lock is held). Nothing else
 * of the log. Then `scheduled <app> drill`, with the end and result of the last scheduled restore
 * drill that ran (not one that was skipped) from `.snapshots/drills.log`, if any: nothing else of
 * that log either. Then, while the app has scheduled restore drills (`.drill-recipe/schedule`) and
 * a scheduled snapshot, `scheduled <app> since <Unix seconds>`: the later of the times of the
 * schedule's file (the drills step writes it when it installs or changes the schedule) and of the
 * oldest scheduled snapshot's folder, from when its drills had a snapshot to restore. Finally,
 * `scheduled <app> controller`, with the latest unresolved controller alert from
 * `.controllers/actions.log` (time, controller and action only), if any.
 */
export const CHECK_COMMAND = [
  "export LC_ALL=C; df -P -B1 / && (test -d /srv/storage && df -P -B1 /srv/storage | tail -n 1 || true) && echo scheduled &&",
  "for d in /srv/apps/*/; do",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "a=${d%/}; a=${a##*/};",
  "case $a in *[!a-z0-9-]*) continue;; esac;",
  "l=$d.snapshots/scheduled.log;",
  [
    "if test -f $l; then if grep -qxF 'skipped: the app is stopped' $l && test $(grep -c '[^[:space:]]' $l) -eq 1; then echo scheduled $a skipped; else",
    "echo scheduled $a at $(stat -c %Y $l);",
    "m=$(grep -anE '^[0-9]{8}T[0-9]{6}Z$' $l | tail -n 1);",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
    "test -z $m || echo scheduled $a id ${m#*:};",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
    "echo scheduled $a after $(tail -n +$((${m%%:*}+1)) $l | grep -c '[^[:space:]]');",
    "for p in $d.snapshots/*.partial; do",
    "if test -d $p; then flock -n $d.start.lock true || echo scheduled $a running; fi;",
    "break;",
    "done;",
    "fi;",
    "echo scheduled $a drill $(grep -aE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z scheduled (healthy|unhealthy|not-restored|failed) ' $d.snapshots/drills.log 2>/dev/null | tail -n 1 | cut -d ' ' -f 1,3);",
    "s=$(stat -c %Y $d.drill-recipe/schedule 2>/dev/null) && o=$(ls $d.snapshots 2>/dev/null | grep -xE '[0-9]{8}T[0-9]{6}Z' | head -n 1) && test x$o != x && t=$(stat -c %Y $d.snapshots/$o) && echo scheduled $a since $((s>t?s:t)) || true;",
    "fi;",
  ].join(" "),
  CONTROLLER_READ,
  STOPPED_READ,
  CRYPT_READ,
  "done",
].join(" ");

/**
 * What an app with a scaling controller adds before the loop's end: a copy of `RUNS_READ` in
 * OpsCrew's `@opscrew/connector-ssh-host`. `scheduled <app> runs <the server's clock> <seconds since
 * it started>`, then for each controller `scheduled <app> run <controller> <when it last ran> <result>
 * <since>`.
 */
const RUNS_READ =
  "echo scheduled $a runs $(date +%s) $(cut -d. -f1 /proc/uptime 2>/dev/null); for c in crash-loop autoscale pool; do sed -nE '1s/^([0-9]{1,12} [a-z][a-z-]{0,31} [0-9]{1,12})$/scheduled '$a' run '$c' \\1/p' $d.controllers/$c.run 2>/dev/null || true; done;";

/**
 * What an app with a PostgreSQL standby adds before the loop's end: a copy of `STANDBY_READ` in
 * OpsCrew's `@opscrew/connector-ssh-host`. For each such database, `scheduled <app> standby <db>`,
 * then `connected <standby>`, `slot <slot> <wal_status>` and, when all of it was read, `read`. The
 * databases of a server have 30 seconds together, so that the disk's figures arrive in time.
 */
const STANDBY_READ = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "for f in ${d}services/*/pg_hba.conf; do",
  "test -f $f || continue;",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "s=${f%/*}; s=${s##*/};",
  "case $s in -*|*[!a-z0-9-]*) continue;; esac;",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion.
  "e=${e:-$(($(date +%s)+30))}; n=$((e-$(date +%s))); test $n -gt 0 || continue; test $n -lt 20 || n=20;",
  "timeout -s KILL $n docker compose -p $a exec -T -e PGOPTIONS='-c search_path=pg_catalog -c role=none -c statement_timeout=5000 -c default_transaction_read_only=on' $s",
  "psql -X -q -At -v ON_ERROR_STOP=1 -U app -d app",
  "-c 'SELECT 1, application_name, state FROM pg_stat_replication'",
  "-c 'SELECT 2, slot_name, wal_status FROM pg_replication_slots'",
  "-c 'SELECT 3, pg_is_in_recovery(), 0'",
  "</dev/null 2>/dev/null | sed -nE",
  "'s/^1\\|([a-z][a-z0-9-]*)\\|([a-z]+)$/scheduled '$a' standby '$s' connected \\1/p;",
  "s/^2\\|([a-z0-9_]+)\\|([a-z]*)$/scheduled '$a' standby '$s' slot \\1 \\2/p;",
  "s/^3\\|f\\|0$/scheduled '$a' standby '$s' read/p';",
  "done;",
].join(" ");

/** {@link CHECK_COMMAND} on a server of an app with a PostgreSQL standby or a scaling controller. */
export const STANDBY_CHECK_COMMAND = `${CHECK_COMMAND.slice(0, -"done".length)
  .replace("(crash-loop|autoscale)", "(crash-loop|autoscale|pool)")
  .replace(NEWEST_ALERT, LASTING_ALERT)
  .replace(STOPPED_READ, () => LONG_STOPPED_READ)}${RUNS_READ} ${STANDBY_READ} done`;

/**
 * What is wrong with a PostgreSQL standby, as its primary tells it (`stopped`: none is connected;
 * else the slot's `wal_status`), in the words `opscrew advise` uses too. Without a closing full stop.
 */
export const STANDBY_ALERTS = {
  stopped: {
    title: "is not connected to its primary",
    what: "No standby is connected to the primary, so the changes made now are on one server only: if that server is lost, they are lost with it",
  },
  unreserved: {
    title: "is falling too far behind",
    what: "The standby is so far behind that the primary keeps more changes for it than the replica's limit (`maxSlotWalKeepGb`) and may soon drop changes it still needs. Then the standby can no longer catch up",
  },
  lost: {
    title: "must be copied again",
    what: "The primary no longer keeps the changes the standby needs, so the standby can no longer catch up and must be copied again. The primary itself keeps running",
  },
};

export const STANDBY_HINT =
  "To see its state, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. Check that the standby's server is on and that its database runs: a standby that connects again catches up by itself. One that must be copied again needs `npx opscrew db replica rebuild`.";

/** The answer's line on the latest unresolved controller alert: time, controller and action. */
const CONTROLLER_LINE =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) (crash-loop|autoscale|pool) ([a-z][a-z0-9-]{0,39})$/;

/** Fixed sentences for each controller alert action (ADR 0042 D9). */
export const CONTROLLER_ALERTS = {
  "rollback-once": {
    title: "rolled back after a crash loop",
    what: "rolled the app back once to the previous release after a crash loop and paused automatic deploys.",
  },
  "stop-schema-unknown": {
    title: "stopped rollback (unknown schema compatibility)",
    what: "stopped without rolling back because schema compatibility with the previous release could not be established.",
  },
  "stop-invalid-target": {
    title: "stopped rollback (invalid rollback target)",
    what: "stopped without rolling back because the recorded previous release digest was missing or invalid.",
  },
  disarmed: {
    title: "saw a new crash loop while disarmed",
    what: "detected a new crash loop while disarmed after an earlier automatic rollback, so it took no further action.",
  },
  "already-rolled-back": {
    title: "stopped rollback (release already rolled back once)",
    what: "stopped without rolling back again because this release has already been automatically rolled back once.",
  },
  "recipe-changed": {
    title: "refused to run (recipe hash changed)",
    what: "refused to run because its installed recipe file no longer matches the approved SHA-256 hash.",
  },
  "refused-state": {
    title: "refused to act (unreachable copy or invalid state)",
    what: "refused to act because a copy could not be reached or the observed state was invalid.",
  },
  "refused-budget": {
    title: "refused to scale out (monthly budget cap)",
    what: "refused to scale out while a trigger stayed hot because adding a copy would exceed the monthly budget cap.",
  },
  "rollback-failed": {
    title: "couldn't finish its rollback",
    what: "started to roll the app back after a crash loop and couldn't finish. It won't try again, deploys stay paused, and the app may be down or missing a server. `npx opscrew status` shows where it stopped; `npx opscrew rollback --env <env>` puts the app on an earlier release now, also while deploys are paused.",
  },
};

export const CONTROLLER_HINT =
  "To see the controller state and recent actions, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. After an automatic rollback, push a fix and run `npx opscrew rollback --env <env> --resume` to resume deploys and re-arm the controller. Each action stays on the server, in .controllers/actions.log in the app's folder.";

/** The same for `pool`, the program that makes and deletes the servers on demand (feature 100). */
const POOL_ALERTS = {
  "refused-state": {
    title: "has a server on demand that needs a look",
    what: "couldn't make, check or delete a server on demand for 10 minutes. A server it made costs money until it is deleted.",
  },
  "refused-budget": {
    title: "refused to make a server on demand (its price)",
    what: "made no server on demand, because its price is above the one you approved, is in another currency or can't be read.",
  },
};

const POOL_HINT =
  "To see which server it is about and why, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. Each action stays on the server, in .controllers/actions.log in the app's folder.";

/** A controller runs every minute or oftener: one that last ran longer ago than this doesn't run. */
export const CONTROLLER_STALE_SECONDS = 600;

/** On a server that just started, one that last ran longer ago than this doesn't run either. */
const CONTROLLER_OFF_SECONDS = 86_400;

/** A controller that gives the same reason for doing nothing for longer than this is stuck. */
export const CONTROLLER_WAITS_SECONDS = 1800;

/**
 * Why a controller's run did nothing, by the word it leaves in `.controllers/<controller>.run`
 * (`CONTROLLER_RUN_RESULTS` in OpsCrew's `@opscrew/connector-ssh-host`).
 */
export const CONTROLLER_WAITS = {
  busy: "a deploy, a snapshot or another command has the app's lock",
  stopped: "the app is stopped on purpose",
  held: "a restore, a rotation, a move or a promotion holds the app",
  locked: "the app's encrypted data is locked",
  canary: "a canary release is running",
  paused: "deploys are paused",
  unlisted: "the provider's list of its servers on demand hasn't been read yet",
  refused: "it refuses to act; its last action says why",
  failed: "its runs end with an error",
};

const CONTROLLER_RUN_HINT =
  "To see when each controller last ran and why it waits, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. `npx opscrew provision` starts a controller's timer again, and `npx opscrew rollback --env <env> --resume` lifts a pause of the deploys.";

/** A scheduled snapshot's id: the hour of its slot, `20261107T030000Z`. */
const SCHEDULED_ID = /^\d{8}T\d{6}Z$/;

/** The answer's line on the last scheduled restore drill that ran: its end and its result. */
const DRILL_LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) (healthy|unhealthy|not-restored|failed)$/;

/** A drill schedule's period in milliseconds. */
const DRILL_PERIOD_MS = { weekly: 7 * 86_400_000, daily: 86_400_000 };

/** The time a drill may take past its slot, added to twice its period: an hour. */
const DRILL_GRACE_MS = 3_600_000;

/** Why the last scheduled drill failed, by its result (research R19). */
export const DRILL_FAILURES = {
  "not-restored": "the snapshot did not restore.",
  unhealthy:
    "the app did not become healthy on the restored data, with no internet and none of production's .env values.",
  failed: "the copy could not be made, cut off from the internet or started.",
};

export const DRILL_HINT =
  "To see why, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod; `npx opscrew restore --drill` runs a drill now. Each drill's line stays on the server, in .snapshots/drills.log in the app's folder.";

export const DISK_HINT =
  "Old container images and logs usually fill it. To see more, run `npx opscrew status` in this repository; on the server, `docker system df` shows what Docker keeps.";

export const CERTIFICATE_HINT =
  "Certificates are normally renewed 30 days before they expire, so this one's renewal is failing. To see why, run `npx opscrew status` in this repository; on a server, `npx opscrew logs --service edge` shows the reverse proxy's lines.";

export const ACCESS_HINT =
  "Run `npx opscrew provision` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod: it puts Cloudflare Access back in front of the app. Then look at Zero Trust, Access, Applications in the Cloudflare dashboard.";

export const SNAPSHOT_HINT =
  "To see why, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. The snapshot's output stays on the server, in .snapshots/scheduled.log in the app's folder.";

export const PODS_HINT =
  "To see more, run `npx opscrew status` and `npx opscrew logs` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod.";

/** The most problems of an app's pods an issue lists. */
const MAX_POD_PROBLEMS = 10;

export const CRYPT_HINT =
  "To unlock the data now, run `npx opscrew unlock` in this repository (with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod). Check the workflow's unlock job and `npx opscrew status` to see why the automatic unlock did not open it; this issue closes once the check sees the data unlocked.";

/**
 * Runs the check once and returns the exit code: 0 when it could report everything, 1 when it
 * could not (issues turned off while something fails, GitHub's API or the webhook failing).
 * @param {Record<string, string | undefined>} env the process's environment
 * @param {import("./check.d.mts").CheckIo} io everything the check reads and does outside itself
 * @returns {Promise<number>}
 */
export async function run(env, io) {
  const { config } = io;
  const unlockFailed = unlockFailedEnv(io.argv);
  if (unlockFailed !== undefined) {
    return reportUnlockFailed(unlockFailed, env, io);
  }
  const only = onlyTarget(io.argv);
  maskSecrets(env, config, io.log);

  const servers = new Map(
    config.environments.flatMap(serversOf).map((server) => [server.id, server]),
  );
  const records = only === undefined ? await readRecords(config, io) : new Map();
  const all = config.environments.flatMap((environment) => checksOf(environment, servers, records));
  const checks = all.filter((check) =>
    only === undefined
      ? check.kind !== "pods" && (check.server === undefined || check.server.via === "github")
      : only.kind === "pods"
        ? check.kind === "pods" && check.environment.key === only.id
        : check.server?.id === only.id,
  );
  if (only !== undefined && checks.length === 0) {
    io.log(
      "::error::--only takes disk:<server id> or pods:<app>/<env>, with the id of a server or an environment opscrew/check/check.json lists. Run `npx opscrew provision` to render the workflow again.",
    );
    return 1;
  }
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) {
    io.log(
      "::error::GITHUB_TOKEN and GITHUB_REPOSITORY must be set: run the check in GitHub Actions.",
    );
    return 1;
  }
  if (config.webhook !== undefined && !env.OPSCREW_CHECK_WEBHOOK) {
    io.log(
      `::warning::check.json names a ${config.webhook} webhook, but the secret OPSCREW_CHECK_WEBHOOK is not set, so nothing is posted there.`,
    );
  }
  const paused = readPaused(env.OPSCREW_CHECK_PAUSED, io.log);

  // The keys this job opens and closes issues for: the main job everything but the disks that
  // jobs on self-hosted runners check; such a job only its server's disk.
  const managed = checks.map((check) => check.key);
  if (only === undefined) managed.push(INACTIVITY_KEY);
  /** Every key check.json still has: an open issue for any other is closed. */
  const known = new Set([INACTIVITY_KEY, ...all.map((check) => check.key)]);

  /** Each server's answer to CHECK_COMMAND, read once for its disk and its snapshots. */
  const reads = new Map();
  /** The servers of an app with a PostgreSQL standby or a controller, whose command reads it too. */
  const standbys = new Set(
    config.environments.flatMap((each) => [
      ...(each.standbys ?? []).map(({ server }) => server),
      ...(each.controller === undefined ? [] : [each.controller.server]),
    ]),
  );
  const readAgain = (server) => readServer(server, env, io, standbys.has(server.id));
  const read = (server) => {
    if (!reads.has(server.id)) reads.set(server.id, readAgain(server));
    return reads.get(server.id);
  };
  if (only === undefined) {
    for (const { key } of config.environments.filter((each) => each.onDemand === true)) {
      io.log(
        `${appLabel(key)}: the disks of the servers autoscaling creates are not checked: autoscaling deletes each one and makes a new one instead.`,
      );
    }
  }
  /** What each hostname answered, asked once for its HTTPS check and its Access check. */
  const probes = new Map();
  const probe = (check) => {
    const key = `${check.environment.key}/${check.host.hostname}`;
    if (!probes.has(key)) probes.set(key, probeHost(check, config.thresholds, read, io));
    return probes.get(key);
  };
  /** @type {Map<string, Failure | null>} a failure, null for a pass; absent when unknown */
  const results = new Map();
  /** Environments whose encrypted data was observed locked on this run (for `unlock-<env>` jobs). */
  const lockedEnvs = new Set();
  /** Snapshot check keys skipped because the app's encrypted data is locked. */
  const lockedSnapshots = new Set();
  await Promise.all(
    checks
      .filter((check) => paused[check.environment.key] === undefined)
      .map(async (check) => {
        const result = await runCheck(
          check,
          config,
          read,
          io,
          lockedEnvs,
          lockedSnapshots,
          readAgain,
          probe,
        );
        if (result !== undefined) results.set(check.key, result);
      }),
  );
  if (io.output !== undefined) {
    const locked = lockedEnvs.size === 0 ? "" : `,${[...lockedEnvs].sort().join(",")},`;
    await io.output(`locked=${locked}\n`);
  }

  const report = new Reporter(env, io);
  let repository;
  try {
    repository = await report.github("GET", "");
  } catch (error) {
    io.log(`::error::${errorText(error)} The check could not report its results.`);
    await writeSummary(io, results, paused, managed, false, lockedSnapshots);
    return 1;
  }
  if (only === undefined) {
    const inactivity = await checkInactivity(repository, report, io);
    if (inactivity !== undefined) results.set(INACTIVITY_KEY, inactivity);
  }

  let open;
  if (repository.has_issues !== false) {
    try {
      await report.ensureLabel();
      open = await report.openIssues();
    } catch (error) {
      if (error.status !== 410) {
        io.log(`::error::${errorText(error)}`);
        await writeSummary(io, results, paused, managed, false, lockedSnapshots);
        return 1;
      }
    }
  }
  if (open === undefined) {
    // Issues are off: the failed run and the webhook are all that can tell anyone.
    io.log(
      "::error::Issues are turned off in this repository, so the check cannot open any. Turn them on in Settings > General > Features.",
    );
    for (const key of managed) {
      const failure = results.get(key);
      if (failure) {
        await report.post({ title: failure.title, text: openingText(failure, io.now()) }, true);
      }
    }
    await writeSummary(io, results, paused, managed, true, lockedSnapshots);
    return managed.some((key) => results.get(key)) || !report.ok ? 1 : 0;
  }

  for (const key of managed) {
    const issue = open.get(key);
    const pause = paused[environmentKey(key)];
    if (pause !== undefined) {
      if (issue) {
        await report.close(issue, key, `Closed while the check is paused. ${pauseText(pause)}`);
      }
      continue;
    }
    if (!results.has(key)) continue;
    const failure = results.get(key);
    if (failure && !issue) await report.open(key, failure);
    else if (failure && issue.title !== failure.title) {
      if (issue.title !== failure.saidMore || (await report.unlockStopsFailing(issue))) {
        await report.changed(issue, failure);
      }
    } else if (!failure && issue) {
      const lasted = duration(io.now().getTime() - Date.parse(issue.created_at));
      await report.close(issue, key, `Resolved after ${lasted}.`, "completed");
    }
  }
  if (only === undefined) {
    // The credentials of a record that could not be read are unknown, not gone.
    const unread = [...records].flatMap(([key, dates]) => (dates ? [] : [`${key}/credential/`]));
    for (const [key, issue] of open) {
      if (!known.has(key) && !unread.some((prefix) => key.startsWith(prefix))) {
        await report.close(
          issue,
          key,
          "Closed: the check no longer checks this, as opscrew/check/check.json does not list it any more.",
        );
      }
    }
  }
  await writeSummary(io, results, paused, managed, false, lockedSnapshots);
  return report.ok ? 0 : 1;
}

/** The environment key of `--unlock-failed <app/env>`, undefined without it. */
function unlockFailedEnv(argv) {
  const at = argv.indexOf("--unlock-failed");
  return at < 0 ? undefined : (argv[at + 1] ?? "");
}

/**
 * Opens or updates the environment's `crypt` alert issue when its `unlock-<env>` job fails
 * (feature 081, ADR 0044). Receives only `GITHUB_TOKEN`, `GITHUB_REPOSITORY` and optional webhook
 * secrets — never the data key or unlock SSH key.
 */
async function reportUnlockFailed(envKey, env, io) {
  const { config } = io;
  maskSecrets(env, config, io.log);
  const environment = config.environments.find((e) => e.key === envKey && e.crypt !== undefined);
  if (environment === undefined) {
    io.log(
      "::error::--unlock-failed takes an encrypted environment key listed in opscrew/check/check.json.",
    );
    return 1;
  }
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) {
    io.log(
      "::error::GITHUB_TOKEN and GITHUB_REPOSITORY must be set: run the check in GitHub Actions.",
    );
    return 1;
  }
  const paused = readPaused(env.OPSCREW_CHECK_PAUSED, io.log);
  if (paused[environment.key] !== undefined) return 0;
  const { app, server } = environment.crypt;
  const key = `${environment.key}/crypt/${server}`;
  const failure = {
    title: unlockFailedTitle(key, server),
    what: `The scheduled unlock job for ${app} on the server ${server} failed. The app's encrypted data stays locked and the site answers 503.`,
    hint: CRYPT_HINT,
  };
  const report = new Reporter(env, io);
  let repository;
  try {
    repository = await report.github("GET", "");
  } catch (error) {
    io.log(`::error::${errorText(error)} The unlock failure could not be reported.`);
    return 1;
  }
  if (repository.has_issues === false) {
    await report.post({ title: failure.title, text: openingText(failure, io.now()) }, true);
    return 1;
  }
  let open;
  try {
    await report.ensureLabel();
    open = await report.openIssues();
  } catch (error) {
    if (error.status === 410) {
      await report.post({ title: failure.title, text: openingText(failure, io.now()) }, true);
      return 1;
    }
    io.log(`::error::${errorText(error)}`);
    return 1;
  }
  const issue = open.get(key);
  if (!issue) await report.open(key, failure);
  else if (issue.title !== failure.title) await report.changed(issue, failure);
  else await report.unlockFailedAgain(issue);
  return report.ok ? 0 : 1;
}

/** The title of an environment's `crypt` issue while its unlock job fails. */
function unlockFailedTitle(key, server) {
  return `OpsCrew check: ${appLabel(key)} encrypted data unlock failed on ${server}`;
}

/**
 * @typedef {object} Failure
 * @property {string} title the issue's title: a new title is a change, which gets a comment
 * @property {string} what what failed
 * @property {string} hint where to look next
 * @property {string} [saidMore] the title of an open issue that says more than this failure: it
 *   stays while the unlock job goes on failing
 */

/**
 * What `--only disk:<server id>` or `--only pods:<app>/<env>` names (an empty id for another
 * value), undefined without it.
 */
function onlyTarget(argv) {
  const at = argv.indexOf("--only");
  if (at < 0) return undefined;
  const [, kind, id] = /^(disk|pods):(.+)$/.exec(argv[at + 1] ?? "") ?? [];
  return kind === undefined ? { kind: "disk", id: "" } : { kind, id };
}

/**
 * Tells GitHub to hide each secret value in the job's log, line by line, and the server's address
 * and host keys inside each server secret.
 */
function maskSecrets(env, config, log) {
  const values = [
    env.OPSCREW_CHECK_SSH_KEY,
    env.OPSCREW_CHECK_WEBHOOK,
    env.OPSCREW_CHECK_NTFY_TOKEN,
  ];
  const secrets = new Set(
    config.environments.flatMap(serversOf).flatMap((server) => server.secret ?? []),
  );
  for (const secret of secrets) {
    values.push(env[secret]);
    for (const entry of parseEntries(env[secret])) values.push(entry.host, entry.knownHosts);
  }
  for (const value of values) {
    for (const line of (value ?? "").split("\n")) {
      if (line.trim() !== "") log(`::add-mask::${line.trim()}`);
    }
  }
}

/** The paused environments, from the repository variable OPSCREW_CHECK_PAUSED. */
function readPaused(text, log) {
  if (text === undefined || text.trim() === "") return {};
  try {
    const value = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  } catch {
    // Reported below.
  }
  log(
    "::warning::The repository variable OPSCREW_CHECK_PAUSED is not a JSON object, so no environment is paused. Fix it or delete it.",
  );
  return {};
}

/** The sentence a paused environment's issues are closed with. */
function pauseText(pause) {
  const reason = pause?.reason;
  return Object.hasOwn(PAUSE_REASONS, reason)
    ? PAUSE_REASONS[reason]
    : "OpsCrew paused the check for this environment.";
}

/**
 * The checks of one environment of check.json, each with its key; `servers` are every
 * environment's servers by id, as an environment's scheduled snapshots can be on a server another
 * environment lists. `records` are the credentials' dates of each environment whose record was
 * read ({@link readRecords}).
 */
function checksOf(environment, servers, records) {
  const appServer =
    environment.server ??
    (environment.appServerId !== undefined ? servers.get(environment.appServerId) : undefined);
  const checks = environment.hosts.flatMap((host) => [
    {
      key: `${environment.key}/https/${host.hostname}`,
      kind: "https",
      environment,
      host,
      ...(appServer !== undefined ? { appServer } : {}),
    },
    ...(host.access === true
      ? [
          {
            key: `${environment.key}/access/${host.hostname}`,
            kind: "access",
            environment,
            host,
            ...(appServer !== undefined ? { appServer } : {}),
          },
        ]
      : []),
    {
      key: `${environment.key}/certificate/${host.hostname}`,
      kind: "certificate",
      environment,
      host,
    },
  ]);
  if (environment.pods === true) {
    checks.push({ key: `${environment.key}/pods/cluster`, kind: "pods", environment });
  }
  for (const server of serversOf(environment)) {
    checks.push({ key: `${environment.key}/disk/${server.id}`, kind: "disk", environment, server });
  }
  const { snapshots } = environment;
  for (const server of (snapshots?.servers ?? []).flatMap((id) => servers.get(id) ?? [])) {
    checks.push({
      key: `${environment.key}/snapshot/${server.id}`,
      kind: "snapshot",
      environment,
      server,
      app: snapshots.app,
    });
  }
  const drillServer =
    snapshots?.drill === undefined ? undefined : servers.get(snapshots.drill.server);
  if (drillServer !== undefined) {
    checks.push({
      key: `${environment.key}/drill/${drillServer.id}`,
      kind: "drill",
      environment,
      server: drillServer,
      app: snapshots.app,
      every: snapshots.drill.every,
    });
  }
  const controllerServer =
    environment.controller === undefined ? undefined : servers.get(environment.controller.server);
  if (controllerServer !== undefined) {
    checks.push({
      key: `${environment.key}/controller/${controllerServer.id}`,
      kind: "controller",
      environment,
      server: controllerServer,
      app: environment.controller.app,
    });
    checks.push({
      key: `${environment.key}/controller-run/${controllerServer.id}`,
      kind: "controller-run",
      environment,
      server: controllerServer,
      app: environment.controller.app,
    });
  }
  const cryptServer =
    environment.crypt === undefined ? undefined : servers.get(environment.crypt.server);
  if (cryptServer !== undefined) {
    checks.push({
      key: `${environment.key}/crypt/${cryptServer.id}`,
      kind: "crypt",
      environment,
      server: cryptServer,
      app: environment.crypt.app,
    });
  }
  for (const standby of environment.standbys ?? []) {
    const server = servers.get(standby.server);
    if (server === undefined) continue;
    checks.push({
      key: `${environment.key}/standby/${standby.service}`,
      kind: "standby",
      environment,
      server,
      standby,
    });
  }
  for (const [name, date] of records.get(environment.key) ?? []) {
    checks.push({
      key: `${environment.key}/credential/${name}`,
      kind: "credential",
      environment,
      name,
      date,
    });
  }
  return checks;
}

/** The servers of one environment of check.json whose disks are checked: the app's, then the others. */
function serversOf(environment) {
  return [
    ...(environment.server === undefined ? [] : [environment.server]),
    ...(environment.extraServers ?? []),
  ];
}

/** `<app>/<env>` of a check's key. */
function environmentKey(key) {
  return key.split("/").slice(0, 2).join("/");
}

/** `<app> (<env>)` of a check's key or an environment's. */
function appLabel(key) {
  const [app, environment] = key.split("/");
  return `${app} (${environment})`;
}

/** What a key names, for the text of a closed issue. */
function describe(key) {
  if (key === INACTIVITY_KEY) return "GitHub's 60-day rule for scheduled checks";
  const [, , kind, ...rest] = key.split("/");
  // A credential's name can hold a slash (`grant:laptop/cache`).
  const target = rest.join("/");
  if (kind === "credential") return `${appLabel(key)}, the age of the credential ${target}`;
  if (kind === "pods") return `${appLabel(key)}, the app's pods in the cluster`;
  if (kind === "standby") return `${appLabel(key)}, the standby of PostgreSQL ${target}`;
  const what =
    {
      https: "HTTPS",
      access: "Cloudflare Access",
      certificate: "the certificate",
      disk: "the disk",
      snapshot: "the scheduled snapshot",
      drill: "the scheduled restore drill",
      controller: "the scaling controller",
      "controller-run": "the scaling controllers' runs",
      crypt: "the encrypted data lock",
    }[kind] ?? kind;
  return `${appLabel(key)}, ${what} on ${target}`;
}

/** @returns {Promise<Failure | null | undefined>} */
function runCheck(check, config, read, io, lockedEnvs, lockedSnapshots, readAgain, probe) {
  const { thresholds } = config;
  if (check.kind === "https") return checkHttps(check, thresholds, probe, io);
  if (check.kind === "access") return checkAccess(check, probe, io);
  if (check.kind === "certificate") return checkCertificate(check, thresholds, io);
  if (check.kind === "snapshot") return checkSnapshot(check, read, io, lockedSnapshots);
  if (check.kind === "drill") return checkDrill(check, read, io);
  if (check.kind === "controller") return checkController(check, read, io);
  if (check.kind === "controller-run") return checkControllerRuns(check, read, io);
  if (check.kind === "crypt") {
    return checkCrypt(check, config.intervalMinutes, read, io, lockedEnvs);
  }
  if (check.kind === "standby") return checkStandby(check, thresholds, read, readAgain, io);
  if (check.kind === "credential") return checkCredential(check, io);
  if (check.kind === "pods") return checkPods(check, io);
  return checkDisk(check, thresholds, read, io);
}

/**
 * The app's pods and scheduled jobs in the user's cluster, from what `opscrew k8s check` wrote in
 * the job's step before: its problems, in OpsCrew's own sentences of names, counts, times and
 * Kubernetes' reason words. Without that file the cluster could not be read, which nobody would
 * notice otherwise.
 */
async function checkPods(check, io) {
  const label = appLabel(check.environment.key);
  let problems;
  try {
    ({ problems } = JSON.parse((await io.pods?.()) ?? ""));
  } catch {
    // Reported below.
  }
  if (!Array.isArray(problems)) {
    return {
      title: `OpsCrew check: the pods of ${label} can't be read`,
      what: "The check couldn't read the app's pods: the cluster didn't answer, or it refused the login the deploys use, which may have ended. Then the next deploy fails too. The run's log says which.",
      hint: `Each deploy uses the same login: \`npx opscrew provision\` stores a new one. ${PODS_HINT}`,
    };
  }
  if (problems.length === 0) {
    io.log(`${label}: the app's pods and scheduled jobs are fine.`);
    return null;
  }
  const listed = problems
    .slice(0, MAX_POD_PROBLEMS)
    .map((problem) => cut(String(problem).replace(/[^\x20-\x7e]|[@`<>]/g, " "), 300));
  const more = problems.length - listed.length;
  return {
    title: `OpsCrew check: ${label} isn't healthy in the cluster`,
    what: `${listed.join(" ")}${more > 0 ? ` And ${more} more.` : ""}`,
    hint: PODS_HINT,
  };
}

/**
 * @typedef {object} CredentialDate
 * @property {string} at
 * @property {"rotated" | "made" | "first-deploy"} source
 */

/**
 * The dates of each environment's credentials that check.json names (with
 * `observability.check.credentials` on), by the environment's key: each name's in its rotation
 * record, else the environment's first deploy (`since`), as `opscrew advise` dates them; a name
 * with neither is left out, and so is any other entry of the record. `undefined` for a record
 * that can't be read, which is logged.
 * @returns {Promise<Map<string, Map<string, CredentialDate> | undefined>>}
 */
async function readRecords(config, io) {
  const records = new Map();
  for (const environment of config.environments) {
    const wanted = environment.credentials;
    if (wanted === undefined) continue;
    const label = appLabel(environment.key);
    let text;
    try {
      text = await io.repoFile(wanted.record);
    } catch (error) {
      io.log(
        `::warning::${wanted.record} could not be read (${errorCode(error)}), so the credentials of ${label} were not checked.`,
      );
      records.set(environment.key, undefined);
      continue;
    }
    // A record not committed yet dates every credential from the first deploy.
    const recorded = text === undefined ? new Map() : recordDates(text, wanted.environment);
    if (recorded === undefined) {
      io.log(
        `::warning::${wanted.record} is not in the form OpsCrew writes, so the credentials of ${label} were not checked. Restore it from the repository's history.`,
      );
      records.set(environment.key, undefined);
      continue;
    }
    const dates = new Map();
    for (const name of wanted.names) {
      const date =
        recorded.get(name) ??
        (wanted.since === undefined ? undefined : { at: wanted.since, source: "first-deploy" });
      if (date !== undefined) dates.set(name, date);
    }
    records.set(environment.key, dates);
  }
  return records;
}

/**
 * The dates of `environment`'s credentials in a rotation record's YAML, as OpsCrew writes it
 * (`environments`, then each environment, each credential's name, and its `madeAt`, `rotatedAt`
 * and `generation`, two spaces deeper each): each credential's last rotation, else when it was
 * made. Names and dates only; the record never holds a value. `undefined` for any other form.
 * @returns {Map<string, CredentialDate> | undefined}
 */
function recordDates(text, environment) {
  const entries = new Map();
  let inEnvironments = false;
  let inEnvironment = false;
  let entry;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^( *)([^\s"'][^\s]*?|"[^"]*"|'[^']*'):(?: +(.*))?$/.exec(line);
    if (match === null || match[1].length % 2 !== 0) return undefined;
    const depth = match[1].length / 2;
    const key = unquote(match[2]);
    const value = match[3] === undefined ? undefined : unquote(match[3].trim());
    if (depth === 0) {
      inEnvironments = key === "environments";
      continue;
    }
    if (!inEnvironments || depth > 3) return undefined;
    // Below `environments`, only a credential's fields have a value; an empty map is `{}`.
    if (depth < 3 ? value !== undefined && value !== "{}" : value === undefined) return undefined;
    if (depth === 1) {
      inEnvironment = key === environment;
      entry = undefined;
    } else if (depth === 2) {
      entry = inEnvironment ? {} : undefined;
      if (entry !== undefined) entries.set(key, entry);
    } else if (entry !== undefined) {
      entry[key] = value;
    }
  }
  const dates = new Map();
  for (const [name, { madeAt, rotatedAt }] of entries) {
    const at = rotatedAt ?? madeAt;
    if (at === undefined) continue;
    if (Number.isNaN(Date.parse(at))) return undefined;
    dates.set(name, { at, source: rotatedAt === undefined ? "made" : "rotated" });
  }
  return dates;
}

/** A YAML scalar without its quotes. */
function unquote(text) {
  return /^(".*"|'.*')$/.test(text) ? text.slice(1, -1) : text;
}

/** How a credential's date came about, in its issue's words, by the date's source. */
export const CREDENTIAL_DATES = {
  rotated: "was last rotated",
  made: "was made",
  "first-deploy": "dates from the first deploy,",
};

/** A credential made or last rotated more than the environment's `maxAgeDays` ago. */
function checkCredential(check, io) {
  const { name, date, environment } = check;
  const { maxAgeDays, flags } = environment.credentials;
  const ms = io.now().getTime() - Date.parse(date.at);
  const days = Math.floor(ms / DAY_MS);
  const label = appLabel(check.key);
  io.log(`${label}: the credential ${name} is ${plural(days, "day")} old.`);
  if (ms <= maxAgeDays * DAY_MS) return null;
  const when = CREDENTIAL_DATES[date.source];
  return {
    title: `OpsCrew check: ${label} credential ${name} is older than ${maxAgeDays} days`,
    what: `The credential ${name} of ${label} ${when} on ${date.at.slice(0, 10)}, ${plural(days, "day")} ago: more than ${maxAgeDays} days.`,
    hint: `To rotate it, run \`npx opscrew rotate ${name}${flags}\` in this repository. This issue closes once the rotation's new date is committed.`,
  };
}

/** The app folder name on the server for `environment` of check.json. */
function appFolderName(environment) {
  if (environment.app) return environment.app;
  if (environment.snapshots?.app) return environment.snapshots.app;
  if (environment.controller?.app) return environment.controller.app;
  const [app, envName] = environment.key.split("/");
  return envName === "prod" ? app : `${app}-${envName}`;
}

/** Validated UTC timestamp from `scheduled <app> stopped <time>`, or undefined when absent/invalid. */
function appStoppedSince(output, app) {
  const prefix = `scheduled ${app} stopped `;
  const line = output.split("\n").find((each) => each.startsWith(prefix));
  if (line === undefined) return undefined;
  const since = line.slice(prefix.length).trim();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(since) || Number.isNaN(Date.parse(since))) {
    return undefined;
  }
  return since;
}

/**
 * Parsed `scheduled <app> crypt ...` state from CHECK_COMMAND's output (feature 081, ADR 0044):
 * - `scheduled <app> crypt locked` (optionally with `scheduled <app> crypt boot <seconds>`)
 * - `scheduled <app> crypt unlocked <seconds>`
 * Undefined when the server's output has no crypt line for `app`.
 */
export function parseCryptState(output, app) {
  const prefix = `scheduled ${app} crypt `;
  const lines = output
    .split("\n")
    .filter((each) => each.startsWith(prefix))
    .map((each) => each.slice(prefix.length).trim());
  for (const rest of lines) {
    const unlocked = /^unlocked (\d{1,12})$/.exec(rest);
    if (unlocked !== null) return { state: "unlocked", sinceSeconds: Number(unlocked[1]) };
  }
  if (lines.includes("locked")) {
    const bootLine = lines.find((rest) => /^boot (\d{1,12})$/.test(rest));
    const bootSeconds = bootLine === undefined ? undefined : Number(bootLine.slice("boot ".length));
    return bootSeconds === undefined ? { state: "locked" } : { state: "locked", bootSeconds };
  }
  return undefined;
}

/**
 * Whether an answer sends the visitor to the login page of Cloudflare Access instead of to the app:
 * a redirect to an account's team domain, `<team>.cloudflareaccess.com`. An app that logs its users
 * in through Access itself sends them to `/cdn-cgi/access/sso/` there: that is the app's own answer.
 * The uptime Worker has a copy.
 */
export function isAccessLogin({ status, headers }) {
  if (status < 300 || status > 399) return false;
  try {
    const { protocol, hostname, pathname } = new URL(headers.get("location"));
    return (
      protocol === "https:" &&
      hostname.endsWith(".cloudflareaccess.com") &&
      !pathname.startsWith("/cdn-cgi/access/sso/")
    );
  } catch {
    return false;
  }
}

/**
 * Whether a status, where Access's login page belongs, shows that the app is open: it answered a
 * visitor without a login. Cloudflare's own rules answer 403 and 429 too, and a server error shows
 * no page of the app. The uptime Worker has a copy.
 */
export function isOpenAnswer(status) {
  return status < 500 && status !== 403 && status !== 429;
}

/**
 * What the app's hostname answers over HTTPS, after up to `tries` tries at each path: `app` at the
 * health path and, for a hostname that belongs behind Cloudflare Access (`access`), `front` at `/`.
 * With the health path `/` those are one. Undefined while the app is stopped on purpose or locked.
 */
async function probeHost(check, t, read, io) {
  const { hostname, healthPath, access } = check.host;
  const appServer = check.appServer ?? check.environment.server;
  // Only read `.stopped` when the check key is reachable from this GitHub-hosted job (`via: "github"`).
  // Self-hosted / own-runner servers cannot be read via `io.local()` from GitHub's runner.
  if (appServer !== undefined && appServer.via === "github") {
    const output = await read(appServer);
    if (output !== undefined) {
      const folder = appFolderName(check.environment);
      const since = appStoppedSince(output, folder);
      if (since !== undefined) {
        io.log(
          `${hostname}: ${appLabel(check.key)} is stopped on purpose (since ${utc(new Date(since))}); skipping health probe.`,
        );
        return undefined;
      }
      if (
        check.environment.crypt !== undefined &&
        parseCryptState(output, check.environment.crypt.app)?.state === "locked"
      ) {
        io.log(
          `${hostname}: ${appLabel(check.key)} encrypted data is locked (503 locked page); skipping health probe.`,
        );
        return undefined;
      }
    }
  }
  const encrypted = check.environment.crypt !== undefined;
  const ask = (path, passes) => askHost(`https://${hostname}${path}`, passes, encrypted, t, io);
  const [front, app] = await Promise.all([
    access === true ? ask("/", () => false) : undefined,
    access === true && healthPath === "/" ? undefined : ask(healthPath, (status) => status < 400),
  ]);
  return { app: app ?? front, front };
}

/**
 * The app at its health path: any status below 400 passes. Where Cloudflare Access's login page
 * answers instead, nothing is known of the app, so there is no result; but with the health path `/`
 * behind Access that page is all there is to ask, and it passes, as an answer of the app's own does.
 */
async function checkHttps(check, t, probe, io) {
  const answers = await probe(check);
  if (answers === undefined) return undefined;
  const { hostname, access } = check.host;
  const { app, front } = answers;
  const label = appLabel(check.key);
  if (app.closed === true) {
    io.log(
      `${hostname}: ${label} is closed for maintenance and shows its page; skipping site-down alert.`,
    );
    return undefined;
  }
  if (app.login === true) {
    if (access === true && app === front) {
      io.log(
        `${hostname}: a visitor without a login is sent to Cloudflare Access, so the app itself can't be asked from outside.`,
      );
      return null;
    }
    io.log(
      `::warning::${app.url} was not checked: Cloudflare Access's login page answers there instead of ${label}.`,
    );
    return undefined;
  }
  if (app.locked) {
    io.log(
      `${hostname}: ${label} answered with OpsCrew's 503 locked page; skipping site-down alert.`,
    );
    return undefined;
  }
  if (app.status < 400 || (app === front && app.open !== undefined)) return null;
  return {
    title:
      app.status === undefined
        ? `OpsCrew check: ${label} does not answer on ${hostname}`
        : `OpsCrew check: ${label} answers HTTP ${app.status} on ${hostname}`,
    what: `${app.url} failed ${t.tries} tries, ${t.retrySeconds} seconds apart. The last try got ${app.text}.`,
    hint: SEE_MORE,
  };
}

/**
 * That a hostname which belongs behind Cloudflare Access sends a visitor without a login there from
 * `/`, whether or not the app runs. An answer that doesn't show it leaves the check without a result.
 */
async function checkAccess(check, probe, io) {
  const front = (await probe(check))?.front;
  if (front === undefined) return undefined;
  const { hostname } = check.host;
  const label = appLabel(check.key);
  if (front.login === true) return null;
  if (front.open !== undefined) {
    return {
      title: `OpsCrew check: ${label} is not behind Cloudflare Access on ${hostname}`,
      what: `${front.url} belongs behind Cloudflare Access, but it answered HTTP ${front.open} and did not send a visitor to Cloudflare Access, so whoever knows the address reaches the app.`,
      hint: ACCESS_HINT,
    };
  }
  io.log(
    `::warning::${front.url} got ${front.text}, so this run can't tell whether ${label} is behind Cloudflare Access.`,
  );
  return undefined;
}

/**
 * Asks `url` until a status `passes`, a page of OpsCrew's or Access's own answers, or the tries are
 * over. The last answer, with `open`: the last status that showed the app itself
 * ({@link isOpenAnswer}), which a slow answer after it doesn't take back.
 */
async function askHost(url, passes, encrypted, t, io) {
  let open;
  for (let attempt = 1; ; attempt++) {
    const outcome = await httpsOnce(url, t.timeoutSeconds, io.fetch);
    io.log(`${url}: ${outcome.text} (try ${attempt} of ${t.tries})`);
    const { status, closed, login, lockedPage } = outcome;
    const locked = encrypted && lockedPage === true;
    if (closed || login || locked) return { url, ...outcome, locked };
    if (status !== undefined && isOpenAnswer(status)) open = status;
    if (passes(status) || attempt >= t.tries) return { url, ...outcome, locked, open };
    await io.sleep(t.retrySeconds * 1000);
  }
}

/** One request, which never reads the answer's body. */
async function httpsOnce(url, timeoutSeconds, fetch) {
  try {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { "user-agent": "opscrew-check" },
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    await response.body?.cancel();
    const lockedPage =
      response.status === 503 &&
      response.headers.get("retry-after") === "300" &&
      response.headers.get("cache-control") === "no-store";
    // `opscrew maintenance on` (feature 107): 503 with the page, or 200 for a load balancer's check.
    const closed = response.headers.get("x-opscrew-maintenance") === "on";
    const login = isAccessLogin(response);
    return { status: response.status, text: `HTTP ${response.status}`, lockedPage, closed, login };
  } catch (error) {
    const code = errorCode(error);
    return {
      text: code === "TIMEOUT" ? `no answer within ${timeoutSeconds} seconds` : `the error ${code}`,
    };
  }
}

/** The certificate's days left; unknown when the host can't be reached (HTTPS covers that). */
async function checkCertificate(check, t, io) {
  const { hostname } = check.host;
  let days;
  try {
    days = await io.tlsDaysLeft(hostname, t.timeoutSeconds * 1000);
  } catch (error) {
    io.log(`${hostname}: the certificate could not be read (${errorCode(error)}).`);
    return undefined;
  }
  io.log(`${hostname}: the certificate has ${plural(days, "day")} left.`);
  if (days >= t.certDays) return null;
  const label = appLabel(check.key);
  return {
    title:
      days < 0
        ? `OpsCrew check: ${label} certificate has expired on ${hostname}`
        : `OpsCrew check: ${label} certificate expires within ${t.certDays} days on ${hostname}`,
    what:
      days < 0
        ? `The certificate of ${hostname} expired ${plural(-days, "day")} ago.`
        : `The certificate of ${hostname} expires in ${plural(days, "day")}.`,
    hint: CERTIFICATE_HINT,
  };
}

/**
 * The server's answer to CHECK_COMMAND: over SSH with the check key, or here on the server's own
 * runner (with `standby`, STANDBY_CHECK_COMMAND, which the key of such a server runs).
 * `undefined` when it can't be read, which is logged.
 */
async function readServer(server, env, io, standby) {
  try {
    if (server.via === "own-runner") return await io.local(standby);
    const name = server.name ?? "app";
    const reach = parseEntries(env[server.secret]).find((entry) => entry.id === name);
    const key = env.OPSCREW_CHECK_SSH_KEY;
    if (reach === undefined || !key) {
      io.log(
        `::warning::The server ${server.id} was not checked: ${reach === undefined ? `the secret ${server.secret} is missing, has no entry for the server ${name} or is not in the form OpsCrew writes` : "the secret OPSCREW_CHECK_SSH_KEY is missing"}. Run \`npx opscrew provision\` for this environment.`,
      );
      return undefined;
    }
    return await io.ssh(reach, key);
  } catch (error) {
    io.log(`::warning::The server ${server.id} could not be read (${errorCode(error)}).`);
    return undefined;
  }
}

/** The server's disk, from the `df -P -B1` part of its answer (storage path when present, else `/`). */
async function checkDisk(check, t, read, io) {
  const { server } = check;
  const output = await read(server);
  if (output === undefined) return undefined;
  const disk = parseDf(output, server.diskPath);
  if (disk === undefined) {
    io.log(`::warning::The disk of ${server.id} answered in a form the check cannot read.`);
    return undefined;
  }
  io.log(`${server.id}: the disk is ${disk.percent}% full.`);
  if (disk.percent < t.diskWarn) return null;
  const threshold = disk.percent >= t.diskHigh ? t.diskHigh : t.diskWarn;
  const mountSuffix =
    server.diskPath && disk.mount === server.diskPath ? ` (${server.diskPath})` : "";
  return {
    title: `OpsCrew check: ${appLabel(check.key)} disk over ${threshold}% full on ${server.id}`,
    what: `The disk of the server ${server.id}${mountSuffix} is ${disk.percent}% full: ${gigabytes(disk.free)} free of ${gigabytes(disk.total)}.`,
    hint: DISK_HINT,
  };
}

/**
 * The sizes in the `df -P -B1` lines of the server's answer (excluding `scheduled...` lines and
 * the `Filesystem` header). When `diskPath` is given, prefers the line mounted on `diskPath` so
 * a storage server's alert measures the storage volume itself rather than `/` (F5); falls back
 * to the `/` line when `diskPath` is absent or an older check key did not emit it.
 */
function parseDf(output, diskPath) {
  const parsed = output
    .trim()
    .split("\n")
    .filter((line) => !line.startsWith("scheduled") && !line.startsWith("Filesystem"))
    .map((line) => {
      // Match from both ends so filesystem names containing spaces (C:/Program Files/Git, CIFS,
      // sshfs) parse cleanly and the mount point is taken from the trailing group (R2).
      const match = /^(.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim());
      if (match === null) return undefined;
      const total = Number(match[2]);
      const used = Number(match[3]);
      const free = Number(match[4]);
      const mount = match[5].trim();
      if (![total, used, free].every(Number.isFinite) || used + free <= 0) return undefined;
      return { total, free, percent: Math.ceil((used * 100) / (used + free)), mount };
    })
    .filter((entry) => entry !== undefined);
  if (parsed.length === 0) return undefined;
  if (diskPath) {
    const matched = parsed.find((entry) => entry.mount === diskPath);
    if (matched !== undefined) return matched;
  }
  return parsed.find((entry) => entry.mount === "/") ?? parsed.at(-1);
}

/**
 * The last scheduled snapshot of the app on the server, from the `scheduled <app> ` lines of its
 * answer: a failure when it, or its copy off the server, failed ({@link scheduledFailed}).
 * Unknown while a snapshot is being taken, and without its log there: none ran yet, or the
 * server's check key is an older OpsCrew's, which reads only the disk, until its next provision.
 * Nothing the log says reaches any text.
 */
async function checkSnapshot(check, read, io, lockedSnapshots) {
  const { server, app } = check;
  const output = await read(server);
  if (output === undefined) return undefined;
  if (parseCryptState(output, app)?.state === "locked") {
    lockedSnapshots?.add(check.key);
    io.log(`${server.id}: ${app}'s scheduled snapshots: locked (the encrypted data is locked).`);
    return undefined;
  }
  const prefix = `scheduled ${app} `;
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
  if (lines.includes("skipped")) {
    io.log(
      `${server.id}: the last scheduled snapshot of ${app} was skipped because the app is stopped.`,
    );
    return null;
  }
  const seconds = /^at (\d+)$/.exec(lines.find((line) => line.startsWith("at ")) ?? "")?.[1];
  if (seconds === undefined) {
    io.log(
      output.split("\n").includes("scheduled")
        ? `${server.id}: no scheduled snapshot of ${app} is recorded there yet.`
        : `::warning::The server ${server.id} was set up before the scheduled check read snapshots: its check key reads only the disk, so its scheduled snapshots are not checked. \`npx opscrew provision\` gives the app's server and the servers you own the new key line; another server OpsCrew created gets it when it is created again.`,
    );
    return undefined;
  }
  if (lines.includes("running")) {
    io.log(`${server.id}: a snapshot of ${app} is being taken, so the next run checks it.`);
    return undefined;
  }
  const after = /^after (\d+)$/.exec(lines.find((line) => line.startsWith("after ")) ?? "")?.[1];
  const id = lines.find((line) => line.startsWith("id "))?.slice("id ".length);
  if (after === undefined || (id !== undefined && !SCHEDULED_ID.test(id))) {
    io.log(
      `::warning::The server ${server.id} answered about ${app}'s snapshots in a form the check cannot read.`,
    );
    return undefined;
  }
  if (!scheduledFailed({ ...(id === undefined ? {} : { id }), after: Number(after) })) {
    io.log(`${server.id}: the last scheduled snapshot of ${app} succeeded.`);
    return null;
  }
  const at = utc(new Date(Number(seconds) * 1000));
  const label = appLabel(check.key);
  if (id === undefined) {
    return {
      title: `OpsCrew check: ${label} scheduled snapshot failed on ${server.id}`,
      what: `The last scheduled snapshot of ${app} on the server ${server.id} failed, at ${at}: OpsCrew took no snapshot.`,
      hint: SNAPSHOT_HINT,
    };
  }
  const due = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)} ${id.slice(9, 11)}:${id.slice(11, 13)} UTC`;
  return {
    title: `OpsCrew check: ${label} scheduled snapshot's off-server copy failed on ${server.id}`,
    what: `The scheduled snapshot ${id} of ${app}, due at ${due}, was taken on the server ${server.id}, but its copy off the server failed, at ${at}.`,
    hint: SNAPSHOT_HINT,
  };
}

/**
 * The last scheduled restore drill of the app on the server, from its `scheduled <app> drill`
 * line: a failure when it did not restore, did not become healthy or failed otherwise, or when
 * none ran within twice its schedule (and an hour). A skipped drill never reaches the line, so it
 * never fails the check. When none ran yet, a failure once its `scheduled <app> since` time (the
 * later of the schedule's and the oldest scheduled snapshot's) is that old too, and unknown before;
 * unknown when the server's check key is from before the check read drills. Nothing the drills' log says reaches any text but the end and result.
 */
async function checkDrill(check, read, io) {
  const { server, app, every } = check;
  const output = await read(server);
  if (output === undefined) return undefined;
  if (parseCryptState(output, app)?.state === "locked") {
    io.log(
      `${server.id}: ${app}'s scheduled restore drills: locked (the encrypted data is locked).`,
    );
    return undefined;
  }
  const prefix = `scheduled ${app} drill`;
  const line = output.split("\n").find((each) => each === prefix || each.startsWith(`${prefix} `));
  if (line === undefined) {
    io.log(
      `::warning::The server ${server.id} was set up before the scheduled check read restore drills, so its drills are not checked. \`npx opscrew provision\` gives the app's server and the servers you own the new key line; another server OpsCrew created gets it when it is created again.`,
    );
    return undefined;
  }
  const rest = line.slice(prefix.length).trim();
  const period = DRILL_PERIOD_MS[every];
  const title = `OpsCrew check: ${appLabel(check.key)}`;
  if (rest === "") {
    // None ran yet: a failure only once the schedule has had a snapshot to restore for twice its
    // period (and an hour), so turning drills on never opens the issue before their slots came.
    const since = output
      .split("\n")
      .find((each) => each.startsWith(`scheduled ${app} since `))
      ?.slice(`scheduled ${app} since `.length);
    const from = since !== undefined && /^\d{1,12}$/.test(since) ? Number(since) * 1000 : undefined;
    if (
      from !== undefined &&
      period !== undefined &&
      io.now().getTime() - from > 2 * period + DRILL_GRACE_MS
    ) {
      return {
        title: `${title} no scheduled restore drill on ${server.id}`,
        what: `No scheduled restore drill of ${app} has run on the server ${server.id} since ${utc(new Date(from))}, when its ${every} schedule had a scheduled snapshot to restore, more than twice the schedule ago: each drill was skipped or did not start.`,
        hint: DRILL_HINT,
      };
    }
    io.log(`${server.id}: no scheduled restore drill of ${app} has run there yet.`);
    return undefined;
  }
  const match = DRILL_LINE.exec(rest);
  if (match === null || period === undefined) {
    io.log(
      `::warning::The server ${server.id} answered about ${app}'s restore drills in a form the check cannot read.`,
    );
    return undefined;
  }
  const [, end, result] = match;
  const at = utc(new Date(end));
  if (result !== "healthy") {
    return {
      title: `${title} scheduled restore drill failed on ${server.id}`,
      what: `The last scheduled restore drill of ${app} on the server ${server.id} failed, at ${at}: ${DRILL_FAILURES[result]}`,
      hint: DRILL_HINT,
    };
  }
  if (io.now().getTime() - Date.parse(end) > 2 * period + DRILL_GRACE_MS) {
    return {
      title: `${title} no scheduled restore drill on ${server.id}`,
      what: `No scheduled restore drill of ${app} has run on the server ${server.id} since ${at}, more than twice its ${every} schedule: each was skipped or did not start.`,
      hint: DRILL_HINT,
    };
  }
  io.log(`${server.id}: the last scheduled restore drill of ${app} passed.`);
  return null;
}

/**
 * The latest unresolved controller alert of the app on the server, from its
 * `scheduled <app> controller` line (ADR 0042 D9): empty after `controller` passes (resolves any
 * open issue); `<ISO UTC time> <controller> <action>` opens or updates an issue with fixed
 * sentences only (never quoting raw log text or secrets); absent line warns that the server's
 * check key predates controller alerts and leaves existing issues untouched.
 */
async function checkController(check, read, io) {
  const { server, app } = check;
  const output = await read(server);
  if (output === undefined) return undefined;
  const prefix = `scheduled ${app} controller`;
  const line = output.split("\n").find((each) => each === prefix || each.startsWith(`${prefix} `));
  if (line === undefined) {
    io.log(
      `::warning::The server ${server.id} was set up before the scheduled check read controller alerts, so its controllers are not checked. \`npx opscrew provision\` gives the app's server and the servers you own the new key line; another server OpsCrew created gets it when it is created again.`,
    );
    return undefined;
  }
  const rest = line.slice(prefix.length).trim();
  if (rest === "") {
    io.log(`${server.id}: no open controller alert for ${app}.`);
    return null;
  }
  const match = CONTROLLER_LINE.exec(rest);
  if (match === null) {
    io.log(
      `::warning::The server ${server.id} answered about ${app}'s controllers in a form the check cannot read.`,
    );
    return undefined;
  }
  const [, at, controller, action] = match;
  const alerts =
    controller === "pool" ? { ...CONTROLLER_ALERTS, ...POOL_ALERTS } : CONTROLLER_ALERTS;
  const desc = Object.hasOwn(alerts, action)
    ? alerts[action]
    : {
        title: "raised an alert",
        what: "recorded an alert that requires owner attention.",
      };
  return {
    title: `OpsCrew check: ${appLabel(check.key)} ${controller} controller ${desc.title} on ${server.id}`,
    what: `The ${controller} controller of ${app} on the server ${server.id} at ${utc(new Date(at))}: ${desc.what}`,
    hint: controller === "pool" ? POOL_HINT : CONTROLLER_HINT,
  };
}

/**
 * That the app's controllers run, from the mark each run leaves (ADR 0042, "one hold", point 3): a
 * failure when one last ran over 10 minutes ago or gives the same reason for doing nothing for over
 * 30, both by the server's own clock. A server that started less than 10 minutes ago says nothing of
 * one that didn't run since, for a day at most: one that starts again and again never gives it the
 * time. Not for an app stopped on purpose, whose servers on demand still cost money until `pool`
 * deleted them, nor for a refusal, which has its own alert ({@link checkController}). Unknown when the
 * key or the controllers are an older OpsCrew's.
 */
async function checkControllerRuns(check, read, io) {
  const { server, app } = check;
  const output = await read(server);
  if (output === undefined) return undefined;
  const stopped = appStoppedSince(output, app) !== undefined;
  const lines = output.split("\n").map((line) => line.trim().split(" "));
  const about = (word) => lines.filter(([, name, what]) => name === app && what === word);
  const [, , , clock, uptime] = about("runs")[0] ?? [];
  const now = Number(clock);
  const runs = about("run")
    .map(([, , , controller, at, result, since]) => ({
      controller,
      at: Number(at),
      result,
      since: Number(since),
    }))
    .filter(({ controller }) => !stopped || controller === "pool");
  if (stopped && runs.length === 0) {
    io.log(`${server.id}: ${app} is stopped on purpose, so its controllers' runs are not checked.`);
    return null;
  }
  if (!(now > 0) || runs.length === 0) {
    io.log(
      `::warning::The server ${server.id} doesn't say when ${app}'s controllers last ran. \`npx opscrew provision\` updates its check key and the controllers.`,
    );
    return undefined;
  }
  // Its timers start a minute after the server, so an old mark is from before.
  const oldest = now - Math.min(...runs.map(({ at }) => at));
  if (
    Number(uptime) < CONTROLLER_STALE_SECONDS &&
    oldest > CONTROLLER_STALE_SECONDS &&
    oldest <= CONTROLLER_OFF_SECONDS
  ) {
    io.log(
      `The server ${server.id} started less than ${CONTROLLER_STALE_SECONDS / 60} minutes ago, so the next check looks at ${app}'s controllers.`,
    );
    return undefined;
  }
  const failures = runs.flatMap(({ controller, at, result, since }) => {
    const name = `The ${controller} controller of ${app} on the server ${server.id}`;
    if (now - at > CONTROLLER_STALE_SECONDS) {
      return {
        title: `${controller} controller doesn't run`,
        what: `${name} last ran at ${utc(new Date(at * 1000))}, ${plural(Math.floor((now - at) / 60), "minute")} before the check looked. It should run every minute.`,
      };
    }
    const waits = !["ok", "new", "stopped", "refused"].includes(result);
    if (!waits || now - since <= CONTROLLER_WAITS_SECONDS) return [];
    return {
      title: `${controller} controller has done nothing for over 30 minutes`,
      what: `${name} has done nothing since ${utc(new Date(since * 1000))}: ${Object.hasOwn(CONTROLLER_WAITS, result) ? CONTROLLER_WAITS[result] : "it doesn't say why"}.`,
    };
  });
  if (failures.length === 0) {
    io.log(`${server.id}: ${app}'s controllers run.`);
    return null;
  }
  return {
    title: `OpsCrew check: ${appLabel(check.key)} ${failures[0].title} on ${server.id}`,
    what: failures.map(({ what }) => what).join(" "),
    hint: CONTROLLER_RUN_HINT,
  };
}

/**
 * The encrypted data lock state of an app on its server (feature 081, ADR 0044 D2–D5):
 * - `unlocked`: closes any open lock issue for this environment;
 * - `locked`: records the environment in `lockedEnvs` so `unlock-<env>` runs, and opens an issue
 *   once the server has stayed locked longer than two check intervals.
 */
async function checkCrypt(check, intervalMinutes, read, io, lockedEnvs) {
  const { server, app } = check;
  const output = await read(server);
  if (output === undefined) return undefined;
  const crypt = parseCryptState(output, app);
  if (crypt === undefined) {
    io.log(
      `::warning::The server ${server.id} reported no encrypted-data state for ${app}. \`npx opscrew provision\` updates its check key.`,
    );
    return undefined;
  }
  if (crypt.state === "unlocked") {
    io.log(`${server.id}: ${app}'s encrypted data is unlocked.`);
    return null;
  }
  lockedEnvs.add(check.environment.key);
  io.log(`${server.id}: ${app}'s encrypted data is locked; requesting unlock job.`);
  const limitSeconds = 2 * intervalMinutes * 60;
  if (crypt.bootSeconds !== undefined && crypt.bootSeconds > limitSeconds) {
    return {
      title: `OpsCrew check: ${appLabel(check.key)} encrypted data stayed locked on ${server.id}`,
      what: `The encrypted data of ${app} on the server ${server.id} has stayed locked for more than ${plural(2 * intervalMinutes, "minute")} (over two check intervals). Until it is unlocked, the site answers 503.`,
      hint: CRYPT_HINT,
      saidMore: unlockFailedTitle(check.key, server.id),
    };
  }
  return undefined;
}

/**
 * What the primary of a PostgreSQL standby says of it, from the `scheduled <app> standby <db>`
 * lines of its answer: `read` when it was read in full, `connected` when the standby is connected
 * and `slot`, its slot's `wal_status`: `missing` when the primary has no such slot. Undefined
 * without those lines.
 */
function standbyState(output, app, { service, standby, slot }) {
  const prefix = `scheduled ${app} standby ${service} `;
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim());
  if (!lines.includes("read")) return undefined;
  const found = lines
    .map((line) => line.split(" "))
    .find(([what, name]) => what === "slot" && name === slot);
  return {
    connected: lines.includes(`connected ${standby}`),
    // A slot not in use yet has no status.
    slot: found === undefined ? "missing" : (found[2] ?? ""),
  };
}

/**
 * The app's PostgreSQL standby, as its primary tells it: a failure when the primary dropped changes
 * it needs or may drop them soon, or when each of `tries` reads finds no slot for it or no standby
 * connected (a restart and `db replica rebuild` take seconds). Unknown when the answer has no line on it: the server's check key is an older
 * OpsCrew's, the database didn't answer, or the app's data is locked.
 */
async function checkStandby(check, t, read, readAgain, io) {
  const { server, standby, environment } = check;
  const { app, service } = standby;
  let state;
  for (let attempt = 1; attempt <= t.tries; attempt++) {
    if (attempt > 1) await io.sleep(t.retrySeconds * 1000);
    const output = await (attempt === 1 ? read(server) : readAgain(server));
    if (output === undefined) return undefined;
    if (parseCryptState(output, app)?.state === "locked") {
      io.log(`${server.id}: ${app}'s standby: locked (the encrypted data is locked).`);
      return undefined;
    }
    if (appStoppedSince(output, app) !== undefined) {
      io.log(`${server.id}: ${app} is stopped on purpose, so its standby is not checked.`);
      return undefined;
    }
    state = standbyState(output, app, standby);
    if (state === undefined) {
      io.log(
        `::warning::The server ${server.id} said nothing about the standby of PostgreSQL ${service}, so it is not known how it does. Either the database didn't answer (\`npx opscrew status\` shows its state), or the server was set up before the scheduled check read standbys: \`npx opscrew provision\` gives the app's server and the servers you own the new key line, and \`npx opscrew rotate check-key\` gives every server one.`,
      );
      return undefined;
    }
    if (state.slot === "lost" || state.slot === "unreserved") break;
    if (state.connected && state.slot !== "missing") break;
  }
  // Without its slot the primary keeps nothing for the standby.
  const slot = state.slot === "missing" ? "lost" : state.slot;
  const alert =
    STANDBY_ALERTS[
      slot === "lost" || slot === "unreserved" ? slot : state.connected ? "" : "stopped"
    ];
  if (alert === undefined) {
    io.log(`${server.id}: the standby of PostgreSQL ${service} is connected.`);
    return null;
  }
  return {
    title: `OpsCrew check: ${appLabel(environment.key)} standby (server ${standby.standby}) of PostgreSQL ${service} ${alert.title}`,
    what: `${alert.what}.`,
    hint: STANDBY_HINT,
  };
}

/** Line written to `.snapshots/scheduled.log` when a scheduled snapshot skips a stopped app. */
const STOPPED_SNAPSHOT_LINE = "skipped: the app is stopped";

/**
 * How CHECK_COMMAND reads a scheduled snapshot's log (`.snapshots/scheduled.log` in the app's
 * folder) from its `lines`: `snapshot.sh` prints the snapshot's id once it is taken, then what
 * its copy off the server says. `id` is the last scheduled snapshot id line, absent without one,
 * `skipped` is true when the log holds only {@link STOPPED_SNAPSHOT_LINE}, and `after` the
 * non-empty lines that follow it (all of them without one). OpsCrew's `status` reads the log's
 * lines with it, and only it shows what they say.
 * @param {readonly string[]} lines
 * @returns {{ id?: string, skipped?: boolean, after: string[] }}
 */
export function scheduledLog(lines) {
  const at = lines.findLastIndex((line) => SCHEDULED_ID.test(line));
  const after = lines.slice(at + 1).filter((line) => line.trim() !== "");
  const skipped = at === -1 && after.length === 1 && after[0].trim() === STOPPED_SNAPSHOT_LINE;
  return {
    ...(at === -1 ? {} : { id: lines[at] }),
    ...(skipped ? { skipped: true } : {}),
    after,
  };
}

/**
 * The rule for a scheduled snapshot's log, the scheduled check's and `status`'s: its last run
 * failed unless it was skipped on purpose while the app is stopped (`skipped: true`), or it
 * printed the snapshot's id (`id`) and nothing follows it (`after`, how many non-empty lines do:
 * {@link scheduledLog}). With an `id`, only its copy off the server failed.
 * @param {{ id?: string, skipped?: boolean, after: number }} log
 * @returns {boolean}
 */
export function scheduledFailed(log) {
  if (log.skipped === true) return false;
  return log.id === undefined || log.after > 0;
}

/**
 * A server secret (`<prefix>CHECK_SERVER`): a JSON list with one entry per server of the
 * environment, each its name in the plan (`id`), host, SSH port, user and known-hosts line(s).
 * The entries in that form; none when the secret is absent or in another form.
 */
function parseEntries(text) {
  if (!text) return [];
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry) =>
      typeof entry?.id === "string" &&
      typeof entry.host === "string" &&
      Number.isInteger(entry.port) &&
      typeof entry.user === "string" &&
      typeof entry.knownHosts === "string",
  );
}

/**
 * GitHub's 60-day rule: in a public repository, a failure from 50 days without a commit on the
 * default branch on. Unknown when the commit can't be read.
 */
async function checkInactivity(repository, report, io) {
  if (repository.private !== false) return null;
  const branch = repository.default_branch;
  let date;
  try {
    const commit = await report.github("GET", `/commits/${encodeURIComponent(branch)}`);
    date = Date.parse(commit.commit.committer.date);
  } catch (error) {
    io.log(`::warning::${errorText(error)} The last commit's date is unknown.`);
    return undefined;
  }
  const days = Math.floor((io.now().getTime() - date) / DAY_MS);
  if (days < INACTIVITY_WARN_DAYS) return null;
  return {
    title: `OpsCrew check: GitHub turns this check off after ${GITHUB_INACTIVITY_DAYS} days without activity`,
    what: `This repository is public, and the last commit on ${branch} is ${days} days old. GitHub turns scheduled workflows off in a public repository after ${GITHUB_INACTIVITY_DAYS} days without activity, and this check would then stop.`,
    hint: `To keep it running, push any commit to ${branch}. If GitHub has turned it off already, open the repository's Actions tab, choose "OpsCrew check" and select "Enable workflow"; \`npx opscrew status\` shows the check's state.`,
  };
}

/** Opens, comments on and closes issues, and posts to the webhook; `ok` turns false on a failure. */
class Reporter {
  constructor(env, io) {
    this.env = env;
    this.io = io;
    this.ok = true;
    this.api = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}`;
  }

  /** Calls GitHub's REST API for this repository; throws a GitHubError on any failure. */
  async github(method, path, body) {
    let response;
    try {
      response = await this.io.fetch(`${this.api}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.env.GITHUB_TOKEN}`,
          "user-agent": "opscrew-check",
          "x-github-api-version": "2022-11-28",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new GitHubError(`GitHub's API could not be reached (${errorCode(error)}).`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      const what = `${method} ${path.split("?")[0] || "/"}`;
      throw new GitHubError(
        `GitHub's API answered HTTP ${response.status} to ${what}.`,
        response.status,
      );
    }
    return response.status === 204 ? undefined : response.json();
  }

  /** Creates the label; one that exists already answers 422. */
  async ensureLabel() {
    try {
      await this.github("POST", "/labels", {
        name: LABEL,
        color: "d93f0b",
        description: "Opened and closed by OpsCrew's scheduled check",
      });
    } catch (error) {
      if (error.status !== 422) throw error;
    }
  }

  /** The open issues with the label, by their key, read once: every page of 100. */
  async openIssues() {
    const issues = new Map();
    for (let page = 1; ; page++) {
      const items = await this.github(
        "GET",
        `/issues?labels=${LABEL}&state=open&per_page=100&page=${page}`,
      );
      for (const item of items) {
        const key = item.pull_request ? undefined : MARKER.exec(item.body ?? "")?.[1];
        if (key !== undefined && !issues.has(key)) issues.set(key, item);
      }
      if (items.length < 100) return issues;
    }
  }

  async open(key, failure) {
    await this.guard(async () => {
      const now = this.io.now();
      const body = `<!-- opscrew-check:${key} -->\n${openingText(failure, now)}\n\nThe check closes this issue when it passes again.\n`;
      const issue = await this.github("POST", "/issues", {
        title: failure.title,
        body,
        labels: [LABEL],
      });
      this.io.log(`Opened issue #${issue.number}: ${failure.title}`);
      const text = openingText(failure, now, this.issueRef(issue));
      await this.post({ title: failure.title, text }, true);
    });
  }

  /** What fails changed: a comment, and the title that says what fails now. */
  async changed(issue, failure) {
    await this.guard(async () => {
      await this.github("POST", `/issues/${issue.number}/comments`, {
        body: `What fails changed. ${failure.what}\n\n${failure.hint}`,
      });
      await this.github("PATCH", `/issues/${issue.number}`, { title: failure.title });
      this.io.log(`Commented on issue #${issue.number}: ${failure.title}`);
    });
  }

  /**
   * Whether the unlock job didn't fail in the run before this one, for an issue that says it did.
   * The check can't read earlier runs, and editing the issue in each would tell everyone who
   * follows it, so its own `eyes` reaction, which tells nobody, keeps count: each run that finds
   * the data locked leaves it, and that run's unlock job takes it away when it fails. Every workflow
   * that uses `GITHUB_TOKEN` has the same login, so another one's `eyes` on this issue counts as the
   * check's own: that costs one wrong title, and the next failure puts it right.
   */
  async unlockStopsFailing(issue) {
    let stopped = false;
    await this.guard(async () => {
      stopped = await this.takeEyes(issue);
      if (!stopped) {
        await this.github("POST", `/issues/${issue.number}/reactions`, { content: "eyes" });
      }
    });
    return stopped;
  }

  /** The unlock job failed again: the issue stays as it is, also in the next run. */
  async unlockFailedAgain(issue) {
    await this.guard(() => this.takeEyes(issue));
  }

  /** Removes the check's own `eyes` reaction; false when there was none. */
  async takeEyes(issue) {
    const path = `/issues/${issue.number}/reactions`;
    const reactions = await this.github("GET", `${path}?content=eyes&per_page=100`);
    const own = reactions.find((each) => each.user?.login === "github-actions[bot]");
    if (own === undefined) return false;
    await this.github("DELETE", `${path}/${own.id}`);
    return true;
  }

  async close(issue, key, sentence, reason = "not_planned") {
    await this.guard(async () => {
      await this.github("POST", `/issues/${issue.number}/comments`, { body: sentence });
      await this.github("PATCH", `/issues/${issue.number}`, {
        state: "closed",
        state_reason: reason,
      });
      this.io.log(`Closed issue #${issue.number}: ${sentence}`);
      const title = `OpsCrew check: ${reason === "completed" ? "resolved" : "closed"}, ${describe(key)}`;
      await this.post({ title, text: `${sentence}\n${this.issueRef(issue)}` }, false);
    });
  }

  /** Runs one issue's change; a failing call is reported and the run goes on. */
  async guard(change) {
    try {
      await change();
    } catch (error) {
      this.ok = false;
      this.io.log(`::error::${errorText(error)}`);
    }
  }

  issueRef(issue) {
    return `Issue #${issue.number} in ${this.env.GITHUB_REPOSITORY}.`;
  }

  /** Posts `message` to the webhook check.json names, cut to its limit; never prints its address. */
  async post(message, opening) {
    const kind = this.io.config.webhook;
    const url = this.env.OPSCREW_CHECK_WEBHOOK;
    if (kind === undefined || !url) return;
    const text = `${message.title}\n${message.text}`;
    let init;
    if (kind === "slack") {
      init = json({ text: cut(text, WEBHOOK_LIMITS.slack) });
    } else if (kind === "discord") {
      init = json({ content: cut(text, WEBHOOK_LIMITS.discord), allowed_mentions: { parse: [] } });
    } else {
      const token = this.env.OPSCREW_CHECK_NTFY_TOKEN;
      init = {
        headers: {
          title: message.title,
          priority: opening ? "4" : "3",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: cutBytes(message.text, WEBHOOK_LIMITS.ntfy),
      };
    }
    let why;
    try {
      const response = await this.io.fetch(url, {
        method: "POST",
        ...init,
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (response.ok) return;
      why = `HTTP ${response.status}`;
    } catch (error) {
      why = errorCode(error);
    }
    this.ok = false;
    this.io.log(`::error::The ${kind} webhook failed (${why}).`);
  }
}

/** A GitHub API failure: `status` is the HTTP status, absent when GitHub wasn't reached. */
class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** The text of a new issue, or of its webhook post with `ref`, where to find the issue. */
function openingText(failure, now, ref) {
  return `${failure.what}\n\nSince ${utc(now)}.\n\n${failure.hint}${ref === undefined ? "" : `\n${ref}`}`;
}

/** `2026-11-07 03:00 UTC`. */
function utc(date) {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function json(value) {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

/** `text` cut to `limit` characters. */
function cut(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** `text` cut to `limit` bytes of UTF-8, never inside a character. */
function cutBytes(text, limit) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= limit) return text;
  let end = limit - 3; // room for "…"
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${new TextDecoder().decode(bytes.slice(0, end))}…`;
}

/** The job summary: each result, and what the check could not do. */
async function writeSummary(io, results, paused, managed, issuesOff, lockedSnapshots) {
  if (io.summary === undefined) return;
  const lines = ["## OpsCrew check", ""];
  if (issuesOff) {
    lines.push(
      "Issues are turned off in this repository, so the check could not open any. Turn them on in Settings > General > Features.",
      "",
    );
  }
  for (const key of managed) {
    const pause = paused[environmentKey(key)];
    const failure = results.get(key);
    let state = "not checked (see the log)";
    if (pause !== undefined) state = `paused: ${pauseText(pause)}`;
    else if (lockedSnapshots?.has(key)) state = "locked";
    else if (failure) state = `failed: ${failure.what}`;
    else if (failure === null) state = "passed";
    lines.push(`- ${key}: ${state}`);
  }
  await io.summary(`${lines.join("\n")}\n`);
}

/** A Node error code (`ECONNREFUSED`, `CERT_HAS_EXPIRED`), `TIMEOUT`, or `UNKNOWN`: nothing else. */
function errorCode(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "TIMEOUT";
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : "UNKNOWN";
}

function errorText(error) {
  return error instanceof GitHubError
    ? error.message
    : `An error stopped the check (${errorCode(error)}).`;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function gigabytes(bytes) {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/** How long an issue was open, in minutes, hours and days. */
function duration(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${plural(hours, "hour")} ${plural(minutes % 60, "minute")}`;
  return `${plural(Math.floor(hours / 24), "day")} ${plural(hours % 24, "hour")}`;
}

/** The days the certificate of `hostname` has left (negative once expired), read on port 443. */
export function tlsDaysLeft(hostname, timeoutMs) {
  return new Promise((resolve, reject) => {
    // Only the expiry is read here: whether the certificate is trusted is the HTTPS check's.
    const socket = connect(
      { host: hostname, port: 443, servername: hostname, rejectUnauthorized: false },
      () => {
        const validTo = Date.parse(socket.getPeerCertificate().valid_to);
        socket.end();
        if (Number.isNaN(validTo)) {
          reject(Object.assign(new Error("no certificate"), { code: "NO_CERTIFICATE" }));
        } else {
          resolve(Math.floor((validTo - Date.now()) / DAY_MS));
        }
      },
    );
    socket.setTimeout(timeoutMs, () =>
      socket.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })),
    );
    socket.on("error", reject);
  });
}

/**
 * The server's answer over SSH with the check key, which it answers with CHECK_COMMAND whatever is
 * asked. The key and the known hosts go into files only this user can read, in the job's
 * temporary folder, removed afterwards.
 */
export async function sshRead(server, key) {
  const dir = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "opscrew-check-"));
  const keyFile = join(dir, "key");
  const knownHosts = join(dir, "known_hosts");
  try {
    await writeFile(keyFile, key.endsWith("\n") ? key : `${key}\n`, { mode: 0o600 });
    await writeFile(knownHosts, `${server.knownHosts.trim()}\n`, { mode: 0o600 });
    return await exec("ssh", [
      "-i",
      keyFile,
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${knownHosts}`,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=20",
      "-p",
      String(server.port),
      `${server.user}@${server.host}`,
      "df",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * CHECK_COMMAND on this machine: the server's own runner, which runs as the deploy user, whose
 * scheduled snapshots' logs are.
 */
export function localRead(standby = false) {
  return exec("sh", ["-c", standby ? STANDBY_CHECK_COMMAND : CHECK_COMMAND]);
}

/** Runs a program and resolves its output; a failure carries only its exit code. */
function exec(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 60_000 }, (error, stdout) => {
      if (error === null) {
        resolve(stdout);
        return;
      }
      let code = error.code; // ENOENT when the program is missing
      if (error.killed) code = "ETIMEDOUT";
      else if (typeof code === "number") code = `EXIT_${code}`;
      reject(Object.assign(new Error(`${file} failed`), { code }));
    });
  });
}

// Only when this file is the program, never inside another one that bundles it (OpsCrew's CLI
// imports scheduledFailed and scheduledLog).
if (
  process.argv[1] &&
  import.meta.url.endsWith("/check.mjs") &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const config = JSON.parse(await readFile(new URL("./check.json", import.meta.url), "utf8"));
  process.exitCode = await run(process.env, {
    config,
    argv: process.argv.slice(2),
    fetch,
    tlsDaysLeft,
    ssh: sshRead,
    local: localRead,
    // The workflow runs it from the checkout's root.
    repoFile: (path) =>
      readFile(path, "utf8").catch((error) => {
        if (error?.code === "ENOENT") return undefined;
        throw error;
      }),
    pods: () => readFile(join(process.env.RUNNER_TEMP || tmpdir(), "opscrew-pods.json"), "utf8"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    log: (line) => console.log(line),
    summary: process.env.GITHUB_STEP_SUMMARY
      ? (text) => appendFile(process.env.GITHUB_STEP_SUMMARY, text)
      : undefined,
    output: process.env.GITHUB_OUTPUT
      ? (text) => appendFile(process.env.GITHUB_OUTPUT, text)
      : undefined,
  });
}
