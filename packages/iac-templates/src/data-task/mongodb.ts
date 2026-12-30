import { PRELUDE } from "./common";

/**
 * The data task on MongoDB (feature 114, Wave 4, T11413), for a database it reaches as the app's own
 * user, as on MongoDB Atlas. MongoDB can't rename a database, so a copy or a load empties the app's
 * and loads the data in its place.
 *
 * No command can close the database to the app: the task signs in as the app does, and Atlas takes
 * changes of users only through its own API. So this never says `app=out`. The app reaches the
 * database while it is empty or half loaded, which the approval says, and what it writes meanwhile is
 * found when the counts are compared.
 *
 * How far a run came is in the collection `_opscrew_restore_state`: `<run> emptied` from before the
 * first collection goes, `<run> ready` once all is loaded and compared. `finish` removes it. It is in
 * no count and no load, so a snapshot of a database that wasn't whole is known by it.
 *
 * - The password is in no command's arguments: `mongosh` makes the address from its environment, and
 *   the tools read it from a file that only this user can read and that goes at the end.
 * - `DATA_PORT=0` stands for an Atlas address (`mongodb+srv://`). TLS with a checked certificate is
 *   always on; only the tests' own servers without TLS set `DATA_TLS=0`.
 * - What it prints names no collection and no value of a document: only counts and an error's text.
 */
export const MONGODB_SCRIPT = `${PRELUDE}${String.raw`
: "\${DATA_TLS:=required}"
export DATA_HOST DATA_PORT DATA_USER DATA_NAME DATA_SOURCE_HOST DATA_SOURCE_PORT DATA_TLS DATA_RUN
err="$work/err"
: > "$err"

reason() {
  case "$(cat "$1")" in
    *"Authentication failed"* | *"AuthenticationFailed"* | *"auth error"* | *"bad auth"*) echo login ;;
    *"No space left"* | *"disk full"* | *"OutOfDiskSpace"*) echo no-space ;;
    *"NotAuthorized"* | *"not authorized"* | *"Unauthorized"* | *"not allowed to do action"* | *"permission denied"*) echo permission ;;
    *"unexpected EOF"* | *"corruption found"*) echo cut-file ;;
    *"ECONNREFUSED"* | *"ENOTFOUND"* | *"erver selection"* | *"ServerSelectionError"* | *"no reachable servers"* | *"getaddrinfo"* | *"no such host"* | *"onnection refused"* | *"No route to host"*) echo unreachable ;;
    *"MongoNetworkError"* | *"NotWritablePrimary"* | *"HostUnreachable"* | *"InterruptedAtShutdown"* | *"onnection reset"* | *"onnection timed out"* | *"socket was unexpectedly closed"* | *"onnection pool"*) echo connection-lost ;;
    *) echo error ;;
  esac
}

# Stops with the error in $1: without its key's value, and without a collection's name.
broke() {
  why=$(reason "$1")
  grep -aE 'Failed:|[Ee]rror' "$1" | head -n 1 | sed -E -e 's/^.*Failed: /error: /' -e 's/dup key: .*/dup key/' -e "s/(^|[^A-Za-z0-9_-])$DATA_NAME\.[^ :,]+/\1(collection)/g" > "$work/said"
  fail "$why" "$work/said"
}

# The address of a server for a client; the password comes from the environment.
address='
  const address = (host, port, name) => {
    const login = encodeURIComponent(process.env.DATA_USER) + ":" + encodeURIComponent(process.env.DATA_PASSWORD);
    const at = port === "0" ? "mongodb+srv://" + login + "@" + host : "mongodb://" + login + "@" + host + ":" + port;
    const tls = port !== "0" && process.env.DATA_TLS === "0" ? "" : "&tls=true";
    return at + "/" + encodeURIComponent(name) + "?authSource=admin" + tls;
  };
'

# Writes the settings of mongodump and mongorestore for the server $1:$2 to $3.
write_cfg() {
  M_HOST=$1 M_PORT=$2 M_OUT=$3 mongosh --quiet --nodb --eval "$address"'
    const line = "uri: " + JSON.stringify(address(process.env.M_HOST, process.env.M_PORT, "")) + "\n";
    require("node:fs").writeFileSync(process.env.M_OUT, line, { mode: 0o600 });
  ' > /dev/null 2> "$err" || broke "$err"
}

# Runs the program $3 on the database $4 (the app's without it) of the server $1:$2, as "db". mongosh
# has to see its text: what goes through eval() doesn't wait for the server's answers.
run_js() {
  M_HOST=$1 M_PORT=$2 M_DB=\${4:-$DATA_NAME} mongosh --quiet --nodb --eval "$address"'
    const db = new Mongo(address(process.env.M_HOST, process.env.M_PORT, process.env.M_DB)).getDB(process.env.M_DB);
    const kept = "_opscrew_restore_state";
  '"$3" 2> "$err"
}
live() { run_js "$DATA_HOST" "$DATA_PORT" "$@"; }
origin() { run_js "$DATA_SOURCE_HOST" "$DATA_SOURCE_PORT" "$@"; }

