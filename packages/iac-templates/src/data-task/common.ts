/** What the data task's two scripts share (feature 104, plan.md decision 1). See `index.ts`. */

/** The first word of each line the data task prints for OpsCrew. */
export const DATA_TASK_MARK = "opscrew-data";

/**
 * The start of both scripts: their folder, what they print, and how they stop. Nothing they print
 * holds a value of the user's: counts, fixed words, and the first line of an error, from which the
 * password and the data that PostgreSQL and MySQL quote in it are taken before it is cut.
 */
export const PRELUDE = String.raw`set -u
umask 077
LC_ALL=C
export LC_ALL
work=$(mktemp -d) || exit 1
# What a script puts back before it ends.
leave() { :; }
trap 'leave; rm -rf "$work"' EXIT
trap 'exit 143' TERM INT
step=start
: "\${DATA_JOB:=}" "\${DATA_HOST:=}" "\${DATA_PORT:=}" "\${DATA_USER:=}" "\${DATA_NAME:=}" "\${DATA_RUN:=}"
: "\${DATA_SOURCE_HOST:=}" "\${DATA_SOURCE_PORT:=$DATA_PORT}" "\${DATA_WAY:=beside}" "\${DATA_OWNERS:=keep}"
: "\${DATA_DISK_BYTES:=}" "\${DATA_SOURCE_BYTES:=}" "\${DATA_FILE:=}" "\${DATA_SHA256:=}" "\${DATA_DIR:=/data}"
: "\${DATA_PASSWORD:=}" "\${DATA_OWNER_USER:=}"
export DATA_PASSWORD
# Whether the app reaches its database now: in or out. A job that changes nothing leaves it as it is;
# another one can't say before it has looked, since an earlier run may have been cut.
case "$DATA_JOB" in check | dump) app=in ;; *) app=unknown ;; esac

say() { printf '${DATA_TASK_MARK} %s\n' "$*"; }

# The first error in $1, on one line, without the password (as it is, in an address, in SQL) and
# without the values the servers quote; cut last, so no part of a secret is left at the end.
redacted() {
  awk '
    function without(text, secret,   done, at) {
      if (secret == "") return text
      done = ""
      while ((at = index(text, secret)) > 0) {
        done = done substr(text, 1, at - 1) "(hidden)"
        text = substr(text, at + length(secret))
      }
      return done text
    }
    function encoded(text, hex,   i, c, out) {
      out = ""
      for (i = 1; i <= length(text); i++) {
        c = substr(text, i, 1)
        out = out (c ~ /[A-Za-z0-9._~-]/ ? c : "%" sprintf(hex, code[c]))
      }
      return out
    }
    BEGIN { for (i = 1; i < 256; i++) code[sprintf("%c", i)] = i }
    first == "" { first = $0 }
    found == "" && /ERROR|FATAL|error:|Error:|fatal:/ { found = $0 }
    END {
      text = found == "" ? first : found
      # Each line of it is a secret of its own.
      lines = split(ENVIRON["DATA_PASSWORD"], secrets, "\n")
      for (i = 1; i <= lines; i++) {
        secret = secrets[i]
        quoted = secret
        gsub(/\047/, "\047\047", quoted)
        slashed = secret
        gsub(/\\/, "\\\\\\\\", slashed)
        gsub(/\047/, "\\\047", slashed)
        text = without(text, encoded(secret, "%02X"))
        text = without(text, encoded(secret, "%02x"))
        text = without(text, slashed)
        text = without(text, quoted)
        text = without(text, secret)
      }
      sub(/: ".*/, "", text)
      gsub(/entry \047.*\047 for key/, "entry for key", text)
      gsub(/value: \047.*\047 for/, "value for", text)
      gsub(/[^ -~]/, "?", text)
      print substr(text, 1, 300)
    }' "$1"
}

# The fixed word for the error in $1. A server's error may hold any text, such as a view's name, so of
# that only MySQL's number counts, or how PostgreSQL starts.
reason() {
  code=$(sed -nE -e 's/^ERROR ([0-9]+) .*/\1/p' -e 's/^mysqldump: (Got error: |Error )([0-9]+): .*/\2/p' -e 's/^mysqldump: .* \(([0-9]+)\)$/\1/p' "$1" | head -n 1)
  case "$code" in
    "") ;;
    3118) echo locked ;;
    1045 | 1698) echo login ;;
    2002 | 2003 | 2005) echo unreachable ;;
    1021 | 1114) echo no-space ;;
    1044 | 1142 | 1143 | 1227 | 1370) echo permission ;;
    1205 | 1213) echo held-up ;;
    1040 | 1053 | 1077 | 1079 | 1080 | 1152 | 115[89] | 116[01] | 1184 | 1203 | 1317 | 1927 | 2006 | 2012 | 2013 | 2055 | 3024 | 3169 | 4031) echo connection-lost ;;
    3 | 1026 | 1030) if grep -q "No space left on device" "$1"; then echo no-space; else echo error; fi ;;
    *) echo error ;;
  esac
  [ -z "$code" ] || return 0
  raised=$(sed -nE 's/^(pg_dump: .*: |psql:[^ ]* )?(ERROR:  .*)$/\2/p' "$1" | head -n 1)
  case "$raised" in
    "") ;;
    "ERROR:  permission denied for "* | "ERROR:  permission denied to "* | "ERROR:  must be owner of "*) echo permission ;;
    *": No space left on device") echo no-space ;;
    # Only pg_dump names a snapshot.
    'ERROR:  invalid snapshot identifier: "'*[0-9A-F]\" | 'ERROR:  snapshot "'*'" does not exist') echo connection-lost ;;
    *) echo error ;;
  esac
  [ -z "$raised" ] || return 0
  case "$(cat "$1")" in
    *"password authentication failed"*) echo login ;;
    *"could not translate host"* | *"Connection refused"* | *"timeout expired"* | *"failed: Connection timed out"* | *"could not connect"* | *"No route to host"*) echo unreachable ;;
    *"No space left"* | *"disk full"* | *"is full"*) echo no-space ;;
    *"server version mismatch"*) echo newer-engine ;;
    *"permission denied"*) echo permission ;;
    *"server closed the connection"* | *"terminating connection"* | *"connection to server was lost"* | *"no connection to the server"* | *"SSL connection has been closed"* | *"SSL SYSCALL error"* | *"could not receive data from server"* | *"could not send data to server"* | *"Connection reset by peer"* | *"Connection timed out"* | *"the database system is "* | *"too many clients"* | *"too many connections"* | *"remaining connection slots"*) echo connection-lost ;;
    *) echo error ;;
  esac
}

# Stops with the word $1, and the text of the error in the file $2 when there is one.
fail() {
  text=
  if [ -n "\${2:-}" ] && [ -s "$2" ]; then text=" text=$(redacted "$2")"; fi
  say "failed job=$DATA_JOB step=$step reason=$1 app=$app\${3:+ $3}$text"
  exit 1
}

# Stops with the error in $1. The live database's own lock is looked at apart, so a login that is
# locked here is the source's, copied while a run had it.
broke() {
  why=$(reason "$1")
  case "$step $why" in
    "schema error") why=not-loadable ;;
    *" locked") why=unfinished-source ;;
  esac
  fail "$why" "$1"
}

# Stops with the error in $1, of what makes the data, when that broke off: the load's only follows.
source_broke() {
  case "$(reason "$1")" in connection-lost | held-up | unreachable) broke "$1" ;; esac
}

plain() { case "$1" in "" | *[!A-Za-z0-9_-]*) return 1 ;; esac; }
whole() { case "$1" in "" | *[!0-9]*) return 1 ;; esac; }
host() { case "$1" in "" | -* | *[!A-Za-z0-9./:_-]*) return 1 ;; esac; }

need() { "$1" "$2" || fail "bad-$3"; }

need host "$DATA_HOST" host
need whole "$DATA_PORT" port
need plain "$DATA_USER" user
need plain "$DATA_NAME" name
[ -n "$DATA_PASSWORD" ] || fail no-login
case "$DATA_JOB" in
  check | look) ;;
  copy | finish | undo | open | load) need plain "$DATA_RUN" run ;;
  dump) ;;
  *) fail bad-job ;;
esac
case "$DATA_JOB" in
  copy)
    need host "$DATA_SOURCE_HOST" source-host
    need whole "$DATA_SOURCE_PORT" source-port
    need whole "$DATA_DISK_BYTES" disk
    [ "$DATA_SOURCE_HOST:$DATA_SOURCE_PORT" != "$DATA_HOST:$DATA_PORT" ] || fail same-database
    ;;
  load)
    need whole "$DATA_DISK_BYTES" disk
    need whole "$DATA_SOURCE_BYTES" source-bytes
    ;;
esac
case "$DATA_JOB" in
  load | dump)
    case "$DATA_FILE" in "" | .* | *[!A-Za-z0-9._-]*) fail bad-file ;; esac
    file="$DATA_DIR/$DATA_FILE"
    ;;
esac
case "$DATA_WAY" in beside | in-place) ;; *) fail bad-way ;; esac
case "$DATA_OWNERS" in keep | drop) ;; *) fail bad-owners ;; esac

# Runs the SQL $2 in a connection of its own, the client $3 with its arguments, open as long as this
# script runs: the server then ends what it holds. It prints to $1, with its error in $1.err, and
# $1.ended says that it is gone. The engine's "opening" is what every connection starts with.
holds() {
  into=$1
  first=$2
  shift 2
  rm -f "$into.ended"
  : > "$into"
  {
    printf '%s\n' "$opening" "$first"
    while sleep 1 && kill -0 "$$" 2> /dev/null; do echo "$beat"; done
  } | {
    err="$into.err" opened=yes
    "$@" > "$into"
    : > "$into.ended"
  } 2> /dev/null &
}
# Waits until a line of the file $2 matches $1: a minute, or $3 fifths of a second, and no longer than
# $2.ended isn't there.
waits_for() {
  tries=0
  until grep -q "$1" "$2" 2> /dev/null; do
    if [ -e "$2.ended" ] || [ "$tries" -ge "\${3:-300}" ]; then
      grep -q "$1" "$2"
      return
    fi
    tries=$((tries + 1))
    sleep 0.2
  done
}
# Stops when another job may be at work by now.
still_alone() { [ ! -e "$work/alone.ended" ] || broke "$work/alone.err"; }

# The tables and rows in the counts file $1, as "tables=<n> rows=<n>".
totals() { awk '{ rows += $2 } END { printf "tables=%d rows=%.0f", NR, rows }' "$1"; }

# Whether two counts files are the same. MySQL's image has no cmp.
same() { [ "$(sha256sum < "$1")" = "$(sha256sum < "$2")" ]; }

# $1 bytes with room for the indexes and logs that a load writes besides.
roomy() { awk -v bytes="$1" 'BEGIN { printf "%.0f", bytes * 1.25 + 268435456 }'; }
more() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a > b) }'; }

# Whether the file is the one the caller names, before anything is changed.
same_file() {
  step=file
  [ -s "$file" ] || fail no-file
  [ -z "$DATA_SHA256" ] || [ "$(sha256sum < "$file" | cut -d " " -f 1)" = "$DATA_SHA256" ] || fail other-file
}

wrote_file() {
  say "file bytes=$(wc -c < "$file" | tr -d " ") sha256=$(sha256sum < "$file" | cut -d " " -f 1)"
}

# Stops a dump that wouldn't fit beside its script: $1 is the database's size.
fits() {
  free=$(df -Pk "$DATA_DIR" 2> /dev/null | awk 'NR == 2 { printf "%.0f", $4 * 1024 }')
  if [ -n "$free" ] && more "$1" "$free"; then fail no-space "" "needs=$1 free=$free"; fi
}
`.replaceAll("\\${", "${");

/** Strips standalone `# ...` comment lines outside heredocs to keep ECS task definitions well under AWS's 64 KB cap. */
export function stripShellComments(script: string): string {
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
