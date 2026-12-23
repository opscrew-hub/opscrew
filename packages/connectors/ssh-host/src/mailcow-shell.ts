// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * The shell functions mailcow's host steps share (feature 103, see `mailcow.ts`).
 *
 * What they rely on in the pinned release: `mailcow.conf`'s port settings (`generate_config.sh`,
 * `docker-compose.yml`), the API key's check (`data/web/inc/sessions.inc.php`), the API's answers
 * (`data/web/json_api.php`) and the admin login's (`data/web/inc/triggers.admin.inc.php`,
 * `data/web/inc/functions.auth.inc.php`, `data/web/templates/base.twig`). An answer that isn't
 * exactly the expected one never counts as a success or as a refused login.
 */
import { MAIL_SERVER_HOST_PORTS } from "./mailcow-constants";

/** `lock`: one run of mailcow's steps at a time, also after a dropped connection. */
const LOCK = `lock() {
  exec 9>/run/opscrew-mailcow.lock
  flock -w 10 9 ||
    fail 'Another OpsCrew run still works on the mail server (it goes on when the connection drops). Wait a few minutes, then run the command again.'
}`;

/**
 * `conf_value <KEY>`: a setting of `mailcow.conf`. `set_conf closed|open [<file>]`: writes the ten
 * port settings, `closed` on loopback and `open` on every address, each keeping its port number,
 * and the API key's when `API_KEY_LINE` holds one. Builtins only: secrets are never an argument.
 */
const CONFIGURATION = `conf_value() {
  value=''
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$1="*) value=\${line#*=} ;; esac
  done < "$MAILCOW_DIR/mailcow.conf"
  printf '%s' "$value"
}
set_conf() {
  conf=\${2:-"$MAILCOW_DIR/mailcow.conf"}
  [ -f "$conf" ] && [ ! -L "$conf" ] || fail "$conf is missing, so OpsCrew does not start mailcow."
  if [ "$1" = open ]; then web=''; mail=''; else web=127.0.0.1; mail=127.0.0.1:; fi
  count=0
  next=$(mktemp "$(dirname "$conf")/.mailcow.conf.XXXXXX") || fail "OpsCrew could not write $conf."
  while IFS= read -r line || [ -n "$line" ]; do
    name=\${line%%=*}
    case "$line" in
      HTTP_BIND=*|HTTPS_BIND=*) line="$name=$web"; count=$((count + 1)) ;;
      SMTP_PORT=*|SMTPS_PORT=*|SUBMISSION_PORT=*|IMAP_PORT=*|IMAPS_PORT=*|POP_PORT=*|POPS_PORT=*|SIEVE_PORT=*)
        line="$name=$mail\${line##*[=:]}"; count=$((count + 1)) ;;
      '#API_KEY='*) [ -z "\${API_KEY_LINE:-}" ] || line="API_KEY=$API_KEY_LINE" ;;
      '#API_ALLOW_FROM='*) [ -z "\${API_KEY_LINE:-}" ] || line='API_ALLOW_FROM=172.22.1.1,127.0.0.1' ;;
    esac
    printf '%s\\n' "$line" || fail "OpsCrew could not write $conf. Check the free disk space."
  done < "$conf" > "$next"
  if [ "$count" != 10 ]; then
    rm -f "$next"
    fail "$conf does not have each of mailcow's port settings once, so OpsCrew cannot keep its ports closed and does not start it."
  fi
  chmod 600 "$next" && mv -f "$next" "$conf" || fail "OpsCrew could not write $conf."
}`;

/**
 * `compose <arguments>`: mailcow's Compose project, its output in the log. `bindings`: every port
 * its containers publish, also when stopped or after a restart. `ports_closed`: each of them is on
 * loopback. `ports_open`: every mail and web port is on more than loopback. `close_ports`: brings
 * mailcow to loopback, or stops it.
 */
const PORTS = `compose() { (cd "$MAILCOW_DIR" && docker compose "$@" >>"$LOG" 2>&1 </dev/null); }
bindings() {
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT") || return 1
  [ -n "$ids" ] || return 0
  docker inspect --format '{{range $port, $binds := .HostConfig.PortBindings}}{{range $binds}}{{$port}} {{.HostIp}} {{.HostPort}}{{println}}{{end}}{{end}}' $ids
}
ports_closed() {
  published=$(bindings) || return 1
  while read -r port address rest; do
    [ -z "$port" ] || [ "$address" = 127.0.0.1 ] || return 1
  done <<EOF
$published
EOF
}
ports_open() {
  published=$(bindings) || return 1
  for wanted in $PORTS; do
    open=no
    while read -r port address rest; do
      [ "$port" = "$wanted/tcp" ] || continue
      [ "$address" = 127.0.0.1 ] && return 1
      open=yes
    done <<EOF
$published
EOF
    [ "$open" = yes ] || return 1
  done
}
close_ports() {
  set_conf closed
  if ports_closed; then return 0; fi
  if compose up -d && ports_closed; then return 0; fi
  compose down || true
  fail "OpsCrew could not put mailcow's ports on the server's own address only, so it stopped mailcow. See $LOG."
}`;