# Writes a line "<a collection's name, hashed> <its documents>" for each of the database $2 to $3, and
# "expiring" behind it where MongoDB deletes documents by their age. $1 says at which server. It stops at a time series whose buckets the user may not read, as one with
# rights on its own database alone may not: mongodump couldn't either, and doesn't always say why.
counts() {
  "$1" '
    for (const { name } of db.getCollectionInfos({ type: "timeseries" })) db.getCollection("system.buckets." + name).findOne();
  ' "$2" > /dev/null || { [ "$(reason "$err")" != permission ] || fail time-series; broke "$err"; }
  "$1" '
    const crypto = require("node:crypto");
    for (const { name, options } of db.getCollectionInfos({ type: { $in: ["collection", "timeseries"] } })) {
      if (name.startsWith("system.") || name === kept) continue;
      const hash = crypto.createHash("sha256").update(name).digest("hex").slice(0, 32);
      const expires = [options, ...db.getCollection(name).getIndexes()].some((one) => one?.expireAfterSeconds !== undefined);
      print(hash + " " + db.getCollection(name).countDocuments({}) + (expires ? " expiring" : ""));
    }
  ' "$2" > "$3.all" || broke "$err"
  sort "$3.all" > "$3"
}

# Whether two of those are the same. A session or another document that has expired goes at any time,
# at either server, so how many there are of them says nothing.
alike() {
  for one in "$1" "$2"; do sed 's/ [0-9]* expiring$/ expiring/' "$one" > "$one.lasting"; done
  same "$1.lasting" "$2.lasting"
}

size() { "$1" 'const s = db.stats(1); print(Math.round((s.dataSize || 0) + (s.indexSize || 0)));'; }
version() { "$1" 'const v = db.version().split("."); print(Number(v[0]) * 100 + Number(v[1]));'; }

# How far a run came, as "<run> emptied" or "<run> ready"; "-" for a database that no run has.
state_of() {
  said=$("$1" 'const doc = db.getCollection(kept).findOne({ _id: "opscrew" }); print(doc === null ? "-" : doc.run + " " + doc.at);') || broke "$err"
  case "$said" in - | *" emptied" | *" ready") ;; *) fail error ;; esac
}
look() {
  step=look
  state_of live
  state=$said
  # The task signs in as the app does.
  app=in
}
note() {
  M_AT=$1 live 'db.getCollection(kept).replaceOne({ _id: "opscrew" }, { run: process.env.DATA_RUN, at: process.env.M_AT }, { upsert: true, writeConcern: { w: "majority" } });' > /dev/null || broke "$err"
}
forget() { live 'db.getCollection(kept).drop();' > /dev/null || broke "$err"; }
# For the jobs that only read: stops when what they would read isn't the app's whole data.
readable() {
  look
  case "$state" in *" emptied") fail unfinished ;; esac
}

job_look() {
  look
  at=- back=yes free=yes who=-
  case "$state" in
    *" emptied") at=part back=no ;;
    *" ready") at=loaded back=no free=no ;;
  esac
  [ "$state" = - ] || who=\${state% *}
  step=space
  has=$(size live) || broke "$err"
  say "done job=look run=$who at=$at app=$app back=$back free=$free bytes=$has others=0"
}

job_check() {
  readable
  step=read
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  live '
    const skip = ["admin", "local", "config"];
    const names = db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((one) => one.name);
    for (const name of names) if (!skip.includes(name)) print(name);
  ' admin > "$work/names" || broke "$err"
  # An empty database isn't in the list.
  grep -qxF "$DATA_NAME" "$work/names" || printf '%s\n' "$DATA_NAME" >> "$work/names"
  databases=0
  : > "$work/every"
  while IFS= read -r name; do
    counts live "$name" "$work/one" < /dev/null
    # Reads every document whole; the counts alone may come from an index.
    mongodump --config "$work/live.yaml" --db="$name" --archive > /dev/null 2> "$err" < /dev/null || broke "$err"
    cat "$work/one" >> "$work/every"
    databases=$((databases + 1))
    shown=$name
    plain "$name" || shown=other
    say "count of=live database=$shown $(totals "$work/one")"
  done < "$work/names"
  say "done job=check databases=$databases $(totals "$work/every")"
}

