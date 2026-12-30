APPS_DIR="${OPSCREW_APPS_DIR:-/srv/apps}"
EDGE_DIR="${OPSCREW_EDGE_DIR:-/srv/edge}"
set -eu
export DOCKER_CONFIG="$APPS_DIR"/kept0214/.docker
trap 'docker logout ghcr.io > /dev/null 2>&1' EXIT
cd "$APPS_DIR"/kept0214
if [ "${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] || [ "${2:-deploy}" != rollback ]; then
  exec 7> .start.lock
  flock 7
fi
if [ -f .snapshots/.held ]; then held="held $(cat .snapshots/.held)"; printf '::error::OpsCrew changed nothing on the server: a credential rotation holds the app (the rotation of the plan %s), so its services may have new values the app does not use yet: finish the rotation with opscrew rotate, or put the old values back with opscrew rotate --undo, then try again.\n' "${held#held rotation }" >&2; exit 1; fi
if [ "${2:-}" = rollback ] && [ -f .move.waiting ] && [ "$(cat .move.waiting)" != copied ]; then
  echo '::error::A move to this server waits for the app'\''s data (opscrew retarget), so the app never ran here and there is no version to roll back to. Nothing was changed. Roll back on the server the app moves from, or abort the move first.'
  exit 1
fi
if [ "${2:-deploy}" != rollback ] && [ -f .controllers/paused ]; then
  _pause_digest() {
    case "$1" in
      "" | *[!A-Za-z0-9./:@_-]* | *@*@*) return 1 ;;
      sha256:* | *@sha256:*) ;;
      *) return 1 ;;
    esac
    _pd_hex="${1##*sha256:}"
    case "$_pd_hex" in *[!0-9a-f]*) return 1 ;; esac
    [ "${#_pd_hex}" -eq 64 ]
  }
  _pause_time() {
    case "$1" in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) return 0 ;;
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9]*Z)
        _pt_frac="${1#*.}"; _pt_frac="${_pt_frac%Z}"
        case "$_pt_frac" in "" | *[!0-9]*) return 1 ;; *) return 0 ;; esac ;;
      *) return 1 ;;
    esac
  }
  _pause_from=""; _pause_to=""; _pause_at=""
  if [ -r .controllers/paused ]; then
    _pause_vals="$(awk 'function pick(pat, s,   m) {   if (match(s, pat)) { m = substr(s, RSTART, RLENGTH); sub(/^"[^"]+"[ \t\r\n]*:[ \t\r\n]*"/, "", m); sub(/"$/, "", m); sub(/\r$/, "", m); return m }   return "" } { buf = buf "\n" $0 } END {   f = pick("\"(fromDigest|from)\"[ \t\r\n]*:[ \t\r\n]*\"[^\"]+\"", buf);   t = pick("\"(toDigest|to)\"[ \t\r\n]*:[ \t\r\n]*\"[^\"]+\"", buf);   a = pick("\"(pausedAt|at|since|time)\"[ \t\r\n]*:[ \t\r\n]*\"[^\"]+\"", buf);   if (f == "" && match(buf, /\n(fromDigest|from)=[^\n]+/)) { f = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", f); sub(/\r$/, "", f) }   if (t == "" && match(buf, /\n(toDigest|to)=[^\n]+/)) { t = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", t); sub(/\r$/, "", t) }   if (a == "" && match(buf, /\n(pausedAt|at|since|time)=[^\n]+/)) { a = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", a); sub(/\r$/, "", a) }   printf "%s\n%s\n%s\n", f, t, a }' .controllers/paused 2> /dev/null || true)"
    _pause_from="$(printf '%s\n' "$_pause_vals" | sed -n '1p')"
    _pause_to="$(printf '%s\n' "$_pause_vals" | sed -n '2p')"
    _pause_at="$(printf '%s\n' "$_pause_vals" | sed -n '3p')"
    _pause_digest "$_pause_from" || _pause_from=""
    _pause_digest "$_pause_to" || _pause_to=""
    _pause_time "$_pause_at" || _pause_at=""
  fi
  _pause_detail=""
  if [ -n "$_pause_from" ] && [ -n "$_pause_to" ]; then
    _pause_detail="from $_pause_from to $_pause_to"
  elif [ -n "$_pause_to" ]; then
    _pause_detail="to $_pause_to"
  elif [ -n "$_pause_from" ]; then
    _pause_detail="from $_pause_from"
  fi
  if [ -n "$_pause_at" ]; then
    _pause_detail="${_pause_detail:+$_pause_detail }at $_pause_at"
  fi
  if [ -n "$_pause_detail" ]; then _pause_detail=" ($_pause_detail)"; fi
  printf '::error::Deploys of kept0214 are paused after an automatic rollback%s, so OpsCrew refused this deploy and changed nothing. Inspect the crashing release, then run `npx opscrew rollback --env prod --resume` to resume deploys.\n' "$_pause_detail"
  exit 1
fi
echo started > .start.outcome
export APP_IMAGE="$1"
RUN_IMAGE="$1"
MODE="${2:-deploy}"
_release_ran=false
keep_failed() {
  (
    umask 077
    grep -qxF kept .start.outcome 2> /dev/null || rm -rf "$APPS_DIR"/kept0214/.failed-deploy
    mkdir -p "$APPS_DIR"/kept0214/.failed-deploy
    docker logs --timestamps --tail 500 "$2" > "$APPS_DIR"/kept0214/.failed-deploy/"$1".log 2>&1
    if grep -qi 'exec.*operation not permitted' "$APPS_DIR"/kept0214/.failed-deploy/"$1".log; then printf '::error::The %s container could not start its program ("operation not permitted" in its log). Its image'\''s binary most likely carries a file capability, as FrankenPHP'\''s and Caddy'\''s do (cap_net_bind_service), and OpsCrew runs the app'\''s containers with every capability dropped (cap_drop: ALL) and no-new-privileges, under which the kernel refuses to start such a binary. Drop the capability in your Dockerfile after the FROM line, with setcap -r <binary> where the image has setcap, or by copying the binary over itself (cp <binary> /tmp/copy && mv /tmp/copy <binary>); have the app listen on a port above 1024, and push again.\n' "$1"; fi
    printf 'image=%s\ntime=%s\nfailed=%s\n' "$RUN_IMAGE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$3" > "$APPS_DIR"/kept0214/.failed-deploy/about
    echo kept > .start.outcome
  ) || true
}
edge() { docker compose -p opscrew-edge -f "$EDGE_DIR"/compose.yaml "$@"; }
if [ "$MODE" != rollback ] || ! docker image inspect "$APP_IMAGE" > /dev/null 2>&1; then
  docker compose pull
fi
if crontab -l 2> /dev/null | grep -q ' # opscrew-snapshots kept0214$'; then crontab -l | grep -v ' # opscrew-snapshots kept0214$' | crontab -; fi
for service in mailer reports; do
  if [ -n "$(docker compose ps -q "$service")" ]; then echo "$service"; fi
done > .processes.previous
printf 'APP_IMAGE=%s\n' "$APP_IMAGE" > .env
docker compose up -d --no-deps --remove-orphans app
id="$(docker compose ps -aq app | head -n 1)"
if [ -z "$id" ]; then
  if [ -n "$id" ]; then keep_failed app "$id" process; fi
  echo '::error::The app container did not keep running for 30 seconds after it started with the new version, so the deploy failed and OpsCrew puts the previous version back, if there is one. Read its last lines with `opscrew logs --failed`, then fix the app or its command and push again.'
  exit 1
fi
started="$id=running:$(docker inspect --format '{{.RestartCount}}' "$id")"
sleep 30
now="$id=$(docker inspect --format '{{.State.Status}}:{{.RestartCount}}' "$id")"
if [ "$now" != "$started" ]; then
  if [ -n "$id" ]; then keep_failed app "$id" process; fi
  echo '::error::The app container did not keep running for 30 seconds after it started with the new version, so the deploy failed and OpsCrew puts the previous version back, if there is one. Read its last lines with `opscrew logs --failed`, then fix the app or its command and push again.'
  exit 1
fi
if [ -d "$EDGE_DIR"/sites ]; then
  (
    flock 9
    _had_site=0
    for _ext in caddy conf vhconf vhost map additions; do
      if [ -f "$EDGE_DIR"/sites/kept0214.$_ext ]; then
        rm -f "$EDGE_DIR"/sites/kept0214.$_ext
        _had_site=1
      fi
    done
    if [ "$_had_site" -eq 1 ] && [ -f "$EDGE_DIR"/compose.yaml ]; then
      _proxy="$(sed -n 's/^x-opscrew-edge-proxy: //p' "$EDGE_DIR"/compose.yaml 2> /dev/null || true)"
      case "$_proxy" in
        caddy) edge exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile < /dev/null || true ;;
        nginx) edge exec -T nginx sh -c 'nginx -t -q && nginx -s reload' < /dev/null || true ;;
        openlitespeed) edge exec -T openlitespeed sh /etc/opscrew/reload.sh < /dev/null || true ;;
      esac
      edge exec -T kamal-proxy kamal-proxy remove kept0214 < /dev/null > /dev/null 2>&1 || true
    fi
  ) 9> "$EDGE_DIR"/.lock
