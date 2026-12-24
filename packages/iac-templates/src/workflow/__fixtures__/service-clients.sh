#!/bin/bash
# The stand-in for the client each service's rotation recipe runs, by the name it is called with.
# $WORK/accounts/<user> holds the values that log in as the user now, one per line, and $WORK/files
# the container's own files. As the real ones, a client refuses a login with any other value.
accounts="$WORK/accounts"

valid() { [[ -n "$2" ]] && grep -qxF -- "$2" "$accounts/$1"; }
give() { printf '%s\n' "$2" > "$accounts/$1"; }
refuse() {
  echo "access denied" >&2
  exit 1
}
# The argument after the flag $1.
after() {
  local flag="$1" previous="" word
  shift
  for word in "$@"; do
    if [[ "$previous" == "$flag" ]]; then
      printf '%s\n' "$word"
      return
    fi
    previous="$word"
  done
}

case "${0##*/}" in
  psql)
    # Over TCP it needs the password; the socket trusts the superuser.
    if [[ " $* " == *" -h "* ]]; then
      valid "$(after -U "$@")" "${PGPASSWORD:-}" || refuse
      exit 0
    fi
    sql="$(cat)"
    change="ALTER ROLE ([a-z_]+) PASSWORD (:?)'([^']*)'"
    [[ "$sql" =~ $change ]] || exit 2
    role="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[3]}"
    # psql's own variable, which the script reads from the environment.
    [[ -z "${BASH_REMATCH[2]}" ]] || value="$OPSCREW_NEW"
    give "$role" "$value"
    ;;
  mongosh)
    valid app "$(after -p "$@")" || refuse
    [[ "$*" != *changeUserPassword* ]] || give app "$OPSCREW_NEW"
    ;;
  rabbitmqctl)
    [[ "$1 $2" == "change_password app" ]] || exit 2
    give app "$3"
    ;;
  nats-server)
    # The reload reads the token's file.
    IFS='"' read -r _ token _ < "$WORK/files/opscrew-token.conf"
    give token "$token"
    ;;
  kafka-configs.sh)
    # The loopback listener asks for no login.
    set='password=([^]]+)\]'
    [[ "$*" =~ $set ]] || exit 2
    give app "${BASH_REMATCH[1]}"
    ;;
  rpk)
    valid app "${RPK_PASS:-}" || refuse
    value="$(after --new-password "$@")"
    [[ -z "$value" ]] || give app "$value"
    ;;
  curl)
    IFS='"' read -r _ login _ < "$(after --config "$@")"
    user="${login%%:*}"
    valid "$user" "${login#*:}" || refuse
    [[ " $* " == *" --data-binary "* ]] || exit 0
    body="$(cat)"
    # OpenSearch's account API wants the current password in the body too.
    current='"current_password":"([^"]*)"'
    if [[ "$body" =~ $current ]]; then valid "$user" "${BASH_REMATCH[1]}" || refuse; fi
    next='[{,]"password":"([^"]*)"'
    [[ "$body" =~ $next ]] || exit 2
    give "$user" "${BASH_REMATCH[1]}"
    ;;
  clickhouse-client)
    # The server reads the user's file, which holds the password's hash.
    hash="$(printf %s "$CLICKHOUSE_PASSWORD" | sha256sum)"
    grep -qF "${hash%% *}" "$WORK/files/opscrew-app.xml" || refuse
    give app "$CLICKHOUSE_PASSWORD"
    ;;
  cypher-shell)
    valid neo4j "$(after -p "$@")" || refuse
    query="$(cat)"
    change="SET PASSWORD '([^']*)'"
    [[ ! "$query" =~ $change ]] || give neo4j "${BASH_REMATCH[1]}"
    ;;
  valkey-cli | redis-cli)
    while IFS= read -r line; do
      if [[ "$line" == "AUTH "* ]]; then
        read -r _ user value <<< "$line"
        if valid "$user" "$value"; then echo OK; else echo WRONGPASS; fi
        continue
      fi
      if ! valid default "${REDISCLI_AUTH:-}"; then
        echo NOAUTH
        continue
      fi
      case "$line" in
        "ACL SETUSER default >"*)
          value="${line#*>}"
          valid default "$value" || printf '%s\n' "$value" >> "$accounts/default"
          ;;
        "ACL SETUSER default <"*)
          grep -vxF -- "${line#*<}" "$accounts/default" > "$accounts/default.new"
          mv -f "$accounts/default.new" "$accounts/default"
          ;;
      esac
      echo OK
    done
    ;;
  chown) ;;
  *) exit 2 ;;
esac
