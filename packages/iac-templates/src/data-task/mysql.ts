import { PRELUDE } from "./common";

/**
 * The data task on MySQL, which can't rename a database: a copy or a load locks the app's user out,
 * empties the database, loads it and lets the user in again (plan.md decision 4).
 *
 * The app and the task share one user, so its lock must never be the last word: before it, the task
 * makes the user `opscrew_data`, with the same password, which can only read the database and undo
 * the lock. Its comment says whose run it is, how far it came, and the database's character set and
 * collation: `<run>:locked:…` (nothing is changed), `<run>:emptied:…` or `<run>:ready:…`. `finish`
 * removes it. The load itself runs in a
 * connection the app's user opened before the lock, so what it makes belongs to that user.
 */
export const MYSQL_SCRIPT = `${PRELUDE}${String.raw`
export MYSQL_PWD="$DATA_PASSWORD"
keeper=opscrew_data
err="$work/err"
: > "$err"

client() {
  program=$1
  shift
  "$program" --no-defaults --protocol=TCP --ssl-mode=REQUIRED --default-character-set=utf8mb4 "$@"
}
# SQL from stdin as the user $1 on the live instance; as the app's on the one a copy comes from.
as() {
  user=$1
  shift
  client mysql --connect-timeout=15 -N -B -h "$DATA_HOST" -P "$DATA_PORT" -u "$user" "$@" 2> "$err"
}
live() { as "$DATA_USER" "$@"; }
origin() { client mysql --connect-timeout=15 -N -B -h "$DATA_SOURCE_HOST" -P "$DATA_SOURCE_PORT" -u "$DATA_USER" "$@" 2> "$err"; }
dumped() {
  client mysqldump --single-transaction --quick --routines --events --triggers --hex-blob --no-tablespaces --set-gtid-purged=OFF -u "$DATA_USER" "$@"
}

