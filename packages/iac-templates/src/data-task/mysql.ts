import { PRELUDE } from "./common";

/**
 * A MySQL dump of a database with nothing in it. MySQL loads a dump in the place of what is there,
 * and has nothing to go back to afterwards: loading this one is how a copy goes away. Its version is
 * the oldest server's that OpsCrew loads into, since none takes a newer one's dump.
 */
export const EMPTY_MYSQL_DUMP = `-- MySQL dump 10.13  Distrib 8.0.0, for Linux (x86_64)
--
-- Host: localhost    Database: app
-- ------------------------------------------------------
-- Server version\t8.0.0
-- Dump completed
`;

/**
 * The data task on MySQL, which can't rename a database: a copy or a load locks the app's user out,
 * empties the database, loads it and lets the user in again (plan.md decision 4).
 *
 * The app and the task share one user, so its lock must never be the last word: before it, the task
 * makes the user `opscrew_data`, with the same password, which can only read the database and undo
 * the lock. Its comment says whose run it is, how far it came, and the database's character set and
 * collation: `<run>:locked:…` (nothing is changed), `<run>:emptied:…` or `<run>:ready:…`. `finish`
 * removes it. The load itself runs in a connection the app's user opened before the lock, so what it
 * makes belongs to that user.
 *
 * From `emptied` to `ready` nothing lets the app in. A run that goes on from there needs the app's
 * user all the same, so it opens the lock with a password that only this run knows, and gives the user
 * its own back with the lock, before it loads.
 *
 * The copy is a running server, whose events would go on writing between the count and the dump. So
 * their text is kept there as it is (`opscrew_data_events`, for the run after a cut one), they are
 * turned off, and its tables are locked for as long as the task runs. On the live server the events
 * come last, once the rows are compared, or they would write before it.
 *
 * Before anything of the live database goes, the source's tables, views, triggers and routines are
 * loaded without their rows into `opscrew_data_try`: what can't be loaded there stops the run while the
 * app still has all it had.
 */
export const MYSQL_SCRIPT = `${PRELUDE}${String.raw`
export MYSQL_PWD="$DATA_PASSWORD"
keeper=opscrew_data
try=opscrew_data_try
kept=opscrew_data_events
# What a connection that only holds something says, so that the server knows it is there.
beat="DO 1;"
opening=
# Nothing the server sets ends a connection of this script's or cuts what it reads. A wait for a lock
# has an end: a FLUSH TABLES waits for the ones held here.
session="SET SESSION wait_timeout = 86400, SESSION interactive_timeout = 86400, SESSION net_read_timeout = 86400, SESSION net_write_timeout = 86400, SESSION max_execution_time = 0, SESSION lock_wait_timeout = 300, SESSION innodb_lock_wait_timeout = 300, SESSION sql_big_selects = 1, SESSION sql_select_limit = 18446744073709551615, SESSION autocommit = 1, SESSION transaction_read_only = 0"
# The password of the app's user now: its own, or one that lets in this run alone.
key=$DATA_PASSWORD
err="$work/err"
: > "$err"

client() {
  program=$1
  shift
  "$program" --no-defaults --protocol=TCP --ssl-mode=REQUIRED --init-command="$session" --default-character-set=utf8mb4 "$@"
}
# SQL from stdin as the user $1 on the live instance; as the app's on the one a copy comes from.
as() {
  user=$1
  shift
  client mysql --connect-timeout=15 -N -B -h "$DATA_HOST" -P "$DATA_PORT" -u "$user" "$@" 2> "$err"
}
live() (
  MYSQL_PWD=$key
  as "$DATA_USER" "$@"
)
origin() { client mysql --connect-timeout=15 -N -B -h "$DATA_SOURCE_HOST" -P "$DATA_SOURCE_PORT" -u "$DATA_USER" "$@" 2> "$err"; }
dumped() {
  client mysqldump --max-allowed-packet=1G --single-transaction --quick --routines --triggers --hex-blob --no-tablespaces --set-gtid-purged=OFF -u "$DATA_USER" "$@"
}

