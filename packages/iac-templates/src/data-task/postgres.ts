import { PRELUDE } from "./common";

/**
 * The data task on PostgreSQL. A copy or a load goes into a database of its own in the live
 * instance, which takes the live one's name only once it is whole (plan.md decision 3), so the
 * names say how far a run came, and `opscrew:<run>:<state>` in its comment says whose it is:
 *
 * - `opscrew_data_new`: being loaded, or `ready`;
 * - `opscrew_data_old`: what the app had, until `finish` drops it or `undo` puts it back;
 * - `opscrew_data_base`: with `in-place`, the empty one a cut run left, for its owner and settings.
 *
 * The copy is a running server too, where a job of pg_cron or a subscription may go on writing, so its
 * count and its dumps all read one snapshot.
 *
 * With `in-place` the live one goes before its data is there, so the source's tables, views and
 * functions are loaded without their rows first: what can't be loaded stops the run while the app
 * still has all it had.
 */
export const POSTGRES_SCRIPT = `${PRELUDE}${String.raw`
export PGPASSWORD="$DATA_PASSWORD" PGUSER="$DATA_USER" PGCONNECT_TIMEOUT=15 PGAPPNAME=opscrew-data-task
export PGSSLMODE="\${PGSSLMODE:-require}" PGREQUIREAUTH="!password"
# Over what the server, the database and the user set, which a load copies too: nothing of theirs ends a
# connection of this script's.
export PGOPTIONS="-c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0 -c idle_session_timeout=0 -c tcp_user_timeout=0 -c default_transaction_read_only=off -c default_transaction_isolation=read\ committed -c client_min_messages=warning"
# PostgreSQL 16 doesn't know this one, and refuses a connection that names it. pg_dump turns it off itself.
opening="SELECT set_config(name, '0', false) FROM pg_settings WHERE name = 'transaction_timeout' \g /dev/null"
opened=
new=opscrew_data_new
old=opscrew_data_old
base=opscrew_data_base
# What a connection that only holds something says, so that both ends know that it is there.
beat="SELECT 1 WHERE false;"
# The copy's snapshot that a run reads, once it has one.
snapshot=
err="$work/err"
: > "$err"