fi
docker compose up -d --no-deps mailer reports
started=""
for service in mailer reports; do
  for id in $(docker compose ps -aq "$service"); do
    started="$started $id=running:$(docker inspect --format '{{.RestartCount}}' "$id")"
  done
done
sleep 30
for service in mailer reports; do
  for id in $(docker compose ps -aq "$service"); do
    now="$id=$(docker inspect --format '{{.State.Status}}:{{.RestartCount}}' "$id")"
    case " $started " in *" $now "*) continue ;; esac
    printf '::error::The %s container did not keep running for 30 seconds after it started with the new version, so the deploy failed and OpsCrew puts the web and the workers back on the previous version, if there is one. Read its last lines, from before OpsCrew put the previous version back, with `opscrew logs --failed --service %s`, then fix its command (processes in opscrew/plan.yaml) or the app, and push again.\n' "$service" "$service"
    keep_failed "$service" "$id" "process $service"
    exit 1
  done
done
_rel_now="$(date -u '+%Y-%m-%dT%H:%M:%SZ %s' 2> /dev/null || true)"
_rel_at="${_rel_now% *}"
_rel_sec="${_rel_now#* }"
case "$_rel_at" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ;; *) _rel_sec=0 ;; esac
case "$_rel_sec" in "" | *[!0-9]*) _rel_sec=0 ;; esac
if [ "$_rel_sec" -gt 0 ]; then
  _rel_ms="${_rel_sec}000"
  _rel_digest="$(printf '%s' "$APP_IMAGE" | tr -d '"\134\012\015')"
  _rel_mig=null
  case "$APP_IMAGE" in *@sha256:*)
    _rel_schema=".schema/${APP_IMAGE##*@sha256:}"
    if [ -f "$_rel_schema" ]; then
      _rel_mig_hex=""
      if command -v sha256sum > /dev/null 2>&1; then
        _rel_mig_hex="$(sha256sum < "$_rel_schema" | cut -c 1-64)"
      elif command -v shasum > /dev/null 2>&1; then
        _rel_mig_hex="$(shasum -a 256 < "$_rel_schema" | cut -c 1-64)"
      fi
      case "$_rel_mig_hex" in
        "" | *[!0-9a-f]*) ;;
        *) if [ "${#_rel_mig_hex}" -eq 64 ]; then _rel_mig="\"$_rel_mig_hex\""; fi ;;
      esac
    fi ;;
  esac
  if [ -f .release ]; then (umask 077; cat .release > .release.previous.new && mv -f .release.previous.new .release.previous); fi
  (umask 077; printf '{"digest":"%s","finishedAt":"%s","finishedAtMs":%s,"outcome":"finished","releaseCommandRan":%s,"migrationRecord":%s}\n' "$_rel_digest" "$_rel_at" "$_rel_ms" "$_release_ran" "$_rel_mig" > .release.new && mv -f .release.new .release)
fi
echo finished > .start.outcome