# $1: live, origin or keep; $2: the database; $3: the file for its counts.
counts() {
  { cat << SQL
SET SESSION group_concat_max_len = 1048576;
SELECT CONCAT('SELECT ''', MD5(TABLE_NAME), ''', COUNT(*) FROM \`', REPLACE(TABLE_SCHEMA, '\`', '\`\`'), '\`.\`', REPLACE(TABLE_NAME, '\`', '\`\`'), '\`;')
FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$(quoted "$2")' AND TABLE_TYPE = 'BASE TABLE';
SQL
  } | "$1" --raw > "$work/counting" || broke "$err"
  "$1" < "$work/counting" > "$3.all" || broke "$err"
  sort "$3.all" > "$3"
}
keep() { as "$keeper" "$@"; }
# $1 inside a string of SQL.
quoted() { printf %s "$1" | sed "s/[\\\\']/\\\\&/g"; }
size() { "$1" << SQL
SET SESSION information_schema_stats_expiry = 0;
SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$DATA_NAME';
SQL
}
# The version as a number: 8.4 is 804.
version() { "$1" << 'SQL'
SELECT SUBSTRING_INDEX(VERSION(), '.', 1) * 100 + SUBSTRING_INDEX(SUBSTRING_INDEX(VERSION(), '.', 2), '.', -1);
SQL
}
has_database() {
  found=$("$1" << SQL
SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$DATA_NAME';
SQL
) || broke "$err"
  [ "$found" = 1 ]
}

# Sets state and charset to what the keeper's comment says, and locked to yes or no.
look() {
  step=look
  locked=no
  if ! me=$(echo "SELECT CURRENT_USER();" | live); then
    grep -q "Account is locked" "$err" || broke "$err"
    locked=yes
    app=out
  fi
  state=- charset=
  if noted=$(echo "SELECT ATTRIBUTE ->> '$.comment' FROM information_schema.USER_ATTRIBUTES WHERE USER = '$keeper' AND HOST = '%';" | keep); then
    # Anything else there isn't ours, and is no state of a run.
    state=$(echo "$noted" | cut -d : -f 1,2)
    charset=$(echo "$noted" | sed -nE 's/^[A-Za-z0-9_-]+:[a-z]+:([a-z0-9_]+):([a-z0-9_]+)$/CHARACTER SET \1 COLLATE \2/p')
  elif [ "$locked" = yes ]; then
    broke "$err"
  fi
}
note() { echo "ALTER USER '$keeper'@'%' COMMENT '$DATA_RUN:$1:$(echo "$charset" | cut -d " " -f 3,5 | tr " " :)';"; }
let_in() {
  keep << SQL || { app=out; broke "$err"; }
ALTER USER '$DATA_USER'@'%' ACCOUNT UNLOCK;
SQL
  locked=no
  app=in
}

# What has to hold before anything is changed: $1 is the source's version, $2 its size, $3 whether it
# has triggers or functions.
may_load() {
  step=versions
  to=$(version live) || broke "$err"
  [ "$to" -ge "$1" ] || fail newer-engine
  # The user as the server knows it: only one from everywhere has a lock of its own here.
  [ "$me" = "$DATA_USER@%" ] || fail bad-user
  step=triggers
  if [ "$3" -gt 0 ]; then
    trusted=$(live << 'SQL'
SELECT NOT @@log_bin OR @@log_bin_trust_function_creators
  OR (SELECT COUNT(*) > 0 FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE = 'SUPER' AND GRANTEE = CONCAT('''', REPLACE(CURRENT_USER(), '@', '''@'''), ''''));
SQL
) || broke "$err"
    [ "$trusted" = 1 ] || fail no-triggers
  fi
  step=space
  held=$(live << SQL
SET SESSION information_schema_stats_expiry = 0;
SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA <> '$DATA_NAME';
SQL
) || broke "$err"
  needs=$(awk -v a="$held" -v b="$(roomy "$2")" 'BEGIN { printf "%.0f", a + b }')
  ! more "$needs" "$DATA_DISK_BYTES" || fail no-space "" "needs=$needs disk=$DATA_DISK_BYTES"
}

make_keeper() {
  step=keeper
  live << SQL || broke "$err"
CREATE USER IF NOT EXISTS '$keeper'@'%' IDENTIFIED BY '$(quoted "$DATA_PASSWORD")';
ALTER USER '$keeper'@'%' IDENTIFIED BY '$(quoted "$DATA_PASSWORD")' ACCOUNT UNLOCK;
$(note "$1")
GRANT CREATE USER ON *.* TO '$keeper'@'%';
GRANT SELECT ON \`$DATA_NAME\`.* TO '$keeper'@'%';
SQL
  # Never lock the app's user out unless this one gets in.
  echo "SELECT 1;" | keep > /dev/null || broke "$err"
}

waits_for() {
  tries=0
  until grep -q "$1" "$2" 2> /dev/null; do
    tries=$((tries + 1))
    [ "$tries" -le 300 ] || return 1
    sleep 0.2
  done
}

# Locks the app's user out and ends its connections, but $1 (the load's own).
lock_out() {
  {
    echo "ALTER USER '$DATA_USER'@'%' ACCOUNT LOCK;"
    echo "SELECT CONCAT('KILL ', ID, ';') FROM information_schema.PROCESSLIST WHERE USER = '$DATA_USER' AND ID NOT IN (CONNECTION_ID(), $1);"
    echo "SELECT 'listed';"
    waits_for '^listed$' "$work/lock"
    grep '^KILL ' "$work/lock"
  } | client mysql --force --unbuffered --connect-timeout=15 -N -B -h "$DATA_HOST" -P "$DATA_PORT" -u "$DATA_USER" > "$work/lock" 2> "$work/lock.err"
  if echo "SELECT 1;" | live > /dev/null; then return 1; fi
  grep -q "Account is locked" "$err"
}

# The data without who made it, for an instance that doesn't have those users. mysqldump writes a
# row's line breaks as \n, so no line of data starts another statement.
tick=$(printf '\140')
unowned() {
  if [ "$DATA_OWNERS" = keep ]; then cat; else sed "/^INSERT INTO /!s/DEFINER=$tick[^$tick]*$tick@$tick[^$tick]*$tick//g"; fi
}

# What the load's connection is sent, for the producer in $@. Stopping without the last line keeps
# the app's user out, and leaves the keeper's comment at the last step.
sent() {
  echo "SELECT CONCAT('id ', CONNECTION_ID());"
  waits_for '^id ' "$work/load" || return 1
  if ! lock_out "$(sed -n 's/^id //p' "$work/load")"; then
    : > "$work/open"
    return 1
  fi
  note emptied
  cat "$work/anew"
  "$@" 2> "$work/made.err" > "$work/pipe" &
  unowned < "$work/pipe"
  wait "$!" || return 1
  echo "SELECT 'loaded';"
}

# Empties the database and fills it with what $@ prints; $work/before has the tables' counts.
replace() {
  # What a cut run emptied may be gone, or not yet as it was: its comment knows.
  case "$state" in
    *:emptied) starts=emptied ;;
    *)
      starts=locked
      charset=$(live << SQL
SELECT CONCAT('CHARACTER SET ', DEFAULT_CHARACTER_SET_NAME, ' COLLATE ', DEFAULT_COLLATION_NAME) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$DATA_NAME';
SQL
) || broke "$err"
      [ -n "$charset" ] || fail no-database
      ;;
  esac
  make_keeper "$starts"
  cat > "$work/anew" << SQL
DROP DATABASE IF EXISTS \`$DATA_NAME\`;
CREATE DATABASE \`$DATA_NAME\` $charset;
USE \`$DATA_NAME\`;
SQL
  step=load
  say "step load"
  mkfifo "$work/pipe"
  : > "$work/load"
  : > "$work/made.err"
  : > "$work/lock.err"
  sent "$@" | client mysql --unbuffered --connect-timeout=15 --max-allowed-packet=1G -N -B -h "$DATA_HOST" -P "$DATA_PORT" -u "$DATA_USER" > "$work/load" 2> "$work/load.err"
  ended=$?
  if [ -e "$work/open" ]; then
    step=lock
    let_in
    broke "$work/lock.err"
  fi
  if [ "$ended" -ne 0 ] || ! grep -q '^loaded$' "$work/load"; then
    look
    # Cut before the database was emptied, the app has all it had.
    if [ "$state" = "$DATA_RUN:locked" ]; then let_in; fi
    step=load
    [ ! -s "$work/load.err" ] || broke "$work/load.err"
    broke "$work/made.err"
  fi
  app=out
}
opened() {
  note ready | keep || broke "$err"
  let_in
}

# Goes on from where a run stopped: returns 1 when there is still something to load.
resumed() {
  look
  if [ "$state" = "$DATA_RUN:ready" ]; then
    [ "$locked" = no ] || let_in
    return 0
  fi
  if [ "$locked" = yes ]; then
    let_in
    me=$(echo "SELECT CURRENT_USER();" | live) || broke "$err"
  fi
  return 1
}

finished() {
  counts live "$DATA_NAME" "$work/now"
  say "count of=live $(totals "$work/now")"
  say "done job=$DATA_JOB $(totals "$work/now")"
}

# The triggers and functions of the database at $1.
programs() { "$1" << SQL
SELECT (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$DATA_NAME') + (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = '$DATA_NAME' AND ROUTINE_TYPE = 'FUNCTION');
SQL
}

job_check() {
  step=read
  has_database live || fail no-database
  live --raw << 'SQL' > "$work/names" || broke "$err"
SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema', 'innodb', 'tmp');
SQL
  databases=0
  : > "$work/every"
  while IFS= read -r name; do
    # Reads every row whole; the counts alone may come from an index.
    dumped -h "$DATA_HOST" -P "$DATA_PORT" -- "$name" 2> "$err" > /dev/null || broke "$err"
    counts live "$name" "$work/one"
    cat "$work/one" >> "$work/every"
    databases=$((databases + 1))
    shown=$name
    plain "$name" || shown=other
    say "count of=live database=$shown $(totals "$work/one")"
  done < "$work/names"
  say "done job=check databases=$databases $(totals "$work/every")"
}

job_copy() {
  if resumed; then finished; return; fi
  step=source
  has_database origin || fail no-database
  bytes=$(size origin) || broke "$err"
  counts origin "$DATA_NAME" "$work/before"
  say "count of=source $(totals "$work/before") bytes=$bytes"
  from=$(version origin) || broke "$err"
  has=$(programs origin) || broke "$err"
  may_load "$from" "$bytes" "$has"
  replace dumped -h "$DATA_SOURCE_HOST" -P "$DATA_SOURCE_PORT" "$DATA_NAME"
  step=compare
  counts keep "$DATA_NAME" "$work/after"
  same "$work/before" "$work/after" || fail other-counts "" "$(totals "$work/after")"
  opened
  finished
}

text_of() { case "$DATA_FILE" in *.gz) gunzip -c < "$file" ;; *) cat "$file" ;; esac; }

job_load() {
  if resumed; then finished; return; fi
  same_file
  text_of 2> "$err" | tail -n 1 | grep -q '^-- Dump completed' || fail cut-file
  text_of | awk '
    from == "" && /^-- Server version/ { split($4, v, "."); from = $4 ~ /MariaDB/ ? 0 : v[1] * 100 + v[2] }
    /^CREATE TABLE / { tables++ }
    /^\/\*!50003 CREATE.* TRIGGER / || /^CREATE.* FUNCTION / { programs++ }
    END { print from + 0, tables + 0, programs + 0 }' > "$work/holds"
  read -r from tables has < "$work/holds"
  [ "$from" -gt 0 ] || fail other-engine
  may_load "$from" "$DATA_SOURCE_BYTES" "$has"
  replace text_of
  step=compare
  counts keep "$DATA_NAME" "$work/after"
  [ "$(wc -l < "$work/after" | tr -d " ")" -ge "$tables" ] || fail other-counts "" "$(totals "$work/after")"
  opened
  finished
}

job_dump() {
  step=source
  has_database live || fail no-database
  bytes=$(size live) || broke "$err"
  counts live "$DATA_NAME" "$work/before"
  say "count of=live $(totals "$work/before") bytes=$bytes"
  step=space
  fits "$bytes"
  step=dump
  rm -f "$work/made"
  { dumped -h "$DATA_HOST" -P "$DATA_PORT" "$DATA_NAME" 2> "$err" && : > "$work/made"; } | case "$DATA_FILE" in *.gz) gzip ;; *) cat ;; esac > "$file" 2> "$work/file.err" || broke "$work/file.err"
  [ -e "$work/made" ] || broke "$err"
  # Read back: a full disk or bucket may say so only when the file is closed.
  text_of 2> "$err" | tail -n 1 | grep -q '^-- Dump completed' || fail cut-file "$err"
  wrote_file
  say "done job=dump $(totals "$work/before") bytes=$bytes"
}

job_finish() {
  look
  step=finish
  case "$state" in
    "-" | "$DATA_RUN:ready") ;;
    *) fail other-run ;;
  esac
  [ "$locked" = no ] || let_in
  live << SQL || broke "$err"
DROP USER IF EXISTS '$keeper'@'%';
SQL
  say "done job=finish"
}

job_undo() {
  look
  step=undo
  case "$state" in
    "-" | *:locked) ;;
    *) fail no-way-back ;;
  esac
  [ "$locked" = no ] || let_in
  live << SQL || broke "$err"
DROP USER IF EXISTS '$keeper'@'%';
SQL
  say "done job=undo"
}

say "start job=$DATA_JOB"
"job_$DATA_JOB"
`.replaceAll("\\${", "${")}`;