# SQL from stdin on the database $1 of the live instance, or of the one a copy comes from.
conn() { printf "dbname='%s'" "$(printf %s "$1" | sed "s/[\\\\']/\\\\&/g")"; }
sql() {
  if [ -n "$opened" ]; then ask "$@"; else { printf '%s\n' "$opening" && cat; } | ask "$@"; fi
}
ask() { psql -X -q -At -F " " -v ON_ERROR_STOP=1 -v db="$DATA_NAME" -v run="$DATA_RUN" -v way="$DATA_WAY" "$@" 2> "$err"; }
live() { sql -h "$DATA_HOST" -p "$DATA_PORT" -d "$(conn "$1")"; }
origin() { sql -h "$DATA_SOURCE_HOST" -p "$DATA_SOURCE_PORT" -d "$(conn "$1")"; }

# Every table's rows, but those of an extension's own tables, which come with the extension.
cat > "$work/counts.sql" << 'SQL'
SET row_security = off;
SELECT format('SELECT %L, count(*) FROM ONLY %I.%I;', md5(format('%I.%I', n.nspname, c.relname)), n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND c.relpersistence <> 't'
  AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SQL
# $1: live or origin; $2: the database; $3: the file for its counts; $4: the snapshot to read, if any.
counts() {
  {
    [ -z "\${4:-}" ] || echo "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET TRANSACTION SNAPSHOT '$4';"
    cat "$work/counts.sql"
  } | "$1" "$2" > "$3.all" || broke "$err"
  sort "$3.all" > "$3"
}
# Sets snapshot to one of the database at $1 (live or origin), which a connection keeps.
snaps() {
  holds "$work/snapshot" "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();" "$1" "$DATA_NAME"
  waits_for '^[0-9A-F][0-9A-F-]*$' "$work/snapshot" || broke "$work/snapshot.err"
  snapshot=$(head -n 1 "$work/snapshot")
}
# Stops when the copy's snapshot is gone.
still_there() {
  [ -n "$snapshot" ] || return 0
  origin "$DATA_NAME" << SQL > /dev/null && return
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET TRANSACTION SNAPSHOT '$snapshot';
SQL
  broke "$err"
}
size() { "$1" "$2" << 'SQL'
SELECT pg_database_size(current_database());
SQL
}
version() { "$1" "$2" << 'SQL'
SELECT current_setting('server_version_num')::int / 10000;
SQL
}
extensions() { "$1" "$2" << 'SQL'
SELECT extname FROM pg_extension ORDER BY 1;
SQL
}

# "<the live one: open or closed> <new's comment> <old> <base> <live's comment>", "-" without one.
state() { live postgres << 'SQL'
SELECT coalesce((SELECT CASE WHEN datallowconn THEN 'open' ELSE 'closed' END FROM pg_database WHERE datname = :'db'), '-'),
  coalesce((SELECT coalesce(substring(shobj_description(oid, 'pg_database') FROM '^opscrew:[A-Za-z0-9_-]+:[a-z]+$'), 'none') FROM pg_database WHERE datname = 'opscrew_data_new'), '-'),
  coalesce((SELECT 'old' FROM pg_database WHERE datname = 'opscrew_data_old'), '-'),
  coalesce((SELECT 'base' FROM pg_database WHERE datname = 'opscrew_data_base'), '-'),
  coalesce((SELECT substring(shobj_description(oid, 'pg_database') FROM '^opscrew:[A-Za-z0-9_-]+:[a-z]+$') FROM pg_database WHERE datname = :'db'), '-');
SQL
}
# One job at a time: another one waits a little and stops. The server ends the lock with its
# connection, whose other end it asks for twice a minute.
alone() {
  step=alone
  holds "$work/alone" "SET lock_timeout = '15s'; SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3;
SELECT 'held' FROM pg_advisory_lock(104541);" live postgres
  waits_for '^held$' "$work/alone" && return
  ! grep -q "lock timeout" "$work/alone.err" || fail other-job
  broke "$work/alone.err"
}
look() {
  step=look
  found=$(state) || broke "$err"
  set -- $found
  is_live=$1 is_new=$2 is_old=$3 is_base=$4 live_is=$5
  case "$is_live $is_new$is_old$is_base" in
    open*) app=in ;;
    # A server that never had it has nothing of a run's either.
    "- ---") ;;
    *) app=out ;;
  esac
}
# For the jobs that only read: stops when what they would read isn't the app's whole data.
readable() {
  look
  [ "$app" != out ] || fail unfinished
}

# How many subscriptions and logical replication slots the live database has. Neither follows a
# database that gives its name away, and PostgreSQL drops none that has one.
replicates() { live postgres << 'SQL'
SELECT (SELECT count(*) FROM pg_subscription s JOIN pg_database d ON d.oid = s.subdbid WHERE d.datname = :'db')
  + (SELECT count(*) FROM pg_replication_slots WHERE database = :'db');
SQL
}

# How far a run came: "ready" is loaded and hasn't the app's name, "loaded" is what the app has.
job_look() {
  look
  [ "$is_live" != - ] || [ "$app" = out ] || fail no-database
  at=- back=yes free=yes who=$is_new
  if [ "$is_old $live_is" != "- -" ]; then
    at=loaded free=no who=$live_is
    [ "$is_old" = old ] || back=no
  else
    case "$is_new" in
      opscrew:*:ready) at=ready ;;
      -) ;;
      *) at=part ;;
    esac
    if [ "$is_live" = - ]; then
      back=no
      if [ "$at" = ready ]; then free=no; else at=part; fi
    fi
  fi
  case "$who" in opscrew:*) who=\${who#opscrew:} who=\${who%:*} ;; *) who=- ;; esac
  step=space
  sizes=$(live postgres << 'SQL'
SELECT coalesce(sum(pg_database_size(datname)) FILTER (WHERE datname = :'db'), 0),
  coalesce(sum(pg_database_size(datname)) FILTER (WHERE datname <> :'db'), 0)
FROM pg_database WHERE has_database_privilege(datname, 'CONNECT') AND datname <> 'opscrew_data_new';
SQL
) || broke "$err"
  uses=$(replicates) || broke "$err"
  also=
  [ "$uses" = 0 ] || also=" replicates=yes"
  if [ "$is_live" = open ]; then
    has=$(extensions live "$DATA_NAME") || broke "$err"
    has=$(printf '%s\n' "$has" | grep -vx plpgsql | tr -cd 'A-Za-z0-9_\n-' | tr '\n' , | sed 's/,$//')
    also="$also extensions=\${has:--}"
  fi
  say "done job=look run=$who at=$at app=$app back=$back free=$free bytes=\${sizes% *} others=\${sizes#* }$also"
}