# Goes on from where a run stopped: returns 1 when there is still something to load.
resumed() {
  look
  case "$state" in
    "$DATA_RUN ready") return 0 ;;
    *" ready") fail other-run ;;
  esac
  return 1
}
# Stops, before anything is changed, when the disk has no room for data of $1 bytes.
room_for() {
  step=space
  needs=$(roomy "$1")
  ! more "$needs" "$DATA_DISK_BYTES" || fail no-space "" "needs=$needs disk=$DATA_DISK_BYTES"
}
# Takes away all the app has, so that nothing of it is left beside the loaded data: --drop only
# replaces the collections that the archive has too.
empty() {
  step=load
  say "step load"
  note emptied
  live '
    for (const { name } of db.getCollectionInfos()) {
      if (!name.startsWith("system.") && name !== kept) db.getCollection(name).drop();
    }
  ' > /dev/null || broke "$err"
}
restore() {
  mongorestore --config "$work/live.yaml" --drop --archive --nsInclude="$DATA_NAME.*" --nsExclude="$DATA_NAME._opscrew_restore_state" "$@" 2> "$work/load.err"
}
finished() {
  counts live "$DATA_NAME" "$work/now"
  say "count of=live $(totals "$work/now")"
  say "done job=$DATA_JOB $(totals "$work/now")"
}

from_copy() { mongodump --config "$work/source.yaml" --db="$DATA_NAME" --archive 2> "$work/made.err"; }

job_copy() {
  if resumed; then finished; return; fi
  step=source
  state_of origin
  case "$said" in *" emptied") fail unfinished-source ;; esac
  bytes=$(size origin) || broke "$err"
  counts origin "$DATA_NAME" "$work/before"
  [ -s "$work/before" ] || fail no-database
  say "count of=source $(totals "$work/before") bytes=$bytes"
  step=versions
  from=$(version origin) || broke "$err"
  to=$(version live) || broke "$err"
  [ "$to" -ge "$from" ] || fail newer-engine
  room_for "$bytes"
  write_cfg "$DATA_SOURCE_HOST" "$DATA_SOURCE_PORT" "$work/source.yaml"
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  # Reads all of it once before the app's own goes.
  step=read
  from_copy > /dev/null || broke "$work/made.err"
  empty
  rm -f "$work/made"
  { from_copy && : > "$work/made"; } | restore
  loads=$?
  # A load that ended early breaks the dump off too, with no reason of its own.
  [ -e "$work/made" ] || [ "$(reason "$work/made.err")" = error ] || broke "$work/made.err"
  [ "$loads" = 0 ] || broke "$work/load.err"
  [ -e "$work/made" ] || broke "$work/made.err"
  step=compare
  counts live "$DATA_NAME" "$work/after"
  alike "$work/before" "$work/after" || fail other-counts "" "$(totals "$work/after")"
  note ready
  finished
}

text_of() { case "$DATA_FILE" in *.gz) gunzip -c < "$file" ;; *) cat "$file" ;; esac; }

job_load() {
  if resumed; then finished; return; fi
  same_file
  # What every archive of mongodump starts with.
  [ "$(text_of 2> "$err" | head -c 4 | od -An -tx1 | tr -d ' \n')" = 6de29981 ] || fail other-engine
  room_for "$DATA_SOURCE_BYTES"
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  empty
  rm -f "$work/made"
  { text_of 2> "$work/made.err" && : > "$work/made"; } | restore || broke "$work/load.err"
  [ -e "$work/made" ] || fail cut-file "$work/made.err"
  step=compare
  counts live "$DATA_NAME" "$work/after"
  # Nothing comes from the archive of a database with another name.
  [ -s "$work/after" ] || fail other-counts "" "$(totals "$work/after")"
  note ready
  finished
}

job_dump() {
  readable
  step=source
  bytes=$(size live) || broke "$err"
  counts live "$DATA_NAME" "$work/before"
  say "count of=live $(totals "$work/before") bytes=$bytes"
  step=space
  fits "$bytes"
  step=dump
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  rm -f "$work/made"
  { mongodump --config "$work/live.yaml" --db="$DATA_NAME" --excludeCollection=_opscrew_restore_state --archive 2> "$err" && : > "$work/made"; } | case "$DATA_FILE" in *.gz) gzip ;; *) cat ;; esac > "$file" 2> "$work/file.err" || broke "$work/file.err"
  [ -e "$work/made" ] || broke "$err"
  wrote_file
  say "done job=dump $(totals "$work/before") bytes=$bytes"
}

job_finish() {
  look
  step=finish
  case "$state" in
    "-") ;;
    "$DATA_RUN ready") forget ;;
    "$DATA_RUN "*) fail unfinished ;;
    *) fail other-run ;;
  esac
  say "done job=finish"
}

# What the app had is gone from the first change on.
job_undo() {
  look
  step=undo
  case "$state" in
    "-") ;;
    "$DATA_RUN "*) fail no-way-back ;;
    *) fail other-run ;;
  esac
  say "done job=undo back=no"
}

say "start job=$DATA_JOB"
"job_$DATA_JOB"
`.replaceAll("\\${", "${")}`;