/**
 * `ask <path>`: asks mailcow's web server on loopback (its first certificate is its own, so it
 * isn't checked there), with curl's further settings on standard input: secrets are in no argument
 * and no file. Prints the answer, then `opscrew <status> <redirect>`. `api GET|POST <path>
 * [<body>]`: a call with the API key from `mailcow.conf`; `<body>` is JSON with `\\"` for `"`.
 * `login <password>`: whether the admin can log in with it, `accepted`, `refused` (only when
 * mailcow says so, which it is asked to do in English) or `unknown`. `wait_ready`: until the API
 * and the login page answer.
 */
const WEB = `ask() {
  curl -q --silent --insecure --noproxy '*' --connect-timeout 10 --max-time "$ASK_SECONDS" --resolve "$HOST:443:127.0.0.1" --write-out '\\nopscrew %{http_code} %{redirect_url}' --config - "https://$HOST$1"
}
api() {
  key=$(conf_value API_KEY)
  [ -n "$key" ] || return 1
  {
    printf 'header = "X-API-Key: %s"\\n' "$key"
    [ "$1" = GET ] || printf 'request = "POST"\\nheader = "Content-Type: application/json"\\ndata = "%s"\\n' "$3"
  } | ask "/api/v1/$2"
}
login() {
  page=$(printf 'data = "login_user=admin&pass_user=%s"\\n' "$1" | ask '/admin?lang=en-gb') || page=''
  case "\${page##*
}" in
    "opscrew 302 https://$HOST/admin"*) echo accepted; return 0 ;;
    'opscrew 200 '*) ;;
    *) echo unknown; return 0 ;;
  esac
  case "$page" in *'name="login_user"'*) ;; *) echo unknown; return 0 ;; esac
  case "$page" in
    *"mailcow_alert_box('Login\\\\u0020failed', 'danger')"*|*"mailcow_alert_box('Login failed', 'danger')"*) echo refused ;;
    *) echo unknown ;;
  esac
}
wait_ready() {
  tries=0
  while :; do
    answer=$(api GET get/status/version) || answer=''
    page=$(ask /admin </dev/null) || page=''
    case "$answer" in
      '{"version":'*"
opscrew 200 "*) case "$page" in *'name="login_user"'*"
opscrew 200 "*) return 0 ;; esac ;;
    esac
    tries=$((tries + 1))
    [ "$tries" -lt "$WAIT_TRIES" ] || return 1
    sleep 5
  done
}`;

/**
 * `problems`: what keeps mailcow off this server, one `<what>|<detail>` per line (FR-10303);
 * nothing is changed. The installer's own needs, and nothing else on the server.
 */