# Makes the new, empty database as $1 is: encoding, locale, owner, rights and settings.
make_new() {
  step=make
  live postgres << 'SQL' > /dev/null || broke "$err"
DROP DATABASE IF EXISTS opscrew_data_new WITH (FORCE);
SQL
  live postgres << SQL > /dev/null || broke "$err"
\set like '$1'
$(cat "$work/new.sql")
SQL
}
cat > "$work/new.sql" << 'SQL'
SELECT format('CREATE DATABASE opscrew_data_new TEMPLATE template0 OWNER %I ENCODING %L LC_COLLATE %L LC_CTYPE %L%s',
  pg_get_userbyid(d.datdba), pg_encoding_to_char(d.encoding), d.datcollate, d.datctype,
  CASE j ->> 'datlocprovider'
    WHEN 'i' THEN format(' LOCALE_PROVIDER icu ICU_LOCALE %L', coalesce(j ->> 'datlocale', j ->> 'daticulocale'))
      || coalesce(format(' ICU_RULES %L', j ->> 'daticurules'), '')
    WHEN 'b' THEN format(' LOCALE_PROVIDER builtin BUILTIN_LOCALE %L', j ->> 'datlocale')
    ELSE '' END)
FROM pg_database d, to_jsonb(d) j WHERE d.datname = :'like'
\gexec
SELECT format('COMMENT ON DATABASE opscrew_data_new IS %L', 'opscrew:' || :'run' || ':loading')
\gexec
SELECT 'REVOKE ALL ON DATABASE opscrew_data_new FROM PUBLIC' FROM pg_database WHERE datname = :'like' AND datacl IS NOT NULL
\gexec
SELECT format('GRANT %s ON DATABASE opscrew_data_new TO %s%s', a.privilege_type,
  CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
  CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = :'like'
\gexec
SELECT format('BEGIN; SELECT set_config(%L, %L, false); %s SET %s FROM CURRENT; COMMIT; RESET %s;', s.name, s.value,
  CASE s.setrole WHEN 0 THEN 'ALTER DATABASE opscrew_data_new' ELSE format('ALTER ROLE %I IN DATABASE opscrew_data_new', pg_get_userbyid(s.setrole)) END, s.name, s.name)
FROM (SELECT r.setrole, split_part(c, '=', 1) AS name, substr(c, strpos(c, '=') + 1) AS value
  FROM pg_db_role_setting r JOIN pg_database d ON d.oid = r.setdatabase, unnest(r.setconfig) c
  WHERE d.datname = :'like') s
WHERE s.name ~ '^[A-Za-z0-9_.]+$'
\gexec
SQL
comment_new() { live postgres << SQL > /dev/null || broke "$err"
COMMENT ON DATABASE $new IS 'opscrew:$DATA_RUN:$1';
SQL
}

# What of the archive $1 is loaded: all but the extensions' comments, which only the server's own
# login may set, and which come with each extension.
listed() {
  pg_restore -l "$1" > "$work/toc" 2> "$err" || broke "$err"
  grep -vE '^[0-9]+; [0-9]+ [0-9]+ COMMENT - EXTENSION ' "$work/toc" > "$work/list"
}
owners() { [ "$DATA_OWNERS" = keep ] || echo "--no-owner --no-privileges"; }
# SQL from stdin into the new database. pg_dump and pg_restore 17 set a time limit that older servers
# don't know, always in their first lines.
fill() {
  sed '1,60{/^SET transaction_timeout = 0;$/d;}' | live "$new" > /dev/null
}
# Runs the producer in $@ into the new database; the producer's errors count as the load's own.
through() {
  rm -f "$work/made"
  { "$@" 2> "$work/made.err" && : > "$work/made"; } | fill || { source_broke "$work/made.err"; [ ! -s "$err" ] || broke "$err"; broke "$work/made.err"; }
  [ -e "$work/made" ] || broke "$work/made.err"
}

# What has to hold before anything is changed: $1 is the source's version, $2 its size; its
# extensions are in $work/extensions.
may_load() {
  step=replication
  uses=$(replicates) || broke "$err"
  [ "$uses" = 0 ] || fail logical-replication
  step=versions
  to=$(version live postgres) || broke "$err"
  [ "$to" -ge "$1" ] || fail newer-engine
  step=extensions
  live postgres << 'SQL' | sort > "$work/offered"
SELECT name FROM pg_available_extensions;
SQL
  [ -s "$work/offered" ] || broke "$err"
  lacks=$(sort "$work/extensions" | comm -23 - "$work/offered" | head -n 1 | tr -cd 'A-Za-z0-9_-')
  [ -z "$lacks" ] || fail no-extension "" "extension=$lacks"
  step=space
  held=$(live postgres << 'SQL'
SELECT coalesce(sum(pg_database_size(datname)), 0) FROM pg_database
WHERE has_database_privilege(datname, 'CONNECT') AND datname <> 'opscrew_data_new' AND NOT (:'way' = 'in-place' AND datname = :'db');
SQL
) || broke "$err"
  needs=$(awk -v a="$held" -v b="$(roomy "$2")" 'BEGIN { printf "%.0f", a + b }')
  ! more "$needs" "$DATA_DISK_BYTES" || fail no-space "" "needs=$needs disk=$DATA_DISK_BYTES"
}

# Loads the section $1 of the archive $2.
section() { through pg_restore -f - --section="$1" $(owners) -L "$work/list" "$2"; }

# Makes the new database with the tables of the archive $1, and with in-place drops the live one, once
# the archive has shown that it loads.
begin() {
  like="$DATA_NAME"
  if [ "$is_live" = - ]; then
    # A cut run of in-place: what it made has the app's owner and settings.
    [ "$is_base" = base ] || live postgres << 'SQL' > /dev/null || broke "$err"
ALTER DATABASE opscrew_data_new RENAME TO opscrew_data_base;
SQL
    like="$base"
  fi
  make_new "$like"
  if [ "$DATA_WAY" = in-place ] && [ "$is_live" != - ]; then
    step=schema
    cp "$work/list" "$work/whole"
    grep -v ' MATERIALIZED VIEW DATA ' "$work/whole" > "$work/list"
    section pre-data "$1"
    section post-data "$1"
    cp "$work/whole" "$work/list"
    make_new "$like"
  fi
  step=load
  say "step load"
  section pre-data "$1"
  step=drop
  if [ "$DATA_WAY" = in-place ]; then
    still_alone
    still_there
    app=out
    live postgres << 'SQL' > /dev/null || lost
DROP DATABASE IF EXISTS :"db" WITH (FORCE);
SQL
  fi
  # The new one has its owner and settings by now.
  drop_base
  step=load
}
drop_base() { live postgres << 'SQL' > /dev/null || broke "$err"
DROP DATABASE IF EXISTS opscrew_data_base WITH (FORCE);
SQL
}
# Stops with the last error, once it is known whether the app still has its database.
lost() {
  cp "$err" "$work/lost.err"
  at=$step
  look
  step=$at
  broke "$work/lost.err"
}

analyzed() {
  step=analyze
  live "$new" << 'SQL' > /dev/null || broke "$err"
ANALYZE;
SQL
}

open_live() { live postgres << 'SQL' > /dev/null
SELECT format('ALTER DATABASE %I WITH ALLOW_CONNECTIONS true', :'db') FROM pg_database WHERE datname = :'db'
\gexec
SQL
}

# Names the live database $2, and $1 as the live one. The app is away between the first line and the
# last, and both names change at once or not at all. $1 was closed itself if an undo changed them once.
trade() {
  still_alone
  tries=0
  while :; do
    if live postgres << SQL > /dev/null
ALTER DATABASE $1 WITH ALLOW_CONNECTIONS true;
SELECT format('ALTER DATABASE %I WITH ALLOW_CONNECTIONS false', :'db') FROM pg_database WHERE datname = :'db'
\gexec
SELECT pg_terminate_backend(pid) FROM pg_stat_activity
WHERE datname = :'db' AND backend_type = 'client backend' AND pg_has_role(usesysid, 'MEMBER');
BEGIN;
SELECT format('ALTER DATABASE %I RENAME TO $2', :'db') FROM pg_database WHERE datname = :'db'
\gexec
ALTER DATABASE $1 RENAME TO :"db";
COMMIT;
SQL
    then break; fi
    cp "$err" "$work/trade.err"
    open_live || app=out
    tries=$((tries + 1))
    [ "$tries" -lt 3 ] || broke "$work/trade.err"
    sleep 2
  done
}
swap() {
  step=swap
  trade "$new" "$old"
  app=in
}

# Goes on from where a run stopped: returns 1 when there is still something to load.
resumed() {
  look
  # The app has a run's data, which finish or undo has to end before another run starts.
  case "$is_old $live_is" in
    *" opscrew:$DATA_RUN:ready")
      # An undo that was cut.
      [ "$is_live" = open ] || open_live || broke "$err"
      app=in
      return 0
      ;;
    "old "* | *" opscrew:"*) fail other-run ;;
  esac
  if [ "$is_new" = "opscrew:$DATA_RUN:ready" ]; then
    swap
    return 0
  fi
  if [ "$is_live" = - ]; then
    [ "$app" = out ] || fail no-database
    # Whole, and all the app has: only its own run may give it the name.
    case "$is_new" in opscrew:*:ready) fail other-run ;; esac
  fi
  # Closed by a run that stopped before the names changed.
  if [ "$is_live" = closed ]; then
    open_live || broke "$err"
    app=in
  fi
  return 1
}

