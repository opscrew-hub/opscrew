/**
 * The data jobs of `ec2-ebs-mysql` and `ec2-ebs-mariadb` (feature 114): shell programs for the
 * database machine, which sign in as root through the container's own socket.
 */
import { AwsProviderError } from "./connector";
import { ALONE, DATA_TASK_MARK, quoted } from "./ec2-data-job";

const APP_USER = "opscrew";
/** Where a copy notes whose it is and how far it came: a database that the app can't read. */
const KEPT = "opscrew_data";
const TABLES = "TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED')";

/** What every program below starts with. */
function start(input: {
  readonly job: string;
  readonly run: string;
  readonly database: string;
  readonly container: string;
  readonly isMariaDb: boolean;
}): string {
  const { job, run, database, container, isMariaDb } = input;
  const client = isMariaDb ? "mariadb" : "mysql";
  const fresh = isMariaDb ? "" : "SET SESSION information_schema_stats_expiry = 0;";
  return `set -euo pipefail
STEP=look
COPY_CTR=
# SQL from stdin. What a load writes needs no second copy in the server's binary log.
live() { docker exec -i ${container} ${client} --protocol=socket -u root --init-command="SET SESSION sql_log_bin = 0" --default-character-set=utf8mb4 -N -B --raw "$@"; }
copied() { docker exec -i "$COPY_CTR" ${client} --protocol=socket -u root --default-character-set=utf8mb4 -N -B --raw "$@"; }
dumped() { docker exec "$COPY_CTR" ${isMariaDb ? "mariadb-dump" : "mysqldump --set-gtid-purged=OFF"} --protocol=socket -u root --default-character-set=utf8mb4 --max-allowed-packet=1G --single-transaction --quick --hex-blob --no-tablespaces "$@" ${database}; }
# Whether the app may sign in: asked, never supposed.
reaches() {
  ITS="$(echo "SHOW CREATE USER '${APP_USER}'@'%';" | live)" || return 1
  case "$ITS" in *" ACCOUNT LOCK"*) echo out ;; *) echo in ;; esac
}
# Stops with the word $1, and figures of its own in $2.
fail() {
  APP="$(reaches 2>/dev/null)" || APP=unknown
  echo "${DATA_TASK_MARK} failed job=${job} step=$STEP reason=$1 app=$APP\${2:+ $2}"
  exit 1
}
let_in() {
  echo "ALTER USER '${APP_USER}'@'%' ACCOUNT UNLOCK;" | live || return 1
  [ "$(reaches)" = in ]
}
# Locks the app out and ends the connections it has.
shut() {
  echo "ALTER USER '${APP_USER}'@'%' ACCOUNT LOCK;" | live || return 1
  [ "$(reaches)" = out ] || return 1
  for _i in $(seq 1 60); do
    LEFT="$(echo "SELECT CONCAT('KILL ', ID, ';') FROM information_schema.PROCESSLIST WHERE USER = '${APP_USER}';" | live)" || return 1
    [ -n "$LEFT" ] || return 0
    # One that has ended by itself since is an error here.
    printf '%s\\n' "$LEFT" | live --force >/dev/null 2>&1 || true
    sleep 0.5
  done
  return 1
}
# "<run> <how far>" in the database that $1 (live or copied) reads, "- -" for none.
state() {
  HAS="$(echo "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${KEPT}' AND TABLE_NAME = 'restore_state';" | "$1")" || return 1
  if [ "$HAS" = 0 ]; then echo "- -"; return 0; fi
  echo "SELECT COALESCE(MAX(CONCAT(whose, ' ', how_far)), '- -') FROM ${KEPT}.restore_state;" | "$1"
}
note() {
  live <<SQL
CREATE DATABASE IF NOT EXISTS ${KEPT};
CREATE TABLE IF NOT EXISTS ${KEPT}.restore_state (id TINYINT PRIMARY KEY, whose VARCHAR(64) NOT NULL, how_far VARCHAR(16) NOT NULL) ENGINE=InnoDB;
REPLACE INTO ${KEPT}.restore_state VALUES (1, '${run}', '$1');
SQL
}
# "<a table's name, hashed> <its rows>" for each.
counts() {
  "$1" <<'SQL' | "$1" | sort
SELECT CONCAT('SELECT ''', MD5(TABLE_NAME), ''', COUNT(*) FROM \`${database}\`.\`', REPLACE(TABLE_NAME, '\`', '\`\`'), '\`;')
FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${database}' AND ${TABLES};
SQL
}
totals() { printf '%s\\n' "$1" | awk 'NF { n++; rows += $2 } END { printf "tables=%d rows=%.0f", n, rows }'; }
# The size of the app's database for $2 "=", and of the server's others for "<>".
size() { echo "${fresh} SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA $2 '${database}';" | "$1"; }
there() { [ "$(echo "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${database}';" | "$1")" = 1 ]; }
WAS="$(state live)" || fail error
case "$WAS" in "- -" | *" emptied" | *" ready") ;; *) fail error ;; esac`;
}

/**
 * One job of the data task. MySQL can't rename a database, so a copy locks the app's user out,
 * empties its database, loads the copy's data in its place, compares both, and only then lets the
 * app in again: after a load that failed it stays out until the same run, started again, has ended
 * it.
 *
 * `findCopy` sets `COPY_CTR` to the restored copy's container; `undefined` when the job names none.
 */
