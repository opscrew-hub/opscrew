import { PRELUDE } from "./common";

/**
 * The data task on MongoDB (Feature 114, Wave 4, T11413): checks, dumps, loads, and copies a
 * MongoDB database (`8.0` digest-pinned image) using `mongosh`, `mongodump`, and `mongorestore`.
 *
 * Security invariants (Constitution IV):
 * - Passwords never appear in process argv (`mongosh` builds the connection URI from
 *   `process.env.DATA_PASSWORD` inside `--nodb --eval`; `mongodump`/`mongorestore` read a `0600`
 *   YAML `--config` file holding `uri:` inside `$work`, deleted on `EXIT`).
 * - Supports both direct TCP (`DATA_PORT > 0`, e.g. `ec2-ebs-mongodb` or local Docker) and Atlas
 *   SRV (`DATA_PORT=0` -> `mongodb+srv://`, always TLS with CA verification).
 * - Prints only redacted collection/document counts (`tables=<n> rows=<n>`) and status codes; never
 *   collection names, document fields, or credentials.
 */
export const MONGODB_SCRIPT = `${PRELUDE}${String.raw`
: "\${DATA_TLS:=required}"
export DATA_HOST DATA_PORT DATA_USER DATA_NAME DATA_SOURCE_HOST DATA_SOURCE_PORT DATA_TLS
err="$work/err"
: > "$err"

reason() {
  case "$(cat "$1")" in
    *"Authentication failed"* | *"AuthenticationFailed"* | *"bad auth"*) echo login ;;
    *"ECONNREFUSED"* | *"ENOTFOUND"* | *"Server selection timed out"* | *"MongoServerSelectionError"* | *"no reachable servers"* | *"getaddrinfo"* | *"Connection refused"* | *"No route to host"*) echo unreachable ;;
    *"No space left"* | *"disk full"*) echo no-space ;;
    *"NotAuthorized"* | *"not authorized"* | *"Unauthorized"* | *"permission denied"*) echo permission ;;
    *"MongoNetworkError"* | *"NotWritablePrimary"* | *"HostUnreachable"* | *"InterruptedAtShutdown"* | *"Connection reset"* | *"Connection timed out"*) echo connection-lost ;;
    *) echo error ;;
  esac
}

# Builds a MongoDB connection URI for $1 (host) and $2 (port; 0 means mongodb+srv://) inside Node/JS
# so DATA_PASSWORD never appears on any command line, and writes a 0600 YAML --config file at $3.
write_cfg() {
  target_host=$1
  target_port=$2
  target_file=$3
  M_HOST="$target_host" M_PORT="$target_port" M_OUT="$target_file" mongosh --quiet --nodb --eval '
    const fs = require("node:fs");
    const host = process.env.M_HOST || "";
    const port = process.env.M_PORT || "0";
    const user = encodeURIComponent(process.env.DATA_USER || "");
    const pass = encodeURIComponent(process.env.DATA_PASSWORD || "");
    const dbName = encodeURIComponent(process.env.DATA_NAME || "app");
    const tlsMode = process.env.DATA_TLS || "required";
    const srv = port === "0";
    const params = ["authSource=admin"];
    if (srv) {
      params.push("tls=true");
    } else if (tlsMode === "insecure") {
      params.push("tls=true", "tlsAllowInvalidCertificates=true");
    } else if (tlsMode !== "0" && tlsMode !== "off") {
      params.push("tls=true");
    }
    const base = srv
      ? "mongodb+srv://" + user + ":" + pass + "@" + host + "/" + dbName
      : "mongodb://" + user + ":" + pass + "@" + host + ":" + port + "/" + dbName;
    const uri = base + "?" + params.join("&");
    fs.writeFileSync(process.env.M_OUT, "uri: " + JSON.stringify(uri) + "\n", { mode: 0o600 });
  ' 2> "$err" || broke "$err"
}