finished() {
  counts live "$DATA_NAME" "$work/now"
  say "count of=live $(totals "$work/now")"
  say "done job=$DATA_JOB $(totals "$work/now")"
}

job_check() {
  readable
  step=read
  live postgres << 'SQL' > "$work/names" || broke "$err"
SELECT datname FROM pg_database
WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT') AND datname !~ '^opscrew_data_'
  AND datname NOT IN ('postgres', 'rdsadmin', 'cloudsqladmin', 'azure_maintenance', 'azure_sys');
SQL
  grep -qxF -e "$DATA_NAME" "$work/names" || fail no-database
  databases=0
  : > "$work/every"
  while IFS= read -r name; do
    # Reads every row whole; the counts alone may come from an index.
    pg_dump -h "$DATA_HOST" -p "$DATA_PORT" -Fc -Z0 -d "$(conn "$name")" 2> "$err" > /dev/null || broke "$err"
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
  snaps origin
  bytes=$(size origin "$DATA_NAME") || broke "$err"
  counts origin "$DATA_NAME" "$work/before" "$snapshot"
  say "count of=source $(totals "$work/before") bytes=$bytes"
  extensions origin "$DATA_NAME" > "$work/extensions" || broke "$err"
  from=$(version origin "$DATA_NAME") || broke "$err"
  may_load "$from" "$bytes"
  step=schema
  pg_dump -h "$DATA_SOURCE_HOST" -p "$DATA_SOURCE_PORT" --snapshot="$snapshot" -Fc --section=pre-data --section=post-data -f "$work/schema" "$DATA_NAME" 2> "$err" || broke "$err"
  listed "$work/schema"
  begin "$work/schema"
  through pg_dump -h "$DATA_SOURCE_HOST" -p "$DATA_SOURCE_PORT" --snapshot="$snapshot" --section=data $(owners) "$DATA_NAME"
  section post-data "$work/schema"
  step=compare
  counts live "$new" "$work/after"
  same "$work/before" "$work/after" || fail other-counts "" "$(totals "$work/after")"
  analyzed
  comment_new ready
  swap
  finished
}