export function mysqlDataTaskScript(input: {
  readonly job: string;
  readonly run: string;
  readonly database: string;
  /** The live container, quoted for a shell. */
  readonly container: string;
  readonly isMariaDb: boolean;
  readonly findCopy: string | undefined;
}): string {
  const { job, database, findCopy } = input;
  const run = input.run === "" ? "-" : input.run;
  if (!/^[A-Za-z0-9-]{1,60}$/.test(run)) {
    throw new AwsProviderError("INVALID_INPUT", "A run of the data task has no valid name.");
  }
  const begin = start({ ...input, run });
  const mine = quoted(`${run} ready`);
  const say = (text: string) => `echo "${DATA_TASK_MARK} ${text}"`;
  switch (job) {
    case "look":
      return `${begin}
[ "$WAS" != "- -" ] || there live || fail no-database
APP="$(reaches)" || fail error
BYTES="$(size live '=')" || fail error
OTHERS="$(size live '<>')" || fail error
case "$WAS" in
  "- -") HOW="run=- at=- app=$APP back=yes free=yes" ;;
  *" emptied") HOW="run=\${WAS% *} at=part app=$APP back=no free=yes" ;;
  *) HOW="run=\${WAS% *} at=loaded app=$APP back=no free=no" ;;
esac
${say("done job=look $HOW bytes=$BYTES others=$OTHERS")}`;
    case "check": {
      const from = findCopy === undefined ? "live" : "copied";
      return `${begin}
STEP=read
${findCopy ?? `COPY_CTR=${input.container}`}
WAS="$(state ${from})" || fail error
case "$WAS" in *" emptied") fail unfinished ;; esac
there ${from} || fail no-database
READ="$(counts ${from})" || fail error
# Reads every row whole; the counts alone may come from an index.
dumped --routines --triggers --events >/dev/null || fail error
${say(`count of=live database=${database} $(totals "$READ")`)}
${say('done job=check databases=1 $(totals "$READ")')}`;
    }
    case "copy":
      return `${begin}
${ALONE}
case "$WAS" in
  ${mine})
    # An earlier start of this run loaded all of it.
    STEP=open
    let_in || fail error
    NOW="$(counts live)" || fail error
    ${say('done job=copy $(totals "$NOW")')}
    exit 0 ;;
  *" ready") fail other-run ;;
esac
STEP=source
${findCopy ?? "fail unreachable"}
case "$(state copied)" in "- -" | *" ready") ;; *" emptied") fail unfinished-source ;; *) fail error ;; esac
there copied || fail no-database
BYTES="$(size copied '=')" || fail error
SOURCE="$(counts copied)" || fail error
${say('count of=source $(totals "$SOURCE") bytes=$BYTES')}
LIKE="$(echo "SELECT CONCAT('CHARACTER SET ', DEFAULT_CHARACTER_SET_NAME, ' COLLATE ', DEFAULT_COLLATION_NAME) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${database}';" | copied)" || fail error
# Reads all of it once before the app's own goes.
STEP=read
dumped --routines --triggers --events >/dev/null || fail error
STEP=space
HAS="$(size live '=')" || fail error
DISK="$(docker exec ${input.container} df -Pk /var/lib/mysql | awk 'NR == 2 { printf "%.0f %.0f", $3 * 1024, $2 * 1024 }')" || fail error
NEEDS="$(awk -v used="\${DISK% *}" -v has="$HAS" -v bytes="$BYTES" 'BEGIN { printf "%.0f", used - has + bytes * 1.25 + 268435456 }')"
awk -v needs="$NEEDS" -v disk="\${DISK#* }" 'BEGIN { exit (needs > disk) }' || fail no-space "needs=$NEEDS disk=\${DISK#* }"
STEP=lock
if ! shut; then
  # The app's data is whole, unless an earlier run emptied it.
  [ "$WAS" != "- -" ] || let_in || true
  fail error
fi
STEP=load
${say("step load")}
if ! note emptied; then
  [ "$WAS" != "- -" ] || let_in || true
  fail error
fi
echo "DROP DATABASE IF EXISTS ${database}; CREATE DATABASE ${database} $LIKE;" | live || fail error
dumped --routines --triggers | live --max-allowed-packet=1G ${database} || fail error
STEP=compare
NOW="$(counts live)" || fail error
[ "$NOW" = "$SOURCE" ] || fail other-counts
# Its events come last: they would write before the rows are compared.
STEP=load
dumped --events --no-data --no-create-info --skip-triggers | live --max-allowed-packet=1G ${database} || fail error
STEP=open
note ready || fail error
let_in || fail error
${say('count of=live $(totals "$NOW")')}
${say('done job=copy $(totals "$NOW")')}`;
    case "finish":
      return `${begin}
${ALONE}
STEP=finish
case "$WAS" in
  "- -") ;;
  ${mine})
    let_in || fail error
    echo "DROP DATABASE ${KEPT};" | live || fail error ;;
  ${quoted(`${run} emptied`)}) fail unfinished ;;
  *) fail other-run ;;
esac
${say("done job=finish")}`;
    case "undo":
      return `${begin}
${ALONE}
STEP=undo
case "$WAS" in
  # A run that was cut before it changed any data may have locked the app out.
  "- -") let_in || fail error ;;
  ${quoted(`${run} emptied`)} | ${mine}) fail no-way-back ;;
  *) fail other-run ;;
esac
${say("done job=undo back=no")}`;
    default:
      throw new AwsProviderError("INVALID_INPUT", `Unsupported ec2-ebs data job "${job}".`);
  }
}