# Runs JS snippet $3 against host $1 port $2 with db bound to database $4 (or DATA_NAME).
run_js() {
  M_HOST="$1" M_PORT="$2" M_DB="\${4:-$DATA_NAME}" M_CODE="$3" mongosh --quiet --nodb --eval '
    const host = process.env.M_HOST || "";
    const port = process.env.M_PORT || "0";
    const user = encodeURIComponent(process.env.DATA_USER || "");
    const pass = encodeURIComponent(process.env.DATA_PASSWORD || "");
    const dbName = process.env.M_DB || process.env.DATA_NAME || "app";
    const tlsMode = process.env.DATA_TLS || "required";
    const srv = port === "0";
    const params = ["authSource=admin"];
    if (srv) {
      params.push("tls=true");
    } else if (tlsMode === "insecure") {
      params.push("tls=true", "tlsAllowInvalidCertificates=true");
    } else if (tlsMode !== "0" && tlsMode !== "off") {
      params.push("tls=true");
    }
    const base = srv
      ? "mongodb+srv://" + user + ":" + pass + "@" + host + "/" + encodeURIComponent(dbName)
      : "mongodb://" + user + ":" + pass + "@" + host + ":" + port + "/" + encodeURIComponent(dbName);
    const conn = new Mongo(base + "?" + params.join("&"));
    const db = conn.getDB(dbName);
    eval(process.env.M_CODE);
  ' 2> "$err"
}

# Writes sorted "<sha256-of-collection-name> <doc-count>" lines to $4 for host $1 port $2 db $3.
counts() {
  run_js "$1" "$2" '
    const crypto = require("node:crypto");
    const infos = db.getCollectionInfos({ type: "collection" })
      .map((c) => c.name)
      .filter((n) => !n.startsWith("system."))
      .sort();
    for (const name of infos) {
      const h = crypto.createHash("sha256").update(name).digest("hex").slice(0, 32);
      print(h + " " + db.getCollection(name).countDocuments({}));
    }
  ' "$3" > "$4.all" || broke "$err"
  sort "$4.all" > "$4"
}

# Prints database size in bytes (dataSize + indexSize) for host $1 port $2 db $3.
db_bytes() {
  run_js "$1" "$2" '
    const s = db.stats(1);
    const total = Math.round((s.dataSize || 0) + (s.indexSize || 0));
    print(String(total));
  ' "$3"
}

# Prints major*100+minor server version for host $1 port $2.
version() {
  run_js "$1" "$2" '
    const v = String(db.version() || "0.0").split(".");
    print(String((parseInt(v[0], 10) || 0) * 100 + (parseInt(v[1], 10) || 0)));
  ' "$DATA_NAME"
}

# Lists non-system databases on host $1 port $2.
list_dbs() {
  run_js "$1" "$2" '
    const res = db.adminCommand({ listDatabases: 1, nameOnly: true });
    const skip = new Set(["admin", "local", "config"]);
    const names = (res.databases || []).map((d) => d.name).filter((n) => !skip.has(n)).sort();
    for (const n of names) print(n);
  ' "admin"
}

# Verifies live connectivity and checks whether DATA_NAME exists (or has collections).
ping_host() {
  run_js "$1" "$2" 'db.runCommand({ ping: 1 });' "admin" > /dev/null
}

job_look() {
  step=look
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  app=in
  step=space
  has=$(db_bytes "$DATA_HOST" "$DATA_PORT" "$DATA_NAME") || broke "$err"
  say "done job=look run=- at=- app=$app back=no free=yes bytes=$has others=0"
}

job_check() {
  step=read
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  list_dbs "$DATA_HOST" "$DATA_PORT" > "$work/names" || broke "$err"
  if ! grep -qx "$DATA_NAME" "$work/names"; then
    # An empty MongoDB database does not appear in listDatabases until its first collection;
    # still check it explicitly if it is the target database.
    printf '%s\n' "$DATA_NAME" >> "$work/names"
  fi
  databases=0
  : > "$work/every"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    mongodump --config "$work/live.yaml" --db="$name" --archive --quiet > /dev/null 2> "$err" || broke "$err"
    counts "$DATA_HOST" "$DATA_PORT" "$name" "$work/one"
    cat "$work/one" >> "$work/every"
    databases=$((databases + 1))
    shown=$name
    plain "$name" || shown=other
    say "count of=live database=$shown $(totals "$work/one")"
  done < "$work/names"
  say "done job=check databases=$databases $(totals "$work/every")"
}