job_load() {
  if resumed; then finished; return; fi
  same_file
  listed "$file"
  sed -nE 's/^[0-9]+; [0-9]+ [0-9]+ EXTENSION - ([^ ]+).*/\1/p' "$work/list" > "$work/extensions"
  from=$(sed -nE 's/^; +Dumped from database version: ([0-9]+).*/\1/p' "$work/toc")
  need whole "$from" file
  tables=$(awk '$4 == "TABLE" && $5 != "DATA" && $5 != "ATTACH" { n++ } END { print n + 0 }' "$work/list")
  may_load "$from" "$DATA_SOURCE_BYTES"
  begin "$file"
  through pg_restore -f - --section=data $(owners) "$file"
  section post-data "$file"
  step=compare
  has=$(live "$new" << 'SQL'
SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e');
SQL
) || broke "$err"
  [ "$has" -ge "$tables" ] || fail other-counts "" "tables=$has"
  analyzed
  comment_new ready
  swap
  finished
}

job_dump() {
  readable
  step=source
  snaps live
  bytes=$(size live "$DATA_NAME") || broke "$err"
  counts live "$DATA_NAME" "$work/before" "$snapshot"
  say "count of=live $(totals "$work/before") bytes=$bytes"
  step=space
  fits "$bytes"
  step=dump
  pg_dump -h "$DATA_HOST" -p "$DATA_PORT" --snapshot="$snapshot" -Fc "$DATA_NAME" 2> "$err" > "$file" || broke "$err"
  # Read back: a full disk or bucket may say so only when the file is closed.
  pg_restore -l "$file" > /dev/null 2> "$err" || broke "$err"
  wrote_file
  say "done job=dump $(totals "$work/before") bytes=$bytes"
}