# The character set of the live database, as SQL names it.
charset_of() { live << SQL
SELECT CONCAT('CHARACTER SET ', DEFAULT_CHARACTER_SET_NAME, ' COLLATE ', DEFAULT_COLLATION_NAME) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$DATA_NAME';
SQL
}

# $1: live, origin or keep; $2: the database; $3: the file for its counts.
tally() {
  { cat << SQL
SET SESSION group_concat_max_len = 1048576;
SELECT CONCAT('SELECT ''', MD5(TABLE_NAME), ''', COUNT(*) FROM \`', REPLACE(TABLE_SCHEMA, '\`', '\`\`'), '\`.\`', REPLACE(TABLE_NAME, '\`', '\`\`'), '\`;')
FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$(quoted "$2")' AND TABLE_TYPE = 'BASE TABLE';
SQL
  } | "$1" --raw > "$work/counting" && "$1" < "$work/counting" > "$3.all" && sort "$3.all" > "$3"
}
counts() { tally "$@" || broke "$err"; }
keep() { as "$keeper" "$@"; }
# $1 inside a string of SQL.
quoted() { printf %s "$1" | sed "s/[\\\\']/\\\\&/g"; }
size() { "$1" << SQL
SET SESSION information_schema_stats_expiry = 0;
SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$DATA_NAME';
SQL
}
others() { live << SQL
SET SESSION information_schema_stats_expiry = 0;
SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA <> '$DATA_NAME';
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

# One job at a time: another one waits a little and stops. Without a word from this script the server
# ends the lock after two minutes.
alone() {
  step=alone
  ours=0
  for who in live keep; do
    holds "$work/alone" "SET SESSION wait_timeout = 120; SELECT CONCAT('lock ', COALESCE(GET_LOCK('opscrew_data', 15), 0), ' ', CONNECTION_ID());" "$who" --unbuffered --skip-reconnect
    ! waits_for '^lock ' "$work/alone" || break
  done
  case "$(head -n 1 "$work/alone")" in
    "lock 1 "*) ours=$(sed -n '1s/^lock 1 //p' "$work/alone") ;;
    "lock "*) fail other-job ;;
    # Neither gets in: this says why.
    *) look; broke "$work/alone.err" ;;
  esac
}

# Sets state and charset to what the keeper's comment says, and locked and app to how the app is.
look() {
  step=look
  locked=no
  if me=$(echo "SELECT CURRENT_USER();" | live); then
    app=in
  else
    refused=$(reason "$err")
    case "$refused" in locked | login) ;; *) broke "$err" ;; esac
    cp "$err" "$work/refused"
    locked=yes
  fi
  state=- charset=
  if noted=$(echo "SELECT ATTRIBUTE ->> '$.comment' FROM information_schema.USER_ATTRIBUTES WHERE USER = '$keeper' AND HOST = '%';" | keep); then
    # Anything else there isn't ours, and is no state of a run.
    case "$noted" in *:locked:* | *:emptied:* | *:ready:*) state=$(echo "$noted" | cut -d : -f 1,2) ;; esac
    charset=$(echo "$noted" | sed -nE 's/^[A-Za-z0-9_-]+:[a-z]+:([a-z0-9_]+):([a-z0-9_]+)$/CHARACTER SET \1 COLLATE \2/p')
  elif [ "$locked" = yes ]; then
    [ "$refused" = login ] || app=out
    fail "$refused" "$work/refused"
  fi
  [ "$locked" = yes ] || return 0
  # Refused by its password, the user is as a run left it that was cut with a password of its own.
  case "$refused $state" in
    "locked "* | "login "*:emptied) app=out ;;
    *) fail "$refused" "$work/refused" ;;
  esac
}
# For the jobs that only read: stops when what they would read isn't the app's whole data.
readable() {
  look
  [ "$locked" = no ] || fail locked "$work/refused"
  case "$state" in *:emptied) fail unfinished ;; esac
}
# How far a run came: "loaded" is what the app has, or gets as soon as it is let in.
job_look() {
  look
  at=- back=yes free=yes who=-
  case "$state" in
    *:locked) at=part ;;
    *:emptied) at=part back=no ;;
    *:ready) at=loaded back=no free=no ;;
  esac
  [ "$state" = - ] || who=\${state%:*}
  has=- held=-
  step=space
  if [ "$locked" = no ]; then
    has=$(size live) || broke "$err"
    held=$(others) || broke "$err"
  fi
  say "done job=look run=$who at=$at app=$app back=$back free=$free bytes=$has others=$held"
}
note() { echo "ALTER USER '$keeper'@'%' COMMENT '$DATA_RUN:$1:$(echo "$charset" | cut -d " " -f 3,5 | tr " " :)';"; }
let_in() {
  keep << SQL || { app=out; broke "$err"; }
ALTER USER '$DATA_USER'@'%' ACCOUNT UNLOCK;
SQL
  locked=no
  app=in
}
# Stops when the server, asked by $1, wouldn't take the app's own password back.
forgets() {
  step=password
  strict=$(echo "SELECT @@GLOBAL.password_history + @@GLOBAL.password_reuse_interval;" | "$1") || broke "$err"
  own=$(echo "SHOW CREATE USER CURRENT_USER();" | "$1") || broke "$err"
  case "$strict $own" in "0 "*"PASSWORD HISTORY "[1-9]* | "0 "*"PASSWORD REUSE INTERVAL "[1-9]* | [1-9]*) fail password-rules ;; esac
}
# The app's user for this run alone, on a database that isn't whole; shut puts back its password and
# the lock, at the latest when the run ends.
hide() {
  app=out
  forgets keep
  step=lock
  key="Aa1!$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  keep << SQL || broke "$err"
ALTER USER '$DATA_USER'@'%' IDENTIFIED BY '$key' ACCOUNT UNLOCK;
SQL
}
shut() {
  keep << SQL && key=$DATA_PASSWORD
ALTER USER '$DATA_USER'@'%' IDENTIFIED BY '$(quoted "$DATA_PASSWORD")' ACCOUNT LOCK;
SQL
}
leave() { [ "$key" = "$DATA_PASSWORD" ] || shut; }

# What has to hold before anything is changed: $1 is the source's version, $2 its size, $3 whether it
# has triggers or functions.
may_load() {
  step=versions
  to=$(version live) || broke "$err"
  [ "$to" -ge "$1" ] || fail newer-engine
  # The user as the server knows it: only one from everywhere has a lock of its own here.
  [ "$me" = "$DATA_USER@%" ] || fail bad-user
  forgets live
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
  held=$(others) || broke "$err"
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
  # Never lock the app's user out unless this one gets in, and may let it in again.
  echo "ALTER USER '$DATA_USER'@'%' ACCOUNT UNLOCK;" | keep > /dev/null || broke "$err"
}

# Locks the app's user out and ends its connections, but $1 (the load's own, and the one that holds
# this job's lock).
lock_out() {
  its=
  [ "$key" = "$DATA_PASSWORD" ] || its="IDENTIFIED BY '$(quoted "$DATA_PASSWORD")'"
  {
    echo "ALTER USER '$DATA_USER'@'%' $its ACCOUNT LOCK;"
    echo "SELECT CONCAT('KILL ', ID, ';') FROM information_schema.PROCESSLIST WHERE USER = '$DATA_USER' AND ID NOT IN (CONNECTION_ID(), $1);"
    echo "SELECT 'listed';"
    waits_for '^listed$' "$work/lock"
    grep '^KILL ' "$work/lock"
  } | (
    MYSQL_PWD=$key
    client mysql --force --unbuffered --connect-timeout=15 -N -B -h "$DATA_HOST" -P "$DATA_PORT" -u "$DATA_USER"
  ) > "$work/lock" 2> "$work/lock.err"
  key=$DATA_PASSWORD
  if echo "SELECT 1;" | live > /dev/null; then return 1; fi
  grep -q "Account is locked" "$err"
}

# The data for the database $1: a dump names the one it came from where a routine has another
# character set. For an instance that doesn't have those users, also without who made it. mysqldump
# writes a row's line breaks as \n, so no line of data starts another statement.
tick=$(printf '\140')
suited() {
  to_name=$1
  set --
  [ "$DATA_OWNERS" = keep ] || set -- -e "/^INSERT INTO /!s/DEFINER=$tick[^$tick]*$tick@$tick[^$tick]*$tick//g"
  # Within a routine or an event only a whole statement is the dump's own.
  sed "$@" -e '/^DELIMITER ;;/,/^DELIMITER ;$/{' -e '/ ;;$/!b' -e '}' -e "s/^ALTER DATABASE $tick[^$tick]*$tick /ALTER DATABASE $tick$to_name$tick /"
}
# A dump without its rows, whose events never run. A routine may have such lines of its own.
bare() {
  awk '
    /^DELIMITER ;;/ { inside = 1 }
    /^DELIMITER ;$/ { inside = 0 }
    !inside && /^(INSERT|REPLACE) / { next }
    /^\/\*!50106 CREATE\*\/ .* EVENT / { sub(/ PRESERVE ENABLE /, " PRESERVE DISABLE ") }
    { print }'
}

drop_try() { echo "DROP DATABASE IF EXISTS $try;" | live; }
# Whether what $@ prints can be loaded here at all, before anything is changed.
proved() {
  step=schema
  drop_try || broke "$err"
  echo "CREATE DATABASE $try;" | live || broke "$err"
  rm -f "$work/made"
  { "$@" 2> "$work/made.err" && : > "$work/made"; } | suited "$try" | bare | live "$try" > /dev/null
  loads=$?
  cp "$err" "$work/try.err"
  drop_try || broke "$err"
  [ -e "$work/made" ] || source_broke "$work/made.err"
  [ "$loads" = 0 ] || broke "$work/try.err"
  [ -e "$work/made" ] || broke "$work/made.err"
}

# What the load's connection is sent, for the producer in $@. Stopping without the last line keeps
# the app's user out, and leaves the keeper's comment at the last step.
sent() {
  echo "SELECT CONCAT('id ', CONNECTION_ID());"
  waits_for '^id ' "$work/load" || return 1
  if [ -e "$work/alone.ended" ]; then
    cat "$work/alone.err" > "$work/made.err"
    return 1
  fi
  if ! lock_out "$(sed -n 's/^id //p' "$work/load"), $ours"; then
    : > "$work/open"
    return 1
  fi
  note emptied
  cat "$work/anew"
  "$@" 2> "$work/made.err" > "$work/pipe" &
  suited "$DATA_NAME" < "$work/pipe"
  wait "$!" || return 1
  if [ -e "$work/events" ]; then
    # However long the last rows take, and while the connection lives.
    echo "SELECT 'rows';"
    waits_for '^rows$' "$work/load" 999999999 || return 1
    if ! tally keep "$DATA_NAME" "$work/after"; then
      cat "$err" > "$work/made.err"
      return 1
    fi
    if ! same "$work/before" "$work/after"; then
      : > "$work/differs"
      return 1
    fi
    suited "$DATA_NAME" < "$work/events"
  fi
  echo "SELECT 'loaded';"
}

# Empties the database and fills it with what $@ prints. A copy's rows are held against the counts in
# $work/before, and only then come its events, from $work/events.
replace() {
  # What a cut run emptied may be gone, or not yet as it was: its comment knows.
  case "$state" in
    *:emptied) starts=emptied ;;
    *)
      starts=locked
      charset=$(charset_of) || broke "$err"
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
  # Until the server says otherwise.
  app=out
  sent "$@" | (
    MYSQL_PWD=$key
    client mysql --unbuffered --connect-timeout=15 --max-allowed-packet=1G -N -B -h "$DATA_HOST" -P "$DATA_PORT" -u "$DATA_USER"
    its=$?
    : > "$work/load.ended"
    exit "$its"
  ) > "$work/load" 2> "$work/load.err"
  ended=$?
  leave || broke "$err"
  step=compare
  [ ! -e "$work/differs" ] || fail other-counts "" "$(totals "$work/after")"
  step=load
  if [ -e "$work/open" ]; then
    step=lock
    [ "$starts" = emptied ] || let_in
    broke "$work/lock.err"
  fi
  if [ "$ended" -ne 0 ] || ! grep -q '^loaded$' "$work/load"; then
    look
    # Cut before the database was emptied, the app has all it had.
    if [ "$state $locked" = "$DATA_RUN:locked yes" ]; then let_in; fi
    step=load
    source_broke "$work/made.err"
    [ ! -s "$work/load.err" ] || broke "$work/load.err"
    broke "$work/made.err"
  fi
}
opened() {
  still_alone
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
  case "$state" in
    *:ready) fail other-run ;;
    # Only a whole load lets the app in again.
    *:emptied) hide ;;
    *) [ "$locked" = no ] || let_in ;;
  esac
  me=$(echo "SELECT CURRENT_USER();" | live) || broke "$err"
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
  readable
  step=read
  has_database live || fail no-database
  live --raw << SQL > "$work/names" || broke "$err"
SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema', 'innodb', 'tmp', '$try');
SQL
  databases=0
  : > "$work/every"
  while IFS= read -r name; do
    # Reads every row whole; the counts alone may come from an index.
    dumped --events -h "$DATA_HOST" -P "$DATA_PORT" -- "$name" 2> "$err" > /dev/null || broke "$err"
    counts live "$name" "$work/one"
    cat "$work/one" >> "$work/every"
    databases=$((databases + 1))
    shown=$name
    plain "$name" || shown=other
    say "count of=live database=$shown $(totals "$work/one")"
  done < "$work/names"
  say "done job=check databases=$databases $(totals "$work/every")"
}

from_copy() { dumped -h "$DATA_SOURCE_HOST" -P "$DATA_SOURCE_PORT" "$@" "$DATA_NAME"; }
without_rows() { from_copy --no-data && cat "$work/events"; }
# Stops everything that writes to the copy by itself, and leaves the events' text in $work/events as it
# was when the first run came.
stilled() {
  has=$(echo "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$kept' AND TABLE_NAME = 'kept';" | origin) || broke "$err"
  : > "$work/events"
  [ "$has" = 0 ] || echo "SELECT body FROM $kept.kept;" | origin --raw > "$work/events" || broke "$err"
  if [ ! -s "$work/events" ]; then
    # It looks at the views too, and stops at one that no longer works.
    step=schema
    from_copy --events --no-data --no-create-info --skip-triggers --skip-routines > "$work/events" 2> "$err" || broke "$err"
    step=source
    origin << SQL || broke "$err"
CREATE DATABASE IF NOT EXISTS $kept;
CREATE TABLE IF NOT EXISTS $kept.kept (id INT PRIMARY KEY, body LONGBLOB NOT NULL);
INSERT INTO $kept.kept VALUES (1, x'$(od -An -v -tx1 < "$work/events" | tr -d ' \n')');
SQL
  fi
  # Those of other databases too. One that stays on only waits for the lock below.
  origin --raw << SQL > "$work/off" || broke "$err"
SELECT CONCAT('ALTER EVENT \`', REPLACE(EVENT_SCHEMA, '\`', '\`\`'), '\`.\`', REPLACE(EVENT_NAME, '\`', '\`\`'), '\` DISABLE;')
FROM information_schema.EVENTS WHERE STATUS = 'ENABLED' AND EVENT_SCHEMA NOT IN ('mysql', 'sys');
SQL
  origin --force < "$work/off" || :
  origin --raw << SQL > "$work/still.sql" || broke "$err"
SET SESSION group_concat_max_len = 16777216;
SELECT CONCAT('LOCK TABLES ', GROUP_CONCAT('\`', REPLACE(TABLE_SCHEMA, '\`', '\`\`'), '\`.\`', REPLACE(TABLE_NAME, '\`', '\`\`'), '\` READ' SEPARATOR ', '), ';')
FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$DATA_NAME' AND TABLE_TYPE = 'BASE TABLE' HAVING COUNT(*) > 0;
SQL
  [ -s "$work/still.sql" ] || return 0
  holds "$work/still" "SET SESSION lock_wait_timeout = 240;
$(cat "$work/still.sql")
SELECT 'held';" origin --unbuffered --skip-reconnect
  waits_for '^held$' "$work/still" 1500 && return
  ! grep -q "Lock wait timeout" "$work/still.err" || fail busy-source
  broke "$work/still.err"
}

job_copy() {
  if resumed; then finished; return; fi
  step=source
  has_database origin || fail no-database
  cut=$(echo "SELECT COUNT(*) FROM information_schema.USER_ATTRIBUTES WHERE USER = '$keeper' AND ATTRIBUTE ->> '$.comment' LIKE '%:emptied:%';" | origin) || broke "$err"
  [ "$cut" = 0 ] || fail unfinished-source
  stilled
  bytes=$(size origin) || broke "$err"
  counts origin "$DATA_NAME" "$work/before"
  say "count of=source $(totals "$work/before") bytes=$bytes"
  from=$(version origin) || broke "$err"
  has=$(programs origin) || broke "$err"
  may_load "$from" "$bytes" "$has"
  proved without_rows
  replace from_copy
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
    /^DELIMITER ;;/ { inside = 1 }
    /^DELIMITER ;$/ { inside = 0 }
    !inside && /^(USE|CREATE DATABASE) / { names++ }
    /^CREATE TABLE / { tables++ }
    /^\/\*!50003 CREATE.* TRIGGER / || /^CREATE.* FUNCTION / { programs++ }
    END { print from + 0, tables + 0, programs + 0, names + 0 }' > "$work/holds"
  read -r from tables has names < "$work/holds"
  [ "$from" -gt 0 ] || fail other-engine
  # It would go into the database it names, whichever one it is sent to.
  [ "$names" = 0 ] || fail names-database
  may_load "$from" "$DATA_SOURCE_BYTES" "$has"
  proved text_of
  replace text_of
  step=compare
  counts keep "$DATA_NAME" "$work/after"
  [ "$(wc -l < "$work/after" | tr -d " ")" -ge "$tables" ] || fail other-counts "" "$(totals "$work/after")"
  opened
  finished
}

job_dump() {
  readable
  step=source
  has_database live || fail no-database
  bytes=$(size live) || broke "$err"
  counts live "$DATA_NAME" "$work/before"
  say "count of=live $(totals "$work/before") bytes=$bytes"
  step=space
  fits "$bytes"
  step=dump
  charset=$(charset_of) || broke "$err"
  rm -f "$work/made"
  # mysqldump leaves the database's own character set out of a dump of one.
  { echo "ALTER DATABASE $charset;" && dumped --events -h "$DATA_HOST" -P "$DATA_PORT" "$DATA_NAME" 2> "$err" && : > "$work/made"; } | case "$DATA_FILE" in *.gz) gzip ;; *) cat ;; esac > "$file" 2> "$work/file.err" || broke "$work/file.err"
  [ -e "$work/made" ] || broke "$err"
  # Read back: a full disk or bucket may say so only when the file is closed.
  text_of 2> "$err" | tail -n 1 | grep -q '^-- Dump completed' || fail cut-file "$err"
  wrote_file
  say "done job=dump $(totals "$work/before") bytes=$bytes"
}

# Takes away what a run left beside the app's own.
tidy() {
  live << SQL || broke "$err"
DROP DATABASE IF EXISTS $try;
DROP USER IF EXISTS '$keeper'@'%';
SQL
}

job_finish() {
  look
  step=finish
  case "$state" in
    "-" | "$DATA_RUN:ready") ;;
    "$DATA_RUN:"*) fail unfinished ;;
    *) fail other-run ;;
  esac
  [ "$locked" = no ] || let_in
  tidy
  say "done job=finish"
}

job_undo() {
  look
  step=undo
  back=yes
  case "$state" in
    "-") back=no ;;
    "$DATA_RUN:locked") ;;
    "$DATA_RUN:"*) fail no-way-back ;;
    *) fail other-run ;;
  esac
  [ "$locked" = no ] || let_in
  tidy
  say "done job=undo back=$back"
}

say "start job=$DATA_JOB"
# A check changes nothing and waits for nobody.
[ "$DATA_JOB" = check ] || alone
"job_$DATA_JOB"
`.replaceAll("\\${", "${")}`;