const REQUIREMENTS = `free_gb() {
  path=$1
  while [ ! -d "$path" ]; do path=$(dirname "$path"); done
  df -Pk "$path" | awk 'NR == 2 { print int($4 / 1048576) }'
}
problems() {
  mb=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
  [ "$mb" -ge "$NEED_MEMORY_MB" ] || echo "memory|$mb"
  mb=$(awk '/^SwapTotal:/ { print int($2 / 1024) }' /proc/meminfo)
  [ "$CREATED" = true ] || [ "$mb" -ge "$NEED_SWAP_MB" ] || echo "swap|$mb"
  need=$NEED_DISK_GB
  # What mailcow downloaded and stored is part of what it needed.
  if [ -d "$MAILCOW_DIR" ] && is_ours; then need=2; fi
  for path in /opt /var/lib/docker; do
    gb=$(free_gb "$path")
    if [ "$gb" -lt "$need" ]; then echo "disk|$gb"; break; fi
  done
  case "$(uname -m)" in x86_64|aarch64|arm64) ;; *) echo "arch|$(uname -m)" ;; esac
  (
    ID=''; VERSION_ID=''; PRETTY_NAME=''
    . /etc/os-release
    major=\${VERSION_ID%%.*}; minor=\${VERSION_ID#*.}
    case "$major$minor" in ''|*[!0-9]*) major=0; minor=0 ;; esac
    case "$ID" in
      ubuntu) [ "$major" -gt 22 ] || { [ "$major" = 22 ] && [ "$minor" -ge 4 ]; } || echo "system|$PRETTY_NAME" ;;
      debian) [ "$major" -ge 11 ] && [ "$major" -le 13 ] || echo "system|$PRETTY_NAME" ;;
      *) echo "system|$PRETTY_NAME" ;;
    esac
  )
  virt=$(systemd-detect-virt --container 2>/dev/null) || virt=none
  [ "$virt" = none ] || echo "container-host|$virt"
  if [ "$CREATED" != true ] && command -v ufw >/dev/null 2>&1; then
    case "$(ufw status 2>/dev/null)" in 'Status: active'*) echo 'firewall|ufw' ;; esac
  fi
  if systemctl is-active --quiet firewalld 2>/dev/null; then echo 'firewall|firewalld'; fi
  mine=''
  if command -v docker >/dev/null 2>&1; then
    # The one-shot container that runs this script as root on a server OpsCrew created is no app.
    docker ps -a --format '{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Command}}' 2>/dev/null |
      while IFS='|' read -r name project command; do
        [ "$project" != "$PROJECT" ] || continue
        case "$command" in *'nsenter -t 1'*) continue ;; esac
        echo "other-container|$name"
      done
    mine=$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" 2>/dev/null) || mine=''
    if [ ! -e "$MAILCOW_DIR" ] && [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" 2>/dev/null)" ]; then
      echo "volumes|$PROJECT"
    fi
  fi
  for record in /etc/opscrew/apps/*.json; do
    [ -f "$record" ] || continue
    other=$(basename "$record" .json)
    if [ "$other" != "$APP" ] && grep -q '"state":"active"' "$record"; then echo "other-app|$other"; fi
  done
  if [ -e "$MAILCOW_DIR" ] && ! is_ours; then echo "foreign|$MAILCOW_DIR"; fi
  listening=$(ss -Hltnp 2>/dev/null) || listening=''
  for port in $PORTS 13306 7654 19991; do
    printf '%s\\n' "$listening" | while read -r state receive send address peer process; do
      [ "\${address##*:}" = "$port" ] || continue
      case "$process" in
        *'"docker-proxy"'*) [ -z "$mine" ] || continue ;;
      esac
      who=\${process#*'(("'}
      if [ "$who" = "$process" ]; then who='another program'; else who=\${who%%'"'*}; fi
      echo "port|$port $who"
      break
    done
  done
}
docker_problem() {
  version=$(docker version --format '{{.Server.Version}}' 2>/dev/null) || version=''
  case "\${version%%.*}" in ''|*[!0-9]*) echo "docker|none"; return 0 ;; esac
  if [ "\${version%%.*}" -lt 28 ] || ! docker compose version >/dev/null 2>&1; then echo "docker|$version"; fi
}`;

/**
 * `mark <step> [<value>]`: a step finished. `marked <step>`: it did. `running`: every service
 * mailcow can't work without runs. `answers <text>`: the last answer (`$answer`) is a plain success
 * that says `<text>`: status 200, and nothing refused in it.
 */
const STATE = `is_ours() { [ "$(cat "$STATE_DIR/app" 2>/dev/null)" = "$APP" ]; }
mark() { printf '%s\\n' "\${2:-done}" > "$STATE_DIR/$1"; }
marked() { [ -s "$STATE_DIR/$1" ]; }
running() {
  for service in $SERVICES; do
    [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$service" --filter status=running 2>/dev/null)" ] || return 1
  done
}
answers() {
  case "$answer" in *"
opscrew 200 ") ;; *) return 1 ;; esac
  case "$answer" in *'"type":"danger"'*|*'"type":"error"'*|*'"type":"warning"'*) return 1 ;; esac
  case "$answer" in *'"type":"success"'*) ;; *) return 1 ;; esac
  case "$answer" in *"$1"*) ;; *) return 1 ;; esac
}`;

/** The functions every mailcow script starts with, beside `fail`. */
export const MAILCOW_FUNCTIONS = [LOCK, STATE, CONFIGURATION, PORTS, WEB].join("\n");

/** `problems` and `docker_problem`, for the inspection and the install's own first check. */
export const MAILCOW_REQUIREMENTS = REQUIREMENTS;

/** `PORTS` of the scripts: every port mailcow answers the internet on. */
export const MAILCOW_PORT_LIST = MAIL_SERVER_HOST_PORTS.join(" ");