job_finish() {
  look
  step=finish
  case "$is_old $live_is" in
    *" opscrew:$DATA_RUN:ready") ;;
    "old "* | *" opscrew:"*) fail other-run ;;
  esac
  if [ "$is_live" != open ]; then
    [ "$app" = out ] || fail no-database
    case "$is_new" in
      "opscrew:$DATA_RUN:"* | - | none) fail unfinished ;;
      *) fail other-run ;;
    esac
  fi
  case "$is_new" in "opscrew:$DATA_RUN:"*) fail unfinished ;; esac
  # Its comment goes last: it says that the old one is this run's to drop.
  live postgres << 'SQL' > /dev/null || broke "$err"
SELECT coalesce((SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = 'opscrew_data_old'), '') AS was
\gset
DROP DATABASE IF EXISTS opscrew_data_old WITH (FORCE);
SELECT format('COMMENT ON DATABASE %I IS %L', :'db', nullif(:'was', ''))
FROM pg_database WHERE datname = :'db' AND shobj_description(oid, 'pg_database') LIKE 'opscrew:%'
\gexec
SQL
  drop_base
  say "done job=finish"
}

# Opens the live database that a cut run of this name closed; what that one loaded stays beside it.
# MySQL has no such state.
job_open() {
  look
  step=open
  case "$is_old $live_is $is_live $is_new" in
    "- - closed opscrew:$DATA_RUN:ready" | "- - open opscrew:$DATA_RUN:ready") ;;
    *) fail other-run ;;
  esac
  open_live || broke "$err"
  app=in
  say "done job=open"
}

job_undo() {
  look
  step=undo
  back=yes
  case "$is_old $live_is" in
    "old opscrew:$DATA_RUN:ready") ;;
    # In place, whole: what the app had is gone.
    *" opscrew:$DATA_RUN:ready") fail no-way-back ;;
    "old "* | *" opscrew:"*) fail other-run ;;
    *)
      case "$is_live $is_new" in
        *" opscrew:$DATA_RUN:"*) ;;
        "open opscrew:"*) back=no ;;
        *" opscrew:"*) fail other-run ;;
        "open "*) back=no ;;
      esac
      if [ "$is_live" = - ]; then
        [ "$app" = out ] || fail no-database
        fail no-way-back
      fi
      ;;
  esac
  [ "$is_old" = - ] || trade "$old" "$new"
  open_live || { app=out; broke "$err"; }
  app=in
  # Another run's goes on from what it has there.
  case "$back $is_new" in
    "no opscrew:"*) ;;
    *) live postgres << 'SQL' > /dev/null || broke "$err"
DROP DATABASE IF EXISTS opscrew_data_new WITH (FORCE);
SQL
      ;;
  esac
  drop_base
  say "done job=undo back=$back"
}

say "start job=$DATA_JOB"
# A check changes nothing and waits for nobody.
[ "$DATA_JOB" = check ] || alone
"job_$DATA_JOB"
`.replaceAll("\\${", "${")}`;

/**
 * ADR 0037 non-superuser role setup/rotation (`app_owner` + `app_runtime`) and post-restore
 * ownership/grants restoration for managed clusters using a separate cluster master login
 * (`aurora-postgres-serverless-v2`).
 *
 * `job_roles` accepts ONLY pre-hashed PostgreSQL SCRAM-SHA-256 verifiers on lines 2 and 3 of
 * `DATA_PASSWORD` (`master\nowner_scram_verifier\nruntime_scram_verifier`), so no plaintext
 * password ever reaches SQL or database logs (Constitution IV / SC-11403).
 */