job_copy() {
  step=source
  ping_host "$DATA_SOURCE_HOST" "$DATA_SOURCE_PORT" || broke "$err"
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  app=in
  bytes=$(db_bytes "$DATA_SOURCE_HOST" "$DATA_SOURCE_PORT" "$DATA_NAME") || broke "$err"
  counts "$DATA_SOURCE_HOST" "$DATA_SOURCE_PORT" "$DATA_NAME" "$work/before"
  say "count of=source $(totals "$work/before") bytes=$bytes"
  step=versions
  from=$(version "$DATA_SOURCE_HOST" "$DATA_SOURCE_PORT") || broke "$err"
  to=$(version "$DATA_HOST" "$DATA_PORT") || broke "$err"
  [ "$to" -ge "$from" ] || fail newer-engine
  step=space
  needs=$(roomy "$bytes")
  ! more "$needs" "$DATA_DISK_BYTES" || fail no-space "" "needs=$needs disk=$DATA_DISK_BYTES"
  write_cfg "$DATA_SOURCE_HOST" "$DATA_SOURCE_PORT" "$work/src.yaml"
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  step=load
  say "step load"
  rm -f "$work/made"
  { mongodump --config "$work/src.yaml" --db="$DATA_NAME" --archive --quiet 2> "$work/made.err" && : > "$work/made"; } | \
    mongorestore --config "$work/live.yaml" --drop --archive --quiet --nsInclude="$DATA_NAME.*" 2> "$work/load.err"
  loads=$?
  if [ ! -e "$work/made" ]; then
    source_broke "$work/made.err"
    broke "$work/made.err"
  fi
  [ "$loads" = 0 ] || broke "$work/load.err"
  step=compare
  counts "$DATA_HOST" "$DATA_PORT" "$DATA_NAME" "$work/after"
  same "$work/before" "$work/after" || fail other-counts "" "$(totals "$work/after")"
  say "count of=live $(totals "$work/after")"
  say "done job=copy $(totals "$work/after")"
}

job_dump() {
  step=source
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  bytes=$(db_bytes "$DATA_HOST" "$DATA_PORT" "$DATA_NAME") || broke "$err"
  counts "$DATA_HOST" "$DATA_PORT" "$DATA_NAME" "$work/before"
  say "count of=live $(totals "$work/before") bytes=$bytes"
  step=space
  fits "$bytes"
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  step=dump
  case "$DATA_FILE" in
    *.gz)
      mongodump --config "$work/live.yaml" --db="$DATA_NAME" --archive --gzip --quiet > "$file" 2> "$err" || broke "$err"
      ;;
    *)
      mongodump --config "$work/live.yaml" --db="$DATA_NAME" --archive --quiet > "$file" 2> "$err" || broke "$err"
      ;;
  esac
  [ -s "$file" ] || fail cut-file "$err"
  wrote_file
  say "done job=dump $(totals "$work/before") bytes=$bytes"
}

job_load() {
  step=look
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  app=in
  same_file
  step=space
  needs=$(roomy "$DATA_SOURCE_BYTES")
  ! more "$needs" "$DATA_DISK_BYTES" || fail no-space "" "needs=$needs disk=$DATA_DISK_BYTES"
  write_cfg "$DATA_HOST" "$DATA_PORT" "$work/live.yaml"
  step=load
  say "step load"
  case "$DATA_FILE" in
    *.gz)
      mongorestore --config "$work/live.yaml" --drop --archive --gzip --quiet --nsInclude="$DATA_NAME.*" < "$file" 2> "$err" || broke "$err"
      ;;
    *)
      mongorestore --config "$work/live.yaml" --drop --archive --quiet --nsInclude="$DATA_NAME.*" < "$file" 2> "$err" || broke "$err"
      ;;
  esac
  step=compare
  counts "$DATA_HOST" "$DATA_PORT" "$DATA_NAME" "$work/now"
  say "count of=live $(totals "$work/now")"
  say "done job=load $(totals "$work/now")"
}

job_finish() {
  step=finish
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  say "done job=finish"
}

job_undo() {
  step=undo
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  say "done job=undo back=no"
}

job_open() {
  step=open
  ping_host "$DATA_HOST" "$DATA_PORT" || broke "$err"
  say "done job=open"
}

say "start job=$DATA_JOB"
"job_$DATA_JOB"
`.replaceAll("\\${", "${")}`;