const POSTGRES_ROLES_FN = String.raw`
apply_adr0037_grants() {
  target_db="$1"
  live "$target_db" << 'SQL' > /dev/null || broke "$err"
BEGIN;
SET LOCAL lock_timeout = '15s';
SELECT format('REVOKE TEMP ON DATABASE %I FROM PUBLIC', current_database()) \gexec
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT app_owner TO CURRENT_USER;
SELECT format('ALTER DATABASE %I OWNER TO app_owner', datname)
FROM pg_database WHERE datname = current_database() AND datdba <> 'app_owner'::regrole
\gexec
SELECT format('ALTER SCHEMA %I OWNER TO app_owner', n.nspname)
FROM pg_namespace n
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
  AND n.nspowner <> 'app_owner'::regrole
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER TABLE %I.%I OWNER TO app_owner', n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
  AND c.relowner <> 'app_owner'::regrole
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER SEQUENCE %I.%I OWNER TO app_owner', n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'S'
  AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
  AND c.relowner <> 'app_owner'::regrole
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER %s %s OWNER TO app_owner', CASE WHEN p.prokind = 'a' THEN 'AGGREGATE' ELSE 'ROUTINE' END, p.oid::regprocedure)
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.prokind IN ('f', 'p', 'w', 'a')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
  AND p.proowner <> 'app_owner'::regrole
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
\gexec
SELECT format('ALTER %s %I.%I OWNER TO app_owner', CASE WHEN t.typtype = 'd' THEN 'DOMAIN' ELSE 'TYPE' END, n.nspname, t.typname)
FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
  AND t.typowner <> 'app_owner'::regrole
  AND NOT (t.typelem <> 0 AND t.typarray = 0)
  AND (t.typtype IN ('e', 'r', 'm', 'd') OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c')))
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
\gexec
SELECT format('GRANT USAGE ON SCHEMA %I TO app_runtime; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO app_runtime; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO app_runtime; ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime; ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;', nspname, nspname, nspname, nspname, nspname)
FROM pg_namespace
WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname !~ '^pg_'
\gexec
COMMIT;
SQL
}

job_roles() {
  step=roles
  master_pw=$(printf '%s\n' "$DATA_PASSWORD" | sed -n '1p')
  owner_verifier=$(printf '%s\n' "$DATA_PASSWORD" | sed -n '2p')
  runtime_verifier=$(printf '%s\n' "$DATA_PASSWORD" | sed -n '3p')
  [ -n "$master_pw" ] || fail bad-job
  case "$owner_verifier" in 'SCRAM-SHA-256$'*) ;; *) fail bad-job ;; esac
  case "$runtime_verifier" in 'SCRAM-SHA-256$'*) ;; *) fail bad-job ;; esac
  export PGPASSWORD="$master_pw" ROLE_OWNER_PW="$owner_verifier" ROLE_RUNTIME_PW="$runtime_verifier"
  live "$DATA_NAME" << 'SQL' > /dev/null || broke "$err"
\getenv owner_pw ROLE_OWNER_PW
\getenv runtime_pw ROLE_RUNTIME_PW
BEGIN;
SET LOCAL lock_timeout = '15s';
DO $body$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_owner') THEN
    CREATE ROLE app_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE app_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END
$body$;
ALTER ROLE app_owner WITH PASSWORD :'owner_pw';
ALTER ROLE app_runtime WITH PASSWORD :'runtime_pw';
COMMIT;
SQL
  apply_adr0037_grants "$DATA_NAME"
  say "done job=roles"
}
`;

/** Strips standalone `# ...` comment lines outside heredocs to keep ECS task definitions well under AWS's 64 KB cap. */
function stripShellComments(script: string): string {
  const out: string[] = [];
  let heredocEnd: string | undefined;
  for (const line of script.split("\n")) {
    if (heredocEnd !== undefined) {
      out.push(line);
      if (line === heredocEnd) heredocEnd = undefined;
      continue;
    }
    if (/^[ \t]*#(?!!).*$/.test(line)) continue;
    const match = /<<\s*'?([A-Za-z_][A-Za-z0-9_]*)'?/.exec(line);
    if (match?.[1] !== undefined) heredocEnd = match[1];
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** PostgreSQL data-task script with ADR 0037 `job_roles()` and post-restore ownership/grants restoration enabled (used by Aurora Serverless v2). */
export const POSTGRES_ROLES_SCRIPT = stripShellComments(
  POSTGRES_SCRIPT.replace(
    "analyzed() {\n  step=analyze",
    () =>
      'analyzed() {\n  [ -z "${DATA_OWNER_USER:-}" ] || apply_adr0037_grants "$new"\n  step=analyze',
  ).replace(
    '[ "$DATA_JOB" = check ] || alone',
    () => `${POSTGRES_ROLES_FN}\n[ "$DATA_JOB" = check ] || [ "$DATA_JOB" = roles ] || alone`,
  ),
);
